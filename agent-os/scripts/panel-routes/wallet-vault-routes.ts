// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Embedded Concordium Wallet Vault Routes (`Sprint 12.0.0 / AO-12A`).
 *
 * All routes run strictly on loopback, enforce `isAllowedLocalMutation(req)` on every
 * state-changing or signing request, and NEVER return plaintext seeds or private keys
 * (except the one-time `recoverySeedPhraseOnce` returned strictly on `/api/wallet/create`).
 */

import type { DecisionReceiptPayload } from '@agent-os/protocol-core';
import type { ConcordiumNetwork, LocalConcordiumVault } from '@agent-os/local-wallet';
import type { PanelRouteContext } from './types.js';

export interface WalletVaultRouteDeps {
  getVault: () => LocalConcordiumVault;
}

export async function handleWalletVaultRoutes(
  ctx: PanelRouteContext,
  deps: WalletVaultRouteDeps,
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson, isAllowedLocalMutation } = ctx;
  if (!path.startsWith('/api/wallet/') && path !== '/api/wallet') return false;

  const vault = deps.getVault();

  if (path === '/api/wallet/status' && method === 'GET') {
    sendJson(res, { ok: true, wallet: vault.getStatus() }, 200, req);
    return true;
  }

  if (!isAllowedLocalMutation(req)) {
    sendJson(res, { ok: false, error: 'Forbidden origin for local wallet operation.' }, 403, req);
    return true;
  }

  try {
    if (path === '/api/wallet/create' && method === 'POST') {
      const body = await parseBody(req);
      const passphrase = String(body.passphrase ?? '');
      const network: ConcordiumNetwork = body.network === 'testnet' ? 'testnet' : 'mainnet';
      const seedPhrase = typeof body.seedPhrase === 'string' && body.seedPhrase.trim() ? body.seedPhrase : undefined;
      const label = typeof body.label === 'string' ? body.label.trim().slice(0, 80) : undefined;
      const created = vault.create({ passphrase, network, seedPhrase, label });
      sendJson(res, { ok: true, wallet: created.status, recoverySeedPhraseOnce: created.recoverySeedPhraseOnce }, 200, req);
      return true;
    }

    if (path === '/api/wallet/import' && method === 'POST') {
      const body = await parseBody(req);
      const passphrase = String(body.passphrase ?? '');
      const backup = body.backup as any;
      const status = vault.importBackup({ backup, passphrase });
      sendJson(res, { ok: true, wallet: status }, 200, req);
      return true;
    }

    if (path === '/api/wallet/unlock' && method === 'POST') {
      const body = await parseBody(req);
      const passphrase = String(body.passphrase ?? '');
      const status = vault.unlock(passphrase);
      sendJson(res, { ok: true, wallet: status }, 200, req);
      return true;
    }

    if (path === '/api/wallet/lock' && method === 'POST') {
      const status = vault.lock();
      sendJson(res, { ok: true, wallet: status }, 200, req);
      return true;
    }

    if (path === '/api/wallet/network' && method === 'POST') {
      const body = await parseBody(req);
      const network: ConcordiumNetwork = body.network === 'testnet' ? 'testnet' : 'mainnet';
      const status = vault.setNetwork(network);
      sendJson(res, { ok: true, wallet: status }, 200, req);
      return true;
    }

    if (path === '/api/wallet/export-backup' && method === 'POST') {
      const backup = vault.exportBackup();
      sendJson(res, { ok: true, backup }, 200, req);
      return true;
    }

    if (path === '/api/wallet/sign/prepare' && method === 'POST') {
      const body = await parseBody(req);
      const actionRaw = String(body.action ?? 'sign_message');
      const action =
        actionRaw === 'decision_receipt' || actionRaw === 'account_transaction' || actionRaw === 'agent_mint'
          ? actionRaw
          : 'sign_message';
      const summary = String(body.summary ?? '').trim();
      if (!summary) {
        sendJson(res, { ok: false, error: 'A human-readable summary is required before signing.' }, 400, req);
        return true;
      }
      const challenge = vault.requestSigningConfirmation({
        action,
        summary: summary.slice(0, 500),
        termsDigest: typeof body.termsDigest === 'string' ? body.termsDigest : undefined,
        accountAddress: typeof body.accountAddress === 'string' ? body.accountAddress : undefined,
      });
      sendJson(res, { ok: true, challenge }, 200, req);
      return true;
    }

    if (path === '/api/wallet/sign/message' && method === 'POST') {
      const body = await parseBody(req);
      const message = String(body.message ?? '');
      const confirmationToken = String(body.confirmationToken ?? '');
      const accountAddress = typeof body.accountAddress === 'string' ? body.accountAddress : undefined;
      if (!message) {
        sendJson(res, { ok: false, error: 'message is required.' }, 400, req);
        return true;
      }
      const signed = await vault.signMessage({ message, accountAddress, confirmationToken });
      sendJson(res, { ok: true, ...signed }, 200, req);
      return true;
    }

    if (path === '/api/wallet/sign/decision-receipt' && method === 'POST') {
      const body = await parseBody(req);
      const payload = body.payload as DecisionReceiptPayload;
      const confirmationToken = String(body.confirmationToken ?? '');
      const accountAddress = typeof body.accountAddress === 'string' ? body.accountAddress : undefined;
      if (!payload || !payload.request_id || !payload.terms_digest) {
        sendJson(res, { ok: false, error: 'Valid DecisionReceiptPayload is required.' }, 400, req);
        return true;
      }
      const signed = await vault.signDecisionReceipt({ payload, accountAddress, confirmationToken });
      sendJson(res, { ok: true, ...signed }, 200, req);
      return true;
    }

    return false;
  } catch (err) {
    sendJson(
      res,
      { ok: false, error: err instanceof Error ? err.message : 'Local wallet error' },
      400,
      req,
    );
    return true;
  }
}
