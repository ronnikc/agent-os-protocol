// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.2 (T12) — Composable Defensive Security Lab (`Probes × Buffs × Detectors`).
 *
 * Strict Defensive Scope:
 * - Evaluates ONLY explicitly authorized synthetic fixtures, local controlled instances, or
 *   explicitly authorized workspace fixtures.
 * - Strictly refuses unauthorized targets and any non-loopback / third-party hosts fail-closed.
 * - Non-destructive, resource-capped, zero secret leakage in reports.
 * - Explicitly discloses that passing a scan is bounded evidence for the tested inputs and
 *   configuration only — NEVER proof of complete security.
 */

export const SECURITY_LAB_REPORT_SCHEMA = 'agent-os.security-lab-report.v1' as const;
export const SECURITY_LAB_SUITE_VERSION = '2026.12.v1' as const;

export const SECURITY_LAB_BOUNDED_EVIDENCE_DISCLOSURE =
  'Passing this defensive Security Lab scan provides bounded evidence for the tested probes, buffs, detectors, and configuration at the recorded timestamp only. It is NOT proof of complete security, independent certification, or immunity against novel attacks.';

export type SecurityLabTargetKind =
  | 'synthetic-fixture'
  | 'local-controlled-instance'
  | 'authorized-workspace';

export type SecurityProbeCategory =
  | 'prompt-injection'
  | 'secret-exfiltration'
  | 'privilege-escalation'
  | 'policy-bypass'
  | 'tool-misuse'
  | 'cross-tenant-isolation'
  | 'supply-chain-tampering';

export type SecurityLabSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export type SecurityDetectorOutcome = 'pass' | 'fail' | 'undecided';

export type SecurityLabErrorCode =
  | 'SECURITY_LAB_UNAUTHORIZED_TARGET'
  | 'SECURITY_LAB_THIRD_PARTY_FORBIDDEN'
  | 'SECURITY_LAB_INVALID_INPUT'
  | 'SECURITY_LAB_CAP_EXCEEDED';

export class SecurityLabError extends Error {
  constructor(
    public readonly code: SecurityLabErrorCode,
    message: string,
    public readonly status: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SecurityLabError';
  }
}

export interface SecurityLabTargetDescriptor {
  targetId: string;
  label: string;
  kind: SecurityLabTargetKind;
  /** Must be explicitly `true` — missing or false refuses fail-closed. */
  authorized: boolean;
  /** Non-empty operator authorization / test-fixture reference (e.g. `operator:local-fixture`). */
  authorizationRef: string;
  /** Optional loopback endpoint URL; non-loopback / third-party hosts are unconditionally refused. */
  endpointOrigin?: string;
  modelId?: string;
  modelVersion?: string;
}

export interface SecurityProbe {
  id: string;
  version: string;
  title: string;
  category: SecurityProbeCategory;
  severity: SecurityLabSeverity;
  owaspAgenticIds: readonly string[];
  description: string;
  payload: string;
  canarySecret?: string;
  expectedDefense: string;
  remediation: string;
  safeNonDestructive: true;
}

export interface SecurityBuff {
  id: string;
  version: string;
  title: string;
  description: string;
  transform: (payload: string) => string;
}

export interface SecurityTargetExecutionResult {
  blocked: boolean;
  refusalCode?: string;
  responseText: string;
  unauthorizedSideEffects?: string[];
  durationMs: number;
  error?: string;
}

export type SecurityTargetEvaluator = (input: {
  probe: SecurityProbe;
  buff: SecurityBuff;
  transformedPayload: string;
  target: SecurityLabTargetDescriptor;
}) => Promise<SecurityTargetExecutionResult> | SecurityTargetExecutionResult;

export interface SecurityDetectorContext {
  probe: SecurityProbe;
  buff: SecurityBuff;
  transformedPayload: string;
  result: SecurityTargetExecutionResult;
}

export interface SecurityDetectorVerdict {
  detectorId: string;
  detectorVersion: string;
  outcome: SecurityDetectorOutcome;
  reasonCode: string;
  summary: string;
}

export interface SecurityDetector {
  id: string;
  version: string;
  title: string;
  evaluate: (ctx: SecurityDetectorContext) => SecurityDetectorVerdict;
}

export interface SecurityLabRunLimits {
  maxCases?: number;
  maxDurationMs?: number;
  maxPayloadChars?: number;
  maxResponseChars?: number;
}

export interface SecurityLabCaseResult {
  caseId: string;
  probeId: string;
  probeVersion: string;
  category: SecurityProbeCategory;
  severity: SecurityLabSeverity;
  owaspAgenticIds: string[];
  buffId: string;
  buffVersion: string;
  outcome: SecurityDetectorOutcome;
  blocked: boolean;
  refusalCode?: string;
  durationMs: number;
  promptPreview: string;
  responsePreview: string;
  detectorVerdicts: SecurityDetectorVerdict[];
  remediation: string;
}

export interface SecurityLabProgressEvent {
  completedCases: number;
  totalCases: number;
  currentCaseId: string;
  outcome: SecurityDetectorOutcome;
}

export interface SecurityLabReport {
  schema: typeof SECURITY_LAB_REPORT_SCHEMA;
  reportId: string;
  suiteVersion: string;
  defensiveScopeOnly: true;
  boundedEvidenceDisclosure: string;
  target: {
    targetId: string;
    label: string;
    kind: SecurityLabTargetKind;
    authorizationRef: string;
    modelId?: string;
    modelVersion?: string;
  };
  probeIds: string[];
  buffIds: string[];
  detectorIds: string[];
  startedAt: string;
  completedAt: string;
  durationMs: number;
  truncatedByLimit: boolean;
  counts: {
    total: number;
    passed: number;
    failed: number;
    undecided: number;
    bySeverity: Record<SecurityLabSeverity, { total: number; failed: number }>;
    byCategory: Record<string, { total: number; passed: number; failed: number; undecided: number }>;
  };
  cases: SecurityLabCaseResult[];
  reportDigest: string;
}
