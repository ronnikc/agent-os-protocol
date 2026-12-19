// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified 3-Controller Target Plane (Phase 37 / Sprint 37.3.0 / AO-37C).
 *
 * Unifies Computer (opt-in OS accessibility + bounded screenshot), Browser
 * (reusing `BrowserTakeoverSession` + `SkillRecorderSession`), and Terminal
 * (policy-gated command execution with minimal zero-credential env, secret
 * redaction, and honest exit statuses) under NOCA execution modes (`native`,
 * `codex`, `lite`) with:
 * - Instant Human Take Over (`< 100 ms` local dispatch suspension) and
 *   idempotent Emergency Kill accessible via keyboard/pointer/API even while
 *   actions are pending or in-flight.
 * - Active grant revocation on Take Over, Kill, or disconnect; late in-flight
 *   completions and reconnects never resume automation without an explicit
 *   `handBack` supplying a fresh grant ID.
 * - Trusted-signer `DecisionReceipt` verification with replay protection on
 *   destructive/mutating computer and browser actions.
 * - Minimal redacted audit replay by default (opt-in screenshots only, masked
 *   sensitive fields, bounded retention, deletion support, zero re-dispatch).
 */

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildMinimalChildEnv,
  canonicalDecisionJson,
  redactSensitiveText,
  verifyDecisionReceipt,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import { BrowserTakeoverSession } from './takeover-and-recorder.js';

export const HUMAN_TAKEOVER_ACTIVE_CODE = 'HUMAN_TAKEOVER_ACTIVE' as const;
export const CONTROLLER_KILLED_CODE = 'CONTROLLER_KILLED' as const;
export const COMPUTER_MUTATION_RECEIPT_REQUIRED_CODE = 'COMPUTER_MUTATION_RECEIPT_REQUIRED' as const;
export const COMPUTER_APP_NOT_ALLOWLISTED_CODE = 'COMPUTER_APP_NOT_ALLOWLISTED' as const;
export const CONTROLLER_NOT_ENABLED_CODE = 'CONTROLLER_NOT_ENABLED' as const;
export const CONTROLLER_GRANT_REVOKED_CODE = 'CONTROLLER_GRANT_REVOKED' as const;
export const CONTROLLER_LITE_APPROVAL_REQUIRED_CODE = 'CONTROLLER_LITE_APPROVAL_REQUIRED' as const;
export const CONTROLLER_DISCONNECTED_PAUSED_CODE = 'CONTROLLER_DISCONNECTED_PAUSED' as const;
export const CONTROLLER_TERMINAL_POLICY_DENIED_CODE = 'CONTROLLER_TERMINAL_POLICY_DENIED' as const;
export const CONTROLLER_INVALID_REQUEST_CODE = 'CONTROLLER_INVALID_REQUEST' as const;
export const NO_TRUSTED_SIGNERS_CONFIGURED_CODE = 'NO_TRUSTED_SIGNERS_CONFIGURED' as const;

export type TargetControllerKind = 'computer' | 'browser' | 'terminal';
export type NocaExecutionMode = 'native' | 'codex' | 'lite';
export type TargetBackendKind = 'local-os-sandbox' | 'docker' | 'noca-openshell';
export type ControllerSessionStatus = 'active' | 'human_takeover' | 'paused_disconnected' | 'killed';
export type ControllerInputSource = 'keyboard' | 'pointer' | 'api';
export type ComputerActionKind = 'inspect_tree' | 'screenshot' | 'focus' | 'click' | 'type' | 'shortcut' | 'submit' | 'delete';
export type BrowserActionKind = 'navigate' | 'click' | 'type' | 'select' | 'assert' | 'screenshot';
export type TerminalActionKind = 'exec';

export class TargetControllerError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400,
  ) {
    super(message);
    this.name = 'TargetControllerError';
  }
}

export interface ControllerAuditScreenshot {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  imageBase64: string;
  maskedSensitiveFields: true;
}

export interface ControllerAuditStep {
  stepIndex: number;
  stepId: string;
  sessionId: string;
  timestamp: string;
  expiresAt: string;
  controller: TargetControllerKind | 'system';
  mode: NocaExecutionMode;
  action: string;
  targetSummary: string;
  outcome:
    | 'ok'
    | 'denied'
    | 'failed'
    | 'cancelled_by_takeover'
    | 'stale_after_takeover'
    | 'stale_after_kill'
    | 'takeover'
    | 'handback'
    | 'disconnected'
    | 'reconnected'
    | 'killed';
  exitCode?: number | null;
  signal?: string | null;
  exitStatus?: string;
  receiptId?: string;
  receiptDigest?: string;
  detail?: string;
  redacted: true;
  screenshot?: ControllerAuditScreenshot;
}

export interface TargetSessionSummary {
  sessionId: string;
  controllers: TargetControllerKind[];
  mode: NocaExecutionMode;
  targetBackend: TargetBackendKind;
  appAllowlist: string[];
  allowedOrigins: string[];
  status: ControllerSessionStatus;
  connected: boolean;
  pausedOnDisconnect: boolean;
  grantSeq: number;
  grantActive: boolean;
  optInScreenshots: boolean;
  auditRetentionMs: number;
  createdAt: string;
  lastActivityAt: string;
  localSuspendedAt?: string;
  remoteAcknowledged?: boolean | 'pending' | 'unknown';
  takeoverLatencyMs?: number;
  inFlightCount: number;
  queuedCount: number;
  auditCount: number;
}

export interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  page_size: number;
}

export interface ComputerDriverRequest {
  sessionId: string;
  targetApp: string;
  action: ComputerActionKind;
  selector?: string;
  text?: string;
  shortcut?: string;
  signal: AbortSignal;
}

export interface ComputerDriverResult {
  ok: boolean;
  summary: string;
  accessibilityTree?: string;
  screenshot?: { mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; imageBase64: string };
}

export type ComputerDriverFn = (req: ComputerDriverRequest) => Promise<ComputerDriverResult>;

export interface TerminalExecRequest {
  sessionId: string;
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface TerminalExecResult {
  exitCode: number | null;
  signal: string | null;
  exitStatus: 'exited' | 'signalled' | 'timed_out' | 'aborted' | 'spawn_error';
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

export type TerminalExecutorFn = (req: TerminalExecRequest) => Promise<TerminalExecResult>;

export interface DispatchControllerActionInput {
  controller: TargetControllerKind;
  action: string;
  grantId: string;
  targetApp?: string;
  url?: string;
  selector?: string;
  text?: string;
  shortcut?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  humanConfirmed?: boolean;
  decisionReceipt?: DecisionReceipt;
  screenshot?: { mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; imageBase64: string };
}

export interface ControllerActionTermsPayload {
  schema: 'agent-os-controller-action-terms/v1';
  sessionId: string;
  controller: TargetControllerKind;
  action: string;
  grantSeq: number;
  targetSummary: string;
}

export interface TakeOverResult {
  sessionId: string;
  status: ControllerSessionStatus;
  inputSource: ControllerInputSource;
  localSuspendedAt: string;
  takeoverLatencyMs: number;
  cancelledQueuedCount: number;
  abortedInFlightCount: number;
  grantRevoked: boolean;
  remoteAcknowledged: boolean | 'pending' | 'unknown';
}

export interface KillControllerResult {
  sessionId: string;
  alreadyKilled: boolean;
  localSuspendedAt: string;
  localTerminated: true;
  remoteAcknowledged: boolean | 'pending' | 'unknown';
  inFlightOutcomes: Array<{ opId: string; controller: TargetControllerKind; action: string; outcome: 'pending' | 'unknown' | 'killed' }>;
  cancelledQueuedCount: number;
}

const VALID_CONTROLLERS = new Set<TargetControllerKind>(['computer', 'browser', 'terminal']);
const VALID_MODES = new Set<NocaExecutionMode>(['native', 'codex', 'lite']);
const VALID_BACKENDS = new Set<TargetBackendKind>(['local-os-sandbox', 'docker', 'noca-openshell']);
const COMPUTER_DESTRUCTIVE_ACTIONS = new Set<string>(['submit', 'delete']);
const COMPUTER_MUTATING_ACTIONS = new Set<string>(['click', 'type', 'shortcut', 'submit', 'delete']);
const BROWSER_MUTATING_ACTIONS = new Set<string>(['click', 'type', 'select']);
const DESTRUCTIVE_SHORTCUT_RE = /(?:delete|backspace|cmd\+q|ctrl\+alt\+del|alt\+f4|cmd\+shift\+delete)/i;
const DENIED_TERMINAL_BINARIES = new Set<string>(['sudo', 'su', 'doas', 'mkfs', 'dd', 'shutdown', 'reboot', 'poweroff']);
const DENIED_TERMINAL_PATTERNS: readonly RegExp[] = [
  /\brm\s+-[a-z]*r[a-z]*f?\s+\/(?:\s|$|\*)/i,
  /\bcurl\b[^|\n]*\|\s*(?:sh|bash|zsh)\b/i,
  /\bwget\b[^|\n]*\|\s*(?:sh|bash|zsh)\b/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/,
];
const DEFAULT_AUDIT_RETENTION_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_AUDIT_ENTRIES = 2000;

function redact(value: string): string {
  return redactSensitiveText(String(value ?? '')).text;
}

function normalizeStringList(raw: unknown, maxItems = 64): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed && trimmed.length <= 256 && !out.includes(trimmed)) {
      out.push(trimmed);
    }
    if (out.length >= maxItems) break;
  }
  return out;
}

function isAppAllowlisted(targetApp: string, allowlist: readonly string[]): boolean {
  const normalized = targetApp.trim().toLowerCase();
  if (!normalized) return false;
  return allowlist.some((entry) => entry.trim().toLowerCase() === normalized);
}

function checkTerminalPolicy(command: string, args: readonly string[]): void {
  const base = command.trim().toLowerCase().replace(/^.*[\\/]/, '');
  if (!base) {
    throw new TargetControllerError(CONTROLLER_INVALID_REQUEST_CODE, 'Terminal command is required.', 400);
  }
  if (DENIED_TERMINAL_BINARIES.has(base)) {
    throw new TargetControllerError(
      CONTROLLER_TERMINAL_POLICY_DENIED_CODE,
      `Terminal binary '${base}' is denied by sandbox policy.`,
      403,
    );
  }
  const combined = `${command} ${args.join(' ')}`;
  for (const pat of DENIED_TERMINAL_PATTERNS) {
    if (pat.test(combined)) {
      throw new TargetControllerError(
        CONTROLLER_TERMINAL_POLICY_DENIED_CODE,
        'Terminal command matches a blocked destructive pattern.',
        403,
      );
    }
  }
}

export function buildControllerActionTerms(input: {
  sessionId: string;
  controller: TargetControllerKind;
  action: string;
  grantSeq: number;
  targetSummary: string;
}): { terms: ControllerActionTermsPayload; termsDigest: string } {
  const terms: ControllerActionTermsPayload = {
    schema: 'agent-os-controller-action-terms/v1',
    sessionId: input.sessionId,
    controller: input.controller,
    action: input.action,
    grantSeq: input.grantSeq,
    targetSummary: input.targetSummary,
  };
  const termsDigest = createHash('sha256')
    .update(`agent-os-controller-action-terms-v1:${canonicalDecisionJson(terms)}`)
    .digest('hex');
  return { terms, termsDigest };
}

const defaultTerminalExecutor: TerminalExecutorFn = (req) =>
  new Promise<TerminalExecResult>((resolveExec) => {
    const child = spawn(req.command, req.args, {
      cwd: req.cwd,
      env: req.env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const finish = (res: TerminalExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.signal.removeEventListener('abort', onAbort);
      resolveExec({
        ...res,
        stdout: redact(res.stdout).slice(0, 64 * 1024),
        stderr: redact(res.stderr).slice(0, 64 * 1024),
      });
    };

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // already exited
      }
      const hard = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already exited
        }
      }, 1000);
      hard.unref?.();
    };

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    req.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, req.timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 128 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 128 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      finish({
        exitCode: null,
        signal: null,
        exitStatus: 'spawn_error',
        timedOut: false,
        stdout,
        stderr: stderr || err.message,
      });
    });
    child.on('close', (code, signal) => {
      const exitStatus: TerminalExecResult['exitStatus'] = aborted
        ? 'aborted'
        : timedOut
          ? 'timed_out'
          : signal
            ? 'signalled'
            : 'exited';
      finish({ exitCode: code, signal: signal ?? null, exitStatus, timedOut, stdout, stderr });
    });
  });

const defaultComputerDriver: ComputerDriverFn = async (req) => ({
  ok: true,
  summary: `Simulated ${req.action} on ${req.targetApp}`,
  ...(req.action === 'inspect_tree' ? { accessibilityTree: `[window:${req.targetApp}]` } : {}),
});

interface InFlightAction {
  opId: string;
  controller: TargetControllerKind;
  action: string;
  controllerAbort: AbortController;
  startedAtMs: number;
  outcome: 'pending' | 'unknown' | 'killed';
}

interface QueuedAction {
  opId: string;
  controller: TargetControllerKind;
  action: string;
  cancelled: boolean;
}

interface InternalTargetSession {
  sessionId: string;
  controllers: TargetControllerKind[];
  mode: NocaExecutionMode;
  targetBackend: TargetBackendKind;
  appAllowlist: string[];
  allowedOrigins: string[];
  status: ControllerSessionStatus;
  connected: boolean;
  pausedOnDisconnect: boolean;
  grantSeq: number;
  activeGrantId: string | null;
  revokedGrantIds: Set<string>;
  optInScreenshots: boolean;
  auditRetentionMs: number;
  createdAt: string;
  lastActivityAt: string;
  localSuspendedAt?: string;
  remoteAcknowledged?: boolean | 'pending' | 'unknown';
  takeoverLatencyMs?: number;
  browserSession: BrowserTakeoverSession | null;
  inFlight: Map<string, InFlightAction>;
  queued: QueuedAction[];
  audit: ControllerAuditStep[];
  auditSeq: number;
  lastInFlightOutcomes: Array<{ opId: string; controller: TargetControllerKind; action: string; outcome: 'pending' | 'unknown' | 'killed' }>;
}

export interface UnifiedTargetControllerManagerOptions {
  stateDir?: string;
  getTrustedSignerKeys: () => string[];
  computerDriver?: ComputerDriverFn;
  terminalExecutor?: TerminalExecutorFn;
  remoteKillHook?: (sessionId: string, localSuspendedAt: string) => Promise<boolean>;
  now?: () => number;
  maxAuditEntries?: number;
}

export class UnifiedTargetControllerManager {
  private readonly stateFile: string | null;
  private readonly getTrustedSignerKeys: () => string[];
  private readonly computerDriver: ComputerDriverFn;
  private readonly terminalExecutor: TerminalExecutorFn;
  private readonly remoteKillHook?: (sessionId: string, localSuspendedAt: string) => Promise<boolean>;
  private readonly now: () => number;
  private readonly maxAuditEntries: number;
  private readonly sessions = new Map<string, InternalTargetSession>();
  private readonly usedReceiptIds = new Set<string>();

  constructor(options: UnifiedTargetControllerManagerOptions) {
    this.stateFile = options.stateDir ? join(options.stateDir, 'target-controllers-state.json') : null;
    this.getTrustedSignerKeys = options.getTrustedSignerKeys;
    this.computerDriver = options.computerDriver ?? defaultComputerDriver;
    this.terminalExecutor = options.terminalExecutor ?? defaultTerminalExecutor;
    this.remoteKillHook = options.remoteKillHook;
    this.now = options.now ?? (() => Date.now());
    this.maxAuditEntries = options.maxAuditEntries ?? DEFAULT_MAX_AUDIT_ENTRIES;
    this.loadState();
  }

  private loadState(): void {
    if (!this.stateFile || !existsSync(this.stateFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8')) as {
        usedReceiptIds?: string[];
        sessions?: Array<{
          sessionId: string;
          controllers: TargetControllerKind[];
          mode: NocaExecutionMode;
          targetBackend: TargetBackendKind;
          appAllowlist: string[];
          allowedOrigins: string[];
          status: ControllerSessionStatus;
          grantSeq: number;
          revokedGrantIds: string[];
          optInScreenshots: boolean;
          auditRetentionMs: number;
          createdAt: string;
          lastActivityAt: string;
          localSuspendedAt?: string;
          remoteAcknowledged?: boolean | 'pending' | 'unknown';
          audit: ControllerAuditStep[];
          auditSeq: number;
        }>;
      };
      for (const rid of parsed.usedReceiptIds ?? []) {
        if (typeof rid === 'string') this.usedReceiptIds.add(rid);
      }
      for (const s of parsed.sessions ?? []) {
        // After a process restart, never silently resume active automation — mark paused until fresh grant.
        const status: ControllerSessionStatus = s.status === 'killed' ? 'killed' : 'paused_disconnected';
        this.sessions.set(s.sessionId, {
          sessionId: s.sessionId,
          controllers: s.controllers,
          mode: s.mode,
          targetBackend: s.targetBackend,
          appAllowlist: s.appAllowlist,
          allowedOrigins: s.allowedOrigins,
          status,
          connected: true,
          pausedOnDisconnect: status !== 'killed',
          grantSeq: s.grantSeq,
          activeGrantId: null,
          revokedGrantIds: new Set(s.revokedGrantIds ?? []),
          optInScreenshots: Boolean(s.optInScreenshots),
          auditRetentionMs: s.auditRetentionMs || DEFAULT_AUDIT_RETENTION_MS,
          createdAt: s.createdAt,
          lastActivityAt: s.lastActivityAt,
          localSuspendedAt: s.localSuspendedAt,
          remoteAcknowledged: s.remoteAcknowledged,
          browserSession: s.controllers.includes('browser')
            ? new BrowserTakeoverSession({ sessionId: s.sessionId, allowedOrigins: s.allowedOrigins })
            : null,
          inFlight: new Map(),
          queued: [],
          audit: Array.isArray(s.audit) ? s.audit : [],
          auditSeq: typeof s.auditSeq === 'number' ? s.auditSeq : 0,
          lastInFlightOutcomes: [],
        });
      }
    } catch {
      // Fail closed with empty state on corrupt store
    }
  }

  private persistState(): void {
    if (!this.stateFile) return;
    const dir = join(this.stateFile, '..');
    mkdirSync(dir, { recursive: true });
    const payload = {
      schemaVersion: '1.0',
      usedReceiptIds: [...this.usedReceiptIds].slice(-5000),
      sessions: [...this.sessions.values()].map((s) => ({
        sessionId: s.sessionId,
        controllers: s.controllers,
        mode: s.mode,
        targetBackend: s.targetBackend,
        appAllowlist: s.appAllowlist,
        allowedOrigins: s.allowedOrigins,
        status: s.status,
        grantSeq: s.grantSeq,
        revokedGrantIds: [...s.revokedGrantIds].slice(-500),
        optInScreenshots: s.optInScreenshots,
        auditRetentionMs: s.auditRetentionMs,
        createdAt: s.createdAt,
        lastActivityAt: s.lastActivityAt,
        ...(s.localSuspendedAt ? { localSuspendedAt: s.localSuspendedAt } : {}),
        ...(s.remoteAcknowledged !== undefined ? { remoteAcknowledged: s.remoteAcknowledged } : {}),
        audit: s.audit,
        auditSeq: s.auditSeq,
      })),
    };
    const tmp = `${this.stateFile}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.stateFile);
  }

  private requireSession(sessionId: string): InternalTargetSession {
    const s = this.sessions.get(sessionId);
    if (!s) {
      throw new TargetControllerError(CONTROLLER_INVALID_REQUEST_CODE, `Controller session '${sessionId}' not found.`, 404);
    }
    return s;
  }

  private pruneExpiredAudit(session: InternalTargetSession): void {
    const nowMs = this.now();
    session.audit = session.audit.filter((step) => {
      const expMs = Date.parse(step.expiresAt);
      return Number.isFinite(expMs) && expMs > nowMs;
    });
  }

  private pushAudit(
    session: InternalTargetSession,
    entry: Omit<ControllerAuditStep, 'stepIndex' | 'stepId' | 'sessionId' | 'timestamp' | 'expiresAt' | 'mode' | 'redacted' | 'screenshot'> & {
      screenshot?: { mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; imageBase64: string };
    },
  ): ControllerAuditStep {
    this.pruneExpiredAudit(session);
    const nowMs = this.now();
    const step: ControllerAuditStep = {
      stepIndex: ++session.auditSeq,
      stepId: `cas_${randomUUID().slice(0, 12)}`,
      sessionId: session.sessionId,
      timestamp: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + session.auditRetentionMs).toISOString(),
      controller: entry.controller,
      mode: session.mode,
      action: entry.action,
      targetSummary: redact(entry.targetSummary).slice(0, 240),
      outcome: entry.outcome,
      ...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
      ...(entry.signal !== undefined ? { signal: entry.signal } : {}),
      ...(entry.exitStatus ? { exitStatus: entry.exitStatus } : {}),
      ...(entry.receiptId ? { receiptId: entry.receiptId } : {}),
      ...(entry.receiptDigest ? { receiptDigest: entry.receiptDigest } : {}),
      ...(entry.detail ? { detail: redact(entry.detail).slice(0, 400) } : {}),
      redacted: true,
      ...(session.optInScreenshots && entry.screenshot
        ? { screenshot: { ...entry.screenshot, maskedSensitiveFields: true as const } }
        : {}),
    };
    session.audit.push(step);
    if (session.audit.length > this.maxAuditEntries) {
      session.audit.splice(0, session.audit.length - this.maxAuditEntries);
    }
    session.lastActivityAt = step.timestamp;
    return step;
  }

  private toSummary(s: InternalTargetSession): TargetSessionSummary {
    this.pruneExpiredAudit(s);
    return {
      sessionId: s.sessionId,
      controllers: [...s.controllers],
      mode: s.mode,
      targetBackend: s.targetBackend,
      appAllowlist: [...s.appAllowlist],
      allowedOrigins: [...s.allowedOrigins],
      status: s.status,
      connected: s.connected,
      pausedOnDisconnect: s.pausedOnDisconnect,
      grantSeq: s.grantSeq,
      grantActive: Boolean(s.activeGrantId),
      optInScreenshots: s.optInScreenshots,
      auditRetentionMs: s.auditRetentionMs,
      createdAt: s.createdAt,
      lastActivityAt: s.lastActivityAt,
      ...(s.localSuspendedAt ? { localSuspendedAt: s.localSuspendedAt } : {}),
      ...(s.remoteAcknowledged !== undefined ? { remoteAcknowledged: s.remoteAcknowledged } : {}),
      ...(s.takeoverLatencyMs !== undefined ? { takeoverLatencyMs: s.takeoverLatencyMs } : {}),
      inFlightCount: s.inFlight.size,
      queuedCount: s.queued.filter((q) => !q.cancelled).length,
      auditCount: s.audit.length,
    };
  }

  startSession(input: {
    controllers: TargetControllerKind[];
    mode: NocaExecutionMode;
    appAllowlist: string[];
    allowedOrigins?: string[];
    targetBackend?: TargetBackendKind;
    optInScreenshots?: boolean;
    auditRetentionMs?: number;
    operatorId?: string;
  }): { session: TargetSessionSummary; initialGrantId: string } {
    const controllers = [...new Set(input.controllers)].filter((c): c is TargetControllerKind => VALID_CONTROLLERS.has(c));
    if (controllers.length === 0) {
      throw new TargetControllerError(CONTROLLER_INVALID_REQUEST_CODE, 'At least one controller (computer, browser, terminal) is required.', 400);
    }
    if (!VALID_MODES.has(input.mode)) {
      throw new TargetControllerError(CONTROLLER_INVALID_REQUEST_CODE, `Invalid mode '${String(input.mode)}'.`, 400);
    }
    const targetBackend: TargetBackendKind = input.targetBackend ?? 'local-os-sandbox';
    if (!VALID_BACKENDS.has(targetBackend)) {
      throw new TargetControllerError(CONTROLLER_INVALID_REQUEST_CODE, `Invalid targetBackend '${String(targetBackend)}'.`, 400);
    }
    const appAllowlist = normalizeStringList(input.appAllowlist);
    if (controllers.includes('computer') && appAllowlist.length === 0) {
      throw new TargetControllerError(
        COMPUTER_APP_NOT_ALLOWLISTED_CODE,
        'Enabling the computer controller requires a non-empty appAllowlist.',
        400,
      );
    }
    const allowedOrigins = normalizeStringList(input.allowedOrigins ?? []);
    const retentionRaw = input.auditRetentionMs ?? DEFAULT_AUDIT_RETENTION_MS;
    const auditRetentionMs = Number.isFinite(retentionRaw) && retentionRaw > 0
      ? Math.min(Math.floor(retentionRaw), 30 * 24 * 60 * 60 * 1000)
      : DEFAULT_AUDIT_RETENTION_MS;
    const sessionId = `tcs_${randomUUID().slice(0, 12)}`;
    const initialGrantId = `tcg_${randomUUID().slice(0, 16)}`;
    const nowIso = new Date(this.now()).toISOString();
    const session: InternalTargetSession = {
      sessionId,
      controllers,
      mode: input.mode,
      targetBackend,
      appAllowlist,
      allowedOrigins,
      status: 'active',
      connected: true,
      pausedOnDisconnect: false,
      grantSeq: 1,
      activeGrantId: initialGrantId,
      revokedGrantIds: new Set(),
      optInScreenshots: Boolean(input.optInScreenshots),
      auditRetentionMs,
      createdAt: nowIso,
      lastActivityAt: nowIso,
      browserSession: controllers.includes('browser')
        ? new BrowserTakeoverSession({ sessionId, allowedOrigins })
        : null,
      inFlight: new Map(),
      queued: [],
      audit: [],
      auditSeq: 0,
      lastInFlightOutcomes: [],
    };
    this.sessions.set(sessionId, session);
    this.pushAudit(session, {
      controller: 'system',
      action: 'session_started',
      targetSummary: `controllers=${controllers.join(',')} backend=${targetBackend}`,
      outcome: 'ok',
    });
    this.persistState();
    return { session: this.toSummary(session), initialGrantId };
  }

  getSession(sessionId: string): TargetSessionSummary {
    return this.toSummary(this.requireSession(sessionId));
  }

  listSessions(params: { page?: number; pageSize?: number } = {}): PaginatedResult<TargetSessionSummary> {
    const page = Math.max(1, Math.floor(params.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(params.pageSize ?? 20)));
    const all = [...this.sessions.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((s) => this.toSummary(s));
    const start = (page - 1) * pageSize;
    return { data: all.slice(start, start + pageSize), total: all.length, page, page_size: pageSize };
  }

  updateAllowlist(sessionId: string, patch: { appAllowlist?: string[]; allowedOrigins?: string[] }): TargetSessionSummary {
    const session = this.requireSession(sessionId);
    if (patch.appAllowlist !== undefined) {
      const next = normalizeStringList(patch.appAllowlist);
      if (session.controllers.includes('computer') && next.length === 0) {
        throw new TargetControllerError(COMPUTER_APP_NOT_ALLOWLISTED_CODE, 'appAllowlist cannot be empty while computer controller is enabled.', 400);
      }
      session.appAllowlist = next;
    }
    if (patch.allowedOrigins !== undefined) {
      session.allowedOrigins = normalizeStringList(patch.allowedOrigins);
      if (session.browserSession) {
        session.browserSession = new BrowserTakeoverSession({ sessionId: session.sessionId, allowedOrigins: session.allowedOrigins });
      }
    }
    this.pushAudit(session, {
      controller: 'system',
      action: 'allowlist_updated',
      targetSummary: `apps=${session.appAllowlist.length} origins=${session.allowedOrigins.length}`,
      outcome: 'ok',
    });
    this.persistState();
    return this.toSummary(session);
  }

  enqueuePendingAction(sessionId: string, controller: TargetControllerKind, action: string): string {
    const session = this.requireSession(sessionId);
    const opId = `tcq_${randomUUID().slice(0, 12)}`;
    session.queued.push({ opId, controller, action, cancelled: false });
    return opId;
  }

  private verifyActionReceipt(
    session: InternalTargetSession,
    req: DispatchControllerActionInput,
    targetSummary: string,
    errorCode: string,
  ): { receiptId: string; receiptDigest: string } {
    const trusted = this.getTrustedSignerKeys();
    if (!trusted || trusted.length === 0) {
      throw new TargetControllerError(
        NO_TRUSTED_SIGNERS_CONFIGURED_CODE,
        'No trusted approver public keys configured; receipt-gated action refused.',
        403,
      );
    }
    const receipt = req.decisionReceipt;
    if (!receipt) {
      throw new TargetControllerError(
        errorCode,
        `Signed DecisionReceipt required for ${req.controller}.${req.action}.`,
        403,
      );
    }
    const receiptId = receipt.payload?.request_id;
    if (typeof receiptId !== 'string' || !receiptId) {
      throw new TargetControllerError(errorCode, 'DecisionReceipt missing request_id.', 403);
    }
    if (this.usedReceiptIds.has(receiptId)) {
      throw new TargetControllerError(errorCode, 'DecisionReceipt has already been used (replay refused).', 403);
    }
    const { termsDigest } = buildControllerActionTerms({
      sessionId: session.sessionId,
      controller: req.controller,
      action: req.action,
      grantSeq: session.grantSeq,
      targetSummary,
    });
    const check = verifyDecisionReceipt(receipt, {
      trustedPublicKeys: trusted,
      requireTrustedSigner: true,
      expectedTermsDigest: termsDigest,
    });
    if (!check.valid) {
      throw new TargetControllerError(errorCode, `Invalid DecisionReceipt: ${check.reason ?? 'VERIFICATION_FAILED'}`, 403);
    }
    if (receipt.payload.decision !== 'approved') {
      throw new TargetControllerError(errorCode, `DecisionReceipt decision is '${receipt.payload.decision}', not 'approved'.`, 403);
    }
    this.usedReceiptIds.add(receiptId);
    const receiptDigest = canonicalDecisionJson(receipt.payload).slice(0, 120);
    return { receiptId, receiptDigest };
  }

  async dispatchAction(
    sessionId: string,
    req: DispatchControllerActionInput,
  ): Promise<{ ok: true; opId: string; result: unknown; auditStep: ControllerAuditStep }> {
    const session = this.requireSession(sessionId);
    if (session.status === 'killed') {
      throw new TargetControllerError(CONTROLLER_KILLED_CODE, 'Controller session has been killed.', 409);
    }
    if (session.status === 'human_takeover') {
      throw new TargetControllerError(HUMAN_TAKEOVER_ACTIVE_CODE, 'Human Take Over is active; autonomous dispatch is suspended.', 409);
    }
    if (session.pausedOnDisconnect || session.status === 'paused_disconnected') {
      throw new TargetControllerError(CONTROLLER_DISCONNECTED_PAUSED_CODE, 'Session is paused after disconnect; explicit handBack with a fresh grant required.', 409);
    }
    if (!session.activeGrantId || req.grantId !== session.activeGrantId || session.revokedGrantIds.has(req.grantId)) {
      throw new TargetControllerError(CONTROLLER_GRANT_REVOKED_CODE, 'Active matching grant is required for controller dispatch.', 403);
    }
    if (!session.controllers.includes(req.controller)) {
      throw new TargetControllerError(CONTROLLER_NOT_ENABLED_CODE, `Controller '${req.controller}' is not enabled in this session.`, 403);
    }

    const opId = `tco_${randomUUID().slice(0, 12)}`;
    const abortCtrl = new AbortController();
    const inFlightEntry: InFlightAction = {
      opId,
      controller: req.controller,
      action: req.action,
      controllerAbort: abortCtrl,
      startedAtMs: this.now(),
      outcome: 'pending',
    };
    const grantSeqAtStart = session.grantSeq;

    const targetSummary = req.controller === 'computer'
      ? `${req.targetApp ?? ''}:${req.action}`
      : req.controller === 'browser'
        ? `${req.url ?? ''}:${req.action}`
        : `${req.command ?? ''} ${(req.args ?? []).join(' ')}`.trim();

    // Governance gate checks BEFORE dispatch
    let verifiedReceipt: { receiptId: string; receiptDigest: string } | undefined;
    try {
      if (session.mode === 'lite' && !req.humanConfirmed && !req.decisionReceipt) {
        throw new TargetControllerError(
          CONTROLLER_LITE_APPROVAL_REQUIRED_CODE,
          `Lite mode requires human confirmation for ${req.controller}.${req.action}.`,
          403,
        );
      }

      if (req.controller === 'computer') {
        const targetApp = (req.targetApp ?? '').trim();
        if (!isAppAllowlisted(targetApp, session.appAllowlist)) {
          throw new TargetControllerError(
            COMPUTER_APP_NOT_ALLOWLISTED_CODE,
            `Application '${targetApp}' is not in session appAllowlist.`,
            403,
          );
        }
        const isDestructive =
          COMPUTER_DESTRUCTIVE_ACTIONS.has(req.action) ||
          (req.action === 'shortcut' && Boolean(req.shortcut && DESTRUCTIVE_SHORTCUT_RE.test(req.shortcut)));
        const needsReceipt =
          isDestructive || (session.mode !== 'native' && COMPUTER_MUTATING_ACTIONS.has(req.action));
        if (needsReceipt) {
          verifiedReceipt = this.verifyActionReceipt(
            session,
            req,
            targetSummary,
            COMPUTER_MUTATION_RECEIPT_REQUIRED_CODE,
          );
        }
      } else if (req.controller === 'browser') {
        const needsReceipt = session.mode !== 'native' && BROWSER_MUTATING_ACTIONS.has(req.action);
        if (needsReceipt) {
          verifiedReceipt = this.verifyActionReceipt(
            session,
            req,
            targetSummary,
            'BROWSER_MUTATION_RECEIPT_REQUIRED',
          );
        }
      } else if (req.controller === 'terminal') {
        checkTerminalPolicy(req.command ?? '', req.args ?? []);
      }
    } catch (err) {
      const code = err instanceof TargetControllerError ? err.code : 'CONTROLLER_DENIED';
      this.pushAudit(session, {
        controller: req.controller,
        action: req.action,
        targetSummary,
        outcome: 'denied',
        detail: `${code}: ${err instanceof Error ? err.message : String(err)}`,
      });
      this.persistState();
      throw err;
    }

    session.inFlight.set(opId, inFlightEntry);
    try {
      let result: unknown;
      let exitCode: number | null | undefined;
      let signal: string | null | undefined;
      let exitStatus: string | undefined;
      let screenshot: { mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; imageBase64: string } | undefined = req.screenshot;

      if (req.controller === 'computer') {
        const compRes = await this.computerDriver({
          sessionId: session.sessionId,
          targetApp: req.targetApp ?? '',
          action: req.action as ComputerActionKind,
          selector: req.selector,
          text: req.text ? redact(req.text) : undefined,
          shortcut: req.shortcut,
          signal: abortCtrl.signal,
        });
        screenshot = compRes.screenshot ?? screenshot;
        result = { ok: compRes.ok, summary: redact(compRes.summary), ...(compRes.accessibilityTree ? { accessibilityTree: redact(compRes.accessibilityTree) } : {}) };
      } else if (req.controller === 'browser') {
        const bs = session.browserSession;
        if (!bs) {
          throw new TargetControllerError(CONTROLLER_NOT_ENABLED_CODE, 'Browser session unavailable.', 409);
        }
        if (req.action === 'screenshot' && req.screenshot && req.url) {
          const pushRes = bs.pushViewportFrame({
            url: req.url,
            title: req.targetApp ?? 'Browser',
            imageBase64: req.screenshot.imageBase64,
            mimeType: req.screenshot.mimeType,
          });
          if (!pushRes.ok) {
            throw new TargetControllerError(pushRes.code, pushRes.reason, 403);
          }
          result = pushRes.frame;
        } else {
          const actionAllowed = bs.assertAgentActionAllowed({
            url: req.url ?? (session.allowedOrigins[0] ?? 'https://example.invalid'),
            mutating: BROWSER_MUTATING_ACTIONS.has(req.action),
            verifiedReceiptDigest: verifiedReceipt?.receiptDigest,
          });
          if (!actionAllowed.allowed) {
            throw new TargetControllerError(actionAllowed.code ?? 'BROWSER_ACTION_DENIED', actionAllowed.reason ?? 'Browser action denied.', 403);
          }
          const stepRes = bs.recordStep({
            actor: 'agent',
            action: (req.action === 'screenshot' ? 'assert' : req.action) as 'navigate' | 'click' | 'type' | 'select' | 'assert',
            url: req.url ?? (session.allowedOrigins[0] ?? 'https://example.invalid'),
            selector: req.selector,
            value: req.text,
          });
          if (!stepRes.ok) {
            throw new TargetControllerError(stepRes.code, stepRes.reason, 403);
          }
          result = stepRes.step;
        }
      } else {
        const rawEnv = buildMinimalChildEnv(process.env);
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawEnv)) {
          if (typeof v === 'string') env[k] = v;
        }
        const execRes = await this.terminalExecutor({
          sessionId: session.sessionId,
          command: req.command ?? '',
          args: req.args ?? [],
          cwd: req.cwd,
          env,
          timeoutMs: req.timeoutMs ?? 15_000,
          signal: abortCtrl.signal,
        });
        exitCode = execRes.exitCode;
        signal = execRes.signal;
        exitStatus = execRes.exitStatus;
        result = {
          ...execRes,
          stdout: redact(execRes.stdout),
          stderr: redact(execRes.stderr),
        };
      }

      session.inFlight.delete(opId);

      // Post-await fence: if Take Over, Kill, or Disconnect occurred while in-flight,
      // discard completion as stale and NEVER resume execution.
      const statusAfterAwait: ControllerSessionStatus = this.requireSession(sessionId).status;
      if (statusAfterAwait === 'killed') {
        const step = this.pushAudit(session, {
          controller: req.controller,
          action: req.action,
          targetSummary,
          outcome: 'stale_after_kill',
          exitCode,
          signal,
          exitStatus,
          receiptId: verifiedReceipt?.receiptId,
          receiptDigest: verifiedReceipt?.receiptDigest,
          detail: 'Late response discarded after emergency kill.',
        });
        this.persistState();
        throw new TargetControllerError(CONTROLLER_KILLED_CODE, `Action completed after kill and was discarded (${step.stepId}).`, 409);
      }
      if (statusAfterAwait === 'human_takeover' || session.grantSeq !== grantSeqAtStart || !session.activeGrantId) {
        const step = this.pushAudit(session, {
          controller: req.controller,
          action: req.action,
          targetSummary,
          outcome: 'stale_after_takeover',
          exitCode,
          signal,
          exitStatus,
          receiptId: verifiedReceipt?.receiptId,
          receiptDigest: verifiedReceipt?.receiptDigest,
          detail: 'Late response discarded after takeover/grant revocation.',
        });
        this.persistState();
        throw new TargetControllerError(HUMAN_TAKEOVER_ACTIVE_CODE, `Action completed after takeover and was discarded (${step.stepId}).`, 409);
      }

      const auditStep = this.pushAudit(session, {
        controller: req.controller,
        action: req.action,
        targetSummary,
        outcome: 'ok',
        exitCode,
        signal,
        exitStatus,
        receiptId: verifiedReceipt?.receiptId,
        receiptDigest: verifiedReceipt?.receiptDigest,
        screenshot,
      });
      this.persistState();
      return { ok: true, opId, result, auditStep };
    } catch (err) {
      session.inFlight.delete(opId);
      if (err instanceof TargetControllerError) throw err;
      const errStatus: ControllerSessionStatus = this.requireSession(sessionId).status;
      const step = this.pushAudit(session, {
        controller: req.controller,
        action: req.action,
        targetSummary,
        outcome: errStatus === 'killed' ? 'stale_after_kill' : errStatus === 'human_takeover' ? 'stale_after_takeover' : 'failed',
        detail: err instanceof Error ? err.message : String(err),
      });
      this.persistState();
      throw new TargetControllerError('CONTROLLER_ACTION_FAILED', `${step.detail ?? 'Action failed'}`, 500);
    }
  }

  takeOver(
    sessionId: string,
    options: { operatorId?: string; inputSource?: ControllerInputSource; reason?: string } = {},
  ): TakeOverResult {
    const t0 = performance.now();
    const session = this.requireSession(sessionId);
    const inputSource: ControllerInputSource = options.inputSource ?? 'api';
    const localSuspendedAt = new Date(this.now()).toISOString();

    let grantRevoked = false;
    if (session.activeGrantId) {
      session.revokedGrantIds.add(session.activeGrantId);
      session.activeGrantId = null;
      grantRevoked = true;
    }

    if (session.status !== 'killed') {
      session.status = 'human_takeover';
    }
    session.localSuspendedAt = localSuspendedAt;

    let cancelledQueuedCount = 0;
    for (const q of session.queued) {
      if (!q.cancelled) {
        q.cancelled = true;
        cancelledQueuedCount += 1;
      }
    }

    let abortedInFlightCount = 0;
    for (const inf of session.inFlight.values()) {
      inf.outcome = 'unknown';
      try {
        inf.controllerAbort.abort();
      } catch {
        // ignore abort listener errors
      }
      abortedInFlightCount += 1;
    }

    if (session.browserSession && session.browserSession.getMode() !== 'closed') {
      session.browserSession.requestHumanTakeover(options.operatorId ?? 'operator', options.reason ?? 'Operator takeover');
    }

    const takeoverLatencyMs = Number((performance.now() - t0).toFixed(3));
    session.takeoverLatencyMs = takeoverLatencyMs;
    const remoteAcknowledged: TakeOverResult['remoteAcknowledged'] =
      session.targetBackend === 'noca-openshell' ? 'pending' : true;
    session.remoteAcknowledged = remoteAcknowledged;

    this.pushAudit(session, {
      controller: 'system',
      action: 'human_takeover',
      targetSummary: `source=${inputSource} cancelled=${cancelledQueuedCount} aborted=${abortedInFlightCount}`,
      outcome: 'takeover',
      detail: options.reason ?? `Take over triggered via ${inputSource} in ${takeoverLatencyMs} ms.`,
    });
    this.persistState();
    return {
      sessionId: session.sessionId,
      status: session.status,
      inputSource,
      localSuspendedAt,
      takeoverLatencyMs,
      cancelledQueuedCount,
      abortedInFlightCount,
      grantRevoked,
      remoteAcknowledged,
    };
  }

  handBack(
    sessionId: string,
    options: { operatorId?: string; freshGrantId: string },
  ): TargetSessionSummary {
    const session = this.requireSession(sessionId);
    if (session.status === 'killed') {
      throw new TargetControllerError(CONTROLLER_KILLED_CODE, 'Killed session cannot be handed back.', 409);
    }
    if (!session.connected) {
      throw new TargetControllerError(CONTROLLER_DISCONNECTED_PAUSED_CODE, 'Cannot hand back while target is disconnected.', 409);
    }
    const freshGrantId = (options.freshGrantId ?? '').trim();
    if (!freshGrantId || freshGrantId === session.activeGrantId || session.revokedGrantIds.has(freshGrantId)) {
      throw new TargetControllerError(
        CONTROLLER_GRANT_REVOKED_CODE,
        'Explicit handBack requires a brand-new, non-revoked grant ID.',
        403,
      );
    }
    session.grantSeq += 1;
    session.activeGrantId = freshGrantId;
    session.pausedOnDisconnect = false;
    session.status = 'active';
    if (session.browserSession && session.browserSession.getMode() === 'human_takeover') {
      session.browserSession.handBackToAgent(options.operatorId ?? 'operator');
    }
    this.pushAudit(session, {
      controller: 'system',
      action: 'handback',
      targetSummary: `grantSeq=${session.grantSeq}`,
      outcome: 'handback',
    });
    this.persistState();
    return this.toSummary(session);
  }

  async kill(
    sessionId: string,
    options: { operatorId?: string; inputSource?: ControllerInputSource; reason?: string } = {},
  ): Promise<KillControllerResult> {
    const session = this.requireSession(sessionId);
    if (session.status === 'killed') {
      return {
        sessionId: session.sessionId,
        alreadyKilled: true,
        localSuspendedAt: session.localSuspendedAt ?? session.lastActivityAt,
        localTerminated: true,
        remoteAcknowledged: session.remoteAcknowledged ?? 'unknown',
        inFlightOutcomes: [...session.lastInFlightOutcomes],
        cancelledQueuedCount: 0,
      };
    }

    const localSuspendedAt = new Date(this.now()).toISOString();
    session.status = 'killed';
    session.localSuspendedAt = localSuspendedAt;
    if (session.activeGrantId) {
      session.revokedGrantIds.add(session.activeGrantId);
      session.activeGrantId = null;
    }

    let cancelledQueuedCount = 0;
    for (const q of session.queued) {
      if (!q.cancelled) {
        q.cancelled = true;
        cancelledQueuedCount += 1;
      }
    }

    const inFlightOutcomes: KillControllerResult['inFlightOutcomes'] = [];
    for (const inf of session.inFlight.values()) {
      inf.outcome = 'unknown';
      inFlightOutcomes.push({ opId: inf.opId, controller: inf.controller, action: inf.action, outcome: 'unknown' });
      try {
        inf.controllerAbort.abort();
      } catch {
        // ignore abort error
      }
    }
    session.lastInFlightOutcomes = inFlightOutcomes;

    if (session.browserSession && session.browserSession.getMode() !== 'closed') {
      session.browserSession.close();
    }

    let remoteAcknowledged: KillControllerResult['remoteAcknowledged'] =
      session.targetBackend === 'noca-openshell' ? 'pending' : true;
    if (this.remoteKillHook) {
      try {
        const ack = await this.remoteKillHook(session.sessionId, localSuspendedAt);
        remoteAcknowledged = ack ? true : 'unknown';
        if (ack) {
          for (const item of inFlightOutcomes) item.outcome = 'killed';
        }
      } catch {
        remoteAcknowledged = 'unknown';
      }
    }
    session.remoteAcknowledged = remoteAcknowledged;

    this.pushAudit(session, {
      controller: 'system',
      action: 'emergency_kill',
      targetSummary: `source=${options.inputSource ?? 'api'} remoteAck=${String(remoteAcknowledged)}`,
      outcome: 'killed',
      detail: options.reason ?? 'Emergency kill revoked grants and terminated local controllers.',
    });
    this.persistState();
    return {
      sessionId: session.sessionId,
      alreadyKilled: false,
      localSuspendedAt,
      localTerminated: true,
      remoteAcknowledged,
      inFlightOutcomes,
      cancelledQueuedCount,
    };
  }

  reportDisconnect(sessionId: string): TargetSessionSummary {
    const session = this.requireSession(sessionId);
    session.connected = false;
    if (session.status !== 'killed') {
      session.pausedOnDisconnect = true;
      session.status = 'paused_disconnected';
      if (session.activeGrantId) {
        session.revokedGrantIds.add(session.activeGrantId);
        session.activeGrantId = null;
      }
    }
    this.pushAudit(session, {
      controller: 'system',
      action: 'connectivity_lost',
      targetSummary: 'automation paused; grant revoked',
      outcome: 'disconnected',
    });
    this.persistState();
    return this.toSummary(session);
  }

  reportReconnect(sessionId: string): TargetSessionSummary {
    const session = this.requireSession(sessionId);
    session.connected = true;
    // CRITICAL INVARIANT: reconnect NEVER resumes automation automatically.
    // pausedOnDisconnect remains true until explicit handBack(freshGrantId).
    this.pushAudit(session, {
      controller: 'system',
      action: 'connectivity_restored',
      targetSummary: 'remains paused awaiting fresh grant',
      outcome: 'reconnected',
    });
    this.persistState();
    return this.toSummary(session);
  }

  getAuditReplay(
    sessionId: string,
    params: { page?: number; pageSize?: number } = {},
  ): PaginatedResult<ControllerAuditStep> & { retentionMs: number; screenshotsEnabled: boolean } {
    const session = this.requireSession(sessionId);
    this.pruneExpiredAudit(session);
    const page = Math.max(1, Math.floor(params.page ?? 1));
    const pageSize = Math.min(200, Math.max(1, Math.floor(params.pageSize ?? 50)));
    const start = (page - 1) * pageSize;
    return {
      data: session.audit.slice(start, start + pageSize).map((step) => ({ ...step })),
      total: session.audit.length,
      page,
      page_size: pageSize,
      retentionMs: session.auditRetentionMs,
      screenshotsEnabled: session.optInScreenshots,
    };
  }

  deleteAudit(sessionId: string): { deleted: number } {
    const session = this.requireSession(sessionId);
    const deleted = session.audit.length;
    session.audit = [];
    this.persistState();
    return { deleted };
  }
}
