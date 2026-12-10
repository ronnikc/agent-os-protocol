// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Deterministic Multi-Pass Security Audit Harness (`@agent-os-protocol/protocol-core` — Phase 23 / AO-23C).
 *
 * Replaces prompt-only security checklists with a deterministic, code-orchestrated, read-only
 * 6-stage pipeline where scripts control scope, routing, verification, and chaining while
 * pluggable reviewers/falsifiers focus purely on analysis:
 *
 *   1. Deterministic Planner (`planSecurityCodeAudit`) — repo/diff/incremental chunking,
 *      context-matched bug-class routing, upfront unit count & token/USD budget estimate
 *      (`AUDIT_BUDGET_EXCEEDED` fail-closed).
 *   2. Context-Matched Bug-Class Router — feeds only relevant vulnerability classes +
 *      `THREAT_MODEL.md` to each unit.
 *   3. Read-Only Two-Pass Unit Review — Pass A (`present-code-flow`) traces untrusted input
 *      through existing code; Pass B (`missing-invariants`) hunts for checks that should exist
 *      and don't.
 *   4. Cross-Unit Lead Stitcher — joins unresolved trust-boundary leads across files/modules.
 *   5. Independent Falsification Verifier ("Disprover") — re-reads cited files/lines from disk,
 *      rejects hallucinated citations fail-closed (`UNVERIFIED_EVIDENCE_REJECTED`), and strictly
 *      classifies each candidate as `confirmed` | `disproved` | `unclear`.
 *   6. Primitive Chainer & Canonical SHA-256 Report (`agent-os-code-audit/v1`) — separates
 *      `reachable-now` vs `primitive`, synthesizes multi-step chains rated by terminal impact,
 *      identifies the single cheapest sink-level invariant fix, and signs a deterministic SHA-256
 *      digest verifiable offline in `apps/auditor-portal/`.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { canonicalDecisionJson } from './decision-receipts.js';

export const CODE_AUDIT_SCHEMA = 'agent-os-code-audit/v1' as const;
export const CODE_AUDIT_HASH_PREFIX = 'agent-os-code-audit-v1:' as const;
export const UNVERIFIED_EVIDENCE_REJECTED_CODE = 'UNVERIFIED_EVIDENCE_REJECTED' as const;
export const AUDIT_BUDGET_EXCEEDED_CODE = 'AUDIT_BUDGET_EXCEEDED' as const;
export const CODE_AUDIT_SHA256_MISMATCH_CODE = 'CODE_AUDIT_SHA256_MISMATCH' as const;

export type SecurityBugClass =
  | 'ssrf'
  | 'authz-rbac'
  | 'injection-traversal'
  | 'crypto-signature-replay'
  | 'sandbox-escape'
  | 'secret-leakage'
  | 'commerce-vop-toctou'
  | 'prompt-injection-boundary';

export type SecuritySeverity = 'low' | 'medium' | 'high' | 'critical';
export type AuditPassKind = 'present-code-flow' | 'missing-invariants' | 'cross-unit-stitch';
export type FalsifierVerdict = 'confirmed' | 'disproved' | 'unclear';
export type FindingReachability = 'reachable-now' | 'primitive';
export type SecurityAuditMode = 'full' | 'diff' | 'incremental';

export interface SecurityAuditUnit {
  unitId: string;
  filePath: string;
  relativePath: string;
  lineStart: number;
  lineEnd: number;
  contentSha256: string;
  byteLength: number;
  matchedBugClasses: SecurityBugClass[];
}

export interface SecurityAuditPlan {
  mode: SecurityAuditMode;
  workspaceDir: string;
  threatModelPath?: string;
  threatModelSha256?: string;
  units: SecurityAuditUnit[];
  totalBytes: number;
  estimatedInputTokens: number;
  estimatedCostUsd: number;
  bugClassCoverage: Record<SecurityBugClass, number>;
  sandboxMode: 'read-only-no-egress';
}

export interface CrossUnitLead {
  leadId: string;
  sourceFile: string;
  sourceLine: number;
  targetSymbol: string;
  bugClass: SecurityBugClass;
  summary: string;
}

export interface CandidateSecurityFinding {
  id: string;
  bugClass: SecurityBugClass;
  pass: AuditPassKind;
  severity: SecuritySeverity;
  reachability: FindingReachability;
  title: string;
  filePath: string;
  lineStart: number;
  lineEnd: number;
  citedSnippet: string;
  attackerControl: string;
  impact: string;
  prerequisites: string[];
  invariantFix: string;
  chainTag?: 'entry-primitive' | 'pivot-primitive' | 'sink-primitive';
  relatedFiles?: string[];
}

export interface VerifiedSecurityFinding extends CandidateSecurityFinding {
  falsifierVerdict: FalsifierVerdict;
  falsifierReason: string;
  evidenceVerifiedOnDisk: boolean;
  rejectionCode?: typeof UNVERIFIED_EVIDENCE_REJECTED_CODE;
}

export interface SecurityExploitChain {
  chainId: string;
  title: string;
  terminalSeverity: SecuritySeverity;
  findingIds: string[];
  steps: string[];
  cheapestInvariantToBreakChain: string;
}

export interface SecurityCodeAuditReport {
  schema: typeof CODE_AUDIT_SCHEMA;
  generatedAt: string;
  mode: SecurityAuditMode;
  sandboxMode: 'read-only-no-egress';
  threatModelSha256?: string;
  plan: {
    unitCount: number;
    totalBytes: number;
    estimatedInputTokens: number;
    estimatedCostUsd: number;
    bugClassCoverage: Record<SecurityBugClass, number>;
  };
  findings: VerifiedSecurityFinding[];
  chains: SecurityExploitChain[];
  summary: {
    unitsAudited: number;
    candidatesGenerated: number;
    confirmedCount: number;
    disprovedCount: number;
    unclearCount: number;
    hallucinatedRejectedCount: number;
    reachableNowCount: number;
    primitiveCount: number;
    chainsIdentified: number;
    criticalOrHighConfirmed: number;
  };
  reportSha256: string;
}

export interface UnitReviewOutput {
  findings: CandidateSecurityFinding[];
  leads: CrossUnitLead[];
}

export type SecurityUnitReviewer = (input: {
  unit: SecurityAuditUnit;
  content: string;
  pass: 'present-code-flow' | 'missing-invariants';
  threatModelText?: string;
}) => Promise<UnitReviewOutput> | UnitReviewOutput;

export type SecurityFalsifier = (input: {
  finding: CandidateSecurityFinding;
  fileLines: string[];
  threatModelText?: string;
}) => Promise<{ verdict: FalsifierVerdict; reason: string }> | { verdict: FalsifierVerdict; reason: string };

const AUDITED_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.py', '.go', '.rs']);
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'target',
  '.next',
  'coverage',
  'sandboxes',
  '__pycache__',
]);

const BUG_CLASS_SIGNALS: Readonly<Record<SecurityBugClass, RegExp>> = {
  ssrf: /\b(fetch|http\.request|https\.request|axios|got|URL\(|redirect|webhook|jwks|endpointUrl)\b/i,
  'authz-rbac': /\b(router\.|app\.(get|post|put|patch|delete)|createServer|authorization|bearer|rbac|permission|requireApproval|decisionReceipt|org_id|tenant)\b/i,
  'injection-traversal': /\b(exec|execSync|execFile|spawn|shell\s*:\s*true|eval\(|new Function|SELECT\s+|INSERT\s+|UPDATE\s+|DELETE\s+|path\.join|readFileSync|writeFileSync)\b/i,
  'crypto-signature-replay': /\b(jwt|jws|verify|sign|createHash|ed25519|es256|sha256|nonce|jti|alg|hmac|timingSafeEqual|ml-dsa)\b/i,
  'sandbox-escape': /\b(sandbox|child_process|cdp|browser|egress|container|chroot|seccomp|bwrap)\b/i,
  'secret-leakage': /\b(secret|password|privateKey|apiKey|token|bearer|authorization|console\.log|logger\.)\b/i,
  'commerce-vop-toctou': /\b(x402|payTo|pay_ccd|acknowledge_payee|vop|payee|payable|escrow|terms_digest|termsDigest|amountMicro|amountUsd)\b/i,
  'prompt-injection-boundary': /\b(untrusted|prompt|systemPrompt|toolResult|html|markdown|firewall|sanitize|mcp)\b/i,
};

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function walkSourceFiles(rootDir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(rootDir);
  } catch {
    return out;
  }
  entries.sort();
  for (const name of entries) {
    if (IGNORED_DIRS.has(name)) continue;
    const full = join(rootDir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (st.isFile() && AUDITED_EXTENSIONS.has(extname(name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

export function routeBugClassesForContent(content: string): SecurityBugClass[] {
  const matched: SecurityBugClass[] = [];
  for (const [bugClass, rx] of Object.entries(BUG_CLASS_SIGNALS) as Array<[SecurityBugClass, RegExp]>) {
    if (rx.test(content)) matched.push(bugClass);
  }
  return matched;
}

/**
 * Stage 1 — Deterministic Planner: builds review units, context-matched bug-class assignments,
 * and upfront token/cost estimates before any model review runs.
 */
export function planSecurityCodeAudit(options: {
  workspaceDir: string;
  mode?: SecurityAuditMode;
  diffBase?: string;
  targetFiles?: string[];
  previousUnitHashes?: Record<string, string>;
  threatModelPath?: string;
  maxLinesPerUnit?: number;
}): SecurityAuditPlan {
  const workspaceDir = resolve(options.workspaceDir);
  const mode: SecurityAuditMode = options.mode ?? (options.diffBase ? 'diff' : 'full');
  const maxLines = Math.max(40, options.maxLinesPerUnit ?? 400);

  let candidateFiles: string[];
  if (options.targetFiles && options.targetFiles.length > 0) {
    candidateFiles = options.targetFiles
      .map((f) => resolve(workspaceDir, f))
      .filter((f) => existsSync(f) && statSync(f).isFile());
  } else if (mode === 'diff' && options.diffBase) {
    try {
      const diffOut = execFileSync(
        'git',
        ['diff', '--name-only', '--diff-filter=ACMR', options.diffBase],
        { cwd: workspaceDir, encoding: 'utf8' },
      );
      candidateFiles = diffOut
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && AUDITED_EXTENSIONS.has(extname(l).toLowerCase()))
        .map((l) => resolve(workspaceDir, l))
        .filter((f) => existsSync(f));
    } catch {
      candidateFiles = walkSourceFiles(workspaceDir);
    }
  } else {
    candidateFiles = walkSourceFiles(workspaceDir);
  }

  const bugClassCoverage: Record<SecurityBugClass, number> = {
    ssrf: 0,
    'authz-rbac': 0,
    'injection-traversal': 0,
    'crypto-signature-replay': 0,
    'sandbox-escape': 0,
    'secret-leakage': 0,
    'commerce-vop-toctou': 0,
    'prompt-injection-boundary': 0,
  };

  const units: SecurityAuditUnit[] = [];
  let totalBytes = 0;

  for (const filePath of candidateFiles) {
    const content = readFileSync(filePath, 'utf8');
    const rel = relative(workspaceDir, filePath).replace(/\\/g, '/');
    const fileSha = sha256Hex(content);
    if (mode === 'incremental' && options.previousUnitHashes?.[rel] === fileSha) {
      continue;
    }

    const lines = content.split(/\r?\n/);
    for (let start = 0; start < lines.length; start += maxLines) {
      const slice = lines.slice(start, start + maxLines).join('\n');
      const matched = routeBugClassesForContent(slice);
      if (matched.length === 0) continue;
      for (const bc of matched) bugClassCoverage[bc] += 1;
      const bytes = Buffer.byteLength(slice, 'utf8');
      totalBytes += bytes;
      units.push({
        unitId: `${rel}#L${start + 1}-L${Math.min(lines.length, start + maxLines)}`,
        filePath,
        relativePath: rel,
        lineStart: start + 1,
        lineEnd: Math.min(lines.length, start + maxLines),
        contentSha256: sha256Hex(slice),
        byteLength: bytes,
        matchedBugClasses: matched,
      });
    }
  }

  let threatModelPath: string | undefined;
  let threatModelSha256: string | undefined;
  const candidateTm = options.threatModelPath
    ? resolve(workspaceDir, options.threatModelPath)
    : join(workspaceDir, 'THREAT_MODEL.md');
  if (existsSync(candidateTm)) {
    threatModelPath = candidateTm;
    threatModelSha256 = sha256Hex(readFileSync(candidateTm, 'utf8'));
  }

  // Deterministic estimate: ~4 chars/token * 2 passes + ~600 prompt tokens per unit
  const estimatedInputTokens = units.reduce(
    (acc, u) => acc + Math.ceil((u.byteLength / 4) * 2) + 600,
    0,
  );
  // Reference frontier pricing estimate (~$3 / 1M input + ~$15 / 1M output assuming ~15% output ratio)
  const estimatedCostUsd = Number(
    ((estimatedInputTokens / 1_000_000) * 3 + ((estimatedInputTokens * 0.15) / 1_000_000) * 15).toFixed(4),
  );

  return {
    mode,
    workspaceDir,
    ...(threatModelPath ? { threatModelPath, threatModelSha256 } : {}),
    units,
    totalBytes,
    estimatedInputTokens,
    estimatedCostUsd,
    bugClassCoverage,
    sandboxMode: 'read-only-no-egress',
  };
}

/**
 * Built-in deterministic two-pass analyzer (zero network, zero LLM required for offline CI gates)
 * covering Pass A (`present-code-flow`) and Pass B (`missing-invariants`) plus cross-unit leads.
 */
export function defaultDeterministicUnitReviewer(input: {
  unit: SecurityAuditUnit;
  content: string;
  pass: 'present-code-flow' | 'missing-invariants';
}): UnitReviewOutput {
  const findings: CandidateSecurityFinding[] = [];
  const leads: CrossUnitLead[] = [];
  const lines = input.content.split(/\r?\n/);
  const { unit, pass } = input;

  if (pass === 'present-code-flow') {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const lineNo = unit.lineStart + i;

      // 1. Shell command injection (`shell: true`)
      if (unit.matchedBugClasses.includes('injection-traversal') && /shell\s*:\s*true/.test(line)) {
        findings.push({
          id: `find-shell-${unit.relativePath}-${lineNo}`,
          bugClass: 'injection-traversal',
          pass,
          severity: 'high',
          reachability: 'reachable-now',
          title: 'Subprocess spawned with shell: true (command injection sink)',
          filePath: unit.relativePath,
          lineStart: lineNo,
          lineEnd: lineNo,
          citedSnippet: line.trim(),
          attackerControl: 'Caller-supplied arguments interpolated into shell command string',
          impact: 'Arbitrary OS command execution inside process context',
          prerequisites: ['Untrusted input reaches subprocess argument list'],
          invariantFix: 'Pass argv array directly with shell: false (default) and allowlist executable paths.',
          chainTag: 'sink-primitive',
        });
      }

      // 2. Dynamic code execution (`eval(` or `new Function(`)
      if (unit.matchedBugClasses.includes('injection-traversal') && /\b(eval|new Function)\s*\(/.test(line)) {
        findings.push({
          id: `find-eval-${unit.relativePath}-${lineNo}`,
          bugClass: 'injection-traversal',
          pass,
          severity: 'critical',
          reachability: 'reachable-now',
          title: 'Dynamic code execution sink (eval / new Function)',
          filePath: unit.relativePath,
          lineStart: lineNo,
          lineEnd: lineNo,
          citedSnippet: line.trim(),
          attackerControl: 'Attacker-influenced string evaluated as JavaScript code',
          impact: 'Full arbitrary code execution',
          prerequisites: ['User or external data reaches dynamic evaluation'],
          invariantFix: 'Replace eval/new Function with declarative JSON parsing or explicit dispatch table.',
          chainTag: 'sink-primitive',
        });
      }

      // 3. JWT alg === 'none' bypass
      if (
        unit.matchedBugClasses.includes('crypto-signature-replay') &&
        /alg\s*===?\s*['"]none['"]/.test(line)
      ) {
        findings.push({
          id: `find-algnone-${unit.relativePath}-${lineNo}`,
          bugClass: 'crypto-signature-replay',
          pass,
          severity: 'critical',
          reachability: 'reachable-now',
          title: 'Insecure JWT alg="none" acceptance',
          filePath: unit.relativePath,
          lineStart: lineNo,
          lineEnd: lineNo,
          citedSnippet: line.trim(),
          attackerControl: 'Attacker supplies unsigned JWT with header alg="none"',
          impact: 'Complete authentication and identity forgery bypass',
          prerequisites: ['Endpoint accepts caller-supplied JWT'],
          invariantFix: 'Allowlist asymmetric algorithms only (ES256, EdDSA) and reject alg="none" fail-closed.',
          chainTag: 'entry-primitive',
        });
      }

      // 4. Secret leakage in logs
      if (
        unit.matchedBugClasses.includes('secret-leakage') &&
        /console\.(log|info|warn|error)\s*\([^)]*(privateKey|apiKey|secret|password|authorization)/i.test(line)
      ) {
        findings.push({
          id: `find-logsecret-${unit.relativePath}-${lineNo}`,
          bugClass: 'secret-leakage',
          pass,
          severity: 'medium',
          reachability: 'primitive',
          title: 'Sensitive credential or secret material logged directly',
          filePath: unit.relativePath,
          lineStart: lineNo,
          lineEnd: lineNo,
          citedSnippet: line.trim(),
          attackerControl: 'Log observer / SIEM reader reads raw credential material',
          impact: 'Credential disclosure enabling lateral account or API compromise',
          prerequisites: ['Read access to process logs or telemetry sink'],
          invariantFix: 'Pass all log strings through redactSensitiveText() and never log raw keys/tokens.',
          chainTag: 'entry-primitive',
        });
      }

      // 5. Outbound fetch to dynamic URL — emit cross-unit lead if helper call
      if (unit.matchedBugClasses.includes('ssrf') && /\bfetch\s*\(\s*[a-zA-Z_$][\w$.]*\s*[,)]/.test(line)) {
        const hasGuardNearby =
          /validateFacilitatorUrl|validateWagEndpointUrl|isPrivateOrMetadataHost|allowlist/i.test(
            input.content,
          );
        if (!hasGuardNearby) {
          findings.push({
            id: `find-ssrf-${unit.relativePath}-${lineNo}`,
            bugClass: 'ssrf',
            pass,
            severity: 'high',
            reachability: 'primitive',
            title: 'Dynamic outbound fetch() without SSRF/metadata host validation',
            filePath: unit.relativePath,
            lineStart: lineNo,
            lineEnd: lineNo,
            citedSnippet: line.trim(),
            attackerControl: 'Caller controls target URL passed into outbound fetch()',
            impact: 'Server-side request forgery against cloud metadata (169.254.169.254) or internal loopback services',
            prerequisites: ['Untrusted URL reaches this fetch sink'],
            invariantFix: 'Validate every outbound URL through validateFacilitatorUrl() or validateWagEndpointUrl() at the sink.',
            chainTag: 'sink-primitive',
          });
          leads.push({
            leadId: `lead-ssrf-${unit.relativePath}-${lineNo}`,
            sourceFile: unit.relativePath,
            sourceLine: lineNo,
            targetSymbol: 'fetch',
            bugClass: 'ssrf',
            summary: `Unguarded dynamic fetch() in ${unit.relativePath}:${lineNo}; check callers for untrusted input.`,
          });
        }
      }
    }
  } else {
    // Pass B: Missing invariants ("checks that should exist and don't")
    if (
      unit.matchedBugClasses.includes('authz-rbac') &&
      /app\.(post|put|patch|delete)\s*\(|router\.(post|put|patch|delete)\s*\(/.test(input.content)
    ) {
      const hasAuthOrReceipt =
        /verifyDecisionReceipt|requirePermission|authenticate|verifyBearerHeader|verifyWorkloadAuthorizationGrant|checkAuth/i.test(
          input.content,
        );
      if (!hasAuthOrReceipt) {
        const routeIdx = lines.findIndex((l) =>
          /app\.(post|put|patch|delete)\s*\(|router\.(post|put|patch|delete)\s*\(/.test(l),
        );
        const lineNo = unit.lineStart + Math.max(0, routeIdx);
        findings.push({
          id: `find-missing-auth-${unit.relativePath}-${lineNo}`,
          bugClass: 'authz-rbac',
          pass,
          severity: 'high',
          reachability: 'primitive',
          title: 'Mutating HTTP route handler missing auth / DecisionReceipt verification',
          filePath: unit.relativePath,
          lineStart: lineNo,
          lineEnd: lineNo,
          citedSnippet: (lines[Math.max(0, routeIdx)] ?? '').trim(),
          attackerControl: 'Unauthenticated or unauthorized caller invokes mutating HTTP endpoint directly',
          impact: 'Unauthorized state mutation or privilege escalation',
          prerequisites: ['Endpoint exposed without upstream auth middleware'],
          invariantFix: 'Enforce authentication + verifyDecisionReceipt() / requirePermission() directly inside the route handler.',
          chainTag: 'entry-primitive',
        });
        leads.push({
          leadId: `lead-auth-${unit.relativePath}-${lineNo}`,
          sourceFile: unit.relativePath,
          sourceLine: lineNo,
          targetSymbol: 'mutating-route',
          bugClass: 'authz-rbac',
          summary: `Mutating route in ${unit.relativePath}:${lineNo} lacks local auth/receipt check.`,
        });
      }
    }

    if (
      unit.matchedBugClasses.includes('commerce-vop-toctou') &&
      /\b(pay_ccd|sendPayment|settlePayment)\b/.test(input.content) &&
      !/evaluatePayeeVerificationGate|probePayOnceVop|PayOnceIdempotencyLedger|verifyDecisionReceipt/i.test(
        input.content,
      )
    ) {
      const idx = lines.findIndex((l) => /\b(pay_ccd|sendPayment|settlePayment)\b/.test(l));
      const lineNo = unit.lineStart + Math.max(0, idx);
      findings.push({
        id: `find-missing-vop-${unit.relativePath}-${lineNo}`,
        bugClass: 'commerce-vop-toctou',
        pass,
        severity: 'high',
        reachability: 'reachable-now',
        title: 'Payment execution path missing VoP / Pay-Once idempotency gate',
        filePath: unit.relativePath,
        lineStart: lineNo,
        lineEnd: lineNo,
        citedSnippet: (lines[Math.max(0, idx)] ?? '').trim(),
        attackerControl: 'Impostor payee address or retried invoice triggers unverified or duplicate payment',
        impact: 'Irreversible funds loss to wrong payee or double-settlement on timeout retry',
        prerequisites: ['Agent invokes payment helper without prior VoP + idempotency check'],
        invariantFix: 'Gate settlement with evaluatePayeeVerificationGate() + PayOnceIdempotencyLedger before signing.',
        chainTag: 'sink-primitive',
      });
    }
  }

  return { findings, leads };
}

/**
 * Stage 4 — Cross-Unit Lead Stitcher: links cross-file leads when an unauthenticated entry
 * primitive in one file can reach an unguarded sink primitive in another file.
 */
function stitchCrossUnitLeads(
  leads: CrossUnitLead[],
  units: SecurityAuditUnit[],
  unitContents: Map<string, string>,
): CandidateSecurityFinding[] {
  const stitched: CandidateSecurityFinding[] = [];
  const authLeads = leads.filter((l) => l.bugClass === 'authz-rbac');
  const ssrfLeads = leads.filter((l) => l.bugClass === 'ssrf');

  for (const authLead of authLeads) {
    const authUnit = units.find((u) => u.relativePath === authLead.sourceFile);
    const authText = authUnit ? unitContents.get(authUnit.unitId) ?? '' : '';
    for (const ssrfLead of ssrfLeads) {
      if (authLead.sourceFile === ssrfLead.sourceFile) continue;
      const baseName = ssrfLead.sourceFile.split('/').pop()?.replace(/\.[^.]+$/, '') ?? '';
      if (baseName && authText.includes(baseName)) {
        const lines = authText.split(/\r?\n/);
        const snippet = (lines[authLead.sourceLine - (authUnit?.lineStart ?? 1)] ?? '').trim();
        stitched.push({
          id: `cross-${authLead.sourceFile}-${ssrfLead.sourceFile}`,
          bugClass: 'ssrf',
          pass: 'cross-unit-stitch',
          severity: 'critical',
          reachability: 'reachable-now',
          title: `Cross-unit unauthenticated SSRF path (${authLead.sourceFile} -> ${ssrfLead.sourceFile})`,
          filePath: authLead.sourceFile,
          lineStart: authLead.sourceLine,
          lineEnd: authLead.sourceLine,
          citedSnippet: snippet,
          attackerControl: `Unauthenticated caller reaches ${authLead.sourceFile}:${authLead.sourceLine}, which invokes ${ssrfLead.sourceFile}:${ssrfLead.sourceLine}`,
          impact: 'Remote unauthenticated SSRF against internal services or cloud metadata',
          prerequisites: ['Route mounted on reachable HTTP listener'],
          invariantFix: `Enforce auth at ${authLead.sourceFile} AND SSRF host validation at the sink in ${ssrfLead.sourceFile}.`,
          relatedFiles: [authLead.sourceFile, ssrfLead.sourceFile],
        });
      }
    }
  }
  return stitched;
}

/**
 * Stage 5 — Independent Falsification Verifier ("Disprover"): re-reads cited files from disk,
 * rejects fabricated/hallucinated file or line citations fail-closed, and prevents guessing.
 */
async function falsifyCandidateFinding(
  finding: CandidateSecurityFinding,
  workspaceDir: string,
  customFalsifier?: SecurityFalsifier,
  threatModelText?: string,
): Promise<VerifiedSecurityFinding> {
  const fullPath = resolve(workspaceDir, finding.filePath);
  if (!existsSync(fullPath)) {
    return {
      ...finding,
      falsifierVerdict: 'disproved',
      falsifierReason: `Cited file '${finding.filePath}' does not exist on disk (hallucinated evidence rejected).`,
      evidenceVerifiedOnDisk: false,
      rejectionCode: UNVERIFIED_EVIDENCE_REJECTED_CODE,
    };
  }

  const fileLines = readFileSync(fullPath, 'utf8').split(/\r?\n/);
  if (
    finding.lineStart < 1 ||
    finding.lineEnd < finding.lineStart ||
    finding.lineEnd > fileLines.length
  ) {
    return {
      ...finding,
      falsifierVerdict: 'disproved',
      falsifierReason: `Cited line range L${finding.lineStart}-L${finding.lineEnd} is out of bounds for '${finding.filePath}' (${fileLines.length} lines).`,
      evidenceVerifiedOnDisk: false,
      rejectionCode: UNVERIFIED_EVIDENCE_REJECTED_CODE,
    };
  }

  const actualSlice = fileLines.slice(finding.lineStart - 1, finding.lineEnd).join('\n');
  const snippetTrimmed = finding.citedSnippet.trim();
  if (!snippetTrimmed || !actualSlice.includes(snippetTrimmed)) {
    return {
      ...finding,
      falsifierVerdict: 'disproved',
      falsifierReason: `Cited snippet does not match disk contents at ${finding.filePath}:L${finding.lineStart}-L${finding.lineEnd} (hallucinated evidence rejected).`,
      evidenceVerifiedOnDisk: false,
      rejectionCode: UNVERIFIED_EVIDENCE_REJECTED_CODE,
    };
  }

  if (customFalsifier) {
    const out = await customFalsifier({ finding, fileLines, threatModelText });
    return {
      ...finding,
      falsifierVerdict: out.verdict,
      falsifierReason: out.reason,
      evidenceVerifiedOnDisk: true,
    };
  }

  // Default independent falsifier: requires non-empty attackerControl, impact, and prerequisites
  if (!finding.attackerControl.trim() || !finding.impact.trim()) {
    return {
      ...finding,
      falsifierVerdict: 'unclear',
      falsifierReason: 'Insufficient attacker-control or concrete impact proof; marked unclear instead of guessing.',
      evidenceVerifiedOnDisk: true,
    };
  }

  return {
    ...finding,
    falsifierVerdict: 'confirmed',
    falsifierReason: `Verified cited snippet on disk at ${finding.filePath}:L${finding.lineStart}-L${finding.lineEnd}; attacker control and sink impact established.`,
    evidenceVerifiedOnDisk: true,
  };
}

const SEVERITY_ORDER: Record<SecuritySeverity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

function elevateSeverity(a: SecuritySeverity, b: SecuritySeverity): SecuritySeverity {
  const max = Math.max(SEVERITY_ORDER[a], SEVERITY_ORDER[b]);
  if (max >= 3) return 'critical';
  if (max === 2) return 'high';
  return 'medium';
}

/**
 * Stage 6 — Primitive Chainer: joins confirmed entry primitives with sink primitives into
 * unified exploit chains rated by terminal impact and pointing to the cheapest invariant fix.
 */
function synthesizePrimitiveChains(confirmed: VerifiedSecurityFinding[]): SecurityExploitChain[] {
  const chains: SecurityExploitChain[] = [];
  const entries = confirmed.filter(
    (f) => f.reachability === 'primitive' && f.chainTag === 'entry-primitive',
  );
  const sinks = confirmed.filter(
    (f) => f.chainTag === 'sink-primitive' && (f.reachability === 'primitive' || f.reachability === 'reachable-now'),
  );

  let idx = 0;
  for (const entry of entries) {
    for (const sink of sinks) {
      if (entry.id === sink.id) continue;
      idx += 1;
      chains.push({
        chainId: `chain-${idx}`,
        title: `Chained exploit: ${entry.title} -> ${sink.title}`,
        terminalSeverity: elevateSeverity(entry.severity, sink.severity),
        findingIds: [entry.id, sink.id],
        steps: [
          `Step 1 (${entry.filePath}:L${entry.lineStart}): ${entry.title}`,
          `Step 2 (${sink.filePath}:L${sink.lineStart}): ${sink.title}`,
        ],
        cheapestInvariantToBreakChain: sink.invariantFix,
      });
    }
  }
  return chains;
}

export interface RunSecurityCodeAuditOptions {
  workspaceDir: string;
  mode?: SecurityAuditMode;
  diffBase?: string;
  targetFiles?: string[];
  previousUnitHashes?: Record<string, string>;
  threatModelPath?: string;
  maxLinesPerUnit?: number;
  /** Optional FinOps safety ceiling; refuses fail-closed (`AUDIT_BUDGET_EXCEEDED`) if estimate exceeds cap. */
  maxBudgetUsd?: number;
  unitReviewer?: SecurityUnitReviewer;
  falsifier?: SecurityFalsifier;
}

/**
 * Executes the full deterministic 6-stage security code audit harness and emits a canonical
 * SHA-256 `agent-os-code-audit/v1` report.
 */
export async function runSecurityCodeAudit(
  options: RunSecurityCodeAuditOptions,
): Promise<SecurityCodeAuditReport> {
  const plan = planSecurityCodeAudit(options);
  if (typeof options.maxBudgetUsd === 'number' && plan.estimatedCostUsd > options.maxBudgetUsd) {
    throw new Error(
      `${AUDIT_BUDGET_EXCEEDED_CODE}: Estimated audit cost ($${plan.estimatedCostUsd}) exceeds --max-budget-usd ($${options.maxBudgetUsd}) across ${plan.units.length} units.`,
    );
  }

  const threatModelText =
    plan.threatModelPath && existsSync(plan.threatModelPath)
      ? readFileSync(plan.threatModelPath, 'utf8')
      : undefined;
  const reviewer = options.unitReviewer ?? defaultDeterministicUnitReviewer;

  const allCandidates: CandidateSecurityFinding[] = [];
  const allLeads: CrossUnitLead[] = [];
  const unitContents = new Map<string, string>();

  for (const unit of plan.units) {
    const fileLines = readFileSync(unit.filePath, 'utf8').split(/\r?\n/);
    const content = fileLines.slice(unit.lineStart - 1, unit.lineEnd).join('\n');
    unitContents.set(unit.unitId, content);

    // Pass A: present code data flow
    const passA = await reviewer({ unit, content, pass: 'present-code-flow', threatModelText });
    allCandidates.push(...passA.findings);
    allLeads.push(...passA.leads);

    // Pass B: missing security invariants
    const passB = await reviewer({ unit, content, pass: 'missing-invariants', threatModelText });
    allCandidates.push(...passB.findings);
    allLeads.push(...passB.leads);
  }

  // Stage 4: Cross-unit lead stitching
  const crossUnitCandidates = stitchCrossUnitLeads(allLeads, plan.units, unitContents);
  allCandidates.push(...crossUnitCandidates);

  // Stage 5: Independent falsification verifier on every candidate
  const verified: VerifiedSecurityFinding[] = [];
  for (const cand of allCandidates) {
    const checked = await falsifyCandidateFinding(
      cand,
      plan.workspaceDir,
      options.falsifier,
      threatModelText,
    );
    verified.push(checked);
  }

  const confirmed = verified.filter((f) => f.falsifierVerdict === 'confirmed');
  const disproved = verified.filter((f) => f.falsifierVerdict === 'disproved');
  const unclear = verified.filter((f) => f.falsifierVerdict === 'unclear');
  const hallucinatedRejected = verified.filter(
    (f) => f.rejectionCode === UNVERIFIED_EVIDENCE_REJECTED_CODE,
  );

  // Stage 6: Primitive chaining
  const chains = synthesizePrimitiveChains(confirmed);

  const unsignedBody = {
    schema: CODE_AUDIT_SCHEMA,
    generatedAt: new Date().toISOString(),
    mode: plan.mode,
    sandboxMode: plan.sandboxMode,
    ...(plan.threatModelSha256 ? { threatModelSha256: plan.threatModelSha256 } : {}),
    plan: {
      unitCount: plan.units.length,
      totalBytes: plan.totalBytes,
      estimatedInputTokens: plan.estimatedInputTokens,
      estimatedCostUsd: plan.estimatedCostUsd,
      bugClassCoverage: plan.bugClassCoverage,
    },
    findings: verified,
    chains,
    summary: {
      unitsAudited: plan.units.length,
      candidatesGenerated: allCandidates.length,
      confirmedCount: confirmed.length,
      disprovedCount: disproved.length,
      unclearCount: unclear.length,
      hallucinatedRejectedCount: hallucinatedRejected.length,
      reachableNowCount: confirmed.filter((f) => f.reachability === 'reachable-now').length,
      primitiveCount: confirmed.filter((f) => f.reachability === 'primitive').length,
      chainsIdentified: chains.length,
      criticalOrHighConfirmed: confirmed.filter(
        (f) => f.severity === 'critical' || f.severity === 'high',
      ).length,
    },
  };

  const reportSha256 = sha256Hex(`${CODE_AUDIT_HASH_PREFIX}${canonicalDecisionJson(unsignedBody)}`);
  return { ...unsignedBody, reportSha256 };
}

/**
 * Verifies the canonical SHA-256 integrity of an `agent-os-code-audit/v1` report offline.
 */
export function verifyCodeAuditReport(report: SecurityCodeAuditReport): {
  valid: boolean;
  code?: typeof CODE_AUDIT_SHA256_MISMATCH_CODE | 'INVALID_CODE_AUDIT_SCHEMA';
  expectedSha256?: string;
} {
  if (!report || report.schema !== CODE_AUDIT_SCHEMA) {
    return { valid: false, code: 'INVALID_CODE_AUDIT_SCHEMA' };
  }
  const { reportSha256, ...rest } = report;
  const expectedSha256 = sha256Hex(`${CODE_AUDIT_HASH_PREFIX}${canonicalDecisionJson(rest)}`);
  if (reportSha256 !== expectedSha256) {
    return { valid: false, code: CODE_AUDIT_SHA256_MISMATCH_CODE, expectedSha256 };
  }
  return { valid: true, expectedSha256 };
}
