// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Continuous Defensive Red/Blue Preset (`continuous-red-blue-defense`,
 * Phase 37 / Sprint 37.4.0 / AO-37D).
 *
 * A real Loop Mode preset (run through `LoopOrchestrator`) that performs authorized, defensive,
 * read-only checks against targets inside the active workspace:
 * - `cbom-inventory` — cryptographic inventory via `scanWorkspaceForCbom`
 *   (`@agent-os-protocol/pq-crypto`, R-43 reuse);
 * - `soc-policy` — detection-as-code validation of Sigma / Elastic rules via
 *   `validateDetectionRule` + IOC extraction (`soc-triage-and-dac.ts`, R-43 reuse);
 * - `regression-suite` — `node --test` inside a bubblewrap sandbox with NO network and the
 *   workspace mounted READ-ONLY. When no such sandbox is available the check reports
 *   `unavailable` — it never falls back to running on the host.
 *
 * Targets must resolve (realpath) inside the workspace; `..` escapes are refused, external URLs
 * are refused unless explicitly listed in a human-approved authorized-target list (and even then
 * they are reported `unavailable`, because checks run without network).
 *
 * Budget: checks are metered by ACTUAL work units (files scanned, rule files validated, sandbox
 * seconds) at published unit prices; the reported spend is units × price, never an estimate. A cap
 * below `RED_BLUE_MIN_BUDGET_USD` is refused (`RED_BLUE_BUDGET_TOO_LOW`). Checks that cannot run
 * for lack of budget are reported `budget_exhausted`. Findings come only from the scanners —
 * nothing is fabricated. Every proposal starts `pending_review`, is never auto-applied, and is
 * only eligible for training after human approval AND the distillation eligibility rules (AC2).
 */

import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { LoopSpec } from '@agent-os-protocol/protocol-core';
import {
  buildZeroCredentialChildEnv,
  extractAndDefangIocs,
  listWorkspaceSecretPaths,
  redactSensitiveText,
  validateDetectionRule,
} from '@agent-os-protocol/protocol-core';
import { scanWorkspaceForCbom, type CbomFinding } from '@agent-os-protocol/pq-crypto';
import { runBoundedProcess } from './formal-invariant-verifier.js';
import { LoopOrchestrator, type CriterionResult, type LoopStatus } from './orchestrator.js';

export const CONTINUOUS_RED_BLUE_PRESET_ID = 'continuous-red-blue-defense' as const;
export const RED_BLUE_MIN_BUDGET_USD = 0.01;
export const RED_BLUE_MAX_BUDGET_USD = 100;
export const RED_BLUE_BUDGET_TOO_LOW_CODE = 'RED_BLUE_BUDGET_TOO_LOW' as const;
export const RED_BLUE_TARGET_UNAUTHORIZED_CODE = 'RED_BLUE_TARGET_UNAUTHORIZED' as const;
export const RED_BLUE_INVALID_REQUEST_CODE = 'RED_BLUE_INVALID_REQUEST' as const;
export const RED_BLUE_REVIEW_CONFLICT_CODE = 'RED_BLUE_REVIEW_CONFLICT' as const;

/** Local compute metering (USD-equivalent per actual work unit). */
export const RED_BLUE_WORK_UNIT_PRICES = {
  cbomFile: 0.0001,
  socRuleFile: 0.0002,
  regressionSecond: 0.001,
} as const;

const MAX_FINDINGS_PER_CHECK = 200;
const MAX_TARGETS = 20;
const SOC_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.agent-os', '.next', 'coverage']);
const REGRESSION_MAX_SECONDS = 120;

export class RedBlueError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
    this.name = 'RedBlueError';
  }
}

export type RedBlueCheckKind = 'cbom-inventory' | 'soc-policy' | 'regression-suite';

export interface RedBlueTargetCheck {
  id: string;
  kind: RedBlueCheckKind;
  target: string;
}

export interface AuthorizedExternalTarget {
  target: string;
  approvedBy: string;
  approvedAt: string;
}

export type RedBlueReviewState = 'pending_review' | 'approved' | 'rejected';

export interface RedBlueFinding {
  findingId: string;
  sweepId: string;
  checkId: string;
  kind: RedBlueCheckKind;
  severity: 'low' | 'medium' | 'high' | 'critical';
  summary: string;
  location?: string;
  ruleId?: string;
  proposedPatch?: string;
  humanReviewRequired: true;
  autoApplied: false;
  reviewState: RedBlueReviewState;
  reviewedBy?: string;
  reviewedAt?: string;
  reviewNote?: string;
  /** True only after human approval AND the distillation eligibility rules allow it. */
  eligibleForTrainingReuse: boolean;
  trainingEligibilityReasons?: string[];
}

export type RedBlueCheckStatus = 'completed' | 'skipped' | 'unavailable' | 'budget_exhausted';

export interface RedBlueCheckReport {
  checkId: string;
  kind: RedBlueCheckKind;
  target: string;
  status: RedBlueCheckStatus;
  detail: string;
  workUnits: number;
  spendUsd: number;
  itemsChecked: number;
  findingsCount: number;
  findingsTruncated: boolean;
  /** Tool that produced the findings (provider/model used for training-eligibility lookups). */
  tool: string;
}

export interface RedBlueSweepResult {
  sweepId: string;
  preset: typeof CONTINUOUS_RED_BLUE_PRESET_ID;
  workspaceDir: string;
  budgetCapUsd: number;
  /** Actual metered spend (Σ work units × unit price). */
  spendUsd: number;
  /** @deprecated alias of `spendUsd` (kept for API compatibility). */
  estimatedSpendUsd: number;
  checks: RedBlueCheckReport[];
  skippedTargets: Array<{ checkId: string; target: string; reason: string }>;
  findings: RedBlueFinding[];
  humanReviewRequired: true;
  loopStatus: LoopStatus;
  loopEvents: number;
  startedAt: string;
  finishedAt: string;
}

export interface RunRedBlueSweepInput {
  workspaceDir: string;
  targets: readonly RedBlueTargetCheck[];
  budgetCapUsd: number;
  /** Human-approved external targets (still reported `unavailable`: checks run without network). */
  authorizedExternalTargets?: readonly AuthorizedExternalTarget[];
  /** Injectable sandbox driver for `regression-suite` (tests); default: bubblewrap on Linux. */
  regressionSandbox?: RegressionSandboxDriver;
}

export interface RegressionSandboxDriver {
  /** Human-readable reason when the driver cannot provide a no-network read-only sandbox. */
  available(): Promise<{ ok: true } | { ok: false; reason: string }>;
  run(params: { workspaceReal: string; relTarget: string; timeoutMs: number }): Promise<{
    exitCode: number | null;
    timedOut: boolean;
    output: string;
    setupFailed?: boolean;
  }>;
}

// ── Target authorization ────────────────────────────────────────────────────

const URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

function within(baseReal: string, candReal: string): boolean {
  const ci = process.platform === 'win32' || process.platform === 'darwin';
  const b = ci ? baseReal.toLowerCase() : baseReal;
  const c = ci ? candReal.toLowerCase() : candReal;
  if (c === b) return true;
  return c.startsWith(b.endsWith(sep) ? b : b + sep);
}

export type ResolvedRedBlueTarget =
  | { kind: 'path'; real: string; rel: string; isDir: boolean }
  | { kind: 'missing'; reason: string }
  | { kind: 'external'; url: string };

/**
 * Resolves a target inside the workspace. Throws `RED_BLUE_TARGET_UNAUTHORIZED` (403) for escapes
 * and unlisted external URLs; returns `missing` for paths that do not exist (reported as skipped).
 */
export function resolveRedBlueTarget(
  workspaceReal: string,
  target: string,
  authorizedExternal: readonly AuthorizedExternalTarget[] = [],
): ResolvedRedBlueTarget {
  if (typeof target !== 'string' || !target.trim() || target.length > 1024 || target.includes('\0')) {
    throw new RedBlueError(RED_BLUE_INVALID_REQUEST_CODE, 'Each target must be a non-empty path of at most 1024 characters.');
  }
  const t = target.trim();
  if (URL_RE.test(t) || t.startsWith('//')) {
    const ok = authorizedExternal.find((a) => a.target === t && typeof a.approvedBy === 'string' && a.approvedBy.trim());
    if (!ok) {
      throw new RedBlueError(
        RED_BLUE_TARGET_UNAUTHORIZED_CODE,
        `External target '${t.slice(0, 120)}' is not in the human-approved authorized-target list.`,
        403,
      );
    }
    return { kind: 'external', url: t };
  }
  if (t.split(/[\\/]+/).includes('..')) {
    throw new RedBlueError(RED_BLUE_TARGET_UNAUTHORIZED_CODE, `Target '${t.slice(0, 120)}' escapes the workspace ('..').`, 403);
  }
  const abs = isAbsolute(t) ? resolve(t) : resolve(workspaceReal, t);
  if (!existsSync(abs)) {
    // Lexical containment first, so a missing outside path is still refused as unauthorized.
    if (!within(workspaceReal, abs)) {
      throw new RedBlueError(RED_BLUE_TARGET_UNAUTHORIZED_CODE, `Target '${t.slice(0, 120)}' is outside the active workspace.`, 403);
    }
    return { kind: 'missing', reason: 'target_not_found' };
  }
  const real = realpathSync(abs);
  if (!within(workspaceReal, real)) {
    throw new RedBlueError(RED_BLUE_TARGET_UNAUTHORIZED_CODE, `Target '${t.slice(0, 120)}' resolves outside the active workspace.`, 403);
  }
  const rel = relative(workspaceReal, real).split(sep).join('/') || '.';
  return { kind: 'path', real, rel, isDir: statSync(real).isDirectory() };
}

/** Validates a sweep request (shape, budget, targets) without running anything. */
export function validateRedBlueSweepInput(input: RunRedBlueSweepInput): { workspaceReal: string; resolved: ResolvedRedBlueTarget[] } {
  if (typeof input.workspaceDir !== 'string' || !input.workspaceDir.trim()) {
    throw new RedBlueError(RED_BLUE_INVALID_REQUEST_CODE, 'workspaceDir is required.');
  }
  if (typeof input.budgetCapUsd !== 'number' || !Number.isFinite(input.budgetCapUsd) || input.budgetCapUsd <= 0) {
    throw new RedBlueError(RED_BLUE_INVALID_REQUEST_CODE, 'budgetCapUsd must be a positive finite number.');
  }
  if (input.budgetCapUsd < RED_BLUE_MIN_BUDGET_USD) {
    throw new RedBlueError(RED_BLUE_BUDGET_TOO_LOW_CODE, `budgetCapUsd must be at least $${RED_BLUE_MIN_BUDGET_USD} to run any check.`);
  }
  if (input.budgetCapUsd > RED_BLUE_MAX_BUDGET_USD) {
    throw new RedBlueError(RED_BLUE_INVALID_REQUEST_CODE, `budgetCapUsd must be at most $${RED_BLUE_MAX_BUDGET_USD}.`);
  }
  if (!Array.isArray(input.targets) || input.targets.length === 0 || input.targets.length > MAX_TARGETS) {
    throw new RedBlueError(RED_BLUE_INVALID_REQUEST_CODE, `targets must contain 1..${MAX_TARGETS} authorized checks.`);
  }
  let workspaceReal: string;
  try {
    workspaceReal = realpathSync(resolve(input.workspaceDir));
    if (!statSync(workspaceReal).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new RedBlueError(RED_BLUE_INVALID_REQUEST_CODE, 'workspaceDir must be an existing directory.');
  }
  if (dirname(workspaceReal) === workspaceReal) {
    throw new RedBlueError(RED_BLUE_TARGET_UNAUTHORIZED_CODE, 'workspaceDir must be a project workspace, not the filesystem root.', 403);
  }
  const ids = new Set<string>();
  const resolved = input.targets.map((t) => {
    if (!t || typeof t !== 'object' || typeof t.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(t.id)) {
      throw new RedBlueError(RED_BLUE_INVALID_REQUEST_CODE, 'Each target needs an id slug.');
    }
    if (ids.has(t.id)) throw new RedBlueError(RED_BLUE_INVALID_REQUEST_CODE, `Duplicate target id '${t.id}'.`);
    ids.add(t.id);
    if (t.kind !== 'cbom-inventory' && t.kind !== 'soc-policy' && t.kind !== 'regression-suite') {
      throw new RedBlueError(RED_BLUE_INVALID_REQUEST_CODE, 'kind must be cbom-inventory, soc-policy or regression-suite.');
    }
    return resolveRedBlueTarget(workspaceReal, t.target, input.authorizedExternalTargets ?? []);
  });
  return { workspaceReal, resolved };
}

// ── Checks ──────────────────────────────────────────────────────────────────

interface RawFinding {
  severity: RedBlueFinding['severity'];
  summary: string;
  location?: string;
  ruleId?: string;
  proposedPatch?: string;
}

interface CheckOutcome {
  status: RedBlueCheckStatus;
  detail: string;
  workUnits: number;
  unitPrice: number;
  itemsChecked: number;
  findings: RawFinding[];
  tool: string;
}

function cbomSeverity(f: CbomFinding): RedBlueFinding['severity'] | null {
  if (f.quantumRisk === 'quantum-safe') return null;
  return f.quantumRisk;
}

function runCbomCheck(target: { real: string; rel: string; isDir: boolean }, remainingUsd: number): CheckOutcome {
  const unitPrice = RED_BLUE_WORK_UNIT_PRICES.cbomFile;
  const tool = 'cbom-scanner';
  if (!target.isDir) return { status: 'skipped', detail: 'cbom-inventory targets must be directories.', workUnits: 0, unitPrice, itemsChecked: 0, findings: [], tool };
  const maxFiles = Math.floor(remainingUsd / unitPrice + 1e-9);
  if (maxFiles < 1) return { status: 'budget_exhausted', detail: 'No budget left for a single file.', workUnits: 0, unitPrice, itemsChecked: 0, findings: [], tool };
  const res = scanWorkspaceForCbom({ rootDir: target.real, maxFiles, includeTimestamp: '1970-01-01T00:00:00.000Z' });
  const units = res.summary.filesScanned;
  const findings: RawFinding[] = [];
  for (const f of res.findings) {
    const sev = cbomSeverity(f);
    if (!sev) continue;
    const loc = `${target.rel === '.' ? '' : `${target.rel}/`}${f.file}:${f.line}`;
    findings.push({
      severity: sev,
      summary: `${f.algorithm} (${f.primitive}, NIST QSL ${f.nistQuantumSecurityLevel}, HNDL exposure ${f.hndlExposure}) in ${f.category}.`,
      location: loc,
      ruleId: f.ruleId,
      proposedPatch: `Plan a migration of ${f.algorithm} at ${loc} to ${f.nistReplacement} (hybrid first); review before changing any code.`,
    });
  }
  const truncatedByBudget = units >= maxFiles;
  return {
    status: truncatedByBudget ? 'budget_exhausted' : 'completed',
    detail: truncatedByBudget
      ? `Scanned ${units} file(s) before the budget ran out; coverage is partial.`
      : `Scanned ${units} file(s), skipped ${res.summary.filesSkipped}; quantum readiness ${res.summary.quantumReadinessScore}. Read-only, in-process, no network.`,
    workUnits: units,
    unitPrice,
    itemsChecked: units,
    findings,
    tool,
  };
}

function walkRuleFiles(root: string, limit: number): { files: string[]; hitLimit: boolean } {
  const files: string[] = [];
  let hitLimit = false;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (!SOC_SKIP_DIRS.has(e.name)) stack.push(full);
        continue;
      }
      if (!e.isFile()) continue;
      const ext = extname(e.name).toLowerCase();
      if (ext !== '.json' && ext !== '.yml' && ext !== '.yaml') continue;
      if (files.length >= limit) {
        hitLimit = true;
        return { files, hitLimit };
      }
      files.push(full);
    }
  }
  return { files, hitLimit };
}

function runSocCheck(target: { real: string; rel: string; isDir: boolean }, workspaceReal: string, remainingUsd: number): CheckOutcome {
  const unitPrice = RED_BLUE_WORK_UNIT_PRICES.socRuleFile;
  const tool = 'soc-dac-validator';
  const maxFiles = Math.floor(remainingUsd / unitPrice + 1e-9);
  if (maxFiles < 1) return { status: 'budget_exhausted', detail: 'No budget left for a single rule file.', workUnits: 0, unitPrice, itemsChecked: 0, findings: [], tool };
  const candidates = target.isDir ? walkRuleFiles(target.real, maxFiles) : { files: [target.real], hitLimit: false };
  const findings: RawFinding[] = [];
  let rules = 0;
  let units = 0;
  for (const file of candidates.files) {
    let content = '';
    try {
      if (lstatSync(file).size > 512 * 1024) continue;
      content = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    units++;
    const ext = extname(file).toLowerCase();
    let format: 'elastic-json' | 'sigma-yaml' | null = null;
    if (ext === '.json' && /"(rule_id|query)"\s*:/.test(content) && /"(severity|risk_score)"\s*:/.test(content)) format = 'elastic-json';
    if ((ext === '.yml' || ext === '.yaml') && /^\s*logsource:\s*$/m.test(content) && /^\s*detection:\s*$/m.test(content)) format = 'sigma-yaml';
    if (!format) continue;
    rules++;
    const rel = relative(workspaceReal, file).split(sep).join('/');
    const v = validateDetectionRule(content, format);
    for (const err of v.errors) {
      findings.push({
        severity: 'medium',
        summary: `Detection rule ${v.ruleId ?? rel} is invalid: ${err}`,
        location: rel,
        ...(v.ruleId ? { ruleId: v.ruleId } : {}),
        proposedPatch: `Fix the ${format} rule so it validates (${err}).`,
      });
    }
    for (const w of v.warnings) {
      findings.push({ severity: 'low', summary: `Detection rule ${v.ruleId ?? rel}: ${w}`, location: rel, ...(v.ruleId ? { ruleId: v.ruleId } : {}) });
    }
    const iocs = extractAndDefangIocs(content);
    const publicIps = iocs.ipv4.filter((i) => i.scope === 'public');
    if (publicIps.length > 0) {
      findings.push({
        severity: 'low',
        summary: `Detection rule ${v.ruleId ?? rel} hard-codes ${publicIps.length} public IP indicator(s) (${publicIps.slice(0, 3).map((i) => i.defanged).join(', ')}); consider a maintained indicator list.`,
        location: rel,
      });
    }
  }
  const status: RedBlueCheckStatus = candidates.hitLimit ? 'budget_exhausted' : 'completed';
  return {
    status,
    detail:
      rules === 0
        ? `No Sigma / Elastic detection-as-code rules found in ${units} candidate file(s); nothing to validate.`
        : `Validated ${rules} detection rule(s) in ${units} candidate file(s)${candidates.hitLimit ? ' before the budget ran out' : ''}. Read-only, in-process, no network.`,
    workUnits: units,
    unitPrice,
    itemsChecked: rules,
    findings,
    tool,
  };
}

/** Linux bubblewrap driver: `--unshare-net`, workspace read-only, tmpfs /tmp, secrets masked. */
export function createBwrapRegressionSandbox(opts: { bwrapBin?: string; nodeBin?: string } = {}): RegressionSandboxDriver {
  const bwrap = opts.bwrapBin ?? 'bwrap';
  const nodeBin = opts.nodeBin ?? process.execPath;
  return {
    async available() {
      if (process.platform !== 'linux') {
        return { ok: false, reason: `No read-only, network-isolated sandbox driver is available on ${process.platform}.` };
      }
      const probe = await runBoundedProcess({ command: bwrap, args: ['--version'], timeoutMs: 3000, killGraceMs: 200 });
      if (probe.spawnErrorCode || probe.exitCode !== 0) return { ok: false, reason: 'bubblewrap (bwrap) is not installed.' };
      return { ok: true };
    },
    async run({ workspaceReal, relTarget, timeoutMs }) {
      const args: string[] = ['--die-with-parent', '--unshare-pid', '--unshare-net', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
      const bound: string[] = [];
      for (const d of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/alternatives', '/etc/ssl']) {
        if (existsSync(d)) {
          args.push('--ro-bind', d, d);
          bound.push(d);
        }
      }
      const nodeDir = dirname(realpathSync(nodeBin));
      if (!bound.some((d) => nodeDir === d || nodeDir.startsWith(`${d}/`))) args.push('--ro-bind', nodeDir, nodeDir);
      args.push('--ro-bind', workspaceReal, '/workspace');
      for (const secret of listWorkspaceSecretPaths(workspaceReal)) {
        const inSandbox = `/workspace/${relative(workspaceReal, secret.path).split(sep).join('/')}`;
        if (secret.kind === 'dir') args.push('--tmpfs', inSandbox);
        else args.push('--ro-bind', '/dev/null', inSandbox);
      }
      args.push('--chdir', '/workspace', '--setenv', 'HOME', '/tmp', '--', realpathSync(nodeBin), '--test', relTarget);
      const env = buildZeroCredentialChildEnv(process.env).env;
      const res = await runBoundedProcess({ command: bwrap, args, timeoutMs, env, killGraceMs: 500, maxOutputBytes: 256 * 1024 });
      const output = `${res.stdout}\n${res.stderr}`;
      const setupFailed = !!res.spawnErrorCode || (res.exitCode !== 0 && /^bwrap:/m.test(res.stderr));
      return { exitCode: res.exitCode, timedOut: res.timedOut, output, setupFailed };
    },
  };
}

async function runRegressionCheck(
  target: { real: string; rel: string; isDir: boolean },
  workspaceReal: string,
  remainingUsd: number,
  driver: RegressionSandboxDriver,
): Promise<CheckOutcome> {
  const unitPrice = RED_BLUE_WORK_UNIT_PRICES.regressionSecond;
  const tool = 'node-test-sandboxed';
  const seconds = Math.min(REGRESSION_MAX_SECONDS, Math.floor(remainingUsd / unitPrice + 1e-9));
  if (seconds < 1) return { status: 'budget_exhausted', detail: 'No budget left for one sandbox second.', workUnits: 0, unitPrice, itemsChecked: 0, findings: [], tool };
  const avail = await driver.available();
  if (!avail.ok) return { status: 'unavailable', detail: `${avail.reason} The suite was NOT run on the host.`, workUnits: 0, unitPrice, itemsChecked: 0, findings: [], tool };
  const relTarget = target.isDir ? `${target.rel === '.' ? '' : `${target.rel}/`}**/*.test.{js,mjs,cjs}` : target.rel;
  const started = Date.now();
  const res = await driver.run({ workspaceReal, relTarget, timeoutMs: seconds * 1000 });
  const units = Math.max(1, Math.ceil((Date.now() - started) / 1000));
  if (res.setupFailed) {
    return { status: 'unavailable', detail: 'The sandbox could not be set up on this host; the suite was NOT run on the host.', workUnits: units, unitPrice, itemsChecked: 0, findings: [], tool };
  }
  const tail = redactSensitiveText(res.output.split(/\r?\n/).filter((l) => l.trim()).slice(-8).join(' | ')).text.slice(0, 600);
  const findings: RawFinding[] = [];
  if (res.timedOut) {
    findings.push({ severity: 'medium', summary: `Regression suite ${target.rel} did not finish within ${seconds}s (budget-bounded).`, location: target.rel });
  } else if (res.exitCode !== 0) {
    findings.push({
      severity: 'high',
      summary: `Regression suite ${target.rel} failed (exit ${String(res.exitCode)}) in the no-network read-only sandbox: ${tail}`,
      location: target.rel,
      proposedPatch: 'Investigate the failing regression test before merging further changes; no fix is applied automatically.',
    });
  }
  return {
    status: res.timedOut ? 'budget_exhausted' : 'completed',
    detail: res.timedOut ? `Timed out after ${seconds}s.` : `node --test exited ${String(res.exitCode)} under bubblewrap (no network, read-only workspace).`,
    workUnits: units,
    unitPrice,
    itemsChecked: 1,
    findings,
    tool,
  };
}

// ── Loop preset ─────────────────────────────────────────────────────────────

/** LoopSpec for the preset: one gate per target + a human security review; never unattended. */
export function continuousRedBlueDefenseLoop(over: Partial<LoopSpec> & { targets?: readonly RedBlueTargetCheck[]; budgetCapUsd?: number } = {}): LoopSpec {
  const { targets, budgetCapUsd, ...rest } = over;
  const t = targets && targets.length ? targets : [{ id: 'cbom-root', kind: 'cbom-inventory' as const, target: '.' }];
  return {
    goal: 'Continuous defensive review: authorized inventory, SOC policy and isolated regression checks with human-reviewed proposals',
    exitCriteria: [
      ...t.map((x) => ({ type: 'gate' as const, skill: `red-blue/${x.kind}:${x.id}` })),
      { type: 'review' as const, approver: 'security-human-reviewer' },
    ],
    maxIterations: 1,
    budget: { costUSD: budgetCapUsd ?? 0.25, wallClockMin: 15 },
    strategy: 'review-driven',
    approvalCheckpoints: ['commit', 'merge', 'deploy', 'scope-change'],
    unattended: false,
    onConverge: 'stop',
    onExhaust: 'escalate-to-human',
    ...rest,
  };
}

/** Runs the preset through `LoopOrchestrator` (no autonomous fixes; proposals await humans). */
export async function runDefensiveRedBlueSweep(input: RunRedBlueSweepInput): Promise<RedBlueSweepResult> {
  const { workspaceReal, resolved } = validateRedBlueSweepInput(input);
  const sweepId = `rbs_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const startedAt = new Date().toISOString();
  const driver = input.regressionSandbox ?? createBwrapRegressionSandbox();
  const spec = continuousRedBlueDefenseLoop({ targets: input.targets, budgetCapUsd: input.budgetCapUsd });

  let ran = false;
  let spendUsd = 0;
  const checks: RedBlueCheckReport[] = [];
  const skippedTargets: RedBlueSweepResult['skippedTargets'] = [];
  const findings: RedBlueFinding[] = [];
  let criteria: CriterionResult[] = [];

  const executeAll = async (): Promise<void> => {
    for (let i = 0; i < input.targets.length; i++) {
      const t = input.targets[i];
      const r = resolved[i];
      const remaining = Math.max(0, Number((input.budgetCapUsd - spendUsd).toFixed(6)));
      let outcome: CheckOutcome;
      if (r.kind === 'missing') {
        outcome = { status: 'skipped', detail: 'Target does not exist in the workspace.', workUnits: 0, unitPrice: 0, itemsChecked: 0, findings: [], tool: 'none' };
        skippedTargets.push({ checkId: t.id, target: t.target, reason: r.reason });
      } else if (r.kind === 'external') {
        outcome = {
          status: 'unavailable',
          detail: 'External targets cannot be checked: checks run without network access.',
          workUnits: 0,
          unitPrice: 0,
          itemsChecked: 0,
          findings: [],
          tool: 'none',
        };
        skippedTargets.push({ checkId: t.id, target: t.target, reason: 'external_target_unavailable' });
      } else if (t.kind === 'cbom-inventory') {
        outcome = runCbomCheck(r, remaining);
      } else if (t.kind === 'soc-policy') {
        outcome = runSocCheck(r, workspaceReal, remaining);
      } else {
        outcome = await runRegressionCheck(r, workspaceReal, remaining, driver);
      }
      const cost = Number((outcome.workUnits * outcome.unitPrice).toFixed(6));
      spendUsd = Number((spendUsd + cost).toFixed(6));
      if (outcome.status === 'budget_exhausted' && outcome.workUnits === 0) {
        skippedTargets.push({ checkId: t.id, target: t.target, reason: 'budget_exhausted' });
      }
      const kept = outcome.findings.slice(0, MAX_FINDINGS_PER_CHECK);
      for (const f of kept) {
        findings.push({
          findingId: `rbf_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
          sweepId,
          checkId: t.id,
          kind: t.kind,
          severity: f.severity,
          summary: f.summary,
          ...(f.location ? { location: f.location } : {}),
          ...(f.ruleId ? { ruleId: f.ruleId } : {}),
          ...(f.proposedPatch ? { proposedPatch: f.proposedPatch } : {}),
          humanReviewRequired: true,
          autoApplied: false,
          reviewState: 'pending_review',
          eligibleForTrainingReuse: false,
        });
      }
      checks.push({
        checkId: t.id,
        kind: t.kind,
        target: t.target,
        status: outcome.status,
        detail: outcome.detail,
        workUnits: outcome.workUnits,
        spendUsd: cost,
        itemsChecked: outcome.itemsChecked,
        findingsCount: outcome.findings.length,
        findingsTruncated: outcome.findings.length > kept.length,
        tool: outcome.tool,
      });
    }
    criteria = [
      ...input.targets.map((t, i) => {
        const c = checks[i];
        const serious = findings.some((f) => f.checkId === t.id && (f.severity === 'high' || f.severity === 'critical'));
        return {
          criterion: spec.exitCriteria[i],
          passed: c.status === 'completed' && !serious,
          detail: `${c.status}: ${c.findingsCount} finding(s)`,
        };
      }),
      {
        criterion: spec.exitCriteria[spec.exitCriteria.length - 1],
        passed: findings.length === 0,
        detail: findings.length ? `${findings.length} finding(s) await human review` : 'nothing to review',
      },
    ];
  };

  const orchestrator = new LoopOrchestrator({
    evaluate: async () => {
      if (!ran) {
        ran = true;
        await executeAll();
      }
      return criteria.map((c) => ({ ...c }));
    },
    // No autonomous remediation: proposals wait for a human. Report the metered spend once.
    delegate: () => ({
      costUSD: spendUsd,
      summary: `${findings.length} proposal(s) queued for human review; nothing applied.`,
      requestedActions: findings.some((f) => f.proposedPatch) ? ['scope-change'] : [],
    }),
    approveCheckpoint: () => false,
  });
  const loop = await orchestrator.run(spec, { stallWindow: 1 });

  return {
    sweepId,
    preset: CONTINUOUS_RED_BLUE_PRESET_ID,
    workspaceDir: workspaceReal,
    budgetCapUsd: input.budgetCapUsd,
    spendUsd,
    estimatedSpendUsd: spendUsd,
    checks,
    skippedTargets,
    findings,
    humanReviewRequired: true,
    loopStatus: loop.status,
    loopEvents: loop.events.length,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}

/**
 * Human review state machine: `pending_review` → `approved` | `rejected` (terminal). Approval never
 * applies anything. Training eligibility is evaluated only on approval, by the caller-provided
 * distillation rules (AC2); a rejected finding is never eligible.
 */
export function reviewRedBlueFinding(
  finding: RedBlueFinding,
  review: { decision: 'approve' | 'reject'; reviewer: string; note?: string },
  assessTrainingEligibility?: (finding: RedBlueFinding) => { eligible: boolean; reasons: string[] },
): RedBlueFinding {
  if (review.decision !== 'approve' && review.decision !== 'reject') {
    throw new RedBlueError(RED_BLUE_INVALID_REQUEST_CODE, 'decision must be approve or reject.');
  }
  if (typeof review.reviewer !== 'string' || !review.reviewer.trim()) {
    throw new RedBlueError(RED_BLUE_INVALID_REQUEST_CODE, 'reviewer is required.');
  }
  if (finding.reviewState !== 'pending_review') {
    throw new RedBlueError(RED_BLUE_REVIEW_CONFLICT_CODE, `Finding is already ${finding.reviewState}.`, 409);
  }
  const next: RedBlueFinding = {
    ...finding,
    reviewState: review.decision === 'approve' ? 'approved' : 'rejected',
    reviewedBy: review.reviewer.trim().slice(0, 200),
    reviewedAt: new Date().toISOString(),
    ...(review.note ? { reviewNote: review.note.slice(0, 1000) } : {}),
    autoApplied: false,
    humanReviewRequired: true,
    eligibleForTrainingReuse: false,
  };
  if (next.reviewState === 'approved' && assessTrainingEligibility) {
    const e = assessTrainingEligibility(next);
    next.eligibleForTrainingReuse = e.eligible === true;
    next.trainingEligibilityReasons = e.reasons;
  } else if (next.reviewState === 'approved') {
    next.trainingEligibilityReasons = ['no_eligibility_rules_configured'];
  } else {
    next.trainingEligibilityReasons = ['rejected_by_reviewer'];
  }
  return next;
}
