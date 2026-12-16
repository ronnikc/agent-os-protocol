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
 *  - Readiness snapshot is written `0640` under group `agentos-readiness` (`UMask=0027`,
 *    `RuntimeDirectoryMode=0750`) so `lobby-server` can read readiness without ever joining
 *    `agentos-treasury-client`.
 *  - Independent Payout Authorization (H3):
 *      - External merchant payouts are independently re-checked against `AuthoritativeOrderEngine`
 *        (order existence, ownerDid, fundingSource === 'hosted_balance', destination, amount,
 *        budget not frozen/revoked/expired, and signed `maxFeePerTxAtomic` ceiling) BEFORE signing.
 *      - Owner withdrawals are re-checked against `pinnedOriginAddress` and remain permitted while frozen.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HostedTreasuryWorker } from '../packages/lobby-server/dist/hosted/hosted-treasury-worker.js';
import { AuthoritativeOrderEngine } from '../packages/concordium-commerce/dist/index.js';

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

function writeReadinessSnapshot(filePath, readiness, treasuryAddress, telemetry = {}) {
  if (!filePath) return;
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o750 });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify(
      {
        schema: 'agent-os-treasury-readiness-snapshot/v1',
        updatedAt: new Date().toISOString(),
        verified: Boolean(readiness?.verified),
        network: readiness?.network,
        treasuryAddress: treasuryAddress || readiness?.treasuryAddress || null,
        singleKeySufficient: Boolean(readiness?.singleKeySufficient),
        publicKeyHex: readiness?.publicKeyHex || null,
        verifiedAt: readiness?.verifiedAt || null,
        reason: readiness?.reason || 'unverified',
        // Separate operational telemetry (never conflated with signer cryptographic readiness!)
        lastScanOk: telemetry.lastScanOk ?? null,
        lastScanAt: telemetry.lastScanAt ?? null,
        lastReconcileOk: telemetry.lastReconcileOk ?? null,
        orderEngineReadable: telemetry.orderEngineReadable ?? null,
        refusedPayoutCount: telemetry.refusedPayoutCount ?? 0,
        lastTickError: telemetry.lastTickError ?? null,
      },
      null,
      2,
    ) + '\n',
    { encoding: 'utf8', mode: 0o640 },
  );
  // Explicitly enforce 0640 regardless of service UMask=0007 (which keeps shared SQLite WAL/SHM 0660)!
  try {
    chmodSync(tmp, 0o640);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  renameSync(tmp, filePath);
}

/**
 * Independently verifies an external merchant payout against the authoritative Spend Control order engine
 * immediately before signing, preventing a writer of a pending ledger row from authorizing arbitrary payouts
 * or bypassing owner freeze / signed fee ceilings.
 */
function verifyExternalPayoutAuthorization(ext, orderEnginePath, requireOrderEngine) {
  if (!orderEnginePath) {
    if (requireOrderEngine) {
      return {
        ok: false,
        reason: 'AGENT_OS_ORDER_ENGINE_PATH is required to independently authorize external merchant payouts.',
      };
    }
    return { ok: true, maxBuyerFeeAtomic: ext.maxBuyerFeeAtomic };
  }
  const engine = new AuthoritativeOrderEngine({ persistPath: orderEnginePath });
  try {
    const order = engine.getOrderStatus(ext.orderId);
    if (!order) {
      return { ok: false, reason: `Authoritative order "${ext.orderId}" not found.` };
    }
    if (order.ownerDid !== ext.ownerDid) {
      return { ok: false, reason: `Order owner mismatch for "${ext.orderId}".` };
    }
    if ((order.fundingSource ?? 'dedicated_payer') !== 'hosted_balance') {
      return { ok: false, reason: `Order "${ext.orderId}" is not bound to hosted_balance.` };
    }
    if (order.quote.payeeAddress !== ext.destinationAddress) {
      return { ok: false, reason: `Destination mismatch for order "${ext.orderId}".` };
    }
    if (order.quote.purchaseAtomic !== ext.amountAtomic) {
      return { ok: false, reason: `Amount mismatch for order "${ext.orderId}".` };
    }
    if (order.status !== 'submitted' && order.status !== 'reserved' && order.status !== 'authorized') {
      return { ok: false, terminal: true, reason: `Order "${ext.orderId}" is in non-payable status "${order.status}".` };
    }
    const summary = engine.getBudgetSummary(order.budgetId, order.ownerDid);
    if (!summary) {
      return { ok: false, terminal: true, reason: `Authoritative budget "${order.budgetId}" not found.` };
    }
    if (summary.budget.policy.version !== order.policyVersion) {
      return { ok: false, terminal: true, reason: `Policy version mismatch for order "${ext.orderId}".` };
    }
    if (summary.budget.frozen || summary.budget.revoked) {
      return {
        ok: false,
        terminal: Boolean(summary.budget.revoked),
        reason: `Budget "${order.budgetId}" is frozen or revoked.`,
      };
    }
    if (summary.budget.policy.expiresAt && Date.now() > Date.parse(summary.budget.policy.expiresAt)) {
      return { ok: false, terminal: true, reason: `Budget "${order.budgetId}" has expired.` };
    }
    return {
      ok: true,
      maxBuyerFeeAtomic: summary.budget.policy.limits.maxBuyerFeeAtomic ?? ext.maxBuyerFeeAtomic,
    };
  } finally {
    engine.close?.();
  }
}

/**
 * Independently verifies a seller payout against authoritative settled internal orders in `AuthoritativeOrderEngine`
 * so a writer of a pending ledger row cannot trigger unbacked seller payouts alone (H3).
 */
function verifySellerPayoutAuthorization(payout, orderEnginePath, requireOrderEngine, ledger) {
  if (!orderEnginePath) {
    if (requireOrderEngine) {
      return {
        ok: false,
        reason: 'AGENT_OS_ORDER_ENGINE_PATH is required to independently verify seller payout entitlements.',
      };
    }
    return { ok: true };
  }
  const engine = new AuthoritativeOrderEngine({ persistPath: orderEnginePath });
  try {
    // Hold proceeds until VERIFIED DELIVERY: ONLY count `delivered` orders (NEVER `paid_delivery_pending`,
    // `settled`, or refunded internal orders) toward seller payout entitlement!
    let entitledAtomic = 0n;
    for (const budgetSummary of engine.listBudgetsForOwner()) {
      for (const ord of engine.listOrdersForBudget(budgetSummary.budget.budgetId)) {
        if (
          ord.quote.sellerDid === payout.sellerDid &&
          ord.settlement?.kind === 'hosted_allowance_payable' &&
          ord.status === 'delivered' &&
          !ledger.isInternalOrderRefunded(ord.orderId)
        ) {
          entitledAtomic += BigInt(ord.settlement.actualPurchaseAtomic || ord.quote.purchaseAtomic || '0');
        }
      }
    }
    let alreadyPaidOrPendingAtomic = 0n;
    for (const sp of ledger.listSellerPayouts(payout.sellerDid)) {
      if (sp.status === 'settled' || sp.status === 'broadcasting' || sp.payoutId === payout.payoutId) {
        alreadyPaidOrPendingAtomic += BigInt(sp.amountAtomic || '0');
      }
    }
    if (alreadyPaidOrPendingAtomic > entitledAtomic) {
      return {
        ok: false,
        reason: `Seller payout total (${alreadyPaidOrPendingAtomic}) exceeds authoritative DELIVERED internal entitlement (${entitledAtomic}) for ${payout.sellerDid}.`,
      };
    }
    return { ok: true };
  } finally {
    engine.close?.();
  }
}

async function main() {
  const network = process.env.AGENT_OS_ALLOWANCE_TREASURY_NETWORK?.trim();
  const treasuryAddress = process.env.AGENT_OS_ALLOWANCE_TREASURY_CCD?.trim() || '';
  const signerRef = process.env.AGENT_OS_ALLOWANCE_TREASURY_SIGNER_REF?.trim() || '';
  const ledgerPath = process.env.AGENT_OS_HOSTED_LEDGER_PATH?.trim() || '';
  const readinessFile = process.env.AGENT_OS_TREASURY_READINESS_FILE?.trim() || '';
  const orderEnginePath = process.env.AGENT_OS_ORDER_ENGINE_PATH?.trim() || '';
  const requireOrderEngine = process.env.AGENT_OS_REQUIRE_ORDER_ENGINE === '1';
  const storageBackend =
    process.env.AGENT_OS_HOSTED_LEDGER_BACKEND === 'locked-file' ? 'locked-file' : 'sqlite';
  const pollIntervalMs = Math.max(3_000, Number(process.env.AGENT_OS_PAYOUT_POLL_MS || 8_000));
  const runOnce = process.argv.includes('--once');
  const skipDepositScan = process.env.AGENT_OS_PAYOUT_SKIP_DEPOSIT_SCAN === '1';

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
    storageBackend,
    readinessMaxAgeMs: 5 * 60_000,
    readerOpts: process.env.AGENT_OS_CONCORDIUM_PROXY_BASE_URL
      ? { proxyBaseUrl: process.env.AGENT_OS_CONCORDIUM_PROXY_BASE_URL.trim() }
      : undefined,
  });

  const isOrderEngineReadable = () => {
    if (!orderEnginePath) return null;
    if (!existsSync(orderEnginePath)) return false;
    let probeEngine = null;
    try {
      probeEngine = new AuthoritativeOrderEngine({
        persistPath: orderEnginePath,
        storageBackend,
        requireCryptographicVerification: false,
      });
      probeEngine.listBudgetsForOwner('__readiness_probe__');
      return true;
    } catch {
      return false;
    } finally {
      probeEngine?.close();
    }
  };

  let lastSuccessfulScanAt = null;
  let busy = false;
  async function tick() {
    if (busy) return true;
    busy = true;
    const telemetry = {
      lastScanOk: null,
      lastScanAt: lastSuccessfulScanAt,
      lastReconcileOk: false,
      orderEngineReadable: isOrderEngineReadable(),
      refusedPayoutCount: 0,
      lastTickError: null,
    };
    let latestReadiness = null;
    try {
      latestReadiness = await worker.verifyReadiness(false);
      writeReadinessSnapshot(readinessFile, latestReadiness, treasuryAddress, telemetry);

      await worker.reconcileInFlightPayouts();
      telemetry.lastReconcileOk = true;
      if (!skipDepositScan) {
        await worker.scanDeposits();
        telemetry.lastScanOk = true;
        lastSuccessfulScanAt = new Date().toISOString();
        telemetry.lastScanAt = lastSuccessfulScanAt;
      }

      if (latestReadiness.verified) {
        for (const w of worker.ledger.listWithdrawals()) {
          if (w.status === 'pending_payout') {
            const ownerBal = worker.ledger.getOwnerBalances(w.ownerDid);
            if (!ownerBal.pinnedOriginAddress || ownerBal.pinnedOriginAddress !== w.pinnedDestinationAddress) {
              telemetry.refusedPayoutCount += 1;
              console.error(
                `[agent-os-payout-worker] Refusing withdrawal ${w.withdrawalId}: destination does not match pinned owner origin.`,
              );
              continue;
            }
            await worker.executeWithdrawalPayout(w.withdrawalId);
          }
        }
        for (const p of worker.ledger.listSellerPayouts()) {
          if (p.status === 'pending_payout') {
            const sellerAuth = verifySellerPayoutAuthorization(p, orderEnginePath, requireOrderEngine, worker.ledger);
            if (!sellerAuth.ok) {
              telemetry.refusedPayoutCount += 1;
              console.error(
                `[agent-os-payout-worker] Refusing seller payout ${p.payoutId}: ${sellerAuth.reason}`,
              );
              continue;
            }
            await worker.executeSellerPayout(p.payoutId);
          }
        }
        for (const ext of worker.ledger.listExternalPayouts()) {
          if (ext.status === 'cancelled' && orderEnginePath) {
            // Restart reconciliation: idempotently release Spend Control reservation for any already-cancelled unsent payout!
            const reconcileEngine = new AuthoritativeOrderEngine({
              persistPath: orderEnginePath,
              storageBackend,
              requireCryptographicVerification: false,
            });
            try {
              const ord = reconcileEngine.getOrderStatus(ext.orderId);
              if (ord && ord.reservationActive && (ord.status === 'submitted' || ord.status === 'reserved' || ord.status === 'authorized')) {
                await reconcileEngine.releaseUnsentHostedExternalOrder(
                  ext.orderId,
                  ext.cancelReason || 'Unsent external payout cancelled before broadcast',
                );
              }
            } catch {
              // Ignore non-hosted or already-broadcast orders
            } finally {
              reconcileEngine.close?.();
            }
            continue;
          }
          if (ext.status === 'pending_payout') {
            const authCheck = verifyExternalPayoutAuthorization(ext, orderEnginePath, requireOrderEngine);
            if (!authCheck.ok) {
              telemetry.refusedPayoutCount += 1;
              console.error(
                `[agent-os-payout-worker] Refusing external payout ${ext.payoutId}: ${authCheck.reason}`,
              );
              // Release conclusively UNSENT hold ONCE (BOTH ledger hold AND Spend Control reservation!) when policy
              // version rotated / budget revoked / expired (after reconcileInFlightPayouts() & confirming zero nonce/txHash!).
              if (authCheck.terminal && !ext.payoutTxHash && !ext.nonce) {
                try {
                  worker.ledger.cancelUnsentExternalPayout(ext.payoutId, authCheck.reason);
                  if (orderEnginePath) {
                    const releaseEngine = new AuthoritativeOrderEngine({
                      persistPath: orderEnginePath,
                      storageBackend,
                      requireCryptographicVerification: false,
                    });
                    try {
                      await releaseEngine.releaseUnsentHostedExternalOrder(ext.orderId, authCheck.reason);
                    } finally {
                      releaseEngine.close?.();
                    }
                  }
                } catch (cancelErr) {
                  console.error(
                    `[agent-os-payout-worker] Could not release unsent external payout ${ext.payoutId}: ${cancelErr instanceof Error ? cancelErr.message : String(cancelErr)}`,
                  );
                }
              }
              continue;
            }
            await worker.executeExternalMerchantPayout({
              orderId: ext.orderId,
              ownerDid: ext.ownerDid,
              destinationAddress: ext.destinationAddress,
              amountAtomic: ext.amountAtomic,
              feePayer: ext.feePayer,
              maxBuyerFeeAtomic: authCheck.maxBuyerFeeAtomic,
            });
          }
        }
      } else if (runOnce) {
        console.error(`[agent-os-payout-worker] Readiness verification failed: ${latestReadiness.reason || 'unverified'}`);
        return false;
      }
      writeReadinessSnapshot(readinessFile, latestReadiness, treasuryAddress, telemetry);
      return true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      telemetry.lastTickError = errMsg;
      if (!skipDepositScan && telemetry.lastScanOk === null) telemetry.lastScanOk = false;
      console.error(`[agent-os-payout-worker] Tick error: ${errMsg}`);
      writeReadinessSnapshot(readinessFile, latestReadiness, treasuryAddress, telemetry);
      return false;
    } finally {
      busy = false;
    }
  }

  console.error(`[agent-os-payout-worker] Starting isolated payout worker (${network}, poll=${pollIntervalMs}ms)`);
  const firstOk = await tick();
  if (runOnce) {
    worker.close();
    process.exit(firstOk ? 0 : 1);
  }
  const timer = setInterval(() => {
    void tick();
  }, pollIntervalMs);
  process.on('SIGINT', () => {
    clearInterval(timer);
    worker.close();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    clearInterval(timer);
    worker.close();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
