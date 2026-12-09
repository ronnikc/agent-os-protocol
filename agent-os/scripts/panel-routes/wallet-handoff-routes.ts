// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Interactive Non-Custodial Browser Wallet & Passkey Handoff Routes (`AO-10A` / `R10-01`).
 *
 * Serves:
 *   - `POST /api/wallet-handoff/start` (enriching `decision_sign` sessions with canonical
 *     `receipt_payload`, `canonical_bytes_base64`, `payload_digest`, and verbatim `terms`)
 *   - `GET  /api/wallet-handoff/status`
 *   - `POST /api/wallet-handoff/complete`
 *   - `GET  /wallet-handoff?nonce=...` (CSP-hardened signing page supporting Concordium
 *     Browser Wallet `window.concordium` and WebCrypto ECDSA P-256 `ES256` signing)
 */

import { randomBytes } from 'node:crypto';
import {
  buildDecisionReceiptPayload,
  canonicalDecisionReceiptBytes,
  computeDecisionReceiptPayloadDigest,
  computeRequestTermsDigest,
  extractRequestMandateRef,
  extractRequestTerms,
  type DecisionOutcome,
  type WalletHandoffAction,
  type WalletHandoffManager,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '@agent-os/lobby-server';
import type { PanelRouteContext } from './types.js';

export interface WalletHandoffRouteDeps {
  walletHandoffManager: WalletHandoffManager;
  localLobbyId: string;
  localLobbyStore: LobbyStore;
  getBoundPort: () => number;
}

function escapeJsonForHtmlScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function renderWalletHandoffHtml(params: {
  cspNonce: string;
  nonce: string;
  sessionData: Record<string, unknown> | null;
}): string {
  const safeJson = escapeJsonForHtmlScript(params.sessionData ?? { status: 'missing', nonce: params.nonce });
  const deepLink = `agent-os://handoff-complete?nonce=${encodeURIComponent(params.nonce)}`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent OS — Non-Custodial Wallet &amp; Passkey Handoff</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;background:#0b1220;color:#e6eefc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;box-sizing:border-box}
.card{max-width:600px;width:100%;background:#111c32;border:1px solid #243656;border-radius:14px;padding:28px;box-shadow:0 12px 32px rgba(0,0,0,.4)}
h1{font-size:20px;margin:0 0 8px}
p{font-size:13px;color:#9db2d4;line-height:1.55;margin:8px 0}
code,pre{color:#00e5d4;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.terms-box{margin:14px 0;padding:12px;border:1px solid #243656;border-radius:8px;background:#09101d;font-size:12px}
.terms-box pre{margin:6px 0 0;white-space:pre-wrap;word-break:break-word;font-size:11px;color:#dbeafe}
.actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:16px}
.btn{background:#00e5d4;color:#061220;border:none;border-radius:8px;padding:10px 16px;font-weight:700;cursor:pointer;font-size:13px;text-decoration:none;display:inline-block}
.btn-secondary{background:#1e293b;color:#e6eefc;border:1px solid #334155}
.btn:disabled{opacity:.5;cursor:not-allowed}
.status{margin-top:14px;padding:10px 12px;border-radius:8px;background:#0f172a;border:1px solid #243656;font-size:12px;color:#cbd5e1}
</style>
</head>
<body>
<div class="card">
  <h1>Agent OS — Non-Custodial Wallet &amp; Passkey Signing</h1>
  <p>Keys remain strictly inside your browser wallet extension or OS authenticator — Agent OS never accesses private keys or seeds.</p>
  <div id="summary" class="terms-box" hidden></div>
  <div id="actions" class="actions" hidden>
    <button id="btn-sign-concordium" type="button" class="btn">Sign with Concordium Wallet</button>
    <button id="btn-sign-es256" type="button" class="btn btn-secondary">Sign with Browser Passkey (ES256)</button>
  </div>
  <div id="status" class="status" role="status">Loading handoff session…</div>
  <div class="actions">
    <a class="btn btn-secondary" href="${deepLink}">Return to Agent OS Desktop</a>
  </div>
</div>
<script id="handoff-data" type="application/json">${safeJson}</script>
<script nonce="${params.cspNonce}">
(function () {
  const data = JSON.parse(document.getElementById('handoff-data').textContent || '{}');
  const statusEl = document.getElementById('status');
  const summaryEl = document.getElementById('summary');
  const actionsEl = document.getElementById('actions');
  const btnCcd = document.getElementById('btn-sign-concordium');
  const btnEs = document.getElementById('btn-sign-es256');

  function setStatus(msg) {
    statusEl.textContent = msg;
  }

  function toBase64Url(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  }

  function fromBase64(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function spkiToPem(spkiBuf) {
    const b64 = btoa(String.fromCharCode(...new Uint8Array(spkiBuf)));
    const lines = b64.match(/.{1,64}/g) || [];
    return '-----BEGIN PUBLIC KEY-----\\n' + lines.join('\\n') + '\\n-----END PUBLIC KEY-----\\n';
  }

  if (data.status !== 'pending') {
    setStatus('This handoff link is missing, expired, or already completed.');
    return;
  }

  const p = data.payload || {};
  summaryEl.hidden = false;
  const heading = document.createElement('strong');
  heading.textContent = 'Action: ' + String(data.action || '') + (p.decision ? ' (' + String(p.decision).toUpperCase() + ')' : '');
  summaryEl.appendChild(heading);

  const metaPre = document.createElement('pre');
  metaPre.textContent = JSON.stringify({
    request_id: p.request_id || undefined,
    mandate_ref: p.mandate_ref || undefined,
    terms_digest: p.terms_digest || undefined,
    terms: p.terms || undefined,
    receipt_payload: p.receipt_payload || undefined,
  }, null, 2);
  summaryEl.appendChild(metaPre);

  if (data.action === 'decision_sign' && p.receipt_payload && p.canonical_bytes_base64) {
    actionsEl.hidden = false;
    setStatus('Verify the exact terms above, then sign with your Concordium Wallet or Browser ES256 key.');
  } else {
    setStatus('Ready to complete signing in your system browser.');
  }

  async function submitCompletion(completion) {
    const res = await fetch('/api/wallet-handoff/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: data.nonce, ...completion }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || !out.ok) {
      throw new Error(out.error || 'Could not complete handoff.');
    }
    btnCcd.disabled = true;
    btnEs.disabled = true;
    setStatus('Signed receipt delivered to Agent OS Panel. You may return to the Panel now.');
  }

  btnCcd.addEventListener('click', async () => {
    try {
      const provider = window.concordium;
      if (!provider || typeof provider.connect !== 'function' || typeof provider.signMessage !== 'function') {
        setStatus('Concordium Browser Wallet extension not detected in this browser. Install it or use Browser Passkey (ES256).');
        return;
      }
      setStatus('Connecting to Concordium Browser Wallet…');
      const account = await provider.connect();
      if (!account) throw new Error('Wallet connection cancelled.');
      const canonicalBytes = fromBase64(p.canonical_bytes_base64);
      const canonicalText = new TextDecoder().decode(canonicalBytes);
      setStatus('Approve the signature prompt in your Concordium Wallet…');
      const sigMap = await provider.signMessage(account, canonicalText);
      const receipt = {
        payload: { ...p.receipt_payload, decided_by: account },
        payload_digest: p.payload_digest,
        signer: { scheme: 'concordium-account', id: account },
        signature: JSON.stringify(sigMap),
        metadata: { account_signature: sigMap },
      };
      await submitCompletion({ accountAddress: account, decision_receipt: receipt });
    } catch (err) {
      setStatus('Concordium signing failed: ' + (err && err.message ? err.message : String(err)));
    }
  });

  btnEs.addEventListener('click', async () => {
    try {
      if (!crypto || !crypto.subtle) throw new Error('WebCrypto subtle API unavailable in this browser context.');
      setStatus('Signing canonical receipt bytes with Browser ES256 key…');
      const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      const canonicalBytes = fromBase64(p.canonical_bytes_base64);
      const sigBuf = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, canonicalBytes);
      const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
      const pubPem = spkiToPem(spki);
      const receipt = {
        payload: p.receipt_payload,
        payload_digest: p.payload_digest,
        signer: {
          scheme: 'es256',
          id: p.receipt_payload.decided_by || 'browser-passkey',
          public_key: pubPem,
        },
        signature: toBase64Url(new Uint8Array(sigBuf)),
      };
      await submitCompletion({ decision_receipt: receipt });
    } catch (err) {
      setStatus('ES256 signing failed: ' + (err && err.message ? err.message : String(err)));
    }
  });
})();
</script>
</body>
</html>`;
}

export async function handleWalletHandoffRoutes(
  ctx: PanelRouteContext,
  deps: WalletHandoffRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, broadcastWs } = ctx;
  const { walletHandoffManager, localLobbyId, localLobbyStore, getBoundPort } = deps;

  if (path === '/api/wallet-handoff/start' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const action = (body.action as WalletHandoffAction) || 'concordium_sign';
    if (!['concordium_sign', 'cis8004_mint', 'derived_passkey_verify', 'decision_sign'].includes(action)) {
      sendJson(res, { error: `Unsupported wallet handoff action: ${String(body.action)}` }, 400, req);
      return true;
    }

    let payload =
      body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
        ? { ...(body.payload as Record<string, unknown>) }
        : undefined;

    if (action === 'decision_sign' && payload && typeof payload.request_id === 'string') {
      const stored = await localLobbyStore.getLobbyRequest(localLobbyId, payload.request_id);
      if (stored) {
        const decision = (
          payload.decision === 'rejected'
            ? 'rejected'
            : payload.decision === 'deferred'
              ? 'deferred'
              : 'approved'
        ) as DecisionOutcome;
        const mandateRef = extractRequestMandateRef(stored);
        const terms = extractRequestTerms(stored);
        const termsDigest = (stored.terms_digest || computeRequestTermsDigest(stored)).toLowerCase();
        const decidedAt = new Date().toISOString();
        const decidedBy =
          typeof payload.decided_by === 'string' && payload.decided_by.trim()
            ? payload.decided_by.trim()
            : 'panel-wallet';
        const receiptPayload = buildDecisionReceiptPayload({
          request_id: stored.request_id,
          lobby_id: localLobbyId,
          decision,
          agent_id: stored.agent_id,
          mandate_ref: mandateRef,
          terms_digest: termsDigest,
          decided_by: decidedBy,
          decided_at: decidedAt,
        });
        const canonicalBytes = canonicalDecisionReceiptBytes(receiptPayload);
        const payloadDigest = computeDecisionReceiptPayloadDigest(receiptPayload);
        payload = {
          ...payload,
          title: stored.title,
          agent_id: stored.agent_id,
          decision,
          ...(mandateRef ? { mandate_ref: mandateRef } : {}),
          ...(terms ? { terms } : {}),
          terms_digest: termsDigest,
          receipt_payload: receiptPayload,
          canonical_bytes_base64: canonicalBytes.toString('base64'),
          payload_digest: payloadDigest,
        };
      }
    }

    try {
      const session = walletHandoffManager.start(action, payload);
      sendJson(
        res,
        {
          ok: true,
          nonce: session.nonce,
          action: session.action,
          expiresAt: session.expiresAt,
          browserUrl: `http://127.0.0.1:${getBoundPort()}/wallet-handoff?nonce=${encodeURIComponent(session.nonce)}`,
          deepLinkReturn: `agent-os://handoff-complete?nonce=${encodeURIComponent(session.nonce)}`,
        },
        200,
        req,
      );
    } catch (err) {
      sendJson(res, { error: err instanceof Error ? err.message : 'Failed to create handoff session.' }, 400, req);
    }
    return true;
  }

  if (path === '/api/wallet-handoff/status' && method === 'GET') {
    const nonce = url.searchParams.get('nonce') || '';
    const session = walletHandoffManager.get(nonce);
    if (!session) {
      sendJson(res, { error: 'Handoff session not found.' }, 404, req);
      return true;
    }
    sendJson(res, { ok: true, session }, 200, req);
    return true;
  }

  if (path === '/api/wallet-handoff/complete' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin wallet handoff rejected.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const nonce = typeof body.nonce === 'string' ? body.nonce.trim() : '';
    const outcome = walletHandoffManager.complete(nonce, body as Record<string, unknown>);
    if (!outcome.ok) {
      sendJson(res, { error: outcome.error }, outcome.status, req);
      return true;
    }
    broadcastWs('wallet-handoff-complete', {
      nonce: outcome.session.nonce,
      action: outcome.session.action,
      result: outcome.session.result,
    });
    sendJson(
      res,
      {
        ok: true,
        session: outcome.session,
        deepLinkReturn: `agent-os://handoff-complete?nonce=${encodeURIComponent(outcome.session.nonce)}`,
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/wallet-handoff' && method === 'GET') {
    const nonce = url.searchParams.get('nonce') || '';
    const session = walletHandoffManager.get(nonce);
    const cspNonce = randomBytes(16).toString('base64');
    const html = renderWalletHandoffHtml({
      cspNonce,
      nonce,
      sessionData: session
        ? {
            nonce: session.nonce,
            action: session.action,
            status: session.status,
            expiresAt: session.expiresAt,
            payload: session.payload,
          }
        : null,
    });
    res.writeHead(session ? 200 : 404, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${cspNonce}'; style-src 'unsafe-inline'; connect-src 'self'`,
    });
    res.end(html);
    return true;
  }

  return false;
}
