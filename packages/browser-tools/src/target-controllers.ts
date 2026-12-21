// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified 3-Controller Target Plane (Phase 37 / Sprint 37.3.0 / AO-37C).
 *
 * Computer (opt-in OS accessibility driver), Browser (`BrowserTakeoverSession` +
 * Teach-a-Skill recorder, optional CDP driver) and Terminal (allowlisted binaries,
 * argv-only spawn, process-group kill, pinned cwd, zero-credential env) controllers
 * under NOCA execution modes (`native`, `codex`, `lite`).
 *
 * Security invariants (each enforced server-side, never by a caller flag):
 * - Actions are validated against closed vocabularies (case-normalised); unknown
 *   actions are refused. Risk is classified from the action, selector/label, typed
 *   text, shortcut and terminal argv — never from a caller-chosen label.
 * - Receipt-gated actions need a trusted-signer `DecisionReceipt` whose
 *   `terms_digest` binds the FULL action (session, grant epoch, controller, action,
 *   target, URL, selector, sha256(text), shortcut, command, argv, cwd). Receipts
 *   expire, are verified before consumption and are consumed (single use) only
 *   after every other check passes.
 * - Lite mode needs a server-minted, single-use `confirmationId` bound to the same
 *   action digest and confirmed through a separate call.
 * - Grants are server-minted 128-bit random ids. Take Over / Kill / disconnect
 *   revoke the active grant, invalidate pending confirmations and abort in-flight
 *   actions; only an explicit hand back (from `human_takeover` or
 *   `paused_disconnected`) mints a fresh grant. Late completions never resume work.
 * - Kill is persisted before any remote call, remote calls are bounded by a
 *   timeout, and a killed session stays killed across restarts.
 * - Audit replay stores minimal redacted metadata only (never typed text, grant
 *   ids or tokens); screenshots are persisted only with an explicit opt-in AND a
 *   masking attestation; retention is enforced for every session on load and save.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join, parse as parsePath, posix as posixPath, resolve as resolvePath, sep } from 'node:path';
import {
  KILL_SWITCH_ACTIVE_CODE,
  assertNoWindowsSecretFileAccess,
  buildZeroCredentialChildEnv,
  canonicalDecisionJson,
  inspectSandboxEnv,
  redactSensitiveText,
  verifyDecisionReceipt,
  type DecisionReceipt,
  type KillSwitchController,
  type SandboxCredentialBroker,
  type SandboxEnvLeak,
} from '@agent-os-protocol/protocol-core';
import { BROWSER_TAKEOVER_ORIGIN_BLOCKED_CODE, BrowserTakeoverSession } from './takeover-and-recorder.js';
import { CdpBrowserTransport } from './cdp-transport.js';
import { checkCdpEndpointConfig, createCdpSessionBrowserDriver } from './cdp-session-driver.js';
import { createNativeOsComputerDriver } from './native-os-computer-driver.js';

// ---------------------------------------------------------------------------
// Codes
// ---------------------------------------------------------------------------

export const HUMAN_TAKEOVER_ACTIVE_CODE = 'HUMAN_TAKEOVER_ACTIVE' as const;
export const CONTROLLER_SESSION_KILLED_CODE = 'CONTROLLER_SESSION_KILLED' as const;
/** @deprecated alias of {@link CONTROLLER_SESSION_KILLED_CODE}. */
export const CONTROLLER_KILLED_CODE = CONTROLLER_SESSION_KILLED_CODE;
export const CONTROLLER_PAUSED_DISCONNECTED_CODE = 'CONTROLLER_PAUSED_DISCONNECTED' as const;
/** Same code as `@agent-os/local-sandbox`: a terminal child env failed the zero-credential check (spawn refused). */
export const SANDBOX_CREDENTIAL_LEAK_BLOCKED_CODE = 'SANDBOX_CREDENTIAL_LEAK_BLOCKED' as const;
/** The per-action proxy session token could not be issued (e.g. proxy not started); nothing was spawned. */
export const CONTROLLER_PROXY_UNAVAILABLE_CODE = 'CONTROLLER_PROXY_UNAVAILABLE' as const;
/** `lastVerification.source` recorded on the credential broker for every local terminal spawn. */
export const CONTROLLER_TERMINAL_ENV_SOURCE = 'controller-terminal' as const;
/** @deprecated alias of {@link CONTROLLER_PAUSED_DISCONNECTED_CODE}. */
export const CONTROLLER_DISCONNECTED_PAUSED_CODE = CONTROLLER_PAUSED_DISCONNECTED_CODE;
export const CONTROLLER_SESSION_NOT_FOUND_CODE = 'CONTROLLER_SESSION_NOT_FOUND' as const;
export const CONTROLLER_HANDBACK_INVALID_STATE_CODE = 'CONTROLLER_HANDBACK_INVALID_STATE' as const;
export const CONTROLLER_BACKEND_UNAVAILABLE_CODE = 'CONTROLLER_BACKEND_UNAVAILABLE' as const;
export const COMPUTER_DRIVER_UNAVAILABLE_CODE = 'COMPUTER_DRIVER_UNAVAILABLE' as const;
export const COMPUTER_MUTATION_RECEIPT_REQUIRED_CODE = 'COMPUTER_MUTATION_RECEIPT_REQUIRED' as const;
export const BROWSER_MUTATION_RECEIPT_REQUIRED_CODE = 'BROWSER_MUTATION_RECEIPT_REQUIRED' as const;
export const TERMINAL_RECEIPT_REQUIRED_CODE = 'TERMINAL_RECEIPT_REQUIRED' as const;
export const COMPUTER_APP_NOT_ALLOWLISTED_CODE = 'COMPUTER_APP_NOT_ALLOWLISTED' as const;
export const BROWSER_ORIGIN_BLOCKED_CODE = BROWSER_TAKEOVER_ORIGIN_BLOCKED_CODE;
export const CONTROLLER_NOT_ENABLED_CODE = 'CONTROLLER_NOT_ENABLED' as const;
export const CONTROLLER_GRANT_REVOKED_CODE = 'CONTROLLER_GRANT_REVOKED' as const;
/** 429: too many denied dispatches for one session (grant-less noise or refused grant-holder steps). */
export const CONTROLLER_DISPATCH_RATE_LIMITED_CODE = 'CONTROLLER_DISPATCH_RATE_LIMITED' as const;
export const CONTROLLER_LITE_APPROVAL_REQUIRED_CODE = 'CONTROLLER_LITE_APPROVAL_REQUIRED' as const;
export const CONTROLLER_CONFIRMATION_NOT_FOUND_CODE = 'CONTROLLER_CONFIRMATION_NOT_FOUND' as const;
export const CONTROLLER_CONFIRMATION_EXPIRED_CODE = 'CONTROLLER_CONFIRMATION_EXPIRED' as const;
export const CONTROLLER_TERMINAL_POLICY_DENIED_CODE = 'CONTROLLER_TERMINAL_POLICY_DENIED' as const;
export const CONTROLLER_INVALID_REQUEST_CODE = 'CONTROLLER_INVALID_REQUEST' as const;
export const CONTROLLER_SCREENSHOT_REFUSED_CODE = 'CONTROLLER_SCREENSHOT_REFUSED' as const;
export const NO_TRUSTED_SIGNERS_CONFIGURED_CODE = 'NO_TRUSTED_SIGNERS_CONFIGURED' as const;
export const CONTROLLER_KILL_SWITCH_ACTIVE_CODE = KILL_SWITCH_ACTIVE_CODE;
/** No OS sandbox is available for local terminal commands (and no explicit unsandboxed opt-in). */
export const TERMINAL_SANDBOX_UNAVAILABLE_CODE = 'SANDBOX_UNAVAILABLE' as const;
/** Action name the per-action proxy token authorises when a session has `proxyScopes`. */
export const CONTROLLER_TERMINAL_PROXY_ACTION = 'terminal.http' as const;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type TargetControllerKind = 'computer' | 'browser' | 'terminal';
export type NocaExecutionMode = 'native' | 'codex' | 'lite';
export type TargetBackendKind = 'local-os-sandbox' | 'docker' | 'noca-openshell';
export type ControllerSessionStatus = 'active' | 'human_takeover' | 'paused_disconnected' | 'killed';
export type ControllerInputSource = 'keyboard' | 'pointer' | 'api';
export type RemoteAckState = 'not_applicable' | 'pending' | 'acknowledged' | 'unknown' | 'failed';
export type ComputerActionKind = 'inspect_tree' | 'screenshot' | 'focus' | 'click' | 'type' | 'shortcut' | 'submit' | 'delete';
export type BrowserActionKind = 'navigate' | 'click' | 'type' | 'select' | 'assert' | 'screenshot';
export type TerminalActionKind = 'exec';
export type ScreenshotMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

export const TARGET_CONTROLLER_KINDS: readonly TargetControllerKind[] = ['computer', 'browser', 'terminal'];
export const NOCA_EXECUTION_MODES: readonly NocaExecutionMode[] = ['native', 'codex', 'lite'];
export const TARGET_BACKEND_KINDS: readonly TargetBackendKind[] = ['local-os-sandbox', 'docker', 'noca-openshell'];
export const COMPUTER_ACTION_KINDS: readonly ComputerActionKind[] = ['inspect_tree', 'screenshot', 'focus', 'click', 'type', 'shortcut', 'submit', 'delete'];
export const BROWSER_ACTION_KINDS: readonly BrowserActionKind[] = ['navigate', 'click', 'type', 'select', 'assert', 'screenshot'];
export const TERMINAL_ACTION_KINDS: readonly TerminalActionKind[] = ['exec'];

export class TargetControllerError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'TargetControllerError';
  }
}

/** Exact session view exposed over the API. Never contains grant ids, confirmation ids or tokens. */
export interface TargetSessionView {
  sessionId: string;
  status: ControllerSessionStatus;
  mode: NocaExecutionMode;
  controllers: TargetControllerKind[];
  targetBackend: TargetBackendKind;
  appAllowlist: string[];
  allowedOrigins: string[];
  grantActive: boolean;
  connected: boolean;
  pausedOnDisconnect: boolean;
  localSuspendedAt: string | null;
  stopTiming?: ControllerStopTimingRecord;
  remoteAcknowledged: RemoteAckState;
  inFlightCount: number;
  createdAt: string;
  updatedAt: string;
}

/** Diagnostic detail for in-process callers / tests (never sent over the API). */
export interface TargetSessionDetail extends TargetSessionView {
  grantSeq: number;
  terminalRoot: string | null;
  terminalHostRoot: string | null;
  proxyScopes: string[];
  optInScreenshots: boolean;
  auditRetentionMs: number;
  takeoverLatencyMs: number | null;
  pendingConfirmations: number;
  auditCount: number;
}

export type ControllerAuditOutcome =
  | 'ok'
  | 'failed'
  | 'timed_out'
  | 'signalled'
  | 'spawn_error'
  | 'killed'
  | 'aborted'
  | 'recorded_only'
  | 'simulated'
  | 'denied'
  | 'confirmation_required'
  | 'confirmed'
  | 'stale_after_takeover'
  | 'stale_after_disconnect'
  | 'stale_after_kill'
  | 'started'
  | 'takeover'
  | 'handback'
  | 'disconnected'
  | 'reconnected'
  | 'remote_ack'
  | 'allowlist_updated';

/** Exact audit replay step exposed over the API. */
export interface ControllerAuditStep {
  id: string;
  at: string;
  /**
   * `system` = session lifecycle (start, takeover, hand back, kill, Lite confirm, connectivity,
   * allowlist). `unknown` = a refused dispatch that named no valid controller (never `system`).
   */
  controller: TargetControllerKind | 'system' | 'unknown';
  action: string;
  outcome: ControllerAuditOutcome;
  /** Redacted + truncated. Never contains typed text, grant ids or tokens. */
  summary: string;
  inputSource?: ControllerInputSource;
  /** `receipt.payload_digest` of the consumed DecisionReceipt. */
  receiptDigest?: string;
  screenshotRef?: string;
}

export interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  page_size: number;
}

export type ControllerActionOutcome =
  | 'ok'
  | 'failed'
  | 'timed_out'
  | 'signalled'
  | 'spawn_error'
  | 'killed'
  | 'aborted'
  | 'recorded_only'
  | 'simulated';

export interface ControllerActionResult {
  ok: boolean;
  outcome: ControllerActionOutcome;
  exitCode?: number | null;
  exitSignal?: string | null;
  /** Redacted. */
  summary: string;
  /** Redacted terminal output (in-process callers only; the HTTP route returns only the contract fields). */
  stdout?: string;
  stderr?: string;
  accessibilityTree?: string;
}

export interface ControllerDispatchResult {
  result: ControllerActionResult;
  auditId: string;
  actionId: string;
}

export interface ComputerDriverRequest {
  sessionId: string;
  targetApp: string;
  action: ComputerActionKind;
  selector?: string;
  /** Raw text — redaction applies only to audit/summary, never to what the driver types. */
  text?: string;
  shortcut?: string;
  /**
   * The session's app/window allowlist. Real OS drivers enforce it against the window the OS
   * reports as focused (never the caller-supplied name). Missing → fail closed.
   */
  appAllowlist?: readonly string[];
  signal: AbortSignal;
}

/** Honest capability probe result for a computer driver (`available: false` → 501 at session start). */
export interface ComputerDriverAvailability {
  available: boolean;
  state: 'available' | 'unavailable' | 'probing';
  reason: string;
  platform?: string;
  backend?: string;
  probedAt?: string;
}

export interface ControllerScreenshotInput {
  mimeType: ScreenshotMimeType;
  imageBase64: string;
  /** Explicit attestation that sensitive fields were masked BEFORE this image reached the manager. */
  alreadyMasked?: boolean;
}

export interface ComputerDriverResult {
  ok: boolean;
  summary: string;
  /** Set when the driver observed the abort and did not complete the action. */
  aborted?: boolean;
  /** Machine-readable failure code (e.g. `COMPUTER_FOCUS_MISMATCH`). */
  code?: string;
  accessibilityTree?: string;
  screenshot?: ControllerScreenshotInput;
}

export interface ComputerDriver {
  /** `simulated` drivers are a test seam only: their results are never audited as `ok`. */
  readonly kind: 'os' | 'simulated';
  run(req: ComputerDriverRequest): Promise<ComputerDriverResult>;
  /** Cached capability probe. When present and not available, `computer` sessions are refused with 501. */
  availability?(): ComputerDriverAvailability;
  /** Re-run the capability probe now (the capability route awaits it when the cached result is stale). */
  probe?(): Promise<ComputerDriverAvailability>;
  /**
   * Actions this driver really performs on this host right now (from its probe). Without it every
   * vocabulary action counts as supported once the driver is available.
   */
  actionSupport?(): DriverActionSupport<ComputerActionKind>;
  /** Release per-session OS resources (called on kill / host dispose). */
  endSession?(sessionId: string): Promise<void> | void;
}

export interface BrowserDriverRequest {
  sessionId: string;
  action: BrowserActionKind;
  url: string;
  selector?: string;
  text?: string;
  /** The session's https origin allowlist; enforced on the requested AND the final (post-redirect) URL. Missing → fail closed. */
  allowedOrigins?: readonly string[];
  signal: AbortSignal;
}

export interface BrowserDriverResult {
  ok: boolean;
  summary: string;
  aborted?: boolean;
  /** Machine-readable failure code (e.g. `BROWSER_REDIRECT_BLOCKED`). */
  code?: string;
  screenshot?: ControllerScreenshotInput;
  /** Number of sensitive elements masked in-page before a screenshot was captured. */
  maskedElementsCount?: number;
}

/** Verified per-action support reported by a driver: `unsupported[action]` explains every action it cannot perform. */
export interface DriverActionSupport<A extends string> {
  supported: readonly A[];
  unsupported?: Partial<Record<A, string>>;
  /** Optional caveat shown with the capability (e.g. "element names need AT-SPI"). */
  note?: string;
}

/** Cached reachability of a driver's backing service (e.g. the CDP browser endpoint). */
export interface DriverAvailability {
  available: boolean;
  state: 'available' | 'unavailable' | 'probing';
  reason: string;
  probedAt?: string;
}

export interface BrowserDriver {
  readonly kind: 'cdp' | 'simulated';
  run(req: BrowserDriverRequest): Promise<BrowserDriverResult>;
  /** Cached reachability of the browser. When present and not available, browser actions are reported unavailable. */
  availability?(): DriverAvailability;
  /** Re-probe the browser now (bounded; never throws). */
  probe?(): Promise<DriverAvailability>;
  /** Actions this driver really performs. Without it every vocabulary action counts as supported. */
  actionSupport?(): DriverActionSupport<BrowserActionKind>;
  /** Close the session-owned target (called on kill / host dispose). */
  endSession?(sessionId: string): Promise<void> | void;
}

export type TerminalNetworkMode = 'isolated' | 'proxy-socket-only';

export interface TerminalExecRequest {
  sessionId: string;
  command: string;
  args: string[];
  /** Local: host path. Backends: path inside the backend (e.g. `/workspace/sub`). */
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal: AbortSignal;
  /** Session terminal root (same coordinate space as `cwd`). */
  root?: string;
  /** Validated host directory a host-mounting backend (Docker) binds at its container root. */
  hostRoot?: string;
  /** Network the command may use: `isolated` unless the session has proxy scopes. */
  network?: { mode: TerminalNetworkMode; proxySocketPath?: string; proxyUrl?: string };
}

export interface TerminalExecResult {
  exitCode: number | null;
  signal: string | null;
  exitStatus: 'exited' | 'signalled' | 'timed_out' | 'aborted' | 'spawn_error';
  timedOut: boolean;
  stdout: string;
  stderr: string;
  /** Process-group id the executor killed/reaped (diagnostic). */
  pid?: number;
  /** The remote backend lost connectivity / paused itself: the session must pause (fresh grant on hand back). */
  backendPaused?: boolean;
}

/** What the local terminal sandbox enforces (reported honestly in the Panel status). */
export interface TerminalSandboxStatus {
  driver: 'linux-bwrap' | 'macos-seatbelt' | 'windows-argv-guard' | 'unsandboxed-host' | 'unavailable' | 'custom';
  available: boolean;
  filesystemConfined: boolean;
  secretMasking: boolean;
  networkConfined: boolean;
  detail: string;
}

/** A launch plan produced by an OS sandbox (`createOsTerminalSandbox` in `@agent-os/local-sandbox`). */
export interface TerminalSandboxLaunch {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  networkMode: 'isolated' | 'proxy-socket-only' | 'unrestricted';
  cleanup?: () => void;
}

export interface TerminalSandbox {
  readonly status: TerminalSandboxStatus;
  /** Throws (refusing the launch) when the command cannot be confined. */
  prepare(req: { command: string; args: string[]; cwd: string; env: Record<string, string>; root?: string; network?: TerminalExecRequest['network'] }): TerminalSandboxLaunch;
}

export type TerminalExecutorFn = ((req: TerminalExecRequest) => Promise<TerminalExecResult>) & {
  /** Set by {@link createLocalTerminalExecutor}; custom executors are reported as `custom`. */
  sandboxStatus?: TerminalSandboxStatus;
};

/** A configured non-host target. Without one, `docker` / `noca-openshell` sessions are refused (501). */
export interface TargetBackendDriver {
  /** Runs commands INSIDE the backend — never on the host. */
  terminalExecutor?: TerminalExecutorFn;
  /**
   * The backend binds a validated HOST directory (the session `terminalRoot`, which must be inside
   * the workspace) at `containerRoot`; commands, cwd and policy then use the container path.
   */
  hostWorkspaceMount?: { containerRoot: string };
  /** The backend runs a local process (e.g. the docker CLI): build + verify the zero-credential env and issue the per-action token. */
  runsLocalProcess?: boolean;
  /** The backend can carry the credential proxy into its isolated network (session `proxyScopes`). */
  supportsProxyScopes?: boolean;
  /** Called after hand back minted a fresh grant (remote backends resume only then). */
  onFreshGrant?: (sessionId: string) => void;
  computerDriver?: ComputerDriver;
  browserDriver?: BrowserDriver;
  remoteKill?: (sessionId: string, localSuspendedAt: string) => Promise<boolean>;
  remoteTakeover?: (sessionId: string, localSuspendedAt: string) => Promise<boolean>;
}

export interface DispatchControllerActionInput {
  controller: string;
  action: string;
  grantId: string;
  /** Computer target application/window (must be allowlisted). */
  target?: string;
  url?: string;
  selector?: string;
  text?: string;
  shortcut?: string;
  command?: string;
  args?: string[];
  /** Terminal cwd; must resolve inside the session's terminal root. */
  cwd?: string;
  timeoutMs?: number;
  decisionReceipt?: DecisionReceipt;
  confirmationId?: string;
  screenshot?: ControllerScreenshotInput;
}

/** Everything a receipt / Lite confirmation binds. */
export interface ControllerActionBinding {
  sessionId: string;
  grantSeq: number;
  controller: TargetControllerKind;
  action: string;
  target: string | null;
  url: string | null;
  selector: string | null;
  textDigest: string | null;
  shortcut: string | null;
  command: string | null;
  args: string[] | null;
  cwd: string | null;
}

export interface ControllerActionTermsPayload extends ControllerActionBinding {
  schema: 'agent-os-controller-action-terms/v2';
}

export interface TakeOverResult {
  session: TargetSessionView;
  localSuspendedAt: string;
  remoteAcknowledged: RemoteAckState;
  takeoverLatencyMs: number;
  alreadySuspended: boolean;
  invalidatedPendingCount: number;
  abortedInFlightCount: number;
}

export type InFlightKillOutcome = 'killed' | 'unknown' | 'completed_before_kill';

export interface KillControllerResult {
  session: TargetSessionView;
  alreadyKilled: boolean;
  localSuspendedAt: string;
  remoteAcknowledged: RemoteAckState;
  inFlightOutcomes: Array<{ actionId: string; outcome: InFlightKillOutcome }>;
  invalidatedPendingCount: number;
}

export interface ControllerActionPreview {
  controller: TargetControllerKind;
  action: string;
  actionSummary: string;
  termsDigest: string;
  receiptRequired: boolean;
  receiptReasons: string[];
  confirmationRequired: boolean;
}

/**
 * What a controller can really do on this Panel, before any action is sent:
 * - `live`: a real driver / executor is configured and its probe (when it has one) succeeded;
 * - `simulated`: a test driver; nothing is executed and results are reported `simulated`;
 * - `recording-only`: browser without a CDP transport; steps are recorded for Teach-a-Skill, nothing runs;
 * - `unavailable`: no driver, an unconfigured backend, or a failed probe (`reason` says which).
 */
export type ControllerCapabilityKind = 'live' | 'simulated' | 'recording-only' | 'unavailable';

export interface ControllerActionCapability {
  action: string;
  enabled: boolean;
  /** Why the action is disabled (always set when `enabled` is false), or a caveat for an enabled one. */
  reason: string | null;
}

export interface ControllerCapability {
  controller: TargetControllerKind;
  kind: ControllerCapabilityKind;
  /** The driver / executor behind it: `cdp`, `native-os/linux-x11`, `linux-bwrap`, `docker`, `noca-openshell`, `simulated`, `none`, … */
  driver: string;
  /** Always set unless `kind` is `live`; for live controllers an optional caveat. */
  reason: string | null;
  actions: ControllerActionCapability[];
}

export interface BackendCapabilityDescriptor {
  targetBackend: TargetBackendKind;
  /** `local-os-sandbox` is always configured; `docker` / `noca-openshell` only with their opt-in env. */
  configured: boolean;
  reason: string | null;
  controllers: ControllerCapability[];
}

export const CONTROLLER_CAPABILITIES_SCHEMA = 'agent-os-controller-capabilities/v1' as const;

export interface ControllerCapabilityDescriptor {
  schema: typeof CONTROLLER_CAPABILITIES_SCHEMA;
  generatedAt: string;
  backends: BackendCapabilityDescriptor[];
}

export interface SessionCapabilityDescriptor {
  schema: typeof CONTROLLER_CAPABILITIES_SCHEMA;
  sessionId: string;
  targetBackend: TargetBackendKind;
  generatedAt: string;
  /** Only the controllers enabled in the session. */
  controllers: ControllerCapability[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_AUDIT_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_AUDIT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_AUDIT_ENTRIES = 2000;
const DEFAULT_TERMINAL_TIMEOUT_MS = 15_000;
export const MAX_TERMINAL_TIMEOUT_MS = 600_000;
const DEFAULT_RECEIPT_MAX_AGE_MS = 10 * 60 * 1000;
const RECEIPT_CLOCK_SKEW_MS = 60_000;
const CONFIRMATION_TTL_MS = 2 * 60 * 1000;
const MAX_PENDING_CONFIRMATIONS = 32;
const DEFAULT_REMOTE_TIMEOUT_MS = 5_000;
const DEFAULT_INFLIGHT_SETTLE_MS = 1_500;
export const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_CHARS = 32_768;
const MAX_FIELD_CHARS = 2_048;
const MAX_ARGS = 128;
const MAX_RESULT_SUMMARY_CHARS = 4_000;
const MAX_AUDIT_SUMMARY_CHARS = 240;
/**
 * Bounded audit ring, by eviction class (oldest first within a class):
 *
 * 1. `allowlist`: allowlist updates can be made without the operator factor (narrowing), so they are
 *    noise as far as eviction goes.
 * 2. `unauthenticated`: refused dispatches that carried no valid grant (missing / unknown / revoked)
 *    or named no valid controller. Anyone on loopback can produce these, so they are NEVER recorded
 *    as `system` lifecycle entries.
 * 3. `denied`: refused / confirmation-pending steps of the grant holder.
 * 4. `step`: real controller steps (executed, failed, interrupted, recorded).
 * 5. `lifecycle`: `controller: 'system'` session lifecycle (start, takeover, hand back, kill, Lite
 *    confirm, connectivity), evicted only after every other entry.
 *
 * Classes 1-3 each live in their own bounded share of the ring and are always evicted before any
 * real step or lifecycle entry, so no flood of refused requests can push evidence out.
 */
const ALLOWLIST_AUDIT_ACTION = 'allowlist_updated';
const MAX_ALLOWLIST_AUDIT_ENTRIES = 100;
const MAX_UNAUTHENTICATED_AUDIT_ENTRIES = 100;
/** Per-session token bucket for grant-less (factor-less) denied dispatches: past it the request answers 429 and is not audited. */
const DENIED_DISPATCH_BURST = 30;
const DENIED_DISPATCH_REFILL_PER_SEC = 2;

type AuditEvictionClass = 'allowlist' | 'unauthenticated' | 'denied' | 'step' | 'lifecycle';
const AUDIT_EVICTION_ORDER: readonly AuditEvictionClass[] = ['allowlist', 'unauthenticated', 'denied', 'step', 'lifecycle'];

interface AuditRingEntry {
  controller: string;
  action: string;
  outcome: string;
  noise?: 'unauthenticated';
}

function auditEvictionClass(step: AuditRingEntry): AuditEvictionClass {
  if (step.action === ALLOWLIST_AUDIT_ACTION && step.controller === 'system') return 'allowlist';
  if (step.noise === 'unauthenticated') return 'unauthenticated';
  if (step.controller === 'system') return 'lifecycle';
  if (step.outcome === 'denied' || step.outcome === 'confirmation_required') return 'denied';
  return 'step';
}

/** Same entries regardless of order (lists are already normalized and de-duplicated). */
function sameEntries(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const have = new Set(b);
  return a.every((v) => have.has(v));
}

/** Bounded audit ring: evict noise shares first, then refused steps, then real steps, lifecycle last. */
export function trimAuditRing(audit: AuditRingEntry[], maxEntries: number): void {
  const caps: Partial<Record<AuditEvictionClass, number>> = {
    allowlist: Math.max(1, Math.min(MAX_ALLOWLIST_AUDIT_ENTRIES, Math.floor(maxEntries / 4))),
    unauthenticated: Math.max(1, Math.min(MAX_UNAUTHENTICATED_AUDIT_ENTRIES, Math.floor(maxEntries / 4))),
    denied: Math.max(1, Math.floor(maxEntries / 4)),
  };
  const counts: Record<AuditEvictionClass, number> = { allowlist: 0, unauthenticated: 0, denied: 0, step: 0, lifecycle: 0 };
  const classes = audit.map(auditEvictionClass);
  for (const c of classes) counts[c] += 1;
  // Decide how many to drop per class: first everything above each share's cap, then (in eviction
  // order) whatever is still needed to fit maxEntries.
  const drop: Record<AuditEvictionClass, number> = { allowlist: 0, unauthenticated: 0, denied: 0, step: 0, lifecycle: 0 };
  let total = audit.length;
  for (const c of AUDIT_EVICTION_ORDER) {
    const cap = caps[c];
    if (cap !== undefined && counts[c] > cap) {
      drop[c] = counts[c] - cap;
      total -= drop[c];
    }
  }
  for (const c of AUDIT_EVICTION_ORDER) {
    if (total <= maxEntries) break;
    const available = counts[c] - drop[c];
    const n = Math.min(available, total - maxEntries);
    drop[c] += n;
    total -= n;
  }
  if (AUDIT_EVICTION_ORDER.every((c) => drop[c] === 0)) return;
  // Oldest first within each class: one stable pass.
  const kept: AuditRingEntry[] = [];
  for (let i = 0; i < audit.length; i++) {
    const c = classes[i];
    if (drop[c] > 0) {
      drop[c] -= 1;
      continue;
    }
    kept.push(audit[i]);
  }
  audit.splice(0, audit.length, ...kept);
}
const REVOKED_GRANT_MEMORY = 64;

/** Audit controller for a refused request: a known controller kind, else `unknown` (never `system`). */
function auditControllerOf(raw: unknown): TargetControllerKind | 'unknown' {
  return typeof raw === 'string' && TARGET_CONTROLLER_KINDS.includes(raw as TargetControllerKind) ? (raw as TargetControllerKind) : 'unknown';
}
const SCREENSHOT_MIME_TYPES = new Set<ScreenshotMimeType>(['image/png', 'image/jpeg', 'image/webp']);

const COMPUTER_ACTIONS = new Set<string>(COMPUTER_ACTION_KINDS);
const BROWSER_ACTIONS = new Set<string>(BROWSER_ACTION_KINDS);
const TERMINAL_ACTIONS = new Set<string>(TERMINAL_ACTION_KINDS);
const COMPUTER_MUTATING = new Set<string>(['click', 'type', 'shortcut', 'submit', 'delete']);
const COMPUTER_ALWAYS_DESTRUCTIVE = new Set<string>(['submit', 'delete']);
const BROWSER_MUTATING = new Set<string>(['click', 'type', 'select']);

/** Words in a selector / label / option that make a click or select destructive, irreversible or financial. */
const DESTRUCTIVE_WORD_RE =
  /\b(?:delet(?:e|es|ed|ing|ion)|remov(?:e|es|ed|ing|al)|erase[sd]?|erasing|destroy(?:s|ed|ing)?|drop(?:s|ped|ping)?|purg(?:e|es|ed|ing)|wip(?:e|es|ed|ing)|trash(?:es|ed|ing)?|empty(?:ing)?|discard(?:s|ed|ing)?|reset(?:s|ting)?|revok(?:e|es|ed|ing)|deactivat(?:e|es|ed|ing)|terminat(?:e|es|ed|ing)|uninstall(?:s|ed|ing)?|format(?:s|ted|ting)?|overwrit(?:e|es|ing)|send(?:s|ing)?|sent|submit(?:s|ted|ting)?|pay(?:s|ment|ments|ing)?|purchas(?:e|es|ed|ing)|buy(?:s|ing)?|checkout|check out|place order|transfer(?:s|red|ring)?|withdraw(?:s|al|ing)?|publish(?:es|ed|ing)?|deploy(?:s|ed|ing)?|merg(?:e|es|ed|ing)|approv(?:e|es|ed|al|ing)|confirm(?:s|ed|ing|ation)?|unsubscrib(?:e|es|ed|ing)|close account|cancel (?:account|subscription|order|plan)|factory reset|log ?out everywhere)\b/;

/** Normalise a selector / label for risk matching: split camelCase, lowercase, collapse separators. */
function normaliseRiskText(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function isDestructiveLabel(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return DESTRUCTIVE_WORD_RE.test(normaliseRiskText(raw));
}

const MODIFIER_SYNONYMS: Record<string, string> = {
  cmd: 'meta',
  command: 'meta',
  meta: 'meta',
  super: 'meta',
  win: 'meta',
  windows: 'meta',
  os: 'meta',
  '⌘': 'meta',
  ctrl: 'ctrl',
  control: 'ctrl',
  ctl: 'ctrl',
  '^': 'ctrl',
  alt: 'alt',
  option: 'alt',
  opt: 'alt',
  '⌥': 'alt',
  shift: 'shift',
  '⇧': 'shift',
};
const KEY_SYNONYMS: Record<string, string> = {
  return: 'enter',
  enter: 'enter',
  '↵': 'enter',
  del: 'delete',
  delete: 'delete',
  backspace: 'backspace',
  bksp: 'backspace',
  esc: 'escape',
  escape: 'escape',
};

/** Parse `Meta+Q`, `cmd + q`, `Alt + F4`, `ctrl-w` into a canonical `alt+ctrl+meta+shift+key` string. */
export function normalizeShortcut(raw: string): string {
  const compact = raw.trim().toLowerCase().replace(/\s+/g, '');
  if (!compact || compact.length > 64) {
    throw new TargetControllerError(CONTROLLER_INVALID_REQUEST_CODE, 'shortcut must be a non-empty key combination.', 400);
  }
  const parts = compact.split(/\+|(?<=[a-z⌘⌥⇧^])-(?=.)/).filter((p) => p.length > 0);
  if (parts.length === 0) {
    throw new TargetControllerError(CONTROLLER_INVALID_REQUEST_CODE, `Unparseable shortcut '${raw}'.`, 400);
  }
  const mods = new Set<string>();
  let key = '';
  for (const part of parts) {
    const mod = MODIFIER_SYNONYMS[part];
    if (mod) {
      mods.add(mod);
      continue;
    }
    if (key) {
      throw new TargetControllerError(CONTROLLER_INVALID_REQUEST_CODE, `Shortcut '${raw}' has more than one non-modifier key.`, 400);
    }
    if (!/^(?:[a-z0-9]|f(?:[1-9]|1[0-9]|2[0-4])|[a-z]+|[`~!@#$%&*()_=[\]{};:'",.<>/?\\|-])$/.test(part)) {
      throw new TargetControllerError(CONTROLLER_INVALID_REQUEST_CODE, `Unsupported key '${part}' in shortcut.`, 400);
    }
    key = KEY_SYNONYMS[part] ?? part;
  }
  if (!key) {
    throw new TargetControllerError(CONTROLLER_INVALID_REQUEST_CODE, `Shortcut '${raw}' has no key.`, 400);
  }
  return [...[...mods].sort(), key].join('+');
}

/** Destructive: submit (Enter), deletes, quit/close window/tab, force quit, Ctrl+Alt+Del. */
export function isDestructiveShortcut(canonical: string): boolean {
  const parts = canonical.split('+');
  const key = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));
  if (key === 'enter' || key === 'delete' || key === 'backspace') return true;
  const hasCommandMod = mods.has('meta') || mods.has('ctrl') || mods.has('alt');
  if (hasCommandMod && (key === 'q' || key === 'w' || key === 'f4')) return true;
  if (mods.has('alt') && (mods.has('meta') || mods.has('ctrl')) && key === 'escape') return true;
  return false;
}

// ---------------------------------------------------------------------------
// Terms / digests
// ---------------------------------------------------------------------------

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function digestTypedText(text: string): string {
  return sha256Hex(`agent-os-controller-text-v1:${text}`);
}

/** Terms a DecisionReceipt (and a Lite confirmation) must bind for one exact controller action. */
export function buildControllerActionTerms(binding: ControllerActionBinding): {
  terms: ControllerActionTermsPayload;
  termsDigest: string;
} {
  const terms: ControllerActionTermsPayload = {
    schema: 'agent-os-controller-action-terms/v2',
    sessionId: binding.sessionId,
    grantSeq: binding.grantSeq,
    controller: binding.controller,
    action: binding.action,
    target: binding.target,
    url: binding.url,
    selector: binding.selector,
    textDigest: binding.textDigest,
    shortcut: binding.shortcut,
    command: binding.command,
    args: binding.args ? [...binding.args] : null,
    cwd: binding.cwd,
  };
  const termsDigest = sha256Hex(`agent-os-controller-action-terms-v2:${canonicalDecisionJson(terms)}`);
  return { terms, termsDigest };
}

function mintId(prefix: string): string {
  return `${prefix}${randomBytes(16).toString('hex')}`;
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function redact(value: string): string {
  return redactSensitiveText(String(value ?? '')).text;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

// ---------------------------------------------------------------------------
// Terminal policy
// ---------------------------------------------------------------------------

/** Default terminal binary allowlist (bare basenames). Configurable per manager. */
export const DEFAULT_TERMINAL_ALLOWLIST: readonly string[] = [
  'git', 'node', 'npm', 'pnpm', 'yarn', 'tsc', 'tsx', 'python', 'python3',
  'ls', 'cat', 'echo', 'pwd', 'grep', 'rg', 'head', 'tail', 'wc', 'sort', 'uniq', 'diff',
  'mkdir', 'touch', 'cp', 'mv', 'rm', 'rmdir', 'curl', 'wget', 'which', 'date', 'true', 'false', 'printf',
];

/** Shells and command interpreters — never allowed (they re-open arbitrary command strings). */
const SHELL_BINARIES = new Set<string>([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish', 'csh', 'tcsh', 'yash', 'busybox', 'toybox',
  'pwsh', 'powershell', 'powershell_ise', 'cmd', 'command', 'wsl', 'wslhost', 'bash.exe', 'git-bash', 'nu', 'xonsh', 'elvish',
]);

/** Wrappers that execute another program — never allowed (they launder the real binary past the allowlist). */
const WRAPPER_BINARIES = new Set<string>([
  'env', 'nice', 'renice', 'nohup', 'xargs', 'sudo', 'sudoedit', 'doas', 'su', 'runuser', 'pkexec', 'timeout', 'gtimeout',
  'stdbuf', 'chroot', 'setsid', 'setpriv', 'time', 'watch', 'strace', 'ltrace', 'ionice', 'taskset', 'chrt', 'unbuffer',
  'script', 'exec', 'builtin', 'eval', 'source', 'start', 'runas', 'gsudo', 'flock', 'firejail', 'unshare', 'nsenter',
  'systemd-run', 'at', 'batch', 'crontab', 'parallel', 'dbus-launch', 'open', 'xdg-open', 'osascript', 'launchctl',
  'schtasks', 'wscript', 'cscript', 'mshta', 'rundll32', 'regsvr32', 'npx', 'pnpx', 'bunx', 'find', 'expect', 'tclsh',
]);

/** Interpreters: inline-code flags are denied and the script path must live inside the terminal root. */
const INTERPRETER_INLINE_FLAG: Record<string, RegExp> = {
  node: /^(?:-[a-z]*[epri][a-z]*|--(?:eval|print|require|import|loader|experimental-loader|interactive|inspect[\w-]*|env-file)(?:=.*)?)$/,
  nodejs: /^(?:-[a-z]*[epri][a-z]*|--(?:eval|print|require|import|loader|experimental-loader|interactive|inspect[\w-]*|env-file)(?:=.*)?)$/,
  tsx: /^(?:-[a-z]*[epri][a-z]*|--(?:eval|print|require|import|loader|experimental-loader|interactive|inspect[\w-]*|env-file|tsconfig)(?:=.*)?)$/,
  python: /^-[^-]*c/,
  perl: /^-[^-]*[eE]/,
  ruby: /^-[^-]*e/,
  php: /^-[^-]*r/,
  lua: /^-[^-]*e/,
  rscript: /^-e$|^--eval/,
  bun: /^(?:-e|--eval|-p|--print)(?:=.*)?$/,
  deno: /^(?:eval|repl)$/,
};
const SHELL_OPERATOR_ARGS = new Set<string>(['|', '||', '&', '&&', ';', ';;', '>', '>>', '<', '<<', '<<<', '|&', '2>', '2>&1', '&>']);
const FILE_MUTATORS = new Set<string>(['rm', 'rmdir', 'cp', 'mv', 'mkdir', 'touch', 'ln', 'chmod', 'chown', 'truncate', 'install']);
const NPM_RECEIPT_SUBCOMMANDS = new Set<string>([
  'publish', 'unpublish', 'deprecate', 'undeprecate', 'dist-tag', 'dist-tags', 'owner', 'author', 'access', 'adduser', 'add-user',
  'login', 'logout', 'token', 'team', 'org', 'profile', 'hook', 'star', 'unstar', 'config', 'set',
]);
const NPM_DENIED_SUBCOMMANDS = new Set<string>(['exec', 'x', 'explore', 'dlx', 'node', 'create', 'init', 'innit']);
const GIT_RECEIPT_SUBCOMMANDS = new Set<string>(['push', 'config', 'remote', 'clean', 'filter-branch', 'filter-repo', 'send-email', 'credential', 'gc', 'prune', 'reflog', 'update-ref', 'submodule', 'lfs']);

/** Strip directories and Windows executable suffixes; lowercase. */
export function normalizeTerminalBinary(command: string): string {
  const base = command.trim().replace(/^.*[\\/]/, '').toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|com|ps1|psm1|vbs|js|msi|scr)$/i, '');
}

function canonicalInterpreter(binary: string): string | null {
  if (/^python(?:\d+(?:\.\d+)?)?w?$/.test(binary) || binary === 'py' || binary === 'pypy' || binary === 'pypy3') return 'python';
  if (binary === 'rscript') return 'rscript';
  return Object.prototype.hasOwnProperty.call(INTERPRETER_INLINE_FLAG, binary) ? binary : null;
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** True when `p` is `root` or inside it (both already absolute + canonical). */
export function isPathInside(root: string, p: string): boolean {
  const r = process.platform === 'win32' ? root.toLowerCase() : root;
  const x = process.platform === 'win32' ? p.toLowerCase() : p;
  if (x === r) return true;
  const prefix = r.endsWith(sep) ? r : `${r}${sep}`;
  return x.startsWith(prefix);
}

/** realpath of the longest existing prefix + the remaining (non-existent) segments. */
function realpathNearest(abs: string): string {
  try {
    return realpathSync.native(abs);
  } catch {
    const parsed = parsePath(abs);
    if (abs === parsed.root || parsed.dir === abs) return abs;
    return join(realpathNearest(parsed.dir), parsed.base);
  }
}

interface TerminalPolicyContext {
  root: string;
  cwd: string;
  allowlist: ReadonlySet<string>;
  trustedExecutables: readonly string[];
  /** Local roots are canonicalised with realpath; remote roots are resolved lexically (POSIX). */
  local: boolean;
}

export interface TerminalPolicyDecision {
  binary: string;
  receiptReasons: string[];
}

function policyDeny(message: string): never {
  throw new TargetControllerError(CONTROLLER_TERMINAL_POLICY_DENIED_CODE, message, 403);
}

function resolvePolicyPath(ctx: TerminalPolicyContext, raw: string): string {
  let p = raw;
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) {
    p = join(homedir(), p.slice(1));
  }
  if (!ctx.local) {
    return posixPath.isAbsolute(p) ? posixPath.normalize(p) : posixPath.resolve(ctx.cwd, p);
  }
  const abs = isAbsolute(p) ? p : resolvePath(ctx.cwd, p);
  return realpathNearest(abs);
}

function pathInside(ctx: TerminalPolicyContext, abs: string): boolean {
  if (!ctx.local) return abs === ctx.root || abs.startsWith(ctx.root.endsWith('/') ? ctx.root : `${ctx.root}/`);
  return isPathInside(ctx.root, abs);
}

function isFilesystemRootOrHome(ctx: TerminalPolicyContext, abs: string): boolean {
  const parsed = ctx.local ? parsePath(abs) : posixPath.parse(abs);
  if (abs === parsed.root) return true;
  if (ctx.local) {
    const home = realpathNearest(homedir());
    if (samePath(abs, home)) return true;
    // The terminal root itself or any ancestor of it.
    if (isPathInside(abs, ctx.root)) return true;
  } else if (ctx.root === abs || ctx.root.startsWith(abs.endsWith('/') ? abs : `${abs}/`)) {
    return true;
  }
  return false;
}

function positionalArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  let afterDashDash = false;
  for (const a of args) {
    if (!afterDashDash && a === '--') {
      afterDashDash = true;
      continue;
    }
    if (afterDashDash || !a.startsWith('-') || a === '-') out.push(a);
  }
  return out;
}

/**
 * Allowlist-based terminal policy (no shell). Throws `CONTROLLER_TERMINAL_POLICY_DENIED`
 * for anything that is not plainly an allowlisted binary with safe argv, and returns
 * `receiptReasons` for irreversible / external commands that need a DecisionReceipt in
 * every mode.
 */
export function evaluateTerminalPolicy(
  command: string,
  args: readonly string[],
  ctx: TerminalPolicyContext,
): TerminalPolicyDecision {
  const trimmed = command.trim();
  if (!trimmed) policyDeny('Terminal command is required.');
  if (/[\0\r\n]/.test(trimmed) || args.some((a) => /\0/.test(a))) policyDeny('Control characters are not allowed in terminal argv.');
  if (/\s/.test(trimmed) && !ctx.trustedExecutables.some((t) => samePath(t, trimmed))) {
    policyDeny('command must be a single binary name; pass arguments in args[] (no shell is used).');
  }
  const binary = normalizeTerminalBinary(trimmed);
  if (SHELL_BINARIES.has(binary)) policyDeny(`Shell '${binary}' is denied: the terminal controller never runs command strings through a shell.`);
  if (WRAPPER_BINARIES.has(binary)) policyDeny(`'${binary}' executes another program and is denied (wrappers launder the real binary).`);
  const hasPathSep = /[\\/]/.test(trimmed);
  if (hasPathSep) {
    const trusted = ctx.trustedExecutables.some((t) => samePath(t, trimmed));
    if (!trusted) policyDeny('Use a bare binary name resolved from PATH; explicit executable paths are denied.');
  }
  if (!ctx.allowlist.has(binary)) policyDeny(`Binary '${binary}' is not in the terminal allowlist.`);

  for (const a of args) {
    if (SHELL_OPERATOR_ARGS.has(a.trim())) policyDeny(`Shell operator '${a.trim()}' is not allowed: argv is passed without a shell.`);
    if (a.includes('$(') || a.includes('`')) policyDeny('Command substitution syntax is not allowed in argv.');
    // No shell interprets argv, but a pipe/sequence into a shell or interpreter states clear intent: refuse it.
    if (/[|;&]\s*(?:\S*[\\/])?(?:sh|bash|zsh|dash|ksh|fish|pwsh|powershell|cmd|python\d*(?:\.\d+)?|perl|ruby|node|php|sudo|env)(?:\.exe)?(?=\s|$)/i.test(a)) {
      policyDeny('Piping or chaining into a shell/interpreter is not allowed.');
    }
  }

  const receiptReasons: string[] = [];
  const interp = canonicalInterpreter(binary);
  if (interp) {
    const flagRe = INTERPRETER_INLINE_FLAG[interp];
    for (const a of args) {
      if (!a.startsWith('-')) {
        if (interp === 'deno' && flagRe.test(a)) policyDeny(`'${binary} ${a}' runs inline code and is denied.`);
        // First positional = script path; must be inside the terminal root.
        if (interp !== 'deno') {
          const abs = resolvePolicyPath(ctx, a);
          if (!pathInside(ctx, abs)) policyDeny(`Script '${a}' resolves outside the terminal root.`);
        }
        break;
      }
      if (flagRe.test(a)) policyDeny(`Inline-code flag '${a}' is denied for ${binary}.`);
      if (interp === 'python' && a === '-m') break;
    }
  }

  if (FILE_MUTATORS.has(binary)) {
    if (args.includes('--no-preserve-root')) policyDeny('--no-preserve-root is denied.');
    for (const p of positionalArgs(args)) {
      const abs = resolvePolicyPath(ctx, p);
      if ((binary === 'rm' || binary === 'rmdir' || binary === 'mv' || binary === 'chmod' || binary === 'chown') && isFilesystemRootOrHome(ctx, abs)) {
        policyDeny(`'${binary}' on '${p}' (filesystem root, home directory or the terminal root / an ancestor) is denied.`);
      }
      if (!pathInside(ctx, abs)) receiptReasons.push(`${binary} touches a path outside the terminal root: ${p}`);
    }
  }

  if (binary === 'git') {
    let sub: string | null = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-c' || a.startsWith('--config-env') || a.startsWith('--exec-path') || /^-c./.test(a)) {
        policyDeny(`git '${a}' can execute arbitrary commands via configuration and is denied.`);
      }
      if (a === '-C' || a === '--git-dir' || a === '--work-tree' || a.startsWith('--git-dir=') || a.startsWith('--work-tree=')) {
        const value = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i];
        if (!value) policyDeny(`git ${a} requires a path.`);
        if (!pathInside(ctx, resolvePolicyPath(ctx, value))) policyDeny(`git ${a} points outside the terminal root.`);
        continue;
      }
      if (a.startsWith('-')) continue;
      sub = a.toLowerCase();
      const rest = args.slice(i + 1);
      if (GIT_RECEIPT_SUBCOMMANDS.has(sub)) receiptReasons.push(`git ${sub} is irreversible or external`);
      if (sub === 'reset' && rest.includes('--hard')) receiptReasons.push('git reset --hard discards work');
      if ((sub === 'branch' || sub === 'tag') && rest.some((r) => r === '-D' || r === '-d' || r === '--delete')) receiptReasons.push(`git ${sub} delete`);
      if ((sub === 'checkout' || sub === 'switch' || sub === 'restore') && rest.some((r) => r === '-f' || r === '--force' || r === '--discard-changes')) {
        receiptReasons.push(`git ${sub} --force discards work`);
      }
      if (rest.some((r) => r === '--upload-pack' || r.startsWith('--upload-pack=') || r === '--receive-pack' || r.startsWith('--receive-pack=') || r === '--exec' || r.startsWith('--exec='))) {
        policyDeny(`git ${sub} with --upload-pack/--receive-pack/--exec is denied.`);
      }
      break;
    }
  }

  if (binary === 'npm' || binary === 'pnpm' || binary === 'yarn') {
    if (args.some((a) => a === '-c' || a === '--call' || a.startsWith('--call=') || a === '--node-options' || a.startsWith('--node-options=') || a === '--script-shell' || a.startsWith('--script-shell='))) {
      policyDeny(`${binary} -c/--call/--node-options/--script-shell is denied.`);
    }
    const sub = args.find((a) => !a.startsWith('-'))?.toLowerCase();
    if (sub && NPM_DENIED_SUBCOMMANDS.has(sub)) policyDeny(`'${binary} ${sub}' executes arbitrary packages/code and is denied.`);
    if (sub && NPM_RECEIPT_SUBCOMMANDS.has(sub)) receiptReasons.push(`${binary} ${sub} is irreversible or external`);
    if (binary === 'yarn' && sub === 'npm') receiptReasons.push('yarn npm (registry operation) is external');
  }

  if (binary === 'curl') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      const m = /^(?:-X|--request)(?:=)?(.*)$/.exec(a);
      if (m) {
        const method = (m[1] || args[i + 1] || '').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') receiptReasons.push(`curl ${method || 'custom'} request is external`);
        if (!m[1]) i++;
        continue;
      }
      if (/^(?:-d|--data|--data-[a-z]+|-F|--form|--form-string|-T|--upload-file|--json|-K|--config|-u|--user)(?:=.*)?$/.test(a) || /^-[dFTK]./.test(a)) {
        receiptReasons.push(`curl ${a.split('=')[0].slice(0, 16)} uploads data or credentials`);
        continue;
      }
      if (a === '-o' || a === '--output' || a === '--output-dir') {
        const value = args[++i];
        if (value && !pathInside(ctx, resolvePolicyPath(ctx, value))) receiptReasons.push(`curl writes outside the terminal root: ${value}`);
        continue;
      }
      if (!a.startsWith('-') && /^[a-z][a-z0-9+.-]*:/i.test(a) && !/^https?:\/\//i.test(a)) {
        receiptReasons.push(`curl non-HTTP(S) URL scheme: ${a.split(':')[0]}`);
      }
    }
  }

  if (binary === 'wget') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (/^--(?:post-data|post-file|method|body-data|body-file|user|password|http-user|http-password)(?:=.*)?$/.test(a)) {
        receiptReasons.push(`wget ${a.split('=')[0]} sends data or credentials`);
        continue;
      }
      if (a === '-e' || a === '--execute' || a.startsWith('--execute=') || a.startsWith('-e')) {
        policyDeny('wget -e/--execute runs wgetrc commands and is denied.');
      }
      if (a === '-O' || a === '--output-document' || a === '-P' || a === '--directory-prefix' || /^--(?:output-document|directory-prefix)=/.test(a)) {
        const value = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i];
        if (value && value !== '-' && !pathInside(ctx, resolvePolicyPath(ctx, value))) receiptReasons.push(`wget writes outside the terminal root: ${value}`);
      }
    }
  }

  return { binary, receiptReasons };
}

// ---------------------------------------------------------------------------
// Default local terminal executor (argv-only, process-group kill)
// ---------------------------------------------------------------------------

const KILL_GRACE_MS = 500;
const PIPE_DRAIN_MS = 200;
const MAX_CAPTURE_BYTES = 128 * 1024;

function killProcessTree(child: ChildProcess, sig: NodeJS.Signals): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      tk.on('error', () => {
        /* taskkill unavailable */
      });
    } catch {
      // fall through to direct kill
    }
    try {
      child.kill(sig);
    } catch {
      // already exited
    }
    return;
  }
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      // already exited
    }
  }
}

/**
 * Spawns `command` with argv (never a shell). POSIX: own process group (`detached`)
 * so timeout/abort/kill signal every descendant; Windows: `taskkill /T /F`.
 * Resolves promptly on timeout/abort (does not wait for inherited pipes).
 */
export const UNSANDBOXED_HOST_TERMINAL_STATUS: TerminalSandboxStatus = {
  driver: 'unsandboxed-host',
  available: true,
  filesystemConfined: false,
  secretMasking: false,
  networkConfined: false,
  detail: 'UNSANDBOXED: commands run directly on the host (explicit operator opt-in). Only the allowlist, zero-credential env and process-group kill apply.',
};

/**
 * Local terminal executor. With `sandbox` (see `createOsTerminalSandbox` in
 * `@agent-os/local-sandbox`) every command is launched through the OS sandbox plan; a plan that
 * cannot be built refuses the launch (`spawn_error`) — it never falls back to the host. Without
 * `sandbox` the command runs directly on the host: use only behind an explicit opt-in.
 */
export function createLocalTerminalExecutor(options: { sandbox?: TerminalSandbox } = {}): TerminalExecutorFn {
  const sandbox = options.sandbox;
  const fn: TerminalExecutorFn = (req) =>
    new Promise<TerminalExecResult>((resolveExec) => {
      const isWin = process.platform === 'win32';
      let child: ChildProcess;
      let cleanup: (() => void) | undefined;
      let stdout = '';
      let stderr = '';
      let settled = false;
      let reason: 'timeout' | 'abort' | null = null;
      const timers: NodeJS.Timeout[] = [];

      const finish = (res: Omit<TerminalExecResult, 'stdout' | 'stderr' | 'pid'>) => {
        if (settled) return;
        settled = true;
        for (const t of timers) clearTimeout(t);
        req.signal.removeEventListener('abort', onAbort);
        try {
          cleanup?.();
        } catch {
          // best effort
        }
        resolveExec({ ...res, stdout, stderr, ...(child?.pid ? { pid: child.pid } : {}) });
      };

      let launch: { command: string; args: string[]; cwd: string; env: Record<string, string> } = {
        command: req.command,
        args: req.args,
        cwd: req.cwd,
        env: req.env,
      };
      if (sandbox) {
        try {
          const plan = sandbox.prepare({
            command: req.command,
            args: req.args,
            cwd: req.cwd,
            env: req.env,
            ...(req.root ? { root: req.root } : {}),
            ...(req.network ? { network: req.network } : {}),
          });
          launch = plan;
          cleanup = plan.cleanup;
        } catch (err) {
          resolveExec({
            exitCode: null,
            signal: null,
            exitStatus: 'spawn_error',
            timedOut: false,
            stdout: '',
            stderr: err instanceof Error ? err.message : String(err),
          });
          return;
        }
      }

      if (isWin) {
        try {
          assertNoWindowsSecretFileAccess([req.command, ...req.args], req.cwd);
        } catch (err) {
          resolveExec({
            exitCode: null,
            signal: null,
            exitStatus: 'spawn_error',
            timedOut: false,
            stdout: '',
            stderr: err instanceof Error ? err.message : String(err),
          });
          return;
        }
      }

      try {
        child = spawn(launch.command, launch.args, {
          cwd: launch.cwd,
          env: launch.env,
          shell: false,
          windowsHide: true,
          detached: !isWin,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        try {
          cleanup?.();
        } catch {
          // best effort
        }
        resolveExec({
          exitCode: null,
          signal: null,
          exitStatus: 'spawn_error',
          timedOut: false,
          stdout: '',
          stderr: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      const interrupt = (why: 'timeout' | 'abort') => {
        if (settled || reason) return;
        reason = why;
        killProcessTree(child, 'SIGTERM');
        const hard = setTimeout(() => killProcessTree(child, 'SIGKILL'), KILL_GRACE_MS);
        hard.unref?.();
        const giveUp = setTimeout(() => {
          finish({
            exitCode: child.exitCode,
            signal: child.signalCode ?? null,
            exitStatus: why === 'timeout' ? 'timed_out' : 'aborted',
            timedOut: why === 'timeout',
          });
        }, KILL_GRACE_MS + 250);
        giveUp.unref?.();
        timers.push(giveUp);
      };
      const onAbort = () => interrupt('abort');

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        // Only a failed spawn has no pid; other 'error' events (e.g. a failed kill) are not terminal.
        if (child.pid === undefined) {
          stderr = stderr || err.message;
          finish({ exitCode: null, signal: null, exitStatus: 'spawn_error', timedOut: false });
        }
      });
      child.on('exit', (code, signal) => {
        if (reason) {
          finish({
            exitCode: code,
            signal: signal ?? null,
            exitStatus: reason === 'timeout' ? 'timed_out' : 'aborted',
            timedOut: reason === 'timeout',
          });
          if (!isWin) killProcessTree(child, 'SIGKILL');
          return;
        }
        const normal = {
          exitCode: code,
          signal: signal ?? null,
          exitStatus: (signal ? 'signalled' : 'exited') as TerminalExecResult['exitStatus'],
          timedOut: false,
        };
        // A background descendant may keep the pipes open: drain briefly, then resolve
        // with the real exit status and reap the rest of the process group.
        const drain = setTimeout(() => {
          finish(normal);
          if (!isWin) killProcessTree(child, 'SIGKILL');
        }, PIPE_DRAIN_MS);
        drain.unref?.();
        timers.push(drain);
        child.once('close', () => {
          finish(normal);
          if (!isWin) killProcessTree(child, 'SIGKILL');
        });
      });

      if (req.signal.aborted) {
        interrupt('abort');
      } else {
        req.signal.addEventListener('abort', onAbort, { once: true });
      }
      const timer = setTimeout(() => interrupt('timeout'), req.timeoutMs);
      timer.unref?.();
      timers.push(timer);
    });
  fn.sandboxStatus = sandbox ? { ...sandbox.status } : { ...UNSANDBOXED_HOST_TERMINAL_STATUS };
  return fn;
}

// ---------------------------------------------------------------------------
// Manager internals
// ---------------------------------------------------------------------------

type InterruptCause = 'takeover' | 'kill' | 'disconnect';

interface PreparedTerminalEnv {
  env: Record<string, string>;
  token: string | null;
  tokenSessionId: string | null;
  proxyUrl: string | null;
  proxySocketPath: string | null;
}

/** Removes a per-action proxy token from captured child output (broker redaction + literal scrub). */
function scrubToken(text: string, token: string, broker?: SandboxCredentialBroker): string {
  let out = String(text ?? '');
  if (token && out.includes(token)) out = out.split(token).join('[REDACTED_SESSION_TOKEN]');
  return broker ? broker.redactSensitiveAndSessionTokens(out) : out;
}

interface InFlightAction {
  actionId: string;
  controller: TargetControllerKind;
  action: string;
  abort: AbortController;
  startedAtMs: number;
  interruptedBy: InterruptCause | null;
  settled: Promise<void>;
  markSettled: () => void;
  finalOutcome: InFlightKillOutcome | null;
}

interface PendingConfirmation {
  confirmationId: string;
  digest: string;
  actionSummary: string;
  grantSeq: number;
  expiresAtMs: number;
  confirmed: boolean;
}

interface StoredAuditStep extends ControllerAuditStep {
  expiresAt: string;
  /** Internal eviction class marker (never exposed over the API). */
  noise?: 'unauthenticated';
}

interface StoredScreenshot {
  ref: string;
  sessionId: string;
  mimeType: ScreenshotMimeType;
  expiresAt: string;
  /** In-memory copy when the manager has no stateDir. */
  bytes?: Buffer;
}

interface InternalTargetSession {
  sessionId: string;
  controllers: TargetControllerKind[];
  mode: NocaExecutionMode;
  targetBackend: TargetBackendKind;
  appAllowlist: string[];
  allowedOrigins: string[];
  terminalRoot: string | null;
  /** Host directory a host-mounting backend binds at `terminalRoot` (Docker); null otherwise. */
  terminalHostRoot: string | null;
  /** Session proxy scopes (normalised https origins, subset of the operator allowlist). */
  proxyScopes: string[];
  status: ControllerSessionStatus;
  connected: boolean;
  grantSeq: number;
  activeGrantId: string | null;
  recentlyRevokedGrantIds: string[];
  optInScreenshots: boolean;
  auditRetentionMs: number;
  createdAt: string;
  updatedAt: string;
  localSuspendedAt: string | null;
  stopTiming?: ControllerStopTimingRecord;
  remoteAcknowledged: RemoteAckState;
  ackEpoch: number;
  lastDispatchedAt?: string;
  takeoverLatencyMs: number | null;
  browserSession: BrowserTakeoverSession | null;
  inFlight: Map<string, InFlightAction>;
  confirmations: Map<string, PendingConfirmation>;
  audit: StoredAuditStep[];
  lastInFlightOutcomes: Array<{ actionId: string; outcome: InFlightKillOutcome }>;
  /** In-memory only: per-session bucket for denied dispatches (see CONTROLLER_DISPATCH_RATE_LIMITED_CODE). */
  deniedDispatchBucket?: { tokens: number; atMs: number };
  /** In-memory only: denied dispatches answered 429 (not audited) since the last audited denial. */
  suppressedDeniedDispatches?: number;
}

interface NormalizedAction {
  controller: TargetControllerKind;
  action: string;
  target: string | null;
  url: string | null;
  selector: string | null;
  text: string | null;
  shortcut: string | null;
  command: string | null;
  args: string[] | null;
  cwd: string | null;
  timeoutMs: number;
  binding: ControllerActionBinding;
  termsDigest: string;
  actionSummary: string;
  receiptReasons: string[];
  mutating: boolean;
}

export interface UnifiedTargetControllerManagerOptions {
  stateDir?: string;
  getTrustedSignerKeys: () => string[];
  /** Real OS accessibility driver. Without one, `computer` sessions are refused (501). */
  computerDriver?: ComputerDriver;
  /** CDP driver. Without one, browser actions are recorded only (`recorded_only`). */
  browserDriver?: BrowserDriver;
  /**
   * Local terminal executor. There is NO default: without one, `local-os-sandbox` terminal
   * sessions are refused with `501 SANDBOX_UNAVAILABLE` (never an unsandboxed host spawn). Pass
   * `createLocalTerminalExecutor({ sandbox: createOsTerminalSandbox() })` for the OS sandbox, or
   * `createLocalTerminalExecutor()` only behind an explicit unsandboxed opt-in.
   */
  terminalExecutor?: TerminalExecutorFn;
  /** Status reported when no executor is configured (e.g. why the OS sandbox is unavailable). */
  terminalSandboxStatus?: TerminalSandboxStatus;
  /** Active workspace: local and host-mounted (Docker) terminal roots must resolve inside it. */
  getWorkspaceRoot?: () => string;
  /** Non-host backends. Missing entries make `docker` / `noca-openshell` sessions fail with 501. */
  backends?: Partial<Record<Exclude<TargetBackendKind, 'local-os-sandbox'>, TargetBackendDriver>>;
  /** Terminal binary allowlist (bare basenames). Defaults to {@link DEFAULT_TERMINAL_ALLOWLIST}. */
  terminalAllowlist?: readonly string[];
  /** Absolute executable paths accepted as commands (default: this Node.js binary). */
  trustedExecutables?: readonly string[];
  /** Fleet kill-switch: global / per-session (`delegation` scope, targetId = sessionId) activation kills sessions. */
  killSwitch?: KillSwitchController;
  /**
   * Credential-isolating proxy (`CredentialIsolatingProxy` implements this). When set, every LOCAL
   * terminal spawn gets a per-action session token (scope bound to the controller session) injected
   * as `AGENT_OS_PROXY_URL` / `AGENT_OS_SESSION_TOKEN` (+ `AGENT_OS_PROXY_SOCKET`), revoked when the
   * command settles, redacted from output/audit, and each spawn's env verification is recorded.
   */
  credentialBroker?: SandboxCredentialBroker & { endTurn?: (sessionIdOrToken: string) => boolean };
  /**
   * Operator allowlist of proxy scopes (exact https origins, see {@link normalizeProxyScope}).
   * Default `[]`. A session opts into a subset with `startSession({ proxyScopes })`; a session with
   * scopes gets `proxy-socket-only` network and a per-action token whose `allowedHosts` are the
   * scope hosts. Scopes are hosts for the credential proxy, never actions.
   */
  proxyScopes?: readonly string[];
  /** Permit loopback / private IP-literal scopes (default false). */
  allowPrivateProxyScopes?: boolean;
  /** Overrides the actions a scoped token authorises (default `[CONTROLLER_TERMINAL_PROXY_ACTION]`). */
  terminalProxyScope?: { allowedActions?: readonly string[] };
  /** Host env the zero-credential terminal env is built from (allowlist + value checks). Default `process.env`. */
  hostEnv?: () => Record<string, string | undefined>;
  now?: () => number;
  maxAuditEntries?: number;
  receiptMaxAgeMs?: number;
  remoteTimeoutMs?: number;
  inFlightSettleMs?: number;
}

function nowIso(ms: number): string {
  return new Date(ms).toISOString();
}

function invalid(message: string): never {
  throw new TargetControllerError(CONTROLLER_INVALID_REQUEST_CODE, message, 400);
}

function optionalString(value: unknown, field: string, max = MAX_FIELD_CHARS): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') invalid(`${field} must be a string.`);
  const v = value as string;
  if (v.length > max) invalid(`${field} exceeds ${max} characters.`);
  return v;
}

/** Normalise a browser origin allowlist entry; https only, no wildcards / credentials / paths. */
export function normalizeAllowedOrigin(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) invalid('allowedOrigins entries must be non-empty strings.');
  const s = (raw as string).trim();
  if (s.includes('*')) invalid(`Wildcard origin '${s}' is not allowed.`);
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    invalid(`Invalid origin '${s}'.`);
  }
  if (u.protocol !== 'https:') invalid(`Origin '${s}' must use https.`);
  if (u.username || u.password) invalid(`Origin '${s}' must not contain credentials.`);
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) invalid(`'${s}' must be an origin (scheme://host[:port]) without a path.`);
  return u.origin;
}

const PRIVATE_SCOPE_BLOCKLIST = (() => {
  const b = new BlockList();
  for (const [net, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
    ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
  ] as const) b.addSubnet(net, prefix, 'ipv4');
  for (const [net, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['::ffff:0:0', 96]] as const) b.addSubnet(net, prefix, 'ipv6');
  return b;
})();
const METADATA_SCOPE_HOSTS = new Set(['metadata.google.internal', 'metadata', 'instance-data', 'metadata.azure.com']);

/**
 * Normalise one credential-proxy scope: an EXACT https origin (`https://api.example.com[:port]`).
 * Refused: other schemes, userinfo, any path/query/fragment, wildcards, `localhost` /
 * `*.localhost`, cloud metadata names and — unless `allowPrivate` — loopback / private /
 * link-local / CGNAT / multicast IP literals. Returns the canonical origin (lowercase host,
 * default port dropped).
 */
export function normalizeProxyScope(raw: unknown, options: { allowPrivate?: boolean } = {}): string {
  if (typeof raw !== 'string' || !raw.trim()) invalid('proxyScopes entries must be non-empty strings.');
  const s = (raw as string).trim();
  if (s.length > 255) invalid('proxyScopes entries must be at most 255 characters.');
  if (/[*?#@\s\\]/.test(s)) invalid(`proxyScope '${s.slice(0, 64)}' must be an exact https origin (no wildcard, userinfo, query or fragment).`);
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    invalid(`proxyScope '${s.slice(0, 64)}' is not a valid URL.`);
  }
  if (u.protocol !== 'https:') invalid(`proxyScope '${s.slice(0, 64)}' must use https.`);
  if (u.username || u.password) invalid(`proxyScope '${s.slice(0, 64)}' must not contain credentials.`);
  if (u.pathname !== '/' || u.search || u.hash || /^https:\/\/[^/]+\/./i.test(s)) {
    invalid(`proxyScope '${s.slice(0, 64)}' must be an origin (https://host[:port]) without a path.`);
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host) invalid('proxyScope host is empty.');
  if (METADATA_SCOPE_HOSTS.has(host)) invalid(`proxyScope host '${host}' is a cloud metadata address.`);
  const family = isIP(host);
  if (family) {
    if (host === '169.254.169.254' || host === 'fd00:ec2::254') invalid(`proxyScope host '${host}' is a cloud metadata address.`);
    if (!options.allowPrivate && PRIVATE_SCOPE_BLOCKLIST.check(host, family === 6 ? 'ipv6' : 'ipv4')) {
      invalid(`proxyScope '${host}' is a loopback/private/link-local address (explicit allowPrivate required).`);
    }
  } else {
    if (!options.allowPrivate && (host === 'localhost' || host.endsWith('.localhost'))) invalid(`proxyScope '${host}' is loopback (explicit allowPrivate required).`);
    if (!/^[a-z0-9.-]+$/.test(host) || (!host.includes('.') && !options.allowPrivate)) invalid(`proxyScope host '${host.slice(0, 64)}' must be a fully-qualified DNS name.`);
  }
  return u.origin;
}

/** Hostname of a normalised scope origin, as the credential proxy's `allowedHosts` expects it. */
export function proxyScopeHost(origin: string): string {
  return new URL(origin).hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

function normalizeAppAllowlist(raw: unknown): string[] {
  if (!Array.isArray(raw)) invalid('appAllowlist must be an array of strings.');
  const out: string[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== 'string' || !item.trim()) invalid('appAllowlist entries must be non-empty strings.');
    const v = (item as string).trim();
    if (v.length > 256) invalid('appAllowlist entries must be at most 256 characters.');
    if (v.includes('*')) invalid(`Wildcard app '${v}' is not allowed.`);
    if (!out.some((e) => e.toLowerCase() === v.toLowerCase())) out.push(v);
  }
  if (out.length > 64) invalid('appAllowlist supports at most 64 entries.');
  return out;
}

function normalizeOriginList(raw: unknown): string[] {
  if (!Array.isArray(raw)) invalid('allowedOrigins must be an array of https origins.');
  const out: string[] = [];
  for (const item of raw as unknown[]) {
    const o = normalizeAllowedOrigin(item);
    if (!out.includes(o)) out.push(o);
  }
  if (out.length > 64) invalid('allowedOrigins supports at most 64 entries.');
  return out;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<{ timedOut: true } | { timedOut: false; value: T } | { timedOut: false; error: unknown }> {
  return new Promise((resolveP) => {
    // Not unref'd: the bound must fire even when the awaited hook holds no handle of its own.
    const t = setTimeout(() => resolveP({ timedOut: true }), ms);
    p.then(
      (value) => {
        clearTimeout(t);
        resolveP({ timedOut: false, value });
      },
      (error: unknown) => {
        clearTimeout(t);
        resolveP({ timedOut: false, error });
      },
    );
  });
}

/** One controller's capability: every vocabulary action, enabled only when supported (disabled ones carry a reason). */
function capabilityOf(
  controller: TargetControllerKind,
  kind: ControllerCapabilityKind,
  driver: string,
  reason: string | null,
  supported: readonly string[],
  unsupported: Partial<Record<string, string>> = {},
): ControllerCapability {
  const vocab: readonly string[] = controller === 'computer' ? COMPUTER_ACTION_KINDS : controller === 'browser' ? BROWSER_ACTION_KINDS : TERMINAL_ACTION_KINDS;
  const fallback = reason ?? `${controller} controller is not available.`;
  return {
    controller,
    kind,
    driver,
    reason,
    actions: vocab.map((action) => {
      const enabled = kind !== 'unavailable' && supported.includes(action);
      return {
        action,
        enabled,
        reason: enabled ? null : (unsupported[action] ?? (kind === 'unavailable' ? fallback : `This ${driver} driver does not support ${controller}.${action}.`)),
      };
    }),
  };
}

/** Honest capability gate: a driver whose probe says unavailable (or still probing) refuses the session with 501. */
function assertComputerDriverAvailable(driver: ComputerDriver): void {
  const av = driver.availability?.();
  if (av && !av.available) {
    throw new TargetControllerError(
      COMPUTER_DRIVER_UNAVAILABLE_CODE,
      `OS computer driver unavailable on this host: ${av.reason}`,
      501,
      { driverState: av.state, ...(av.backend ? { driverBackend: av.backend } : {}) },
    );
  }
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

/**
 * Opt-in CDP browser driver from `AGENT_OS_BROWSER_CDP_URL` (`http://<loopback>:<port>` or
 * `ws://<loopback>:<port>/devtools/browser/<id>`). Each controller session owns a dedicated target in
 * an isolated browser context; the user's tabs are never touched. Returns `undefined` when unset so
 * browser actions stay honestly `recorded_only`. A non-loopback / page endpoint is refused: the
 * returned driver then fails every action with `BROWSER_CDP_ENDPOINT_REJECTED` (never a fallback).
 *
 * Optional: `AGENT_OS_BROWSER_CDP_NAV_TIMEOUT_MS` (default 30000), `AGENT_OS_BROWSER_MASK_SELECTORS`
 * (comma-separated extra CSS selectors masked before every screenshot).
 */
export function createCdpBrowserDriverFromEnv(env: NodeJS.ProcessEnv = process.env): BrowserDriver | undefined {
  const raw = env.AGENT_OS_BROWSER_CDP_URL?.trim();
  if (!raw) return undefined;
  const check = checkCdpEndpointConfig(raw);
  if (!check.ok) console.warn(`Browser controller: AGENT_OS_BROWSER_CDP_URL refused (${check.error}); browser actions will fail closed.`);
  const navTimeout = Number(env.AGENT_OS_BROWSER_CDP_NAV_TIMEOUT_MS);
  const masks = (env.AGENT_OS_BROWSER_MASK_SELECTORS ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  return createCdpSessionBrowserDriver({
    endpoint: raw,
    ...(Number.isInteger(navTimeout) && navTimeout >= 250 && navTimeout <= 300_000 ? { navigationTimeoutMs: navTimeout } : {}),
    ...(masks.length ? { extraMaskSelectors: masks } : {}),
  });
}

// Docker target backend: hardened `docker run` (see docker-target-backend.ts).
export { createDockerBackendFromEnv, validateDockerImageRef, DOCKER_CONTAINER_WORKSPACE } from './docker-target-backend.js';

/**
 * Opt-in OS Computer Controller driver (`AGENT_OS_COMPUTER_DRIVER`).
 *  - `native-os`: real per-platform bridge (X11 xdotool/xprop/AT-SPI, macOS JXA, Windows UIAutomation)
 *    with an up-front capability probe; when a tool or OS permission is missing the manager refuses
 *    `computer` sessions with `501 COMPUTER_DRIVER_UNAVAILABLE`.
 *  - `mock-verified`: simulated test driver, ONLY with `AGENT_OS_CONTROLLER_ALLOW_MOCK_DRIVERS=1`;
 *    its results are always reported `simulated` (never `ok`).
 * Returns `undefined` when disabled/unconfigured so `computer` sessions honestly refuse with 501.
 */
export function createComputerDriverFromEnv(env: NodeJS.ProcessEnv = process.env): ComputerDriver | undefined {
  const mode = env.AGENT_OS_COMPUTER_DRIVER?.trim().toLowerCase();
  if (!mode || mode === 'disabled' || mode === 'off') return undefined;
  if (mode === 'mock-verified') {
    if (env.AGENT_OS_CONTROLLER_ALLOW_MOCK_DRIVERS?.trim() !== '1') {
      console.warn('Computer controller: AGENT_OS_COMPUTER_DRIVER=mock-verified ignored (requires AGENT_OS_CONTROLLER_ALLOW_MOCK_DRIVERS=1, tests only).');
      return undefined;
    }
    return {
      kind: 'simulated',
      async run(req) {
        if (req.signal.aborted) return { ok: false, aborted: true, summary: 'Computer action aborted.' };
        return { ok: false, summary: `simulated ${req.action} on ${req.targetApp} (mock driver; nothing executed)` };
      },
    };
  }
  if (mode !== 'native-os') return undefined;
  return createNativeOsComputerDriver({ env });
}

export { CdpBrowserTransport };

export class UnifiedTargetControllerManager {
  private readonly stateDir: string | null;
  private readonly stateFile: string | null;
  private readonly screenshotDir: string | null;
  private readonly getTrustedSignerKeys: () => string[];
  private readonly computerDriver?: ComputerDriver;
  private readonly browserDriver?: BrowserDriver;
  private readonly terminalExecutor: TerminalExecutorFn | null;
  private readonly terminalSandboxStatus: TerminalSandboxStatus;
  private readonly getWorkspaceRoot?: () => string;
  private readonly operatorProxyScopes: readonly string[];
  private readonly backends: Partial<Record<Exclude<TargetBackendKind, 'local-os-sandbox'>, TargetBackendDriver>>;
  private readonly terminalAllowlist: ReadonlySet<string>;
  private readonly trustedExecutables: readonly string[];
  private readonly killSwitch?: KillSwitchController;
  private readonly credentialBroker?: SandboxCredentialBroker & { endTurn?: (sessionIdOrToken: string) => boolean };
  private readonly terminalProxyActions: string[];
  private readonly allowPrivateProxyScopes: boolean;
  private readonly hostEnv: () => Record<string, string | undefined>;
  private readonly unsubscribeKillSwitch?: () => void;
  private readonly now: () => number;
  private readonly maxAuditEntries: number;
  private readonly receiptMaxAgeMs: number;
  private readonly remoteTimeoutMs: number;
  private readonly inFlightSettleMs: number;
  private readonly sessions = new Map<string, InternalTargetSession>();
  /** Consumed receipt keys (`request_id` and `payload_digest`) → consumedAt ms. */
  private readonly usedReceipts = new Map<string, number>();
  private readonly screenshots = new Map<string, StoredScreenshot>();

  constructor(options: UnifiedTargetControllerManagerOptions) {
    this.stateDir = options.stateDir ?? null;
    this.stateFile = this.stateDir ? join(this.stateDir, 'target-controllers-state.json') : null;
    this.screenshotDir = this.stateDir ? join(this.stateDir, 'screenshots') : null;
    this.getTrustedSignerKeys = options.getTrustedSignerKeys;
    this.computerDriver = options.computerDriver;
    this.browserDriver = options.browserDriver;
    this.terminalExecutor = options.terminalExecutor ?? null;
    this.terminalSandboxStatus = options.terminalExecutor
      ? { ...(options.terminalExecutor.sandboxStatus ?? { driver: 'custom', available: true, filesystemConfined: false, secretMasking: false, networkConfined: false, detail: 'Custom terminal executor.' }) }
      : { ...(options.terminalSandboxStatus ?? { driver: 'unavailable', available: false, filesystemConfined: false, secretMasking: false, networkConfined: false, detail: 'No sandboxed terminal executor is configured.' }), available: false };
    this.getWorkspaceRoot = options.getWorkspaceRoot;
    this.backends = { ...(options.backends ?? {}) };
    this.terminalAllowlist = new Set((options.terminalAllowlist ?? DEFAULT_TERMINAL_ALLOWLIST).map((b) => normalizeTerminalBinary(b)).filter(Boolean));
    this.trustedExecutables = options.trustedExecutables ?? [process.execPath];
    this.killSwitch = options.killSwitch;
    this.credentialBroker = options.credentialBroker;
    const allowPrivate = options.allowPrivateProxyScopes === true;
    this.allowPrivateProxyScopes = allowPrivate;
    const scopes: string[] = [];
    for (const sc of options.proxyScopes ?? []) {
      const n = normalizeProxyScope(sc, { allowPrivate });
      if (!scopes.includes(n)) scopes.push(n);
    }
    this.operatorProxyScopes = scopes;
    const actions = options.terminalProxyScope?.allowedActions ?? [CONTROLLER_TERMINAL_PROXY_ACTION];
    for (const a of actions) {
      if (typeof a !== 'string' || !a.trim() || a.includes('*')) {
        throw new TargetControllerError(
          CONTROLLER_INVALID_REQUEST_CODE,
          `Invalid terminalProxyScope.allowedActions entry '${String(a).slice(0, 64)}': wildcard / empty actions are forbidden.`,
          400,
        );
      }
    }
    this.terminalProxyActions = [...actions];
    this.hostEnv = options.hostEnv ?? (() => process.env);
    this.now = options.now ?? (() => Date.now());
    this.maxAuditEntries = options.maxAuditEntries ?? DEFAULT_MAX_AUDIT_ENTRIES;
    this.receiptMaxAgeMs = options.receiptMaxAgeMs ?? DEFAULT_RECEIPT_MAX_AGE_MS;
    this.remoteTimeoutMs = options.remoteTimeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
    this.inFlightSettleMs = options.inFlightSettleMs ?? DEFAULT_INFLIGHT_SETTLE_MS;
    this.loadState();
    if (this.killSwitch) {
      this.unsubscribeKillSwitch = this.killSwitch.subscribe((ev) => {
        if (ev.type !== 'activated') return;
        for (const s of this.sessions.values()) {
          if (s.status === 'killed') continue;
          if (ev.entry.scope === 'global' || (ev.entry.scope === 'delegation' && ev.entry.targetId === s.sessionId)) {
            void this.kill(s.sessionId, { reason: `Fleet kill-switch: ${ev.entry.reason}` });
          }
        }
      });
    }
  }

  /**
   * Host shutdown: stops kill-switch delivery and aborts every in-flight action (local terminal
   * process groups get SIGTERM, then SIGKILL) so nothing outlives the host. Sessions come back
   * `paused_disconnected` on the next load.
   */
  dispose(): void {
    this.unsubscribeKillSwitch?.();
    for (const s of this.sessions.values()) {
      this.endDriverSessions(s);
      for (const entry of s.inFlight.values()) {
        if (!entry.interruptedBy) entry.interruptedBy = 'disconnect';
        try {
          entry.abort.abort();
        } catch {
          // ignore
        }
      }
    }
  }

  // ----- persistence -------------------------------------------------------

  private loadState(): void {
    if (!this.stateFile || !existsSync(this.stateFile)) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Record<string, unknown>;
    } catch {
      // Corrupt store: fail closed with empty state (nothing can resume without a fresh start).
      return;
    }
    const used = parsed.usedReceipts;
    if (used && typeof used === 'object' && !Array.isArray(used)) {
      for (const [k, v] of Object.entries(used as Record<string, unknown>)) {
        if (typeof v === 'number') this.usedReceipts.set(k, v);
      }
    }
    const shots = Array.isArray(parsed.screenshots) ? (parsed.screenshots as StoredScreenshot[]) : [];
    for (const s of shots) {
      if (s && typeof s.ref === 'string' && /^tcshot_[0-9a-f]{32}$/.test(s.ref)) this.screenshots.set(s.ref, { ...s, bytes: undefined });
    }
    const sessions = Array.isArray(parsed.sessions) ? (parsed.sessions as Array<Record<string, unknown>>) : [];
    for (const raw of sessions) {
      if (!raw || typeof raw.sessionId !== 'string') continue;
      const controllers = (Array.isArray(raw.controllers) ? raw.controllers : []).filter((c): c is TargetControllerKind =>
        TARGET_CONTROLLER_KINDS.includes(c as TargetControllerKind),
      );
      const mode = NOCA_EXECUTION_MODES.includes(raw.mode as NocaExecutionMode) ? (raw.mode as NocaExecutionMode) : 'lite';
      const targetBackend = TARGET_BACKEND_KINDS.includes(raw.targetBackend as TargetBackendKind)
        ? (raw.targetBackend as TargetBackendKind)
        : 'local-os-sandbox';
      const wasKilled = raw.status === 'killed';
      // After a restart nothing resumes: killed stays killed, everything else is paused without a grant.
      const status: ControllerSessionStatus = wasKilled ? 'killed' : 'paused_disconnected';
      const allowedOrigins = Array.isArray(raw.allowedOrigins) ? (raw.allowedOrigins as unknown[]).filter((o): o is string => typeof o === 'string') : [];
      const ack = raw.remoteAcknowledged;
      const remoteAcknowledged: RemoteAckState =
        ack === 'not_applicable' || ack === 'acknowledged' || ack === 'failed' || ack === 'unknown'
          ? ack
          : targetBackend === 'local-os-sandbox'
            ? 'not_applicable'
            : 'unknown';
      const audit = (Array.isArray(raw.audit) ? raw.audit : [])
        .filter(
          (s): s is StoredAuditStep => !!s && typeof (s as StoredAuditStep).id === 'string' && typeof (s as StoredAuditStep).expiresAt === 'string',
        )
        .map((step) => {
          // Only the known marker survives a restart; anything else is dropped (never trusted).
          const { noise, ...rest } = step;
          return noise === 'unauthenticated' ? { ...rest, noise } : rest;
        });
      const session: InternalTargetSession = {
        sessionId: raw.sessionId,
        controllers,
        mode,
        targetBackend,
        appAllowlist: Array.isArray(raw.appAllowlist) ? (raw.appAllowlist as unknown[]).filter((a): a is string => typeof a === 'string') : [],
        allowedOrigins,
        terminalRoot: typeof raw.terminalRoot === 'string' ? raw.terminalRoot : null,
        terminalHostRoot: typeof raw.terminalHostRoot === 'string' ? raw.terminalHostRoot : null,
        // Re-checked against the CURRENT operator allowlist: a narrowed allowlist narrows restored sessions.
        proxyScopes: (Array.isArray(raw.proxyScopes) ? (raw.proxyScopes as unknown[]) : []).filter(
          (o): o is string => typeof o === 'string' && this.operatorProxyScopes.includes(o),
        ),
        status,
        connected: true,
        grantSeq: typeof raw.grantSeq === 'number' ? raw.grantSeq : 1,
        activeGrantId: null,
        recentlyRevokedGrantIds: [],
        optInScreenshots: raw.optInScreenshots === true,
        auditRetentionMs: typeof raw.auditRetentionMs === 'number' && raw.auditRetentionMs > 0 ? raw.auditRetentionMs : DEFAULT_AUDIT_RETENTION_MS,
        createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : nowIso(this.now()),
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : nowIso(this.now()),
        localSuspendedAt: typeof raw.localSuspendedAt === 'string' ? raw.localSuspendedAt : wasKilled ? null : nowIso(this.now()),
        remoteAcknowledged,
        ackEpoch: 0,
        takeoverLatencyMs: typeof raw.takeoverLatencyMs === 'number' ? raw.takeoverLatencyMs : null,
        browserSession: null,
        inFlight: new Map(),
        confirmations: new Map(),
        audit,
        lastInFlightOutcomes: Array.isArray(raw.lastInFlightOutcomes)
          ? (raw.lastInFlightOutcomes as Array<{ actionId: string; outcome: InFlightKillOutcome }>).filter(
              (o) => o && typeof o.actionId === 'string' && (o.outcome === 'killed' || o.outcome === 'unknown' || o.outcome === 'completed_before_kill'),
            )
          : [],
      };
      session.browserSession = this.createBrowserSession(session);
      this.sessions.set(session.sessionId, session);
    }
    // Retention is enforced for every session at load, then the pruned state is written back.
    this.pruneAll();
    this.persistState();
  }

  private persistState(): void {
    this.pruneAll();
    if (!this.stateFile || !this.stateDir) return;
    mkdirSync(this.stateDir, { recursive: true });
    const payload = {
      schemaVersion: '2.0',
      usedReceipts: Object.fromEntries(this.usedReceipts),
      screenshots: [...this.screenshots.values()].map(({ bytes: _b, ...rest }) => rest),
      sessions: [...this.sessions.values()].map((s) => ({
        sessionId: s.sessionId,
        controllers: s.controllers,
        mode: s.mode,
        targetBackend: s.targetBackend,
        appAllowlist: s.appAllowlist,
        allowedOrigins: s.allowedOrigins,
        terminalRoot: s.terminalRoot,
        terminalHostRoot: s.terminalHostRoot,
        proxyScopes: s.proxyScopes,
        status: s.status,
        grantSeq: s.grantSeq,
        optInScreenshots: s.optInScreenshots,
        auditRetentionMs: s.auditRetentionMs,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        localSuspendedAt: s.localSuspendedAt,
        remoteAcknowledged: s.remoteAcknowledged === 'pending' ? 'unknown' : s.remoteAcknowledged,
        takeoverLatencyMs: s.takeoverLatencyMs,
        lastInFlightOutcomes: s.lastInFlightOutcomes,
        audit: s.audit,
      })),
    };
    const tmp = `${this.stateFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.stateFile);
  }

  /** Enforce audit retention + screenshot expiry for ALL sessions, and drop expired receipt-replay entries. */
  private pruneAll(): void {
    const nowMs = this.now();
    const liveRefs = new Set<string>();
    for (const s of this.sessions.values()) {
      s.audit = s.audit.filter((step) => {
        const exp = Date.parse(step.expiresAt);
        return Number.isFinite(exp) && exp > nowMs;
      });
      for (const step of s.audit) if (step.screenshotRef) liveRefs.add(step.screenshotRef);
      for (const [id, c] of s.confirmations) if (c.expiresAtMs <= nowMs) s.confirmations.delete(id);
    }
    for (const [ref, shot] of this.screenshots) {
      const exp = Date.parse(shot.expiresAt);
      if (!liveRefs.has(ref) || !Number.isFinite(exp) || exp <= nowMs) this.deleteScreenshot(ref);
    }
    if (this.screenshotDir && existsSync(this.screenshotDir)) {
      for (const f of readdirSync(this.screenshotDir)) {
        const ref = f.replace(/\.bin$/, '');
        if (!this.screenshots.has(ref)) {
          try {
            unlinkSync(join(this.screenshotDir, f));
          } catch {
            // ignore
          }
        }
      }
    }
    const replayHorizon = nowMs - (this.receiptMaxAgeMs + 2 * RECEIPT_CLOCK_SKEW_MS);
    for (const [k, at] of this.usedReceipts) {
      // An entry older than the max receipt age can no longer be replayed: the receipt itself is expired.
      if (at < replayHorizon) this.usedReceipts.delete(k);
    }
  }

  private deleteScreenshot(ref: string): void {
    this.screenshots.delete(ref);
    if (this.screenshotDir) {
      try {
        unlinkSync(join(this.screenshotDir, `${ref}.bin`));
      } catch {
        // already gone
      }
    }
  }

  // ----- helpers -----------------------------------------------------------

  private requireSession(sessionId: string): InternalTargetSession {
    const s = typeof sessionId === 'string' ? this.sessions.get(sessionId) : undefined;
    if (!s) {
      throw new TargetControllerError(CONTROLLER_SESSION_NOT_FOUND_CODE, `Controller session '${String(sessionId).slice(0, 80)}' not found.`, 404);
    }
    return s;
  }

  private createBrowserSession(s: InternalTargetSession): BrowserTakeoverSession | null {
    if (!s.controllers.includes('browser')) return null;
    const bs = new BrowserTakeoverSession({ sessionId: s.sessionId, allowedOrigins: s.allowedOrigins });
    if (s.status === 'human_takeover') bs.requestHumanTakeover('operator', 'restored');
    if (s.status === 'killed') bs.close();
    return bs;
  }

  private touch(s: InternalTargetSession): void {
    s.updatedAt = nowIso(this.now());
  }

  /**
   * Per-session token bucket for grant-less denied dispatches (anyone on loopback). When it is empty the request is answered 429
   * WITHOUT an audit entry (counted, and the count is folded into the next audited denial), so a
   * flood of refused posts costs neither audit space nor a state write per request.
   */
  private takeDeniedDispatchToken(s: InternalTargetSession): void {
    const nowMs = this.now();
    const b = s.deniedDispatchBucket ?? { tokens: DENIED_DISPATCH_BURST, atMs: nowMs };
    b.tokens = Math.min(DENIED_DISPATCH_BURST, b.tokens + ((nowMs - b.atMs) / 1000) * DENIED_DISPATCH_REFILL_PER_SEC);
    b.atMs = nowMs;
    s.deniedDispatchBucket = b;
    if (b.tokens < 1) {
      s.suppressedDeniedDispatches = (s.suppressedDeniedDispatches ?? 0) + 1;
      const retryAfterMs = Math.ceil(((1 - b.tokens) / DENIED_DISPATCH_REFILL_PER_SEC) * 1000);
      throw new TargetControllerError(
        CONTROLLER_DISPATCH_RATE_LIMITED_CODE,
        'Too many refused controller dispatches for this session; retry shortly.',
        429,
        { retryAfterMs },
      );
    }
    b.tokens -= 1;
  }

  /** `; N earlier refusals rate limited` once, then reset. */
  private suppressedSuffix(s: InternalTargetSession): string {
    const n = s.suppressedDeniedDispatches ?? 0;
    if (n === 0) return '';
    s.suppressedDeniedDispatches = 0;
    return `; ${n} earlier refusal(s) rate limited (not individually audited)`;
  }

  private pushAudit(
    s: InternalTargetSession,
    entry: { controller: TargetControllerKind | 'system' | 'unknown'; action: string; outcome: ControllerAuditOutcome; summary: string; inputSource?: ControllerInputSource; receiptDigest?: string; screenshotRef?: string; noise?: 'unauthenticated' },
  ): StoredAuditStep {
    const nowMs = this.now();
    const step: StoredAuditStep = {
      id: mintId('cas_').slice(0, 28),
      at: nowIso(nowMs),
      controller: entry.controller,
      action: entry.action,
      outcome: entry.outcome,
      summary: truncate(redact(entry.summary), MAX_AUDIT_SUMMARY_CHARS),
      ...(entry.inputSource ? { inputSource: entry.inputSource } : {}),
      ...(entry.receiptDigest ? { receiptDigest: entry.receiptDigest } : {}),
      ...(entry.screenshotRef ? { screenshotRef: entry.screenshotRef } : {}),
      expiresAt: nowIso(nowMs + s.auditRetentionMs),
      ...(entry.noise ? { noise: entry.noise } : {}),
    };
    s.audit.push(step);
    trimAuditRing(s.audit, this.maxAuditEntries);
    this.touch(s);
    return step;
  }

  private toView(s: InternalTargetSession): TargetSessionView {
    return {
      sessionId: s.sessionId,
      status: s.status,
      mode: s.mode,
      controllers: [...s.controllers],
      targetBackend: s.targetBackend,
      appAllowlist: [...s.appAllowlist],
      allowedOrigins: [...s.allowedOrigins],
      grantActive: s.activeGrantId !== null && s.status === 'active',
      connected: s.connected,
      pausedOnDisconnect: s.status === 'paused_disconnected',
      localSuspendedAt: s.localSuspendedAt,
      ...(s.stopTiming ? { stopTiming: { ...s.stopTiming } } : {}),
      remoteAcknowledged: s.remoteAcknowledged,
      inFlightCount: s.inFlight.size,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  }

  private revokeGrant(s: InternalTargetSession): boolean {
    if (!s.activeGrantId) return false;
    s.recentlyRevokedGrantIds.push(s.activeGrantId);
    // Grants are 128-bit server-minted random ids and are compared only against the single
    // active grant, so a revoked id can never become valid again; this short list exists
    // only so a refusal can say "revoked" rather than "unknown".
    if (s.recentlyRevokedGrantIds.length > REVOKED_GRANT_MEMORY) s.recentlyRevokedGrantIds.splice(0, s.recentlyRevokedGrantIds.length - REVOKED_GRANT_MEMORY);
    s.activeGrantId = null;
    return true;
  }

  private interruptInFlight(s: InternalTargetSession, cause: InterruptCause): number {
    let n = 0;
    for (const inf of s.inFlight.values()) {
      // Kill overrides an earlier takeover/disconnect label; never downgrade a kill.
      if (inf.interruptedBy !== 'kill') inf.interruptedBy = cause;
      try {
        inf.abort.abort();
      } catch {
        // ignore listener errors
      }
      n += 1;
    }
    return n;
  }

  private invalidatePending(s: InternalTargetSession): number {
    const n = s.confirmations.size;
    s.confirmations.clear();
    return n;
  }

  /** Close session-owned driver resources (CDP target, OS helpers). Never throws, never blocks. */
  private endDriverSessions(s: InternalTargetSession): void {
    const backend = this.backendFor(s);
    const browser = backend ? backend.browserDriver : this.browserDriver;
    const computer = backend ? backend.computerDriver : this.computerDriver;
    for (const d of [s.controllers.includes('browser') ? browser : undefined, s.controllers.includes('computer') ? computer : undefined]) {
      if (!d?.endSession) continue;
      try {
        void Promise.resolve(d.endSession(s.sessionId)).catch(() => undefined);
      } catch {
        // ignore
      }
    }
  }

  private backendFor(s: InternalTargetSession): TargetBackendDriver | null {
    if (s.targetBackend === 'local-os-sandbox') return null;
    return this.backends[s.targetBackend] ?? null;
  }

  private stateRefusal(s: InternalTargetSession): TargetControllerError | null {
    if (s.status === 'killed') return new TargetControllerError(CONTROLLER_SESSION_KILLED_CODE, 'Controller session has been killed.', 409);
    if (s.status === 'human_takeover') return new TargetControllerError(HUMAN_TAKEOVER_ACTIVE_CODE, 'Human Take Over is active; autonomous dispatch is suspended.', 409);
    if (s.status === 'paused_disconnected') {
      return new TargetControllerError(CONTROLLER_PAUSED_DISCONNECTED_CODE, 'Session is paused (disconnect or restart); an explicit hand back is required.', 409);
    }
    return null;
  }

  // ----- sessions ----------------------------------------------------------

  startSession(input: {
    controllers: unknown;
    mode: unknown;
    targetBackend?: unknown;
    appAllowlist?: unknown;
    allowedOrigins?: unknown;
    terminalRoot?: unknown;
    proxyScopes?: unknown;
    optInScreenshots?: unknown;
    auditRetentionMs?: unknown;
  }): { session: TargetSessionView; grantId: string } {
    if (!Array.isArray(input.controllers) || input.controllers.length === 0) {
      invalid('controllers must be a non-empty array of computer | browser | terminal.');
    }
    const controllers: TargetControllerKind[] = [];
    for (const c of input.controllers as unknown[]) {
      if (typeof c !== 'string' || !TARGET_CONTROLLER_KINDS.includes(c as TargetControllerKind)) invalid(`Invalid controller '${String(c)}'.`);
      if (controllers.includes(c as TargetControllerKind)) invalid(`Duplicate controller '${String(c)}'.`);
      controllers.push(c as TargetControllerKind);
    }
    if (typeof input.mode !== 'string' || !NOCA_EXECUTION_MODES.includes(input.mode as NocaExecutionMode)) {
      invalid(`mode must be one of ${NOCA_EXECUTION_MODES.join(', ')}.`);
    }
    const mode = input.mode as NocaExecutionMode;
    const targetBackend = (input.targetBackend ?? 'local-os-sandbox') as TargetBackendKind;
    if (typeof targetBackend !== 'string' || !TARGET_BACKEND_KINDS.includes(targetBackend)) {
      invalid(`targetBackend must be one of ${TARGET_BACKEND_KINDS.join(', ')}.`);
    }
    const appAllowlist = input.appAllowlist === undefined ? [] : normalizeAppAllowlist(input.appAllowlist);
    if (controllers.includes('computer') && appAllowlist.length === 0) {
      throw new TargetControllerError(COMPUTER_APP_NOT_ALLOWLISTED_CODE, 'The computer controller requires a non-empty appAllowlist.', 400);
    }
    const allowedOrigins = input.allowedOrigins === undefined ? [] : normalizeOriginList(input.allowedOrigins);
    if (controllers.includes('browser') && allowedOrigins.length === 0) {
      invalid('The browser controller requires a non-empty allowedOrigins list (https origins).');
    }
    if (input.optInScreenshots !== undefined && typeof input.optInScreenshots !== 'boolean') invalid('optInScreenshots must be a boolean.');
    let auditRetentionMs = DEFAULT_AUDIT_RETENTION_MS;
    if (input.auditRetentionMs !== undefined) {
      const r = input.auditRetentionMs;
      if (typeof r !== 'number' || !Number.isInteger(r) || r < 1000 || r > MAX_AUDIT_RETENTION_MS) {
        invalid(`auditRetentionMs must be an integer between 1000 and ${MAX_AUDIT_RETENTION_MS}.`);
      }
      auditRetentionMs = r as number;
    }

    const local = targetBackend === 'local-os-sandbox';
    // An unconfigured remote backend is refused before its backend-specific fields are validated.
    if (!local && !this.backends[targetBackend as Exclude<TargetBackendKind, 'local-os-sandbox'>]) {
      throw new TargetControllerError(
        CONTROLLER_BACKEND_UNAVAILABLE_CODE,
        `Target backend '${targetBackend}' is not configured; refusing to run on the host.`,
        501,
      );
    }
    const backendDriver = local ? null : this.backends[targetBackend as Exclude<TargetBackendKind, 'local-os-sandbox'>] ?? null;
    const hostMount = backendDriver?.hostWorkspaceMount ?? null;
    let terminalRoot: string | null = null;
    let terminalHostRoot: string | null = null;
    if (input.terminalRoot !== undefined && input.terminalRoot !== null) {
      if (!controllers.includes('terminal')) invalid('terminalRoot is only valid with the terminal controller.');
      if (typeof input.terminalRoot !== 'string' || !input.terminalRoot.trim()) invalid('terminalRoot must be a non-empty path.');
      const rawRoot = (input.terminalRoot as string).trim();
      if (local || hostMount) {
        // Host directory: the local sandbox root, or the directory a backend bind-mounts.
        const real = this.validateHostTerminalRoot(rawRoot);
        if (local) {
          terminalRoot = real;
        } else {
          terminalHostRoot = real;
          terminalRoot = posixPath.normalize(hostMount!.containerRoot);
        }
      } else {
        if (!posixPath.isAbsolute(rawRoot)) invalid('terminalRoot must be an absolute path inside the backend.');
        terminalRoot = posixPath.normalize(rawRoot);
      }
    } else if (controllers.includes('terminal')) {
      invalid('The terminal controller requires a terminalRoot.');
    }

    let proxyScopes: string[] = [];
    if (input.proxyScopes !== undefined && input.proxyScopes !== null) {
      if (!Array.isArray(input.proxyScopes)) invalid('proxyScopes must be an array of https origins.');
      if ((input.proxyScopes as unknown[]).length > 32) invalid('proxyScopes supports at most 32 entries.');
      for (const raw of input.proxyScopes as unknown[]) {
        const n = normalizeProxyScope(raw, { allowPrivate: this.allowPrivateProxyScopes });
        if (!this.operatorProxyScopes.includes(n)) {
          invalid(`proxyScope '${n}' is not in the operator allowlist (AGENT_OS_CONTROLLER_PROXY_SCOPES).`);
        }
        if (!proxyScopes.includes(n)) proxyScopes.push(n);
      }
      if (proxyScopes.length > 0 && !controllers.includes('terminal')) invalid('proxyScopes are only valid with the terminal controller.');
      if (proxyScopes.length > 0 && !local && !backendDriver?.supportsProxyScopes) {
        invalid(`Backend '${targetBackend}' cannot carry the credential proxy; proxyScopes are not supported there.`);
      }
    }

    // Capability checks AFTER validation: never fall back to the host.
    if (!local) {
      const backend = this.backends[targetBackend as Exclude<TargetBackendKind, 'local-os-sandbox'>];
      if (!backend) {
        throw new TargetControllerError(
          CONTROLLER_BACKEND_UNAVAILABLE_CODE,
          `Target backend '${targetBackend}' is not configured; refusing to run on the host.`,
          501,
        );
      }
      if (controllers.includes('terminal') && !backend.terminalExecutor) {
        throw new TargetControllerError(CONTROLLER_BACKEND_UNAVAILABLE_CODE, `Backend '${targetBackend}' has no terminal executor.`, 501);
      }
      if (controllers.includes('computer') && !backend.computerDriver) {
        throw new TargetControllerError(COMPUTER_DRIVER_UNAVAILABLE_CODE, `Backend '${targetBackend}' has no computer driver.`, 501);
      }
      if (controllers.includes('computer')) assertComputerDriverAvailable(backend.computerDriver!);
    } else if (controllers.includes('computer') && !this.computerDriver) {
      throw new TargetControllerError(
        COMPUTER_DRIVER_UNAVAILABLE_CODE,
        'No OS accessibility driver is configured for the computer controller.',
        501,
      );
    } else if (controllers.includes('computer')) {
      assertComputerDriverAvailable(this.computerDriver!);
    }
    if (local && controllers.includes('terminal') && !this.terminalExecutor) {
      throw new TargetControllerError(
        TERMINAL_SANDBOX_UNAVAILABLE_CODE,
        `No OS sandbox is available for local terminal commands; refusing to run on the host unsandboxed (${this.terminalSandboxStatus.detail})`,
        501,
      );
    }

    const sessionId = mintId('tcs_').slice(0, 28);
    const grantId = mintId('tg_');
    const createdAt = nowIso(this.now());
    const session: InternalTargetSession = {
      sessionId,
      controllers,
      mode,
      targetBackend,
      appAllowlist,
      allowedOrigins,
      terminalRoot,
      terminalHostRoot,
      proxyScopes,
      status: 'active',
      connected: true,
      grantSeq: 1,
      activeGrantId: grantId,
      recentlyRevokedGrantIds: [],
      optInScreenshots: input.optInScreenshots === true,
      auditRetentionMs,
      createdAt,
      updatedAt: createdAt,
      localSuspendedAt: null,
      // Nothing has been suspended yet, so there is nothing for a remote target to acknowledge.
      remoteAcknowledged: 'not_applicable',
      ackEpoch: 0,
      takeoverLatencyMs: null,
      browserSession: null,
      inFlight: new Map(),
      confirmations: new Map(),
      audit: [],
      lastInFlightOutcomes: [],
    };
    session.browserSession = this.createBrowserSession(session);
    this.sessions.set(sessionId, session);
    this.pushAudit(session, {
      controller: 'system',
      action: 'session_started',
      outcome: 'started',
      summary: `controllers=${controllers.join(',')} mode=${mode} backend=${targetBackend}`,
    });
    this.persistState();
    return { session: this.toView(session), grantId };
  }

  /** What local terminal commands run inside (Panel status; never claims more than is enforced). */
  getTerminalSandboxStatus(): TerminalSandboxStatus {
    return { ...this.terminalSandboxStatus };
  }

  /** True when a non-host backend of this kind is configured (unconfigured ones refuse with 501). */
  hasBackend(kind: Exclude<TargetBackendKind, 'local-os-sandbox'>): boolean {
    return Boolean(this.backends[kind]);
  }

  /** Operator proxy-scope allowlist (normalised origins). */
  getOperatorProxyScopes(): string[] {
    return [...this.operatorProxyScopes];
  }

  // ----- capabilities ----------------------------------------------------------

  /**
   * Re-run driver probes whose cached result is missing or stale, bounded by `timeoutMs` (a probe
   * that does not answer in time leaves the driver `probing`, which is reported as unavailable).
   */
  async refreshCapabilityProbes(options: { timeoutMs?: number; maxAgeMs?: number } = {}): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 3_000;
    const maxAgeMs = options.maxAgeMs ?? 30_000;
    const nowMs = this.now();
    const stale = (av: { state: string; probedAt?: string } | undefined): boolean =>
      !av || av.state === 'probing' || !av.probedAt || nowMs - Date.parse(av.probedAt) > maxAgeMs;
    const probes: Array<Promise<unknown>> = [];
    const drivers: Array<BrowserDriver | ComputerDriver | undefined> = [this.browserDriver, this.computerDriver];
    for (const b of Object.values(this.backends)) drivers.push(b?.browserDriver, b?.computerDriver);
    for (const d of new Set(drivers)) {
      if (!d?.probe) continue;
      if (!stale(d.availability?.())) continue;
      probes.push(Promise.resolve().then(() => d.probe!()).catch(() => undefined));
    }
    if (probes.length === 0) return;
    await withTimeout(Promise.all(probes), timeoutMs);
  }

  /** Capability descriptor for every target backend (what the launcher shows before a session exists). */
  describeCapabilities(): ControllerCapabilityDescriptor {
    return {
      schema: CONTROLLER_CAPABILITIES_SCHEMA,
      generatedAt: nowIso(this.now()),
      backends: TARGET_BACKEND_KINDS.map((b) => this.describeBackend(b)),
    };
  }

  /** Capability descriptor for one session: its backend, restricted to the controllers it enabled. */
  describeSessionCapabilities(sessionId: string): SessionCapabilityDescriptor {
    const s = this.requireSession(sessionId);
    const backend = this.describeBackend(s.targetBackend);
    return {
      schema: CONTROLLER_CAPABILITIES_SCHEMA,
      sessionId: s.sessionId,
      targetBackend: s.targetBackend,
      generatedAt: nowIso(this.now()),
      controllers: backend.controllers.filter((c) => s.controllers.includes(c.controller)),
    };
  }

  private describeBackend(targetBackend: TargetBackendKind): BackendCapabilityDescriptor {
    if (targetBackend !== 'local-os-sandbox' && !this.backends[targetBackend]) {
      const reason =
        targetBackend === 'docker'
          ? "Target backend 'docker' is not configured on this Panel (AGENT_OS_CONTROLLER_DOCKER_ENABLED=1 and a digest-pinned AGENT_OS_CONTROLLER_DOCKER_IMAGE); sessions are refused with 501."
          : "Target backend 'noca-openshell' is not configured on this Panel (AGENT_OS_CONTROLLER_NOCA_ENDPOINT); sessions are refused with 501.";
      return {
        targetBackend,
        configured: false,
        reason,
        controllers: TARGET_CONTROLLER_KINDS.map((c) => capabilityOf(c, 'unavailable', 'none', reason, [])),
      };
    }
    const backend = targetBackend === 'local-os-sandbox' ? null : this.backends[targetBackend]!;
    return {
      targetBackend,
      configured: true,
      reason: null,
      controllers: [
        this.describeComputer(backend, targetBackend),
        this.describeBrowser(backend),
        this.describeTerminal(backend, targetBackend),
      ],
    };
  }

  private describeComputer(backend: TargetBackendDriver | null, targetBackend: TargetBackendKind): ControllerCapability {
    const driver = backend ? backend.computerDriver : this.computerDriver;
    if (!driver) {
      const reason = backend
        ? `Backend '${targetBackend}' has no computer driver; computer sessions are refused with 501.`
        : 'No OS accessibility driver is configured (AGENT_OS_COMPUTER_DRIVER=native-os); computer sessions are refused with 501.';
      return capabilityOf('computer', 'unavailable', 'none', reason, []);
    }
    if (driver.kind === 'simulated') {
      return capabilityOf('computer', 'simulated', 'simulated', 'Simulated test driver: nothing is executed and every result is reported as simulated.', COMPUTER_ACTION_KINDS);
    }
    const av = driver.availability?.();
    const name = `native-os${av?.backend ? `/${av.backend}` : ''}`;
    if (av && !av.available) {
      return capabilityOf('computer', 'unavailable', name, `OS computer driver unavailable on this host: ${av.reason}`, []);
    }
    const support = driver.actionSupport?.();
    return capabilityOf('computer', 'live', name, support?.note ?? null, support ? support.supported : COMPUTER_ACTION_KINDS, support?.unsupported);
  }

  private describeBrowser(backend: TargetBackendDriver | null): ControllerCapability {
    const driver = backend ? backend.browserDriver : this.browserDriver;
    if (!driver) {
      return capabilityOf(
        'browser',
        'recording-only',
        'none',
        'No browser (CDP) transport is attached: actions are recorded as Teach-a-Skill steps and nothing is executed.',
        ['navigate', 'click', 'type', 'select', 'assert'],
        { screenshot: 'No browser is attached, so there is nothing to capture (recording only).' },
      );
    }
    if (driver.kind === 'simulated') {
      return capabilityOf('browser', 'simulated', 'simulated', 'Simulated test driver: nothing is executed and every result is reported as simulated.', BROWSER_ACTION_KINDS);
    }
    const av = driver.availability?.();
    if (av && !av.available) {
      return capabilityOf('browser', 'unavailable', driver.kind, `CDP browser unavailable: ${av.reason}`, []);
    }
    const support = driver.actionSupport?.();
    return capabilityOf('browser', 'live', driver.kind, support?.note ?? null, support ? support.supported : BROWSER_ACTION_KINDS, support?.unsupported);
  }

  private describeTerminal(backend: TargetBackendDriver | null, targetBackend: TargetBackendKind): ControllerCapability {
    if (backend) {
      if (!backend.terminalExecutor) {
        return capabilityOf('terminal', 'unavailable', 'none', `Backend '${targetBackend}' has no terminal executor; terminal sessions are refused with 501.`, []);
      }
      return capabilityOf('terminal', 'live', targetBackend, `Commands run inside the '${targetBackend}' backend, never on the host.`, TERMINAL_ACTION_KINDS);
    }
    const st = this.terminalSandboxStatus;
    if (!this.terminalExecutor) {
      return capabilityOf('terminal', 'unavailable', st.driver, `No OS sandbox is available for local terminal commands: ${st.detail}`, []);
    }
    return capabilityOf(
      'terminal',
      'live',
      st.driver,
      st.driver === 'unsandboxed-host' ? `UNSANDBOXED host execution (explicit opt-in): ${st.detail}` : st.detail || null,
      TERMINAL_ACTION_KINDS,
    );
  }

  /**
   * A host directory a terminal may use: absolute, existing, a directory (realpath), not a
   * filesystem root, not the home directory or any ancestor of it, and inside the active
   * workspace when one is configured.
   */
  private validateHostTerminalRoot(rawRoot: string): string {
    if (!isAbsolute(rawRoot)) invalid('terminalRoot must be an absolute path.');
    let real: string;
    try {
      real = realpathSync.native(rawRoot);
    } catch {
      invalid('terminalRoot does not exist.');
    }
    if (!statSync(real).isDirectory()) invalid('terminalRoot must be a directory.');
    if (real === parsePath(real).root) invalid('terminalRoot must not be a filesystem root.');
    const home = realpathNearest(homedir());
    if (isPathInside(real, home)) invalid('terminalRoot must not be the home directory or an ancestor of it.');
    if (this.getWorkspaceRoot) {
      let ws: string;
      try {
        ws = realpathSync.native(this.getWorkspaceRoot());
      } catch {
        invalid('The active workspace directory is not available.');
      }
      if (!isPathInside(ws, real)) invalid('terminalRoot must resolve inside the active workspace.');
    }
    return real;
  }

  getSession(sessionId: string): TargetSessionView {
    return this.toView(this.requireSession(sessionId));
  }

  getSessionDetail(sessionId: string): TargetSessionDetail {
    const s = this.requireSession(sessionId);
    return {
      ...this.toView(s),
      grantSeq: s.grantSeq,
      terminalRoot: s.terminalRoot,
      terminalHostRoot: s.terminalHostRoot,
      proxyScopes: [...s.proxyScopes],
      optInScreenshots: s.optInScreenshots,
      auditRetentionMs: s.auditRetentionMs,
      takeoverLatencyMs: s.takeoverLatencyMs,
      pendingConfirmations: s.confirmations.size,
      auditCount: s.audit.length,
    };
  }

  listSessions(params: { page?: number; pageSize?: number } = {}): PaginatedResult<TargetSessionView> {
    const page = params.page ?? 1;
    const pageSize = params.pageSize ?? 50;
    if (!Number.isSafeInteger(page) || page < 1) invalid('page must be an integer >= 1.');
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200) invalid('page_size must be an integer between 1 and 200.');
    const all = [...this.sessions.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.sessionId.localeCompare(b.sessionId))
      .map((s) => this.toView(s));
    const start = (page - 1) * pageSize;
    return { data: all.slice(start, start + pageSize), total: all.length, page, page_size: pageSize };
  }

  updateAllowlist(sessionId: string, patch: { appAllowlist?: unknown; allowedOrigins?: unknown }): TargetSessionView {
    const s = this.requireSession(sessionId);
    if (s.status === 'killed') throw new TargetControllerError(CONTROLLER_SESSION_KILLED_CODE, 'Killed sessions cannot change policy.', 409);
    if (patch.appAllowlist === undefined && patch.allowedOrigins === undefined) invalid('Provide appAllowlist and/or allowedOrigins.');
    const nextApps = patch.appAllowlist === undefined ? s.appAllowlist : normalizeAppAllowlist(patch.appAllowlist);
    const nextOrigins = patch.allowedOrigins === undefined ? s.allowedOrigins : normalizeOriginList(patch.allowedOrigins);
    if (s.controllers.includes('computer') && nextApps.length === 0) {
      throw new TargetControllerError(COMPUTER_APP_NOT_ALLOWLISTED_CODE, 'appAllowlist cannot be empty while the computer controller is enabled.', 400);
    }
    if (s.controllers.includes('browser') && nextOrigins.length === 0) invalid('allowedOrigins cannot be empty while the browser controller is enabled.');
    // A no-op update (same entries) changes nothing: no audit entry, no cancelled confirmations, no
    // persistence write. Otherwise a factor-less caller could flood the audit ring with no-ops.
    if (sameEntries(nextApps, s.appAllowlist) && sameEntries(nextOrigins, s.allowedOrigins)) return this.toView(s);
    s.appAllowlist = nextApps;
    s.allowedOrigins = nextOrigins;
    if (s.browserSession) {
      // Update in place: keeps the takeover mode and the Teach-a-Skill recorded steps.
      s.browserSession.allowedOrigins.splice(0, s.browserSession.allowedOrigins.length, ...nextOrigins);
    }
    // A policy change invalidates outstanding Lite confirmations (they were shown under the old policy).
    this.invalidatePending(s);
    this.pushAudit(s, {
      controller: 'system',
      action: 'allowlist_updated',
      outcome: 'allowlist_updated',
      summary: `apps=${nextApps.length} origins=${nextOrigins.length}`,
    });
    this.persistState();
    return this.toView(s);
  }

  // ----- action normalisation & risk ---------------------------------------

  private normalizeAction(s: InternalTargetSession, input: DispatchControllerActionInput): NormalizedAction {
    if (typeof input.controller !== 'string') invalid('controller is required.');
    const controller = input.controller.trim().toLowerCase() as TargetControllerKind;
    if (!TARGET_CONTROLLER_KINDS.includes(controller)) invalid(`Unknown controller '${input.controller}'.`);
    if (!s.controllers.includes(controller)) {
      throw new TargetControllerError(CONTROLLER_NOT_ENABLED_CODE, `Controller '${controller}' is not enabled in this session.`, 403);
    }
    if (typeof input.action !== 'string' || !input.action.trim()) invalid('action is required.');
    const action = input.action.trim().toLowerCase();
    const vocab = controller === 'computer' ? COMPUTER_ACTIONS : controller === 'browser' ? BROWSER_ACTIONS : TERMINAL_ACTIONS;
    if (!vocab.has(action)) invalid(`Unknown ${controller} action '${input.action}'. Allowed: ${[...vocab].join(', ')}.`);

    const targetRaw = optionalString(input.target, 'target', 256);
    const url = optionalString(input.url, 'url');
    const selector = optionalString(input.selector, 'selector');
    const text = optionalString(input.text, 'text', MAX_TEXT_CHARS);
    const shortcutRaw = optionalString(input.shortcut, 'shortcut', 64);
    const commandRaw = optionalString(input.command, 'command', 1024);
    const cwdRaw = optionalString(input.cwd, 'cwd', 4096);
    let args: string[] | null = null;
    if (input.args !== undefined && input.args !== null) {
      if (!Array.isArray(input.args) || input.args.some((a) => typeof a !== 'string')) invalid('args must be an array of strings.');
      if (input.args.length > MAX_ARGS) invalid(`args supports at most ${MAX_ARGS} entries.`);
      if (input.args.some((a) => a.length > 8192)) invalid('args entries must be at most 8192 characters.');
      args = [...input.args];
    }
    let timeoutMs = DEFAULT_TERMINAL_TIMEOUT_MS;
    if (input.timeoutMs !== undefined && input.timeoutMs !== null) {
      if (typeof input.timeoutMs !== 'number' || !Number.isInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > MAX_TERMINAL_TIMEOUT_MS) {
        invalid(`timeoutMs must be an integer between 1 and ${MAX_TERMINAL_TIMEOUT_MS}.`);
      }
      timeoutMs = input.timeoutMs as number;
    }

    const foreign = (field: string, value: unknown) => {
      if (value !== null && value !== undefined) invalid(`${field} is not valid for ${controller}.${action}.`);
    };
    const receiptReasons: string[] = [];
    let mutating = false;
    let target: string | null = null;
    let normUrl: string | null = null;
    let shortcut: string | null = null;
    let command: string | null = null;
    let cwd: string | null = null;
    let summary = '';

    if (controller === 'computer') {
      foreign('url', url);
      foreign('command', commandRaw);
      foreign('args', args);
      foreign('cwd', cwdRaw);
      if (input.timeoutMs !== undefined) foreign('timeoutMs', input.timeoutMs);
      if (!targetRaw || !targetRaw.trim()) invalid('target (application/window) is required for computer actions.');
      target = targetRaw!.trim();
      if (action === 'type' && (text === null || text === '')) invalid('text is required for computer.type.');
      if (action !== 'type' && text !== null) invalid(`text is only valid for computer.type.`);
      if (action === 'shortcut') {
        if (!shortcutRaw) invalid('shortcut is required for computer.shortcut.');
        shortcut = normalizeShortcut(shortcutRaw!);
      } else if (shortcutRaw !== null) {
        invalid('shortcut is only valid for computer.shortcut.');
      }
      if ((action === 'inspect_tree' || action === 'screenshot') && selector !== null) invalid(`selector is not valid for computer.${action}.`);
      mutating = COMPUTER_MUTATING.has(action);
      if (COMPUTER_ALWAYS_DESTRUCTIVE.has(action)) receiptReasons.push(`computer.${action} is destructive`);
      if ((action === 'click' || action === 'focus' || action === 'type') && isDestructiveLabel(selector)) {
        if (action !== 'focus') receiptReasons.push('target element label is destructive/irreversible/financial');
      }
      if (action === 'type' && text !== null && /[\r\n]/.test(text)) receiptReasons.push('typed text contains Enter (form submit)');
      if (action === 'shortcut' && shortcut && isDestructiveShortcut(shortcut)) receiptReasons.push(`shortcut ${shortcut} submits, deletes or closes/quits`);
      summary = `computer.${action} on ${target}${selector ? ` selector ${selector}` : ''}${shortcut ? ` keys ${shortcut}` : ''}${text !== null ? ` (${text.length} chars typed)` : ''}`;
    } else if (controller === 'browser') {
      foreign('target', targetRaw);
      foreign('command', commandRaw);
      foreign('args', args);
      foreign('cwd', cwdRaw);
      foreign('shortcut', shortcutRaw);
      if (input.timeoutMs !== undefined) foreign('timeoutMs', input.timeoutMs);
      if (!url) invalid('url is required for browser actions.');
      let parsed: URL;
      try {
        parsed = new URL(url!);
      } catch {
        invalid('url must be an absolute URL.');
      }
      if (parsed.username || parsed.password) invalid('url must not contain credentials.');
      normUrl = parsed.toString();
      if ((action === 'click' || action === 'type' || action === 'select') && !selector) invalid(`selector is required for browser.${action}.`);
      if ((action === 'type' || action === 'select') && text === null) invalid(`text (value) is required for browser.${action}.`);
      // browser.assert takes an optional expected text (substring of the element's / page's text).
      if (action !== 'type' && action !== 'select' && action !== 'assert' && text !== null) invalid(`text is not valid for browser.${action}.`);
      if (action === 'assert' && text === '') invalid('text for browser.assert must not be empty (omit it to assert only the URL / selector).');
      mutating = BROWSER_MUTATING.has(action);
      if ((action === 'click' || action === 'select') && (isDestructiveLabel(selector) || (action === 'select' && isDestructiveLabel(text)))) {
        receiptReasons.push('target element / option is destructive/irreversible/financial');
      }
      if (action === 'type' && text !== null && /[\r\n]/.test(text)) receiptReasons.push('typed text contains Enter (form submit)');
      summary = `browser.${action} ${parsed.origin}${parsed.pathname}${selector ? ` selector ${selector}` : ''}${action === 'type' && text !== null ? ` (${text.length} chars typed)` : ''}${action === 'assert' && text !== null ? ` (expects ${text.length} chars of text)` : ''}`;
    } else {
      foreign('target', targetRaw);
      foreign('url', url);
      foreign('selector', selector);
      foreign('text', text);
      foreign('shortcut', shortcutRaw);
      if (!commandRaw || !commandRaw.trim()) invalid('command is required for terminal.exec.');
      command = commandRaw!.trim();
      args = args ?? [];
      const root = s.terminalRoot;
      if (!root) invalid('Session has no terminal root.');
      const local = s.targetBackend === 'local-os-sandbox';
      if (cwdRaw === null || cwdRaw === '') {
        cwd = root;
      } else if (local) {
        const abs = isAbsolute(cwdRaw) ? cwdRaw : resolvePath(root!, cwdRaw);
        let real: string;
        try {
          real = realpathSync.native(abs);
        } catch {
          policyDeny('cwd does not exist.');
        }
        if (!isPathInside(root!, real)) policyDeny('cwd must resolve inside the session terminal root.');
        if (!statSync(real).isDirectory()) invalid('cwd must be a directory.');
        cwd = real;
      } else {
        const abs = posixPath.isAbsolute(cwdRaw) ? posixPath.normalize(cwdRaw) : posixPath.resolve(root!, cwdRaw);
        if (!(abs === root || abs.startsWith(root!.endsWith('/') ? root! : `${root}/`))) policyDeny('cwd must resolve inside the session terminal root.');
        cwd = abs;
      }
      const decision = evaluateTerminalPolicy(command, args, {
        root: root!,
        cwd: cwd!,
        allowlist: this.terminalAllowlist,
        trustedExecutables: this.trustedExecutables,
        local,
      });
      receiptReasons.push(...decision.receiptReasons);
      mutating = true;
      const rel = local ? (cwd === root ? '.' : cwd!.slice(root!.length + 1)) : cwd!;
      summary = `terminal.exec ${decision.binary}${args.length ? ` ${args.join(' ')}` : ''} (cwd ${rel})`;
    }

    const binding: ControllerActionBinding = {
      sessionId: s.sessionId,
      grantSeq: s.grantSeq,
      controller,
      action,
      target,
      url: normUrl,
      selector,
      textDigest: text !== null ? digestTypedText(text) : null,
      shortcut,
      command,
      args: controller === 'terminal' ? args : null,
      cwd,
    };
    const { termsDigest } = buildControllerActionTerms(binding);
    return {
      controller,
      action,
      target,
      url: normUrl,
      selector,
      text,
      shortcut,
      command,
      args: controller === 'terminal' ? args : null,
      cwd,
      timeoutMs,
      binding,
      termsDigest,
      actionSummary: truncate(redact(summary), 400),
      receiptReasons,
      mutating,
    };
  }

  private receiptRequired(s: InternalTargetSession, a: NormalizedAction): boolean {
    if (a.receiptReasons.length > 0) return true;
    if (a.controller === 'terminal') return false;
    // Codex (terminal/code-focused) and Lite require receipts for every GUI mutation.
    return s.mode !== 'native' && a.mutating;
  }

  private receiptErrorCode(controller: TargetControllerKind): string {
    return controller === 'computer'
      ? COMPUTER_MUTATION_RECEIPT_REQUIRED_CODE
      : controller === 'browser'
        ? BROWSER_MUTATION_RECEIPT_REQUIRED_CODE
        : TERMINAL_RECEIPT_REQUIRED_CODE;
  }

  /** Verify (never consume) a receipt for the exact action. */
  private verifyReceipt(a: NormalizedAction, receipt: DecisionReceipt | undefined): { keys: string[]; payloadDigest: string } {
    const code = this.receiptErrorCode(a.controller);
    const extra = { actionSummary: a.actionSummary, termsDigest: a.termsDigest, reasons: a.receiptReasons };
    const trusted = this.getTrustedSignerKeys();
    if (!trusted || trusted.length === 0) {
      throw new TargetControllerError(NO_TRUSTED_SIGNERS_CONFIGURED_CODE, 'No trusted approver public keys configured; receipt-gated action refused.', 403, extra);
    }
    if (!receipt || typeof receipt !== 'object') {
      throw new TargetControllerError(code, `Signed DecisionReceipt required for ${a.controller}.${a.action}.`, 403, extra);
    }
    const payload = (receipt as DecisionReceipt).payload;
    if (!payload || typeof payload !== 'object' || typeof payload.request_id !== 'string' || !payload.request_id) {
      throw new TargetControllerError(code, 'DecisionReceipt is malformed (missing payload.request_id).', 403, extra);
    }
    const check = verifyDecisionReceipt(receipt, { trustedPublicKeys: trusted, requireTrustedSigner: true, expectedTermsDigest: a.termsDigest });
    if (!check.valid) {
      throw new TargetControllerError(code, `Invalid DecisionReceipt: ${check.reason ?? 'VERIFICATION_FAILED'}`, 403, extra);
    }
    if (payload.decision !== 'approved') {
      throw new TargetControllerError(code, `DecisionReceipt decision is '${payload.decision}', not 'approved'.`, 403, extra);
    }
    const decidedAt = Date.parse(payload.decided_at);
    const nowMs = this.now();
    if (!Number.isFinite(decidedAt) || decidedAt > nowMs + RECEIPT_CLOCK_SKEW_MS || nowMs - decidedAt > this.receiptMaxAgeMs) {
      throw new TargetControllerError(code, 'DecisionReceipt is expired or not yet valid.', 403, extra);
    }
    const keys = [`rid:${payload.request_id}`, `pd:${receipt.payload_digest}`];
    if (keys.some((k) => this.usedReceipts.has(k))) {
      throw new TargetControllerError(code, 'DecisionReceipt has already been used (replay refused).', 403, extra);
    }
    return { keys, payloadDigest: receipt.payload_digest };
  }

  private checkLiteConfirmation(s: InternalTargetSession, a: NormalizedAction, confirmationId: string | undefined): PendingConfirmation {
    const nowMs = this.now();
    if (typeof confirmationId === 'string' && confirmationId) {
      const c = s.confirmations.get(confirmationId);
      if (c && c.confirmed && c.expiresAtMs > nowMs && c.grantSeq === s.grantSeq && safeEqual(c.digest, a.termsDigest)) {
        return c;
      }
      if (c && !c.confirmed && c.expiresAtMs > nowMs && safeEqual(c.digest, a.termsDigest)) {
        throw new TargetControllerError(CONTROLLER_LITE_APPROVAL_REQUIRED_CODE, 'Lite mode: this step has not been confirmed yet.', 409, {
          confirmation: { confirmationId: c.confirmationId, actionSummary: c.actionSummary, expiresAt: nowIso(c.expiresAtMs) },
        });
      }
    }
    if (s.confirmations.size >= MAX_PENDING_CONFIRMATIONS) {
      // Drop the oldest outstanding confirmation; it would need re-confirming anyway.
      const oldest = [...s.confirmations.values()].sort((x, y) => x.expiresAtMs - y.expiresAtMs)[0];
      if (oldest) s.confirmations.delete(oldest.confirmationId);
    }
    const c: PendingConfirmation = {
      confirmationId: mintId('tcc_'),
      digest: a.termsDigest,
      actionSummary: a.actionSummary,
      grantSeq: s.grantSeq,
      expiresAtMs: nowMs + CONFIRMATION_TTL_MS,
      confirmed: false,
    };
    s.confirmations.set(c.confirmationId, c);
    throw new TargetControllerError(CONTROLLER_LITE_APPROVAL_REQUIRED_CODE, `Lite mode requires a human confirmation for ${a.controller}.${a.action}.`, 409, {
      confirmation: { confirmationId: c.confirmationId, actionSummary: c.actionSummary, expiresAt: nowIso(c.expiresAtMs) },
    });
  }

  /** Describe an action exactly as the manager would gate it (for UIs and receipt signing). */
  previewAction(sessionId: string, input: Omit<DispatchControllerActionInput, 'grantId'> & { grantId?: string }): ControllerActionPreview {
    const s = this.requireSession(sessionId);
    const a = this.normalizeAction(s, { ...input, grantId: input.grantId ?? '' });
    return {
      controller: a.controller,
      action: a.action,
      actionSummary: a.actionSummary,
      termsDigest: a.termsDigest,
      receiptRequired: this.receiptRequired(s, a),
      receiptReasons: [...a.receiptReasons],
      confirmationRequired: s.mode === 'lite',
    };
  }

  /** Human confirmation of a pending Lite step (server-minted, single use, bound to the action digest). */
  confirmAction(sessionId: string, confirmationId: unknown): { confirmationId: string; confirmed: true; expiresAt: string } {
    const s = this.requireSession(sessionId);
    const refusal = this.stateRefusal(s);
    if (refusal) throw refusal;
    if (typeof confirmationId !== 'string' || !confirmationId) invalid('confirmationId is required.');
    const c = s.confirmations.get(confirmationId as string);
    if (!c) throw new TargetControllerError(CONTROLLER_CONFIRMATION_NOT_FOUND_CODE, 'Unknown, used or invalidated confirmation.', 404);
    if (c.expiresAtMs <= this.now() || c.grantSeq !== s.grantSeq) {
      s.confirmations.delete(c.confirmationId);
      throw new TargetControllerError(CONTROLLER_CONFIRMATION_EXPIRED_CODE, 'Confirmation expired; request the step again.', 409);
    }
    c.confirmed = true;
    this.pushAudit(s, { controller: 'system', action: 'lite_confirmed', outcome: 'confirmed', summary: c.actionSummary });
    this.persistState();
    return { confirmationId: c.confirmationId, confirmed: true, expiresAt: nowIso(c.expiresAtMs) };
  }

  private validateScreenshot(s: InternalTargetSession, controller: TargetControllerKind, shot: ControllerScreenshotInput): Buffer {
    if (controller === 'terminal') {
      throw new TargetControllerError(CONTROLLER_SCREENSHOT_REFUSED_CODE, 'Screenshots are only accepted for computer and browser controllers.', 400);
    }
    if (!s.optInScreenshots) {
      throw new TargetControllerError(CONTROLLER_SCREENSHOT_REFUSED_CODE, 'Screenshot persistence requires optInScreenshots on the session.', 400);
    }
    if (!shot || typeof shot !== 'object' || !SCREENSHOT_MIME_TYPES.has(shot.mimeType) || typeof shot.imageBase64 !== 'string') {
      invalid('screenshot must be { mimeType: image/png|image/jpeg|image/webp, imageBase64, alreadyMasked: true }.');
    }
    if (shot.alreadyMasked !== true) {
      throw new TargetControllerError(
        CONTROLLER_SCREENSHOT_REFUSED_CODE,
        'Refusing to persist a screenshot without an explicit alreadyMasked attestation (sensitive fields must be masked before persistence).',
        400,
      );
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(shot.imageBase64)) invalid('screenshot.imageBase64 must be base64.');
    const bytes = Buffer.from(shot.imageBase64, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_SCREENSHOT_BYTES) {
      throw new TargetControllerError(CONTROLLER_SCREENSHOT_REFUSED_CODE, `Screenshot must be 1..${MAX_SCREENSHOT_BYTES} bytes.`, 413);
    }
    return bytes;
  }

  private storeScreenshot(s: InternalTargetSession, mimeType: ScreenshotMimeType, bytes: Buffer): string {
    const ref = mintId('tcshot_');
    const expiresAt = nowIso(this.now() + s.auditRetentionMs);
    if (this.screenshotDir) {
      mkdirSync(this.screenshotDir, { recursive: true });
      writeFileSync(join(this.screenshotDir, `${ref}.bin`), bytes, { mode: 0o600 });
      this.screenshots.set(ref, { ref, sessionId: s.sessionId, mimeType, expiresAt });
    } else {
      this.screenshots.set(ref, { ref, sessionId: s.sessionId, mimeType, expiresAt, bytes });
    }
    return ref;
  }

  /** Read a persisted (masked, attested) screenshot by audit `screenshotRef`. */
  getScreenshot(sessionId: string, ref: string): { mimeType: ScreenshotMimeType; imageBase64: string } | null {
    this.requireSession(sessionId);
    this.pruneAll();
    const shot = this.screenshots.get(ref);
    if (!shot || shot.sessionId !== sessionId) return null;
    let bytes = shot.bytes;
    if (!bytes && this.screenshotDir) {
      try {
        bytes = readFileSync(join(this.screenshotDir, `${ref}.bin`));
      } catch {
        return null;
      }
    }
    return bytes ? { mimeType: shot.mimeType, imageBase64: bytes.toString('base64') } : null;
  }

  // ----- dispatch ----------------------------------------------------------

  async dispatchAction(sessionId: string, input: DispatchControllerActionInput): Promise<ControllerDispatchResult> {
    const s = this.requireSession(sessionId);
    const refusal = this.stateRefusal(s);
    if (refusal) throw refusal;
    if (this.killSwitch) {
      const ks = this.killSwitch.check({ delegationGrantIds: [s.sessionId] });
      if (!ks.allowed) {
        void this.kill(s.sessionId, { reason: ks.reason });
        throw new TargetControllerError(CONTROLLER_KILL_SWITCH_ACTIVE_CODE, ks.reason, 409);
      }
    }
    const grantOk = typeof input.grantId === 'string' && s.activeGrantId !== null && safeEqual(input.grantId, s.activeGrantId);
    if (!grantOk) {
      // Anyone on loopback can post here: the refusal is audited only within the per-session denied
      // bucket, as `unauthenticated` noise (its own bounded share, evicted first), and NEVER as a
      // `system` lifecycle entry.
      this.takeDeniedDispatchToken(s);
      const revoked = typeof input.grantId === 'string' && s.recentlyRevokedGrantIds.includes(input.grantId);
      this.pushAudit(s, {
        controller: auditControllerOf(input.controller),
        action: typeof input.action === 'string' ? input.action.slice(0, 32) : 'unknown',
        outcome: 'denied',
        summary: `${CONTROLLER_GRANT_REVOKED_CODE}: ${revoked ? 'revoked grant' : 'missing or unknown grant'}${this.suppressedSuffix(s)}`,
        noise: 'unauthenticated',
      });
      this.persistState();
      throw new TargetControllerError(CONTROLLER_GRANT_REVOKED_CODE, 'An active, server-issued grant is required for controller dispatch.', 403);
    }

    let a: NormalizedAction | null = null;
    let verified: { keys: string[]; payloadDigest: string } | null = null;
    let confirmation: PendingConfirmation | null = null;
    let screenshotBytes: Buffer | null = null;
    let terminalEnv: PreparedTerminalEnv | null = null;
    try {
      a = this.normalizeAction(s, input);
      // Policy checks that do not depend on approvals.
      if (a.controller === 'computer' && !s.appAllowlist.some((e) => e.toLowerCase() === a!.target!.toLowerCase())) {
        throw new TargetControllerError(COMPUTER_APP_NOT_ALLOWLISTED_CODE, `Application '${a.target}' is not in the session appAllowlist.`, 403);
      }
      if (a.controller === 'browser') {
        const origin = new URL(a.url!).origin;
        if (!a.url!.startsWith('https:') || !s.allowedOrigins.includes(origin)) {
          throw new TargetControllerError(BROWSER_ORIGIN_BLOCKED_CODE, `Origin '${origin}' is outside the session allowedOrigins.`, 403);
        }
        const bs = s.browserSession;
        const gate = bs?.assertAgentActionAllowed({ url: a.url!, mutating: false });
        if (!bs || !gate || !gate.allowed) {
          throw new TargetControllerError(gate && !gate.allowed ? gate.code : CONTROLLER_NOT_ENABLED_CODE, gate && !gate.allowed ? gate.reason : 'Browser session unavailable.', 409);
        }
      }
      if (input.screenshot !== undefined && input.screenshot !== null) {
        if (a.action !== 'screenshot') invalid('screenshot is only valid for the screenshot action.');
        screenshotBytes = this.validateScreenshot(s, a.controller, input.screenshot);
      }
      // Lite: the per-step human confirmation comes first (UI flow: 409 → confirm → re-post); with a
      // valid confirmed confirmationId the request then proceeds to the receipt check (403 if missing).
      if (s.mode === 'lite') confirmation = this.checkLiteConfirmation(s, a, input.confirmationId);
      else if (input.confirmationId !== undefined && input.confirmationId !== null) invalid('confirmationId is only valid in lite mode.');
      // Receipt: verify against trusted signers BEFORE anything is consumed.
      if (this.receiptRequired(s, a)) verified = this.verifyReceipt(a, input.decisionReceipt);
      else if (input.decisionReceipt !== undefined && input.decisionReceipt !== null) {
        // A receipt on an action that does not need one is still verified (never silently ignored).
        verified = this.verifyReceipt(a, input.decisionReceipt);
      }
      if (a.controller === 'browser' && verified) {
        // The recorder gate re-checks origin + takeover with the verified digest.
        const gate = s.browserSession!.assertAgentActionAllowed({ url: a.url!, mutating: true, verifiedReceiptDigest: verified.payloadDigest });
        if (!gate.allowed) throw new TargetControllerError(gate.code, gate.reason, 403);
      }
      // Local terminal: build + verify the zero-credential child env (and issue the per-action proxy
      // token) LAST, so refused actions never mint tokens. A leak refuses the spawn (403).
      if (a.controller === 'terminal' && (!this.backendFor(s) || this.backendFor(s)?.runsLocalProcess)) terminalEnv = this.prepareTerminalEnv(s);
    } catch (err) {
      const e = err instanceof TargetControllerError ? err : new TargetControllerError(CONTROLLER_INVALID_REQUEST_CODE, err instanceof Error ? err.message : String(err), 400);
      const pendingConfirmation = e.code === CONTROLLER_LITE_APPROVAL_REQUIRED_CODE;
      // Grant-bearing refusals (policy denials, Lite confirmations) come from the session's own agent:
      // they are not rate limited (the agent must see the real refusal code) and are held to the
      // grant-bearing `denied` share of the ring, so they can never evict lifecycle entries or steps.
      const controller = a?.controller ?? auditControllerOf(typeof input.controller === 'string' ? input.controller.toLowerCase() : input.controller);
      this.pushAudit(s, {
        controller,
        action: a?.action ?? String(input.action ?? '').slice(0, 32),
        outcome: pendingConfirmation ? 'confirmation_required' : 'denied',
        summary: `${e.code}: ${a ? a.actionSummary : e.message}${pendingConfirmation ? '' : this.suppressedSuffix(s)}`,
        // A request that named no valid controller is noise, never a lifecycle entry.
        ...(controller === 'unknown' ? { noise: 'unauthenticated' as const } : {}),
      });
      this.persistState();
      throw e;
    }

    // Every check passed: consume single-use approvals atomically (no await since verification).
    const nowMs = this.now();
    if (verified) for (const k of verified.keys) this.usedReceipts.set(k, nowMs);
    if (confirmation) s.confirmations.delete(confirmation.confirmationId);

    const actionId = mintId('tca_').slice(0, 28);
    let markSettled!: () => void;
    const settled = new Promise<void>((r) => {
      markSettled = r;
    });
    const entry: InFlightAction = {
      actionId,
      controller: a.controller,
      action: a.action,
      abort: new AbortController(),
      startedAtMs: nowMs,
      interruptedBy: null,
      settled,
      markSettled,
      finalOutcome: null,
    };
    s.lastDispatchedAt = nowIso(nowMs);
    s.inFlight.set(actionId, entry);
    this.persistState();

    let result: ControllerActionResult;
    let driverScreenshot: ControllerScreenshotInput | undefined;
    let driverAborted = false;
    let terminalExit: TerminalExecResult['exitStatus'] | null = null;
    try {
      const backend = this.backendFor(s);
      if (a.controller === 'computer') {
        const driver = backend ? backend.computerDriver : this.computerDriver;
        if (!driver) throw new TargetControllerError(COMPUTER_DRIVER_UNAVAILABLE_CODE, 'No computer driver configured.', 501);
        const r = await driver.run({
          sessionId: s.sessionId,
          targetApp: a.target!,
          action: a.action as ComputerActionKind,
          ...(a.selector !== null ? { selector: a.selector } : {}),
          ...(a.text !== null ? { text: a.text } : {}),
          ...(a.shortcut !== null ? { shortcut: a.shortcut } : {}),
          appAllowlist: [...s.appAllowlist],
          signal: entry.abort.signal,
        });
        driverAborted = r.aborted === true;
        driverScreenshot = r.screenshot;
        const simulated = driver.kind === 'simulated';
        result = {
          ok: r.ok && !simulated && !driverAborted,
          outcome: driverAborted ? 'aborted' : simulated ? 'simulated' : r.ok ? 'ok' : 'failed',
          summary: truncate(redact(`${simulated ? '[simulated driver — not executed] ' : ''}${r.summary}`), MAX_RESULT_SUMMARY_CHARS),
          ...(r.accessibilityTree ? { accessibilityTree: redact(r.accessibilityTree).slice(0, 64 * 1024) } : {}),
        };
      } else if (a.controller === 'browser') {
        const driver = backend ? backend.browserDriver : this.browserDriver;
        // Teach-a-Skill recorder gets redacted values only.
        s.browserSession?.recordStep({
          actor: 'agent',
          action: (a.action === 'screenshot' ? 'assert' : a.action) as 'navigate' | 'click' | 'type' | 'select' | 'assert',
          url: a.url!,
          ...(a.selector !== null ? { selector: a.selector } : {}),
          ...(a.text !== null ? { value: redact(a.text) } : {}),
        });
        if (!driver) {
          result = {
            ok: false,
            outcome: 'recorded_only',
            summary: truncate(redact(`${a.actionSummary} — recorded only: no browser (CDP) transport is attached, nothing was executed.`), MAX_RESULT_SUMMARY_CHARS),
          };
        } else {
          const r = await driver.run({
            sessionId: s.sessionId,
            action: a.action as BrowserActionKind,
            url: a.url!,
            ...(a.selector !== null ? { selector: a.selector } : {}),
            ...(a.text !== null ? { text: a.text } : {}),
            allowedOrigins: [...s.allowedOrigins],
            signal: entry.abort.signal,
          });
          driverAborted = r.aborted === true;
          driverScreenshot = r.screenshot;
          const simulated = driver.kind === 'simulated';
          result = {
            ok: r.ok && !simulated && !driverAborted,
            outcome: driverAborted ? 'aborted' : simulated ? 'simulated' : r.ok ? 'ok' : 'failed',
            summary: truncate(redact(`${simulated ? '[simulated driver — not executed] ' : ''}${r.summary}`), MAX_RESULT_SUMMARY_CHARS),
          };
        }
      } else {
        const executor = backend ? backend.terminalExecutor : this.terminalExecutor;
        if (!executor) throw new TargetControllerError(CONTROLLER_BACKEND_UNAVAILABLE_CODE, 'No terminal executor for this backend.', 501);
        let r: TerminalExecResult;
        try {
          r = await executor({
            sessionId: s.sessionId,
            command: a.command!,
            args: a.args ?? [],
            cwd: a.cwd!,
            env: terminalEnv ? terminalEnv.env : this.buildTerminalChildEnv(),
            timeoutMs: a.timeoutMs,
            signal: entry.abort.signal,
            ...(s.terminalRoot ? { root: s.terminalRoot } : {}),
            ...(s.terminalHostRoot ? { hostRoot: s.terminalHostRoot } : {}),
            network: {
              mode: s.proxyScopes.length > 0 ? 'proxy-socket-only' : 'isolated',
              ...(terminalEnv?.proxySocketPath ? { proxySocketPath: terminalEnv.proxySocketPath } : {}),
              ...(terminalEnv?.proxyUrl ? { proxyUrl: terminalEnv.proxyUrl } : {}),
            },
          });
        } finally {
          // The per-action token dies the moment the command settles (exit, timeout, kill, error).
          if (terminalEnv) this.endTerminalToken(terminalEnv);
        }
        if (terminalEnv?.token) {
          const tok = terminalEnv.token;
          r = { ...r, stdout: scrubToken(r.stdout, tok, this.credentialBroker), stderr: scrubToken(r.stderr, tok, this.credentialBroker) };
        }
        terminalExit = r.exitStatus;
        if (r.backendPaused && s.status === 'active') {
          // The remote target paused itself (connectivity / transport policy): pause the session
          // too. Only an explicit hand back (fresh grant, `onFreshGrant`) resumes it.
          this.reportDisconnect(s.sessionId);
          this.reportReconnect(s.sessionId);
        }
        const outcome: ControllerActionOutcome =
          r.exitStatus === 'exited'
            ? r.exitCode === 0
              ? 'ok'
              : 'failed'
            : r.exitStatus === 'aborted'
              ? entry.interruptedBy === 'kill'
                ? 'killed'
                : 'aborted'
              : r.exitStatus;
        const stdout = redact(r.stdout).slice(0, 64 * 1024);
        const stderr = redact(r.stderr).slice(0, 64 * 1024);
        const status =
          r.exitStatus === 'exited'
            ? `exit ${r.exitCode}`
            : r.exitStatus === 'signalled'
              ? `signal ${r.signal}`
              : r.exitStatus === 'timed_out'
                ? `timed out after ${a.timeoutMs} ms`
                : r.exitStatus === 'spawn_error'
                  ? 'spawn error'
                  : 'aborted';
        const tail = (stdout.trim() || stderr.trim()).slice(-1500);
        result = {
          ok: outcome === 'ok',
          outcome,
          exitCode: r.exitCode,
          exitSignal: r.signal,
          summary: truncate(`${a.actionSummary} → ${status}${tail ? `\n${tail}` : ''}`, MAX_RESULT_SUMMARY_CHARS),
          stdout,
          stderr,
        };
      }
    } catch (err) {
      result = {
        ok: false,
        outcome: 'failed',
        summary: truncate(redact(`${a.actionSummary} → driver error: ${err instanceof Error ? err.message : String(err)}`), MAX_RESULT_SUMMARY_CHARS),
      };
    }

    s.inFlight.delete(actionId);
    // Kill outcome bookkeeping (also updates an already-returned kill report).
    if (entry.interruptedBy === 'kill') {
      const killed = terminalExit === 'aborted' || terminalExit === 'timed_out' || driverAborted;
      const completed = terminalExit === 'exited' || terminalExit === 'signalled';
      entry.finalOutcome = killed ? 'killed' : completed ? 'completed_before_kill' : 'unknown';
      const rec = s.lastInFlightOutcomes.find((o) => o.actionId === actionId);
      if (rec) rec.outcome = entry.finalOutcome;
    }
    entry.markSettled();

    // Stored only now, together with the audit step that references it (unreferenced files are pruned).
    let screenshotRef: string | undefined;
    if (screenshotBytes && input.screenshot) screenshotRef = this.storeScreenshot(s, input.screenshot.mimeType, screenshotBytes);
    // Screenshot from a driver: persisted only with opt-in AND a masking attestation.
    let screenshotNote = '';
    if (driverScreenshot && !screenshotRef) {
      try {
        const bytes = this.validateScreenshot(s, a.controller, driverScreenshot);
        screenshotRef = this.storeScreenshot(s, driverScreenshot.mimeType, bytes);
      } catch (err) {
        screenshotNote = ` [screenshot not persisted: ${err instanceof TargetControllerError ? err.code : 'invalid'}]`;
      }
    }

    if (entry.interruptedBy) {
      const cause = entry.interruptedBy;
      const outcome: ControllerAuditOutcome = cause === 'kill' ? 'stale_after_kill' : cause === 'disconnect' ? 'stale_after_disconnect' : 'stale_after_takeover';
      const step = this.pushAudit(s, {
        controller: a.controller,
        action: a.action,
        outcome,
        summary: `${a.actionSummary} → late result discarded after ${cause} (${result.outcome})`,
        ...(verified ? { receiptDigest: verified.payloadDigest } : {}),
        ...(screenshotRef ? { screenshotRef } : {}),
      });
      this.persistState();
      const code = cause === 'kill' ? CONTROLLER_SESSION_KILLED_CODE : cause === 'disconnect' ? CONTROLLER_PAUSED_DISCONNECTED_CODE : HUMAN_TAKEOVER_ACTIVE_CODE;
      throw new TargetControllerError(code, `Action was interrupted by ${cause}; its late result was discarded and nothing resumes.`, 409, {
        auditId: step.id,
        outcome: result.outcome,
      });
    }

    const step = this.pushAudit(s, {
      controller: a.controller,
      action: a.action,
      outcome: result.outcome,
      summary: `${a.controller === 'terminal' ? result.summary.split('\n')[0] : `${a.actionSummary} → ${result.outcome}`}${screenshotNote}`,
      ...(verified ? { receiptDigest: verified.payloadDigest } : {}),
      ...(screenshotRef ? { screenshotRef } : {}),
    });
    this.persistState();
    return { result, auditId: step.id, actionId };
  }

  /**
   * The zero-credential base env handed to local terminal children (shared protocol-core allowlist
   * builder), WITHOUT the per-action proxy session entries (those are added at spawn time).
   */
  buildTerminalChildEnv(): Record<string, string> {
    return buildZeroCredentialChildEnv(this.hostEnv()).env;
  }

  /** Builds + verifies the spawn env; issues the per-action proxy token when a broker is configured. */
  private prepareTerminalEnv(s: InternalTargetSession): PreparedTerminalEnv {
    const broker = this.credentialBroker;
    let issued: { sessionId: string; token: string; proxyUrl: string; proxySocketPath?: string } | null = null;
    if (broker) {
      try {
        issued = broker.issueSessionToken({
          principalId: 'agent-os-local-operator',
          agentId: s.sessionId,
          target: `controller-session:${s.sessionId}`,
          // Scopes are HOSTS for the proxy; with no scopes the token authorises nothing.
          allowedHosts: s.proxyScopes.map((o) => proxyScopeHost(o)),
          allowedActions: s.proxyScopes.length > 0 ? [...this.terminalProxyActions] : [],
          ttlMs: 15 * 60 * 1000,
        });
      } catch (err) {
        const code = (err as { code?: unknown })?.code;
        throw new TargetControllerError(
          CONTROLLER_PROXY_UNAVAILABLE_CODE,
          `The credential-isolating proxy could not issue a session token${typeof code === 'string' ? ` (${code})` : ''}; nothing was spawned.`,
          503,
        );
      }
    }
    const built = buildZeroCredentialChildEnv(this.hostEnv(), issued
      ? { proxySession: { proxyUrl: issued.proxyUrl, sessionToken: issued.token, ...(issued.proxySocketPath ? { proxySocketPath: issued.proxySocketPath } : {}) } }
      : {});
    // Independent re-inspection of the FINAL env immediately before spawn (fail closed).
    const inspection = inspectSandboxEnv(built.env, { sandboxOwnedNames: built.sandboxOwnedNames });
    const leaks: SandboxEnvLeak[] = inspection.clean && built.verification.clean ? [] : [...inspection.leaks, ...built.verification.leaks];
    const leakNames = [...new Set(leaks.map((l) => l.name))];
    broker?.recordSandboxEnvVerification({ verifiedAt: new Date(this.now()).toISOString(), leakCount: leakNames.length, source: CONTROLLER_TERMINAL_ENV_SOURCE });
    const prepared: PreparedTerminalEnv = {
      env: built.env,
      token: issued?.token ?? null,
      tokenSessionId: issued?.sessionId ?? null,
      proxyUrl: issued?.proxyUrl ?? null,
      proxySocketPath: issued?.proxySocketPath ?? null,
    };
    if (leakNames.length > 0) {
      this.endTerminalToken(prepared);
      throw new TargetControllerError(
        SANDBOX_CREDENTIAL_LEAK_BLOCKED_CODE,
        `Terminal child env failed the zero-credential check (keys: ${leakNames.join(', ')}); nothing was spawned.`,
        403,
      );
    }
    return prepared;
  }

  private endTerminalToken(p: PreparedTerminalEnv): void {
    if (!p.tokenSessionId || !this.credentialBroker) return;
    try {
      if (typeof this.credentialBroker.endTurn === 'function') this.credentialBroker.endTurn(p.tokenSessionId);
      else this.credentialBroker.revokeSessionToken(p.tokenSessionId, 'turn_ended');
    } catch {
      // revocation is best effort; the token also expires
    }
  }

  // ----- take over / hand back / kill ---------------------------------------

  takeOver(sessionId: string, options: { inputSource?: ControllerInputSource; operatorId?: string; reason?: string } = {}): TakeOverResult {
    const t0 = performance.now();
    const s = this.requireSession(sessionId);
    const inputSource = options.inputSource ?? 'api';
    if (s.status === 'killed' || s.status === 'human_takeover') {
      // Idempotent no-op: never overwrite a killed session's (or an existing takeover's) fields.
      return {
        session: this.toView(s),
        localSuspendedAt: s.localSuspendedAt ?? s.updatedAt,
        remoteAcknowledged: s.remoteAcknowledged,
        takeoverLatencyMs: Number((performance.now() - t0).toFixed(3)),
        alreadySuspended: true,
        invalidatedPendingCount: 0,
        abortedInFlightCount: 0,
      };
    }
    // Suspend local dispatch first (synchronously), then do the bookkeeping.
    const wasPaused = s.status === 'paused_disconnected';
    const requestedAt = nowIso(this.now());
    s.status = 'human_takeover';
    this.revokeGrant(s);
    const invalidatedPendingCount = this.invalidatePending(s);
    const acknowledgedAt = nowIso(this.now());
    const abortedInFlightCount = this.interruptInFlight(s, 'takeover');
    // This is when local AbortSignals fired. Neither that signal nor a remote
    // takeover acknowledgement proves the remote operation actually stopped.
    s.stopTiming = buildControllerStopTimingRecord({
      sessionId: s.sessionId, dispatchEpoch: s.grantSeq, requestedAt, acknowledgedAt,
      lastDispatchedAt: s.lastDispatchedAt ?? null, localAbortedAt: nowIso(this.now()),
    });
    s.browserSession?.requestHumanTakeover(options.operatorId ?? 'operator', options.reason ?? 'Operator takeover');
    if (!wasPaused || !s.localSuspendedAt) s.localSuspendedAt = nowIso(this.now());
    const takeoverLatencyMs = Number((performance.now() - t0).toFixed(3));
    s.takeoverLatencyMs = takeoverLatencyMs;

    const backend = this.backendFor(s);
    s.ackEpoch += 1;
    if (s.targetBackend === 'local-os-sandbox') {
      s.remoteAcknowledged = 'not_applicable';
    } else if (backend?.remoteTakeover) {
      s.remoteAcknowledged = 'pending';
      const epoch = s.ackEpoch;
      void withTimeout(backend.remoteTakeover(s.sessionId, s.localSuspendedAt), this.remoteTimeoutMs).then((r) => {
        if (s.ackEpoch !== epoch || s.status === 'killed') return;
        s.remoteAcknowledged = r.timedOut ? 'unknown' : 'error' in r ? 'unknown' : r.value ? 'acknowledged' : 'failed';
        this.pushAudit(s, { controller: 'system', action: 'remote_takeover_ack', outcome: 'remote_ack', summary: `remote=${s.remoteAcknowledged}` });
        this.persistState();
      });
    } else {
      s.remoteAcknowledged = 'unknown';
    }

    this.pushAudit(s, {
      controller: 'system',
      action: 'human_takeover',
      outcome: 'takeover',
      inputSource,
      summary: `suspended in ${takeoverLatencyMs} ms; invalidated=${invalidatedPendingCount} aborted=${abortedInFlightCount} remote=${s.remoteAcknowledged}`,
    });
    this.persistState();
    return {
      session: this.toView(s),
      localSuspendedAt: s.localSuspendedAt,
      remoteAcknowledged: s.remoteAcknowledged,
      takeoverLatencyMs,
      alreadySuspended: false,
      invalidatedPendingCount,
      abortedInFlightCount,
    };
  }

  /** Explicit hand back: only from `human_takeover` / `paused_disconnected`; mints a fresh server grant. */
  handBack(sessionId: string, options: { operatorId?: string } = {}): { session: TargetSessionView; grantId: string } {
    const s = this.requireSession(sessionId);
    if (s.status !== 'human_takeover' && s.status !== 'paused_disconnected') {
      throw new TargetControllerError(
        CONTROLLER_HANDBACK_INVALID_STATE_CODE,
        `Hand back is only valid from human_takeover or paused_disconnected (session is ${s.status}).`,
        409,
      );
    }
    if (!s.connected) {
      throw new TargetControllerError(CONTROLLER_PAUSED_DISCONNECTED_CODE, 'Cannot hand back while the target is disconnected.', 409);
    }
    this.revokeGrant(s);
    const grantId = mintId('tg_');
    s.grantSeq += 1;
    s.activeGrantId = grantId;
    s.status = 'active';
    s.localSuspendedAt = null;
    delete s.lastDispatchedAt;
    delete s.stopTiming;
    // The suspension is over; late takeover acknowledgements are ignored (epoch bump).
    s.ackEpoch += 1;
    s.remoteAcknowledged = 'not_applicable';
    this.invalidatePending(s);
    if (s.browserSession && s.browserSession.getMode() === 'human_takeover') s.browserSession.handBackToAgent(options.operatorId ?? 'operator');
    try {
      this.backendFor(s)?.onFreshGrant?.(s.sessionId);
    } catch {
      // A backend that cannot resume reports failures on the next action.
    }
    this.pushAudit(s, { controller: 'system', action: 'handback', outcome: 'handback', summary: `fresh grant issued (epoch ${s.grantSeq})` });
    this.persistState();
    return { session: this.toView(s), grantId };
  }

  async kill(
    sessionId: string,
    options: { inputSource?: ControllerInputSource; operatorId?: string; reason?: string } = {},
  ): Promise<KillControllerResult> {
    const s = this.requireSession(sessionId);
    if (s.status === 'killed') {
      return {
        session: this.toView(s),
        alreadyKilled: true,
        localSuspendedAt: s.localSuspendedAt ?? s.updatedAt,
        remoteAcknowledged: s.remoteAcknowledged,
        inFlightOutcomes: s.lastInFlightOutcomes.map((o) => ({ ...o })),
        invalidatedPendingCount: 0,
      };
    }
    // 1. Local suspension + durable 'killed' state BEFORE any await or remote call.
    s.status = 'killed';
    this.revokeGrant(s);
    const invalidatedPendingCount = this.invalidatePending(s);
    const inFlight = [...s.inFlight.values()];
    this.interruptInFlight(s, 'kill');
    s.lastInFlightOutcomes = inFlight.map((i) => ({ actionId: i.actionId, outcome: 'unknown' as InFlightKillOutcome }));
    s.browserSession?.close();
    this.endDriverSessions(s);
    const localSuspendedAt = nowIso(this.now());
    s.localSuspendedAt = localSuspendedAt;
    s.ackEpoch += 1;
    const backend = this.backendFor(s);
    s.remoteAcknowledged = s.targetBackend === 'local-os-sandbox' ? 'not_applicable' : backend?.remoteKill ? 'pending' : 'unknown';
    this.pushAudit(s, {
      controller: 'system',
      action: 'emergency_kill',
      outcome: 'killed',
      ...(options.inputSource ? { inputSource: options.inputSource } : {}),
      summary: options.reason ?? `Emergency kill: grant revoked, ${inFlight.length} in-flight aborted, ${invalidatedPendingCount} pending invalidated`,
    });
    this.persistState();

    // 2. Bounded waits: in-flight settlement and remote acknowledgement.
    const settleWait = inFlight.length
      ? withTimeout(Promise.all(inFlight.map((i) => i.settled)), this.inFlightSettleMs)
      : Promise.resolve(null);
    const remoteWait = s.remoteAcknowledged === 'pending' && backend?.remoteKill
      ? withTimeout(Promise.resolve().then(() => backend.remoteKill!(s.sessionId, localSuspendedAt)), this.remoteTimeoutMs)
      : Promise.resolve(null);
    const [, remote] = await Promise.all([settleWait, remoteWait]);
    if (remote) {
      s.remoteAcknowledged = remote.timedOut ? 'unknown' : 'error' in remote ? 'unknown' : remote.value ? 'acknowledged' : 'failed';
      this.pushAudit(s, { controller: 'system', action: 'remote_kill_ack', outcome: 'remote_ack', summary: `remote=${s.remoteAcknowledged}` });
    }
    for (const rec of s.lastInFlightOutcomes) {
      const inf = inFlight.find((i) => i.actionId === rec.actionId);
      if (inf?.finalOutcome) rec.outcome = inf.finalOutcome;
    }
    this.persistState();
    return {
      session: this.toView(s),
      alreadyKilled: false,
      localSuspendedAt,
      remoteAcknowledged: s.remoteAcknowledged,
      inFlightOutcomes: s.lastInFlightOutcomes.map((o) => ({ ...o })),
      invalidatedPendingCount,
    };
  }

  reportDisconnect(sessionId: string): TargetSessionView {
    const s = this.requireSession(sessionId);
    s.connected = false;
    if (s.status !== 'killed') {
      if (s.status === 'active') {
        s.status = 'paused_disconnected';
        s.localSuspendedAt = nowIso(this.now());
      }
      this.revokeGrant(s);
      this.invalidatePending(s);
      this.interruptInFlight(s, 'disconnect');
    }
    this.pushAudit(s, { controller: 'system', action: 'connectivity_lost', outcome: 'disconnected', summary: 'automation paused; grant revoked' });
    this.persistState();
    return this.toView(s);
  }

  reportReconnect(sessionId: string): TargetSessionView {
    const s = this.requireSession(sessionId);
    s.connected = true;
    // Reconnect NEVER resumes automation: the session stays paused until an explicit hand back.
    this.pushAudit(s, { controller: 'system', action: 'connectivity_restored', outcome: 'reconnected', summary: 'remains paused awaiting explicit hand back' });
    this.persistState();
    return this.toView(s);
  }

  // ----- audit -------------------------------------------------------------

  getAuditReplay(sessionId: string, params: { page?: number; pageSize?: number } = {}): PaginatedResult<ControllerAuditStep> {
    const s = this.requireSession(sessionId);
    this.pruneAll();
    const page = params.page ?? 1;
    const pageSize = params.pageSize ?? 50;
    if (!Number.isSafeInteger(page) || page < 1) invalid('page must be an integer >= 1.');
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200) invalid('page_size must be an integer between 1 and 200.');
    const start = (page - 1) * pageSize;
    return {
      data: s.audit.slice(start, start + pageSize).map(({ expiresAt: _e, noise: _n, ...step }) => ({ ...step })),
      total: s.audit.length,
      page,
      page_size: pageSize,
    };
  }

  /** Teach-a-Skill recorder steps for a browser session (values already redacted). */
  getRecordedBrowserSteps(sessionId: string): ReturnType<BrowserTakeoverSession['getRecordedSteps']> {
    return this.requireSession(sessionId).browserSession?.getRecordedSteps() ?? [];
  }

  deleteAudit(sessionId: string): { deleted: number } {
    const s = this.requireSession(sessionId);
    const deleted = s.audit.length;
    for (const step of s.audit) if (step.screenshotRef) this.deleteScreenshot(step.screenshotRef);
    s.audit = [];
    // The Teach-a-Skill recorder holds the same steps: clear them too (mode is preserved).
    s.browserSession = this.createBrowserSession(s);
    this.touch(s);
    this.persistState();
    return { deleted };
  }
}

// ---------------------------------------------------------------------------
// Sprint 37.6.11: Separate stop-timing records & Take Over benchmark stats
// ---------------------------------------------------------------------------

export interface ControllerStopTimingRecord {
  sessionId: string;
  dispatchEpoch: number;
  requestedAt: string;
  acknowledgedAt: string;
  lastDispatchedAt: string | null;
  localAbortedAt: string;
  remoteCompletedAt: string | null;
  remoteCompletionStatus: 'confirmed' | 'pending_unknown';
  handbackRequired: true;
}

/**
 * Records request, acknowledgement, last dispatch, local abort, and observed remote completion
 * separately. Never claims remote cancellation from local acknowledgement alone.
 */
export function buildControllerStopTimingRecord(input: {
  sessionId: string;
  dispatchEpoch: number;
  requestedAt: string;
  acknowledgedAt: string;
  lastDispatchedAt: string | null;
  localAbortedAt: string;
  remoteCompletedAt?: string | null;
}): ControllerStopTimingRecord {
  const remoteCompletedAt = input.remoteCompletedAt ?? null;
  return {
    sessionId: input.sessionId,
    dispatchEpoch: input.dispatchEpoch,
    requestedAt: input.requestedAt,
    acknowledgedAt: input.acknowledgedAt,
    lastDispatchedAt: input.lastDispatchedAt,
    localAbortedAt: input.localAbortedAt,
    remoteCompletedAt,
    remoteCompletionStatus: remoteCompletedAt ? 'confirmed' : 'pending_unknown',
    handbackRequired: true,
  };
}

export interface TakeoverBenchmarkStats {
  warmupCount: number;
  measuredCount: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  meetsSub100msP95: boolean;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

/**
 * Separates warm-up iterations from measured Take Over latency samples and reports p50, p95, max,
 * and whether p95 stays strictly below 100 ms.
 */
export function computeTakeoverBenchmarkStats(
  samplesMs: readonly number[],
  warmupCount = 0,
): TakeoverBenchmarkStats {
  if (!Number.isSafeInteger(warmupCount) || warmupCount < 0 || warmupCount > samplesMs.length) {
    throw new RangeError('Warm-up count must be a whole number within the supplied samples.');
  }
  const warm = warmupCount;
  const measured = samplesMs.slice(warm).filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  const p50Ms = percentile(measured, 50);
  const p95Ms = percentile(measured, 95);
  const maxMs = measured.length > 0 ? measured[measured.length - 1]! : 0;
  return {
    warmupCount: warm,
    measuredCount: measured.length,
    p50Ms,
    p95Ms,
    maxMs,
    meetsSub100msP95: measured.length >= 200 && measured.length + warm === samplesMs.length && p95Ms < 100,
  };
}
