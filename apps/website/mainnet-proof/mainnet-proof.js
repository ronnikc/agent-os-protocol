// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Concordium Mainnet Proof Pilot client (/mainnet-proof/).
 * Zero PII stored; zero CCD transactions; fail-closed error handling.
 */

const LOBBY_API_BASE = 'https://lobby.agent-os-protocol.com/api/v1/agent-lobby/mainnet-proof';

function detectWallet() {
  if (globalThis.window?.concordium) return Promise.resolve(globalThis.window.concordium);
  return new Promise((resolve) => {
    function finish() {
      clearTimeout(timer);
      globalThis.window.removeEventListener('concordium#initialized', finish);
      resolve(globalThis.window.concordium || null);
    }
    const timer = setTimeout(finish, 3500);
    globalThis.window.addEventListener('concordium#initialized', finish);
  });
}

async function requestProofApi(action, body) {
  const response = await fetch(`${LOBBY_API_BASE}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Agent-OS-Proof': '1' },
    body: JSON.stringify(body),
  });
  let result = {};
  try {
    result = await response.json();
  } catch {
    result = {};
  }
  if (!response.ok) {
    throw new Error(result?.error || result?.message || `Verifier returned HTTP ${response.status}.`);
  }
  return result;
}

export function initMainnetProofPilot(doc = globalThis.document) {
  if (!doc) return;
  const button = doc.getElementById('request-proof');
  const statusEl = doc.getElementById('proof-status');
  const badgeEl = doc.getElementById('proof-verdict-badge');
  if (!button || !statusEl) return;

  function setStatus(badgeClass, badgeText, detail) {
    if (badgeEl) {
      badgeEl.className = `p41-verdict ${badgeClass}`;
      badgeEl.textContent = badgeText;
    }
    statusEl.textContent = detail;
  }

  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      setStatus('offline', '◌ Checking extension', 'Looking for Concordium Wallet for Web in this browser...');
      const wallet = await detectWallet();
      if (!wallet) {
        setStatus(
          'unverified',
          '○ Unverified · Extension not detected',
          'Concordium Wallet for Web was not detected on this page. Enable the browser extension for this origin and reload to try the Mainnet age-range proof.',
        );
        return;
      }
      if (
        typeof wallet.requestVerifiablePresentation !== 'function' ||
        (typeof wallet.connect !== 'function' && typeof wallet.requestAccounts !== 'function')
      ) {
        setStatus(
          'unsupported',
          '⊘ Unsupported wallet API',
          'The connected Concordium Wallet extension does not expose requestVerifiablePresentation. Update the extension and reload.',
        );
        return;
      }

      setStatus('project-run', '⚙ Connecting wallet', 'Approve read-only Mainnet account connection in Concordium Wallet.');
      const account =
        typeof wallet.connect === 'function' ? await wallet.connect() : (await wallet.requestAccounts())[0];
      if (!account) {
        setStatus('unverified', '○ Unverified · No account selected', 'Select an account in Concordium Wallet and try again.');
        return;
      }

      const { challenge, statement } = await requestProofApi('challenge', {});
      setStatus('project-run', '⚙ Waiting for ZKP approval', 'Review and approve the zero-knowledge age-range statement in your wallet.');
      const presentation = await wallet.requestVerifiablePresentation(challenge, statement);
      setStatus('project-run', '⚙ Checking with Concordium Mainnet verifier', 'Submitting zero-PII presentation for verification...');
      const result = await requestProofApi('verify', presentation);
      setStatus(
        'project-run',
        '⚙ Project-run · Proof checked',
        result?.message || 'Mainnet age-range proof verified (zero PII stored, zero CCD spent).',
      );
    } catch (err) {
      setStatus(
        'offline',
        '◌ Offline / Interrupted',
        err?.response?.data?.error || err?.message || 'Unable to complete the Mainnet proof request right now.',
      );
    } finally {
      button.disabled = false;
    }
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initMainnetProofPilot(document));
  } else {
    initMainnetProofPilot(document);
  }
}
