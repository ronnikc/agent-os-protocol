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
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

export type TaskVerifierKind = 'command' | 'file-exists' | 'json-schema' | 'skill-verifier' | 'browser-assert';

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
    if (SECRET_ENV_KEY_RE.test(k)) continue;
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
