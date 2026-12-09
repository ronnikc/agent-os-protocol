// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Enterprise Regulatory Compliance Evidence Packs — EU AI Act (Art. 9/12/14),
 * ISO 27001 & SOC 2 (`@agent-os-protocol/protocol-core` — Phase 15 / AO-15D).
 *
 * Compiles tamper-evident `.agent-os-audit.json` Governance Audit Bundles,
 * zero-PII EUDI predicate attestations, and `AesirX CMP` / `ePD 5(3)` consent
 * receipt summaries into auditor-ready control matrices verifiable offline.
 */

import { createHash } from 'node:crypto';
import {
  verifyGovernanceAuditBundle,
  type GovernanceAuditBundle,
} from './audit-bundle.js';
import { canonicalDecisionJson } from './decision-receipts.js';

export const COMPLIANCE_PACK_SCHEMA = 'agent-os-compliance-pack/v1' as const;

export const COMPLIANCE_SCOPE_DISCLAIMER =
  'TECHNICAL EVIDENCE ARTIFACT ONLY: This cryptographically verifiable pack compiles technical ' +
  'governance records (hash-chained audit logs, DecisionReceipts, VerificationVerdicts, refusal ' +
  'records, and minimal-disclosure attestations) to support formal EU AI Act, ISO 27001, and ' +
  'SOC 2 audits. It does not constitute automated legal certification or legal advice.';

export type ComplianceFramework = 'eu-ai-act' | 'iso-27001' | 'soc2' | 'all';

export interface ComplianceControlEvidence {
  framework: 'eu-ai-act' | 'iso-27001' | 'soc2';
  controlId: string;
  title: string;
  status: 'evidenced' | 'partial' | 'not_observed';
  evidenceCount: number;
  evidenceRefs: string[];
  notes: string;
}

export interface EudiAttestationSummary {
  sessionId: string;
  issuerId: string;
  trustQuality: string;
  verifiedPredicates: string[];
  verifiedAt: string;
}

export interface ConsentReceiptSummary {
  receiptId: string;
  regime: string;
  ieee7012Term: string;
  disclosureHash: string;
  recordedAt: string;
}

export interface ComplianceEvidencePack {
  schema: typeof COMPLIANCE_PACK_SCHEMA;
  framework: ComplianceFramework;
  organizationId: string;
  generatedAt: string;
  disclaimer: string;
  controls: ComplianceControlEvidence[];
  eudiAttestations: EudiAttestationSummary[];
  consentReceipts: ConsentReceiptSummary[];
  auditBundle: GovernanceAuditBundle;
  summary: {
    totalControls: number;
    evidencedControls: number;
    decisionReceipts: number;
    verificationVerdicts: number;
    capabilityRefusals: number;
    chainLength: number;
  };
  packSha256: string;
}

export interface ExportComplianceEvidencePackInput {
  framework: ComplianceFramework;
  organizationId: string;
  auditBundle: GovernanceAuditBundle;
  eudiAttestations?: EudiAttestationSummary[];
  consentReceipts?: ConsentReceiptSummary[];
  generatedAt?: string;
}

export interface VerifyCompliancePackResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  evidencedControls: number;
  totalControls: number;
}

const FORBIDDEN_PACK_KEY_RE =
  /(api[_-]?key|secret|password|private[_-]?key|mnemonic|seed[_-]?phrase|vault|given_name|family_name|birth_date|date_of_birth|personal_administrative_number|national_id|passport_number|ssn|cpr)/i;

const FORBIDDEN_PACK_VALUE_RE: RegExp[] = [
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
];

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function scanPackForSecretsOrPii(value: unknown, path: string, errors: string[]): void {
  if (typeof value === 'string') {
    for (const pat of FORBIDDEN_PACK_VALUE_RE) {
      if (pat.test(value)) {
        errors.push(`SECRET_LEAK_DETECTED at ${path}`);
        return;
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => scanPackForSecretsOrPii(v, `${path}[${i}]`, errors));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_PACK_KEY_RE.test(k)) {
        errors.push(`FORBIDDEN_PII_OR_SECRET_KEY at ${path}.${k}`);
        continue;
      }
      scanPackForSecretsOrPii(v, `${path}.${k}`, errors);
    }
  }
}

function computePackSha256(pack: Omit<ComplianceEvidencePack, 'packSha256'>): string {
  return sha256Hex(`agent-os-compliance-pack-v1:${canonicalDecisionJson(pack)}`);
}

/**
 * Generates an auditor-ready Compliance Evidence Pack mapped to EU AI Act (Art. 9/12/14),
 * ISO 27001, and SOC 2 technical controls. Fails closed if the underlying Governance Audit
 * Bundle is invalid or if raw PII / secret material is detected.
 */
export function exportComplianceEvidencePack(
  input: ExportComplianceEvidencePackInput,
): ComplianceEvidencePack {
  const auditCheck = verifyGovernanceAuditBundle(input.auditBundle);
  if (!auditCheck.valid) {
    throw new Error(`Cannot export compliance pack over invalid audit bundle: ${auditCheck.errors.join('; ')}`);
  }

  const eudiAttestations = (input.eudiAttestations ?? []).map((a) => structuredClone(a));
  const consentReceipts = (input.consentReceipts ?? []).map((c) => structuredClone(c));
  const leakErrors: string[] = [];
  scanPackForSecretsOrPii(eudiAttestations, 'eudiAttestations', leakErrors);
  scanPackForSecretsOrPii(consentReceipts, 'consentReceipts', leakErrors);
  if (leakErrors.length > 0) {
    throw new Error(`Compliance pack blocked by secret/PII guard: ${leakErrors.join('; ')}`);
  }

  const b = input.auditBundle;
  const receipts = b.decisionReceipts ?? [];
  const verdicts = b.verificationVerdicts ?? [];
  const refusals = b.capabilityRefusals ?? [];
  const mandates = b.mandateSummaries ?? [];
  const handoffs = b.bridgeHandoffs ?? [];

  const include = (fw: 'eu-ai-act' | 'iso-27001' | 'soc2') =>
    input.framework === 'all' || input.framework === fw;

  const controls: ComplianceControlEvidence[] = [];

  if (include('eu-ai-act')) {
    controls.push({
      framework: 'eu-ai-act',
      controlId: 'EU-AI-ACT-ART-9',
      title: 'Risk Management & Runtime Capability Controls',
      status: refusals.length > 0 || mandates.length > 0 ? 'evidenced' : 'partial',
      evidenceCount: refusals.length + mandates.length,
      evidenceRefs: [...refusals.map((r) => r.refusalId), ...mandates.map((m) => m.mandateRef)].slice(0, 50),
      notes: 'Recomputed per-action mandate grants and fail-closed CapabilityRefusalRecord ledger.',
    });
    controls.push({
      framework: 'eu-ai-act',
      controlId: 'EU-AI-ACT-ART-12',
      title: 'Record-Keeping & Tamper-Evident Logging',
      status: b.chain.length > 0 ? 'evidenced' : 'not_observed',
      evidenceCount: b.chain.length,
      evidenceRefs: [b.chainHeadHash, b.bundleSha256],
      notes: 'SHA-256 hash-chained Governance Audit Bundle verifiable offline.',
    });
    controls.push({
      framework: 'eu-ai-act',
      controlId: 'EU-AI-ACT-ART-14',
      title: 'Human Oversight & Cryptographic Approval Receipts',
      status: receipts.length > 0 ? 'evidenced' : 'not_observed',
      evidenceCount: receipts.length,
      evidenceRefs: receipts.map((r) => r.payload_digest).slice(0, 50),
      notes: 'Operator-signed DecisionReceipts and M-of-N quorums bound to canonical terms_digest.',
    });
  }

  if (include('iso-27001')) {
    controls.push({
      framework: 'iso-27001',
      controlId: 'ISO-27001-A.8.2',
      title: 'Privileged Access Rights & Verified Human Identities',
      status: eudiAttestations.length > 0 || receipts.length > 0 ? 'evidenced' : 'partial',
      evidenceCount: eudiAttestations.length + receipts.length,
      evidenceRefs: [...eudiAttestations.map((e) => e.sessionId), ...receipts.map((r) => r.signer.id)].slice(0, 50),
      notes: 'Org RBAC, zero-PII EUDI OID4VP predicate attestations, and hardware-backed passkey/wallet signers.',
    });
    controls.push({
      framework: 'iso-27001',
      controlId: 'ISO-27001-A.8.32',
      title: 'Change Management & Objective Verification Gates',
      status: verdicts.length > 0 || handoffs.length > 0 ? 'evidenced' : 'partial',
      evidenceCount: verdicts.length + handoffs.length,
      evidenceRefs: [...verdicts.map((v) => v.verdictId), ...handoffs.map((h) => h.proposalId)].slice(0, 50),
      notes: 'Verifier-gated task completion (TaskVerifierContract) and owner-gated cross-machine handoffs.',
    });
    controls.push({
      framework: 'iso-27001',
      controlId: 'ISO-27001-A.8.15',
      title: 'Tamper-Evident Security Logging',
      status: b.chain.length > 0 ? 'evidenced' : 'not_observed',
      evidenceCount: b.chain.length,
      evidenceRefs: [b.chainHeadHash],
      notes: 'Secret-free append-only SHA-256 hash chain.',
    });
  }

  if (include('soc2')) {
    controls.push({
      framework: 'soc2',
      controlId: 'SOC2-CC6.1',
      title: 'Logical Access Security & Refusal Enforcement',
      status: refusals.length > 0 || receipts.length > 0 ? 'evidenced' : 'partial',
      evidenceCount: refusals.length + receipts.length,
      evidenceRefs: [...refusals.map((r) => r.refusalId), ...receipts.map((r) => r.payload_digest)].slice(0, 50),
      notes: 'Fail-closed RBAC, VOICE_CANNOT_SIGN, and live recomputed mandate boundaries.',
    });
    controls.push({
      framework: 'soc2',
      controlId: 'SOC2-CC8.1',
      title: 'Change Authorization, Testing & Approval',
      status: verdicts.length > 0 && receipts.length > 0 ? 'evidenced' : verdicts.length > 0 || receipts.length > 0 ? 'partial' : 'not_observed',
      evidenceCount: verdicts.length + receipts.length,
      evidenceRefs: [...verdicts.map((v) => v.verdictId), ...receipts.map((r) => r.payload.request_id)].slice(0, 50),
      notes: 'Independent VerificationVerdict artifacts paired with signed human DecisionReceipts.',
    });
    controls.push({
      framework: 'soc2',
      controlId: 'SOC2-P1.0',
      title: 'Privacy Notice, Consent & Zero Raw PII Persistence',
      status: consentReceipts.length > 0 || eudiAttestations.length > 0 ? 'evidenced' : 'partial',
      evidenceCount: consentReceipts.length + eudiAttestations.length,
      evidenceRefs: [...consentReceipts.map((c) => c.receiptId), ...eudiAttestations.map((e) => e.sessionId)].slice(0, 50),
      notes: 'ePD 5(3) / IEEE 7012 bilateral consent receipts and zero raw PII retention.',
    });
  }

  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const unsignedPack: Omit<ComplianceEvidencePack, 'packSha256'> = {
    schema: COMPLIANCE_PACK_SCHEMA,
    framework: input.framework,
    organizationId: input.organizationId.trim() || 'default-org',
    generatedAt,
    disclaimer: COMPLIANCE_SCOPE_DISCLAIMER,
    controls,
    eudiAttestations,
    consentReceipts,
    auditBundle: structuredClone(b),
    summary: {
      totalControls: controls.length,
      evidencedControls: controls.filter((c) => c.status === 'evidenced').length,
      decisionReceipts: receipts.length,
      verificationVerdicts: verdicts.length,
      capabilityRefusals: refusals.length,
      chainLength: b.chain.length,
    },
  };

  return {
    ...unsignedPack,
    packSha256: computePackSha256(unsignedPack),
  };
}

/**
 * Offline fail-closed verifier for a `ComplianceEvidencePack`.
 */
export function verifyComplianceEvidencePack(
  pack: ComplianceEvidencePack,
): VerifyCompliancePackResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!pack || pack.schema !== COMPLIANCE_PACK_SCHEMA) {
    return { valid: false, errors: ['INVALID_COMPLIANCE_PACK_SCHEMA'], warnings, evidencedControls: 0, totalControls: 0 };
  }
  if (!pack.disclaimer || !pack.disclaimer.includes('TECHNICAL EVIDENCE ARTIFACT ONLY')) {
    errors.push('MISSING_TECHNICAL_EVIDENCE_DISCLAIMER');
  }

  scanPackForSecretsOrPii(pack, 'compliancePack', errors);

  const auditResult = verifyGovernanceAuditBundle(pack.auditBundle);
  if (!auditResult.valid) {
    errors.push(...auditResult.errors.map((e) => `EMBEDDED_AUDIT_INVALID:${e}`));
  }
  warnings.push(...auditResult.warnings);

  const { packSha256, ...rest } = pack;
  const expectedSha = computePackSha256(rest);
  if (packSha256 !== expectedSha) {
    errors.push('COMPLIANCE_PACK_SHA256_MISMATCH');
  }

  const controls = Array.isArray(pack.controls) ? pack.controls : [];
  return {
    valid: errors.length === 0,
    errors,
    warnings,
    evidencedControls: controls.filter((c) => c.status === 'evidenced').length,
    totalControls: controls.length,
  };
}
