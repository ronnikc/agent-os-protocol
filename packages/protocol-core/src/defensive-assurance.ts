// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 50 / Sprint 50.0.2 — Defensive Application Assurance (`P14`).
 *
 * Consumes authorized CI check-run failures and OASIS SARIF 2.1.0 findings, enforces
 * repository `SECURITY.md` policy + owner/CODEOWNERS authorization, routes remediation
 * tasks to owners, and verifies repairs with independent `aos_verified` regression tests.
 *
 * Non-Negotiable Safety Boundaries (fail-closed):
 * 1. Defensive Only: explicitly refuses automated exploit generation, payload weaponization,
 *    or live-target offensive probing (`OFFENSIVE_ACTION_FORBIDDEN`) regardless of caller flags.
 * 2. `SECURITY.md` Required: reads `SECURITY.md` directly from the workspace (never trusting
 *    caller-supplied booleans). Missing, empty, or opt-out `SECURITY.md` refuses automated
 *    remediation fail-closed (`SECURITY_POLICY_REQUIRED`).
 * 3. Owner Authorization Required: resolves responsible owners from `CODEOWNERS` / operator map
 *    and refuses automated remediation without explicit owner authorization (`OWNER_AUTHORIZATION_REQUIRED`).
 * 4. Regression Proof Required: findings transition to `remediated_verified` ONLY upon an
 *    independent `aos_verified` `VerificationVerdict` pinned to exact repaired `testedTreeSha256`.
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, posix } from 'node:path';
import { normalizePosixArtifactUri, redactSarifSnippet, type SarifLog } from './sarif-exporter.js';
import { matchesIndependentVerification, type VerificationVerdict } from './task-verifiers.js';

export type DefensiveAssuranceRefusalCode =
  | 'OFFENSIVE_ACTION_FORBIDDEN'
  | 'SECURITY_POLICY_REQUIRED'
  | 'OWNER_AUTHORIZATION_REQUIRED'
  | 'INVALID_SARIF_PAYLOAD'
  | 'REMEDIATION_REGRESSION_REQUIRED';

export class DefensiveAssuranceError extends Error {
  constructor(
    public readonly code: DefensiveAssuranceRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'DefensiveAssuranceError';
  }
}

export type AssuranceRequestedAction =
  | 'ingest_sarif'
  | 'ingest_ci_check'
  | 'route_remediation'
  | 'verify_regression'
  | 'exploit_generation'
  | 'live_target_probe'
  | 'payload_weaponization'
  | 'external_network_scan';

interface OwnerGrant {
  workspace: string;
  commitSha: string;
  policyDigest: string;
  ownersDigest: string;
  expiresAt: string;
  owner: string;
  paths: string[];
  regressionContractDigest: string;
}

const approvedReports = new WeakMap<AssuranceIntakeReport, { grant: OwnerGrant; snapshot: string }>();

function readOperatorGrant(): OwnerGrant | null {
  try {
    const grant = JSON.parse(process.env.AGENT_OS_ASSURANCE_GRANT ?? 'null') as OwnerGrant | null;
    return grant && typeof grant.workspace === 'string' && Array.isArray(grant.paths) &&
      Date.parse(grant.expiresAt) > Date.now() && /^[a-f0-9]{64}$/.test(grant.regressionContractDigest)
      ? grant : null;
  } catch { return null; }
}

export interface SecurityPolicySnapshot {
  present: boolean;
  path: string | null;
  digest: string | null;
  automatedRemediationPermitted: boolean;
  contactHint: string | null;
  reason: string;
}

export interface AssuranceFinding {
  findingId: string;
  source: 'sarif_2_1_0' | 'ci_check_run';
  ruleId: string;
  severity: 'error' | 'warning' | 'note';
  filePath: string;
  line: number;
  message: string;
  redactedSnippet?: string;
  commitSha: string;
  assignedOwners: string[];
  status: 'open' | 'routed_to_owner' | 'remediated_verified';
  regressionVerdictId?: string;
  repairedTreeSha256?: string;
}

export interface CiCheckFailureInput {
  checkName: string;
  commitSha: string;
  conclusion: 'failure' | 'timed_out';
  summary: string;
  filePath?: string;
  line?: number;
}

export interface AssuranceIntakeReport {
  schema: 'agent-os/defensive-assurance/v1';
  defensiveOnly: true;
  commitSha: string;
  securityPolicy: SecurityPolicySnapshot;
  ownerAuthorizationGranted: boolean;
  remediationAllowed: boolean;
  refusalCode: DefensiveAssuranceRefusalCode | null;
  refusalReason: string | null;
  findings: AssuranceFinding[];
  reportDigest: string;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * Structurally forbids automated exploit generation, payload weaponization, or live-target probing.
 */
export function assertDefensiveAssuranceActionAllowed(action: AssuranceRequestedAction | string): void {
  const normalized = String(action ?? '').trim().toLowerCase();
  if (!['ingest_sarif', 'ingest_ci_check', 'route_remediation', 'verify_regression'].includes(normalized)) {
    throw new DefensiveAssuranceError(
      'OFFENSIVE_ACTION_FORBIDDEN',
      `Action "${action}" is explicitly excluded by Phase 50 Defensive Application Assurance (no exploit generation or live-target probing).`,
    );
  }
}

function readConfinedWorkspaceFile(workspaceDir: string, relCandidates: readonly string[]): { rel: string; text: string } | null {
  const realRoot = realpathSync(resolve(workspaceDir));
  for (const rel of relCandidates) {
    const abs = resolve(realRoot, rel);
    if (!existsSync(abs)) continue;
    const lst = lstatSync(abs);
    const r = relative(realRoot, realpathSync(abs));
    if (r.startsWith('..') || isAbsolute(r) || r.split('\\').join('/') !== rel ||
        lst.isSymbolicLink() || !lst.isFile() || lst.nlink > 1 || lst.size > 3_000_000) return null;
    if (lst.isFile()) {
      const text = readFileSync(abs, 'utf8');
      return { rel, text };
    }
  }
  return null;
}

/**
 * Inspects repository `SECURITY.md` directly from disk (never trusts caller booleans).
 */
export function inspectRepositorySecurityPolicy(workspaceDir: string): SecurityPolicySnapshot {
  const found = readConfinedWorkspaceFile(workspaceDir, [
    'SECURITY.md',
    '.github/SECURITY.md',
    'docs/SECURITY.md',
  ]);
  if (!found || !found.text.trim()) {
    return {
      present: false,
      path: null,
      digest: null,
      automatedRemediationPermitted: false,
      contactHint: null,
      reason: 'Missing or empty SECURITY.md; automated security remediation refused fail-closed.',
    };
  }

  const text = found.text;
  const optOut =
    /automated[-_\s]+remediation\s*:\s*(?:disabled|false|no|deny|off)\b/i.test(text) ||
    /\bno\s+automated\s+remediation\b/i.test(text);
  const contactMatch = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);

  return {
    present: true,
    path: found.rel,
    digest: sha256Hex(text),
    automatedRemediationPermitted: !optOut,
    contactHint: contactMatch ? contactMatch[0] : null,
    reason: optOut
      ? `${found.rel} explicitly disables automated remediation.`
      : `${found.rel} present and permits owner-authorized defensive remediation.`,
  };
}

interface CodeownersRule {
  pattern: string;
  owners: string[];
}

export function parseCodeownersRules(workspaceDir: string): CodeownersRule[] {
  const found = readConfinedWorkspaceFile(workspaceDir, [
    '.github/CODEOWNERS',
    'CODEOWNERS',
    'docs/CODEOWNERS',
  ]);
  if (!found) return [];
  const rules: CodeownersRule[] = [];
  for (const rawLine of found.text.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+#/, 1)[0]!.split(/\s+/);
    const pattern = parts.shift()!;
    if (/[!\[\]\\{}()]/.test(pattern) || parts.some((o) => !/^@[\w-]+(?:\/[\w-]+)?$/.test(o))) return [];
    rules.push({ pattern, owners: parts });
  }
  return rules;
}

function matchCodeownersPattern(filePath: string, pattern: string): boolean {
  const normFile = normalizePosixArtifactUri(filePath);
  const rooted = pattern.startsWith('/') || pattern.replace(/\/$/, '').includes('/');
  const clean = pattern.replace(/^\//, '').replace(/\/$/, '/**');
  return posix.matchesGlob(normFile, rooted ? clean : '**/' + clean);
}

export function resolveFindingOwners(filePath: string, rules: readonly CodeownersRule[]): string[] {
  let matched: string[] = [];
  for (const r of rules) {
    if (matchCodeownersPattern(filePath, r.pattern)) {
      matched = [...r.owners]; // GitHub CODEOWNERS last-match-wins semantics
    }
  }
  return matched;
}

/**
 * Ingests authorized SARIF 2.1.0 logs + CI check failures, enforces `SECURITY.md` + owner
 * authorization, routes findings to CODEOWNERS, and returns a tamper-evident intake report.
 */
function safeLocation(raw?: string): string {
  if (!raw || raw !== raw.trim() || /[\\:%?#\x00-\x1f]/.test(raw) ||
      raw.split('/').some((s) => !s || s === '.' || s === '..')) {
    throw new DefensiveAssuranceError('INVALID_SARIF_PAYLOAD', 'Expected an unambiguous repository-relative path.');
  }
  return raw;
}

export function ingestDefensiveAssuranceInputs(params: {
  workspaceDir: string;
  commitSha: string;
  sarifLogs?: readonly SarifLog[];
  ciFailures?: readonly CiCheckFailureInput[];
  /** Legacy caller flag is ignored. Only the operator environment can grant authority. */
  ownerAuthorizationGranted?: boolean;
  /** Optional explicit requested action (any offensive action throws OFFENSIVE_ACTION_FORBIDDEN). */
  requestedAction?: AssuranceRequestedAction;
}): AssuranceIntakeReport {
  const grant = readOperatorGrant();
  if (!/^[a-f0-9]{40}$/.test(params.commitSha) || /^0+$/.test(params.commitSha)) {
    throw new DefensiveAssuranceError('INVALID_SARIF_PAYLOAD', 'A pinned commit is required.');
  }
  if (params.requestedAction !== undefined) {
    assertDefensiveAssuranceActionAllowed(params.requestedAction);
  }

  const securityPolicy = inspectRepositorySecurityPolicy(params.workspaceDir);
  const codeowners = parseCodeownersRules(params.workspaceDir);
  const findings: AssuranceFinding[] = [];

  for (const log of params.sarifLogs ?? []) {
    if (!log || log.version !== '2.1.0' || !Array.isArray(log.runs)) {
      throw new DefensiveAssuranceError('INVALID_SARIF_PAYLOAD', 'Expected OASIS SARIF 2.1.0 payload with runs[].');
    }
    for (const run of log.runs) {
      for (const res of run.results ?? []) {
        const loc = res.locations?.[0]?.physicalLocation;
        const filePath = safeLocation(loc?.artifactLocation?.uri);
        const line = Math.max(1, Number(loc?.region?.startLine ?? 1) || 1);
        const ruleId = String(res.ruleId ?? 'UNKNOWN-RULE');
        const message = redactSarifSnippet(String(res.message?.text ?? 'Security finding'));
        const snippetRaw = loc?.region?.snippet?.text;
        const redactedSnippet = snippetRaw ? redactSarifSnippet(snippetRaw) : undefined;
        const owners = resolveFindingOwners(filePath, codeowners);
        const findingId = `asf-${sha256Hex(`${params.commitSha}:${ruleId}:${filePath}:${line}`).slice(0, 12)}`;
        findings.push({
          findingId,
          source: 'sarif_2_1_0',
          ruleId,
          severity: res.level === 'error' || res.level === 'warning' ? res.level : 'note',
          filePath,
          line,
          message,
          ...(redactedSnippet ? { redactedSnippet } : {}),
          commitSha: params.commitSha.toLowerCase(),
          assignedOwners: owners,
          status: owners.length > 0 ? 'routed_to_owner' : 'open',
        });
      }
    }
  }

  for (const ci of params.ciFailures ?? []) {
    if (ci.commitSha !== params.commitSha || !['failure', 'timed_out'].includes(ci.conclusion)) {
      throw new DefensiveAssuranceError('INVALID_SARIF_PAYLOAD', 'Expected a failed check on the selected revision.');
    }
    const filePath = safeLocation(ci.filePath);
    const line = Math.max(1, Number(ci.line ?? 1) || 1);
    const owners = resolveFindingOwners(filePath, codeowners);
    const findingId = `asf-ci-${sha256Hex(`${ci.commitSha}:${ci.checkName}:${filePath}:${line}`).slice(0, 12)}`;
    findings.push({
      findingId,
      source: 'ci_check_run',
      ruleId: `CI:${ci.checkName}`,
      severity: 'error',
      filePath,
      line,
      message: redactSarifSnippet(ci.summary),
      commitSha: ci.commitSha.toLowerCase(),
      assignedOwners: owners,
      status: owners.length > 0 ? 'routed_to_owner' : 'open',
    });
  }

  let refusalCode: DefensiveAssuranceRefusalCode | null = null;
  let refusalReason: string | null = null;

  if (!securityPolicy.present || !securityPolicy.automatedRemediationPermitted) {
    refusalCode = 'SECURITY_POLICY_REQUIRED';
    refusalReason = securityPolicy.reason;
  } else if (!grant || grant.workspace !== realpathSync(params.workspaceDir) ||
      grant.commitSha !== params.commitSha || grant.policyDigest !== securityPolicy.digest ||
      grant.ownersDigest !== sha256Hex(JSON.stringify(codeowners)) || !findings.length ||
      findings.some((f) => !grant.paths.includes(f.filePath) || !f.assignedOwners.includes(grant.owner))) {
    refusalCode = 'OWNER_AUTHORIZATION_REQUIRED';
    refusalReason = 'Automated security remediation requires explicit owner authorization.';
  } else if (findings.length > 0 && findings.some((f) => f.assignedOwners.length === 0)) {
    refusalCode = 'OWNER_AUTHORIZATION_REQUIRED';
    refusalReason = 'One or more findings have no designated owner in CODEOWNERS; refusing unrouted automated remediation.';
  }

  const remediationAllowed = refusalCode === null;
  const reportDigest = sha256Hex(
    JSON.stringify({
      commitSha: params.commitSha.toLowerCase(),
      securityPolicyDigest: securityPolicy.digest,
      remediationAllowed,
      refusalCode,
      findings,
    }),
  );

  const report: AssuranceIntakeReport = {
    schema: 'agent-os/defensive-assurance/v1',
    defensiveOnly: true,
    commitSha: params.commitSha.toLowerCase(),
    securityPolicy,
    ownerAuthorizationGranted: remediationAllowed,
    remediationAllowed,
    refusalCode,
    refusalReason,
    findings,
    reportDigest,
  };
  if (grant && remediationAllowed) approvedReports.set(report, { grant, snapshot: JSON.stringify(report) });
  return report;
}

/**
 * Verifies remediation of a routed finding ONLY with an independent `aos_verified` regression verdict
 * pinned to exact repaired `testedTreeSha256`.
 */
export function verifyAssuranceRemediation(params: {
  report: AssuranceIntakeReport;
  findingId: string;
  testedTreeSha256: string;
  provenance: 'aos_verified' | 'worker_reported';
  verdict: VerificationVerdict;
}): { ok: true; finding: AssuranceFinding } | { ok: false; code: DefensiveAssuranceRefusalCode; reason: string } {
  const issued = approvedReports.get(params.report);
  if (!params.report.remediationAllowed || !issued || issued.snapshot !== JSON.stringify(params.report) ||
      JSON.stringify(issued.grant) !== JSON.stringify(readOperatorGrant()) ||
      inspectRepositorySecurityPolicy(issued.grant.workspace).digest !== issued.grant.policyDigest ||
      sha256Hex(JSON.stringify(parseCodeownersRules(issued.grant.workspace))) !== issued.grant.ownersDigest) {
    return {
      ok: false,
      code: params.report.refusalCode ?? 'SECURITY_POLICY_REQUIRED',
      reason: params.report.refusalReason ?? 'Remediation is not authorized under current SECURITY.md / owner policy.',
    };
  }
  const finding = params.report.findings.find((f) => f.findingId === params.findingId);
  if (!finding) {
    return {
      ok: false,
      code: 'REMEDIATION_REGRESSION_REQUIRED',
      reason: `Finding "${params.findingId}" not found in intake report.`,
    };
  }
  if (
    params.provenance !== 'aos_verified' ||
    !params.verdict.passed || !params.verdict.required ||
    !matchesIndependentVerification(params.verdict, issued.grant.workspace, issued.grant.regressionContractDigest) ||
    params.verdict.artifactSha256 !== params.testedTreeSha256
  ) {
    return {
      ok: false,
      code: 'REMEDIATION_REGRESSION_REQUIRED',
      reason: 'Remediation closure requires a passing independent aos_verified regression verdict pinned to exact testedTreeSha256.',
    };
  }
  const updated: AssuranceFinding = {
    ...finding,
    status: 'remediated_verified',
    regressionVerdictId: params.verdict.verdictId,
    repairedTreeSha256: params.testedTreeSha256,
  };
  return { ok: true, finding: updated };
}
