#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Isolated Hosted Mainnet Payout & Reconciliation Worker (`bin/agent-os-payout-worker.mjs`).
 *
 * Security Separation (VPS / systemd under dedicated OS user `agentos-payout`):
 *  - `agentos-payout` is the ONLY OS user in `agentos-treasury-client` (permitted to connect to
 *    `/run/agent-os-treasury/signer.sock`) and the ONLY user holding `CREDENTIALS_DIRECTORY/payout_authority_key`.
 *  - PM2 `lobby-server` and SSH deploy accounts NEVER hold `payout_authority_key` and CANNOT reach
 *    the treasury signer Unix socket.
 *  - On startup and every tick:
 *      1. Refreshes zero-value treasury signer readiness and publishes a non-secret status snapshot
 *         (`AGENT_OS_TREASURY_READINESS_FILE`) for read-only consumption by `lobby-server`.
 *      2. Reconciles any `broadcasting` withdrawals, seller payouts, or external payouts BEFORE new sends.
 *      3. Automatically scans finalized incoming Concordium deposits (no manual Scan button needed).
 *      4. Executes queued `pending_payout` owner withdrawals, seller payouts, and external merchant
 *         payouts strictly against authoritative ledger records.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HostedTreasuryWorker } from '../packages/lobby-server/src/hosted/hosted-treasury-worker.js';

function loadAuthorityKey() {
  const credDir = process.env.CREDENTIALS_DIRECTORY;
  if (credDir && existsSync(join(credDir, 'payout_authority_key'))) {
    return readFileSync(join(credDir, 'payout_authority_key'), 'utf8').trim();
  }
  if (process.env.AGENT_OS_PAYOUT_AUTHORITY_KEY_FILE && existsSync(process.env.AGENT_OS_PAYOUT_AUTHORITY_KEY_FILE)) {
    return readFileSync(process.env.AGENT_OS_PAYOUT_AUTHORITY_KEY_FILE, 'utf8').trim();
  }
  return '';
}

function writeReadinessSnapshot(filePath, readiness) {
  if (!filePath) return;
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o755 });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify(
      {
        schema: 'agent-os-treasury-readiness-snapshot/v1',
        updatedAt: new Date().toISOString(),
        verified: Boolean(readiness?.verified),
        network: readiness?.network,
        singleKeySufficient: Boolean(readiness?.singleKeySufficient),
        publicKeyHex: readiness?.publicKeyHex || null,
        verifiedAt: readiness?.verifiedAt || null,
        reason: readiness?.reason || 'unverified',
      },
      null,
      2,
    ) + '\n',
    { encoding: 'utf8', mode: 0o644 },
  );
  renameSync(tmp, filePath);
}

async function main() {
  const network = process.env.AGENT_OS_ALLOWANCE_TREASURY_NETWORK?.trim();
  const treasuryAddress = process.env.AGENT_OS_ALLOWANCE_TREASURY_CCD?.trim() || '';
  const signerRef = process.env.AGENT_OS_ALLOWANCE_TREASURY_SIGNER_REF?.trim() || '';
  const ledgerPath = process.env.AGENT_OS_HOSTED_LEDGER_PATH?.trim() || '';
  const readinessFile = process.env.AGENT_OS_TREASURY_READINESS_FILE?.trim() || '';
  const pollIntervalMs = Math.max(3_000, Number(process.env.AGENT_OS_PAYOUT_POLL_MS || 8_000));
  const runOnce = process.argv.includes('--once');

  if (network !== 'ccd:mainnet' && network !== 'ccd:testnet') {
    console.error('Error: AGENT_OS_ALLOWANCE_TREASURY_NETWORK must be explicitly pinned to ccd:mainnet or ccd:testnet.');
    process.exit(1);
  }
  if (!treasuryAddress || !signerRef || !ledgerPath) {
    console.error('Error: AGENT_OS_ALLOWANCE_TREASURY_CCD, AGENT_OS_ALLOWANCE_TREASURY_SIGNER_REF, and AGENT_OS_HOSTED_LEDGER_PATH are required.');
    process.exit(1);
  }
  const authorityPrivateKeyHex = loadAuthorityKey();
  if (!/^[0-9a-f]{64}$/i.test(authorityPrivateKeyHex)) {
    console.error('Error: Missing 64-hex Payout Authority private key (CREDENTIALS_DIRECTORY/payout_authority_key).');
    process.exit(1);
  }

  const worker = new HostedTreasuryWorker({
    enabled: true,
    network,
    treasuryAddress,
    signerRef,
    authorityPrivateKeyHex,
    persistPath: ledgerPath,
    storageBackend: 'sqlite',
    readinessMaxAgeMs: 5 * 60_000,
  });

  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const readiness = await worker.verifyReadiness(false);
      writeReadinessSnapshot(readinessFile, readiness);

      await worker.reconcileInFlightPayouts();
      await worker.scanDeposits();

      if (readiness.verified) {
        for (const w of worker.ledger.listWithdrawals()) {
          if (w.status === 'pending_payout') {
            await worker.executeWithdrawalPayout(w.withdrawalId);
          }
        }
        for (const p of worker.ledger.listSellerPayouts()) {
          if (p.status === 'pending_payout') {
            await worker.executeSellerPayout(p.payoutId);
          }
        }
        for (const ext of worker.ledger.listExternalPayouts()) {
          if (ext.status === 'pending_payout') {
            await worker.executeExternalMerchantPayout({
              orderId: ext.orderId,
              ownerDid: ext.ownerDid,
              destinationAddress: ext.destinationAddress,
              amountAtomic: ext.amountAtomic,
              feePayer: ext.feePayer,
            });
          }
        }
      }
    } catch (err) {
      console.error(`[agent-os-payout-worker] Tick error: ${err instanceof Error ? err.message : String(err)}`);
      try {
        const refreshed = await worker.verifyReadiness(true);
        writeReadinessSnapshot(readinessFile, refreshed);
      } catch {
        // ignore secondary readiness probe error
      }
    } finally {
      busy = false;
    }
  }

  console.error(`[agent-os-payout-worker] Starting isolated payout worker (${network}, poll=${pollIntervalMs}ms)`);
  await tick();
  if (runOnce) {
    process.exit(0);
  }
  const timer = setInterval(tick, pollIntervalMs);
  process.on('SIGINT', () => {
    clearInterval(timer);
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    clearInterval(timer);
    process.exit(0);
  });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
