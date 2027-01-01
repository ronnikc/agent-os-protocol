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
  computeDeliveryRecordDigestV11,
  computeDeliveryVoteDigestV11,
  computeDeliveryVoteSigningInputV11,
  DELIVERY_RECORD_SCHEMA_VERSION,
  DELIVERY_RECORD_V1_1_SCHEMA_VERSION,
  type AnyProjectDeliveryRecord,
  type DeliveryCheckEntry,
  type DeliverySwarmVoteEntry,
  type DeliveryV11ExtensionKey,
  type ProjectDeliveryRecord,
  type ProjectDeliveryRecordV11,
} from './delivery-record.js';

export const DELIVERY_RECORD_ENVELOPE_SCHEMA = 'agent-os/delivery-record-envelope/v1' as const;
export const DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA = 'agent-os/delivery-record-envelope/v1.1' as const;
export const DELIVERY_RECORD_ENVELOPE_DOMAIN_PREFIX = 'agent-os-delivery-record-envelope-v1:' as const;
export const DELIVERY_RECORD_V1_1_ENVELOPE_DOMAIN_PREFIX = 'agent-os-delivery-record-envelope-v1.1:' as const;
export const DELIVERY_REDACTION_MANIFEST_SCHEMA = 'agent-os/delivery-redaction-manifest/v1' as const;
export const DELIVERY_REDACTION_MANIFEST_V1_1_SCHEMA = 'agent-os/delivery-redaction-manifest/v1.1' as const;
export const DELIVERY_DEFAULT_MAX_CHECK_AGE_SECONDS = 86_400; // 24h
export const DELIVERY_CLOCK_SKEW_SECONDS = 300; // 5m
export const DELIVERY_V1_1_MAX_ENVELOPE_BYTES = 1_048_576; // 1 MiB
export const DELIVERY_V1_1_MAX_NESTING_DEPTH = 32;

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
  redaction_schema: typeof DELIVERY_REDACTION_MANIFEST_SCHEMA | typeof DELIVERY_REDACTION_MANIFEST_V1_1_SCHEMA;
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

export interface SignedDeliveryRecordV11Envelope {
  envelope_schema: typeof DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA;
  record: ProjectDeliveryRecordV11;
  redaction_manifest: DeliveryRedactionManifest | null;
  reproduction_spec: DeliveryReproductionSpec | null;
  signer: DeliveryEnvelopeSigner;
  envelope_digest: string;
  signature: string;
}

export type AnySignedDeliveryRecordEnvelope = SignedDeliveryRecordEnvelope | SignedDeliveryRecordV11Envelope;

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
   * - `actor_migrations` / `swarm_protocol_consensus` / `local_compositor_provenance`: redacts a `v1.1` extension (upgraded to `is_required_evidence: true` when declared in `agreement.required_v1_1_extensions`)
   */
  target:
    | 'cost_units'
    | 'selected_files'
    | 'linked_audit_bundle'
    | 'actor_migrations'
    | 'swarm_protocol_consensus'
    | 'local_compositor_provenance'
    | `check:${string}`;
  reason: string;
  /** Caller hint; server logic upgrades to `true` whenever a required acceptance check or required v1.1 extension is withheld. */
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
  envelope_schema: typeof DELIVERY_RECORD_ENVELOPE_SCHEMA | typeof DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA;
  record: AnyProjectDeliveryRecord;
  redaction_manifest: DeliveryRedactionManifest | null;
  reproduction_spec: DeliveryReproductionSpec | null;
}): string {
  const prefix =
    envelope.envelope_schema === DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA
      ? DELIVERY_RECORD_V1_1_ENVELOPE_DOMAIN_PREFIX
      : DELIVERY_RECORD_ENVELOPE_DOMAIN_PREFIX;
  return `${prefix}${canonicalDeliveryJson({
    envelope_schema: envelope.envelope_schema,
    record: envelope.record,
    redaction_manifest: envelope.redaction_manifest,
    reproduction_spec: envelope.reproduction_spec,
  })}`;
}

export function computeDeliveryEnvelopeDigest(envelope: {
  envelope_schema: typeof DELIVERY_RECORD_ENVELOPE_SCHEMA | typeof DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA;
  record: AnyProjectDeliveryRecord;
  redaction_manifest: DeliveryRedactionManifest | null;
  reproduction_spec: DeliveryReproductionSpec | null;
}): string {
  return sha256Hex(buildEnvelopeSigningBody(envelope));
}

export function signDeliveryConsensusVoteV11(
  vote: {
    vote_id: string;
    voter_principal_id: string;
    option: string;
    round_tuple_digest: string;
  },
  privateKeyPem: string | KeyObject,
): DeliverySwarmVoteEntry {
  const privKey = typeof privateKeyPem === 'string' ? createPrivateKey(privateKeyPem) : privateKeyPem;
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('DELIVERY_VOTE_SIGNER_NOT_ED25519');
  }
  const pubPem = createPublicKey(privKey).export({ type: 'spki', format: 'pem' }).toString();
  const voter_public_key_hex = normalizeEd25519PublicKeyHex(pubPem);
  if (!voter_public_key_hex) throw new Error('DELIVERY_VOTE_SIGNER_PUBKEY_INVALID');
  const signingInput = computeDeliveryVoteSigningInputV11(vote);
  const vote_digest = computeDeliveryVoteDigestV11(vote);
  const signature = cryptoSign(null, Buffer.from(signingInput, 'utf8'), privKey).toString('hex');
  return {
    vote_id: vote.vote_id,
    voter_principal_id: vote.voter_principal_id,
    option: vote.option,
    round_tuple_digest: vote.round_tuple_digest,
    vote_digest,
    voter_public_key_hex,
    signature,
  };
}

function buildDefaultReproductionSpec(record: AnyProjectDeliveryRecord): DeliveryReproductionSpec {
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
 * Signs a canonical `ProjectDeliveryRecordV11` into a `SignedDeliveryRecordV11Envelope` (`v1.1`).
 */
export function signDeliveryRecordV11Envelope(
  record: ProjectDeliveryRecordV11,
  signer: DeliveryEnvelopeSigningIdentity,
  options: {
    redactionManifest?: DeliveryRedactionManifest | null;
    reproductionSpec?: DeliveryReproductionSpec | null;
  } = {},
): SignedDeliveryRecordV11Envelope {
  const leaks: string[] = [];
  detectLeakedSecrets(record, 'record', leaks);
  detectLeakedSecrets(options.reproductionSpec, 'reproduction_spec', leaks);
  if (options.redactionManifest) {
    detectLeakedSecrets(options.redactionManifest, 'redaction_manifest', leaks);
  }
  if (leaks.length > 0) {
    throw new Error(`DELIVERY_SECRET_LEAK_DETECTED: ${leaks[0]}`);
  }
  if (record.schema_version !== DELIVERY_RECORD_V1_1_SCHEMA_VERSION) {
    throw new Error('DELIVERY_SCHEMA_MISMATCH: Expected record.schema_version "1.1".');
  }

  const { record_sha256, ...recordBody } = record;
  const expectedRecordDigest = computeDeliveryRecordDigestV11(recordBody);
  if (record_sha256 !== expectedRecordDigest) {
    throw new Error('DELIVERY_RECORD_TAMPERED: record_sha256 does not match canonical v1.1 record body.');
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
    envelope_schema: DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA,
    record,
    redaction_manifest,
    reproduction_spec,
  });
  const envelope_digest = sha256Hex(signingInput);
  const signature = cryptoSign(null, Buffer.from(signingInput, 'utf8'), privKey).toString('hex');

  return {
    envelope_schema: DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA,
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
 * Produces an operator-authorized, recipient-scoped redacted Delivery Record export (`v1.0` or `v1.1`)
 * with an explicit tamper-evident `redaction_manifest`. Refuses silent omissions and forces
 * `is_required_evidence: true` whenever any required acceptance check or required `v1.1` extension is withheld.
 */
export function createRedactedDeliveryExport<T extends AnySignedDeliveryRecordEnvelope>(
  sourceEnvelope: T,
  input: CreateRedactedDeliveryExportInput,
): T {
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
  const isV11 = sourceEnvelope.envelope_schema === DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA;
  const cloned = structuredClone(sourceEnvelope.record) as AnyProjectDeliveryRecord;
  const sourceRecordSha = sourceEnvelope.record.record_sha256;
  const requiredCheckSet = new Set((cloned.agreement?.acceptance_checks ?? []).map((s) => String(s).trim()));
  const requiredExtSet = new Set<string>(
    isV11 && Array.isArray((cloned as ProjectDeliveryRecordV11).agreement?.required_v1_1_extensions)
      ? ((cloned as ProjectDeliveryRecordV11).agreement.required_v1_1_extensions ?? [])
      : [],
  );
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
    } else if (
      isV11 &&
      (spec.target === 'actor_migrations' ||
        spec.target === 'swarm_protocol_consensus' ||
        spec.target === 'local_compositor_provenance')
    ) {
      const extKey: DeliveryV11ExtensionKey = spec.target;
      const v11Rec = cloned as ProjectDeliveryRecordV11;
      const val = v11Rec[extKey];
      if (val === undefined) {
        throw new Error(`REDACTION_TARGET_NOT_FOUND: Extension "${extKey}" is not present in source record.`);
      }
      const omittedHash = sha256Hex(canonicalDeliveryJson(val));
      delete v11Rec[extKey];
      omissions.push({
        field_path: extKey,
        omitted_sha256: omittedHash,
        reason,
        is_required_evidence: requiredExtSet.has(extKey) || Boolean(spec.isRequiredEvidence),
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

  const manifest: DeliveryRedactionManifest = {
    redaction_schema: isV11 ? DELIVERY_REDACTION_MANIFEST_V1_1_SCHEMA : DELIVERY_REDACTION_MANIFEST_SCHEMA,
    source_record_sha256: sourceRecordSha,
    recipient_scope: input.recipientScope.trim(),
    exported_by: input.exportedBy.trim(),
    exported_at: input.exportedAt ?? new Date().toISOString(),
    omissions,
  };

  if (isV11) {
    const { record_sha256: _oldDigest, ...bodyWithoutDigest } = cloned as ProjectDeliveryRecordV11;
    const newRecord: ProjectDeliveryRecordV11 = {
      ...bodyWithoutDigest,
      record_sha256: computeDeliveryRecordDigestV11(bodyWithoutDigest),
    };
    return signDeliveryRecordV11Envelope(newRecord, input.signer, {
      redactionManifest: manifest,
      reproductionSpec: buildDefaultReproductionSpec(newRecord),
    }) as T;
  }

  const { record_sha256: _oldDigest, ...bodyWithoutDigest } = cloned as ProjectDeliveryRecord;
  const newRecord: ProjectDeliveryRecord = {
    ...bodyWithoutDigest,
    record_sha256: computeDeliveryRecordDigest(bodyWithoutDigest),
  };

  return signDeliveryRecordEnvelope(newRecord, input.signer, {
    redactionManifest: manifest,
    reproductionSpec: buildDefaultReproductionSpec(newRecord),
  }) as T;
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

const V1_1_ALLOWED_KEYS = {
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
} as const;

const V1_1_EXTENSION_NAMES = new Set<string>([
  'actor_migrations',
  'swarm_protocol_consensus',
  'local_compositor_provenance',
]);

const V1_1_PROTOCOL_KINDS = new Set(['hierarchical', 'peer_to_peer', 'adversarial_debate', 'self_organizing']);
const V1_1_CONSENSUS_OUTCOMES = new Set(['decided', 'tie', 'no_quorum', 'timeout', 'dissent']);
const V1_1_ENGINE_FAMILIES = new Set(['ollama', 'lmstudio', 'llamacpp', 'vllm', 'sglang', 'mlx', 'unsloth']);

function scanRawDeliveryJsonStrict(raw: string): { ok: true } | { ok: false; code: string; message: string } {
  if (Buffer.byteLength(raw, 'utf8') > DELIVERY_V1_1_MAX_ENVELOPE_BYTES) {
    return { ok: false, code: 'DELIVERY_SIZE_LIMIT_EXCEEDED', message: 'Envelope exceeds 1 MiB limit.' };
  }
  const n = raw.length;
  let i = 0;
  let depth = 0;
  const skipWs = () => {
    while (i < n && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\n' || raw[i] === '\r')) i += 1;
  };
  const readString = (): string | null => {
    if (raw[i] !== '"') return null;
    const start = i;
    i += 1;
    while (i < n) {
      const ch = raw[i]!;
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        try {
          return JSON.parse(raw.slice(start, i)) as string;
        } catch {
          return null;
        }
      }
      if (ch.charCodeAt(0) < 0x20) return null;
      i += 1;
    }
    return null;
  };
  const walkValue = (): { ok: true } | { ok: false; code: string; message: string } => {
    skipWs();
    if (i >= n) return { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Unexpected end of JSON.' };
    const ch = raw[i]!;
    if (ch === '{') {
      depth += 1;
      if (depth > DELIVERY_V1_1_MAX_NESTING_DEPTH) {
        return { ok: false, code: 'DELIVERY_SIZE_LIMIT_EXCEEDED', message: 'JSON nesting depth exceeds 32.' };
      }
      i += 1;
      skipWs();
      const seen = new Set<string>();
      if (raw[i] === '}') {
        i += 1;
        depth -= 1;
        return { ok: true };
      }
      while (i < n) {
        skipWs();
        const key = readString();
        if (key === null) return { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Malformed object key.' };
        if (seen.has(key)) {
          return { ok: false, code: 'DELIVERY_DUPLICATE_KEY', message: `Duplicate JSON object key "${key}".` };
        }
        seen.add(key);
        skipWs();
        if (raw[i] !== ':') return { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Expected ":" after key.' };
        i += 1;
        const vRes = walkValue();
        if (!vRes.ok) return vRes;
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
      if (depth > DELIVERY_V1_1_MAX_NESTING_DEPTH) {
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
        const vRes = walkValue();
        if (!vRes.ok) return vRes;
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
      return readString() === null
        ? { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Malformed JSON string.' }
        : { ok: true };
    }
    if (raw.startsWith('true', i)) { i += 4; return { ok: true }; }
    if (raw.startsWith('false', i)) { i += 5; return { ok: true }; }
    if (raw.startsWith('null', i)) { i += 4; return { ok: true }; }
    const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(raw.slice(i));
    if (numMatch) {
      i += numMatch[0].length;
      return { ok: true };
    }
    return { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Unexpected JSON token.' };
  };
  const top = walkValue();
  if (!top.ok) return top;
  skipWs();
  if (i !== n) return { ok: false, code: 'DELIVERY_INVALID_ENVELOPE', message: 'Trailing characters after JSON.' };
  return { ok: true };
}

function checkClosedObjectKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): string | null {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) return `Unknown field "${k}" on ${label}.`;
  }
  return null;
}

function isNonNegFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function isNonNegSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/**
 * Pure, zero-code-execution, zero-network cross-organization Delivery Record (`v1.0` & `v1.1`) verifier.
 * Accepts either raw JSON text (recommended: enables strict duplicate-key & size-limit checking) or a parsed object.
 * Emits 4 strictly separate verdicts (`integrity`, `coverage`, `freshness`, `reproduction`).
 * Never retries a failed `v1.1` verification as `v1.0`.
 */
export function verifyDeliveryRecordCrossOrg(
  envelope: unknown,
  options: CrossOrgDeliveryVerificationOptions,
): CrossOrgDeliveryVerificationResult {
  try {
    if (typeof envelope === 'string') {
      return verifyDeliveryRecordCrossOrgJson(envelope, options);
    }
    return checkDeliveryEnvelope(envelope, options);
  } catch {
    return checkDeliveryEnvelope(null, options);
  }
}

export function verifyDeliveryRecordCrossOrgJson(
  rawJson: string,
  options: CrossOrgDeliveryVerificationOptions,
): CrossOrgDeliveryVerificationResult {
  const requiresLiveLookup = [
    'signer_revocation_status',
    'current_repository_permissions',
    'latest_ci_head_status',
  ];
  const scan = scanRawDeliveryJsonStrict(rawJson);
  if (!scan.ok) {
    return {
      overall_acceptable: false,
      verdicts: { integrity: 'invalid', coverage: 'invalid', freshness: 'stale', reproduction: 'not_reproducible' },
      reason_codes: [scan.code],
      errors: [scan.message],
      warnings: [],
      requires_live_lookup: requiresLiveLookup,
      omissions: [],
      trusted_signer_id: null,
      record_sha256: null,
      envelope_digest: null,
      executed_bundled_code: false,
      made_network_calls: false,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return checkDeliveryEnvelope(null, options);
  }
  return checkDeliveryEnvelope(parsed, options);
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

  const rawEnv = envelope as Record<string, unknown>;
  const envSchema = rawEnv.envelope_schema;
  const isV1Env = envSchema === DELIVERY_RECORD_ENVELOPE_SCHEMA;
  const isV11Env = envSchema === DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA;

  if (!isV1Env && !isV11Env) {
    if (typeof envSchema === 'string' && envSchema.startsWith('agent-os/delivery-record-envelope/')) {
      return failInvalid('DELIVERY_UNSUPPORTED_VERSION', `Unsupported envelope_schema "${envSchema}".`);
    }
    return failInvalid(
      'DELIVERY_INVALID_ENVELOPE',
      `Unsupported envelope_schema "${String(envSchema)}"; expected "${DELIVERY_RECORD_ENVELOPE_SCHEMA}" or "${DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA}".`,
    );
  }

  const rawRecord = rawEnv.record;
  if (!rawRecord || typeof rawRecord !== 'object' || Array.isArray(rawRecord)) {
    return failInvalid('DELIVERY_INVALID_ENVELOPE', 'Missing record object.');
  }
  const recVersion = (rawRecord as Record<string, unknown>).schema_version;
  if ((isV1Env && recVersion === DELIVERY_RECORD_V1_1_SCHEMA_VERSION) || (isV11Env && recVersion === DELIVERY_RECORD_SCHEMA_VERSION)) {
    return failInvalid(
      'DELIVERY_SCHEMA_MISMATCH',
      `Mixed schema identifiers: envelope_schema="${String(envSchema)}" with record.schema_version="${String(recVersion)}".`,
    );
  }
  if (isV11Env && recVersion !== DELIVERY_RECORD_V1_1_SCHEMA_VERSION) {
    return failInvalid('DELIVERY_UNSUPPORTED_VERSION', `Unsupported record.schema_version "${String(recVersion)}" for v1.1 envelope.`);
  }
  if (isV1Env && recVersion !== DELIVERY_RECORD_SCHEMA_VERSION) {
    if (typeof recVersion === 'string' && recVersion.trim()) {
      return failInvalid('DELIVERY_UNSUPPORTED_VERSION', `Unsupported record.schema_version "${recVersion}".`);
    }
    return failInvalid('DELIVERY_INVALID_ENVELOPE', `Unsupported or missing record.schema_version; expected "${DELIVERY_RECORD_SCHEMA_VERSION}".`);
  }

  // v1.1 strict unsigned-extension & closed-object guards (never fall back to v1.0)
  if (isV11Env) {
    for (const extKey of V1_1_EXTENSION_NAMES) {
      if (Object.prototype.hasOwnProperty.call(rawEnv, extKey)) {
        return failInvalid('DELIVERY_UNSIGNED_EXTENSION', `Extension "${extKey}" MUST live inside signed record, not envelope root.`);
      }
    }
    const envUnknown = checkClosedObjectKeys(rawEnv, V1_1_ALLOWED_KEYS.envelope, 'envelope');
    if (envUnknown) return failInvalid('DELIVERY_UNKNOWN_FIELD', envUnknown);
    const recUnknown = checkClosedObjectKeys(rawRecord as Record<string, unknown>, V1_1_ALLOWED_KEYS.record, 'record');
    if (recUnknown) return failInvalid('DELIVERY_UNKNOWN_FIELD', recUnknown);
    if (rawEnv.signer && typeof rawEnv.signer === 'object' && !Array.isArray(rawEnv.signer)) {
      const e = checkClosedObjectKeys(rawEnv.signer as Record<string, unknown>, V1_1_ALLOWED_KEYS.signer, 'signer');
      if (e) return failInvalid('DELIVERY_UNKNOWN_FIELD', e);
    }
    if (rawEnv.reproduction_spec && typeof rawEnv.reproduction_spec === 'object' && !Array.isArray(rawEnv.reproduction_spec)) {
      const e = checkClosedObjectKeys(rawEnv.reproduction_spec as Record<string, unknown>, V1_1_ALLOWED_KEYS.reproduction_spec, 'reproduction_spec');
      if (e) return failInvalid('DELIVERY_UNKNOWN_FIELD', e);
    }
    if (rawEnv.redaction_manifest && typeof rawEnv.redaction_manifest === 'object' && !Array.isArray(rawEnv.redaction_manifest)) {
      const rmObj = rawEnv.redaction_manifest as Record<string, unknown>;
      const e = checkClosedObjectKeys(rmObj, V1_1_ALLOWED_KEYS.redaction_manifest, 'redaction_manifest');
      if (e) return failInvalid('DELIVERY_UNKNOWN_FIELD', e);
      if (Array.isArray(rmObj.omissions)) {
        for (const om of rmObj.omissions) {
          if (om && typeof om === 'object' && !Array.isArray(om)) {
            const oe = checkClosedObjectKeys(om as Record<string, unknown>, V1_1_ALLOWED_KEYS.omission, 'redaction_manifest.omissions[]');
            if (oe) return failInvalid('DELIVERY_UNKNOWN_FIELD', oe);
          }
        }
      }
    }
    const rObj = rawRecord as Record<string, unknown>;
    const closedPairs: Array<[unknown, ReadonlySet<string>, string]> = [
      [rObj.agreement, V1_1_ALLOWED_KEYS.agreement, 'record.agreement'],
      [rObj.actors, V1_1_ALLOWED_KEYS.actors, 'record.actors'],
      [(rObj.actors as any)?.worker, V1_1_ALLOWED_KEYS.actor_identity, 'record.actors.worker'],
      [(rObj.actors as any)?.reviewer, V1_1_ALLOWED_KEYS.actor_identity, 'record.actors.reviewer'],
      [rObj.changes, V1_1_ALLOWED_KEYS.changes, 'record.changes'],
      [rObj.cost_breakdown, V1_1_ALLOWED_KEYS.cost_breakdown, 'record.cost_breakdown'],
    ];
    for (const [sub, allowed, label] of closedPairs) {
      if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
        const ue = checkClosedObjectKeys(sub as Record<string, unknown>, allowed, label);
        if (ue) return failInvalid('DELIVERY_UNKNOWN_FIELD', ue);
      }
    }
    if (Array.isArray(rObj.checks)) {
      if (rObj.checks.length > 256) return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'record.checks exceeds 256 entries.');
      for (const c of rObj.checks) {
        if (c && typeof c === 'object' && !Array.isArray(c)) {
          const ce = checkClosedObjectKeys(c as Record<string, unknown>, V1_1_ALLOWED_KEYS.check, 'record.checks[]');
          if (ce) return failInvalid('DELIVERY_UNKNOWN_FIELD', ce);
        }
      }
    }
    if (Array.isArray(rObj.open_items)) {
      if (rObj.open_items.length > 256) return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'record.open_items exceeds 256 entries.');
      for (const oi of rObj.open_items) {
        if (oi && typeof oi === 'object' && !Array.isArray(oi)) {
          const oe = checkClosedObjectKeys(oi as Record<string, unknown>, V1_1_ALLOWED_KEYS.open_item, 'record.open_items[]');
          if (oe) return failInvalid('DELIVERY_UNKNOWN_FIELD', oe);
        }
      }
    }
    if (Array.isArray((rObj.cost_breakdown as any)?.units)) {
      for (const u of (rObj.cost_breakdown as any).units) {
        if (u && typeof u === 'object' && !Array.isArray(u)) {
          const ue = checkClosedObjectKeys(u as Record<string, unknown>, V1_1_ALLOWED_KEYS.cost_unit, 'record.cost_breakdown.units[]');
          if (ue) return failInvalid('DELIVERY_UNKNOWN_FIELD', ue);
        }
      }
    }
    const agr = rObj.agreement as Record<string, unknown> | undefined;
    const cb = rObj.cost_breakdown as Record<string, unknown> | undefined;
    if (
      !agr ||
      !isNonNegSafeInt(agr.assignment_revision) ||
      agr.assignment_revision < 1 ||
      !isNonNegFinite(agr.budget_ceiling_usd) ||
      !cb ||
      !isNonNegFinite(cb.confirmed_usd) ||
      !isNonNegFinite(cb.reserved_usd) ||
      !isNonNegFinite(cb.estimated_usd) ||
      !isNonNegFinite(cb.unresolved_usd)
    ) {
      return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'Numeric bounds violated on agreement or cost_breakdown.');
    }
  }

  const env = envelope as Partial<AnySignedDeliveryRecordEnvelope>;
  const record = env.record as AnyProjectDeliveryRecord;
  const omissions: DeliveryRedactionOmission[] = Array.isArray(env.redaction_manifest?.omissions)
    ? env.redaction_manifest.omissions
    : [];

  // ── 1. INTEGRITY VERDICT ───────────────────────────────────────────────────
  if (env.redaction_manifest != null) {
    const rmSchema = env.redaction_manifest.redaction_schema;
    if ((isV1Env && rmSchema === DELIVERY_REDACTION_MANIFEST_V1_1_SCHEMA) || (isV11Env && rmSchema === DELIVERY_REDACTION_MANIFEST_SCHEMA)) {
      return failInvalid('DELIVERY_SCHEMA_MISMATCH', `Mixed redaction_schema "${String(rmSchema)}" for envelope "${String(envSchema)}".`);
    }
    const expectedRmSchema = isV11Env ? DELIVERY_REDACTION_MANIFEST_V1_1_SCHEMA : DELIVERY_REDACTION_MANIFEST_SCHEMA;
    if (rmSchema !== expectedRmSchema) {
      if (typeof rmSchema === 'string' && rmSchema.startsWith('agent-os/delivery-redaction-manifest/')) {
        return failInvalid('DELIVERY_UNSUPPORTED_VERSION', `Unsupported redaction_schema "${rmSchema}".`);
      }
      return failInvalid('DELIVERY_INVALID_ENVELOPE', 'Invalid redaction manifest.');
    }
    if (isV11Env && omissions.length > 256) {
      return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'redaction_manifest.omissions exceeds 256 entries.');
    }
    if (
      !env.redaction_manifest.exported_at?.trim() ||
      !env.redaction_manifest.recipient_scope?.trim() ||
      !env.redaction_manifest.exported_by?.trim() ||
      !/^[a-f0-9]{64}$/i.test(env.redaction_manifest.source_record_sha256) ||
      !omissions.length ||
      omissions.some(
        (o) =>
          !o.field_path?.trim() ||
          !o.reason?.trim() ||
          typeof o.is_required_evidence !== 'boolean' ||
          !/^[a-f0-9]{64}$/i.test(o.omitted_sha256),
      )
    ) {
      return failInvalid('DELIVERY_INVALID_ENVELOPE', 'Invalid redaction manifest.');
    }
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
  const expectedRecordSha = isV11Env
    ? computeDeliveryRecordDigestV11(recordBody as Omit<ProjectDeliveryRecordV11, 'record_sha256'>)
    : computeDeliveryRecordDigest(recordBody as Omit<ProjectDeliveryRecord, 'record_sha256'>);
  if (!record_sha256 || record_sha256 !== expectedRecordSha) {
    integrity = 'tampered';
    reasonCodes.add('DELIVERY_RECORD_TAMPERED');
    errors.push('record.record_sha256 does not match canonical record bytes.');
  }

  const canonicalEnvSchema = isV11Env ? DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA : DELIVERY_RECORD_ENVELOPE_SCHEMA;
  const expectedEnvelopeDigest = computeDeliveryEnvelopeDigest({
    envelope_schema: canonicalEnvSchema,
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
        envelope_schema: canonicalEnvSchema,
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

  let requiredV11Exts: DeliveryV11ExtensionKey[] = [];
  if (isV11Env) {
    const rawExts = (record as ProjectDeliveryRecordV11).agreement?.required_v1_1_extensions;
    if (rawExts !== undefined) {
      if (
        !Array.isArray(rawExts) ||
        rawExts.some((e) => typeof e !== 'string' || !V1_1_EXTENSION_NAMES.has(e)) ||
        new Set(rawExts).size !== rawExts.length
      ) {
        return failInvalid('DELIVERY_INVALID_ENVELOPE', 'Invalid agreement.required_v1_1_extensions.');
      }
      requiredV11Exts = rawExts as DeliveryV11ExtensionKey[];
    }
  }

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
    if (isV11Env && requiredV11Exts.includes(fp as DeliveryV11ExtensionKey)) return true;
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

  // ── 3b. v1.1 OPTIONAL EXTENSIONS VERIFICATION ──────────────────────────────
  if (isV11Env) {
    const v11Rec = record as ProjectDeliveryRecordV11;
    const omittedPaths = new Set(omissions.map((o) => o.field_path));
    for (const reqExt of requiredV11Exts) {
      if (v11Rec[reqExt] === undefined && !omittedPaths.has(reqExt)) {
        if (coverage === 'complete') coverage = 'missing_required_checks';
        reasonCodes.add('DELIVERY_REQUIRED_EXTENSION_MISSING');
        errors.push(`Required v1.1 extension "${reqExt}" is missing.`);
      }
    }

    // 3b.1 actor_migrations[]
    if (v11Rec.actor_migrations !== undefined) {
      const migs = v11Rec.actor_migrations;
      if (!Array.isArray(migs) || migs.length === 0) {
        coverage = 'invalid';
        reasonCodes.add('DELIVERY_MIGRATION_LINEAGE_INVALID');
        errors.push('actor_migrations must be a non-empty array when present.');
      } else if (migs.length > 64) {
        return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'actor_migrations exceeds 64 entries.');
      } else {
        const lastByActor = new Map<string, { gen: number; sha: string }>();
        const seenMigIds = new Set<string>();
        for (const m of migs) {
          if (!m || typeof m !== 'object' || Array.isArray(m)) {
            coverage = 'invalid';
            reasonCodes.add('DELIVERY_MIGRATION_LINEAGE_INVALID');
            break;
          }
          const ue = checkClosedObjectKeys(m as unknown as Record<string, unknown>, V1_1_ALLOWED_KEYS.migration, 'actor_migrations[]');
          if (ue) return failInvalid('DELIVERY_UNKNOWN_FIELD', ue);
          const hex64 = /^[0-9a-fA-F]{64}$/;
          const validBasics =
            typeof m.migration_id === 'string' && m.migration_id.trim().length > 0 && !seenMigIds.has(m.migration_id) &&
            typeof m.actor_id === 'string' && m.actor_id.trim().length > 0 &&
            isNonNegSafeInt(m.checkpoint_generation) && m.checkpoint_generation >= 1 &&
            typeof m.checkpoint_sha256 === 'string' && hex64.test(m.checkpoint_sha256) &&
            typeof m.base_revision === 'string' && m.base_revision.trim().length > 0 &&
            typeof m.source_worker_id === 'string' && m.source_worker_id.trim().length > 0 &&
            typeof m.target_worker_id === 'string' && m.target_worker_id.trim().length > 0 &&
            typeof m.file_manifest_sha256 === 'string' && hex64.test(m.file_manifest_sha256) &&
            typeof m.restored_manifest_sha256 === 'string' && hex64.test(m.restored_manifest_sha256) &&
            m.file_manifest_sha256.toLowerCase() === m.restored_manifest_sha256.toLowerCase() &&
            m.assertion_scope === 'producer_recorded_evidence';
          if (!validBasics) {
            coverage = 'invalid';
            reasonCodes.add('DELIVERY_MIGRATION_LINEAGE_INVALID');
            errors.push(`Invalid migration lineage entry "${String(m.migration_id)}".`);
          } else {
            seenMigIds.add(m.migration_id);
            const prev = lastByActor.get(m.actor_id);
            if (!prev) {
              const prevOk = m.checkpoint_generation === 1
                ? m.prev_checkpoint_sha256 === null
                : typeof m.prev_checkpoint_sha256 === 'string' && hex64.test(m.prev_checkpoint_sha256);
              if (!prevOk) {
                coverage = 'invalid';
                reasonCodes.add('DELIVERY_MIGRATION_LINEAGE_INVALID');
                errors.push(`Invalid initial prev_checkpoint_sha256 for actor "${m.actor_id}".`);
              }
            } else {
              if (
                m.checkpoint_generation <= prev.gen ||
                typeof m.prev_checkpoint_sha256 !== 'string' ||
                m.prev_checkpoint_sha256.toLowerCase() !== prev.sha.toLowerCase()
              ) {
                coverage = 'invalid';
                reasonCodes.add('DELIVERY_MIGRATION_LINEAGE_INVALID');
                errors.push(`Broken checkpoint chain for actor "${m.actor_id}".`);
              }
            }
            lastByActor.set(m.actor_id, { gen: m.checkpoint_generation, sha: m.checkpoint_sha256 });
          }

          if (m.cleanup_canary_scan_result === 'failed' || m.cleanup_canary_scan_result === 'quarantined') {
            coverage = 'invalid';
            reasonCodes.add('DELIVERY_MIGRATION_CLEANUP_FAILED');
            errors.push(`Migration "${String(m.migration_id)}" cleanup canary scan result is "${m.cleanup_canary_scan_result}".`);
          } else if (m.cleanup_canary_scan_result !== 'passed') {
            coverage = 'invalid';
            reasonCodes.add('DELIVERY_MIGRATION_LINEAGE_INVALID');
          }

          const obsMs = parseTimestampMs(m.observed_at);
          if (obsMs === null || (nowMs - obsMs) / 1000 > maxAgeSec || (nowMs - obsMs) / 1000 < -DELIVERY_CLOCK_SKEW_SECONDS) {
            freshness = 'stale';
            reasonCodes.add('DELIVERY_CHECK_STALE');
            errors.push(`Migration "${String(m.migration_id)}" observed_at is stale or invalid.`);
          }
        }
      }
    }

    // 3b.2 swarm_protocol_consensus
    if (v11Rec.swarm_protocol_consensus !== undefined) {
      const con = v11Rec.swarm_protocol_consensus;
      if (!con || typeof con !== 'object' || Array.isArray(con)) {
        coverage = 'invalid';
        reasonCodes.add('DELIVERY_CONSENSUS_VOTE_INVALID');
      } else {
        const ue = checkClosedObjectKeys(con as unknown as Record<string, unknown>, V1_1_ALLOWED_KEYS.consensus, 'swarm_protocol_consensus');
        if (ue) return failInvalid('DELIVERY_UNKNOWN_FIELD', ue);
        const hex64 = /^[0-9a-fA-F]{64}$/;
        if (
          !isNonNegSafeInt(con.send_budget_used) ||
          !isNonNegSafeInt(con.send_budget_cap) ||
          con.send_budget_cap < 1 ||
          con.send_budget_used > con.send_budget_cap ||
          !isNonNegSafeInt(con.quorum_required) ||
          con.quorum_required < 1 ||
          !isNonNegSafeInt(con.vote_count)
        ) {
          return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'Consensus numeric bounds violated.');
        }
        if (
          !V1_1_PROTOCOL_KINDS.has(con.protocol_kind) ||
          !V1_1_CONSENSUS_OUTCOMES.has(con.outcome) ||
          typeof con.round_id !== 'string' || !con.round_id.trim() ||
          typeof con.round_tuple_digest !== 'string' || !hex64.test(con.round_tuple_digest) ||
          typeof con.message_log_root_digest !== 'string' || !hex64.test(con.message_log_root_digest) ||
          (con.outcome === 'decided' ? (typeof con.winning_option !== 'string' || !con.winning_option.trim()) : con.winning_option !== null) ||
          (con.judge_principal_id !== null && (typeof con.judge_principal_id !== 'string' || !con.judge_principal_id.trim()))
        ) {
          coverage = 'invalid';
          reasonCodes.add('DELIVERY_CONSENSUS_VOTE_INVALID');
          errors.push('Malformed swarm_protocol_consensus header.');
        } else if (!Array.isArray(con.votes)) {
          coverage = 'invalid';
          reasonCodes.add('DELIVERY_VOTE_SUMMARY_UNVERIFIABLE');
          errors.push('Signed vote summary without individual signed votes cannot prove who voted.');
        } else if (con.votes.length > 128) {
          return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'swarm_protocol_consensus.votes exceeds 128 entries.');
        } else {
          if (con.votes.length !== con.vote_count || (con.vote_count > 0 && con.votes.length === 0)) {
            coverage = 'invalid';
            reasonCodes.add('DELIVERY_VOTE_SUMMARY_UNVERIFIABLE');
            errors.push('vote_count does not match distinct individual signed votes.');
          }
          const seenVoteIds = new Set<string>();
          const seenVoters = new Set<string>();
          const seenVoteDigests = new Set<string>();
          let validVotesForWinner = 0;
          for (const v of con.votes) {
            if (!v || typeof v !== 'object' || Array.isArray(v)) {
              coverage = 'invalid';
              reasonCodes.add('DELIVERY_CONSENSUS_VOTE_INVALID');
              continue;
            }
            const ve = checkClosedObjectKeys(v as unknown as Record<string, unknown>, V1_1_ALLOWED_KEYS.vote, 'swarm_protocol_consensus.votes[]');
            if (ve) return failInvalid('DELIVERY_UNKNOWN_FIELD', ve);
            if (
              typeof v.vote_id !== 'string' || !v.vote_id.trim() ||
              typeof v.voter_principal_id !== 'string' || !v.voter_principal_id.trim() ||
              typeof v.option !== 'string' || !v.option.trim() ||
              typeof v.round_tuple_digest !== 'string' || !hex64.test(v.round_tuple_digest) ||
              typeof v.vote_digest !== 'string' || !hex64.test(v.vote_digest) ||
              typeof v.voter_public_key_hex !== 'string' || !hex64.test(v.voter_public_key_hex) ||
              typeof v.signature !== 'string' || !/^[0-9a-fA-F]{128}$/.test(v.signature)
            ) {
              coverage = 'invalid';
              reasonCodes.add('DELIVERY_CONSENSUS_VOTE_INVALID');
              errors.push('Malformed consensus vote entry.');
              continue;
            }
            if (
              seenVoteIds.has(v.vote_id) ||
              seenVoters.has(v.voter_principal_id) ||
              seenVoteDigests.has(v.vote_digest.toLowerCase()) ||
              v.round_tuple_digest.toLowerCase() !== con.round_tuple_digest.toLowerCase()
            ) {
              coverage = 'invalid';
              reasonCodes.add('DELIVERY_CONSENSUS_VOTE_REPLAYED');
              errors.push(`Replayed or cross-round vote detected (${v.vote_id}).`);
              continue;
            }
            seenVoteIds.add(v.vote_id);
            seenVoters.add(v.voter_principal_id);
            seenVoteDigests.add(v.vote_digest.toLowerCase());

            if (con.judge_principal_id && v.voter_principal_id === con.judge_principal_id) {
              coverage = 'invalid';
              reasonCodes.add('DELIVERY_CONSENSUS_VOTE_INVALID');
              errors.push('Conflicted judge cannot also cast a participant vote.');
              continue;
            }
            const expectedVoteDigest = computeDeliveryVoteDigestV11(v);
            const voteSigningInput = computeDeliveryVoteSigningInputV11(v);
            let voteSigOk = false;
            try {
              voteSigOk =
                v.vote_digest.toLowerCase() === expectedVoteDigest &&
                cryptoVerify(
                  null,
                  Buffer.from(voteSigningInput, 'utf8'),
                  rawHexToSpkiPublicKey(v.voter_public_key_hex.toLowerCase()),
                  Buffer.from(v.signature, 'hex'),
                );
            } catch {
              voteSigOk = false;
            }
            if (!voteSigOk) {
              coverage = 'invalid';
              reasonCodes.add('DELIVERY_CONSENSUS_VOTE_INVALID');
              errors.push(`Vote "${v.vote_id}" failed digest or Ed25519 signature verification.`);
              continue;
            }
            if (con.outcome === 'decided' && v.option === con.winning_option) {
              validVotesForWinner += 1;
            }
          }
          if (con.outcome === 'decided' && validVotesForWinner < con.quorum_required) {
            coverage = 'invalid';
            reasonCodes.add('DELIVERY_VOTE_SUMMARY_UNVERIFIABLE');
            errors.push(`Decided outcome requires ${con.quorum_required} verified votes for "${con.winning_option}", found ${validVotesForWinner}.`);
          }
        }
      }
    }

    // 3b.3 local_compositor_provenance
    if (v11Rec.local_compositor_provenance !== undefined) {
      const comp = v11Rec.local_compositor_provenance;
      if (!comp || typeof comp !== 'object' || Array.isArray(comp)) {
        coverage = 'invalid';
        reasonCodes.add('DELIVERY_COMPOSITOR_PROVENANCE_INVALID');
      } else {
        const ue = checkClosedObjectKeys(comp as unknown as Record<string, unknown>, V1_1_ALLOWED_KEYS.compositor, 'local_compositor_provenance');
        if (ue) return failInvalid('DELIVERY_UNKNOWN_FIELD', ue);
        if (
          !isNonNegSafeInt(comp.draft_attempts) ||
          !isNonNegSafeInt(comp.target_verifier_rollbacks) ||
          comp.target_verifier_rollbacks > comp.draft_attempts ||
          (comp.first_verified_token_ms !== null && !isNonNegFinite(comp.first_verified_token_ms)) ||
          (comp.draft_generation_ms !== null && !isNonNegFinite(comp.draft_generation_ms))
        ) {
          return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'Local compositor numeric bounds violated.');
        }
        if (Array.isArray(comp.engines) && comp.engines.length > 32) {
          return failInvalid('DELIVERY_BOUNDS_EXCEEDED', 'local_compositor_provenance.engines exceeds 32 entries.');
        }
        const hw = comp.hardware_tuple;
        if (hw && typeof hw === 'object' && !Array.isArray(hw)) {
          const he = checkClosedObjectKeys(hw as unknown as Record<string, unknown>, V1_1_ALLOWED_KEYS.hardware_tuple, 'local_compositor_provenance.hardware_tuple');
          if (he) return failInvalid('DELIVERY_UNKNOWN_FIELD', he);
        }
        let enginesOk = Array.isArray(comp.engines) && comp.engines.length > 0;
        if (enginesOk) {
          for (const eng of comp.engines) {
            if (!eng || typeof eng !== 'object' || Array.isArray(eng)) {
              enginesOk = false;
              break;
            }
            const ee = checkClosedObjectKeys(eng as unknown as Record<string, unknown>, V1_1_ALLOWED_KEYS.compositor_engine, 'local_compositor_provenance.engines[]');
            if (ee) return failInvalid('DELIVERY_UNKNOWN_FIELD', ee);
            if (
              typeof eng.engine_id !== 'string' || !eng.engine_id.trim() ||
              typeof eng.model_id !== 'string' || !eng.model_id.trim() ||
              !V1_1_ENGINE_FAMILIES.has(eng.family) ||
              eng.verified_enrollment !== true
            ) {
              enginesOk = false;
              break;
            }
          }
        }
        const hwOk =
          Boolean(hw && typeof hw === 'object' && !Array.isArray(hw)) &&
          typeof hw.host_os === 'string' && hw.host_os.trim().length > 0 &&
          typeof hw.arch === 'string' && hw.arch.trim().length > 0 &&
          typeof hw.device_label === 'string' && hw.device_label.trim().length > 0 &&
          hw.unified_memory_counted_once === true &&
          hw.no_universal_chip_claim === true &&
          (hw.gpu_vram_telemetry === 'measured' || hw.gpu_vram_telemetry === 'unavailable');
        const modeOk = comp.gateway_mode === 'loopback_only' || comp.gateway_mode === 'lan_authenticated';
        if (!modeOk || typeof comp.local_only_enforced !== 'boolean' || typeof comp.tiered_routing_used !== 'boolean' || !enginesOk || !hwOk) {
          coverage = 'invalid';
          reasonCodes.add('DELIVERY_COMPOSITOR_PROVENANCE_INVALID');
          errors.push('Local compositor provenance failed enrollment or hardware tuple verification.');
        }
      }
    }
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
