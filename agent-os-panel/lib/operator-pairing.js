// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Operator pairing for the legacy Panel page (Sprint 37.4.0 fix wave).
 *
 * The legacy Panel calls no human-only controller route itself, but it is the desktop app's landing
 * page: the Tauri bootstrap hands the Panel's single-use pairing code to this page in the URL FRAGMENT
 * (`#operatorPair=<code>`; a fragment is never sent to any server, log or referrer). This module strips
 * the fragment immediately, POSTs the code once to `/api/workbench/operator/pair`, and keeps the
 * returned per-boot operator session secret in this origin's localStorage under the same key the
 * Workbench (`/workbench/`, same origin) reads. The Workbench then sends it as the
 * `X-Agent-OS-Operator-Session` header on same-origin requests. The secret is never logged, rendered
 * or sent to any other origin; there is no cookie (cookies are not port-isolated).
 */

export const OPERATOR_SESSION_STORAGE_KEY = 'agent-os:operator-session:v1';
const SECRET_RE = /^aosop_[0-9a-f]{64}$/;
const CODE_RE = /^aosop_[0-9a-f]{32,128}$/;

const PAIR_PATH = '/workbench/pair';

function takePairCodeFromFragment() {
  const raw = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  // Desktop bootstrap: `#operatorPair=<code>`. Terminal link when the Workbench UI is not built (the
  // Panel then serves this page at /workbench/pair): `#code=<code>`.
  // (The Panel 302s /workbench/pair to /?operatorPairing=1 when the Workbench UI is not built; the
  // browser carries the fragment across the redirect.)
  const onPairPath = window.location.pathname === PAIR_PATH || new URLSearchParams(window.location.search).get('operatorPairing') === '1';
  const code = params.get('operatorPair') ?? (onPairPath ? params.get('code') : null);
  if (code === null) return null;
  // Strip the fragment from the address bar and history entry before anything else happens.
  window.history.replaceState(null, '', onPairPath ? '/' : window.location.pathname + window.location.search);
  return CODE_RE.test(code) ? code : null;
}

export async function pairFromFragment() {
  let code;
  try {
    code = takePairCodeFromFragment();
  } catch {
    return false;
  }
  if (!code) return false;
  try {
    const res = await fetch('/api/workbench/operator/pair', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ code }),
    });
    if (!res.ok) {
      console.warn(`[operator] desktop pairing refused (HTTP ${res.status}); restart the app to pair again.`);
      return false;
    }
    const body = await res.json();
    if (!body || body.paired !== true || typeof body.operatorSession !== 'string' || !SECRET_RE.test(body.operatorSession)) return false;
    window.localStorage.setItem(OPERATOR_SESSION_STORAGE_KEY, body.operatorSession);
    return true;
  } catch {
    console.warn('[operator] desktop pairing failed; restart the app to pair again.');
    return false;
  }
}

void pairFromFragment();
