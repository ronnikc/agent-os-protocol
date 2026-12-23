// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Fail-Closed Air-Gapped Cryptographic Artifact Verifier (/verify/).
 *
 * Supports:
 *  - Ed25519 (W3C WebCrypto)
 *  - ECDSA P-256 / ES256 (W3C WebCrypto)
 *  - NIST FIPS-204 ML-DSA-65 (bundled pure-JS noble/post-quantum)
 *  - NIST FIPS-205 SLH-DSA-SHA2-128s (bundled pure-JS noble/post-quantum)
 *
 * Security invariants:
 *  - Zero network calls (`connect-src 'none'`).
 *  - Never returns `verifiedOffline: true` for unsigned JSON or unpinned keys.
 *  - Enforces expiry (`Stale`) and rejects unknown algorithms (`Unsupported`).
 *  - Zero innerHTML with dynamic data; uses DOM APIs + `textContent` only.
 */

import { verifyMlDsa65, verifySlhDsaSha2_128s } from '../try/pq-browser-verifier.mjs';
import { copyCodeWithFallback } from '../shared/site-shell.js';

const enc = new TextEncoder();

export function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .filter((k) => value[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalizeJson(value[k])}`)
    .join(',')}}`;
}

export function bytesToHex(bytes) {
  return Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function decodeBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (typeof input !== 'string') return null;
  const trimmed = input.trim().replace(/^0x/i, '');
  if (!trimmed) return null;
  if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0) {
    const out = new Uint8Array(trimmed.length / 2);
    for (let i = 0; i < out.length; i += 1) {
      out[i] = parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }
  try {
    const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const bin = globalThis.atob(normalized + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function parsePinnedKeys(rawPinned) {
  if (Array.isArray(rawPinned)) {
    return rawPinned
      .map((entry) => decodeBytes(String(entry)))
      .filter(Boolean)
      .map((b) => bytesToHex(b));
  }
  const text = String(rawPinned || '').trim();
  if (!text) return [];
  const hexSet = new Set();
  for (const rawLine of text.split(/\r?\n|,/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    const candidate = eqIdx > 0 ? line.slice(eqIdx + 1).trim() : line;
    const decoded = decodeBytes(candidate);
    if (decoded && decoded.length >= 16) {
      hexSet.add(bytesToHex(decoded));
    }
  }
  return Array.from(hexSet);
}

async function sha256Hex(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return bytesToHex(new Uint8Array(digest));
}

async function verifySignatureBytes(algorithm, pubKeyBytes, sigBytes, messageBytes) {
  const alg = String(algorithm || '').trim().toLowerCase();
  if (alg === 'ed25519') {
    if (pubKeyBytes.length !== 32 || sigBytes.length !== 64) {
      return { supported: true, valid: false, reason: 'Ed25519 requires a 32-byte public key and 64-byte signature.' };
    }
    const key = await globalThis.crypto.subtle.importKey('raw', pubKeyBytes, { name: 'Ed25519' }, false, ['verify']);
    const valid = await globalThis.crypto.subtle.verify('Ed25519', key, sigBytes, messageBytes);
    return { supported: true, valid, reason: valid ? 'Ed25519 signature matched.' : 'Ed25519 signature mismatch.' };
  }
  if (alg === 'es256' || alg === 'ecdsa-p256' || alg === 'p-256') {
    if (pubKeyBytes.length !== 65 || sigBytes.length !== 64) {
      return { supported: true, valid: false, reason: 'ES256 requires a 65-byte uncompressed P-256 public key and 64-byte raw signature.' };
    }
    const key = await globalThis.crypto.subtle.importKey(
      'raw',
      pubKeyBytes,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const valid = await globalThis.crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sigBytes, messageBytes);
    return { supported: true, valid, reason: valid ? 'ES256 signature matched.' : 'ES256 signature mismatch.' };
  }
  if (alg === 'ml-dsa-65' || alg === 'fips-204' || alg === 'mldsa65') {
    const valid = verifyMlDsa65(sigBytes, messageBytes, pubKeyBytes);
    return { supported: true, valid, reason: valid ? 'ML-DSA-65 (FIPS-204) signature matched.' : 'ML-DSA-65 signature mismatch.' };
  }
  if (alg === 'slh-dsa-sha2-128s' || alg === 'fips-205' || alg === 'slhdsa128s') {
    const valid = verifySlhDsaSha2_128s(sigBytes, messageBytes, pubKeyBytes);
    return { supported: true, valid, reason: valid ? 'SLH-DSA-SHA2-128s (FIPS-205) signature matched.' : 'SLH-DSA-SHA2-128s signature mismatch.' };
  }
  return { supported: false, valid: false, reason: `Unsupported signature algorithm: ${algorithm || '(empty)'}` };
}

function extractSigningTarget(obj) {
  if (obj && typeof obj === 'object' && obj.payload && typeof obj.payload === 'object') {
    return obj.payload;
  }
  const clone = { ...obj };
  delete clone.signature;
  delete clone.sig;
  delete clone.algorithm;
  delete clone.alg;
  delete clone.publicKey;
  delete clone.signerPublicKey;
  delete clone.pq_cosignature;
  delete clone.pqCosignature;
  return clone;
}

/**
 * Pure, deterministic, fail-closed offline artifact verifier.
 * Never returns verifiedOffline=true unless cryptographic signature(s) verify
 * mathematically against at least one pinned trusted public key and the
 * artifact is not expired.
 */
export async function verifyArtifactOffline(rawJson, options = {}) {
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const pinnedKeys = parsePinnedKeys(options.pinnedKeys ?? options.trustedKeys ?? '');
  const pqEngineReady = typeof verifyMlDsa65 === 'function' && typeof verifySlhDsaSha2_128s === 'function';

  let parsed;
  try {
    parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  } catch (err) {
    return {
      verifiedOffline: false,
      verdict: 'Unverified',
      verdictClass: 'unverified',
      symbol: '○',
      code: 'INVALID_JSON',
      reason: `Malformed JSON artifact: ${err?.message || 'parse failed'}`,
      nistFips204And205EngineReady: pqEngineReady,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      verifiedOffline: false,
      verdict: 'Unverified',
      verdictClass: 'unverified',
      symbol: '○',
      code: 'INVALID_ENVELOPE',
      reason: 'Artifact must be a JSON object containing a payload and cryptographic signature.',
      nistFips204And205EngineReady: pqEngineReady,
    };
  }

  const targetPayload = extractSigningTarget(parsed);
  const canonicalPayload = canonicalizeJson(targetPayload);
  const canonicalBytes = enc.encode(canonicalPayload);
  const sha256 = await sha256Hex(canonicalBytes);
  const detectedArtifactKind =
    parsed?.payload?.schema || parsed?.schema || (parsed?.payload?.version === 1 ? 'decision-receipt/v1' : 'unknown');

  const rawSig = parsed.signature ?? parsed.sig ?? null;
  const rawAlg = parsed.algorithm ?? parsed.alg ?? (rawSig && typeof rawSig === 'object' ? rawSig.algorithm ?? rawSig.alg : null);
  const rawPubKey =
    parsed.publicKey ??
    parsed.signerPublicKey ??
    (rawSig && typeof rawSig === 'object' ? rawSig.publicKey : null);
  const sigValue = rawSig && typeof rawSig === 'object' ? rawSig.value ?? rawSig.sig ?? rawSig.signature : rawSig;

  if (!sigValue) {
    return {
      verifiedOffline: false,
      verdict: 'Unverified',
      verdictClass: 'unverified',
      symbol: '○',
      code: 'UNSIGNED_ARTIFACT',
      detectedArtifactKind,
      sha256,
      nistFips204And205EngineReady: pqEngineReady,
      reason: 'No cryptographic signature present. Computing a SHA-256 hash alone never verifies signer authenticity.',
      proofScopeNote: 'Hash computed only — artifact is unverified.',
    };
  }

  const sigBytes = decodeBytes(sigValue);
  if (!sigBytes) {
    return {
      verifiedOffline: false,
      verdict: 'Unverified',
      verdictClass: 'unverified',
      symbol: '○',
      code: 'MALFORMED_SIGNATURE',
      detectedArtifactKind,
      sha256,
      nistFips204And205EngineReady: pqEngineReady,
      reason: 'Signature must be valid hex or base64url bytes.',
    };
  }

  if (pinnedKeys.length === 0) {
    return {
      verifiedOffline: false,
      verdict: 'Unverified',
      verdictClass: 'unverified',
      symbol: '○',
      code: 'UNPINNED_SIGNER',
      detectedArtifactKind,
      sha256,
      algorithm: rawAlg || 'unspecified',
      nistFips204And205EngineReady: pqEngineReady,
      reason: 'Fail-closed: supply at least one pinned trusted signer public key before accepting any signature.',
      proofScopeNote: 'Embedded self-declared public keys are never trusted automatically.',
    };
  }

  const declaredPubBytes = rawPubKey ? decodeBytes(rawPubKey) : null;
  const declaredPubHex = declaredPubBytes ? bytesToHex(declaredPubBytes) : null;

  if (declaredPubHex && !pinnedKeys.includes(declaredPubHex)) {
    return {
      verifiedOffline: false,
      verdict: 'Unverified',
      verdictClass: 'unverified',
      symbol: '○',
      code: 'SIGNER_NOT_PINNED',
      detectedArtifactKind,
      sha256,
      algorithm: rawAlg || 'unspecified',
      declaredSignerHex: declaredPubHex,
      nistFips204And205EngineReady: pqEngineReady,
      reason: 'Artifact signer public key does not match any pinned trusted key.',
    };
  }

  const candidateHexKeys = declaredPubHex ? [declaredPubHex] : pinnedKeys;
  const algorithm = rawAlg || 'Ed25519';

  let matchedKeyHex = null;
  let lastReason = 'Signature verification failed.';
  let anySupported = false;

  for (const keyHex of candidateHexKeys) {
    const keyBytes = decodeBytes(keyHex);
    if (!keyBytes) continue;
    const res = await verifySignatureBytes(algorithm, keyBytes, sigBytes, canonicalBytes);
    if (!res.supported) {
      return {
        verifiedOffline: false,
        verdict: 'Unsupported',
        verdictClass: 'unsupported',
        symbol: '⊘',
        code: 'UNSUPPORTED_ALGORITHM',
        detectedArtifactKind,
        sha256,
        algorithm,
        nistFips204And205EngineReady: pqEngineReady,
        reason: res.reason,
      };
    }
    anySupported = true;
    lastReason = res.reason;
    if (res.valid) {
      matchedKeyHex = keyHex;
      break;
    }
  }

  if (!anySupported || !matchedKeyHex) {
    return {
      verifiedOffline: false,
      verdict: 'Unverified',
      verdictClass: 'unverified',
      symbol: '○',
      code: 'SIGNATURE_INVALID',
      detectedArtifactKind,
      sha256,
      algorithm,
      nistFips204And205EngineReady: pqEngineReady,
      reason: `Cryptographic signature mismatch: ${lastReason}`,
    };
  }

  // Optional PQ co-signature check (fail-closed if present)
  const pqCosig = parsed.pq_cosignature ?? parsed.pqCosignature ?? null;
  let pqVerified = false;
  if (pqCosig && typeof pqCosig === 'object') {
    const pqAlg = pqCosig.algorithm || pqCosig.alg || 'ML-DSA-65';
    const pqSigBytes = decodeBytes(pqCosig.signature || pqCosig.value || '');
    const pqPubBytes = decodeBytes(pqCosig.publicKey || '');
    if (!pqSigBytes || !pqPubBytes) {
      return {
        verifiedOffline: false,
        verdict: 'Unverified',
        verdictClass: 'unverified',
        symbol: '○',
        code: 'PQ_COSIG_MALFORMED',
        detectedArtifactKind,
        sha256,
        algorithm,
        nistFips204And205EngineReady: pqEngineReady,
        reason: 'Hybrid post-quantum co-signature envelope is malformed.',
      };
    }
    const pqPubHex = bytesToHex(pqPubBytes);
    if (!pinnedKeys.includes(pqPubHex)) {
      return {
        verifiedOffline: false,
        verdict: 'Unverified',
        verdictClass: 'unverified',
        symbol: '○',
        code: 'PQ_SIGNER_NOT_PINNED',
        detectedArtifactKind,
        sha256,
        algorithm,
        nistFips204And205EngineReady: pqEngineReady,
        reason: 'Hybrid post-quantum co-signer public key is not in the pinned key set.',
      };
    }
    const pqRes = await verifySignatureBytes(pqAlg, pqPubBytes, pqSigBytes, canonicalBytes);
    if (!pqRes.supported) {
      return {
        verifiedOffline: false,
        verdict: 'Unsupported',
        verdictClass: 'unsupported',
        symbol: '⊘',
        code: 'PQ_UNSUPPORTED_ALGORITHM',
        detectedArtifactKind,
        sha256,
        algorithm: pqAlg,
        nistFips204And205EngineReady: pqEngineReady,
        reason: pqRes.reason,
      };
    }
    if (!pqRes.valid) {
      return {
        verifiedOffline: false,
        verdict: 'Unverified',
        verdictClass: 'unverified',
        symbol: '○',
        code: 'PQ_SIGNATURE_INVALID',
        detectedArtifactKind,
        sha256,
        algorithm: pqAlg,
        nistFips204And205EngineReady: pqEngineReady,
        reason: pqRes.reason,
      };
    }
    pqVerified = true;
  }

  // Expiry check (`Stale` verdict when expired even if math matched)
  const expiresAtRaw = targetPayload.expiresAt ?? parsed.expiresAt ?? null;
  if (expiresAtRaw) {
    const expiresMs = Date.parse(String(expiresAtRaw));
    if (Number.isFinite(expiresMs) && expiresMs < nowMs) {
      return {
        verifiedOffline: false,
        verdict: 'Stale',
        verdictClass: 'stale',
        symbol: '⏱',
        code: 'ARTIFACT_EXPIRED',
        detectedArtifactKind,
        sha256,
        algorithm,
        verifiedPinnedSignerHex: matchedKeyHex,
        expiresAt: String(expiresAtRaw),
        nistFips204And205EngineReady: pqEngineReady,
        reason: `Signature matched pinned key, but artifact expired at ${expiresAtRaw}.`,
      };
    }
  }

  return {
    verifiedOffline: true,
    verdict: 'Verified (offline)',
    verdictClass: 'verified',
    symbol: '✓',
    code: 'VERIFIED_OFFLINE',
    detectedArtifactKind,
    sha256,
    algorithm,
    verifiedPinnedSignerHex: matchedKeyHex,
    hasPqCosignature: Boolean(pqCosig),
    pqCosignatureVerified: pqVerified,
    nistFips204And205EngineReady: pqEngineReady,
    reason: 'Cryptographic signature verified locally against a pinned trusted key.',
    proofScopeNote:
      'Proves integrity and pinned-key signature of this artifact ONLY. Does not prove payment settlement, fee sponsorship, artifact delivery, buyer entitlement, live availability, or human acceptance.',
  };
}

async function buildLiveWebCryptoSample(tamper) {
  const keyPair = await globalThis.crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pubRaw = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', keyPair.publicKey));
  const pubHex = bytesToHex(pubRaw);
  const payload = {
    schema: 'agent-os/decision-receipt/v2',
    version: 2,
    receiptId: 'rcpt-sample-offline-001',
    action: 'approve_spend_policy',
    spendMode: 'browse-only',
    maxSpendUsd: 0,
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  };
  const canonical = canonicalizeJson(payload);
  const sigBuf = await globalThis.crypto.subtle.sign('Ed25519', keyPair.privateKey, enc.encode(canonical));
  const artifact = {
    payload: tamper ? { ...payload, maxSpendUsd: 999 } : payload,
    algorithm: 'Ed25519',
    publicKey: pubHex,
    signature: bytesToHex(new Uint8Array(sigBuf)),
  };
  return { artifactJson: JSON.stringify(artifact, null, 2), pinnedKeyHex: pubHex };
}

export function initVerifierPage(doc = globalThis.document) {
  if (!doc) return;
  const fileInput = doc.getElementById('artifactFile');
  const artifactInput = doc.getElementById('artifactInput');
  const pinnedKeysInput = doc.getElementById('pinnedKeysInput');
  const verifyBtn = doc.getElementById('verifyBtn');
  const sampleValidBtn = doc.getElementById('sampleValidBtn');
  const sampleTamperBtn = doc.getElementById('sampleTamperBtn');
  const clearBtn = doc.getElementById('clearBtn');
  const badgeEl = doc.getElementById('verifyBadge');
  const scopeTagEl = doc.getElementById('verifyScopeTag');
  const summaryEl = doc.getElementById('verifySummary');
  const outEl = doc.getElementById('verifyOut');
  const copyBadgeBtn = doc.getElementById('copyBadgeBtn');
  const badgeCode = doc.getElementById('badgeCode');
  const copyBadgeStatus = doc.getElementById('copyBadgeStatus');

  if (!artifactInput || !verifyBtn || !outEl) return;

  const actionButtons = [verifyBtn, sampleValidBtn, sampleTamperBtn, clearBtn].filter(Boolean);

  function setBusy(busy) {
    actionButtons.forEach((btn) => {
      btn.disabled = busy;
    });
  }

  function renderResult(res) {
    if (badgeEl) {
      badgeEl.className = `p41-verdict ${res.verdictClass || 'unverified'}`;
      badgeEl.textContent = `${res.symbol || '○'} ${res.verdict}`;
    }
    if (scopeTagEl) {
      scopeTagEl.textContent = res.code || 'CHECKED';
    }
    if (summaryEl) {
      summaryEl.textContent = res.proofScopeNote ? `${res.reason} ${res.proofScopeNote}` : res.reason;
    }
    outEl.textContent = JSON.stringify(res, null, 2);
  }

  async function runVerify() {
    setBusy(true);
    try {
      const raw = artifactInput.value.trim();
      if (!raw) {
        renderResult({
          verifiedOffline: false,
          verdict: 'Unverified',
          verdictClass: 'unverified',
          symbol: '○',
          code: 'EMPTY_INPUT',
          reason: 'Paste or upload a JSON artifact before verifying.',
        });
        return;
      }
      const result = await verifyArtifactOffline(raw, {
        pinnedKeys: pinnedKeysInput ? pinnedKeysInput.value : '',
      });
      renderResult(result);
    } catch (err) {
      renderResult({
        verifiedOffline: false,
        verdict: 'Unverified',
        verdictClass: 'unverified',
        symbol: '○',
        code: 'VERIFIER_ERROR',
        reason: err?.response?.data?.error || err?.message || 'Verification failed.',
      });
    } finally {
      setBusy(false);
    }
  }

  if (fileInput) {
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      try {
        artifactInput.value = await file.text();
        await runVerify();
      } catch (err) {
        renderResult({
          verifiedOffline: false,
          verdict: 'Unverified',
          verdictClass: 'unverified',
          symbol: '○',
          code: 'FILE_READ_ERROR',
          reason: err?.message || 'Unable to read selected JSON file.',
        });
      }
    });
  }

  verifyBtn.addEventListener('click', () => {
    void runVerify();
  });

  if (sampleValidBtn) {
    sampleValidBtn.addEventListener('click', async () => {
      setBusy(true);
      try {
        const sample = await buildLiveWebCryptoSample(false);
        artifactInput.value = sample.artifactJson;
        if (pinnedKeysInput) pinnedKeysInput.value = sample.pinnedKeyHex;
        const result = await verifyArtifactOffline(sample.artifactJson, { pinnedKeys: sample.pinnedKeyHex });
        renderResult(result);
      } catch (err) {
        renderResult({
          verifiedOffline: false,
          verdict: 'Unsupported',
          verdictClass: 'unsupported',
          symbol: '⊘',
          code: 'WEBCRYPTO_SAMPLE_ERROR',
          reason: err?.message || 'Browser WebCrypto Ed25519 unavailable in this environment.',
        });
      } finally {
        setBusy(false);
      }
    });
  }

  if (sampleTamperBtn) {
    sampleTamperBtn.addEventListener('click', async () => {
      setBusy(true);
      try {
        const sample = await buildLiveWebCryptoSample(true);
        artifactInput.value = sample.artifactJson;
        if (pinnedKeysInput) pinnedKeysInput.value = sample.pinnedKeyHex;
        const result = await verifyArtifactOffline(sample.artifactJson, { pinnedKeys: sample.pinnedKeyHex });
        renderResult(result);
      } catch (err) {
        renderResult({
          verifiedOffline: false,
          verdict: 'Unverified',
          verdictClass: 'unverified',
          symbol: '○',
          code: 'WEBCRYPTO_SAMPLE_ERROR',
          reason: err?.message || 'Unable to construct tampered sample.',
        });
      } finally {
        setBusy(false);
      }
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      artifactInput.value = '';
      if (pinnedKeysInput) pinnedKeysInput.value = '';
      if (fileInput) fileInput.value = '';
      if (badgeEl) {
        badgeEl.className = 'p41-verdict offline';
        badgeEl.textContent = '◌ Offline · Ready';
      }
      if (scopeTagEl) scopeTagEl.textContent = 'Cleared';
      if (summaryEl) {
        summaryEl.textContent = 'Inputs cleared. Paste or upload a JSON artifact and pinned signer key to verify offline.';
      }
      outEl.textContent = 'Ready. Strict fail-closed mode: unsigned JSON and unpinned signers return Unverified.';
    });
  }

  if (copyBadgeBtn && badgeCode) {
    copyBadgeBtn.addEventListener('click', () => {
      void copyCodeWithFallback(copyBadgeBtn, badgeCode, copyBadgeStatus);
    });
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initVerifierPage(document));
  } else {
    initVerifierPage(document);
  }
}
