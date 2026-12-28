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

const ED25519_SPKI_PREFIX_HEX = '302a300506032b6570032100';

function normalizeSpkiOrRawEd25519Hex(rawEntry) {
  const text = String(rawEntry || '').trim();
  if (!text) return null;
  if (text.includes('BEGIN PUBLIC KEY')) {
    const b64 = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('-----'))
      .join('');
    const der = decodeBytes(b64);
    if (der && der.length === 44 && bytesToHex(der.slice(0, 12)) === ED25519_SPKI_PREFIX_HEX) {
      return bytesToHex(der.slice(12));
    }
    return null;
  }
  const eqIdx = text.indexOf('=');
  const candidate = eqIdx > 0 && !text.endsWith('=') ? text.slice(eqIdx + 1).trim() : text;
  const decoded = decodeBytes(candidate);
  if (!decoded || decoded.length < 16) return null;
  if (decoded.length === 44 && bytesToHex(decoded.slice(0, 12)) === ED25519_SPKI_PREFIX_HEX) {
    return bytesToHex(decoded.slice(12));
  }
  return bytesToHex(decoded);
}

export function parsePinnedKeys(rawPinned) {
  if (Array.isArray(rawPinned)) {
    return Array.from(new Set(rawPinned.map((e) => normalizeSpkiOrRawEd25519Hex(e)).filter(Boolean)));
  }
  let text = String(rawPinned || '').trim();
  if (!text) return [];
  const hexSet = new Set();
  const pemMatches = text.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) || [];
  for (const pem of pemMatches) {
    const h = normalizeSpkiOrRawEd25519Hex(pem);
    if (h) hexSet.add(h);
    text = text.replace(pem, '');
  }
  for (const rawLine of text.split(/\r?\n|,/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const h = normalizeSpkiOrRawEd25519Hex(line);
    if (h) hexSet.add(h);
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
const DR_ENVELOPE_SCHEMA = 'agent-os/delivery-record-envelope/v1';
const DR_RECORD_PREFIX = 'agent-os-delivery-record-v1:';
const DR_ENVELOPE_PREFIX = 'agent-os-delivery-record-envelope-v1:';
const DR_FORBIDDEN_KEY_RE =
  /(api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token|refresh[_-]?token|bearer|vault|credential|signing[_-]?key|authorization|mnemonic|wallet[_-]?seed)/i;
const DR_SECRET_VALUE_RES = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
];

function detectDeliverySecretsBrowser(val, out) {
  if (typeof val === 'string') {
    for (const pat of DR_SECRET_VALUE_RES) {
      if (pat.test(val)) {
        out.push('DELIVERY_SECRET_LEAK_DETECTED');
        return;
      }
    }
    return;
  }
  if (Array.isArray(val)) {
    val.forEach((x) => detectDeliverySecretsBrowser(x, out));
    return;
  }
  if (val && typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      if (DR_FORBIDDEN_KEY_RE.test(k)) {
        out.push('DELIVERY_SECRET_LEAK_DETECTED');
        continue;
      }
      detectDeliverySecretsBrowser(v, out);
    }
  }
}

async function verifyDeliveryRecordEnvelopeOffline(parsed, options, nowMs, pinnedKeys, pqEngineReady) {
  const maxAgeSec = typeof options.maxCheckAgeSeconds === 'number' ? options.maxCheckAgeSeconds : 86_400;
  const reasons = [];
  const addCode = (c) => {
    if (!reasons.includes(c)) reasons.push(c);
  };
  const liveLookup = ['signer_revocation_status', 'current_repository_permissions', 'latest_ci_head_status'];

  const rec = parsed.record;
  const m = parsed.redaction_manifest;
  const nonempty = v => typeof v === 'string' && !!v.trim();
  const malformedManifest = m != null && (m.redaction_schema !== 'agent-os/delivery-redaction-manifest/v1' ||
    !nonempty(m.recipient_scope) || !nonempty(m.exported_by) || !nonempty(m.exported_at) ||
    !/^[a-f0-9]{64}$/i.test(m.source_record_sha256) || !Array.isArray(m.omissions) || !m.omissions.length ||
    m.omissions.some(o => !o || !nonempty(o.field_path) || !nonempty(o.reason) ||
      typeof o.is_required_evidence !== 'boolean' || !/^[a-f0-9]{64}$/i.test(o.omitted_sha256)));
  if (!rec || typeof rec !== 'object' || rec.schema_version !== '1.0' || malformedManifest ||
      !Number.isFinite(nowMs) || !Number.isFinite(maxAgeSec) || maxAgeSec < 0 ||
      !Array.isArray(rec.checks) || rec.checks.some(c => !c || typeof c !== 'object') ||
      (rec.open_items != null && !Array.isArray(rec.open_items))) {
    return {
      verifiedOffline: false,
      overall_acceptable: false,
      verdict: 'Unverified',
      verdictClass: 'unverified',
      symbol: '○',
      code: 'DELIVERY_INVALID_ENVELOPE',
      detectedArtifactKind: 'delivery-record-envelope/v1',
      verdicts: { integrity: 'invalid', coverage: 'invalid', freshness: 'stale', reproduction: 'not_reproducible' },
      reason_codes: ['DELIVERY_INVALID_ENVELOPE'],
      omissions: [],
      requires_live_lookup: liveLookup,
      executed_bundled_code: false,
      made_network_calls: false,
      nistFips204And205EngineReady: pqEngineReady,
      reason: 'Missing or unsupported Delivery Record v1.0 payload.',
    };
  }

  let integrity = 'verified';
  const secrets = [];
  detectDeliverySecretsBrowser(parsed, secrets);
  if (secrets.length > 0) {
    integrity = 'invalid';
    addCode('DELIVERY_SECRET_LEAK_DETECTED');
  }

  const { record_sha256, ...recBody } = rec;
  const expectedRecSha = await sha256Hex(enc.encode(DR_RECORD_PREFIX + canonicalizeJson(recBody)));
  if (!record_sha256 || record_sha256 !== expectedRecSha) {
    integrity = 'tampered';
    addCode('DELIVERY_RECORD_TAMPERED');
  }

  const signingInput =
    DR_ENVELOPE_PREFIX +
    canonicalizeJson({
      envelope_schema: DR_ENVELOPE_SCHEMA,
      record: rec,
      redaction_manifest: parsed.redaction_manifest ?? null,
      reproduction_spec: parsed.reproduction_spec ?? null,
    });
  const expectedEnvDigest = await sha256Hex(enc.encode(signingInput));
  if (!parsed.envelope_digest || parsed.envelope_digest !== expectedEnvDigest) {
    integrity = 'tampered';
    addCode('DELIVERY_RECORD_TAMPERED');
  }

  let trustedSignerId = null;
  const signer = parsed.signer;
  const sigClean = String(parsed.signature || '').trim();
  const signerHex = signer && signer.public_key ? normalizeSpkiOrRawEd25519Hex(signer.public_key) : null;
  const sigBytes = /^[0-9a-fA-F]{128}$/.test(sigClean) ? decodeBytes(sigClean) : null;
  if (!signer || signer.scheme !== 'ed25519' || typeof parsed.signature !== 'string' || typeof signer.public_key !== 'string' || !signerHex || !sigBytes) {
    integrity = 'tampered';
    addCode('DELIVERY_SIGNATURE_INVALID');
  } else {
    const res = await verifySignatureBytes('ed25519', decodeBytes(signerHex), sigBytes, enc.encode(signingInput));
    if (!res.valid) {
      integrity = 'tampered';
      addCode('DELIVERY_SIGNATURE_INVALID');
    } else if (!pinnedKeys.includes(signerHex)) {
      if (integrity === 'verified') integrity = 'untrusted';
      addCode('DELIVERY_SIGNER_UNTRUSTED');
    } else {
      if (integrity === 'verified') trustedSignerId = signerHex;
    }
  }

  let coverage = 'complete';
  if (rec.actors?.worker && rec.actors?.reviewer && rec.actors.worker.agent_id === rec.actors.reviewer.agent_id) {
    coverage = 'invalid';
    addCode('DELIVERY_SELF_REVIEW_FORBIDDEN');
  }
  if (!rec.changes?.tested_tree_sha256 || rec.changes.tested_tree_sha256 !== rec.changes?.reviewed_selection_digest) {
    if (coverage === 'complete') coverage = 'invalid';
    addCode('DELIVERY_SELECTION_DIGEST_MISMATCH');
  }

  const omissions = Array.isArray(parsed.redaction_manifest?.omissions) ? parsed.redaction_manifest.omissions : [];
  const reqChecks = Array.isArray(rec.agreement?.acceptance_checks) ? rec.agreement.acceptance_checks : [];
  const withheldReq = omissions.filter((o) => {
    if (o.is_required_evidence) return true;
    const fp = String(o.field_path || '');
    if (fp.startsWith('changes.tested_tree_sha256') || fp.startsWith('agreement.input_digest')) return true;
    if (fp.startsWith('checks[') && fp.endsWith(']')) return reqChecks.includes(fp.slice(7, -1));
    return false;
  });
  if (withheldReq.length > 0) {
    if (coverage === 'complete') coverage = 'incomplete_omissions';
    addCode('DELIVERY_EVIDENCE_WITHHELD');
  }

  const checks = Array.isArray(rec.checks) ? rec.checks : [];
  const isAuth = (c) =>
    c.provenance === 'aos_verified' || c.provenance === 'ci_observed' || c.provenance === 'independent_reproduction';
  const authPass = checks.filter((c) => isAuth(c) && c.verdict === 'passed');
  if (!nonempty(rec.actors?.worker?.agent_id) || !nonempty(rec.actors?.reviewer?.agent_id) ||
      !reqChecks.length || new Set(reqChecks).size !== reqChecks.length ||
      reqChecks.some(req => checks.filter(c => c.check_id === req || c.name === req).length > 1) ||
      new Set(checks.map(c => c.check_id)).size !== checks.length ||
      authPass.some(c => !nonempty(c.check_id) || !c.attempt_id || c.attempt_id !== rec.actors.attempt_id ||
        !/^[a-f0-9]{64}$/i.test(c.evidence_digest))) {
    coverage = 'invalid';
    addCode('DELIVERY_INVALID_EVIDENCE');
  }
  const workerOnly = checks.filter((c) => !isAuth(c));
  const missingReq = reqChecks.filter((rc) => !authPass.some((c) => c.check_id === rc || c.name === rc));
  if (authPass.length === 0) {
    if (coverage === 'complete') coverage = withheldReq.length > 0 ? 'incomplete_omissions' : 'missing_required_checks';
    addCode(workerOnly.length > 0 ? 'DELIVERY_WORKER_ONLY_CHECKS' : 'DELIVERY_MISSING_REQUIRED_CHECK');
  } else if (missingReq.length > 0) {
    if (coverage === 'complete') coverage = 'missing_required_checks';
    addCode('DELIVERY_MISSING_REQUIRED_CHECK');
  }

  let freshness = 'fresh';
  if (rec.agreement?.expires_at != null) {
    const expMs = Date.parse(String(rec.agreement.expires_at));
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      freshness = 'stale';
      addCode('DELIVERY_EXPIRED');
    }
  }
  for (const c of authPass) {
    const obsMs = Date.parse(String(c.observed_at || ''));
    if (!Number.isFinite(obsMs)) {
      freshness = 'stale';
      addCode('DELIVERY_CHECK_STALE');
      continue;
    }
    const ageSec = (nowMs - obsMs) / 1000;
    if (ageSec > maxAgeSec || ageSec < -300) {
      freshness = 'stale';
      addCode('DELIVERY_CHECK_STALE');
    }
  }
  if ((rec.open_items || []).some((i) => i && i.kind === 'stale_check')) {
    freshness = 'stale';
    addCode('DELIVERY_CHECK_STALE');
  }

  const spec = parsed.reproduction_spec;
  const listed = spec?.reproducible_checks;
  const bound = spec && spec.input_digest === rec.agreement?.input_digest && nonempty(spec.instructions) &&
    spec.artifact_digests?.tested_tree_sha256 === rec.changes?.tested_tree_sha256 &&
    spec.artifact_digests?.reviewed_selection_digest === rec.changes?.reviewed_selection_digest &&
    Array.isArray(listed) && listed.length === authPass.length && authPass.every(c => listed.includes(c.check_id));
  if (!bound) addCode('DELIVERY_REPRODUCTION_SPEC_INVALID');
  let reproduction = 'not_reproducible';
  if (
    /^[0-9a-fA-F]{64}$/.test(String(rec.agreement?.input_digest || '')) &&
    /^[0-9a-fA-F]{64}$/.test(String(rec.changes?.tested_tree_sha256 || '')) &&
    bound && authPass.length > 0 &&
    withheldReq.length === 0
  ) {
    reproduction = 'reproducible';
  }

  const overall = integrity === 'verified' && coverage === 'complete' && freshness === 'fresh' && reproduction !== 'not_reproducible';
  const verdict = overall
    ? 'Verified (offline)'
    : integrity === 'tampered' || integrity === 'invalid' || integrity === 'untrusted'
      ? 'Unverified'
      : freshness === 'stale'
        ? 'Stale'
        : 'Incomplete';
  const verdictClass = overall ? 'verified' : freshness === 'stale' ? 'stale' : 'unverified';
  const symbol = overall ? '✓' : freshness === 'stale' ? '⏱' : '○';

  return {
    verifiedOffline: overall,
    overall_acceptable: overall,
    verdict,
    verdictClass,
    symbol,
    code: overall ? 'VERIFIED_DELIVERY_RECORD_V1' : reasons[0] || 'DELIVERY_VERIFICATION_FAILED',
    detectedArtifactKind: 'delivery-record-envelope/v1',
    sha256: expectedEnvDigest,
    record_sha256: record_sha256 || null,
    trusted_signer_id: trustedSignerId,
    verdicts: { integrity, coverage, freshness, reproduction },
    reason_codes: reasons,
    omissions,
    requires_live_lookup: liveLookup,
    executed_bundled_code: false,
    made_network_calls: false,
    nistFips204And205EngineReady: pqEngineReady,
    reason: overall
      ? 'Delivery Record v1.0 verified offline across all 4 independent verdicts (integrity, coverage, freshness, reproduction).'
      : `Delivery Record v1.0 flagged: integrity=${integrity}, coverage=${coverage}, freshness=${freshness}, reproduction=${reproduction}.`,
    proofScopeNote:
      'Four separate verdicts never collapse. Offline verification never proves live signer revocation, current repository permissions, or latest CI head.',
  };
}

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

  if (parsed.envelope_schema === DR_ENVELOPE_SCHEMA) {
    return verifyDeliveryRecordEnvelopeOffline(parsed, options, nowMs, pinnedKeys, pqEngineReady);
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

async function buildLiveDeliveryRecordSample(mode) {
  const keyPair = await globalThis.crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pubRaw = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', keyPair.publicKey));
  const pubHex = bytesToHex(pubRaw);
  const nowIso = new Date().toISOString();
  const checkObsIso =
    mode === 'stale' ? new Date(Date.now() - 48 * 3600_000).toISOString() : new Date(Date.now() - 600_000).toISOString();
  const expiresIso = new Date(Date.now() + 86_400_000).toISOString();

  const checks = [
    {
      check_id: 'chk_unit',
      name: 'Unit Tests',
      provenance: 'aos_verified',
      runner_id: 'aos-local-runner',
      attempt_id: 'att_demo_1',
      observed_at: checkObsIso,
      verdict: 'passed',
      evidence_digest: 'c'.repeat(64),
    },
  ];
  if (mode !== 'withheld') {
    checks.push({
      check_id: 'chk_ci',
      name: 'CI Verify',
      provenance: 'ci_observed',
      runner_id: 'github-actions-ubuntu',
      attempt_id: 'att_demo_1',
      observed_at: checkObsIso,
      verdict: 'passed',
      evidence_digest: 'd'.repeat(64),
    });
  }

  const recordBody = {
    schema_version: '1.0',
    delivery_record_id: `delrec_webcrypto_${mode}`,
    created_at: nowIso,
    agreement: {
      project_id: 'proj_cross_org_demo',
      task_id: 'task_offline_verify',
      operation_id: 'op_demo_1',
      assignment_revision: 1,
      input_digest: 'a'.repeat(64),
      acceptance_checks: ['chk_unit', 'chk_ci'],
      allowed_scope: ['src/parser.ts'],
      owner_id: 'org-a-owner',
      budget_ceiling_usd: 0,
      expires_at: expiresIso,
    },
    actors: {
      attempt_id: 'att_demo_1',
      worker: { account_id: 'w1', agent_id: 'backend-worker', model_id: 'local-model', display_name: 'Backend Worker' },
      reviewer: { account_id: 'r1', agent_id: 'org-a-reviewer', model_id: 'human', display_name: 'Org-A Reviewer' },
      execution_location: 'desktop_local',
      decision_receipt_digests: ['e'.repeat(64)],
    },
    changes: {
      base_sha: '1'.repeat(40),
      pr_head_sha: '2'.repeat(40),
      tested_tree_sha256: 'b'.repeat(64),
      reviewed_selection_digest: 'b'.repeat(64),
      selected_files: ['src/parser.ts'],
      pr_number: 42,
      pr_url: 'https://github.com/example/repo/pull/42',
      pr_draft: true,
      merged_sha: null,
    },
    checks,
    cost_breakdown: { confirmed_usd: 0, reserved_usd: 0, estimated_usd: 0, unresolved_usd: 0, units: [] },
    open_items: [
      { kind: 'merge_authority', summary: 'Draft PR requires human maintainer merge authority.', required_authority: 'human_repo_maintainer' },
    ],
    linked_audit_bundle_sha256: null,
    linked_attestation_digest: null,
  };
  const recordSha = await sha256Hex(enc.encode(DR_RECORD_PREFIX + canonicalizeJson(recordBody)));
  const record = { ...recordBody, record_sha256: recordSha };

  const redactionManifest =
    mode === 'withheld'
      ? {
          redaction_schema: 'agent-os/delivery-redaction-manifest/v1',
          source_record_sha256: '9'.repeat(64),
          recipient_scope: 'org-b-external-auditor',
          exported_by: 'org-a-owner',
          exported_at: nowIso,
          omissions: [
            {
              field_path: 'checks[chk_ci]',
              omitted_sha256: '8'.repeat(64),
              reason: 'Proprietary CI runner log withheld under NDA',
              is_required_evidence: true,
            },
          ],
        }
      : null;

  const reproductionSpec = {
    input_digest: 'a'.repeat(64),
    artifact_digests: { tested_tree_sha256: 'b'.repeat(64), reviewed_selection_digest: 'b'.repeat(64) },
    reproducible_checks: checks.map((c) => c.check_id),
    instructions: 'Re-run acceptance checks on input_digest and compare tested_tree_sha256.',
  };

  const signingInput =
    DR_ENVELOPE_PREFIX +
    canonicalizeJson({
      envelope_schema: DR_ENVELOPE_SCHEMA,
      record,
      redaction_manifest: redactionManifest,
      reproduction_spec: reproductionSpec,
    });
  const envDigest = await sha256Hex(enc.encode(signingInput));
  const sigBuf = await globalThis.crypto.subtle.sign('Ed25519', keyPair.privateKey, enc.encode(signingInput));
  const envelope = {
    envelope_schema: DR_ENVELOPE_SCHEMA,
    record,
    redaction_manifest: redactionManifest,
    reproduction_spec: reproductionSpec,
    signer: { scheme: 'ed25519', id: 'org-a-release-signer', public_key: pubHex },
    envelope_digest: envDigest,
    signature: bytesToHex(new Uint8Array(sigBuf)),
  };
  return { artifactJson: JSON.stringify(envelope, null, 2), pinnedKeyHex: pubHex };
}

// The operator selects a field manually. Private keys never enter this page from a file.
async function recipientCopy(raw, pinnedKeys, field, recipient, operator, reason) {
  const source = JSON.parse(raw);
  const verified = await verifyArtifactOffline(raw, { pinnedKeys });
  if (!verified.overall_acceptable || source.redaction_manifest || source.envelope_schema !== DR_ENVELOPE_SCHEMA ||
      !recipient || !operator || !reason) throw new Error('Invalid export request');
  const { record_sha256: sourceHash, ...record } = source.record;
  let path, omitted;
  if (field === 'cost_units') {
    path = 'cost_breakdown.units';
    omitted = record.cost_breakdown.units;
    record.cost_breakdown.units = [];
  } else if (field === 'selected_files') {
    path = 'changes.selected_files';
    omitted = record.changes.selected_files;
    record.changes.selected_files = [];
  } else if (field === 'linked_audit_bundle') {
    path = 'linked_audit_bundle_sha256';
    omitted = record.linked_audit_bundle_sha256;
    record.linked_audit_bundle_sha256 = null;
  }
  if (!path || omitted == null) throw new Error('Field unavailable');
  const manifest = {
    redaction_schema: 'agent-os/delivery-redaction-manifest/v1', source_record_sha256: sourceHash,
    recipient_scope: recipient, exported_by: operator, exported_at: new Date().toISOString(),
    omissions: [{ field_path: path, reason, is_required_evidence: false,
      omitted_sha256: await sha256Hex(enc.encode(canonicalizeJson(omitted))) }],
  };
  record.open_items = [...(record.open_items || []), { kind: 'redaction_omission', summary: `Withheld ${path}` }];
  const hash = await sha256Hex(enc.encode(DR_RECORD_PREFIX + canonicalizeJson(record)));
  const body = { envelope_schema: DR_ENVELOPE_SCHEMA, record: { ...record, record_sha256: hash },
    redaction_manifest: manifest, reproduction_spec: source.reproduction_spec };
  const bytes = enc.encode(DR_ENVELOPE_PREFIX + canonicalizeJson(body));
  const keys = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  const key = bytesToHex(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
  const json = JSON.stringify({ ...body, signer: { scheme: 'ed25519', id: key, public_key: key },
    envelope_digest: await sha256Hex(bytes),
    signature: bytesToHex(new Uint8Array(await crypto.subtle.sign('Ed25519', keys.privateKey, bytes))),
  }, null, 2);
  if (!(await verifyArtifactOffline(json, { pinnedKeys: key })).overall_acceptable) throw new Error('Invalid copy');
  return { json, key };
}

export function initVerifierPage(doc = globalThis.document) {
  if (!doc) return;
  const fileInput = doc.getElementById('artifactFile');
  const artifactInput = doc.getElementById('artifactInput');
  const pinnedKeysInput = doc.getElementById('pinnedKeysInput');
  const verifyBtn = doc.getElementById('verifyBtn');
  const sampleValidBtn = doc.getElementById('sampleValidBtn');
  const sampleTamperBtn = doc.getElementById('sampleTamperBtn');
  const sampleDeliveryValidBtn = doc.getElementById('sampleDeliveryValidBtn');
  const sampleDeliveryWithheldBtn = doc.getElementById('sampleDeliveryWithheldBtn');
  const sampleDeliveryStaleBtn = doc.getElementById('sampleDeliveryStaleBtn');
  const clearBtn = doc.getElementById('clearBtn');
  const badgeEl = doc.getElementById('verifyBadge');
  const scopeTagEl = doc.getElementById('verifyScopeTag');
  const summaryEl = doc.getElementById('verifySummary');
  const outEl = doc.getElementById('verifyOut');
  const drSectionEl = doc.getElementById('deliveryVerdictSection');
  const drIntegrityEl = doc.getElementById('drVerdictIntegrity');
  const drCoverageEl = doc.getElementById('drVerdictCoverage');
  const drFreshnessEl = doc.getElementById('drVerdictFreshness');
  const drReproductionEl = doc.getElementById('drVerdictReproduction');
  const drOmissionsEl = doc.getElementById('drOmissionsText');
  const drLiveLookupEl = doc.getElementById('drLiveLookupText');
  const copyBadgeBtn = doc.getElementById('copyBadgeBtn');
  const badgeCode = doc.getElementById('badgeCode');
  const copyBadgeStatus = doc.getElementById('copyBadgeStatus');

  if (!artifactInput || !verifyBtn || !outEl) return;

  const actionButtons = [
    verifyBtn,
    sampleValidBtn,
    sampleTamperBtn,
    sampleDeliveryValidBtn,
    sampleDeliveryWithheldBtn,
    sampleDeliveryStaleBtn,
    clearBtn,
  ].filter(Boolean);

  function setBusy(busy) {
    actionButtons.forEach((btn) => {
      btn.disabled = busy;
    });
  }

  function styleFourVerdictBadge(el, value, goodValues) {
    if (!el) return;
    const isGood = goodValues.includes(value);
    el.className = `p41-verdict ${isGood ? 'verified' : value === 'stale' ? 'stale' : 'unverified'}`;
    el.textContent = `${isGood ? '✓' : value === 'stale' ? '⏱' : '○'} ${value}`;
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
    if (drSectionEl) {
      if (res.verdicts && typeof res.verdicts === 'object') {
        drSectionEl.classList.remove('p41-hidden');
        styleFourVerdictBadge(drIntegrityEl, res.verdicts.integrity, ['verified']);
        styleFourVerdictBadge(drCoverageEl, res.verdicts.coverage, ['complete']);
        styleFourVerdictBadge(drFreshnessEl, res.verdicts.freshness, ['fresh']);
        styleFourVerdictBadge(drReproductionEl, res.verdicts.reproduction, ['reproducible', 'verified_reproduced']);
        if (drOmissionsEl) {
          drOmissionsEl.textContent =
            Array.isArray(res.omissions) && res.omissions.length > 0
              ? res.omissions
                  .map((o) => `${o.field_path} (${o.is_required_evidence ? 'REQUIRED WITHHELD' : 'optional'}): ${o.reason}`)
                  .join(' | ')
              : 'None declared.';
        }
        if (drLiveLookupEl && Array.isArray(res.requires_live_lookup)) {
          drLiveLookupEl.textContent = res.requires_live_lookup.join(', ');
        }
      } else {
        drSectionEl.classList.add('p41-hidden');
      }
    }
    outEl.textContent = JSON.stringify(res, null, 2);
  }

  // A verdict belongs to one exact pair of inputs. Editing either must also
  // invalidate any file read or WebCrypto operation still in flight.
  let revision = 0;
  let exportRevision = 0;
  const panel = doc.getElementById('recipientExport');
  const message = doc.getElementById('recipientMessage');
  const download = doc.getElementById('recipientDownload');
  function invalidateCopy() {
    exportRevision++;
    if (download?.hasAttribute('href')) {
      URL.revokeObjectURL(download.href);
      download.removeAttribute('href');
      download.hidden = true;
    }
    if (message) message.textContent = '';
  }
  panel?.addEventListener('input', invalidateCopy);
  doc.getElementById('recipientPrepare')?.addEventListener('click', async () => {
    invalidateCopy();
    const current = exportRevision;
    const value = name => doc.getElementById('recipient' + name).value.trim();
    try {
      const { json, key } = await recipientCopy(artifactInput.value, pinnedKeysInput.value,
        value('Field'), value('Scope'), value('Operator'), value('Reason'));
      if (current !== exportRevision) return;
      download.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
      download.hidden = false;
      message.textContent = `Send this public key independently to the recipient. ${key}`;
    } catch {
      if (current === exportRevision) message.textContent = 'Export refused. Verify the original, choose an available field and complete the authorization.';
    }
  });
  function resetVerdict(code, message) {
    revision++;
    invalidateCopy();
    if (panel) panel.hidden = true;
    if (badgeEl) {
      badgeEl.className = 'p41-verdict offline';
      badgeEl.textContent = code === 'CHECKING' ? '◌ Offline · Checking' : '◌ Offline · Ready';
    }
    if (scopeTagEl) scopeTagEl.textContent = code;
    if (summaryEl) summaryEl.textContent = message;
    if (drSectionEl) drSectionEl.classList.add('p41-hidden');
    outEl.textContent = message;
    setBusy(false);
  }

  function edited() {
    if (fileInput) fileInput.value = '';
    resetVerdict('NOT_CHECKED', 'Inputs changed. Verify again to check the current artifact and pinned keys.');
  }
  artifactInput.addEventListener('input', edited);
  pinnedKeysInput?.addEventListener('input', edited);

  async function runVerify({ file, sample, deliverySample } = {}) {
    resetVerdict('CHECKING', 'Checking the current inputs offline…');
    const current = revision;
    setBusy(true);
    try {
      if (file) {
        artifactInput.value = '';
        const content = await file.text();
        if (current !== revision) return;
        artifactInput.value = content;
      } else if (sample !== undefined) {
        const data = await buildLiveWebCryptoSample(sample);
        if (current !== revision) return;
        if (fileInput) fileInput.value = '';
        artifactInput.value = data.artifactJson;
        if (pinnedKeysInput) pinnedKeysInput.value = data.pinnedKeyHex;
      } else if (deliverySample !== undefined) {
        const data = await buildLiveDeliveryRecordSample(deliverySample);
        if (current !== revision) return;
        if (fileInput) fileInput.value = '';
        artifactInput.value = data.artifactJson;
        if (pinnedKeysInput) pinnedKeysInput.value = data.pinnedKeyHex;
      }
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
      if (current === revision) {
        renderResult(result);
        if (panel) panel.hidden = !result.overall_acceptable || !result.verdicts || !!JSON.parse(raw).redaction_manifest;
      }
    } catch (err) {
      if (current !== revision) return;
      const sampleError = sample !== undefined || deliverySample !== undefined;
      renderResult({
        verifiedOffline: false,
        verdict: sampleError ? 'Unsupported' : 'Unverified',
        verdictClass: sampleError ? 'unsupported' : 'unverified',
        symbol: sampleError ? '⊘' : '○',
        code: sampleError ? 'WEBCRYPTO_SAMPLE_ERROR' : file ? 'FILE_READ_ERROR' : 'VERIFIER_ERROR',
        reason: err?.message || 'Unable to verify this input.',
      });
    } finally {
      if (current === revision) setBusy(false);
    }
  }

  fileInput?.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) void runVerify({ file });
  });
  verifyBtn.addEventListener('click', () => void runVerify());
  sampleValidBtn?.addEventListener('click', () => void runVerify({ sample: false }));
  sampleTamperBtn?.addEventListener('click', () => void runVerify({ sample: true }));
  sampleDeliveryValidBtn?.addEventListener('click', () => void runVerify({ deliverySample: 'valid' }));
  sampleDeliveryWithheldBtn?.addEventListener('click', () => void runVerify({ deliverySample: 'withheld' }));
  sampleDeliveryStaleBtn?.addEventListener('click', () => void runVerify({ deliverySample: 'stale' }));
  clearBtn?.addEventListener('click', () => {
    artifactInput.value = '';
    if (pinnedKeysInput) pinnedKeysInput.value = '';
    if (fileInput) fileInput.value = '';
    resetVerdict('Cleared', 'Inputs cleared. Paste or upload a JSON artifact and pinned signer key to verify offline.');
  });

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
