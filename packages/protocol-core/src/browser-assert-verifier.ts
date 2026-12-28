// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 50 / Sprint 50.0.2 — Code-First Browser & UI Verification (`P13`, `browser-assert`).
 *
 * Security & Evidence Invariants (fail-closed, zero external dependencies — uses Node 22 WebSocket + CDP):
 * 1. Disposable Profile Only: ALWAYS creates a fresh temporary `--user-data-dir` under `os.tmpdir()`
 *    and deletes it after teardown. Explicitly refuses any path pointing at user Chrome/Edge/Brave/
 *    Chromium profile directories (`PRIVATE_PROFILE_REUSE_FORBIDDEN`).
 * 2. Explicit Origin Allowlist & SSRF Protection: refuses non-http(s) schemes (`file:`, `javascript:`,
 *    `data:`), cloud metadata IPs (`169.254.169.254`, `metadata.google.internal`, link-local), and
 *    any origin not explicitly present in `allowedOrigins` (`BROWSER_ORIGIN_DENIED` / `BROWSER_SSRF_BLOCKED`).
 * 3. Secret-Redacted Screenshots: masks `<input type="password">`, `[data-aos-redact]`, and secret
 *    token patterns (`sk-ant-...`, `ghp_...`, `Bearer ...`, private keys) inside the disposable DOM
 *    BEFORE calling `Page.captureScreenshot`, hashing the resulting redacted PNG bytes (SHA-256).
 * 4. Failing-Before -> Passing-After Proof: verifies that the exact `BrowserAssertSpec` FAILS on the
 *    pre-fix revision (`beforeTreeSha256`) and PASSES on the post-fix revision (`afterTreeSha256`)
 *    where `beforeTreeSha256 !== afterTreeSha256`, emitting a hash-linked `VerificationVerdict`.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { BlockList } from 'node:net';
import { existsSync, realpathSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { VerificationVerdict } from './task-verifiers.js';

export type BrowserAssertRefusalCode =
  | 'BROWSER_ORIGIN_DENIED'
  | 'BROWSER_SSRF_BLOCKED'
  | 'PRIVATE_PROFILE_REUSE_FORBIDDEN'
  | 'BROWSER_BINARY_UNAVAILABLE'
  | 'BROWSER_ASSERT_SPEC_INVALID'
  | 'BEFORE_AFTER_PAIR_INVALID';

export class BrowserAssertError extends Error {
  constructor(
    public readonly code: BrowserAssertRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'BrowserAssertError';
  }
}

export interface BrowserDomAssertion {
  id: string;
  kind: 'selector_exists' | 'text_contains' | 'text_not_contains' | 'max_horizontal_overflow_px' | 'zero_console_errors';
  selector?: string;
  expectedText?: string;
  maxOverflowPx?: number;
}

export interface BrowserAssertSpec {
  id: string;
  targetUrl: string;
  /** Exact allowed origins (e.g. `['http://127.0.0.1:4800']`). Empty list fails closed. */
  allowedOrigins: readonly string[];
  viewport?: { width: number; height: number; mobile?: boolean };
  assertions: readonly BrowserDomAssertion[];
  /** Legacy option. Caller-supplied profile paths are always refused. */
  profileDir?: string;
  /** Optional destination path for redacted PNG screenshot (writes PNG + returns SHA-256). */
  screenshotOutPath?: string;
  /** Optional timeout in ms (3_000..45_000, default 15_000). */
  timeoutMs?: number;
}

export interface BrowserAssertionCheckOutcome {
  id: string;
  kind: BrowserDomAssertion['kind'];
  passed: boolean;
  detail: string;
}

export interface BrowserAssertRunResult {
  specId: string;
  specDigest: string;
  targetUrl: string;
  origin: string;
  passed: boolean;
  disposableProfileUsed: true;
  screenshotRedacted: boolean;
  redactedDomNodes: number;
  redactedTextTokens: number;
  screenshotSha256: string | null;
  screenshotBytes: number;
  screenshotPath: string | null;
  consoleErrors: string[];
  horizontalOverflowPx: number;
  assertionResults: BrowserAssertionCheckOutcome[];
  executedAt: string;
  durationMs: number;
}

export interface BrowserAssertBeforeAfterProof {
  schema: 'agent-os/browser-assert-proof/v1';
  taskId: string;
  specId: string;
  beforeTreeSha256: string;
  afterTreeSha256: string;
  beforeRun: BrowserAssertRunResult;
  afterRun: BrowserAssertRunResult;
  regressionProven: boolean;
  proofDigest: string;
  verdict: VerificationVerdict;
}

const PRIVATE_PROFILE_SEGMENTS = [
  'google/chrome',
  'google\\chrome',
  'chromium',
  'microsoft/edge',
  'microsoft\\edge',
  'bravesoftware',
  'mozilla/firefox',
  'mozilla\\firefox',
  'user data/default',
  'user data\\default',
  '.config/google-chrome',
  '.config/chromium',
  'application support/google/chrome',
  'appdata/local/google/chrome',
  'appdata\\local\\google\\chrome',
  'appdata/local/microsoft/edge',
  'appdata\\local\\microsoft\\edge',
];

const CLOUD_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  '100.100.100.200',
  'fd00:ec2::254',
]);

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Validates `targetUrl` against explicit `allowedOrigins` and blocks non-HTTP(S) schemes and SSRF/metadata hosts.
 */
export function validateBrowserAssertUrl(
  targetUrl: string,
  allowedOrigins: readonly string[],
): { url: URL; origin: string } {
  let parsed: URL;
  try {
    parsed = new URL(String(targetUrl ?? '').trim());
  } catch {
    throw new BrowserAssertError('BROWSER_ASSERT_SPEC_INVALID', `Invalid browser-assert targetUrl: "${targetUrl}".`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BrowserAssertError(
      'BROWSER_SSRF_BLOCKED',
      `Disallowed protocol "${parsed.protocol}" in browser-assert targetUrl (only http: and https: permitted).`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new BrowserAssertError('BROWSER_SSRF_BLOCKED', 'Embedded credentials in browser-assert URL are forbidden.');
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    CLOUD_METADATA_HOSTS.has(host) ||
    host.startsWith('169.254.') ||
    host.startsWith('fe80:') ||
    host === '0.0.0.0'
  ) {
    throw new BrowserAssertError('BROWSER_SSRF_BLOCKED', `Refusing link-local/cloud-metadata host "${host}".`);
  }

  const normalizedAllowed = new Set<string>();
  for (const raw of allowedOrigins ?? []) {
    try {
      const o = new URL(raw).origin;
      if (raw === o || raw === o + '/') normalizedAllowed.add(o);
    } catch {
      // Ignore malformed allowlist entries (fail closed)
    }
  }
  if (normalizedAllowed.size === 0 || !normalizedAllowed.has(parsed.origin)) {
    throw new BrowserAssertError(
      'BROWSER_ORIGIN_DENIED',
      `Target origin "${parsed.origin}" is not in explicit allowedOrigins [${[...normalizedAllowed].join(', ')}].`,
    );
  }

  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' &&
      (parsed.protocol !== 'https:' || !/^[a-z0-9.-]+$/.test(host) || !host.includes('.'))) {
    throw new BrowserAssertError('BROWSER_SSRF_BLOCKED', 'Non-loopback previews require an explicit HTTPS host.');
  }
  return { url: parsed, origin: parsed.origin };
}

/**
 * Enforces strictly disposable temporary browser profiles (`os.tmpdir()`).
 * Refuses any user browser profile path (`PRIVATE_PROFILE_REUSE_FORBIDDEN`).
 */
export function assertDisposableBrowserProfileDir(profileDir: string): string {
  const resolvedPath = resolve(profileDir);
  const lowerNorm = resolvedPath.replace(/\\/g, '/').toLowerCase();
  for (const seg of PRIVATE_PROFILE_SEGMENTS) {
    if (lowerNorm.includes(seg.replace(/\\/g, '/'))) {
      throw new BrowserAssertError(
        'PRIVATE_PROFILE_REUSE_FORBIDDEN',
        `Refusing private browser profile path "${profileDir}". Disposable temp profiles only.`,
      );
    }
  }
  const tmpRoot = resolve(tmpdir());
  const relToTmp = relative(tmpRoot, resolvedPath);
  if (!relToTmp || relToTmp.startsWith('..') || isAbsolute(relToTmp)) {
    throw new BrowserAssertError(
      'PRIVATE_PROFILE_REUSE_FORBIDDEN',
      `Browser profile "${profileDir}" must reside inside os.tmpdir() (refusing home/persistent profile "${homedir()}").`,
    );
  }
  return resolvedPath;
}

export function findHeadlessBrowserExecutable(): string | null {
  const envBin = process.env.CHROME_PATH || process.env.CHROMIUM_PATH || process.env.PUPPETEER_EXECUTABLE_PATH;
  if (envBin && existsSync(envBin)) return envBin;
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
          ]
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function killBrowserTree(proc: ChildProcess | null | undefined): void {
  if (!proc?.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(-proc.pid, 'SIGKILL');
    }
  } catch {
    try {
      proc.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
}

/**
 * Executes a code-first `BrowserAssertSpec` using a real disposable headless Chrome/Chromium CDP
 * session (Ubuntu 24.04 AppArmor safe flags + process-group teardown + DOM secret redaction
 * before capturing PNG screenshots).
 */
// Keep Chrome off the network. Serve only approved read requests via CDP,
// with a single DNS resolution and no ambient cookies, proxies or credentials.
async function previewAddress(url: URL): Promise<string> {
  const host = url.hostname;
  if (host === 'localhost' || host === '127.0.0.1') return '127.0.0.1';
  if (host === '[::1]') return '::1';
  {
    const { address } = await lookup(host, { family: 4 });
    const restricted = new BlockList();
    for (const [network, bits] of [
      ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
      ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
      ['198.18.0.0', 15], ['224.0.0.0', 3],
    ] as const) restricted.addSubnet(network, bits);
    if (restricted.check(address)) throw new BrowserAssertError('BROWSER_SSRF_BLOCKED', 'Refusing private network.');
    return address;
  }
}

async function previewResponse(url: URL, address: string, method: string, timeout: number) {
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const incoming = await new Promise<import('node:http').IncomingMessage>((resolveResponse, reject) => {
    const request = send({
      hostname: address, port: url.port || (url.protocol === 'https:' ? 443 : 80),
      ...(url.protocol === 'https:' ? { servername: url.hostname } : {}),
      path: url.pathname + url.search, method, headers: { Host: url.host, 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(timeout), agent: false,
    }, resolveResponse);
    request.once('error', reject);
    request.end();
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of incoming) {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) throw new Error('Preview resource too large');
    chunks.push(Buffer.from(chunk));
  }
  const responseHeaders = [];
  for (const name of ['content-type', 'content-security-policy', 'content-encoding', 'location',
      'x-content-type-options', 'access-control-allow-origin', 'cross-origin-resource-policy']) {
    const value = incoming.headers[name];
    if (typeof value === 'string') responseHeaders.push({ name, value });
  }
  return { responseCode: incoming.statusCode ?? 502, responseHeaders, body: Buffer.concat(chunks).toString('base64') };
}

const browserProofs = new WeakMap<BrowserAssertRunResult, string>();

export async function runBrowserAssertWithCdp(
  spec: BrowserAssertSpec,
): Promise<BrowserAssertRunResult> {
  const start = Date.now();
  const executedAt = new Date().toISOString();
  if (!spec || !spec.id || !Array.isArray(spec.assertions) || !spec.assertions.length || spec.assertions.length > 100 ||
      (spec.viewport && ![spec.viewport.width, spec.viewport.height].every(d => Number.isSafeInteger(d) && d > 0 && d <= 4096))) {
    throw new BrowserAssertError('BROWSER_ASSERT_SPEC_INVALID', 'BrowserAssertSpec requires id and at least one assertion.');
  }

  const { url, origin } = validateBrowserAssertUrl(spec.targetUrl, spec.allowedOrigins);
  if (spec.profileDir !== undefined) {
    throw new BrowserAssertError('PRIVATE_PROFILE_REUSE_FORBIDDEN', 'Browser profiles must be created by the verifier.');
  }
  spec = structuredClone(spec);
  const ids = new Set<string>();
  for (const a of spec.assertions) {
    if (!a.id || ids.has(a.id) || !['selector_exists', 'text_contains', 'text_not_contains',
        'max_horizontal_overflow_px', 'zero_console_errors'].includes(a.kind) ||
        (a.kind === 'selector_exists' && !a.selector) ||
        (a.kind.startsWith('text_') && !a.expectedText)) {
      throw new BrowserAssertError('BROWSER_ASSERT_SPEC_INVALID', 'Invalid or duplicate browser assertion.');
    }
    ids.add(a.id);
  }
  const address = await previewAddress(url);
  const profileDir = mkdtempSync(join(tmpdir(), 'aos-browser-assert-'));
  const browserBin = findHeadlessBrowserExecutable();
  if (!browserBin) {
    rmSync(profileDir, { recursive: true, force: true });
    throw new BrowserAssertError('BROWSER_BINARY_UNAVAILABLE', 'No Chrome/Chromium/Edge binary found for browser-assert.');
  }

  const vp = {
    width: spec.viewport?.width ?? 1280,
    height: spec.viewport?.height ?? 800,
    mobile: spec.viewport?.mobile ?? false,
  };
  const timeoutMs = Math.max(3_000, Math.min(45_000, spec.timeoutMs ?? 15_000));

  let proc: ChildProcess | null = null;
  let ws: WebSocket | null = null;
  let stderr = '';
  let exitCode: number | null = null;

  try {
    proc = spawn(
      browserBin,
      [
        '--headless=new',
        '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=<-loopback>', '--disable-quic',
        '--host-resolver-rules=MAP * ~NOTFOUND', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-extensions',
        '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=0',
        `--user-data-dir=${profileDir}`,
        'about:blank',
      ],
      {
        env: Object.fromEntries(Object.entries(process.env).filter(([k]) =>
          /^(PATH|HOME|SYSTEMROOT|WINDIR|LOCALAPPDATA|APPDATA|USERPROFILE|TEMP|TMP|LANG|DISPLAY|LD_LIBRARY_PATH)$/i.test(k))),
        stdio: ['ignore', 'ignore', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      },
    );
    proc.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });
    proc.once('error', () => { exitCode = 1; });
    proc.once('exit', (code) => {
      exitCode = code;
    });

    const deadline = Date.now() + timeoutMs;
    let wsUrl = '';
    while (Date.now() < deadline && exitCode === null) {
      try {
        const portFile = join(profileDir, 'DevToolsActivePort');
        if (existsSync(portFile)) {
          const port = Number(readFileSync(portFile, 'utf8').split(/\r?\n/)[0]);
          if (Number.isInteger(port) && port > 0 && port <= 65535) {
            const listResp = await fetch(`http://127.0.0.1:${port}/json/list`);
            if (listResp.ok) {
              const targets = (await listResp.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
              const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
              if (page?.webSocketDebuggerUrl) {
                wsUrl = page.webSocketDebuggerUrl;
                break;
              }
              // Ubuntu 24.04 AppArmor / headless=new target creation fallback
              const putResp = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
              if (putResp.ok) {
                const tab = (await putResp.json()) as { webSocketDebuggerUrl?: string };
                if (tab?.webSocketDebuggerUrl) {
                  wsUrl = tab.webSocketDebuggerUrl;
                  break;
                }
              }
            }
          }
        }
      } catch {
        /* wait for DevToolsActivePort */
      }
      await new Promise((r) => setTimeout(r, 120));
    }

    if (!wsUrl || !/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/page\/[A-Za-z0-9-]+$/.test(wsUrl)) {
      throw new Error(`Headless browser CDP failed to attach (exit=${exitCode}, stderr=${stderr.slice(0, 400)})`);
    }

    ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error('CDP WebSocket open timeout')), 5_000);
      ws!.addEventListener('open', () => {
        clearTimeout(t);
        res();
      });
      ws!.addEventListener('error', (ev) => {
        clearTimeout(t);
        rej(new Error(`CDP WebSocket error: ${String((ev as { message?: string }).message ?? 'unknown')}`));
      });
    });

    let seq = 1;
    const consoleErrors: string[] = [];
    const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();

    let denied = false;
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: Record<string, unknown>;
          error?: { message?: string };
          method?: string;
          params?: Record<string, unknown>;
        };
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const p = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
          else p.resolve(msg.result ?? {});
        } else if (msg.method === 'Fetch.requestPaused') {
          const request = msg.params?.request as { url: string; method: string };
          let authorized = false;
          try {
            validateBrowserAssertUrl(request.url, [origin]);
            authorized = ['GET', 'HEAD'].includes(request.method);
          } catch { /* deny before any connection */ }
          if (!authorized) denied = true;
          const requestId = msg.params?.requestId;
          const refuse = () => cdp('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
          if (!authorized) void refuse();
          else void previewResponse(new URL(request.url), address, request.method, timeoutMs)
            .then(response => cdp('Fetch.fulfillRequest', { requestId, ...response }))
            .catch(() => { denied = true; return refuse(); });
        } else if (msg.method === 'Runtime.exceptionThrown') {
          const details = msg.params?.exceptionDetails as { text?: string } | undefined;
          consoleErrors.push(`exception: ${details?.text ?? 'uncaught exception'}`);
        } else if (msg.method === 'Log.entryAdded') {
          const entry = msg.params?.entry as { level?: string; text?: string } | undefined;
          if (entry?.level === 'error') consoleErrors.push(`log: ${entry.text ?? 'error'}`);
        } else if (msg.method === 'Runtime.consoleAPICalled') {
          const type = String(msg.params?.type ?? '');
          if (type === 'error') {
            const args = (msg.params?.args as Array<{ value?: unknown; description?: string }> | undefined) ?? [];
            consoleErrors.push(`console.error: ${args.map((a) => String(a.value ?? a.description ?? '')).join(' ')}`);
          }
        }
      } catch {
        /* ignore parse error */
      }
    });

    const cdp = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>((res, rej) => {
        const id = seq++;
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`CDP timeout on ${method}`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            res(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            rej(e);
          },
        });
        ws!.send(JSON.stringify({ id, method, params }));
      });

    await cdp('Page.enable');
    await cdp('Network.setBypassServiceWorker', { bypass: true });
    await cdp('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await cdp('Runtime.enable');
    await cdp('Log.enable');
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: 1,
      mobile: vp.mobile,
    });

    // Navigate and wait for document readyState === 'complete'
    const nav = await cdp('Page.navigate', { url: url.href });
    if (denied || nav.errorText || !nav.frameId) {
      throw new BrowserAssertError('BROWSER_ORIGIN_DENIED', `Preview navigation blocked or failed (${nav.errorText ?? 'request refused'}).`);
    }
    let loaded = false;
    const navDeadline = Date.now() + timeoutMs;
    while (Date.now() < navDeadline) {
      const ready = await cdp('Runtime.evaluate', {
        expression: 'document.readyState === "complete" && location.href !== "about:blank"',
        returnByValue: true,
      });
      const val = (ready.result as { value?: unknown } | undefined)?.value;
      if (val === true) { loaded = true; break; }
      await new Promise((r) => setTimeout(r, 80));
    }

    if (denied || !loaded) throw new BrowserAssertError('BROWSER_ORIGIN_DENIED', 'Blocked resource or incomplete page.');
    const { executionContextId: contextId } = await cdp('Page.createIsolatedWorld', {
      frameId: nav.frameId, worldName: 'verification',
    });
    if (!contextId) throw new Error('Could not isolate preview assertions');
    // Verify post-navigation final origin did not redirect outside allowedOrigins!
    const finalOriginEval = await cdp('Runtime.evaluate', {
      contextId,
      expression: 'location.origin',
      returnByValue: true,
    });
    const finalOrigin = String((finalOriginEval.result as { value?: unknown } | undefined)?.value ?? '');
    validateBrowserAssertUrl(`${finalOrigin}/`, [origin]);

    // Measure horizontal overflow and evaluate DOM assertions BEFORE redacting visual screenshot
    const evalPayload = await cdp('Runtime.evaluate', {
      contextId,
      expression: `(() => {
        const specs = ${JSON.stringify(spec.assertions)};
        const overflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
        const results = specs.map((a) => {
          if (a.kind === 'selector_exists') {
            const el = a.selector ? document.querySelector(a.selector) : null;
            return { id: a.id, kind: a.kind, passed: Boolean(el), detail: el ? 'Matched ' + a.selector : 'Missing selector ' + a.selector };
          }
          if (a.kind === 'text_contains') {
            const scope = a.selector ? document.querySelector(a.selector) : document.body;
            const txt = scope ? (scope.textContent || '') : '';
            const ok = Boolean(a.expectedText) && txt.includes(a.expectedText);
            return { id: a.id, kind: a.kind, passed: ok, detail: ok ? 'Found expected text' : 'Expected text not found' };
          }
          if (a.kind === 'text_not_contains') {
            const scope = a.selector ? document.querySelector(a.selector) : document.body;
            const txt = scope ? (scope.textContent || '') : '';
            const ok = Boolean(scope && a.expectedText) && !txt.includes(a.expectedText);
            return { id: a.id, kind: a.kind, passed: ok, detail: ok ? 'Forbidden text absent' : 'Forbidden text still present' };
          }
          if (a.kind === 'max_horizontal_overflow_px') {
            const limit = typeof a.maxOverflowPx === 'number' ? a.maxOverflowPx : 2;
            const ok = overflow <= limit;
            return { id: a.id, kind: a.kind, passed: ok, detail: 'overflow=' + overflow + 'px (max=' + limit + 'px)' };
          }
          return { id: a.id, kind: a.kind, passed: true, detail: 'evaluated on host' };
        });
        return { overflow, results };
      })()`,
      returnByValue: true,
    });

    const evalVal = (evalPayload.result as { value?: { overflow: number; results: BrowserAssertionCheckOutcome[] } } | undefined)?.value;
    const horizontalOverflowPx = evalVal?.overflow ?? 0;
    const assertionResults: BrowserAssertionCheckOutcome[] = (evalVal?.results ?? []).map((r) => {
      if (r.kind === 'zero_console_errors') {
        const ok = consoleErrors.length === 0;
        return {
          id: r.id,
          kind: r.kind,
          passed: ok,
          detail: ok ? '0 console/exception errors' : `${consoleErrors.length} error(s)`,
        };
      }
      return r;
    });

    // Redact sensitive inputs, [data-aos-redact] nodes, and token-shaped text BEFORE capturing screenshot!
    if (assertionResults.length !== spec.assertions.length) throw new Error('Incomplete browser assertions');
    const redactEval = await cdp('Runtime.evaluate', {
      contextId,
      expression: `(() => {
        if (!document.body) throw new Error('No document');
        let redactedNodes = 0;
        let redactedTokens = 0;
        document.querySelectorAll('input, textarea, select, [contenteditable], iframe, canvas, video, [data-aos-redact]').forEach((el) => {
          redactedNodes += 1;
          if ('value' in el && typeof el.value === 'string') el.value = '';
          if (el.tagName !== 'INPUT') el.textContent = '[REDACTED]';
          el.setAttribute('data-aos-redacted', 'true');
          el.style.setProperty('visibility', 'hidden', 'important');
        });
        const patterns = [
          /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
          /\\b(?:sk-|sk-ant-|sk-live-|sk_live_|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{10,}\\b/g,
          /\\bBearer\\s+[A-Za-z0-9._~+/-]{12,}=*\\b/gi
        ];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const orig = node.nodeValue || '';
          let next = orig;
          for (const rx of patterns) {
            next = next.replace(rx, () => { redactedTokens += 1; return '[REDACTED]'; });
          }
          if (next !== orig) node.nodeValue = next;
        }
        return { redactedNodes, redactedTokens };
      })()`,
      returnByValue: true,
    });
    const redactStats = (redactEval.result as { value?: { redactedNodes: number; redactedTokens: number } } | undefined)?.value;
    if (!redactStats || !Number.isSafeInteger(redactStats.redactedNodes) || !Number.isSafeInteger(redactStats.redactedTokens) || denied) throw new Error('Preview redaction or origin check failed');
    await cdp('Emulation.setScriptExecutionDisabled', { value: true });
    const shotRes = await cdp('Page.captureScreenshot', { format: 'png' });
    const pngBase64 = typeof shotRes.data === 'string' ? shotRes.data : '';
    const pngBuf = pngBase64 ? Buffer.from(pngBase64, 'base64') : Buffer.alloc(0);
    if (denied || pngBuf.length < 8 || pngBuf.readUInt32BE(0) !== 0x89504e47) {
      throw new BrowserAssertError('BROWSER_ORIGIN_DENIED', 'Missing safe screenshot evidence.');
    }
    const screenshotSha256 = sha256Hex(pngBuf);

    let savedPath: string | null = null;
    if (spec.screenshotOutPath && pngBuf.length > 0) {
      savedPath = resolve(spec.screenshotOutPath);
      const parent = realpathSync(dirname(savedPath));
      const rel = relative(realpathSync(tmpdir()), parent);
      if (!rel || rel.startsWith('..') || isAbsolute(rel) || !savedPath.endsWith('.png')) {
        throw new BrowserAssertError('BROWSER_ASSERT_SPEC_INVALID', 'Use a private temp directory for PNG evidence.');
      }
      savedPath = join(parent, savedPath.slice(dirname(savedPath).length + 1));
      writeFileSync(savedPath, pngBuf, { flag: 'wx', mode: 0o600 });
    }

    const passed = assertionResults.length > 0 && assertionResults.every((r) => r.passed);
    const result: BrowserAssertRunResult = {
      specId: spec.id,
      specDigest: sha256Hex(JSON.stringify([spec.id, url.href, spec.assertions, vp])),
      targetUrl: url.href,
      origin,
      passed,
      disposableProfileUsed: true,
      screenshotRedacted: true,
      redactedDomNodes: redactStats.redactedNodes,
      redactedTextTokens: redactStats.redactedTokens,
      screenshotSha256,
      screenshotBytes: pngBuf.length,
      screenshotPath: savedPath,
      consoleErrors: consoleErrors.map(() => 'Browser error (details withheld)'),
      horizontalOverflowPx,
      assertionResults,
      executedAt,
      durationMs: Date.now() - start,
    };
    browserProofs.set(result, sha256Hex(JSON.stringify(result)));
    return result;
  } finally {
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    killBrowserTree(proc);
    {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          rmSync(profileDir, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 120));
        }
      }
    }
  }
}

/**
 * Verifies a before/after regression pair (`failing before fix` -> `passing after fix`) pinned
 * to distinct canonical worktree tree digests, producing a hash-linked `VerificationVerdict`.
 */
export function buildBrowserAssertBeforeAfterProof(params: {
  taskId: string;
  beforeTreeSha256: string;
  afterTreeSha256: string;
  beforeRun: BrowserAssertRunResult;
  afterRun: BrowserAssertRunResult;
}): BrowserAssertBeforeAfterProof {
  if (!params.beforeRun.specDigest || params.beforeRun.specDigest !== params.afterRun.specDigest ||
      params.beforeRun.specId !== params.afterRun.specId || params.beforeRun.targetUrl !== params.afterRun.targetUrl) {
    throw new BrowserAssertError(
      'BEFORE_AFTER_PAIR_INVALID',
      `Before/after runs must share identical specId ("${params.beforeRun.specId}" !== "${params.afterRun.specId}").`,
    );
  }
  if ([params.beforeRun, params.afterRun].some(run => browserProofs.get(run) !== sha256Hex(JSON.stringify(run)))) {
    throw new BrowserAssertError('BEFORE_AFTER_PAIR_INVALID', 'Expected original browser evidence from the verifier.');
  }
  const treeChanged =
    /^[a-f0-9]{64}$/.test(params.beforeTreeSha256) &&
    /^[a-f0-9]{64}$/.test(params.afterTreeSha256) &&
    params.beforeTreeSha256 !== params.afterTreeSha256;
  const regressionProven =
    treeChanged &&
    params.beforeRun.passed === false &&
    params.afterRun.passed === true &&
    params.beforeRun.disposableProfileUsed === true &&
    params.afterRun.disposableProfileUsed === true &&
    params.beforeRun.screenshotRedacted === true &&
    params.afterRun.screenshotRedacted === true &&
    Boolean(params.beforeRun.screenshotSha256) &&
    Boolean(params.afterRun.screenshotSha256);

  const proofDigest = sha256Hex(
    JSON.stringify({
      taskId: params.taskId,
      specId: params.afterRun.specId,
      beforeTreeSha256: params.beforeTreeSha256,
      afterTreeSha256: params.afterTreeSha256,
      specDigest: params.afterRun.specDigest,
      beforePassed: params.beforeRun.passed,
      afterPassed: params.afterRun.passed,
      beforeScreenshotSha256: params.beforeRun.screenshotSha256,
      afterScreenshotSha256: params.afterRun.screenshotSha256,
    }),
  );

  const verdict: VerificationVerdict = {
    verdictId: randomUUID(),
    taskId: params.taskId,
    verifierId: params.afterRun.specId,
    kind: 'browser-assert',
    passed: regressionProven,
    artifactSha256: params.afterTreeSha256,
    outputDigest: proofDigest,
    required: true,
    summary: regressionProven
      ? `Browser assertion "${params.afterRun.specId}" failed before fix and passed after fix with redacted screenshots (before=${params.beforeRun.screenshotSha256?.slice(0, 10)}, after=${params.afterRun.screenshotSha256?.slice(0, 10)}).`
      : `Browser assertion before/after pair did not establish regression proof (treeChanged=${treeChanged}, beforePassed=${params.beforeRun.passed}, afterPassed=${params.afterRun.passed}).`,
    executedAt: params.afterRun.executedAt,
    durationMs: params.beforeRun.durationMs + params.afterRun.durationMs,
  };

  return {
    schema: 'agent-os/browser-assert-proof/v1',
    taskId: params.taskId,
    specId: params.afterRun.specId,
    beforeTreeSha256: params.beforeTreeSha256,
    afterTreeSha256: params.afterTreeSha256,
    beforeRun: params.beforeRun,
    afterRun: params.afterRun,
    regressionProven,
    proofDigest,
    verdict,
  };
}
