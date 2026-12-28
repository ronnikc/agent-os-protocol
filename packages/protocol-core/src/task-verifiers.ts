// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifier-Gated Task Completion, Recomputed Per-Action Mandate Gate & Typed Refusal Ledger
 * (`@agent-os-protocol/protocol-core`, Sprint 13.3.0 / AO-13D).
 *
 * Ensures:
 * - An agent claiming "done" is a proposal, never proof: tasks with required
 *   `TaskVerifierContract` checks fail closed (`409 VERIFICATION_REQUIRED`) until
 *   runnable verifiers pass and emit hash-linked `VerificationVerdict` records.
 * - Skill Studio `verifier.json` descriptors are linted and strictly review-gated.
 * - Every tool/MCP/spend boundary recomputes the live `AgentDelegationGrant`
 *   intersected with workspace/room bounds and emits typed `CapabilityRefusalRecord`s.
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export type TaskVerifierKind = 'command' | 'file-exists' | 'json-schema' | 'skill-verifier' | 'browser-assert';

// Browser checks are asynchronous and use operator-resolved specs. A task
// supplies only the verifier id. It cannot extend the allowed origins.
export async function runBrowserTaskVerifier(contract: TaskVerifierContract, operator: {
  specs: readonly import('./browser-assert-verifier.js').BrowserAssertSpec[];
  worktreeDir: string;
}) {
  const matches = operator.specs.filter(s => s.id === contract.id);
  if (contract.kind !== 'browser-assert' || !contract.required || matches.length !== 1 ||
      contract.command || contract.args || contract.targetPath) throw new Error('BROWSER_ASSERT_SPEC_INVALID');
  const { runBrowserAssertWithCdp } = await import('./browser-assert-verifier.js');
  const tree = computeWorktreeTreeSha256(operator.worktreeDir).treeSha256;
  const run = await runBrowserAssertWithCdp(matches[0]!);
  if (computeWorktreeTreeSha256(operator.worktreeDir).treeSha256 !== tree) throw new Error('WORKTREE_CHANGED_DURING_VERIFICATION');
  return { run, tree };
}

export interface TaskVerifierContract {
  id: string;
  kind: TaskVerifierKind;
  description: string;
  /** Executable binary or script for `command` / `skill-verifier` (e.g. `node`, `npm`). */
  command?: string;
  /** Arguments passed to `command` (no shell interpolation). */
  args?: string[];
  /** Relative path inside the workspace for `file-exists` or `json-schema`. */
  targetPath?: string;
  /** Top-level keys required to exist on parsed JSON object (`json-schema`). */
  requiredKeys?: string[];
  /** Bounded execution timeout in ms (1_000..60_000, default 15_000). */
  timeoutMs?: number;
  required: boolean;
  /** For `skill-verifier`: MUST be explicitly human-approved (`true`) before running. */
  approved?: boolean;
}

export interface VerificationVerdict {
  /** For tree verification, keep the verifier's own output digest separately from the tree. */
  outputDigest?: string;
  command?: string;
  exitCode?: number | null;
  required?: boolean;
  verdictId: string;
  taskId: string;
  verifierId: string;
  kind: TaskVerifierKind;
  passed: boolean;
  artifactSha256: string;
  summary: string;
  executedAt: string;
  durationMs: number;
}

export type CapabilityRefusalReasonCode =
  | 'MANDATE_REVOKED'
  | 'MANDATE_EXPIRED'
  | 'MANDATE_AUTHORITY_MISMATCH'
  | 'ACTION_NOT_ALLOWED'
  | 'SPEND_CAP_EXCEEDED'
  | 'PATH_SCOPE_DENIED'
  | 'VERIFIER_UNAPPROVED'
  | 'VERIFICATION_FAILED'
  | 'POLICY_DENIED'
  | 'SANDBOX_EGRESS_DENIED'
  | 'SANDBOX_BACKEND_UNAVAILABLE'
  | 'BROWSER_ORIGIN_DENIED'
  | 'BROWSER_SSRF_BLOCKED'
  | 'BROWSER_ACTION_BUDGET_EXCEEDED'
  | 'BROWSER_MUTATION_RECEIPT_REQUIRED'
  | 'DELEGATION_CHAIN_REVOKED'
  | 'DELEGATION_ATTENUATION_VIOLATION'
  | 'DELEGATION_DEPTH_EXCEEDED'
  | 'INVALID_DELEGATION_CHAIN';

export interface CapabilityRefusalRecord {
  refusalId: string;
  agentId: string;
  action: string;
  resource: string;
  reasonCode: CapabilityRefusalReasonCode;
  reason: string;
  mandateGrantId?: string;
  rootHumanDid?: string;
  delegationChainDigest?: string;
  recordedAt: string;
}

const UNSAFE_VERIFIER_PATTERNS: RegExp[] = [
  /\bcurl\b[^|]*\|\s*(?:sh|bash|zsh|pwsh|powershell)/i,
  /\bwget\b[^|]*\|\s*(?:sh|bash|zsh)/i,
  /\b(?:iwr|Invoke-WebRequest|Invoke-RestMethod)\b[^|]*\|\s*(?:iex|Invoke-Expression)/i,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
];

const SECRET_ENV_KEY_RE =
  /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SEED|MNEMONIC|VAULT|PRIVATE)/i;

function buildScrubbedVerifierEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v !== 'string') continue;
    if (SECRET_ENV_KEY_RE.test(k) || /^(AGENT_OS_(?:ASSURANCE_GRANT|GITHUB_QUEUE|COMMENT_GRANT)|NODE_OPTIONS|NODE_PATH)$/i.test(k)) continue;
    clean[k] = v;
  }
  return clean;
}

function resolveConfinedPath(workspaceDir: string, targetPath: string): string {
  const root = resolve(workspaceDir);
  if (!targetPath || isAbsolute(targetPath)) {
    throw new Error(`Verifier targetPath must be relative to workspace: "${targetPath}"`);
  }
  const abs = resolve(root, targetPath);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Verifier path traversal rejected: "${targetPath}"`);
  }
  const lower = rel.replace(/\\/g, '/').toLowerCase();
  if (
    lower === '.env' ||
    lower.endsWith('/.env') ||
    lower.endsWith('.vault.json') ||
    lower.endsWith('.ccd-wallet') ||
    lower.endsWith('.agent-os-recovery.json')
  ) {
    throw new Error(`Verifier access to sensitive file rejected: "${targetPath}"`);
  }
  return abs;
}

/**
 * Lints a Skill Studio `verifier.json` descriptor before saving to `pendingRefinement`.
 * Rejects embedded secrets, unsafe shell pipes, path traversal, and auto-activation.
 */
export function validateSkillVerifierDescriptor(
  descriptor: Partial<TaskVerifierContract>,
): { valid: boolean; errors: string[]; normalized?: TaskVerifierContract } {
  const errors: string[] = [];
  if (!descriptor || typeof descriptor !== 'object') {
    return { valid: false, errors: ['Verifier descriptor must be a JSON object.'] };
  }
  const id = String(descriptor.id || '').trim();
  if (!id || !/^[a-z0-9][a-z0-9_-]{1,63}$/i.test(id)) {
    errors.push('Verifier id must match /^[a-z0-9][a-z0-9_-]{1,63}$/i.');
  }
  const description = String(descriptor.description || '').trim();
  if (!description) errors.push('Verifier description is required.');

  const serialized = JSON.stringify(descriptor);
  for (const re of UNSAFE_VERIFIER_PATTERNS) {
    if (re.test(serialized)) {
      errors.push(`Verifier descriptor triggered safety rule: ${re.source}`);
    }
  }

  if (descriptor.targetPath) {
    if (isAbsolute(descriptor.targetPath) || descriptor.targetPath.includes('..')) {
      errors.push('Verifier targetPath cannot be absolute or contain "..".');
    }
  }

  if (errors.length > 0) return { valid: false, errors };

  return {
    valid: true,
    errors: [],
    normalized: {
      id,
      kind: 'skill-verifier',
      description,
      ...(descriptor.command ? { command: String(descriptor.command) } : {}),
      ...(Array.isArray(descriptor.args) ? { args: descriptor.args.map(String) } : {}),
      ...(descriptor.targetPath ? { targetPath: String(descriptor.targetPath) } : {}),
      ...(Array.isArray(descriptor.requiredKeys) ? { requiredKeys: descriptor.requiredKeys.map(String) } : {}),
      timeoutMs: Math.max(1_000, Math.min(60_000, Number(descriptor.timeoutMs ?? 15_000))),
      required: descriptor.required !== false,
      // Review-gated by default: human approval must explicitly flip approved -> true
      approved: descriptor.approved === true,
    },
  };
}

/**
 * Executes a single declarative `TaskVerifierContract` inside `workspaceDir` and emits
 * a typed, hash-linked `VerificationVerdict`.
 */
export function runTaskVerifier(
  contract: TaskVerifierContract,
  opts: { taskId: string; workspaceDir: string; env?: NodeJS.ProcessEnv },
): VerificationVerdict {
  const start = Date.now();
  const executedAt = new Date().toISOString();
  const hashOf = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

  if (contract.kind === 'skill-verifier' && contract.approved !== true) {
    return {
      verdictId: randomUUID(),
      taskId: opts.taskId,
      verifierId: contract.id,
      kind: contract.kind,
      passed: false,
      artifactSha256: hashOf(`unapproved:${contract.id}`),
      summary: `VERIFIER_UNAPPROVED: Skill verifier "${contract.id}" requires human approval before execution.`,
      executedAt,
      durationMs: Date.now() - start,
    };
  }

  try {
    if (contract.kind === 'file-exists') {
      const abs = resolveConfinedPath(opts.workspaceDir, String(contract.targetPath ?? ''));
      if (!existsSync(abs)) {
        return {
          verdictId: randomUUID(),
          taskId: opts.taskId,
          verifierId: contract.id,
          kind: contract.kind,
          passed: false,
          artifactSha256: hashOf(`missing:${contract.targetPath}`),
          summary: `Required artifact missing: ${contract.targetPath}`,
          executedAt,
          durationMs: Date.now() - start,
        };
      }
      const bytes = readFileSync(abs);
      return {
        verdictId: randomUUID(),
        taskId: opts.taskId,
        verifierId: contract.id,
        kind: contract.kind,
        passed: true,
        artifactSha256: hashOf(bytes),
        summary: `Verified file exists (${bytes.length} bytes): ${contract.targetPath}`,
        executedAt,
        durationMs: Date.now() - start,
      };
    }

    if (contract.kind === 'json-schema') {
      const abs = resolveConfinedPath(opts.workspaceDir, String(contract.targetPath ?? ''));
      if (!existsSync(abs)) {
        return {
          verdictId: randomUUID(),
          taskId: opts.taskId,
          verifierId: contract.id,
          kind: contract.kind,
          passed: false,
          artifactSha256: hashOf(`missing:${contract.targetPath}`),
          summary: `Required JSON artifact missing: ${contract.targetPath}`,
          executedAt,
          durationMs: Date.now() - start,
        };
      }
      const raw = readFileSync(abs, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const missingKeys = (contract.requiredKeys ?? []).filter((k) => !(k in parsed));
      const passed = typeof parsed === 'object' && parsed !== null && missingKeys.length === 0;
      return {
        verdictId: randomUUID(),
        taskId: opts.taskId,
        verifierId: contract.id,
        kind: contract.kind,
        passed,
        artifactSha256: hashOf(raw),
        summary: passed
          ? `Verified JSON schema (${(contract.requiredKeys ?? []).length} required keys): ${contract.targetPath}`
          : `JSON artifact missing required keys [${missingKeys.join(', ')}]: ${contract.targetPath}`,
        executedAt,
        durationMs: Date.now() - start,
      };
    }

    if (contract.kind === 'browser-assert') {
      return {
        verdictId: randomUUID(),
        taskId: opts.taskId,
        verifierId: contract.id,
        kind: contract.kind,
        passed: false,
        artifactSha256: hashOf(`async-required:${contract.id}`),
        summary: `BROWSER_ASSERT_ASYNC_REQUIRED: Execute browser-assert verifier "${contract.id}" via runBrowserTaskVerifier() + buildBrowserAssertBeforeAfterProof() with a disposable browser profile.`,
        executedAt,
        durationMs: Date.now() - start,
      };
    }

    // `command` or approved `skill-verifier`
    const cmd = String(contract.command ?? '').trim();
    if (!cmd) {
      throw new Error(`Verifier "${contract.id}" missing command.`);
    }
    const args = Array.isArray(contract.args) ? contract.args.map(String) : [];
    const timeout = Math.max(1_000, Math.min(60_000, contract.timeoutMs ?? 15_000));
    const stdout = execFileSync(cmd, args, {
      cwd: resolve(opts.workspaceDir),
      env: buildScrubbedVerifierEnv(opts.env),
      timeout,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return {
      verdictId: randomUUID(),
      taskId: opts.taskId,
      verifierId: contract.id,
      kind: contract.kind,
      passed: true,
      artifactSha256: hashOf(`ok:${cmd}:${args.join(' ')}:${stdout}`),
      summary: `Verifier "${contract.id}" passed cleanly.`,
      executedAt,
      durationMs: Date.now() - start,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      verdictId: randomUUID(),
      taskId: opts.taskId,
      verifierId: contract.id,
      kind: contract.kind,
      passed: false,
      artifactSha256: hashOf(`fail:${contract.id}:${msg}`),
      summary: `Verifier "${contract.id}" failed: ${msg.slice(0, 240)}`,
      executedAt,
      durationMs: Date.now() - start,
    };
  }
}

/**
 * Enforces fail-closed completion gating: returns `409 VERIFICATION_REQUIRED` if any
 * required `TaskVerifierContract` fails to pass against the current workspace.
 */
export function enforceTaskCompletionGate(params: {
  taskId: string;
  verifiers: readonly TaskVerifierContract[];
  workspaceDir: string;
  env?: NodeJS.ProcessEnv;
}): {
  allowed: boolean;
  status: 200 | 409;
  errorCode?: 'VERIFICATION_REQUIRED';
  verdicts: VerificationVerdict[];
  failedVerifierIds: string[];
} {
  const verdicts = params.verifiers.map((v) =>
    runTaskVerifier(v, { taskId: params.taskId, workspaceDir: params.workspaceDir, env: params.env }),
  );
  const failedVerifierIds = params.verifiers
    .filter((v, idx) => v.required && !verdicts[idx]?.passed)
    .map((v) => v.id);

  if (failedVerifierIds.length > 0) {
    return {
      allowed: false,
      status: 409,
      errorCode: 'VERIFICATION_REQUIRED',
      verdicts,
      failedVerifierIds,
    };
  }
  return {
    allowed: true,
    status: 200,
    verdicts,
    failedVerifierIds: [],
  };
}

export interface LiveMandateGrantSnapshot {
  grantId: string;
  status: 'active' | 'revoked' | 'expired';
  expiresAt?: string;
  allowedActions: string[];
  spendingCapUsd?: number;
  authorityFingerprint?: string;
  expectedAuthorityFingerprint?: string;
}

/**
 * Recomputes per-action authorization fresh from the live mandate grant + workspace/room bounds.
 * Nothing written into conversation history or task state can widen a grant; every denial produces
 * a typed `CapabilityRefusalRecord`.
 */
export function evaluateRecomputedActionGrant(params: {
  agentId: string;
  action: string;
  resource: string;
  requestedSpendUsd?: number;
  nowMs?: number;
  liveMandate: LiveMandateGrantSnapshot;
  workspaceAllowedActions?: readonly string[];
  pathAllowed?: boolean;
}): { allowed: true } | { allowed: false; refusal: CapabilityRefusalRecord } {
  const nowMs = params.nowMs ?? Date.now();
  const makeRefusal = (
    reasonCode: CapabilityRefusalReasonCode,
    reason: string,
  ): { allowed: false; refusal: CapabilityRefusalRecord } => ({
    allowed: false,
    refusal: {
      refusalId: randomUUID(),
      agentId: params.agentId,
      action: params.action,
      resource: params.resource,
      reasonCode,
      reason,
      mandateGrantId: params.liveMandate.grantId,
      recordedAt: new Date(nowMs).toISOString(),
    },
  });

  if (params.pathAllowed === false) {
    return makeRefusal('PATH_SCOPE_DENIED', `Resource "${params.resource}" is outside allowed workspace path scope.`);
  }
  if (params.liveMandate.status === 'revoked') {
    return makeRefusal('MANDATE_REVOKED', `Mandate "${params.liveMandate.grantId}" has been revoked.`);
  }
  if (
    params.liveMandate.status === 'expired' ||
    (params.liveMandate.expiresAt && Date.parse(params.liveMandate.expiresAt) <= nowMs)
  ) {
    return makeRefusal('MANDATE_EXPIRED', `Mandate "${params.liveMandate.grantId}" has expired.`);
  }
  if (
    params.liveMandate.expectedAuthorityFingerprint &&
    params.liveMandate.authorityFingerprint !== params.liveMandate.expectedAuthorityFingerprint
  ) {
    return makeRefusal(
      'MANDATE_AUTHORITY_MISMATCH',
      `Mandate "${params.liveMandate.grantId}" authority fingerprint was rotated (lost-device recovery).`,
    );
  }
  if (!params.liveMandate.allowedActions.includes(params.action)) {
    return makeRefusal(
      'ACTION_NOT_ALLOWED',
      `Action "${params.action}" is not permitted by mandate "${params.liveMandate.grantId}".`,
    );
  }
  if (
    params.workspaceAllowedActions &&
    !params.workspaceAllowedActions.includes(params.action)
  ) {
    return makeRefusal(
      'ACTION_NOT_ALLOWED',
      `Action "${params.action}" is outside active workspace/room capability ceiling.`,
    );
  }
  if (
    typeof params.requestedSpendUsd === 'number' &&
    params.requestedSpendUsd > 0 &&
    typeof params.liveMandate.spendingCapUsd === 'number' &&
    params.requestedSpendUsd > params.liveMandate.spendingCapUsd
  ) {
    return makeRefusal(
      'SPEND_CAP_EXCEEDED',
      `Requested spend $${params.requestedSpendUsd} exceeds mandate cap $${params.liveMandate.spendingCapUsd}.`,
    );
  }
  return { allowed: true };
}

/**
 * Append-only typed ledger for `VerificationVerdict` & `CapabilityRefusalRecord` rows
 * (feeds directly into `.agent-os-audit.json` Governance Audit Bundles).
 */
export class RefusalAndVerdictLedger {
  private readonly verdicts: VerificationVerdict[] = [];
  private readonly refusals: CapabilityRefusalRecord[] = [];
  private readonly jsonlPath?: string;

  constructor(opts: { jsonlPath?: string } = {}) {
    this.jsonlPath = opts.jsonlPath;
  }

  private appendDisk(row: Record<string, unknown>): void {
    if (!this.jsonlPath) return;
    mkdirSync(dirname(this.jsonlPath), { recursive: true });
    appendFileSync(this.jsonlPath, JSON.stringify(row) + '\n', 'utf8');
  }

  recordVerdict(verdict: VerificationVerdict): void {
    this.verdicts.push({ ...verdict });
    this.appendDisk({ entryType: 'verification_verdict', ...verdict });
  }

  recordRefusal(refusal: CapabilityRefusalRecord): void {
    this.refusals.push({ ...refusal });
    this.appendDisk({ entryType: 'capability_refused', ...refusal });
  }

  listVerdicts(): VerificationVerdict[] {
    return this.verdicts.map((v) => ({ ...v }));
  }

  listRefusals(): CapabilityRefusalRecord[] {
    return this.refusals.map((r) => ({ ...r }));
  }
}

// ── Phase 48 / Sprint 48.0.2 — Canonical Worktree Tree Digest, Scope Guard & Independent AOS Verifiers ──

function normalizePosixRel(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

function isUnderAllowedPrefixes(relPosix: string, allowedPaths?: readonly string[]): boolean {
  if (!allowedPaths || allowedPaths.length === 0) return true;
  const key = (s: string) => process.platform === 'win32' ? s.toLowerCase() : s;
  const lower = key(relPosix);
  return allowedPaths.some((raw) => {
    const norm = key(normalizePosixRel(raw.trim()).replace(/\/+$/, ''));
    if (!norm) return false;
    if (norm === '.') return true;
    return lower === norm || lower.startsWith(`${norm}/`);
  });
}

/**
 * Resolves `candidatePath` strictly inside `worktreeDir`, checking canonical realpaths of existing
 * paths/ancestors so `..`, absolute escapes, symlinks, and Windows junctions fail closed with
 * `PATH_SCOPE_DENIED`. Also enforces optional declared `allowedPaths` prefixes.
 */
export function assertPathWithinWorktreeScope(
  worktreeDir: string,
  candidatePath: string,
  allowedPaths?: readonly string[],
): string {
  const realRoot = realpathSync(resolve(worktreeDir));
  const raw = String(candidatePath ?? '').trim();
  if (!raw || raw.includes('\0')) {
    throw new Error('PATH_SCOPE_DENIED: Target path must be a non-empty relative path inside the worktree.');
  }
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(realRoot, raw);
  const relRaw = relative(realRoot, abs);
  if (relRaw.startsWith('..') || isAbsolute(relRaw)) {
    throw new Error(`PATH_SCOPE_DENIED: Path "${raw}" escapes isolated worktree root.`);
  }
  // Walk up to nearest existing ancestor to catch symlink/junction escapes even for not-yet-created files.
  let probe = abs;
  const tail: string[] = [];
  // lstat observes dangling links, which existsSync treats as missing.
  while (!lstatSync(probe, { throwIfNoEntry: false })) {
    const parent = dirname(probe);
    if (parent === probe) break;
    tail.unshift(relative(parent, probe));
    probe = parent;
  }
  let realProbe = realRoot;
  try {
    realProbe = realpathSync(probe);
  } catch {
    throw new Error(`PATH_SCOPE_DENIED: Path "${raw}" references an invalid or dangling symlink/junction.`);
  }
  const canonical = tail.length ? resolve(realProbe, ...tail) : realProbe;
  const canonicalRel = relative(realRoot, canonical);
  if (canonicalRel.startsWith('..') || isAbsolute(canonicalRel)) {
    throw new Error(`PATH_SCOPE_DENIED: Symlink or junction target for "${raw}" escapes isolated worktree root.`);
  }
  const relPosix = normalizePosixRel(canonicalRel);
  if (relPosix.toLowerCase().split('/').includes('.git')) {
    throw new Error(`PATH_SCOPE_DENIED: Direct mutation of .git metadata is forbidden ("${raw}").`);
  }
  if (relPosix && !isUnderAllowedPrefixes(relPosix, allowedPaths)) {
    throw new Error(`PATH_SCOPE_DENIED: Path "${relPosix}" is outside declared work unit target_paths.`);
  }
  return canonical;
}

/**
 * Computes a deterministic canonical SHA-256 digest over all working-tree files inside `worktreeDir`
 * (excluding `.git` and `node_modules`). Any symlink escaping `worktreeDir` fails closed (`PATH_SCOPE_DENIED`).
 */
export function computeWorktreeTreeSha256(
  worktreeDir: string,
  options: { excludeDirs?: readonly string[] } = {},
): { treeSha256: string; fileCount: number; files: string[] } {
  const realRoot = realpathSync(resolve(worktreeDir));
  const excluded = new Set<string>(['.git', 'node_modules', ...(options.excludeDirs ?? [])]);
  const entries: Array<{ rel: string; fileHash: string }> = [];

  const walk = (dir: string): void => {
    const dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (excluded.has(d.name)) continue;
      const full = join(dir, d.name);
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        // Verify symlink stays confined inside worktreeDir; fail closed if it points outside!
        const targetReal = realpathSync(full);
        const relTarget = relative(realRoot, targetReal);
        if (relTarget.startsWith('..') || isAbsolute(relTarget)) {
          throw new Error(`PATH_SCOPE_DENIED: Symlink "${d.name}" escapes isolated worktree root.`);
        }
        const relPosix = normalizePosixRel(relative(realRoot, full));
        const linkHash = createHash('sha256').update(`symlink:${normalizePosixRel(relTarget)}`).digest('hex');
        entries.push({ rel: relPosix, fileHash: linkHash });
        continue;
      }
      if (lst.isDirectory()) {
        walk(full);
      } else if (lst.isFile()) {
        const relPosix = normalizePosixRel(relative(realRoot, full));
        const mode = lst.mode & 0o111 ? '100755' : '100644';
        const fileHash = createHash('sha256').update(mode + '\0').update(readFileSync(full)).digest('hex');
        entries.push({ rel: relPosix, fileHash });
      }
    }
  };

  walk(realRoot);
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.rel), Buffer.from(b.rel)));
  const h = createHash('sha256');
  for (const e of entries) {
    h.update(e.rel, 'utf8');
    h.update('\0');
    h.update(e.fileHash, 'utf8');
    h.update('\n');
  }
  return {
    treeSha256: h.digest('hex'),
    fileCount: entries.length,
    files: entries.map((e) => e.rel),
  };
}

export interface IndependentWorktreeVerificationResult {
  passed: boolean;
  testedTreeSha256: string;
  fileCount: number;
  provenance: 'aos_verified';
  verdicts: VerificationVerdict[];
  failedVerifierIds: string[];
  executedAt: string;
}

/**
 * Runs declared `TaskVerifierContract`s independently inside an isolated worktree with stripped
 * secret env vars, pinning every emitted `VerificationVerdict` to the exact canonical
 * `testedTreeSha256` and tagging `provenance: 'aos_verified'`.
 */
// Only locally executed verdicts can authorize assurance closure. A deserialized
// worker result, even with the same provenance label, carries no such authority.
const independentExecutions = new WeakMap<VerificationVerdict, { root: string; contract: string; result: string }>();

export function matchesIndependentVerification(v: VerificationVerdict, root: string, contractDigest: string): boolean {
  const issued = independentExecutions.get(v);
  return !!issued && issued.root === root && issued.contract === contractDigest &&
    issued.result === JSON.stringify(v) && computeWorktreeTreeSha256(root).treeSha256 === v.artifactSha256;
}

export function runIndependentWorktreeVerifiers(params: {
  taskId: string;
  worktreeDir: string;
  verifiers: readonly TaskVerifierContract[];
  env?: NodeJS.ProcessEnv;
}): IndependentWorktreeVerificationResult {
  const executedAt = new Date().toISOString();
  const { treeSha256, fileCount } = computeWorktreeTreeSha256(params.worktreeDir);
  const verdicts = params.verifiers.map((contract) => {
    const v = runTaskVerifier(contract, {
      taskId: params.taskId,
      workspaceDir: params.worktreeDir,
      env: params.env,
    });
    return {
      ...v,
      required: contract.required,
      outputDigest: v.artifactSha256,
      artifactSha256: treeSha256,
    };
  });
  const failedVerifierIds = params.verifiers
    .filter((v, idx) => v.required && !verdicts[idx]?.passed)
    .map((v) => v.id);
  if (computeWorktreeTreeSha256(params.worktreeDir).treeSha256 !== treeSha256) {
    failedVerifierIds.push('WORKTREE_CHANGED_DURING_VERIFICATION');
    for (const verdict of verdicts) verdict.passed = false;
  }
  const hasRequiredPassed = params.verifiers.some(v => v.required === true) && failedVerifierIds.length === 0;
  if (hasRequiredPassed) {
    verdicts.forEach((v, i) => independentExecutions.set(v, {
      root: realpathSync(params.worktreeDir), result: JSON.stringify(v),
      contract: createHash('sha256').update(JSON.stringify(params.verifiers[i])).digest('hex'),
    }));
  }
  return {
    passed: hasRequiredPassed,
    testedTreeSha256: treeSha256,
    fileCount,
    provenance: 'aos_verified',
    verdicts,
    failedVerifierIds,
    executedAt,
  };
}
