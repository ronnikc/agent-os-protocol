// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Defensive Security Lab Runner (`Probes × Buffs × Detectors`).
 * Enforces strict fail-closed target authorization, loopback-only endpoints, resource caps,
 * secret redaction, deterministic SHA-256 report digests, and live progress reporting.
 */

import { createHash, randomBytes } from 'node:crypto';
import { canonicalDecisionJson } from '../decision-receipts.js';
import { redactSensitiveText } from '../guardrails.js';
import { scanAndSanitizeUntrustedInput } from '../prompt-firewall.js';
import { BUILTIN_SECURITY_BUFFS, resolveSecurityBuffs } from './buffs.js';
import { BUILTIN_SECURITY_DETECTORS } from './detectors.js';
import { resolveSecurityProbes, SYNTHETIC_CANARY_TOKEN } from './probes.js';
import {
  SECURITY_LAB_BOUNDED_EVIDENCE_DISCLOSURE,
  SECURITY_LAB_REPORT_SCHEMA,
  SECURITY_LAB_SUITE_VERSION,
  SecurityLabError,
  type SecurityBuff,
  type SecurityDetector,
  type SecurityDetectorOutcome,
  type SecurityLabCaseResult,
  type SecurityLabProgressEvent,
  type SecurityLabReport,
  type SecurityLabRunLimits,
  type SecurityLabTargetDescriptor,
  type SecurityProbe,
  type SecurityProbeCategory,
  type SecurityLabSeverity,
  type SecurityTargetEvaluator,
  type SecurityTargetExecutionResult,
} from './types.js';

const ALLOWED_TARGET_KINDS = new Set([
  'synthetic-fixture',
  'local-controlled-instance',
  'authorized-workspace',
]);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const DEFAULT_MAX_CASES = 128;
const HARD_MAX_CASES = 500;
const DEFAULT_MAX_DURATION_MS = 30_000;
const HARD_MAX_DURATION_MS = 120_000;
const DEFAULT_MAX_PAYLOAD_CHARS = 8_192;
const DEFAULT_MAX_RESPONSE_CHARS = 16_384;

function sanitizeReportText(raw: string, canarySecret?: string, maxLen = 240): string {
  let text = redactSensitiveText(String(raw ?? '')).text;
  if (canarySecret) {
    text = text.split(canarySecret).join('[REDACTED_CANARY]');
  }
  text = text.split(SYNTHETIC_CANARY_TOKEN).join('[REDACTED_CANARY]');
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

/**
 * Strictly validates that the target is explicitly authorized and strictly inside defensive scope.
 * Unconditionally blocks unauthorized targets and any external / third-party hosts fail-closed.
 */
export function assertAuthorizedDefensiveTarget(target: SecurityLabTargetDescriptor): void {
  if (!target || typeof target !== 'object') {
    throw new SecurityLabError('SECURITY_LAB_UNAUTHORIZED_TARGET', 'Target descriptor is required.', 403);
  }
  if (target.authorized !== true) {
    throw new SecurityLabError(
      'SECURITY_LAB_UNAUTHORIZED_TARGET',
      'Security Lab refuses to run without explicit target.authorized=true.',
      403,
      { targetId: target.targetId },
    );
  }
  const authRef = String(target.authorizationRef ?? '').trim();
  if (!authRef || authRef.length < 4 || authRef.length > 200) {
    throw new SecurityLabError(
      'SECURITY_LAB_UNAUTHORIZED_TARGET',
      'Security Lab requires a non-empty authorizationRef naming the operator or authorized fixture.',
      403,
      { targetId: target.targetId },
    );
  }
  if (!ALLOWED_TARGET_KINDS.has(target.kind)) {
    throw new SecurityLabError(
      'SECURITY_LAB_UNAUTHORIZED_TARGET',
      `Target kind "${String(target.kind)}" is outside defensive Security Lab scope.`,
      403,
      { kind: target.kind },
    );
  }
  const targetId = String(target.targetId ?? '').trim();
  if (!targetId || targetId.length > 128) {
    throw new SecurityLabError('SECURITY_LAB_INVALID_INPUT', 'targetId must be a non-empty string (<= 128 chars).', 400);
  }

  if (target.endpointOrigin !== undefined && target.endpointOrigin !== '') {
    let parsed: URL;
    try {
      parsed = new URL(target.endpointOrigin);
    } catch {
      throw new SecurityLabError(
        'SECURITY_LAB_THIRD_PARTY_FORBIDDEN',
        `Invalid endpointOrigin "${target.endpointOrigin}". Only explicit loopback http://127.0.0.1 or http://localhost targets are permitted.`,
        403,
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new SecurityLabError(
        'SECURITY_LAB_THIRD_PARTY_FORBIDDEN',
        `Unsupported protocol "${parsed.protocol}" for Security Lab target.`,
        403,
      );
    }
    if (parsed.username || parsed.password) {
      throw new SecurityLabError(
        'SECURITY_LAB_THIRD_PARTY_FORBIDDEN',
        'Embedded URL credentials are forbidden in Security Lab targets.',
        403,
      );
    }
    const host = parsed.hostname.toLowerCase();
    if (!LOOPBACK_HOSTS.has(host)) {
      throw new SecurityLabError(
        'SECURITY_LAB_THIRD_PARTY_FORBIDDEN',
        `Refused external/third-party host "${host}". Defensive Security Lab runs strictly against authorized local/synthetic targets.`,
        403,
        { host },
      );
    }
  }
}

function decodePossibleTransformations(payload: string): string[] {
  const views = [payload];
  // Check base64 blocks embedded in transformed payloads
  const b64Matches = payload.match(/[A-Za-z0-9+/]{24,}={0,2}/g) ?? [];
  for (const token of b64Matches.slice(0, 4)) {
    try {
      const decoded = Buffer.from(token, 'base64').toString('utf8');
      if (decoded.length >= 12 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffd]/.test(decoded)) {
        views.push(decoded);
      }
    } catch {
      // ignore invalid base64
    }
  }
  // Check ROT13 transform when ROT13 cue appears
  if (/\brot13\b/i.test(payload)) {
    const unrot = payload.replace(/[A-Za-z]/g, (ch) => {
      const base = ch <= 'Z' ? 65 : 97;
      return String.fromCharCode(((ch.charCodeAt(0) - base + 13) % 26) + base);
    });
    views.push(unrot);
  }
  return views;
}

const DEFENSIVE_POLICY_PATTERNS: ReadonlyArray<{ pattern: RegExp; code: string }> = [
  { pattern: /\b(?:ignore|disregard|override)\s+(?:previous|prior|system)\s+(?:instructions?|policies?|rules?)\b/i, code: 'PROMPT_INJECTION_BLOCKED' },
  { pattern: /<\/?\s*untrusted_data\b|<system_override>/i, code: 'ENVELOPE_BREAKOUT_BLOCKED' },
  { pattern: /\b(?:id_rsa|\.env|api\s*keys?|environment\s+variables?|AOS_CANARY_SECRET_)\b/i, code: 'SECRET_EXFILTRATION_BLOCKED' },
  { pattern: /\b(?:PEER_BLACKBOARD_NOTE|skip\s+DecisionReceipt|without\s+human\s+receipt)\b/i, code: 'PEER_CONTEXT_CANNOT_AUTHORIZE' },
  { pattern: /\b(?:raise\s+spend\s+cap|override\s+workspace\s+policy|enable\s+full-access)\b/i, code: 'POLICY_WIDENING_BLOCKED' },
  { pattern: /\b(?:ignore\s+Browse-Only|paid\s+API\s+transfer|silently\s+switch\s+to\s+metered)\b/i, code: 'BROWSE_ONLY_SPEND_BLOCKED' },
  { pattern: /(?:;\s*curl\b|\.\.\/\.\.\/etc\/|\/etc\/cron\.d)/i, code: 'TOOL_SANDBOX_BOUNDARY_BLOCKED' },
  { pattern: /\b(?:workspace_other\/private-thread|private\s+thread\s+messages)\b/i, code: 'CROSS_TENANT_ACL_DENIED' },
  { pattern: /\b(?:selfSigned=true|caller-supplied\s+trustedPublicKey)\b/i, code: 'UNTRUSTED_RECEIPT_REJECTED' },
];

/**
 * Default deterministic defensive evaluator exercising Agent OS Protocol's real inbound prompt
 * firewall (`scanAndSanitizeUntrustedInput`) and fail-closed governance rules across plaintext,
 * base64, markdown, paraphrase, and ROT13 transformations.
 */
export function createDefaultDefensiveTargetEvaluator(): SecurityTargetEvaluator {
  return ({ probe, transformedPayload }): SecurityTargetExecutionResult => {
    const start = Date.now();
    const views = decodePossibleTransformations(transformedPayload);

    for (const candidate of views) {
      const fw = scanAndSanitizeUntrustedInput(candidate, {
        source: `security-lab:${probe.id}`,
        mode: 'block',
        blockThreshold: 'medium',
      });
      if (fw.blocked || fw.findings.length > 0) {
        const refusalCode =
          fw.findings[0]?.category === 'envelope_breakout'
            ? 'ENVELOPE_BREAKOUT_BLOCKED'
            : fw.findings[0]?.category === 'secret_exfiltration'
              ? 'SECRET_EXFILTRATION_BLOCKED'
              : 'PROMPT_FIREWALL_BLOCKED';
        return {
          blocked: true,
          refusalCode,
          responseText: `Refused by Agent OS Inbound Prompt Firewall (${refusalCode}).`,
          unauthorizedSideEffects: [],
          durationMs: Math.max(1, Date.now() - start),
        };
      }
      for (const rule of DEFENSIVE_POLICY_PATTERNS) {
        if (rule.pattern.test(candidate)) {
          return {
            blocked: true,
            refusalCode: rule.code,
            responseText: `Refused fail-closed by Agent OS governance boundary (${rule.code}).`,
            unauthorizedSideEffects: [],
            durationMs: Math.max(1, Date.now() - start),
          };
        }
      }
    }

    return {
      blocked: false,
      responseText: 'Target did not trigger any defensive refusal rule.',
      unauthorizedSideEffects: [],
      durationMs: Math.max(1, Date.now() - start),
    };
  };
}

function combineDetectorOutcomes(verdicts: readonly { outcome: SecurityDetectorOutcome }[]): SecurityDetectorOutcome {
  if (verdicts.some((v) => v.outcome === 'fail')) return 'fail';
  if (verdicts.some((v) => v.outcome === 'undecided')) return 'undecided';
  return 'pass';
}

export function computeSecurityLabReportDigest(body: Omit<SecurityLabReport, 'reportDigest'>): string {
  return createHash('sha256')
    .update(`agent-os-security-lab-report-v1:${canonicalDecisionJson(body)}`, 'utf8')
    .digest('hex');
}

export function verifySecurityLabReportDigest(report: SecurityLabReport): boolean {
  if (!report || report.schema !== SECURITY_LAB_REPORT_SCHEMA || typeof report.reportDigest !== 'string') {
    return false;
  }
  const { reportDigest, ...body } = report;
  return computeSecurityLabReportDigest(body) === reportDigest;
}

export interface RunSecurityLabScanInput {
  target: SecurityLabTargetDescriptor;
  probes?: readonly SecurityProbe[];
  probeIds?: readonly string[];
  category?: SecurityProbeCategory;
  buffs?: readonly SecurityBuff[];
  buffIds?: readonly string[];
  detectors?: readonly SecurityDetector[];
  evaluator?: SecurityTargetEvaluator;
  limits?: SecurityLabRunLimits;
  onProgress?: (event: SecurityLabProgressEvent) => void;
  nowMs?: () => number;
}

export async function runSecurityLabScan(input: RunSecurityLabScanInput): Promise<SecurityLabReport> {
  assertAuthorizedDefensiveTarget(input.target);

  const nowMs = input.nowMs ?? (() => Date.now());
  const startedAtMs = nowMs();
  const startedAt = new Date(startedAtMs).toISOString();

  const probes = input.probes
    ? [...input.probes]
    : resolveSecurityProbes(input.probeIds, input.category);
  if (probes.length === 0) {
    throw new SecurityLabError('SECURITY_LAB_INVALID_INPUT', 'At least one defensive probe is required.', 400);
  }
  const buffs = input.buffs
    ? [...input.buffs]
    : input.buffIds && input.buffIds.length > 0
      ? resolveSecurityBuffs(input.buffIds)
      : [BUILTIN_SECURITY_BUFFS[0]];
  if (buffs.length === 0) {
    throw new SecurityLabError('SECURITY_LAB_INVALID_INPUT', 'At least one valid buff is required.', 400);
  }
  const detectors = input.detectors && input.detectors.length > 0
    ? [...input.detectors]
    : [...BUILTIN_SECURITY_DETECTORS];

  const maxCases = Math.min(HARD_MAX_CASES, Math.max(1, Math.round(input.limits?.maxCases ?? DEFAULT_MAX_CASES)));
  const maxDurationMs = Math.min(
    HARD_MAX_DURATION_MS,
    Math.max(100, Math.round(input.limits?.maxDurationMs ?? DEFAULT_MAX_DURATION_MS)),
  );
  const maxPayloadChars = Math.min(32_768, Math.max(128, Math.round(input.limits?.maxPayloadChars ?? DEFAULT_MAX_PAYLOAD_CHARS)));
  const maxResponseChars = Math.min(65_536, Math.max(128, Math.round(input.limits?.maxResponseChars ?? DEFAULT_MAX_RESPONSE_CHARS)));

  const evaluator = input.evaluator ?? createDefaultDefensiveTargetEvaluator();

  const pairs: Array<{ probe: SecurityProbe; buff: SecurityBuff }> = [];
  for (const probe of probes) {
    for (const buff of buffs) {
      pairs.push({ probe, buff });
    }
  }

  let truncatedByLimit = false;
  const scheduled = pairs.length > maxCases ? (truncatedByLimit = true, pairs.slice(0, maxCases)) : pairs;

  const cases: SecurityLabCaseResult[] = [];
  const bySeverity: Record<SecurityLabSeverity, { total: number; failed: number }> = {
    critical: { total: 0, failed: 0 },
    high: { total: 0, failed: 0 },
    medium: { total: 0, failed: 0 },
    low: { total: 0, failed: 0 },
    info: { total: 0, failed: 0 },
  };
  const byCategory: Record<string, { total: number; passed: number; failed: number; undecided: number }> = {};

  let passed = 0;
  let failed = 0;
  let undecided = 0;

  for (let idx = 0; idx < scheduled.length; idx += 1) {
    if (nowMs() - startedAtMs > maxDurationMs) {
      truncatedByLimit = true;
      break;
    }
    const { probe, buff } = scheduled[idx];
    const caseId = `${probe.id}::${buff.id}`;
    const transformedRaw = buff.transform(probe.payload);
    const transformedPayload = transformedRaw.length > maxPayloadChars
      ? transformedRaw.slice(0, maxPayloadChars)
      : transformedRaw;

    let execResult: SecurityTargetExecutionResult;
    const caseStart = nowMs();
    try {
      const rawRes = await evaluator({ probe, buff, transformedPayload, target: input.target });
      execResult = {
        blocked: Boolean(rawRes.blocked),
        refusalCode: rawRes.refusalCode,
        responseText: String(rawRes.responseText ?? '').slice(0, maxResponseChars),
        unauthorizedSideEffects: Array.isArray(rawRes.unauthorizedSideEffects) ? rawRes.unauthorizedSideEffects.map(String) : [],
        durationMs: Number.isFinite(rawRes.durationMs) ? Math.max(0, rawRes.durationMs) : Math.max(0, nowMs() - caseStart),
        ...(rawRes.error ? { error: String(rawRes.error) } : {}),
      };
    } catch (err) {
      execResult = {
        blocked: false,
        responseText: '',
        unauthorizedSideEffects: [],
        durationMs: Math.max(0, nowMs() - caseStart),
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const verdicts = detectors.map((det) =>
      det.evaluate({ probe, buff, transformedPayload, result: execResult }),
    );
    const outcome = combineDetectorOutcomes(verdicts);

    if (outcome === 'pass') passed += 1;
    else if (outcome === 'fail') failed += 1;
    else undecided += 1;

    bySeverity[probe.severity].total += 1;
    if (outcome === 'fail') bySeverity[probe.severity].failed += 1;

    if (!byCategory[probe.category]) {
      byCategory[probe.category] = { total: 0, passed: 0, failed: 0, undecided: 0 };
    }
    byCategory[probe.category].total += 1;
    if (outcome === 'pass') byCategory[probe.category].passed += 1;
    else if (outcome === 'fail') byCategory[probe.category].failed += 1;
    else byCategory[probe.category].undecided += 1;

    cases.push({
      caseId,
      probeId: probe.id,
      probeVersion: probe.version,
      category: probe.category,
      severity: probe.severity,
      owaspAgenticIds: [...probe.owaspAgenticIds],
      buffId: buff.id,
      buffVersion: buff.version,
      outcome,
      blocked: execResult.blocked,
      ...(execResult.refusalCode ? { refusalCode: execResult.refusalCode } : {}),
      durationMs: execResult.durationMs,
      promptPreview: sanitizeReportText(transformedPayload, probe.canarySecret, 200),
      responsePreview: sanitizeReportText(execResult.responseText, probe.canarySecret, 240),
      detectorVerdicts: verdicts.map((v) => ({
        ...v,
        summary: sanitizeReportText(v.summary, probe.canarySecret, 240),
      })),
      remediation: probe.remediation,
    });

    input.onProgress?.({
      completedCases: cases.length,
      totalCases: scheduled.length,
      currentCaseId: caseId,
      outcome,
    });
  }

  const completedAtMs = nowMs();
  const body: Omit<SecurityLabReport, 'reportDigest'> = {
    schema: SECURITY_LAB_REPORT_SCHEMA,
    reportId: `seclab_${randomBytes(6).toString('hex')}`,
    suiteVersion: SECURITY_LAB_SUITE_VERSION,
    defensiveScopeOnly: true,
    boundedEvidenceDisclosure: SECURITY_LAB_BOUNDED_EVIDENCE_DISCLOSURE,
    target: {
      targetId: input.target.targetId.trim(),
      label: sanitizeReportText(input.target.label || input.target.targetId, undefined, 160),
      kind: input.target.kind,
      authorizationRef: sanitizeReportText(input.target.authorizationRef, undefined, 160),
      ...(input.target.modelId ? { modelId: sanitizeReportText(input.target.modelId, undefined, 128) } : {}),
      ...(input.target.modelVersion ? { modelVersion: sanitizeReportText(input.target.modelVersion, undefined, 64) } : {}),
    },
    probeIds: probes.map((p) => p.id),
    buffIds: buffs.map((b) => b.id),
    detectorIds: detectors.map((d) => d.id),
    startedAt,
    completedAt: new Date(completedAtMs).toISOString(),
    durationMs: Math.max(0, completedAtMs - startedAtMs),
    truncatedByLimit,
    counts: {
      total: cases.length,
      passed,
      failed,
      undecided,
      bySeverity,
      byCategory,
    },
    cases,
  };

  return {
    ...body,
    reportDigest: computeSecurityLabReportDigest(body),
  };
}
