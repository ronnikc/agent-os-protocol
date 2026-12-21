// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Session-owned Chrome DevTools Protocol browser driver for the unified Browser Controller.
 *
 * Every controller session gets its OWN target: one loopback browser-level WebSocket, an isolated
 * browser context (`Target.createBrowserContext`, disposed on detach) and a fresh `about:blank`
 * target (`Target.createTarget` + flat `Target.attachToTarget`). The user's existing tabs are never
 * listed, attached to, screenshotted or driven (`/json/list` is never read).
 *
 * Origin policy. Once a session has an allowlist (set by its first action and replaced by every
 * later action), the document guard stays on for the target's whole lifetime: during actions AND
 * between them (page script, timers and meta refresh cannot navigate off the allowlist while no
 * action runs). It is only lifted for the driver's own `about:blank` reset.
 *  1. Before navigating: the requested URL must be https and on the session allowlist.
 *  2. While loading (`Fetch.enable` for Document requests, request stage):
 *     - main frame: an off-allowlist document request (including every redirect hop) fails with
 *       `BlockedByClient` before it loads. During an action this fails the action with
 *       `BROWSER_REDIRECT_BLOCKED`; between actions it is counted, and does not fail the next action;
 *     - subframes: an off-allowlist iframe document request fails with `BlockedByClient` on the page
 *       session AND on every out-of-process iframe (OOPIF) session. `Target.setAutoAttach`
 *       (`waitForDebuggerOnStart`, flat) is set on the page session; each attached iframe child
 *       gets its own `Fetch.enable` and recursive auto-attach BEFORE `Runtime.runIfWaitingForDebugger`
 *       resumes it, so later navigations inside the OOPIF are guarded too. If the child cannot be
 *       guarded it is left paused (fail closed). Workers are resumed and detached. Subframe blocks
 *       never fail the action; they are counted and reported in the result summary.
 *  3. After navigating: the `Page.getNavigationHistory` final URL. An off-allowlist final URL stops
 *     loading, resets the target to `about:blank` and fails with `BROWSER_REDIRECT_BLOCKED`.
 *  4. Popups: target discovery (`Target.setDiscoverTargets`, page targets) is enabled on the
 *     driver's own browser connection. Discovery events are observed ONLY to close popups of the
 *     session target: a page target whose `openerId` is the session target, or (isolated context)
 *     any other page target in the session's own browser context, is closed at once with
 *     `Target.closeTarget`. Popups are never attached to, read or driven; events about every other
 *     target (the user's tabs included) are ignored and their URLs are never logged. If discovery
 *     is unsupported, `Page.windowOpen` triggers the same check.
 *
 * Documented limitations (not governed by the allowlist):
 *  - Subresources (XHR/fetch, images, scripts, styles, WebSocket, EventSource, beacons) requested
 *    by an allowlisted page are NOT checked against the allowlist; only documents are.
 *  - A popup is closed as soon as the browser announces it, but its first request may already have
 *    left the browser before it is closed. Its response is never shown to, read by or acted on by
 *    the agent.
 *  - If the browser has no `Fetch` domain, only the post-navigation main-frame check (3) applies.
 *
 * `Page.navigate` `errorText` fails the action, load is awaited with a timeout, and the request's
 * `AbortSignal` (Take Over / Kill) interrupts in-flight work immediately: pending commands are
 * dropped, `Page.stopLoading` is sent, and the WebSocket is closed if the browser does not answer.
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { buildPreCaptureMaskingScript, RESTORE_MASKING_SCRIPT } from './cdp-transport.js';
import type { BrowserActionKind, BrowserDriver, BrowserDriverRequest, BrowserDriverResult, DriverAvailability } from './target-controllers.js';

export const BROWSER_CDP_ENDPOINT_REJECTED_CODE = 'BROWSER_CDP_ENDPOINT_REJECTED' as const;
export const BROWSER_CDP_UNAVAILABLE_CODE = 'BROWSER_CDP_UNAVAILABLE' as const;
export const BROWSER_CDP_ORIGIN_BLOCKED_CODE = 'BROWSER_ORIGIN_BLOCKED' as const;
export const BROWSER_REDIRECT_BLOCKED_CODE = 'BROWSER_REDIRECT_BLOCKED' as const;
export const BROWSER_NAVIGATION_FAILED_CODE = 'BROWSER_NAVIGATION_FAILED' as const;
export const BROWSER_NAVIGATION_TIMEOUT_CODE = 'BROWSER_NAVIGATION_TIMEOUT' as const;
export const BROWSER_ELEMENT_NOT_FOUND_CODE = 'BROWSER_ELEMENT_NOT_FOUND' as const;
export const BROWSER_ELEMENT_NOT_INTERACTABLE_CODE = 'BROWSER_ELEMENT_NOT_INTERACTABLE' as const;
export const BROWSER_ACTION_ABORTED_CODE = 'BROWSER_ACTION_ABORTED' as const;
export const BROWSER_SCREENSHOT_MASKING_FAILED_CODE = 'BROWSER_SCREENSHOT_MASKING_FAILED' as const;
export const BROWSER_CDP_ERROR_CODE = 'BROWSER_CDP_ERROR' as const;
/** `browser.assert` with an expected text: the element (or `body`) does not contain it. */
export const BROWSER_ASSERTION_FAILED_CODE = 'BROWSER_ASSERTION_FAILED' as const;

/** Every browser action the session driver really performs (each is exercised against a CDP fake in the controller suites). */
export const CDP_SUPPORTED_BROWSER_ACTIONS: readonly BrowserActionKind[] = ['navigate', 'click', 'type', 'select', 'assert', 'screenshot'];
const PROBE_TIMEOUT_MS = 2_000;

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000;
const DEFAULT_SETTLE_MS = 150;
const ABORT_STOP_GRACE_MS = 500;
const MAX_SELECTOR_CHARS = 2_048;

// ---------------------------------------------------------------------------
// Endpoint resolution (loopback only, browser endpoint only)
// ---------------------------------------------------------------------------

export interface CdpEndpointResolution {
  ok: boolean;
  wsUrl?: string;
  error?: string;
}

export interface CdpEndpointResolverDeps {
  fetchImpl?: typeof fetch;
  lookupImpl?: (host: string) => Promise<Array<{ address: string }>>;
  timeoutMs?: number;
}

/** True for 127.0.0.0/8, ::1 and IPv4-mapped loopback. */
export function isLoopbackAddress(address: string): boolean {
  const a = address.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(a) === 4) return a.startsWith('127.');
  if (isIP(a) === 6) {
    if (a === '::1' || a === '0:0:0:0:0:0:0:1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
    return !!mapped && mapped[1]!.startsWith('127.');
  }
  return false;
}

async function hostIsLoopback(host: string, deps: CdpEndpointResolverDeps): Promise<boolean> {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(h)) return isLoopbackAddress(h);
  if (h !== 'localhost') return false;
  // `localhost` must resolve ONLY to loopback addresses (a hosts-file override fails closed).
  try {
    const lookup = deps.lookupImpl ?? (async (name: string) => dnsLookup(name, { all: true }));
    const addrs = await lookup(h);
    return addrs.length > 0 && addrs.every((x) => isLoopbackAddress(x.address));
  } catch {
    return false;
  }
}

function syntacticallyLoopback(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || (isIP(h) !== 0 && isLoopbackAddress(h));
}

/**
 * Synchronous shape check used at configuration time: `http://<loopback>:port` (discovery via
 * `/json/version`) or `ws://<loopback>:port/devtools/browser/<id>`. Page endpoints and remote hosts
 * are refused.
 */
export function checkCdpEndpointConfig(raw: string): CdpEndpointResolution {
  let u: URL;
  try {
    u = new URL(String(raw ?? '').trim());
  } catch {
    return { ok: false, error: 'AGENT_OS_BROWSER_CDP_URL is not a valid URL.' };
  }
  if (u.username || u.password) return { ok: false, error: 'CDP endpoint must not carry credentials.' };
  if (!syntacticallyLoopback(u.hostname)) {
    return { ok: false, error: `CDP endpoint host '${u.hostname}' is not loopback; only 127.0.0.0/8, ::1 and localhost are allowed.` };
  }
  if (u.protocol === 'http:') {
    if ((u.pathname && u.pathname !== '/') || u.search || u.hash) return { ok: false, error: 'CDP discovery URL must be http://<loopback>:<port> without a path.' };
    return { ok: true, wsUrl: u.toString() };
  }
  if (u.protocol === 'ws:') {
    if (!u.pathname.startsWith('/devtools/browser/')) {
      return { ok: false, error: 'CDP ws:// endpoint must be the browser endpoint (/devtools/browser/<id>); page endpoints are refused so existing tabs are never driven.' };
    }
    return { ok: true, wsUrl: u.toString() };
  }
  return { ok: false, error: `Unsupported CDP endpoint scheme '${u.protocol}' (use http:// or ws:// on loopback).` };
}

/** Resolve the browser-level WebSocket URL. Never reads `/json/list` (existing tabs). */
export async function resolveCdpBrowserEndpoint(raw: string, deps: CdpEndpointResolverDeps = {}): Promise<CdpEndpointResolution> {
  const shape = checkCdpEndpointConfig(raw);
  if (!shape.ok) return shape;
  const u = new URL(raw.trim());
  if (!(await hostIsLoopback(u.hostname, deps))) return { ok: false, error: `CDP endpoint host '${u.hostname}' does not resolve to loopback only.` };
  if (u.protocol === 'ws:') return { ok: true, wsUrl: u.toString() };
  const fetchImpl = deps.fetchImpl ?? fetch;
  let ws: string;
  try {
    const res = await fetchImpl(`${u.protocol}//${u.host}/json/version`, {
      redirect: 'error',
      signal: AbortSignal.timeout(deps.timeoutMs ?? 3_000),
    });
    if (!res.ok) return { ok: false, error: `CDP discovery returned HTTP ${res.status}.` };
    const body = (await res.json()) as { webSocketDebuggerUrl?: unknown };
    if (typeof body.webSocketDebuggerUrl !== 'string') return { ok: false, error: 'CDP /json/version has no webSocketDebuggerUrl.' };
    ws = body.webSocketDebuggerUrl;
  } catch (err) {
    return { ok: false, error: `CDP discovery failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  let w: URL;
  try {
    w = new URL(ws);
  } catch {
    return { ok: false, error: 'CDP discovery returned an invalid WebSocket URL.' };
  }
  if (w.protocol !== 'ws:' || !w.pathname.startsWith('/devtools/browser/')) {
    return { ok: false, error: 'CDP discovery did not return a ws:// browser endpoint.' };
  }
  // The discovered socket must be the same loopback listener we asked (no pivot to another port/host).
  if (w.port !== u.port || !(await hostIsLoopback(w.hostname, deps))) {
    return { ok: false, error: `CDP discovery returned '${w.host}', which is not the configured loopback listener '${u.host}'.` };
  }
  return { ok: true, wsUrl: w.toString() };
}

// ---------------------------------------------------------------------------
// Connection (flat sessions on one browser socket)
// ---------------------------------------------------------------------------

export class CdpProtocolError extends Error {
  constructor(
    public readonly method: string,
    public readonly cdpCode: number,
    message: string,
  ) {
    super(`CDP ${method} failed (${cdpCode}): ${message}`);
    this.name = 'CdpProtocolError';
  }
}

class CdpAbortError extends Error {
  constructor() {
    super('aborted');
    this.name = 'AbortError';
  }
}

class DriverFailure extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type EventHandler = (method: string, params: Record<string, unknown>, sessionId: string | undefined) => void;

interface PendingCommand {
  method: string;
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

export class CdpConnection {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly handlers = new Set<EventHandler>();
  private readonly closeHandlers = new Set<() => void>();
  closed = false;

  private constructor(private readonly commandTimeoutMs: number) {}

  static async open(wsUrl: string, options: { commandTimeoutMs?: number; signal?: AbortSignal } = {}): Promise<CdpConnection> {
    if (typeof WebSocket !== 'function') {
      throw new DriverFailure(BROWSER_CDP_UNAVAILABLE_CODE, 'This Node.js runtime has no global WebSocket (Node >= 22 required for the CDP driver).');
    }
    const conn = new CdpConnection(options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS);
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (err) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          reject(err);
        } else resolve();
      };
      const onAbort = () => done(new CdpAbortError());
      const timer = setTimeout(() => done(new DriverFailure(BROWSER_CDP_UNAVAILABLE_CODE, `CDP connect timed out after ${conn.commandTimeoutMs} ms.`)), conn.commandTimeoutMs);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      ws.addEventListener('open', () => {
        conn.ws = ws;
        done();
      });
      ws.addEventListener('error', () => done(new DriverFailure(BROWSER_CDP_UNAVAILABLE_CODE, 'CDP WebSocket connection failed.')));
      ws.addEventListener('message', (evt) => conn.onMessage(evt.data));
      ws.addEventListener('close', () => {
        done(new DriverFailure(BROWSER_CDP_UNAVAILABLE_CODE, 'CDP WebSocket closed during connect.'));
        conn.onClosed();
      });
    });
    return conn;
  }

  private onMessage(data: unknown): void {
    const raw = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : data instanceof ArrayBuffer ? Buffer.from(data).toString('utf8') : String(data ?? '');
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { code?: number; message?: string }; sessionId?: string };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      p.cleanup();
      if (msg.error) p.reject(new CdpProtocolError(p.method, msg.error.code ?? -1, msg.error.message ?? 'unknown error'));
      else p.resolve(msg.result ?? {});
      return;
    }
    if (typeof msg.method === 'string') {
      for (const h of this.handlers) {
        try {
          h(msg.method, msg.params ?? {}, msg.sessionId);
        } catch {
          // a handler must never break the socket
        }
      }
    }
  }

  private onClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.ws = null;
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      p.cleanup();
      p.reject(new DriverFailure(BROWSER_CDP_UNAVAILABLE_CODE, 'CDP WebSocket closed before the command completed.'));
    }
    for (const h of this.closeHandlers) {
      try {
        h();
      } catch {
        // ignore
      }
    }
  }

  onEvent(h: EventHandler): () => void {
    this.handlers.add(h);
    return () => this.handlers.delete(h);
  }

  onClose(h: () => void): void {
    this.closeHandlers.add(h);
  }

  send(method: string, params: Record<string, unknown> = {}, opts: { sessionId?: string; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
    const ws = this.ws;
    if (this.closed || !ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new DriverFailure(BROWSER_CDP_UNAVAILABLE_CODE, 'CDP WebSocket is not open.'));
    }
    if (opts.signal?.aborted) return Promise.reject(new CdpAbortError());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        cleanup();
        reject(new CdpAbortError());
      };
      const cleanup = () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
      };
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        cleanup();
        reject(new DriverFailure(BROWSER_CDP_ERROR_CODE, `CDP ${method} timed out after ${opts.timeoutMs ?? this.commandTimeoutMs} ms.`));
      }, opts.timeoutMs ?? this.commandTimeoutMs);
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { method, resolve, reject, timer, cleanup });
      try {
        ws.send(JSON.stringify({ id, method, params, ...(opts.sessionId ? { sessionId: opts.sessionId } : {}) }));
      } catch (err) {
        this.pending.delete(id);
        cleanup();
        reject(new DriverFailure(BROWSER_CDP_UNAVAILABLE_CODE, `CDP send failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  }

  close(): void {
    const ws = this.ws;
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.onClosed();
  }
}

// ---------------------------------------------------------------------------
// URL policy
// ---------------------------------------------------------------------------

/** `about:blank`, or https with an origin on the allowlist. Everything else (incl. chrome-error://) is off-allowlist. */
export function isCdpUrlAllowed(rawUrl: string, allowedOrigins: readonly string[]): boolean {
  if (rawUrl === 'about:blank') return true;
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  return allowedOrigins.includes(u.origin);
}

function sameDocument(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    x.hash = '';
    y.hash = '';
    return x.toString() === y.toString();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Per-session target
// ---------------------------------------------------------------------------

interface Waiter {
  resolve: () => void;
}

interface CdpTarget {
  controllerSessionId: string;
  conn: CdpConnection;
  targetId: string;
  cdpSessionId: string;
  browserContextId: string | null;
  mainFrameId: string;
  fetchGuard: boolean;
  /** `Target.setAutoAttach` accepted on the page session (OOPIF children are guarded). */
  autoAttach: boolean;
  /** `Target.setDiscoverTargets` accepted on this connection (popups are closed on creation). */
  popupDiscovery: boolean;
  dead: boolean;
  /** Origins allowed by the latest action; the guard keeps enforcing them between actions. */
  allowedOrigins: readonly string[];
  /** Armed by the first action and kept on for the target's lifetime (lifted only by `resetToBlank`). */
  guardActive: boolean;
  /** True while an agent action runs: only then does a main-frame block fail the action. */
  actionRunning: boolean;
  /** Main-frame documents blocked during the running action. */
  blockedUrls: string[];
  /** Attached OOPIF / worker child sessions (flat sessionId → child). */
  children: Map<string, CdpChildSession>;
  /** Popups being closed (target id → close attempts); removed once the browser reports them destroyed or gone. */
  closingPopups: Map<string, number>;
  /** Popup target ids already counted (each popup is counted once). */
  closedPopups: Set<string>;
  stats: CdpGuardStats;
  /** Counts already reported in an action summary. */
  reported: CdpGuardStats;
  navStartSeq: number;
  loadSeq: number;
  navWaiters: Set<Waiter>;
  loadWaiters: Set<Waiter>;
  tail: Promise<void>;
  unsubscribe: () => void;
}

interface CdpChildSession {
  sessionId: string;
  parentSessionId: string;
  targetId: string;
  type: string;
  /** The child's own Document Fetch guard is on. */
  guarded: boolean;
}

/** Cumulative origin-guard events for one session target (no URLs are kept). */
export interface CdpGuardStats {
  /** Popup page targets closed with `Target.closeTarget`. */
  popupsClosed: number;
  /** Off-allowlist subframe documents failed (page session + OOPIF sessions). */
  subframesBlocked: number;
  /** Off-allowlist main-frame navigations failed while no action was running. */
  backgroundNavigationsBlocked: number;
  /** Attached iframe children whose own Fetch guard could not be enabled (left paused, fail closed). */
  childGuardFailures: number;
  /** Worker / other non-document children resumed and detached. */
  workersDetached: number;
}

function emptyStats(): CdpGuardStats {
  return { popupsClosed: 0, subframesBlocked: 0, backgroundNavigationsBlocked: 0, childGuardFailures: 0, workersDetached: 0 };
}

const DOCUMENT_FETCH_PATTERNS = [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }];
/** Auto-attached target types that host documents (guarded); every other type is resumed and detached. */
const DOCUMENT_CHILD_TYPES = new Set(['iframe', 'page']);
/** A popup not reported destroyed this long after `Target.closeTarget` is closed again (bounded). */
const POPUP_CLOSE_VERIFY_MS = 400;
const POPUP_CLOSE_MAX_ATTEMPTS = 5;

export interface CdpSessionBrowserDriverOptions {
  /** `http://<loopback>:<port>` (discovered via `/json/version`) or `ws://<loopback>:<port>/devtools/browser/<id>`. */
  endpoint: string;
  commandTimeoutMs?: number;
  navigationTimeoutMs?: number;
  /** How long to watch for a navigation started by click/type/select before checking the final URL. */
  settleMs?: number;
  /** Extra CSS selectors masked before every screenshot (in addition to password/secret/PII defaults). */
  extraMaskSelectors?: readonly string[];
  /** Use an isolated browser context per session (default true; falls back to the default context only if unsupported). */
  isolatedContext?: boolean;
  resolverDeps?: CdpEndpointResolverDeps;
}

export interface CdpSessionBrowserDriver extends BrowserDriver {
  readonly kind: 'cdp';
  availability(): DriverAvailability;
  probe(): Promise<DriverAvailability>;
  endSession(sessionId: string): Promise<void>;
  dispose(): Promise<void>;
  /** Diagnostic view of the targets this driver created (never the user's tabs). */
  ownedTargets(): Array<{ sessionId: string; targetId: string; browserContextId: string | null; fetchGuard: boolean; autoAttach: boolean; popupDiscovery: boolean }>;
  /** Cumulative origin-guard events for a session's target (popups closed, subframes / background navigations blocked). */
  guardStats(sessionId: string): CdpGuardStats | null;
}

function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new CdpAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new CdpAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return abortable(new Promise<void>((r) => setTimeout(r, ms)), signal);
}

function waitSeq(set: Set<Waiter>, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  return abortable(
    new Promise<boolean>((resolve) => {
      const w: Waiter = {
        resolve: () => {
          clearTimeout(t);
          set.delete(w);
          resolve(true);
        },
      };
      const t = setTimeout(() => {
        set.delete(w);
        resolve(false);
      }, timeoutMs);
      set.add(w);
    }),
    signal,
  );
}

function wake(set: Set<Waiter>): void {
  for (const w of [...set]) w.resolve();
}

/** Fixed in-page function: does the element's rendered text contain `expected`? (The text is an argument, never code.) */
const ASSERT_TEXT_FUNCTION = `function (expected) {
  const raw = typeof this.innerText === 'string' ? this.innerText : this.textContent;
  const text = String(raw == null ? '' : raw);
  return { ok: text.indexOf(String(expected)) !== -1, length: text.length };
}`;

const SELECT_FUNCTION = `function (wanted) {
  if (!this || this.tagName !== 'SELECT') return { ok: false, reason: 'element is not a <select>' };
  const opts = Array.from(this.options || []);
  const opt = opts.find((o) => o.value === wanted) || opts.find((o) => o.label === wanted || o.text === wanted);
  if (!opt) return { ok: false, reason: 'no matching option' };
  if (opt.disabled || this.disabled) return { ok: false, reason: 'option or select is disabled' };
  this.value = opt.value;
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: this.value === opt.value, value: this.value };
}`;

export function createCdpSessionBrowserDriver(options: CdpSessionBrowserDriverOptions): CdpSessionBrowserDriver {
  const commandTimeoutMs = Math.max(250, options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS);
  const navigationTimeoutMs = Math.max(250, options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS);
  const settleMs = Math.max(0, options.settleMs ?? DEFAULT_SETTLE_MS);
  const extraMask = (options.extraMaskSelectors ?? []).filter((s) => typeof s === 'string' && s.trim() && s.length <= 512).map((s) => s.trim());
  const isolated = options.isolatedContext !== false;
  const targets = new Map<string, Promise<CdpTarget>>();
  const live = new Map<string, CdpTarget>();
  const configCheck = checkCdpEndpointConfig(options.endpoint);

  const send = (t: CdpTarget, method: string, params: Record<string, unknown> = {}, signal?: AbortSignal, timeoutMs?: number) =>
    t.conn.send(method, params, { sessionId: t.cdpSessionId, ...(signal ? { signal } : {}), ...(timeoutMs ? { timeoutMs } : {}) });

  async function createTarget(sessionId: string, signal: AbortSignal): Promise<CdpTarget> {
    const resolved = await abortable(resolveCdpBrowserEndpoint(options.endpoint, options.resolverDeps), signal);
    if (!resolved.ok || !resolved.wsUrl) throw new DriverFailure(BROWSER_CDP_ENDPOINT_REJECTED_CODE, resolved.error ?? 'CDP endpoint rejected.');
    const conn = await CdpConnection.open(resolved.wsUrl, { commandTimeoutMs, signal });
    try {
      let browserContextId: string | null = null;
      if (isolated) {
        try {
          const ctx = await conn.send('Target.createBrowserContext', { disposeOnDetach: true }, { signal });
          browserContextId = typeof ctx.browserContextId === 'string' ? ctx.browserContextId : null;
        } catch (err) {
          if (err instanceof CdpAbortError) throw err;
          browserContextId = null; // unsupported: still a dedicated target in the default context
        }
      }
      const created = await conn.send('Target.createTarget', { url: 'about:blank', ...(browserContextId ? { browserContextId } : {}) }, { signal });
      const targetId = typeof created.targetId === 'string' ? created.targetId : '';
      if (!targetId) throw new DriverFailure(BROWSER_CDP_ERROR_CODE, 'Target.createTarget returned no targetId.');
      const attached = await conn.send('Target.attachToTarget', { targetId, flatten: true }, { signal });
      const cdpSessionId = typeof attached.sessionId === 'string' ? attached.sessionId : '';
      if (!cdpSessionId) throw new DriverFailure(BROWSER_CDP_ERROR_CODE, 'Target.attachToTarget returned no sessionId.');
      const t: CdpTarget = {
        controllerSessionId: sessionId,
        conn,
        targetId,
        cdpSessionId,
        browserContextId,
        mainFrameId: targetId,
        fetchGuard: false,
        autoAttach: false,
        popupDiscovery: false,
        dead: false,
        allowedOrigins: [],
        guardActive: false,
        actionRunning: false,
        blockedUrls: [],
        children: new Map(),
        closingPopups: new Map(),
        closedPopups: new Set(),
        stats: emptyStats(),
        reported: emptyStats(),
        navStartSeq: 0,
        loadSeq: 0,
        navWaiters: new Set(),
        loadWaiters: new Set(),
        tail: Promise.resolve(),
        unsubscribe: () => undefined,
      };
      t.unsubscribe = conn.onEvent((method, params, evSession) => onTargetEvent(t, method, params, evSession));
      conn.onClose(() => {
        t.dead = true;
        wake(t.loadWaiters);
        wake(t.navWaiters);
      });
      await send(t, 'Page.enable', {}, signal);
      const tree = await send(t, 'Page.getFrameTree', {}, signal);
      const frameId = ((tree.frameTree as { frame?: { id?: unknown } } | undefined)?.frame?.id);
      if (typeof frameId === 'string' && frameId) t.mainFrameId = frameId;
      try {
        await send(t, 'Fetch.enable', { patterns: DOCUMENT_FETCH_PATTERNS }, signal);
        t.fetchGuard = true;
      } catch (err) {
        if (err instanceof CdpAbortError) throw err;
        t.fetchGuard = false; // the post-navigation final-URL check still applies
      }
      // OOPIFs: their later navigations go through their own session, which must be guarded before it runs.
      try {
        await send(t, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, signal);
        t.autoAttach = true;
      } catch (err) {
        if (err instanceof CdpAbortError) throw err;
        t.autoAttach = false; // the page-session Fetch guard still blocks an OOPIF's initial document
      }
      // Popups: observe page-target creation on this (driver-owned) connection only to close them.
      t.popupDiscovery = await enableDiscovery(conn, signal);
      return t;
    } catch (err) {
      conn.close();
      throw err;
    }
  }

  async function enableDiscovery(conn: CdpConnection, signal: AbortSignal): Promise<boolean> {
    for (const params of [{ discover: true, filter: [{ type: 'page' }] }, { discover: true }]) {
      try {
        await conn.send('Target.setDiscoverTargets', params, { signal });
        return true;
      } catch (err) {
        if (err instanceof CdpAbortError) throw err;
        // `filter` unsupported by an older browser: retry without it; then give up (Page.windowOpen fallback).
      }
    }
    return false;
  }

  function bump(t: CdpTarget, key: keyof CdpGuardStats): void {
    t.stats[key] += 1;
  }

  /** Every event on the driver's own connection. Only the session target, its children and its popups are acted on. */
  function onTargetEvent(t: CdpTarget, method: string, params: Record<string, unknown>, evSession: string | undefined): void {
    if (method === 'Target.detachedFromTarget') {
      const sid = params.sessionId;
      if (sid === t.cdpSessionId) t.dead = true;
      else if (typeof sid === 'string') t.children.delete(sid);
      return;
    }
    if (method === 'Target.targetDestroyed') {
      if (params.targetId === t.targetId) t.dead = true;
      else if (typeof params.targetId === 'string') t.closingPopups.delete(params.targetId);
      return;
    }
    if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
      if (evSession === undefined || evSession === t.cdpSessionId || t.children.has(evSession)) closeIfPopup(t, params.targetInfo);
      return;
    }
    if (evSession === undefined) return; // any other browser-level event is ignored
    const own = evSession === t.cdpSessionId;
    if (!own && !t.children.has(evSession)) return; // another session (never ours to read)
    if (method === 'Fetch.requestPaused') {
      onRequestPaused(t, params, evSession);
      return;
    }
    if (method === 'Target.attachedToTarget') {
      onChildAttached(t, params, evSession);
      return;
    }
    if (!own) return;
    if (method === 'Page.windowOpen') {
      // Discovery normally closes the popup already; without it, look for the new page target now.
      if (!t.popupDiscovery) sweepPopups(t);
      return;
    }
    if (method === 'Page.frameStartedLoading' && params.frameId === t.mainFrameId) {
      t.navStartSeq += 1;
      wake(t.navWaiters);
      return;
    }
    if (method === 'Page.loadEventFired') {
      t.loadSeq += 1;
      wake(t.loadWaiters);
    }
  }

  function onRequestPaused(t: CdpTarget, params: Record<string, unknown>, evSession: string): void {
    const requestId = String(params.requestId ?? '');
    const req = (params.request ?? {}) as { url?: string };
    const url = typeof req.url === 'string' ? req.url : '';
    const isMain = evSession === t.cdpSessionId && params.frameId === t.mainFrameId;
    const block = t.guardActive && !isCdpUrlAllowed(url, t.allowedOrigins);
    if (block) {
      if (!isMain) bump(t, 'subframesBlocked');
      else if (t.actionRunning) t.blockedUrls.push(url);
      else bump(t, 'backgroundNavigationsBlocked');
      void t.conn.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, { sessionId: evSession }).catch(() => undefined);
    } else {
      void t.conn.send('Fetch.continueRequest', { requestId }, { sessionId: evSession }).catch(() => undefined);
    }
  }

  /** An auto-attached child of the page session (or of an OOPIF): guard document hosts, release workers. */
  function onChildAttached(t: CdpTarget, params: Record<string, unknown>, parentSessionId: string): void {
    const sid = typeof params.sessionId === 'string' ? params.sessionId : '';
    const info = (params.targetInfo ?? {}) as { targetId?: unknown; type?: unknown };
    if (!sid) return;
    const type = typeof info.type === 'string' ? info.type : '';
    const child: CdpChildSession = { sessionId: sid, parentSessionId, targetId: typeof info.targetId === 'string' ? info.targetId : '', type, guarded: false };
    const conn = t.conn;
    if (!DOCUMENT_CHILD_TYPES.has(type)) {
      // Workers cannot load documents: let them run and stop watching them.
      void conn
        .send('Runtime.runIfWaitingForDebugger', {}, { sessionId: sid })
        .catch(() => undefined)
        .then(() => conn.send('Target.detachFromTarget', { sessionId: sid }, { sessionId: parentSessionId }))
        .then(
          () => bump(t, 'workersDetached'),
          () => undefined,
        );
      return;
    }
    t.children.set(sid, child);
    void (async () => {
      if (t.fetchGuard) {
        try {
          await conn.send('Fetch.enable', { patterns: DOCUMENT_FETCH_PATTERNS }, { sessionId: sid });
          child.guarded = true;
        } catch {
          // Fail closed: an iframe whose navigations cannot be guarded is never resumed.
          bump(t, 'childGuardFailures');
          return;
        }
      }
      await conn.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, { sessionId: sid }).catch(() => undefined);
      await conn.send('Runtime.runIfWaitingForDebugger', {}, { sessionId: sid }).catch(() => undefined);
    })();
  }

  /** Close a page target that is a popup of the session target. Never attaches, reads or logs it. */
  function closeIfPopup(t: CdpTarget, rawInfo: unknown): void {
    if (!rawInfo || typeof rawInfo !== 'object') return;
    const info = rawInfo as { targetId?: unknown; type?: unknown; openerId?: unknown; browserContextId?: unknown };
    if (info.type !== 'page' || typeof info.targetId !== 'string' || !info.targetId || info.targetId === t.targetId) return;
    const related = info.openerId === t.targetId || (t.browserContextId !== null && info.browserContextId === t.browserContextId);
    if (!related || t.dead || t.conn.closed) return;
    if (!t.closedPopups.has(info.targetId)) {
      t.closedPopups.add(info.targetId);
      bump(t, 'popupsClosed');
    } else if (t.closingPopups.has(info.targetId)) {
      return; // a close is already in flight; its verification timer closes it again if it survives
    }
    closePopup(t, info.targetId);
  }

  /**
   * `Target.closeTarget` answering `success` does not prove the page is gone, so the close is
   * verified: until the browser reports `Target.targetDestroyed` (or answers that the target no
   * longer exists) it is closed again, a bounded number of times.
   */
  function closePopup(t: CdpTarget, targetId: string): void {
    const attempts = (t.closingPopups.get(targetId) ?? 0) + 1;
    if (attempts > POPUP_CLOSE_MAX_ATTEMPTS || t.dead || t.conn.closed) {
      t.closingPopups.delete(targetId);
      return;
    }
    t.closingPopups.set(targetId, attempts);
    void t.conn.send('Target.closeTarget', { targetId }, { timeoutMs: 2_000 }).then(
      (r) => {
        if (r.success === false) {
          t.closingPopups.delete(targetId); // the browser no longer knows the target
          return;
        }
        const timer = setTimeout(() => {
          if (t.closingPopups.has(targetId)) closePopup(t, targetId);
        }, POPUP_CLOSE_VERIFY_MS);
        timer.unref?.();
      },
      (err: unknown) => {
        // "No target with given id": already gone. Anything else (timeout): try again, bounded.
        if (err instanceof CdpProtocolError) t.closingPopups.delete(targetId);
        else if (t.closingPopups.has(targetId)) closePopup(t, targetId);
      },
    );
  }

  function sweepPopups(t: CdpTarget): void {
    void t.conn
      .send('Target.getTargets', {}, { timeoutMs: 2_000 })
      .then((r) => {
        for (const info of Array.isArray(r.targetInfos) ? r.targetInfos : []) closeIfPopup(t, info);
      })
      .catch(() => undefined);
  }

  /** Append the guard events since the previous report (counts only, never URLs). */
  function withGuardNote(t: CdpTarget, result: BrowserDriverResult): BrowserDriverResult {
    const d = (k: keyof CdpGuardStats) => t.stats[k] - t.reported[k];
    const parts: string[] = [];
    if (d('popupsClosed')) parts.push(`closed ${d('popupsClosed')} popup window(s)`);
    if (d('subframesBlocked')) parts.push(`blocked ${d('subframesBlocked')} off-allowlist subframe document(s)`);
    if (d('backgroundNavigationsBlocked')) parts.push(`blocked ${d('backgroundNavigationsBlocked')} off-allowlist main-frame navigation(s) between actions`);
    if (d('childGuardFailures')) parts.push(`left ${d('childGuardFailures')} unguardable iframe(s) paused`);
    t.reported = { ...t.stats };
    if (parts.length === 0) return result;
    return { ...result, summary: `${result.summary} Origin guard: ${parts.join('; ')}.` };
  }

  async function getTarget(sessionId: string, signal: AbortSignal): Promise<CdpTarget> {
    const existing = targets.get(sessionId);
    if (existing) {
      try {
        const t = await abortable(existing, signal);
        if (!t.dead && !t.conn.closed) return t;
        await closeTarget(t);
      } catch (err) {
        if (err instanceof CdpAbortError) throw err;
      }
      if (targets.get(sessionId) === existing) targets.delete(sessionId);
    }
    // Creation is NOT tied to the first caller's signal (a takeover mid-create must not leak a half-open socket).
    const creation = createTarget(sessionId, new AbortController().signal);
    targets.set(sessionId, creation);
    creation.then(
      (t) => {
        if (targets.get(sessionId) === creation) live.set(sessionId, t);
        else void closeTarget(t); // session ended while the target was being created
      },
      () => {
        if (targets.get(sessionId) === creation) targets.delete(sessionId);
      },
    );
    return abortable(creation, signal);
  }

  async function closeTarget(t: CdpTarget): Promise<void> {
    t.dead = true;
    if (live.get(t.controllerSessionId) === t) live.delete(t.controllerSessionId);
    t.unsubscribe();
    if (!t.conn.closed) {
      await t.conn.send('Target.closeTarget', { targetId: t.targetId }, { timeoutMs: 2_000 }).catch(() => undefined);
      if (t.browserContextId) await t.conn.send('Target.disposeBrowserContext', { browserContextId: t.browserContextId }, { timeoutMs: 2_000 }).catch(() => undefined);
    }
    t.conn.close();
  }

  async function currentUrl(t: CdpTarget, signal: AbortSignal): Promise<string> {
    const h = await send(t, 'Page.getNavigationHistory', {}, signal);
    const entries = Array.isArray(h.entries) ? (h.entries as Array<{ url?: unknown }>) : [];
    const idx = typeof h.currentIndex === 'number' ? h.currentIndex : entries.length - 1;
    const url = entries[idx]?.url;
    return typeof url === 'string' ? url : '';
  }

  async function resetToBlank(t: CdpTarget): Promise<void> {
    // Not tied to the action signal: a policy reset must complete even if the action was aborted.
    await send(t, 'Page.stopLoading', {}, undefined, 2_000).catch(() => undefined);
    // The Document guard stays ON: `about:blank` is always allowed and never reaches Fetch, while
    // the still-live document being replaced must not get a window to load off-allowlist frames.
    await send(t, 'Page.navigate', { url: 'about:blank' }, undefined, 5_000).catch(() => undefined);
  }

  /** Final-URL policy check after any action that may have navigated. */
  async function enforceFinalUrl(t: CdpTarget, signal: AbortSignal, context: string): Promise<string> {
    const finalUrl = await currentUrl(t, signal);
    if (!isCdpUrlAllowed(finalUrl, t.allowedOrigins)) {
      const attempted = t.blockedUrls[0] ?? finalUrl;
      await resetToBlank(t);
      throw new DriverFailure(
        BROWSER_REDIRECT_BLOCKED_CODE,
        `${context} ended off the session allowlist (${safeOrigin(attempted)}); loading stopped and the session target was reset to about:blank.`,
      );
    }
    if (t.blockedUrls.length > 0) {
      throw new DriverFailure(
        BROWSER_REDIRECT_BLOCKED_CODE,
        `${context} attempted a main-frame navigation to off-allowlist ${safeOrigin(t.blockedUrls[0]!)}; it was blocked before loading.`,
      );
    }
    return finalUrl;
  }

  async function navigateGuarded(t: CdpTarget, url: string, signal: AbortSignal): Promise<string> {
    if (!isCdpUrlAllowed(url, t.allowedOrigins) || url === 'about:blank') {
      throw new DriverFailure(BROWSER_CDP_ORIGIN_BLOCKED_CODE, `Refusing to navigate to ${safeOrigin(url)}: not an https origin on the session allowlist.`);
    }
    t.blockedUrls = [];
    const loadBefore = t.loadSeq;
    const loadWait = waitSeq(t.loadWaiters, navigationTimeoutMs, signal);
    loadWait.catch(() => undefined);
    const r = await send(t, 'Page.navigate', { url }, signal, navigationTimeoutMs);
    if (typeof r.errorText === 'string' && r.errorText) {
      const blocked = t.blockedUrls[0];
      await resetToBlank(t);
      if (blocked) {
        throw new DriverFailure(BROWSER_REDIRECT_BLOCKED_CODE, `Navigation to ${safeOrigin(url)} redirected to off-allowlist ${safeOrigin(blocked)}; blocked before loading, target reset to about:blank.`);
      }
      throw new DriverFailure(BROWSER_NAVIGATION_FAILED_CODE, `Navigation to ${safeOrigin(url)} failed: ${String(r.errorText).slice(0, 200)}.`);
    }
    if (typeof r.loaderId === 'string' && r.loaderId && t.loadSeq === loadBefore) {
      const loaded = await loadWait;
      if (t.dead) throw new DriverFailure(BROWSER_CDP_UNAVAILABLE_CODE, 'The session target closed during navigation.');
      if (!loaded) {
        await send(t, 'Page.stopLoading', {}, undefined, 2_000).catch(() => undefined);
        // Even a timed-out load must not leave the target off the allowlist.
        await enforceFinalUrl(t, signal, `Navigation to ${safeOrigin(url)}`);
        throw new DriverFailure(BROWSER_NAVIGATION_TIMEOUT_CODE, `Navigation to ${safeOrigin(url)} did not finish loading within ${navigationTimeoutMs} ms (loading stopped).`);
      }
    }
    return enforceFinalUrl(t, signal, `Navigation to ${safeOrigin(url)}`);
  }

  async function ensureAt(t: CdpTarget, url: string, signal: AbortSignal): Promise<void> {
    const cur = await currentUrl(t, signal);
    if (cur && sameDocument(cur, url) && isCdpUrlAllowed(cur, t.allowedOrigins)) return;
    await navigateGuarded(t, url, signal);
  }

  /** After a click/type/select: if a main-frame navigation started, wait for it, then check the final URL. */
  async function settleAfterInput(t: CdpTarget, navBefore: number, signal: AbortSignal, context: string): Promise<void> {
    if (t.navStartSeq === navBefore && settleMs > 0) await waitSeq(t.navWaiters, settleMs, signal);
    if (t.navStartSeq !== navBefore) {
      const loadBefore = t.loadSeq;
      const loaded = await waitSeq(t.loadWaiters, navigationTimeoutMs, signal);
      if (!loaded && t.loadSeq === loadBefore && !t.dead) await send(t, 'Page.stopLoading', {}, undefined, 2_000).catch(() => undefined);
    }
    await enforceFinalUrl(t, signal, context);
  }

  async function querySelector(t: CdpTarget, selector: string, signal: AbortSignal): Promise<number> {
    if (!selector || selector.length > MAX_SELECTOR_CHARS) throw new DriverFailure(BROWSER_ELEMENT_NOT_FOUND_CODE, 'Invalid selector.');
    const doc = await send(t, 'DOM.getDocument', { depth: 0 }, signal);
    const rootId = (doc.root as { nodeId?: unknown } | undefined)?.nodeId;
    if (typeof rootId !== 'number') throw new DriverFailure(BROWSER_CDP_ERROR_CODE, 'DOM.getDocument returned no root.');
    let q: Record<string, unknown>;
    try {
      q = await send(t, 'DOM.querySelector', { nodeId: rootId, selector }, signal);
    } catch (err) {
      if (err instanceof CdpProtocolError) throw new DriverFailure(BROWSER_ELEMENT_NOT_FOUND_CODE, `Selector ${JSON.stringify(selector.slice(0, 120))} is invalid: ${err.message}`);
      throw err;
    }
    const nodeId = typeof q.nodeId === 'number' ? q.nodeId : 0;
    if (!nodeId) throw new DriverFailure(BROWSER_ELEMENT_NOT_FOUND_CODE, `No element matches ${JSON.stringify(selector.slice(0, 120))}.`);
    return nodeId;
  }

  async function click(t: CdpTarget, selector: string, signal: AbortSignal): Promise<string> {
    const nodeId = await querySelector(t, selector, signal);
    await send(t, 'DOM.scrollIntoViewIfNeeded', { nodeId }, signal).catch((err: unknown) => {
      if (err instanceof CdpAbortError) throw err;
    });
    let box: Record<string, unknown>;
    try {
      box = await send(t, 'DOM.getBoxModel', { nodeId }, signal);
    } catch (err) {
      if (err instanceof CdpProtocolError) throw new DriverFailure(BROWSER_ELEMENT_NOT_INTERACTABLE_CODE, `Element ${JSON.stringify(selector.slice(0, 120))} has no layout box (hidden).`);
      throw err;
    }
    const quad = ((box.model as { content?: unknown } | undefined)?.content ?? []) as number[];
    if (!Array.isArray(quad) || quad.length < 8 || quad.some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
      throw new DriverFailure(BROWSER_ELEMENT_NOT_INTERACTABLE_CODE, 'Element has no usable box model.');
    }
    const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
    const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
    const w = Math.max(...xs) - Math.min(...xs);
    const h = Math.max(...ys) - Math.min(...ys);
    if (w <= 0 || h <= 0) throw new DriverFailure(BROWSER_ELEMENT_NOT_INTERACTABLE_CODE, `Element ${JSON.stringify(selector.slice(0, 120))} has zero size.`);
    const x = xs.reduce((a, b) => a + b, 0) / 4;
    const y = ys.reduce((a, b) => a + b, 0) / 4;
    const navBefore = t.navStartSeq;
    await send(t, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, signal);
    await send(t, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, signal);
    await send(t, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, signal);
    await settleAfterInput(t, navBefore, signal, `Click on ${JSON.stringify(selector.slice(0, 120))}`);
    return `clicked ${selector.slice(0, 120)} at (${Math.round(x)}, ${Math.round(y)})`;
  }

  async function typeText(t: CdpTarget, selector: string, text: string, signal: AbortSignal): Promise<string> {
    const nodeId = await querySelector(t, selector, signal);
    try {
      await send(t, 'DOM.focus', { nodeId }, signal);
    } catch (err) {
      if (err instanceof CdpProtocolError) throw new DriverFailure(BROWSER_ELEMENT_NOT_INTERACTABLE_CODE, `Element ${JSON.stringify(selector.slice(0, 120))} cannot be focused.`);
      throw err;
    }
    const navBefore = t.navStartSeq;
    const segments = text.split(/\r\n|\r|\n/);
    for (let i = 0; i < segments.length; i += 1) {
      if (segments[i]) await send(t, 'Input.insertText', { text: segments[i] }, signal);
      if (i < segments.length - 1) {
        await send(t, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }, signal);
        await send(t, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, signal);
      }
    }
    await settleAfterInput(t, navBefore, signal, `Typing into ${JSON.stringify(selector.slice(0, 120))}`);
    return `typed ${text.length} chars into ${selector.slice(0, 120)}`;
  }

  async function selectOption(t: CdpTarget, selector: string, value: string, signal: AbortSignal): Promise<string> {
    const nodeId = await querySelector(t, selector, signal);
    const resolved = await send(t, 'DOM.resolveNode', { nodeId }, signal);
    const objectId = (resolved.object as { objectId?: unknown } | undefined)?.objectId;
    if (typeof objectId !== 'string') throw new DriverFailure(BROWSER_ELEMENT_NOT_INTERACTABLE_CODE, 'Element could not be resolved.');
    const navBefore = t.navStartSeq;
    const r = await send(t, 'Runtime.callFunctionOn', { objectId, functionDeclaration: SELECT_FUNCTION, arguments: [{ value }], returnByValue: true }, signal);
    if (r.exceptionDetails) throw new DriverFailure(BROWSER_ELEMENT_NOT_INTERACTABLE_CODE, 'Selecting the option threw in the page.');
    const v = (r.result as { value?: { ok?: unknown; reason?: unknown } } | undefined)?.value;
    if (!v || v.ok !== true) throw new DriverFailure(BROWSER_ELEMENT_NOT_INTERACTABLE_CODE, `Select failed: ${typeof v?.reason === 'string' ? v.reason : 'unknown reason'}.`);
    await send(t, 'Runtime.releaseObject', { objectId }, signal).catch(() => undefined);
    await settleAfterInput(t, navBefore, signal, `Select on ${JSON.stringify(selector.slice(0, 120))}`);
    return `selected an option in ${selector.slice(0, 120)}`;
  }

  async function assertText(t: CdpTarget, selector: string, expected: string, signal: AbortSignal): Promise<string> {
    const nodeId = await querySelector(t, selector, signal);
    const resolved = await send(t, 'DOM.resolveNode', { nodeId }, signal);
    const objectId = (resolved.object as { objectId?: unknown } | undefined)?.objectId;
    if (typeof objectId !== 'string') throw new DriverFailure(BROWSER_ELEMENT_NOT_INTERACTABLE_CODE, 'Element could not be resolved.');
    try {
      const r = await send(t, 'Runtime.callFunctionOn', { objectId, functionDeclaration: ASSERT_TEXT_FUNCTION, arguments: [{ value: expected }], returnByValue: true }, signal);
      if (r.exceptionDetails) throw new DriverFailure(BROWSER_CDP_ERROR_CODE, 'Reading the element text threw in the page.');
      const v = (r.result as { value?: { ok?: unknown } } | undefined)?.value;
      if (!v || v.ok !== true) {
        throw new DriverFailure(BROWSER_ASSERTION_FAILED_CODE, `${JSON.stringify(selector.slice(0, 120))} does not contain the expected text (${expected.length} chars).`);
      }
    } finally {
      await send(t, 'Runtime.releaseObject', { objectId }, undefined, 2_000).catch(() => undefined);
    }
    return `assert passed (${selector.slice(0, 120)} contains the expected ${expected.length} chars of text)`;
  }

  async function screenshot(t: CdpTarget, signal: AbortSignal): Promise<{ summary: string; imageBase64: string; masked: number }> {
    const mask = await send(t, 'Runtime.evaluate', { expression: buildPreCaptureMaskingScript(extraMask), returnByValue: true }, signal);
    const masked = (mask.result as { value?: unknown } | undefined)?.value;
    if (mask.exceptionDetails || typeof masked !== 'number' || !Number.isInteger(masked) || masked < 0) {
      await send(t, 'Runtime.evaluate', { expression: RESTORE_MASKING_SCRIPT, returnByValue: true }, undefined, 2_000).catch(() => undefined);
      throw new DriverFailure(BROWSER_SCREENSHOT_MASKING_FAILED_CODE, 'In-page masking of sensitive fields did not run; no screenshot was captured.');
    }
    try {
      const shot = await send(t, 'Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, signal);
      const data = typeof shot.data === 'string' ? shot.data : '';
      if (!data) throw new DriverFailure(BROWSER_CDP_ERROR_CODE, 'Page.captureScreenshot returned no data.');
      return { summary: `captured the session target with ${masked} sensitive element(s) masked`, imageBase64: data, masked };
    } finally {
      await send(t, 'Runtime.evaluate', { expression: RESTORE_MASKING_SCRIPT, returnByValue: true }, undefined, 2_000).catch(() => undefined);
    }
  }

  /** Abort path: stop loading now; if the browser does not answer, drop the socket (target is recreated lazily). */
  function interrupt(t: CdpTarget): void {
    if (t.conn.closed) return;
    const stop = send(t, 'Page.stopLoading', {}, undefined, ABORT_STOP_GRACE_MS);
    stop.catch(() => {
      t.dead = true;
      t.conn.close();
    });
  }

  async function runAction(t: CdpTarget, req: BrowserDriverRequest): Promise<BrowserDriverResult> {
    const signal = req.signal;
    switch (req.action) {
      case 'navigate': {
        const finalUrl = await navigateGuarded(t, req.url, signal);
        return { ok: true, summary: `CDP navigated the session target to ${safeOrigin(finalUrl)}${pathOf(finalUrl)}.` };
      }
      case 'click': {
        if (!req.selector) throw new DriverFailure(BROWSER_ELEMENT_NOT_FOUND_CODE, 'click requires a selector.');
        await ensureAt(t, req.url, signal);
        return { ok: true, summary: `CDP ${await click(t, req.selector, signal)}.` };
      }
      case 'type': {
        if (!req.selector || req.text === undefined) throw new DriverFailure(BROWSER_ELEMENT_NOT_FOUND_CODE, 'type requires a selector and text.');
        await ensureAt(t, req.url, signal);
        return { ok: true, summary: `CDP ${await typeText(t, req.selector, req.text, signal)}.` };
      }
      case 'select': {
        if (!req.selector || req.text === undefined) throw new DriverFailure(BROWSER_ELEMENT_NOT_FOUND_CODE, 'select requires a selector and value.');
        await ensureAt(t, req.url, signal);
        return { ok: true, summary: `CDP ${await selectOption(t, req.selector, req.text, signal)}.` };
      }
      case 'assert': {
        // The page is (guarded-)navigated to the asserted URL first; an off-allowlist URL fails there.
        await ensureAt(t, req.url, signal);
        if (req.text !== undefined) return { ok: true, summary: `CDP ${await assertText(t, req.selector ?? 'body', req.text, signal)}.` };
        if (req.selector) await querySelector(t, req.selector, signal);
        return { ok: true, summary: `CDP assert passed${req.selector ? ` (${req.selector.slice(0, 120)} present)` : ' (page is at the URL)'}.` };
      }
      case 'screenshot': {
        await ensureAt(t, req.url, signal);
        const shot = await screenshot(t, signal);
        return {
          ok: true,
          summary: `CDP ${shot.summary}.`,
          screenshot: { mimeType: 'image/png', imageBase64: shot.imageBase64, alreadyMasked: true },
          maskedElementsCount: shot.masked,
        };
      }
      default:
        throw new DriverFailure(BROWSER_CDP_ERROR_CODE, `Unsupported browser action '${String(req.action)}'.`);
    }
  }

  // Reachability of the browser: probed on demand (`/json/version` discovery + `Browser.getVersion`)
  // and updated by every action (a successful one proves the browser answers; a transport failure
  // marks it unavailable). Until then the driver is honestly `probing`, never assumed live.
  const isoNow = () => new Date().toISOString();
  let availability: DriverAvailability = configCheck.ok
    ? { available: false, state: 'probing', reason: 'The CDP browser has not been probed yet.' }
    : { available: false, state: 'unavailable', reason: `${BROWSER_CDP_ENDPOINT_REJECTED_CODE}: ${configCheck.error ?? 'CDP endpoint rejected.'}`, probedAt: isoNow() };
  let probing: Promise<DriverAvailability> | null = null;
  const setAvailability = (available: boolean, reason: string): DriverAvailability => {
    availability = { available, state: available ? 'available' : 'unavailable', reason, probedAt: isoNow() };
    return availability;
  };
  const probe = (): Promise<DriverAvailability> => {
    if (!configCheck.ok) return Promise.resolve(availability);
    if (probing) return probing;
    probing = (async () => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
      try {
        const resolved = await abortable(resolveCdpBrowserEndpoint(options.endpoint, options.resolverDeps), ac.signal);
        if (!resolved.ok || !resolved.wsUrl) return setAvailability(false, `${BROWSER_CDP_ENDPOINT_REJECTED_CODE}: ${resolved.error ?? 'CDP endpoint rejected.'}`);
        const conn = await CdpConnection.open(resolved.wsUrl, { commandTimeoutMs: PROBE_TIMEOUT_MS, signal: ac.signal });
        try {
          const v = await conn.send('Browser.getVersion', {}, { signal: ac.signal });
          const product = typeof v.product === 'string' ? v.product.slice(0, 80) : 'unknown browser';
          return setAvailability(true, `CDP browser reachable (${product}).`);
        } finally {
          conn.close();
        }
      } catch (err) {
        if (err instanceof CdpAbortError || ac.signal.aborted) return setAvailability(false, `${BROWSER_CDP_UNAVAILABLE_CODE}: the CDP browser did not answer within ${PROBE_TIMEOUT_MS} ms.`);
        const code = err instanceof DriverFailure ? err.code : BROWSER_CDP_UNAVAILABLE_CODE;
        return setAvailability(false, `${code}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        clearTimeout(timer);
      }
    })().finally(() => {
      probing = null;
    });
    return probing;
  };
  /** Keep the cached availability honest with what real actions observe. */
  const observe = (result: BrowserDriverResult): BrowserDriverResult => {
    if (result.ok) setAvailability(true, 'A CDP action succeeded on this browser.');
    else if (result.code === BROWSER_CDP_UNAVAILABLE_CODE || result.code === BROWSER_CDP_ENDPOINT_REJECTED_CODE) setAvailability(false, result.summary);
    return result;
  };

  const driver: CdpSessionBrowserDriver = {
    kind: 'cdp',
    availability: () => ({ ...availability }),
    probe,
    actionSupport: () => ({ supported: CDP_SUPPORTED_BROWSER_ACTIONS }),
    async run(req) {
      if (req.signal.aborted) return aborted('before CDP dispatch');
      if (!configCheck.ok) return fail(BROWSER_CDP_ENDPOINT_REJECTED_CODE, configCheck.error ?? 'CDP endpoint rejected.');
      const allowed = [...(req.allowedOrigins ?? [])];
      let t: CdpTarget;
      try {
        t = await getTarget(req.sessionId, req.signal);
      } catch (err) {
        if (err instanceof CdpAbortError || req.signal.aborted) return aborted('while opening the session target');
        return observe(failFrom(err));
      }
      // One action at a time per session target.
      const prev = t.tail;
      let release!: () => void;
      t.tail = new Promise<void>((r) => {
        release = r;
      });
      try {
        await abortable(prev, req.signal);
      } catch {
        void prev.then(release, release);
        return aborted('while queued behind another action');
      }
      const onAbort = () => interrupt(t);
      req.signal.addEventListener('abort', onAbort, { once: true });
      // The allowlist is replaced per action; the guard then stays armed for the target's lifetime.
      t.allowedOrigins = allowed;
      t.blockedUrls = [];
      t.guardActive = true;
      t.actionRunning = true;
      let result: BrowserDriverResult;
      try {
        result = await runAction(t, req);
      } catch (err) {
        if (err instanceof CdpAbortError || req.signal.aborted) result = aborted(`during ${req.action}`);
        else result = failFrom(err);
      } finally {
        t.actionRunning = false;
        req.signal.removeEventListener('abort', onAbort);
        release();
      }
      return observe(withGuardNote(t, result));
    },
    async endSession(sessionId) {
      const p = targets.get(sessionId);
      if (!p) return;
      targets.delete(sessionId);
      try {
        await closeTarget(await p);
      } catch {
        // creation failed: nothing to close
      }
    },
    async dispose() {
      await Promise.all([...targets.keys()].map((id) => driver.endSession(id)));
    },
    ownedTargets() {
      return [...live.values()]
        .filter((t) => !t.dead)
        .map((t) => ({
          sessionId: t.controllerSessionId,
          targetId: t.targetId,
          browserContextId: t.browserContextId,
          fetchGuard: t.fetchGuard,
          autoAttach: t.autoAttach,
          popupDiscovery: t.popupDiscovery,
        }));
    },
    guardStats(sessionId) {
      const t = live.get(sessionId);
      return t ? { ...t.stats } : null;
    },
  };
  return driver;
}

function safeOrigin(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === 'about:' ? url : `${u.protocol}//${u.host}`;
  } catch {
    return '(invalid URL)';
  }
}

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === 'about:' ? '' : u.pathname;
  } catch {
    return '';
  }
}

function aborted(when: string): BrowserDriverResult {
  return { ok: false, aborted: true, code: BROWSER_ACTION_ABORTED_CODE, summary: `${BROWSER_ACTION_ABORTED_CODE}: browser action aborted ${when}; loading was stopped.` };
}

function fail(code: string, message: string): BrowserDriverResult {
  return { ok: false, code, summary: `${code}: ${message}` };
}

function failFrom(err: unknown): BrowserDriverResult {
  if (err instanceof DriverFailure) return fail(err.code, err.message);
  if (err instanceof CdpProtocolError) return fail(BROWSER_CDP_ERROR_CODE, err.message);
  return fail(BROWSER_CDP_ERROR_CODE, err instanceof Error ? err.message : String(err));
}
