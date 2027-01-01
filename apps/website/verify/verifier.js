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
const DR_V1_1_ENVELOPE_SCHEMA = 'agent-os/delivery-record-envelope/v1.1';
const DR_RECORD_PREFIX = 'agent-os-delivery-record-v1:';
const DR_V1_1_RECORD_PREFIX = 'agent-os-delivery-record-v1.1:';
const DR_ENVELOPE_PREFIX = 'agent-os-delivery-record-envelope-v1:';
const DR_V1_1_ENVELOPE_PREFIX = 'agent-os-delivery-record-envelope-v1.1:';
const DR_REDACTION_V1_SCHEMA = 'agent-os/delivery-redaction-manifest/v1';
const DR_REDACTION_V1_1_SCHEMA = 'agent-os/delivery-redaction-manifest/v1.1';
const DR_V1_1_VOTE_PREFIX = 'agent-os-delivery-vote-v1.1:';
const DR_V1_1_MAX_BYTES = 1_048_576;
const DR_V1_1_MAX_DEPTH = 32;

const DR_V1_1_EXT_NAMES = new Set(['actor_migrations', 'swarm_protocol_consensus', 'local_compositor_provenance']);
const DR_V1_1_PROTOCOLS = new Set(['hierarchical', 'peer_to_peer', 'adversarial_debate', 'self_organizing']);
const DR_V1_1_OUTCOMES = new Set(['decided', 'tie', 'no_quorum', 'timeout', 'dissent']);
const DR_V1_1_FAMILIES = new Set(['ollama', 'lmstudio', 'llamacpp', 'vllm', 'sglang', 'mlx', 'unsloth']);
const DR_V1_1_KEYS = {
  envelope: new Set(['envelope_schema', 'record', 'redaction_manifest', 'reproduction_spec', 'signer', 'envelope_digest', 'signature']),
  signer: new Set(['scheme', 'id', 'public_key']),
  redaction_manifest: new Set(['redaction_schema', 'source_record_sha256', 'recipient_scope', 'exported_by', 'exported_at', 'omissions']),
  omission: new Set(['field_path', 'omitted_sha256', 'reason', 'is_required_evidence']),
  reproduction_spec: new Set(['input_digest', 'artifact_digests', 'reproducible_checks', 'instructions']),
  record: new Set([
    'schema_version', 'delivery_record_id', 'created_at', 'agreement', 'actors', 'changes',
    'checks', 'cost_breakdown', 'open_items', 'linked_audit_bundle_sha256', 'linked_attestation_digest',
    'record_sha256', 'actor_migrations', 'swarm_protocol_consensus', 'local_compositor_provenance',
  ]),
  agreement: new Set([
    'project_id', 'task_id', 'operation_id', 'assignment_revision', 'input_digest',
    'acceptance_checks', 'allowed_scope', 'owner_id', 'budget_ceiling_usd', 'expires_at',
    'required_v1_1_extensions',
  ]),
  actors: new Set(['attempt_id', 'worker', 'reviewer', 'execution_location', 'decision_receipt_digests']),
  actor_identity: new Set(['account_id', 'agent_id', 'model_id', 'display_name', 'runtime_profile']),
  changes: new Set([
    'base_sha', 'pr_head_sha', 'tested_tree_sha256', 'reviewed_selection_digest',
    'selected_files', 'pr_number', 'pr_url', 'pr_draft', 'merged_sha',
  ]),
  check: new Set(['check_id', 'name', 'provenance', 'runner_id', 'attempt_id', 'observed_at', 'verdict', 'evidence_digest']),
  cost_breakdown: new Set(['confirmed_usd', 'reserved_usd', 'estimated_usd', 'unresolved_usd', 'units']),
  cost_unit: new Set(['category', 'amount_usd', 'freshness', 'unit_label']),
  open_item: new Set(['kind', 'summary', 'required_authority']),
  migration: new Set([
    'migration_id', 'actor_id', 'checkpoint_generation', 'checkpoint_sha256', 'prev_checkpoint_sha256',
    'base_revision', 'source_worker_id', 'target_worker_id', 'file_manifest_sha256',
    'restored_manifest_sha256', 'cleanup_canary_scan_result', 'observed_at', 'assertion_scope',
  ]),
  consensus: new Set([
    'protocol_kind', 'round_id', 'round_tuple_digest', 'message_log_root_digest',
    'send_budget_used', 'send_budget_cap', 'quorum_required', 'vote_count',
    'outcome', 'winning_option', 'judge_principal_id', 'votes',
  ]),
  vote: new Set([
    'vote_id', 'voter_principal_id', 'option', 'round_tuple_digest',
    'vote_digest', 'voter_public_key_hex', 'signature',
  ]),
  compositor: new Set([
    'gateway_mode', 'local_only_enforced', 'engines', 'tiered_routing_used',
    'draft_attempts', 'target_verifier_rollbacks', 'first_verified_token_ms',
    'draft_generation_ms', 'hardware_tuple',
  ]),
  compositor_engine: new Set(['engine_id', 'family', 'model_id', 'verified_enrollment']),
  hardware_tuple: new Set([
    'host_os', 'arch', 'device_label', 'unified_memory_counted_once',
    'no_universal_chip_claim', 'gpu_vram_telemetry',
  ]),
};

function scanRawDeliveryJsonStrictBrowser(raw) {
  if (enc.encode(raw).length > DR_V1_1_MAX_BYTES) {
    return { ok: false, code: 'DELIVERY_SIZE_LIMIT_EXCEEDED', message: 'Envelope exceeds 1 MiB limit.' };
  }
  const n = raw.length;
  let i = 0;
  let depth = 0;
  const skipWs = () => {
    while (i < n && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\n' || raw[i] === '\r')) i += 1;
  };
  const readString = () => {
    if (raw[i] !== '"') return null;
    const start = i;
    i += 1;
    while (i < n) {
      const ch = raw[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        try {
          return JSON.parse(raw.slice(start, i));
        } catch {
          return null;
        }
      }
      if (ch.charCodeAt(0) < 0x20) return null;
      i += 1;
    }
    return null;
  };
  const walk = () => {
    skipWs();
    if (i >= n) return { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Unexpected end of JSON.' };
    const ch = raw[i];
    if (ch === '{') {
      depth += 1;
      if (depth > DR_V1_1_MAX_DEPTH) {
        return { ok: false, code: 'DELIVERY_SIZE_LIMIT_EXCEEDED', message: 'JSON nesting depth exceeds 32.' };
      }
      i += 1;
      skipWs();
      if (raw[i] === '}') {
        i += 1;
        depth -= 1;
        return { ok: true };
      }
      const seen = new Set();
      while (i < n) {
        skipWs();
        const k = readString();
        if (k === null) return { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Malformed object key.' };
        if (seen.has(k)) return { ok: false, code: 'DELIVERY_DUPLICATE_KEY', message: `Duplicate JSON object key "${k}".` };
        seen.add(k);
        skipWs();
        if (raw[i] !== ':') return { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Expected ":" after key.' };
        i += 1;
        const r = walk();
        if (!r.ok) return r;
        skipWs();
        if (raw[i] === ',') {
          i += 1;
          continue;
        }
        if (raw[i] === '}') {
          i += 1;
          depth -= 1;
          return { ok: true };
        }
        return { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Expected "," or "}" in object.' };
      }
      return { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Unterminated object.' };
    }
    if (ch === '[') {
      depth += 1;
      if (depth > DR_V1_1_MAX_DEPTH) {
        return { ok: false, code: 'DELIVERY_SIZE_LIMIT_EXCEEDED', message: 'JSON nesting depth exceeds 32.' };
      }
      i += 1;
      skipWs();
      if (raw[i] === ']') {
        i += 1;
        depth -= 1;
        return { ok: true };
      }
      while (i < n) {
        const r = walk();
        if (!r.ok) return r;
        skipWs();
        if (raw[i] === ',') {
          i += 1;
          continue;
        }
        if (raw[i] === ']') {
          i += 1;
          depth -= 1;
          return { ok: true };
        }
        return { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Expected "," or "]" in array.' };
      }
      return { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Unterminated array.' };
    }
    if (ch === '"') {
      return readString() === null ? { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Malformed JSON string.' } : { ok: true };
    }
    if (raw.startsWith('true', i)) { i += 4; return { ok: true }; }
    if (raw.startsWith('false', i)) { i += 5; return { ok: true }; }
    if (raw.startsWith('null', i)) { i += 4; return { ok: true }; }
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(raw.slice(i));
    if (m) {
      i += m[0].length;
      return { ok: true };
    }
    return { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Unexpected JSON token.' };
  };
  const top = walk();
  if (!top.ok) return top;
  skipWs();
  if (i !== n) return { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Trailing characters after JSON.' };
  return { ok: true };
}

function checkClosedBrowser(obj, allowed, label) {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) return `Unknown field "${k}" on ${label}.`;
  }
  return null;
}

function isNonNegSafeIntBrowser(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isNonNegFiniteBrowser(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}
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

  const envSchema = parsed.envelope_schema;
  const isV1 = envSchema === DR_ENVELOPE_SCHEMA;
  const isV11 = envSchema === DR_V1_1_ENVELOPE_SCHEMA;
  const detectedKind = isV11 ? 'delivery-record-envelope/v1.1' : 'delivery-record-envelope/v1';
  const versionLabel = isV11 ? 'v1.1' : 'v1.0';

  const failInvalid = (code, reason) => ({
    verifiedOffline: false,
    overall_acceptable: false,
    verdict: 'Unverified',
    verdictClass: 'unverified',
    symbol: '○',
    code,
    detectedArtifactKind: detectedKind,
    verdicts: { integrity: 'invalid', coverage: 'invalid', freshness: 'stale', reproduction: 'not_reproducible' },
    reason_codes: [code],
    omissions: [],
    requires_live_lookup: liveLookup,
    executed_bundled_code: false,
    made_network_calls: false,
    nistFips204And205EngineReady: pqEngineReady,
    reason,
  });

  if (!isV1 && !isV11) {
    if (typeof envSchema === 'string' && envSchema.startsWith('agent-os/delivery-record-envelope/')) {
      return failInvalid('DELIVERY_UNSUPPORTED_VERSION', `Unsupported Delivery Record envelope schema "${envSchema}".`);
    }
    return failInvalid('DELIVERY_INVALID_ENVELOPE', 'Unsupported Delivery Record envelope schema.');
  }

  const rec = parsed.record;
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    return failInvalid('DELIVERY_INVALID_ENVELOPE', 'Missing Delivery Record payload object.');
  }
  const recVer = rec.schema_version;
  if ((isV1 && recVer === '1.1') || (isV11 && recVer === '1.0')) {
    return failInvalid('DELIVERY_SCHEMA_MISMATCH', `Mixed schema identifiers: "${envSchema}" with record.schema_version="${String(recVer)}".`);
  }
  if (isV11 && recVer !== '1.1') {
    return failInvalid('DELIVERY_UNSUPPORTED_VERSION', `Unsupported record.schema_version "${String(recVer)}" for v1.1.`);
  }
  if (isV1 && recVer !== '1.0') {
    if (typeof recVer === 'string' && recVer.trim()) {
      return failInvalid('DELIVERY_UNSUPPORTED_VERSION', `Unsupported record.schema_version "${recVer}".`);
    }
    return failInvalid('DELIVERY_INVALID_ENVELOPE', 'Missing or unsupported Delivery Record v1.0 payload.');
  }

  // Strict v1.1 unsigned-extension, closed-object, and numeric bounds checks (never fall back to v1.0)
  if (isV11) {
    for (const extKey of DR_V1_1_EXT_NAMES) {
      if (Object.prototype.hasOwnProperty.call(parsed, extKey)) {
        return failInvalid('DELIVERY_UNSIGNED_EXTENSION', `Extension "${extKey}" must live inside signed record, not envelope root.`);
      }
    }
    const envU = checkClosedBrowser(parsed, DR_V1_1_KEYS.envelope, 'envelope');
    if (envU) return failInvalid('DELIVERY_UNKNOWN_FIELD', envU);
    const recU = checkClosedBrowser(rec, DR_V1_1_KEYS.record, 'record');
    if (recU) return failInvalid('DELIVERY_UNKNOWN_FIELD', recU);
    const pairs = [
      [parsed.signer, DR_V1_1_KEYS.signer, 'signer'],
      [parsed.reproduction_spec, DR_V1_1_KEYS.reproduction_spec, 'reproduction_spec'],
      [parsed.redaction_manifest, DR_V1_1_KEYS.redaction_manifest, 'redaction_manifest'],
      [rec.agreement, DR_V1_1_KEYS.agreement, 'record.agreement'],
      [rec.actors, DR_V1_1_KEYS.actors, 'record.actors'],
      [rec.actors?.worker, DR_V1_1_KEYS.actor_identity, 'record.actors.worker'],
      [rec.actors?.reviewer, DR_V1_1_KEYS.actor_identity, 'record.actors.reviewer'],
      [rec.changes, DR_V1_1_KEYS.changes, 'record.changes'],
      [rec.cost_breakdown, DR_V1_1_KEYS.cost_breakdown, 'record.cost_breakdown'],
    ];
    for (const [sub, allowed, label] of pairs) {
      if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
        const u = checkClosedBrowser(sub, allowed, label);
        if (u) return failInvalid('DELIVERY_UNKNOWN_FIELD', u);
      }
    }
    if (Array.isArray(parsed.redaction_manifest?.omissions)) {
      if (parsed.redaction_manifest.omissions.length > 256) {
        return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'redaction_manifest.omissions exceeds 256 entries.');
      }
      for (const om of parsed.redaction_manifest.omissions) {
        if (om && typeof om === 'object' && !Array.isArray(om)) {
          const u = checkClosedBrowser(om, DR_V1_1_KEYS.omission, 'redaction_manifest.omissions[]');
          if (u) return failInvalid('DELIVERY_UNKNOWN_FIELD', u);
        }
      }
    }
    if (Array.isArray(rec.checks)) {
      if (rec.checks.length > 256) return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'record.checks exceeds 256 entries.');
      for (const c of rec.checks) {
        if (c && typeof c === 'object' && !Array.isArray(c)) {
          const u = checkClosedBrowser(c, DR_V1_1_KEYS.check, 'record.checks[]');
          if (u) return failInvalid('DELIVERY_UNKNOWN_FIELD', u);
        }
      }
    }
    if (Array.isArray(rec.open_items)) {
      if (rec.open_items.length > 256) return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'record.open_items exceeds 256 entries.');
      for (const oi of rec.open_items) {
        if (oi && typeof oi === 'object' && !Array.isArray(oi)) {
          const u = checkClosedBrowser(oi, DR_V1_1_KEYS.open_item, 'record.open_items[]');
          if (u) return failInvalid('DELIVERY_UNKNOWN_FIELD', u);
        }
      }
    }
    if (Array.isArray(rec.cost_breakdown?.units)) {
      for (const uItem of rec.cost_breakdown.units) {
        if (uItem && typeof uItem === 'object' && !Array.isArray(uItem)) {
          const u = checkClosedBrowser(uItem, DR_V1_1_KEYS.cost_unit, 'record.cost_breakdown.units[]');
          if (u) return failInvalid('DELIVERY_UNKNOWN_FIELD', u);
        }
      }
    }
    if (
      !rec.agreement ||
      !isNonNegSafeIntBrowser(rec.agreement.assignment_revision) ||
      rec.agreement.assignment_revision < 1 ||
      !isNonNegFiniteBrowser(rec.agreement.budget_ceiling_usd) ||
      !rec.cost_breakdown ||
      !isNonNegFiniteBrowser(rec.cost_breakdown.confirmed_usd) ||
      !isNonNegFiniteBrowser(rec.cost_breakdown.reserved_usd) ||
      !isNonNegFiniteBrowser(rec.cost_breakdown.estimated_usd) ||
      !isNonNegFiniteBrowser(rec.cost_breakdown.unresolved_usd)
    ) {
      return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'Numeric bounds violated on agreement or cost_breakdown.');
    }
  }

  const m = parsed.redaction_manifest;
  const nonempty = v => typeof v === 'string' && !!v.trim();
  if (m != null) {
    const rmSchema = m.redaction_schema;
    if ((isV1 && rmSchema === DR_REDACTION_V1_1_SCHEMA) || (isV11 && rmSchema === DR_REDACTION_V1_SCHEMA)) {
      return failInvalid('DELIVERY_SCHEMA_MISMATCH', `Mixed redaction_schema "${String(rmSchema)}".`);
    }
    const expectedRm = isV11 ? DR_REDACTION_V1_1_SCHEMA : DR_REDACTION_V1_SCHEMA;
    if (rmSchema !== expectedRm) {
      if (typeof rmSchema === 'string' && rmSchema.startsWith('agent-os/delivery-redaction-manifest/')) {
        return failInvalid('DELIVERY_UNSUPPORTED_VERSION', `Unsupported redaction_schema "${rmSchema}".`);
      }
      return failInvalid('DELIVERY_INVALID_ENVELOPE', 'Malformed redaction_manifest.');
    }
  }
  const malformedManifest = m != null && (
    !nonempty(m.recipient_scope) || !nonempty(m.exported_by) || !nonempty(m.exported_at) ||
    !/^[a-f0-9]{64}$/i.test(m.source_record_sha256) || !Array.isArray(m.omissions) || !m.omissions.length ||
    m.omissions.some(o => !o || !nonempty(o.field_path) || !nonempty(o.reason) ||
      typeof o.is_required_evidence !== 'boolean' || !/^[a-f0-9]{64}$/i.test(o.omitted_sha256)));
  if (malformedManifest ||
      !Number.isFinite(nowMs) || !Number.isFinite(maxAgeSec) || maxAgeSec < 0 ||
      !Array.isArray(rec.checks) || rec.checks.some(c => !c || typeof c !== 'object') ||
      (rec.open_items != null && !Array.isArray(rec.open_items))) {
    return failInvalid('DELIVERY_INVALID_ENVELOPE', `Missing or unsupported Delivery Record ${versionLabel} payload.`);
  }

  let integrity = 'verified';
  const secrets = [];
  detectDeliverySecretsBrowser(parsed, secrets);
  if (secrets.length > 0) {
    integrity = 'invalid';
    addCode('DELIVERY_SECRET_LEAK_DETECTED');
  }

  const recPrefix = isV11 ? DR_V1_1_RECORD_PREFIX : DR_RECORD_PREFIX;
  const envPrefix = isV11 ? DR_V1_1_ENVELOPE_PREFIX : DR_ENVELOPE_PREFIX;
  const canonEnvSchema = isV11 ? DR_V1_1_ENVELOPE_SCHEMA : DR_ENVELOPE_SCHEMA;

  const { record_sha256, ...recBody } = rec;
  const expectedRecSha = await sha256Hex(enc.encode(recPrefix + canonicalizeJson(recBody)));
  if (!record_sha256 || record_sha256 !== expectedRecSha) {
    integrity = 'tampered';
    addCode('DELIVERY_RECORD_TAMPERED');
  }

  const signingInput =
    envPrefix +
    canonicalizeJson({
      envelope_schema: canonEnvSchema,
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
  let requiredV11Exts = [];
  if (isV11 && rec.agreement?.required_v1_1_extensions !== undefined) {
    const rawExts = rec.agreement.required_v1_1_extensions;
    if (!Array.isArray(rawExts) || rawExts.some((e) => typeof e !== 'string' || !DR_V1_1_EXT_NAMES.has(e)) || new Set(rawExts).size !== rawExts.length) {
      return failInvalid('DELIVERY_INVALID_ENVELOPE', 'Invalid agreement.required_v1_1_extensions.');
    }
    requiredV11Exts = rawExts;
  }

  const withheldReq = omissions.filter((o) => {
    if (o.is_required_evidence) return true;
    const fp = String(o.field_path || '');
    if (fp.startsWith('changes.tested_tree_sha256') || fp.startsWith('agreement.input_digest')) return true;
    if (fp.startsWith('checks[') && fp.endsWith(']')) return reqChecks.includes(fp.slice(7, -1));
    if (isV11 && requiredV11Exts.includes(fp)) return true;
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

  // 3b. v1.1 OPTIONAL EXTENSIONS VERIFICATION
  if (isV11) {
    const omittedPaths = new Set(omissions.map((o) => o.field_path));
    for (const reqExt of requiredV11Exts) {
      if (rec[reqExt] === undefined && !omittedPaths.has(reqExt)) {
        if (coverage === 'complete') coverage = 'missing_required_checks';
        addCode('DELIVERY_REQUIRED_EXTENSION_MISSING');
      }
    }

    if (rec.actor_migrations !== undefined) {
      const migs = rec.actor_migrations;
      if (!Array.isArray(migs) || migs.length === 0) {
        coverage = 'invalid';
        addCode('DELIVERY_MIGRATION_LINEAGE_INVALID');
      } else if (migs.length > 64) {
        return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'actor_migrations exceeds 64 entries.');
      } else {
        const lastByActor = new Map();
        const seenMigIds = new Set();
        const hex64 = /^[0-9a-fA-F]{64}$/;
        for (const mig of migs) {
          if (!mig || typeof mig !== 'object' || Array.isArray(mig)) {
            coverage = 'invalid';
            addCode('DELIVERY_MIGRATION_LINEAGE_INVALID');
            break;
          }
          const u = checkClosedBrowser(mig, DR_V1_1_KEYS.migration, 'actor_migrations[]');
          if (u) return failInvalid('DELIVERY_UNKNOWN_FIELD', u);
          const basicsOk =
            nonempty(mig.migration_id) && !seenMigIds.has(mig.migration_id) &&
            nonempty(mig.actor_id) && isNonNegSafeIntBrowser(mig.checkpoint_generation) && mig.checkpoint_generation >= 1 &&
            typeof mig.checkpoint_sha256 === 'string' && hex64.test(mig.checkpoint_sha256) &&
            nonempty(mig.base_revision) && nonempty(mig.source_worker_id) && nonempty(mig.target_worker_id) &&
            typeof mig.file_manifest_sha256 === 'string' && hex64.test(mig.file_manifest_sha256) &&
            typeof mig.restored_manifest_sha256 === 'string' && hex64.test(mig.restored_manifest_sha256) &&
            mig.file_manifest_sha256.toLowerCase() === mig.restored_manifest_sha256.toLowerCase() &&
            mig.assertion_scope === 'producer_recorded_evidence';
          if (!basicsOk) {
            coverage = 'invalid';
            addCode('DELIVERY_MIGRATION_LINEAGE_INVALID');
          } else {
            seenMigIds.add(mig.migration_id);
            const prev = lastByActor.get(mig.actor_id);
            if (!prev) {
              const prevOk = mig.checkpoint_generation === 1
                ? mig.prev_checkpoint_sha256 === null
                : typeof mig.prev_checkpoint_sha256 === 'string' && hex64.test(mig.prev_checkpoint_sha256);
              if (!prevOk) {
                coverage = 'invalid';
                addCode('DELIVERY_MIGRATION_LINEAGE_INVALID');
              }
            } else if (
              mig.checkpoint_generation <= prev.gen ||
              typeof mig.prev_checkpoint_sha256 !== 'string' ||
              mig.prev_checkpoint_sha256.toLowerCase() !== prev.sha.toLowerCase()
            ) {
              coverage = 'invalid';
              addCode('DELIVERY_MIGRATION_LINEAGE_INVALID');
            }
            lastByActor.set(mig.actor_id, { gen: mig.checkpoint_generation, sha: mig.checkpoint_sha256 });
          }
          if (mig.cleanup_canary_scan_result === 'failed' || mig.cleanup_canary_scan_result === 'quarantined') {
            coverage = 'invalid';
            addCode('DELIVERY_MIGRATION_CLEANUP_FAILED');
          } else if (mig.cleanup_canary_scan_result !== 'passed') {
            coverage = 'invalid';
            addCode('DELIVERY_MIGRATION_LINEAGE_INVALID');
          }
          const obsMs = Date.parse(String(mig.observed_at || ''));
          if (!Number.isFinite(obsMs) || (nowMs - obsMs) / 1000 > maxAgeSec || (nowMs - obsMs) / 1000 < -300) {
            freshness = 'stale';
            addCode('DELIVERY_CHECK_STALE');
          }
        }
      }
    }

    if (rec.swarm_protocol_consensus !== undefined) {
      const con = rec.swarm_protocol_consensus;
      if (!con || typeof con !== 'object' || Array.isArray(con)) {
        coverage = 'invalid';
        addCode('DELIVERY_CONSENSUS_VOTE_INVALID');
      } else {
        const u = checkClosedBrowser(con, DR_V1_1_KEYS.consensus, 'swarm_protocol_consensus');
        if (u) return failInvalid('DELIVERY_UNKNOWN_FIELD', u);
        if (
          !isNonNegSafeIntBrowser(con.send_budget_used) ||
          !isNonNegSafeIntBrowser(con.send_budget_cap) ||
          con.send_budget_cap < 1 ||
          con.send_budget_used > con.send_budget_cap ||
          !isNonNegSafeIntBrowser(con.quorum_required) ||
          con.quorum_required < 1 ||
          !isNonNegSafeIntBrowser(con.vote_count)
        ) {
          return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'Consensus numeric bounds violated.');
        }
        const hex64 = /^[0-9a-fA-F]{64}$/;
        if (
          !DR_V1_1_PROTOCOLS.has(con.protocol_kind) ||
          !DR_V1_1_OUTCOMES.has(con.outcome) ||
          !nonempty(con.round_id) ||
          typeof con.round_tuple_digest !== 'string' || !hex64.test(con.round_tuple_digest) ||
          typeof con.message_log_root_digest !== 'string' || !hex64.test(con.message_log_root_digest) ||
          (con.outcome === 'decided' ? !nonempty(con.winning_option) : con.winning_option !== null) ||
          (con.judge_principal_id !== null && !nonempty(con.judge_principal_id))
        ) {
          coverage = 'invalid';
          addCode('DELIVERY_CONSENSUS_VOTE_INVALID');
        } else if (!Array.isArray(con.votes)) {
          coverage = 'invalid';
          addCode('DELIVERY_VOTE_SUMMARY_UNVERIFIABLE');
        } else if (con.votes.length > 128) {
          return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'votes exceeds 128 entries.');
        } else {
          if (con.votes.length !== con.vote_count || (con.vote_count > 0 && con.votes.length === 0)) {
            coverage = 'invalid';
            addCode('DELIVERY_VOTE_SUMMARY_UNVERIFIABLE');
          }
          const seenVids = new Set();
          const seenVoters = new Set();
          const seenVdigs = new Set();
          let validWinnerVotes = 0;
          for (const v of con.votes) {
            if (!v || typeof v !== 'object' || Array.isArray(v)) {
              coverage = 'invalid';
              addCode('DELIVERY_CONSENSUS_VOTE_INVALID');
              continue;
            }
            const vu = checkClosedBrowser(v, DR_V1_1_KEYS.vote, 'swarm_protocol_consensus.votes[]');
            if (vu) return failInvalid('DELIVERY_UNKNOWN_FIELD', vu);
            if (
              !nonempty(v.vote_id) || !nonempty(v.voter_principal_id) || !nonempty(v.option) ||
              typeof v.round_tuple_digest !== 'string' || !hex64.test(v.round_tuple_digest) ||
              typeof v.vote_digest !== 'string' || !hex64.test(v.vote_digest) ||
              typeof v.voter_public_key_hex !== 'string' || !hex64.test(v.voter_public_key_hex) ||
              typeof v.signature !== 'string' || !/^[0-9a-fA-F]{128}$/.test(v.signature)
            ) {
              coverage = 'invalid';
              addCode('DELIVERY_CONSENSUS_VOTE_INVALID');
              continue;
            }
            const lowDig = v.vote_digest.toLowerCase();
            if (
              seenVids.has(v.vote_id) ||
              seenVoters.has(v.voter_principal_id) ||
              seenVdigs.has(lowDig) ||
              v.round_tuple_digest.toLowerCase() !== con.round_tuple_digest.toLowerCase()
            ) {
              coverage = 'invalid';
              addCode('DELIVERY_CONSENSUS_VOTE_REPLAYED');
              continue;
            }
            seenVids.add(v.vote_id);
            seenVoters.add(v.voter_principal_id);
            seenVdigs.add(lowDig);
            if (con.judge_principal_id && v.voter_principal_id === con.judge_principal_id) {
              coverage = 'invalid';
              addCode('DELIVERY_CONSENSUS_VOTE_INVALID');
              continue;
            }
            const voteSigning = DR_V1_1_VOTE_PREFIX + canonicalizeJson({
              option: v.option,
              round_tuple_digest: v.round_tuple_digest,
              vote_id: v.vote_id,
              voter_principal_id: v.voter_principal_id,
            });
            const expVdig = await sha256Hex(enc.encode(voteSigning));
            const vRes = await verifySignatureBytes(
              'ed25519',
              decodeBytes(v.voter_public_key_hex.toLowerCase()),
              decodeBytes(v.signature.toLowerCase()),
              enc.encode(voteSigning),
            );
            if (lowDig !== expVdig || !vRes.valid) {
              coverage = 'invalid';
              addCode('DELIVERY_CONSENSUS_VOTE_INVALID');
              continue;
            }
            if (con.outcome === 'decided' && v.option === con.winning_option) {
              validWinnerVotes += 1;
            }
          }
          if (con.outcome === 'decided' && validWinnerVotes < con.quorum_required) {
            coverage = 'invalid';
            addCode('DELIVERY_VOTE_SUMMARY_UNVERIFIABLE');
          }
        }
      }
    }

    if (rec.local_compositor_provenance !== undefined) {
      const comp = rec.local_compositor_provenance;
      if (!comp || typeof comp !== 'object' || Array.isArray(comp)) {
        coverage = 'invalid';
        addCode('DELIVERY_COMPOSITOR_PROVENANCE_INVALID');
      } else {
        const u = checkClosedBrowser(comp, DR_V1_1_KEYS.compositor, 'local_compositor_provenance');
        if (u) return failInvalid('DELIVERY_UNKNOWN_FIELD', u);
        if (
          !isNonNegSafeIntBrowser(comp.draft_attempts) ||
          !isNonNegSafeIntBrowser(comp.target_verifier_rollbacks) ||
          comp.target_verifier_rollbacks > comp.draft_attempts ||
          (comp.first_verified_token_ms !== null && !isNonNegFiniteBrowser(comp.first_verified_token_ms)) ||
          (comp.draft_generation_ms !== null && !isNonNegFiniteBrowser(comp.draft_generation_ms))
        ) {
          return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'Local compositor numeric bounds violated.');
        }
        if (Array.isArray(comp.engines) && comp.engines.length > 32) {
          return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'engines exceeds 32 entries.');
        }
        const hw = comp.hardware_tuple;
        if (hw && typeof hw === 'object' && !Array.isArray(hw)) {
          const hu = checkClosedBrowser(hw, DR_V1_1_KEYS.hardware_tuple, 'local_compositor_provenance.hardware_tuple');
          if (hu) return failInvalid('DELIVERY_UNKNOWN_FIELD', hu);
        }
        let enginesOk = Array.isArray(comp.engines) && comp.engines.length > 0;
        if (enginesOk) {
          for (const eng of comp.engines) {
            if (!eng || typeof eng !== 'object' || Array.isArray(eng)) {
              enginesOk = false;
              break;
            }
            const eu = checkClosedBrowser(eng, DR_V1_1_KEYS.compositor_engine, 'local_compositor_provenance.engines[]');
            if (eu) return failInvalid('DELIVERY_UNKNOWN_FIELD', eu);
            if (!nonempty(eng.engine_id) || !nonempty(eng.model_id) || !DR_V1_1_FAMILIES.has(eng.family) || eng.verified_enrollment !== true) {
              enginesOk = false;
              break;
            }
          }
        }
        const hwOk =
          Boolean(hw && typeof hw === 'object' && !Array.isArray(hw)) &&
          nonempty(hw.host_os) && nonempty(hw.arch) && nonempty(hw.device_label) &&
          hw.unified_memory_counted_once === true && hw.no_universal_chip_claim === true &&
          (hw.gpu_vram_telemetry === 'measured' || hw.gpu_vram_telemetry === 'unavailable');
        const modeOk = comp.gateway_mode === 'loopback_only' || comp.gateway_mode === 'lan_authenticated';
        if (!modeOk || typeof comp.local_only_enforced !== 'boolean' || typeof comp.tiered_routing_used !== 'boolean' || !enginesOk || !hwOk) {
          coverage = 'invalid';
          addCode('DELIVERY_COMPOSITOR_PROVENANCE_INVALID');
        }
      }
    }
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
    const suppliedArtifact = typeof options.reproducedArtifactSha256 === 'string' ? options.reproducedArtifactSha256.trim().toLowerCase() : '';
    if (suppliedArtifact) {
      if (suppliedArtifact === String(rec.changes.tested_tree_sha256).toLowerCase()) {
        reproduction = 'verified_reproduced';
      } else {
        reproduction = 'reproduction_mismatch';
        addCode('DELIVERY_REPRODUCTION_MISMATCH');
      }
    }
  }

  const overall =
    integrity === 'verified' &&
    coverage === 'complete' &&
    freshness === 'fresh' &&
    reproduction !== 'not_reproducible' &&
    reproduction !== 'reproduction_mismatch';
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
    code: overall ? (isV11 ? 'VERIFIED_DELIVERY_RECORD_V1_1' : 'VERIFIED_DELIVERY_RECORD_V1') : reasons[0] || 'DELIVERY_VERIFICATION_FAILED',
    detectedArtifactKind: detectedKind,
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
      ? `Delivery Record ${versionLabel} verified offline across all 4 independent verdicts (integrity, coverage, freshness, reproduction).`
      : `Delivery Record ${versionLabel} flagged: integrity=${integrity}, coverage=${coverage}, freshness=${freshness}, reproduction=${reproduction}.`,
    proofScopeNote:
      'Four separate verdicts never collapse. Offline verification never proves live signer revocation, current repository permissions, or latest CI head.',
  };
}

export async function verifyArtifactOffline(rawJson, options = {}) {
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const pinnedKeys = parsePinnedKeys(options.pinnedKeys ?? options.trustedKeys ?? '');
  const pqEngineReady = typeof verifyMlDsa65 === 'function' && typeof verifySlhDsaSha2_128s === 'function';

  if (typeof rawJson === 'string' && rawJson.includes('agent-os/delivery-record-envelope/')) {
    const scan = scanRawDeliveryJsonStrictBrowser(rawJson);
    if (!scan.ok) {
      return {
        verifiedOffline: false,
        overall_acceptable: false,
        verdict: 'Unverified',
        verdictClass: 'unverified',
        symbol: '○',
        code: scan.code,
        detectedArtifactKind: 'delivery-record-envelope/v1.1',
        verdicts: { integrity: 'invalid', coverage: 'invalid', freshness: 'stale', reproduction: 'not_reproducible' },
        reason_codes: [scan.code],
        omissions: [],
        requires_live_lookup: ['signer_revocation_status', 'current_repository_permissions', 'latest_ci_head_status'],
        executed_bundled_code: false,
        made_network_calls: false,
        nistFips204And205EngineReady: pqEngineReady,
        reason: scan.message,
      };
    }
  }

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

  if (typeof parsed.envelope_schema === 'string' && parsed.envelope_schema.startsWith('agent-os/delivery-record-envelope/')) {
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

  const isV11 = mode === 'v1.1';
  const recordBody = {
    schema_version: isV11 ? '1.1' : '1.0',
    delivery_record_id: `delrec_webcrypto_${mode.replace('.', '_')}`,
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
  if (isV11) {
    const v1Key = await globalThis.crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const v2Key = await globalThis.crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const mkVote = async (voteId, voterId, kp) => {
      const pubHexV = bytesToHex(new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', kp.publicKey)));
      const roundTuple = '7'.repeat(64);
      const signing = DR_V1_1_VOTE_PREFIX + canonicalizeJson({
        option: 'approve_selected_hunks',
        round_tuple_digest: roundTuple,
        vote_id: voteId,
        voter_principal_id: voterId,
      });
      const dig = await sha256Hex(enc.encode(signing));
      const sig = bytesToHex(new Uint8Array(await globalThis.crypto.subtle.sign('Ed25519', kp.privateKey, enc.encode(signing))));
      return {
        vote_id: voteId,
        voter_principal_id: voterId,
        option: 'approve_selected_hunks',
        round_tuple_digest: roundTuple,
        vote_digest: dig,
        voter_public_key_hex: pubHexV,
        signature: sig,
      };
    };
    recordBody.actor_migrations = [
      {
        migration_id: 'mig_webcrypto_1',
        actor_id: 'backend-worker',
        checkpoint_generation: 1,
        checkpoint_sha256: '4'.repeat(64),
        prev_checkpoint_sha256: null,
        base_revision: '1'.repeat(40),
        source_worker_id: 'node-alpha',
        target_worker_id: 'node-beta',
        file_manifest_sha256: '5'.repeat(64),
        restored_manifest_sha256: '5'.repeat(64),
        cleanup_canary_scan_result: 'passed',
        observed_at: checkObsIso,
        assertion_scope: 'producer_recorded_evidence',
      },
    ];
    recordBody.swarm_protocol_consensus = {
      protocol_kind: 'adversarial_debate',
      round_id: 'round_webcrypto_1',
      round_tuple_digest: '7'.repeat(64),
      message_log_root_digest: '6'.repeat(64),
      send_budget_used: 4,
      send_budget_cap: 12,
      quorum_required: 2,
      vote_count: 2,
      outcome: 'decided',
      winning_option: 'approve_selected_hunks',
      judge_principal_id: 'judge-webcrypto',
      votes: [
        await mkVote('vote_1', 'debater-pro', v1Key),
        await mkVote('vote_2', 'debater-verifier', v2Key),
      ],
    };
    recordBody.local_compositor_provenance = {
      gateway_mode: 'loopback_only',
      local_only_enforced: true,
      engines: [
        { engine_id: 'eng_local_ollama', family: 'ollama', model_id: 'qwen2.5-coder:32b', verified_enrollment: true },
      ],
      tiered_routing_used: true,
      draft_attempts: 4,
      target_verifier_rollbacks: 1,
      first_verified_token_ms: 148,
      draft_generation_ms: 410,
      hardware_tuple: {
        host_os: 'windows',
        arch: 'x86_64',
        device_label: 'Local Verified Node',
        unified_memory_counted_once: true,
        no_universal_chip_claim: true,
        gpu_vram_telemetry: 'measured',
      },
    };
  }
  const recPrefix = isV11 ? DR_V1_1_RECORD_PREFIX : DR_RECORD_PREFIX;
  const envPrefix = isV11 ? DR_V1_1_ENVELOPE_PREFIX : DR_ENVELOPE_PREFIX;
  const envSchema = isV11 ? DR_V1_1_ENVELOPE_SCHEMA : DR_ENVELOPE_SCHEMA;
  const recordSha = await sha256Hex(enc.encode(recPrefix + canonicalizeJson(recordBody)));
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
    envPrefix +
    canonicalizeJson({
      envelope_schema: envSchema,
      record,
      redaction_manifest: redactionManifest,
      reproduction_spec: reproductionSpec,
    });
  const envDigest = await sha256Hex(enc.encode(signingInput));
  const sigBuf = await globalThis.crypto.subtle.sign('Ed25519', keyPair.privateKey, enc.encode(signingInput));
  const envelope = {
    envelope_schema: envSchema,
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
  const isV11 = source.envelope_schema === DR_V1_1_ENVELOPE_SCHEMA;
  if (!verified.overall_acceptable || source.redaction_manifest ||
      (source.envelope_schema !== DR_ENVELOPE_SCHEMA && !isV11) ||
      !recipient || !operator || !reason) throw new Error('Invalid export request');
  const { record_sha256: sourceHash, ...record } = source.record;
  let path, omitted;
  let isReq = false;
  const reqExts = isV11 && Array.isArray(record.agreement?.required_v1_1_extensions) ? record.agreement.required_v1_1_extensions : [];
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
  } else if (isV11 && DR_V1_1_EXT_NAMES.has(field)) {
    path = field;
    omitted = record[field];
    if (omitted === undefined) throw new Error('Field unavailable');
    delete record[field];
    isReq = reqExts.includes(field);
  }
  if (!path || omitted == null) throw new Error('Field unavailable');
  const manifest = {
    redaction_schema: isV11 ? DR_REDACTION_V1_1_SCHEMA : DR_REDACTION_V1_SCHEMA, source_record_sha256: sourceHash,
    recipient_scope: recipient, exported_by: operator, exported_at: new Date().toISOString(),
    omissions: [{ field_path: path, reason, is_required_evidence: isReq,
      omitted_sha256: await sha256Hex(enc.encode(canonicalizeJson(omitted))) }],
  };
  record.open_items = [...(record.open_items || []), { kind: 'redaction_omission', summary: `Withheld ${path}` }];
  const recPrefix = isV11 ? DR_V1_1_RECORD_PREFIX : DR_RECORD_PREFIX;
  const envPrefix = isV11 ? DR_V1_1_ENVELOPE_PREFIX : DR_ENVELOPE_PREFIX;
  const envSchema = isV11 ? DR_V1_1_ENVELOPE_SCHEMA : DR_ENVELOPE_SCHEMA;
  const hash = await sha256Hex(enc.encode(recPrefix + canonicalizeJson(record)));
  const body = { envelope_schema: envSchema, record: { ...record, record_sha256: hash },
    redaction_manifest: manifest, reproduction_spec: source.reproduction_spec };
  const bytes = enc.encode(envPrefix + canonicalizeJson(body));
  const keys = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  const key = bytesToHex(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
  const json = JSON.stringify({ ...body, signer: { scheme: 'ed25519', id: key, public_key: key },
    envelope_digest: await sha256Hex(bytes),
    signature: bytesToHex(new Uint8Array(await crypto.subtle.sign('Ed25519', keys.privateKey, bytes))),
  }, null, 2);
  const check = await verifyArtifactOffline(json, { pinnedKeys: key });
  if (!isReq && !check.overall_acceptable) throw new Error('Invalid copy');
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
  const sampleDeliveryV11ValidBtn = doc.getElementById('sampleDeliveryV11ValidBtn');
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
    sampleDeliveryV11ValidBtn,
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
  sampleDeliveryV11ValidBtn?.addEventListener('click', () => void runVerify({ deliverySample: 'v1.1' }));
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
