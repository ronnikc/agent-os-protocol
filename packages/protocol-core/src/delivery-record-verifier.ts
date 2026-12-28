// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 53 / Sprint 53.0.1 — Cross-Organization Offline Delivery Record v1.0 Verifier
 * & Operator-Authorized Redacted Recipient Exports (`spec/v1/delivery-record-v1.md`).
 *
 * Non-negotiable invariants:
 * 1. Strictly offline: executes ZERO bundled code and makes ZERO network/provider calls.
 * 2. Four strictly separate verdicts (`integrity`, `coverage`, `freshness`, `reproduction`) —
 *    never collapsed into a single pass/fail checkmark.
 * 3. Out-of-band trust root: self-supplied unknown signer keys ALWAYS fail closed as
 *    `integrity: 'untrusted'` (`DELIVERY_SIGNER_UNTRUSTED`), even when signature math passes.
 * 4. Tamper-evident recipient redaction: omissions MUST be declared in `redaction_manifest`
 *    with `source_record_sha256` and omitted value SHA-256; withholding required acceptance
 *    checks or core artifact evidence ALWAYS yields `coverage: 'incomplete_omissions'`
 *    (`DELIVERY_EVIDENCE_WITHHELD`), regardless of caller-supplied `is_required_evidence` flags.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import {
  computeDeliveryRecordDigest,
  DELIVERY_RECORD_SCHEMA_VERSION,
  type DeliveryCheckEntry,
  type ProjectDeliveryRecord,
} from './delivery-record.js';

export const DELIVERY_RECORD_ENVELOPE_SCHEMA = 'agent-os/delivery-record-envelope/v1' as const;
export const DELIVERY_RECORD_ENVELOPE_DOMAIN_PREFIX = 'agent-os-delivery-record-envelope-v1:' as const;
export const DELIVERY_REDACTION_MANIFEST_SCHEMA = 'agent-os/delivery-redaction-manifest/v1' as const;
export const DELIVERY_DEFAULT_MAX_CHECK_AGE_SECONDS = 86_400; // 24h
export const DELIVERY_CLOCK_SKEW_SECONDS = 300; // 5m

const FORBIDDEN_KEY_RE =
  /(api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token|refresh[_-]?token|bearer|vault|credential|signing[_-]?key|authorization|mnemonic|wallet[_-]?seed)/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
];

const ED25519_SPKI_DER_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export type DeliveryIntegrityVerdict = 'verified' | 'tampered' | 'untrusted' | 'invalid';
export type DeliveryCoverageVerdict = 'complete' | 'incomplete_omissions' | 'missing_required_checks' | 'invalid';
export type DeliveryFreshnessVerdict = 'fresh' | 'stale' | 'live_lookup_required';
export type DeliveryReproductionVerdict =
  | 'verified_reproduced'
  | 'reproducible'
  | 'reproduction_mismatch'
  | 'not_reproducible';

export interface DeliveryRedactionOmission {
  field_path: string;
  omitted_sha256: string;
  reason: string;
  is_required_evidence: boolean;
}

export interface DeliveryRedactionManifest {
  redaction_schema: typeof DELIVERY_REDACTION_MANIFEST_SCHEMA;
  source_record_sha256: string;
  recipient_scope: string;
  exported_by: string;
  exported_at: string;
  omissions: DeliveryRedactionOmission[];
}

export interface DeliveryReproductionSpec {
  input_digest: string;
  artifact_digests: Record<string, string>;
  reproducible_checks: string[];
  instructions: string;
}

export interface DeliveryEnvelopeSigner {
  scheme: 'ed25519';
  id: string;
  public_key: string;
}

export interface SignedDeliveryRecordEnvelope {
  envelope_schema: typeof DELIVERY_RECORD_ENVELOPE_SCHEMA;
  record: ProjectDeliveryRecord;
  redaction_manifest: DeliveryRedactionManifest | null;
  reproduction_spec: DeliveryReproductionSpec | null;
  signer: DeliveryEnvelopeSigner;
  envelope_digest: string;
  signature: string;
}

export interface DeliveryEnvelopeSigningIdentity {
  signerId: string;
  privateKeyPem: string | KeyObject;
  publicKeyPem?: string | KeyObject;
}

export interface CrossOrgDeliveryVerificationOptions {
  /** Independently pinned trusted Ed25519 public keys (SPKI PEM, raw 32-byte hex, or base64url). */
  trustedPublicKeys: readonly string[];
  /** Reference verification timestamp in ISO-8601 UTC or epoch ms (defaults to Date.now()). */
  now?: string | number;
  /** Maximum acceptable age of required check observations in seconds (default 86400 = 24h). */
  maxCheckAgeSeconds?: number;
  /** Optional independently reproduced tested_tree_sha256 digest supplied by recipient. */
  reproducedArtifactSha256?: string;
  /** Optional map of check_id -> independently reproduced evidence_digest supplied by recipient. */
  reproducedCheckDigests?: Record<string, string>;
}

export interface CrossOrgDeliveryVerificationResult {
  overall_acceptable: boolean;
  verdicts: {
    integrity: DeliveryIntegrityVerdict;
    coverage: DeliveryCoverageVerdict;
    freshness: DeliveryFreshnessVerdict;
    reproduction: DeliveryReproductionVerdict;
  };
  reason_codes: string[];
  errors: string[];
  warnings: string[];
  requires_live_lookup: string[];
  omissions: DeliveryRedactionOmission[];
  trusted_signer_id: string | null;
  record_sha256: string | null;
  envelope_digest: string | null;
  executed_bundled_code: false;
  made_network_calls: false;
}

export interface RedactionTargetSpec {
  /**
   * Supported structured targets:
   * - `cost_units`: strips cost unit detail list (optional evidence)
   * - `selected_files`: strips selected file path list (optional evidence unless required)
   * - `check:<check_id>`: withholds a specific check entry (ALWAYS marked `is_required_evidence: true` if listed in `agreement.acceptance_checks`)
   * - `linked_audit_bundle`: clears `linked_audit_bundle_sha256` (optional evidence)
   */
  target: 'cost_units' | 'selected_files' | 'linked_audit_bundle' | `check:${string}`;
  reason: string;
  /** Caller hint; server logic upgrades to `true` whenever a required acceptance check is withheld. */
  isRequiredEvidence?: boolean;
}

export interface CreateRedactedDeliveryExportInput {
  trustedSourcePublicKeys?: readonly string[];
  recipientScope: string;
  exportedBy: string;
  exportedAt?: string;
  redactions: readonly RedactionTargetSpec[];
  signer: DeliveryEnvelopeSigningIdentity;
}

export function canonicalDeliveryJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalDeliveryJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalDeliveryJson(obj[k])}`)
    .join(',')}}`;
}

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

function detectLeakedSecrets(value: unknown, path: string, findings: string[]): void {
  if (typeof value === 'string') {
    for (const pat of SECRET_VALUE_PATTERNS) {
      if (pat.test(value)) {
        findings.push(`DELIVERY_SECRET_LEAK_DETECTED at ${path}`);
        return;
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => detectLeakedSecrets(v, `${path}[${i}]`, findings));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEY_RE.test(k)) {
        findings.push(`DELIVERY_SECRET_LEAK_DETECTED forbidden key at ${path}.${k}`);
        continue;
      }
      detectLeakedSecrets(v, `${path}.${k}`, findings);
    }
  }
}

/**
 * Normalizes an Ed25519 public key (SPKI PEM, 64-char raw hex, or base64url raw 32 bytes)
 * into a canonical 64-character lowercase hex string of the 32 raw Ed25519 public key bytes.
 */
export function normalizeEd25519PublicKeyHex(rawKey: string): string | null {
  const trimmed = String(rawKey ?? '').trim();
  if (!trimmed) return null;

  if (trimmed.includes('BEGIN PUBLIC KEY')) {
    try {
      const keyObj = createPublicKey(trimmed);
      const der = keyObj.export({ type: 'spki', format: 'der' });
      if (der.length === 44 && der.subarray(0, 12).equals(ED25519_SPKI_DER_PREFIX)) {
        return der.subarray(12).toString('hex').toLowerCase();
      }
      return null;
    } catch {
      return null;
    }
  }

  const hexCandidate = trimmed.replace(/^0x/i, '');
  if (/^[0-9a-fA-F]{64}$/.test(hexCandidate)) {
    return hexCandidate.toLowerCase();
  }

  try {
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) return null;
    const b64 = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const buf = Buffer.from(b64 + pad, 'base64');
    if (buf.length === 32) return buf.toString('hex').toLowerCase();
    if (buf.length === 44 && buf.subarray(0, 12).equals(ED25519_SPKI_DER_PREFIX)) {
      return buf.subarray(12).toString('hex').toLowerCase();
    }
  } catch {
    return null;
  }
  return null;
}

function rawHexToSpkiPublicKey(rawHex: string): KeyObject {
  const der = Buffer.concat([ED25519_SPKI_DER_PREFIX, Buffer.from(rawHex, 'hex')]);
  return createPublicKey({ key: der, format: 'der', type: 'spki' });
}

function buildEnvelopeSigningBody(envelope: {
  envelope_schema: typeof DELIVERY_RECORD_ENVELOPE_SCHEMA;
  record: ProjectDeliveryRecord;
  redaction_manifest: DeliveryRedactionManifest | null;
  reproduction_spec: DeliveryReproductionSpec | null;
}): string {
  return `${DELIVERY_RECORD_ENVELOPE_DOMAIN_PREFIX}${canonicalDeliveryJson({
    envelope_schema: envelope.envelope_schema,
    record: envelope.record,
    redaction_manifest: envelope.redaction_manifest,
    reproduction_spec: envelope.reproduction_spec,
  })}`;
}

export function computeDeliveryEnvelopeDigest(envelope: {
  envelope_schema: typeof DELIVERY_RECORD_ENVELOPE_SCHEMA;
  record: ProjectDeliveryRecord;
  redaction_manifest: DeliveryRedactionManifest | null;
  reproduction_spec: DeliveryReproductionSpec | null;
}): string {
  return sha256Hex(buildEnvelopeSigningBody(envelope));
}

function buildDefaultReproductionSpec(record: ProjectDeliveryRecord): DeliveryReproductionSpec {
  const artifactDigests: Record<string, string> = {};
  if (record.changes?.tested_tree_sha256) {
    artifactDigests.tested_tree_sha256 = record.changes.tested_tree_sha256;
  }
  if (record.changes?.reviewed_selection_digest) {
    artifactDigests.reviewed_selection_digest = record.changes.reviewed_selection_digest;
  }
  const reproducibleChecks = (record.checks ?? [])
    .filter((c) => isAuthoritativeCheck(c) && c.verdict === 'passed')
    .map((c) => c.check_id)
    .sort();
  return {
    input_digest: record.agreement.input_digest,
    artifact_digests: artifactDigests,
    reproducible_checks: reproducibleChecks,
    instructions:
      'Re-run the declared acceptance checks against agreement.input_digest offline or in an isolated workspace and compare artifact_digests.tested_tree_sha256.',
  };
}

/**
 * Signs a canonical `ProjectDeliveryRecord` into a `SignedDeliveryRecordEnvelope` (`v1.0`).
 */
export function signDeliveryRecordEnvelope(
  record: ProjectDeliveryRecord,
  signer: DeliveryEnvelopeSigningIdentity,
  options: {
    redactionManifest?: DeliveryRedactionManifest | null;
    reproductionSpec?: DeliveryReproductionSpec | null;
  } = {},
): SignedDeliveryRecordEnvelope {
  const leaks: string[] = [];
  detectLeakedSecrets(record, 'record', leaks);
  detectLeakedSecrets(options.reproductionSpec, 'reproduction_spec', leaks);
  if (options.redactionManifest) {
    detectLeakedSecrets(options.redactionManifest, 'redaction_manifest', leaks);
  }
  if (leaks.length > 0) {
    throw new Error(`DELIVERY_SECRET_LEAK_DETECTED: ${leaks[0]}`);
  }

  const { record_sha256, ...recordBody } = record;
  const expectedRecordDigest = computeDeliveryRecordDigest(recordBody);
  if (record_sha256 !== expectedRecordDigest) {
    throw new Error('DELIVERY_RECORD_TAMPERED: record_sha256 does not match canonical record body.');
  }

  const privKey = typeof signer.privateKeyPem === 'string' ? createPrivateKey(signer.privateKeyPem) : signer.privateKeyPem;
  const pubKeyObj =
    signer.publicKeyPem !== undefined
      ? typeof signer.publicKeyPem === 'string'
        ? createPublicKey(signer.publicKeyPem)
        : signer.publicKeyPem
      : createPublicKey(privKey);
  if (privKey.asymmetricKeyType !== 'ed25519' || !createPublicKey(privKey).equals(pubKeyObj)) {
    throw new Error('DELIVERY_SIGNER_KEY_MISMATCH');
  }
  const pubPem = pubKeyObj.export({ type: 'spki', format: 'pem' }).toString().trim();

  const redaction_manifest = options.redactionManifest ?? null;
  const reproduction_spec =
    options.reproductionSpec === undefined ? buildDefaultReproductionSpec(record) : options.reproductionSpec;

  const signingInput = buildEnvelopeSigningBody({
    envelope_schema: DELIVERY_RECORD_ENVELOPE_SCHEMA,
    record,
    redaction_manifest,
    reproduction_spec,
  });
  const envelope_digest = sha256Hex(signingInput);
  const signature = cryptoSign(null, Buffer.from(signingInput, 'utf8'), privKey).toString('hex');

  return {
    envelope_schema: DELIVERY_RECORD_ENVELOPE_SCHEMA,
    record: structuredClone(record),
    redaction_manifest: redaction_manifest ? structuredClone(redaction_manifest) : null,
    reproduction_spec: reproduction_spec ? structuredClone(reproduction_spec) : null,
    signer: {
      scheme: 'ed25519',
      id: signer.signerId.trim(),
      public_key: pubPem,
    },
    envelope_digest,
    signature,
  };
}

/**
 * Produces an operator-authorized, recipient-scoped redacted Delivery Record export with an explicit
 * tamper-evident `redaction_manifest`. Refuses silent omissions and forces `is_required_evidence: true`
 * whenever any required acceptance check is withheld.
 */
export function createRedactedDeliveryExport(
  sourceEnvelope: SignedDeliveryRecordEnvelope,
  input: CreateRedactedDeliveryExportInput,
): SignedDeliveryRecordEnvelope {
  if (!input.recipientScope?.trim() || !input.exportedBy?.trim()) {
    throw new Error('REDACTION_AUTHORIZATION_REQUIRED: recipientScope and exportedBy must be non-empty.');
  }
  if (!Array.isArray(input.redactions) || input.redactions.length === 0) {
    throw new Error('SILENT_OMISSION_FORBIDDEN: At least one explicit redaction target with a reason is required.');
  }

  if (sourceEnvelope.redaction_manifest || new Set(input.redactions.map(r => r.target)).size !== input.redactions.length) {
    throw new Error('REDACTION_ALREADY_APPLIED');
  }
  const trustedPublicKeys = input.trustedSourcePublicKeys ?? [
    createPublicKey(input.signer.privateKeyPem).export({ type: 'spki', format: 'pem' }).toString(),
  ];
  const source = verifyDeliveryRecordCrossOrg(sourceEnvelope, { trustedPublicKeys });
  if (source.verdicts.integrity !== 'verified' || source.verdicts.coverage !== 'complete' ||
      source.verdicts.reproduction !== 'reproducible') throw new Error('REDACTION_SOURCE_UNVERIFIED');
  const cloned = structuredClone(sourceEnvelope.record);
  const sourceRecordSha = sourceEnvelope.record.record_sha256;
  const requiredCheckSet = new Set((cloned.agreement?.acceptance_checks ?? []).map((s) => String(s).trim()));
  const omissions: DeliveryRedactionOmission[] = [];

  for (const spec of input.redactions) {
    const reason = String(spec.reason ?? '').trim();
    if (!reason) {
      throw new Error(`SILENT_OMISSION_FORBIDDEN: Redaction target "${spec.target}" must provide a non-empty reason.`);
    }

    if (spec.target === 'cost_units') {
      const omittedHash = sha256Hex(canonicalDeliveryJson(cloned.cost_breakdown.units));
      cloned.cost_breakdown.units = [];
      omissions.push({
        field_path: 'cost_breakdown.units',
        omitted_sha256: omittedHash,
        reason,
        is_required_evidence: Boolean(spec.isRequiredEvidence),
      });
    } else if (spec.target === 'selected_files') {
      const omittedHash = sha256Hex(canonicalDeliveryJson(cloned.changes.selected_files));
      cloned.changes.selected_files = [];
      omissions.push({
        field_path: 'changes.selected_files',
        omitted_sha256: omittedHash,
        reason,
        is_required_evidence: Boolean(spec.isRequiredEvidence),
      });
    } else if (spec.target === 'linked_audit_bundle') {
      const omittedHash = sha256Hex(canonicalDeliveryJson(cloned.linked_audit_bundle_sha256));
      cloned.linked_audit_bundle_sha256 = null;
      omissions.push({
        field_path: 'linked_audit_bundle_sha256',
        omitted_sha256: omittedHash,
        reason,
        is_required_evidence: Boolean(spec.isRequiredEvidence),
      });
    } else if (spec.target.startsWith('check:')) {
      const checkId = spec.target.slice('check:'.length).trim();
      const idx = cloned.checks.findIndex((c) => c.check_id === checkId || c.name === checkId);
      if (idx === -1) {
        throw new Error(`REDACTION_TARGET_NOT_FOUND: Check "${checkId}" does not exist in source record.`);
      }
      const [removed] = cloned.checks.splice(idx, 1);
      const isRequired =
        requiredCheckSet.has(removed.check_id) ||
        requiredCheckSet.has(removed.name) ||
        Boolean(spec.isRequiredEvidence);
      omissions.push({
        field_path: `checks[${removed.check_id}]`,
        omitted_sha256: sha256Hex(canonicalDeliveryJson(removed)),
        reason,
        is_required_evidence: isRequired,
      });
    } else {
      throw new Error(`UNSUPPORTED_REDACTION_TARGET: "${String(spec.target)}"`);
    }
  }

  cloned.open_items = [
    ...(cloned.open_items ?? []),
    {
      kind: 'redaction_omission',
      summary: `Recipient-scoped export for ${input.recipientScope.trim()} withheld ${omissions.length} item(s): ${omissions.map((o) => o.field_path).join(', ')}.`,
    },
  ];

  const { record_sha256: _oldDigest, ...bodyWithoutDigest } = cloned;
  const newRecord: ProjectDeliveryRecord = {
    ...bodyWithoutDigest,
    record_sha256: computeDeliveryRecordDigest(bodyWithoutDigest),
  };

  const manifest: DeliveryRedactionManifest = {
    redaction_schema: DELIVERY_REDACTION_MANIFEST_SCHEMA,
    source_record_sha256: sourceRecordSha,
    recipient_scope: input.recipientScope.trim(),
    exported_by: input.exportedBy.trim(),
    exported_at: input.exportedAt ?? new Date().toISOString(),
    omissions,
  };

  return signDeliveryRecordEnvelope(newRecord, input.signer, {
    redactionManifest: manifest,
    reproductionSpec: buildDefaultReproductionSpec(newRecord),
  });
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function isAuthoritativeCheck(c: DeliveryCheckEntry): boolean {
  return (
    c.provenance === 'aos_verified' ||
    c.provenance === 'ci_observed' ||
    c.provenance === 'independent_reproduction'
  );
}

/**
 * Pure, zero-code-execution, zero-network cross-organization Delivery Record v1.0 verifier.
 * Emits 4 strictly separate verdicts (`integrity`, `coverage`, `freshness`, `reproduction`).
 */
export function verifyDeliveryRecordCrossOrg(
  envelope: unknown,
  options: CrossOrgDeliveryVerificationOptions,
): CrossOrgDeliveryVerificationResult {
  try {
    return checkDeliveryEnvelope(envelope, options);
  } catch {
    // Malformed nested fields also return the structured invalid-envelope result.
    return checkDeliveryEnvelope(null, options);
  }
}

function checkDeliveryEnvelope(
  envelope: unknown,
  options: CrossOrgDeliveryVerificationOptions,
): CrossOrgDeliveryVerificationResult {
  const reasonCodes = new Set<string>();
  const errors: string[] = [];
  const warnings: string[] = [];
  const requiresLiveLookup = [
    'signer_revocation_status',
    'current_repository_permissions',
    'latest_ci_head_status',
  ];

  const failInvalid = (code: string, message: string): CrossOrgDeliveryVerificationResult => {
    reasonCodes.add(code);
    errors.push(message);
    return {
      overall_acceptable: false,
      verdicts: {
        integrity: 'invalid',
        coverage: 'invalid',
        freshness: 'stale',
        reproduction: 'not_reproducible',
      },
      reason_codes: [...reasonCodes],
      errors,
      warnings,
      requires_live_lookup: requiresLiveLookup,
      omissions: [],
      trusted_signer_id: null,
      record_sha256: null,
      envelope_digest: null,
      executed_bundled_code: false,
      made_network_calls: false,
    };
  };

  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return failInvalid('DELIVERY_INVALID_ENVELOPE', 'Delivery envelope must be a JSON object.');
  }

  const env = envelope as Partial<SignedDeliveryRecordEnvelope>;
  if (env.envelope_schema !== DELIVERY_RECORD_ENVELOPE_SCHEMA) {
    return failInvalid(
      'DELIVERY_INVALID_ENVELOPE',
      `Unsupported envelope_schema "${String(env.envelope_schema)}"; expected "${DELIVERY_RECORD_ENVELOPE_SCHEMA}".`,
    );
  }
  if (!env.record || typeof env.record !== 'object' || env.record.schema_version !== DELIVERY_RECORD_SCHEMA_VERSION) {
    return failInvalid(
      'DELIVERY_INVALID_ENVELOPE',
      `Unsupported or missing record.schema_version; expected "${DELIVERY_RECORD_SCHEMA_VERSION}".`,
    );
  }

  const record = env.record;
  const omissions: DeliveryRedactionOmission[] = Array.isArray(env.redaction_manifest?.omissions)
    ? env.redaction_manifest.omissions
    : [];

  // ── 1. INTEGRITY VERDICT ───────────────────────────────────────────────────
  if (env.redaction_manifest != null && (env.redaction_manifest.redaction_schema !== DELIVERY_REDACTION_MANIFEST_SCHEMA ||
      !env.redaction_manifest.exported_at?.trim() || !env.redaction_manifest.recipient_scope?.trim() || !env.redaction_manifest.exported_by?.trim() ||
      !/^[a-f0-9]{64}$/i.test(env.redaction_manifest.source_record_sha256) || !omissions.length ||
      omissions.some(o => !o.field_path?.trim() || !o.reason?.trim() || typeof o.is_required_evidence !== 'boolean' ||
        !/^[a-f0-9]{64}$/i.test(o.omitted_sha256)))) {
    return failInvalid('DELIVERY_INVALID_ENVELOPE', 'Invalid redaction manifest.');
  }
  let integrity: DeliveryIntegrityVerdict = 'verified';
  let trustedSignerId: string | null = null;

  const secretLeaks: string[] = [];
  detectLeakedSecrets(env, 'envelope', secretLeaks);
  if (secretLeaks.length > 0) {
    integrity = 'invalid';
    reasonCodes.add('DELIVERY_SECRET_LEAK_DETECTED');
    errors.push(...secretLeaks);
  }

  const { record_sha256, ...recordBody } = record;
  const expectedRecordSha = computeDeliveryRecordDigest(recordBody);
  if (!record_sha256 || record_sha256 !== expectedRecordSha) {
    integrity = 'tampered';
    reasonCodes.add('DELIVERY_RECORD_TAMPERED');
    errors.push('record.record_sha256 does not match canonical record bytes.');
  }

  const expectedEnvelopeDigest = computeDeliveryEnvelopeDigest({
    envelope_schema: DELIVERY_RECORD_ENVELOPE_SCHEMA,
    record,
    redaction_manifest: env.redaction_manifest ?? null,
    reproduction_spec: env.reproduction_spec ?? null,
  });
  if (!env.envelope_digest || env.envelope_digest !== expectedEnvelopeDigest) {
    integrity = 'tampered';
    reasonCodes.add('DELIVERY_RECORD_TAMPERED');
    errors.push('envelope_digest does not match canonical envelope bytes.');
  }

  if (!env.signer || env.signer.scheme !== 'ed25519' || typeof env.signer.public_key !== 'string' ||
      typeof env.signature !== 'string' || !env.signature) {
    integrity = 'invalid';
    reasonCodes.add('DELIVERY_SIGNATURE_INVALID');
    errors.push('Envelope signer metadata or Ed25519 signature is missing.');
  } else {
    const signerHex = normalizeEd25519PublicKeyHex(env.signer.public_key);
    const sigClean = String(env.signature).trim();
    const sigBuf = /^[0-9a-fA-F]{128}$/.test(sigClean) ? Buffer.from(sigClean, 'hex') : null;
    if (!signerHex || !sigBuf) {
      integrity = 'tampered';
      reasonCodes.add('DELIVERY_SIGNATURE_INVALID');
      errors.push('Malformed Ed25519 public key or 64-byte hex signature.');
    } else {
      const signingInput = buildEnvelopeSigningBody({
        envelope_schema: DELIVERY_RECORD_ENVELOPE_SCHEMA,
        record,
        redaction_manifest: env.redaction_manifest ?? null,
        reproduction_spec: env.reproduction_spec ?? null,
      });
      let sigMathOk = false;
      try {
        sigMathOk = cryptoVerify(null, Buffer.from(signingInput, 'utf8'), rawHexToSpkiPublicKey(signerHex), sigBuf);
      } catch {
        sigMathOk = false;
      }

      if (!sigMathOk) {
        integrity = 'tampered';
        reasonCodes.add('DELIVERY_SIGNATURE_INVALID');
        errors.push('Ed25519 signature does not verify against canonical envelope bytes.');
      } else {
        const pinnedHexSet = new Set(
          (options.trustedPublicKeys ?? [])
            .map((k) => normalizeEd25519PublicKeyHex(k))
            .filter((k): k is string => Boolean(k)),
        );
        if (pinnedHexSet.size === 0 || !pinnedHexSet.has(signerHex)) {
          if (integrity === 'verified') {
            integrity = 'untrusted';
          }
          reasonCodes.add('DELIVERY_SIGNER_UNTRUSTED');
          errors.push(
            'Signer public key is not in the recipient-pinned trusted key set; self-supplied keys are never trusted.',
          );
        } else {
          if (integrity === 'verified') trustedSignerId = signerHex;
        }
      }
    }
  }

  // ── 2. COVERAGE VERDICT ────────────────────────────────────────────────────
  let coverage: DeliveryCoverageVerdict = 'complete';

  if (
    record.actors?.reviewer &&
    record.actors?.worker &&
    record.actors.reviewer.agent_id === record.actors.worker.agent_id
  ) {
    coverage = 'invalid';
    reasonCodes.add('DELIVERY_SELF_REVIEW_FORBIDDEN');
    errors.push('Worker and reviewer identities must be distinct.');
  }

  if (
    !record.changes?.tested_tree_sha256 ||
    !record.changes?.reviewed_selection_digest ||
    record.changes.tested_tree_sha256 !== record.changes.reviewed_selection_digest
  ) {
    if (coverage === 'complete') coverage = 'invalid';
    reasonCodes.add('DELIVERY_SELECTION_DIGEST_MISMATCH');
    errors.push('reviewed_selection_digest does not match tested_tree_sha256.');
  }

  const checks = Array.isArray(record.checks) ? record.checks : [];
  const authoritativePassing = checks.filter((c) => isAuthoritativeCheck(c) && c.verdict === 'passed');
  const workerOnly = checks.filter((c) => !isAuthoritativeCheck(c));
  if (workerOnly.length > 0) {
    warnings.push(`${workerOnly.length} check(s) carry non-authoritative worker-reported provenance.`);
  }

  const requiredChecks = Array.isArray(record.agreement?.acceptance_checks)
    ? record.agreement.acceptance_checks.map((s) => String(s).trim()).filter(Boolean)
    : [];

  // Check explicit redaction manifest for withheld required evidence
  if (!record.actors?.worker?.agent_id?.trim() || !record.actors?.reviewer?.agent_id?.trim() ||
      !requiredChecks.length || new Set(requiredChecks).size !== requiredChecks.length ||
      requiredChecks.some(req => checks.filter(c => c.check_id === req || c.name === req).length > 1) ||
      new Set(checks.map(c => c.check_id)).size !== checks.length ||
      authoritativePassing.some(c => !c.check_id?.trim() || !c.attempt_id || c.attempt_id !== record.actors.attempt_id ||
        !/^[a-f0-9]{64}$/i.test(c.evidence_digest))) {
    coverage = 'invalid';
    reasonCodes.add('DELIVERY_INVALID_EVIDENCE');
    errors.push('Missing or ambiguous identities, acceptance criteria or check evidence.');
  }
  const withheldRequired = omissions.filter((o) => {
    if (o.is_required_evidence) return true;
    const fp = String(o.field_path ?? '');
    if (fp.startsWith('changes.tested_tree_sha256') || fp.startsWith('agreement.input_digest')) return true;
    if (fp.startsWith('checks[')) {
      const inner = fp.slice('checks['.length, -1);
      if (requiredChecks.includes(inner)) return true;
    }
    return false;
  });

  if (withheldRequired.length > 0) {
    if (coverage === 'complete') coverage = 'incomplete_omissions';
    reasonCodes.add('DELIVERY_EVIDENCE_WITHHELD');
    errors.push(
      `Redacted export withheld ${withheldRequired.length} required evidence item(s): ${withheldRequired.map((o) => o.field_path).join(', ')}.`,
    );
  } else if (omissions.length > 0) {
    warnings.push(
      `Redacted export omitted ${omissions.length} optional field(s): ${omissions.map((o) => o.field_path).join(', ')}.`,
    );
  }

  // Verify every agreed acceptance check has a passing authoritative check
  const missingRequired: string[] = [];
  for (const reqCheck of requiredChecks) {
    const matched = authoritativePassing.some(
      (c) => c.check_id === reqCheck || c.name === reqCheck,
    );
    if (!matched) {
      missingRequired.push(reqCheck);
    }
  }

  if (authoritativePassing.length === 0) {
    if (coverage === 'complete') {
      coverage = withheldRequired.length > 0 ? 'incomplete_omissions' : 'missing_required_checks';
    }
    reasonCodes.add(workerOnly.length > 0 ? 'DELIVERY_WORKER_ONLY_CHECKS' : 'DELIVERY_MISSING_REQUIRED_CHECK');
    errors.push('No passing authoritative (aos_verified / ci_observed / independent_reproduction) checks present.');
  } else if (missingRequired.length > 0) {
    if (coverage === 'complete') {
      coverage = 'missing_required_checks';
    }
    reasonCodes.add('DELIVERY_MISSING_REQUIRED_CHECK');
    errors.push(`Missing passing authoritative check(s): ${missingRequired.join(', ')}.`);
  }

  // ── 3. FRESHNESS VERDICT ───────────────────────────────────────────────────
  let freshness: DeliveryFreshnessVerdict = 'fresh';
  if ((options.now !== undefined && parseTimestampMs(options.now) === null) ||
      (options.maxCheckAgeSeconds !== undefined && (!Number.isFinite(options.maxCheckAgeSeconds) || options.maxCheckAgeSeconds < 0))) {
    return failInvalid('DELIVERY_INVALID_ENVELOPE', 'Invalid verification time or age limit.');
  }
  const nowMs = parseTimestampMs(options.now) ?? Date.now();
  const maxAgeSec =
    typeof options.maxCheckAgeSeconds === 'number' && Number.isFinite(options.maxCheckAgeSeconds) && options.maxCheckAgeSeconds >= 0
      ? options.maxCheckAgeSeconds
      : DELIVERY_DEFAULT_MAX_CHECK_AGE_SECONDS;

  if (record.agreement?.expires_at != null) {
    const expMs = parseTimestampMs(record.agreement.expires_at);
    if (expMs === null || expMs <= nowMs) {
      freshness = 'stale';
      reasonCodes.add('DELIVERY_EXPIRED');
      errors.push(`Delivery agreement expired at ${String(record.agreement.expires_at)}.`);
    }
  }

  for (const check of authoritativePassing) {
    const obsMs = parseTimestampMs(check.observed_at);
    if (obsMs === null) {
      freshness = 'stale';
      reasonCodes.add('DELIVERY_CHECK_STALE');
      errors.push(`Check "${check.check_id}" has invalid observed_at timestamp.`);
      continue;
    }
    const ageSec = (nowMs - obsMs) / 1000;
    if (ageSec > maxAgeSec) {
      freshness = 'stale';
      reasonCodes.add('DELIVERY_CHECK_STALE');
      errors.push(
        `Check "${check.check_id}" observation is stale (${Math.round(ageSec)}s old > max ${maxAgeSec}s).`,
      );
    } else if (ageSec < -DELIVERY_CLOCK_SKEW_SECONDS) {
      freshness = 'stale';
      reasonCodes.add('DELIVERY_CHECK_STALE');
      errors.push(`Check "${check.check_id}" observed_at is in the future beyond clock skew tolerance.`);
    }
  }

  if ((record.open_items ?? []).some((item) => item.kind === 'stale_check')) {
    freshness = 'stale';
    reasonCodes.add('DELIVERY_CHECK_STALE');
    errors.push('Delivery Record open_items flags one or more stale checks.');
  }

  // ── 4. REPRODUCTION VERDICT ────────────────────────────────────────────────
  let reproduction: DeliveryReproductionVerdict = 'not_reproducible';
  const hasInputDigest = Boolean(record.agreement?.input_digest && /^[0-9a-fA-F]{64}$/.test(record.agreement.input_digest));
  const hasTreeDigest = Boolean(record.changes?.tested_tree_sha256 && /^[0-9a-fA-F]{64}$/.test(record.changes.tested_tree_sha256));
  const hasReproChecks = authoritativePassing.length > 0 && withheldRequired.length === 0;

  const spec = env.reproduction_spec;
  const listed = spec?.reproducible_checks;
  const bound = spec && spec.input_digest === record.agreement?.input_digest && spec.instructions?.trim() &&
    spec.artifact_digests?.tested_tree_sha256 === record.changes?.tested_tree_sha256 &&
    spec.artifact_digests?.reviewed_selection_digest === record.changes?.reviewed_selection_digest &&
    Array.isArray(listed) && listed.length === authoritativePassing.length &&
    authoritativePassing.every(c => listed.includes(c.check_id));
  if (!bound || !hasInputDigest || !hasTreeDigest) reasonCodes.add('DELIVERY_REPRODUCTION_SPEC_INVALID');
  if (hasInputDigest && hasTreeDigest && hasReproChecks && bound) {
    reproduction = 'reproducible';

    const suppliedArtifact = options.reproducedArtifactSha256?.trim().toLowerCase();
    const suppliedCheckDigests = options.reproducedCheckDigests;
    if (suppliedArtifact || (suppliedCheckDigests && Object.keys(suppliedCheckDigests).length > 0)) {
      let reproMismatch = false;
      if (suppliedArtifact && suppliedArtifact !== record.changes.tested_tree_sha256.toLowerCase()) {
        reproMismatch = true;
        reasonCodes.add('DELIVERY_REPRODUCTION_MISMATCH');
        errors.push(
          `Reproduced artifact digest ${suppliedArtifact} does not match delivered tested_tree_sha256 ${record.changes.tested_tree_sha256}.`,
        );
      }
      if (suppliedCheckDigests) {
        for (const [cid, expectedEvDigest] of Object.entries(suppliedCheckDigests)) {
          const check = authoritativePassing.find((c) => c.check_id === cid);
          if (!check || check.evidence_digest.toLowerCase() !== String(expectedEvDigest).trim().toLowerCase()) {
            reproMismatch = true;
            reasonCodes.add('DELIVERY_REPRODUCTION_MISMATCH');
            errors.push(`Reproduced check evidence digest mismatch for "${cid}".`);
          }
        }
      }
      reproduction = reproMismatch ? 'reproduction_mismatch' : suppliedArtifact ? 'verified_reproduced' : 'reproducible';
    }
  }

  const overall_acceptable =
    integrity === 'verified' &&
    coverage === 'complete' &&
    freshness === 'fresh' &&
    reproduction !== 'reproduction_mismatch' &&
    reproduction !== 'not_reproducible';

  return {
    overall_acceptable,
    verdicts: {
      integrity,
      coverage,
      freshness,
      reproduction,
    },
    reason_codes: [...reasonCodes],
    errors,
    warnings,
    requires_live_lookup: requiresLiveLookup,
    omissions,
    trusted_signer_id: trustedSignerId,
    record_sha256: record_sha256 ?? null,
    envelope_digest: env.envelope_digest ?? null,
    executed_bundled_code: false,
    made_network_calls: false,
  };
}
