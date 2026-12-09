// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Tamper-Evident, Secret-Free Governance Audit Bundle (`.agent-os-audit.json`)
 * (`@agent-os-protocol/protocol-core`).
 *
 * Exports a deterministic, hash-chained audit record combining lobby events,
 * operator-signed `DecisionReceipt` records, non-secret mandate summaries, and
 * x402 payment receipt digests. Fails closed on secret contamination, broken
 * hash chains, modified bundle checksums, or tampered cryptographic receipts.
 */

import { createHash } from 'node:crypto';
import {
  computeDecisionReceiptPayloadDigest,
  verifyDecisionReceipt,
  type DecisionReceipt,
} from './decision-receipts.js';
import { redactSensitiveText } from './guardrails.js';
import type { LobbyEvent } from './lobby-protocol.js';
import type { CapabilityRefusalRecord, VerificationVerdict } from './task-verifiers.js';

export const GOVERNANCE_AUDIT_BUNDLE_SCHEMA_VERSION = '1.0' as const;
export const AUDIT_CHAIN_GENESIS_HASH = '0'.repeat(64);

const AUDIT_FORBIDDEN_KEY_PATTERN =
  /(api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token|refresh[_-]?token|bearer|vault|credential|signing[_-]?key|webhook[_-]?secret|client[_-]?secret|auth[_-]?header|authorization|mnemonic|seed[_-]?hex|wallet[_-]?seed)/i;

const AUDIT_SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
];

export interface GovernanceMandateSummary {
  mandateRef: string;
  agentId?: string;
  status?: string;
  scope?: string;
  cap?: string;
  expiresAt?: string;
}

export interface GovernancePaymentReceiptSummary {
  receiptHash: string;
  decisionReceiptDigest?: string;
  amount?: string;
  asset?: string;
  network?: string;
  resource?: string;
  txHash?: string;
  issuedAt?: string;
}

export type GovernanceAuditEntryKind =
  | 'lobby_event'
  | 'decision_receipt'
  | 'mandate_summary'
  | 'payment_receipt'
  | 'verification_verdict'
  | 'capability_refused'
  | 'bridge_handoff';

export interface GovernanceBridgeHandoffTrace {
  proposalId: string;
  lobbyId: string;
  fromIdentityRef: string;
  targetNodeId: string;
  targetOwnerRef: string;
  roomId: string;
  title: string;
  status: string;
  localApprovedBy?: string;
  localApprovedAt?: string;
  verifierPassed?: boolean;
  createdAt: string;
}

export interface GovernanceAuditChainEntry {
  index: number;
  kind: GovernanceAuditEntryKind;
  timestamp: string;
  id: string;
  summary: string;
  payload: Record<string, unknown>;
  prevHash: string;
  entryHash: string;
}

export interface GovernanceAuditBundle {
  schemaVersion: typeof GOVERNANCE_AUDIT_BUNDLE_SCHEMA_VERSION;
  exportedAt: string;
  workspaceName: string;
  protocolVersion: string;
  lobbyId: string;
  chain: GovernanceAuditChainEntry[];
  decisionReceipts: DecisionReceipt[];
  mandateSummaries: GovernanceMandateSummary[];
  paymentReceipts: GovernancePaymentReceiptSummary[];
  verificationVerdicts?: VerificationVerdict[];
  capabilityRefusals?: CapabilityRefusalRecord[];
  bridgeHandoffs?: GovernanceBridgeHandoffTrace[];
  orgId?: string;
  redactionStats: {
    strippedFields: number;
    redactedStrings: number;
  };
  chainHeadHash: string;
  bundleSha256: string;
}

export interface ExportGovernanceAuditBundleInput {
  workspaceName?: string;
  protocolVersion?: string;
  lobbyId?: string;
  exportedAt?: string;
  events?: ReadonlyArray<LobbyEvent | Record<string, unknown>>;
  decisionReceipts?: readonly DecisionReceipt[];
  mandateSummaries?: readonly GovernanceMandateSummary[];
  paymentReceipts?: readonly GovernancePaymentReceiptSummary[];
  verificationVerdicts?: readonly VerificationVerdict[];
  capabilityRefusals?: readonly CapabilityRefusalRecord[];
  bridgeHandoffs?: readonly GovernanceBridgeHandoffTrace[];
  orgId?: string;
}

export interface VerifyGovernanceAuditBundleOptions {
  /** Whether to re-verify cryptographic signatures on every DecisionReceipt (default true). */
  verifyReceipts?: boolean;
}

export interface VerifyGovernanceAuditBundleResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  stats: {
    chainLength: number;
    verifiedReceipts: number;
    unverifiedConcordiumReceipts: number;
    paymentReceipts: number;
  };
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.keys(item as Record<string, unknown>)
          .sort()
          .map((k) => [k, (item as Record<string, unknown>)[k]]),
      );
    }
    return item;
  });
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function sanitizeString(
  raw: string,
  stats: { strippedFields: number; redactedStrings: number },
): string {
  let text = redactSensitiveText(raw).text;
  let changed = text !== raw;
  for (const pat of AUDIT_SECRET_VALUE_PATTERNS) {
    if (pat.test(text)) {
      text = text.replace(new RegExp(pat.source, pat.flags.includes('g') ? pat.flags : `${pat.flags}g`), '[REDACTED]');
      changed = true;
    }
  }
  if (changed) stats.redactedStrings++;
  return text;
}

function sanitizeValue(
  value: unknown,
  stats: { strippedFields: number; redactedStrings: number },
): unknown {
  if (typeof value === 'string') {
    return sanitizeString(value, stats);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, stats));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (AUDIT_FORBIDDEN_KEY_PATTERN.test(k)) {
        stats.strippedFields++;
        continue;
      }
      out[k] = sanitizeValue(v, stats);
    }
    return out;
  }
  return value;
}

function computeEntryHash(entry: Omit<GovernanceAuditChainEntry, 'entryHash'>): string {
  return sha256Hex(
    `${entry.prevHash}\n${stableJson({
      index: entry.index,
      kind: entry.kind,
      timestamp: entry.timestamp,
      id: entry.id,
      summary: entry.summary,
      payload: entry.payload,
    })}`,
  );
}

function computeBundleSha256(bundle: Omit<GovernanceAuditBundle, 'bundleSha256'>): string {
  return sha256Hex(stableJson(bundle));
}

function scanForSecrets(value: unknown, path: string, findings: string[]): void {
  if (typeof value === 'string') {
    for (const pat of AUDIT_SECRET_VALUE_PATTERNS) {
      if (pat.test(value)) {
        findings.push(`SECRET_VALUE_DETECTED at ${path}`);
        return;
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => scanForSecrets(item, `${path}[${idx}]`, findings));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (AUDIT_FORBIDDEN_KEY_PATTERN.test(k)) {
        findings.push(`FORBIDDEN_KEY_DETECTED at ${path}.${k}`);
        continue;
      }
      scanForSecrets(v, `${path}.${k}`, findings);
    }
  }
}

/**
 * Exports a secret-free, SHA-256 hash-chained Governance Audit Bundle.
 */
export function exportGovernanceAuditBundle(
  input: ExportGovernanceAuditBundleInput = {},
): GovernanceAuditBundle {
  const stats = { strippedFields: 0, redactedStrings: 0 };
  const exportedAt = input.exportedAt ?? new Date().toISOString();
  const workspaceName = sanitizeString(input.workspaceName || 'agent-os-workspace', stats);
  const protocolVersion = input.protocolVersion || '1.8.0';
  const lobbyId = sanitizeString(input.lobbyId || 'local', stats);

  const sanitizedMandates = (input.mandateSummaries ?? []).map(
    (m) => sanitizeValue(m, stats) as GovernanceMandateSummary,
  );
  const sanitizedPayments = (input.paymentReceipts ?? []).map(
    (p) => sanitizeValue(p, stats) as GovernancePaymentReceiptSummary,
  );
  const sanitizedVerdicts = (input.verificationVerdicts ?? []).map(
    (v) => sanitizeValue(v, stats) as VerificationVerdict,
  );
  const sanitizedRefusals = (input.capabilityRefusals ?? []).map(
    (r) => sanitizeValue(r, stats) as CapabilityRefusalRecord,
  );
  const sanitizedBridgeHandoffs = (input.bridgeHandoffs ?? []).map(
    (h) => sanitizeValue(h, stats) as GovernanceBridgeHandoffTrace,
  );

  // Preserve DecisionReceipt cryptographic fields intact while stripping any forbidden metadata keys.
  const cleanReceipts: DecisionReceipt[] = (input.decisionReceipts ?? []).map((receipt) => {
    const cleanMeta = receipt.metadata
      ? (sanitizeValue(receipt.metadata, stats) as Record<string, unknown>)
      : undefined;
    return {
      ...receipt,
      ...(cleanMeta ? { metadata: cleanMeta } : {}),
    };
  });

  const chain: GovernanceAuditChainEntry[] = [];
  let prevHash = AUDIT_CHAIN_GENESIS_HASH;

  const pushEntry = (
    kind: GovernanceAuditEntryKind,
    timestamp: string,
    id: string,
    summary: string,
    payload: Record<string, unknown>,
  ) => {
    const base: Omit<GovernanceAuditChainEntry, 'entryHash'> = {
      index: chain.length,
      kind,
      timestamp,
      id,
      summary,
      payload,
      prevHash,
    };
    const entryHash = computeEntryHash(base);
    chain.push({ ...base, entryHash });
    prevHash = entryHash;
  };

  for (const ev of input.events ?? []) {
    const clean = sanitizeValue(ev, stats) as Record<string, unknown>;
    const id = String(clean.event_id ?? clean.id ?? `evt-${chain.length}`);
    const ts = String(clean.at ?? clean.timestamp ?? exportedAt);
    const evType = String(clean.type ?? 'event');
    const actor = String(clean.actor_id ?? clean.actor ?? 'system');
    pushEntry('lobby_event', ts, id, `${evType} by ${actor}`, clean);
  }

  for (const receipt of cleanReceipts) {
    pushEntry(
      'decision_receipt',
      receipt.payload.decided_at || exportedAt,
      receipt.payload.request_id,
      `${receipt.payload.decision} (${receipt.signer.scheme}) by ${receipt.signer.id}`,
      {
        request_id: receipt.payload.request_id,
        decision: receipt.payload.decision,
        agent_id: receipt.payload.agent_id,
        terms_digest: receipt.payload.terms_digest,
        payload_digest: receipt.payload_digest,
        signer_id: receipt.signer.id,
        signer_scheme: receipt.signer.scheme,
        ...(receipt.payload.mandate_ref ? { mandate_ref: receipt.payload.mandate_ref } : {}),
      },
    );
  }

  for (const mandate of sanitizedMandates) {
    pushEntry(
      'mandate_summary',
      mandate.expiresAt || exportedAt,
      mandate.mandateRef,
      `mandate ${mandate.mandateRef} (${mandate.status ?? 'active'})`,
      mandate as unknown as Record<string, unknown>,
    );
  }

  for (const payment of sanitizedPayments) {
    pushEntry(
      'payment_receipt',
      payment.issuedAt || exportedAt,
      payment.receiptHash,
      `x402 payment ${payment.amount ?? ''} ${payment.asset ?? ''}`.trim(),
      payment as unknown as Record<string, unknown>,
    );
  }

  for (const verdict of sanitizedVerdicts) {
    pushEntry(
      'verification_verdict',
      verdict.executedAt || exportedAt,
      verdict.verdictId,
      `verifier ${verdict.verifierId} ${verdict.passed ? 'passed' : 'failed'} (${verdict.taskId})`,
      verdict as unknown as Record<string, unknown>,
    );
  }

  for (const refusal of sanitizedRefusals) {
    pushEntry(
      'capability_refused',
      refusal.recordedAt || exportedAt,
      refusal.refusalId,
      `refused ${refusal.action} for ${refusal.agentId}: ${refusal.reasonCode}`,
      refusal as unknown as Record<string, unknown>,
    );
  }

  for (const handoff of sanitizedBridgeHandoffs) {
    pushEntry(
      'bridge_handoff',
      handoff.localApprovedAt || handoff.createdAt || exportedAt,
      handoff.proposalId,
      `bridge handoff ${handoff.proposalId} (${handoff.status}) -> ${handoff.targetNodeId}`,
      handoff as unknown as Record<string, unknown>,
    );
  }

  const unsignedBundle: Omit<GovernanceAuditBundle, 'bundleSha256'> = {
    schemaVersion: GOVERNANCE_AUDIT_BUNDLE_SCHEMA_VERSION,
    exportedAt,
    workspaceName,
    protocolVersion,
    lobbyId,
    ...(input.orgId ? { orgId: sanitizeString(input.orgId, stats) } : {}),
    chain,
    decisionReceipts: cleanReceipts,
    mandateSummaries: sanitizedMandates,
    paymentReceipts: sanitizedPayments,
    ...(sanitizedVerdicts.length > 0 ? { verificationVerdicts: sanitizedVerdicts } : {}),
    ...(sanitizedRefusals.length > 0 ? { capabilityRefusals: sanitizedRefusals } : {}),
    ...(sanitizedBridgeHandoffs.length > 0 ? { bridgeHandoffs: sanitizedBridgeHandoffs } : {}),
    redactionStats: stats,
    chainHeadHash: prevHash,
  };

  return {
    ...unsignedBundle,
    bundleSha256: computeBundleSha256(unsignedBundle),
  };
}

export interface ExportOrgGovernanceAuditBundleInput extends ExportGovernanceAuditBundleInput {
  orgId: string;
  /** Optional lobby requests whose M-of-N `decision_receipts` and `decision_receipt` are aggregated automatically. */
  requests?: ReadonlyArray<{
    decision_receipt?: DecisionReceipt;
    decision_receipts?: readonly DecisionReceipt[];
  }>;
}

/**
 * Exports an org-wide, tamper-evident `.agent-os-audit.json` archive aggregating M-of-N
 * `DecisionReceipt` quorums, `VerificationVerdict` records, `CapabilityRefusalRecord` events,
 * and cross-machine workstation bridge handoff traces with zero secret material.
 */
export function exportOrgGovernanceAuditBundle(
  input: ExportOrgGovernanceAuditBundleInput,
): GovernanceAuditBundle {
  const byDigest = new Map<string, DecisionReceipt>();
  for (const rcpt of input.decisionReceipts ?? []) {
    byDigest.set(rcpt.payload_digest, rcpt);
  }
  for (const req of input.requests ?? []) {
    if (req.decision_receipt) {
      byDigest.set(req.decision_receipt.payload_digest, req.decision_receipt);
    }
    for (const rcpt of req.decision_receipts ?? []) {
      byDigest.set(rcpt.payload_digest, rcpt);
    }
  }
  return exportGovernanceAuditBundle({
    ...input,
    protocolVersion: input.protocolVersion || '2.2.0',
    decisionReceipts: [...byDigest.values()],
  });
}

/**
 * Verifies a Governance Audit Bundle offline, failing closed on secret leaks,
 * broken hash chains, bundle checksum mismatches, or invalid DecisionReceipts.
 */
export function verifyGovernanceAuditBundle(
  bundle: GovernanceAuditBundle,
  options: VerifyGovernanceAuditBundleOptions = {},
): VerifyGovernanceAuditBundleResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const shouldVerifyReceipts = options.verifyReceipts ?? true;

  if (!bundle || typeof bundle !== 'object') {
    return {
      valid: false,
      errors: ['INVALID_BUNDLE_OBJECT'],
      warnings,
      stats: { chainLength: 0, verifiedReceipts: 0, unverifiedConcordiumReceipts: 0, paymentReceipts: 0 },
    };
  }

  if (bundle.schemaVersion !== GOVERNANCE_AUDIT_BUNDLE_SCHEMA_VERSION) {
    errors.push(`UNSUPPORTED_SCHEMA_VERSION: ${String(bundle.schemaVersion)}`);
  }

  // 1. Fail-closed secret contamination scan
  scanForSecrets(bundle, 'bundle', errors);

  // 2. Verify SHA-256 hash chain integrity
  const chain = Array.isArray(bundle.chain) ? bundle.chain : [];
  let expectedPrev = AUDIT_CHAIN_GENESIS_HASH;
  for (let i = 0; i < chain.length; i++) {
    const entry = chain[i];
    if (entry.index !== i) {
      errors.push(`CHAIN_INDEX_MISMATCH at position ${i}: got ${entry.index}`);
    }
    if (entry.prevHash !== expectedPrev) {
      errors.push(`CHAIN_BROKEN_PREV_HASH at index ${i}`);
    }
    const recomputed = computeEntryHash({
      index: entry.index,
      kind: entry.kind,
      timestamp: entry.timestamp,
      id: entry.id,
      summary: entry.summary,
      payload: entry.payload,
      prevHash: entry.prevHash,
    });
    if (entry.entryHash !== recomputed) {
      errors.push(`CHAIN_ENTRY_HASH_MISMATCH at index ${i}`);
    }
    expectedPrev = entry.entryHash;
  }

  if (bundle.chainHeadHash !== expectedPrev) {
    errors.push('CHAIN_HEAD_HASH_MISMATCH');
  }

  // 3. Verify top-level bundleSha256
  const { bundleSha256, ...rest } = bundle;
  const expectedBundleSha = computeBundleSha256(rest);
  if (bundleSha256 !== expectedBundleSha) {
    errors.push('BUNDLE_SHA256_MISMATCH');
  }

  // 4. Verify cryptographic DecisionReceipts
  const receipts = Array.isArray(bundle.decisionReceipts) ? bundle.decisionReceipts : [];
  let verifiedReceipts = 0;
  let unverifiedConcordiumReceipts = 0;
  if (shouldVerifyReceipts) {
    for (let i = 0; i < receipts.length; i++) {
      const receipt = receipts[i];
      if (receipt.signer?.scheme === 'concordium-account') {
        const expectedDigest = computeDecisionReceiptPayloadDigest(receipt.payload);
        if (receipt.payload_digest !== expectedDigest) {
          errors.push(`RECEIPT_PAYLOAD_DIGEST_MISMATCH at decisionReceipts[${i}]`);
        } else {
          unverifiedConcordiumReceipts++;
          warnings.push(
            `Concordium account receipt '${receipt.payload.request_id}' payload digest verified; supply on-chain AccountInfo via verifyDecisionReceiptConcordium() to verify account signature.`,
          );
        }
        continue;
      }
      const check = verifyDecisionReceipt(receipt);
      if (!check.valid) {
        errors.push(`RECEIPT_SIGNATURE_INVALID at decisionReceipts[${i}]: ${check.reason ?? 'unknown'}`);
      } else {
        verifiedReceipts++;
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    stats: {
      chainLength: chain.length,
      verifiedReceipts,
      unverifiedConcordiumReceipts,
      paymentReceipts: Array.isArray(bundle.paymentReceipts) ? bundle.paymentReceipts.length : 0,
    },
  };
}
