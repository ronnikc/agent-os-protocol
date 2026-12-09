// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Zero-Dependency Chrome DevTools Protocol (CDP) Browser Transport & Playwright Adapter
 * (`@agent-os/browser-tools` — Phase 18 Sprint 18.2.0 / AO-18C).
 *
 * Uses Node 22's built-in `WebSocket` client to connect to any local Chrome/Edge/Chromium
 * `--remote-debugging-port` instance with ZERO Playwright binary bloat required:
 *  - Strict loopback-only debugging endpoint guard by default (`127.0.0.1` / `localhost` / `[::1]`)
 *  - Pre-capture password/secret/PII DOM masking overlay prior to `Page.captureScreenshot`
 *  - Clean `PlaywrightBrowserTransportAdapter` for teams already running Playwright
 */

import { createHash } from 'node:crypto';
import type {
  BrowserTransport,
  BrowserTransportResponse,
  RedactedScreenshotResult,
} from './browser-sandbox.js';

export interface CdpTransportOptions {
  /** WebSocket debugger URL (e.g. `ws://127.0.0.1:9222/devtools/page/...`). */
  wsUrl: string;
  /** Allow non-loopback `wss://` remote CDP endpoints (default: false — loopback only). */
  allowRemoteWss?: boolean;
  /** Per-CDP-command timeout in milliseconds (default: 15_000). */
  commandTimeoutMs?: number;
  /** Extra CSS selectors masked with opaque overlays prior to screenshot capture. */
  extraSecretSelectors?: string[];
}

export interface CdpEndpointValidation {
  ok: boolean;
  wsUrl?: string;
  error?: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Enforces loopback-only CDP WebSocket endpoints by default so an agent cannot be tricked
 * into connecting to an attacker-controlled or internal-network debugging socket.
 */
export function validateCdpEndpointUrl(
  rawWsUrl: string,
  options?: { allowRemoteWss?: boolean },
): CdpEndpointValidation {
  let parsed: URL;
  try {
    parsed = new URL(String(rawWsUrl ?? '').trim());
  } catch {
    return { ok: false, error: `Invalid CDP WebSocket URL: "${rawWsUrl}"` };
  }

  const host = parsed.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(host);

  if (parsed.protocol === 'ws:') {
    if (!isLoopback) {
      return {
        ok: false,
        error: `Plain ws:// CDP endpoint is restricted to loopback hosts (got "${host}").`,
      };
    }
    return { ok: true, wsUrl: parsed.toString() };
  }

  if (parsed.protocol === 'wss:') {
    if (isLoopback || options?.allowRemoteWss) {
      if (host === '169.254.169.254' || host === 'metadata.google.internal') {
        return { ok: false, error: `CDP endpoint host "${host}" is blocked by SSRF guard.` };
      }
      return { ok: true, wsUrl: parsed.toString() };
    }
    return {
      ok: false,
      error: `Remote wss:// CDP endpoint "${host}" requires explicit allowRemoteWss=true.`,
    };
  }

  return {
    ok: false,
    error: `Unsupported CDP URL scheme "${parsed.protocol}" (expected ws: on loopback or opt-in wss:).`,
  };
}

/**
 * Discover the WebSocket debugger URL from a local Chrome/Edge `--remote-debugging-port`
 * HTTP endpoint (e.g. `http://127.0.0.1:9222`). Strictly loopback-only.
 */
export async function discoverCdpWebSocketUrl(
  httpDebugUrl = 'http://127.0.0.1:9222',
  timeoutMs = 3_000,
): Promise<{ ok: true; wsUrl: string } | { ok: false; error: string }> {
  let parsed: URL;
  try {
    parsed = new URL(httpDebugUrl);
  } catch {
    return { ok: false, error: `Invalid CDP HTTP discovery URL: "${httpDebugUrl}"` };
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: false, error: `CDP HTTP discovery is restricted to loopback hosts (got "${parsed.hostname}").` };
  }

  const base = `${parsed.protocol}//${parsed.host}`;
  try {
    const listRes = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
    if (listRes.ok) {
      const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? targets.find((t) => t.webSocketDebuggerUrl);
      if (page?.webSocketDebuggerUrl) {
        return { ok: true, wsUrl: page.webSocketDebuggerUrl };
      }
    }
    const verRes = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (verRes.ok) {
      const ver = (await verRes.json()) as { webSocketDebuggerUrl?: string };
      if (ver.webSocketDebuggerUrl) {
        return { ok: true, wsUrl: ver.webSocketDebuggerUrl };
      }
    }
    return { ok: false, error: `No webSocketDebuggerUrl returned by ${base}` };
  } catch (err) {
    return { ok: false, error: `CDP discovery failed at ${base}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export const DEFAULT_SECRET_SCREENSHOT_SELECTORS: readonly string[] = [
  'input[type="password"]',
  'input[name*="password" i]',
  'input[name*="secret" i]',
  'input[name*="token" i]',
  'input[name*="cvv" i]',
  'input[name*="cvc" i]',
  'input[name*="ssn" i]',
  'input[autocomplete*="cc-"]',
  '[data-sensitive]',
  '[data-pii]',
];

/**
 * Generates the deterministic pre-capture masking script injected via `Runtime.evaluate`
 * immediately before `Page.captureScreenshot`, masking password and PII fields in-DOM and
 * returning the number of masked elements.
 */
export function buildPreCaptureMaskingScript(extraSelectors: string[] = []): string {
  const selectors = [...DEFAULT_SECRET_SCREENSHOT_SELECTORS, ...extraSelectors];
  return `(() => {
    const selectors = ${JSON.stringify(selectors)};
    const seen = new Set();
    let count = 0;
    for (const sel of selectors) {
      try {
        for (const el of document.querySelectorAll(sel)) {
          if (seen.has(el)) continue;
          seen.add(el);
          el.dataset.agentOsPrevFilter = el.style.filter || '';
          el.dataset.agentOsPrevColor = el.style.color || '';
          el.dataset.agentOsPrevBg = el.style.backgroundColor || '';
          el.style.filter = 'blur(12px)';
          el.style.color = 'transparent';
          el.style.backgroundColor = '#000000';
          el.dataset.agentOsMasked = '1';
          count += 1;
        }
      } catch {}
    }
    return count;
  })()`;
}

export const RESTORE_MASKING_SCRIPT = `(() => {
  let restored = 0;
  for (const el of document.querySelectorAll('[data-agent-os-masked="1"]')) {
    el.style.filter = el.dataset.agentOsPrevFilter || '';
    el.style.color = el.dataset.agentOsPrevColor || '';
    el.style.backgroundColor = el.dataset.agentOsPrevBg || '';
    delete el.dataset.agentOsMasked;
    delete el.dataset.agentOsPrevFilter;
    delete el.dataset.agentOsPrevColor;
    delete el.dataset.agentOsPrevBg;
    restored += 1;
  }
  return restored;
})()`;

interface CdpRpcMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

/**
 * Zero-dependency Chrome DevTools Protocol transport powered by Node 22's native `WebSocket`.
 */
export class CdpBrowserTransport implements BrowserTransport {
  private readonly wsUrl: string;
  private readonly commandTimeoutMs: number;
  private readonly extraSecretSelectors: string[];
  private ws: WebSocket | null = null;
  private nextId = 1;
  private currentUrl = '';
  private pageEnabled = false;
  private readonly pending = new Map<
    number,
    {
      resolve: (val: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  constructor(options: CdpTransportOptions) {
    const check = validateCdpEndpointUrl(options.wsUrl, { allowRemoteWss: options.allowRemoteWss });
    if (!check.ok || !check.wsUrl) {
      throw new Error(check.error || 'Invalid CDP WebSocket endpoint.');
    }
    this.wsUrl = check.wsUrl;
    this.commandTimeoutMs = Math.max(1_000, options.commandTimeoutMs ?? 15_000);
    this.extraSecretSelectors = [...(options.extraSecretSelectors ?? [])];
  }

  async connect(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`CDP WebSocket connect timeout (${this.commandTimeoutMs}ms) to ${this.wsUrl}`));
      }, this.commandTimeoutMs);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      });

      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket connection failed to ${this.wsUrl}`));
      });

      ws.addEventListener('message', (evt) => {
        const raw = typeof evt.data === 'string' ? evt.data : String(evt.data ?? '');
        let msg: CdpRpcMessage;
        try {
          msg = JSON.parse(raw) as CdpRpcMessage;
        } catch {
          return;
        }
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(`CDP error (${msg.error.code ?? -1}): ${msg.error.message ?? 'unknown'}`));
            } else {
              entry.resolve(msg.result ?? {});
            }
          }
        }
      });

      ws.addEventListener('close', () => {
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
          entry.reject(new Error('CDP WebSocket closed before command completed.'));
        }
        this.ws = null;
        this.pageEnabled = false;
      });
    });
  }

  async sendCommand(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    await this.connect();
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error('CDP WebSocket is not open.');
    }
    const id = this.nextId++;
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command "${method}" timed out after ${this.commandTimeoutMs}ms.`));
      }, this.commandTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private async ensurePageEnabled(): Promise<void> {
    if (this.pageEnabled) return;
    await this.sendCommand('Page.enable');
    this.pageEnabled = true;
  }

  private async extractHtmlAndUrl(fallbackUrl: string): Promise<BrowserTransportResponse> {
    const evalRes = await this.sendCommand('Runtime.evaluate', {
      expression: 'JSON.stringify({ url: location.href, html: document.documentElement ? document.documentElement.outerHTML : "" })',
      returnByValue: true,
    });
    const rawVal = (evalRes.result as { value?: unknown } | undefined)?.value;
    if (typeof rawVal === 'string') {
      try {
        const parsed = JSON.parse(rawVal) as { url?: string; html?: string };
        this.currentUrl = parsed.url || fallbackUrl;
        return { url: this.currentUrl, status: 200, html: parsed.html ?? '' };
      } catch {
        return { url: fallbackUrl, status: 200, html: rawVal };
      }
    }
    return { url: fallbackUrl, status: 200, html: '' };
  }

  async navigate(url: string): Promise<BrowserTransportResponse> {
    await this.ensurePageEnabled();
    await this.sendCommand('Page.navigate', { url });
    this.currentUrl = url;
    return await this.extractHtmlAndUrl(url);
  }

  async submitForm(params: {
    url: string;
    selector: string;
    fields: Record<string, string>;
  }): Promise<BrowserTransportResponse> {
    if (this.currentUrl !== params.url) {
      await this.navigate(params.url);
    }
    await this.sendCommand('Runtime.evaluate', {
      expression: `(() => {
        const form = document.querySelector(${JSON.stringify(params.selector)});
        if (!form) throw new Error('Form selector not found');
        const fields = ${JSON.stringify(params.fields)};
        for (const [k, v] of Object.entries(fields)) {
          const input = form.querySelector('[name="' + CSS.escape(k) + '"], #' + CSS.escape(k));
          if (input && 'value' in input) input.value = String(v);
        }
        if (typeof form.requestSubmit === 'function') form.requestSubmit();
        else if (typeof form.submit === 'function') form.submit();
        return 'submitted';
      })()`,
      returnByValue: true,
    });
    return await this.extractHtmlAndUrl(params.url);
  }

  async click(params: { url: string; selector: string }): Promise<BrowserTransportResponse> {
    if (this.currentUrl !== params.url) {
      await this.navigate(params.url);
    }
    await this.sendCommand('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(params.selector)});
        if (!el) throw new Error('Click selector not found');
        el.click();
        return 'clicked';
      })()`,
      returnByValue: true,
    });
    return await this.extractHtmlAndUrl(params.url);
  }

  async mutateDom(params: {
    url: string;
    selector: string;
    operation: string;
    value?: string;
  }): Promise<BrowserTransportResponse> {
    if (this.currentUrl !== params.url) {
      await this.navigate(params.url);
    }
    await this.sendCommand('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(params.selector)});
        if (!el) throw new Error('DOM mutation selector not found');
        const op = ${JSON.stringify(params.operation)};
        const val = ${JSON.stringify(params.value ?? '')};
        if (op === 'setText') el.textContent = val;
        else if (op === 'setValue' && 'value' in el) el.value = val;
        else el.setAttribute(op, val);
        return 'mutated';
      })()`,
      returnByValue: true,
    });
    return await this.extractHtmlAndUrl(params.url);
  }

  /**
   * Injects password/PII redaction overlay BEFORE `Page.captureScreenshot`, captures PNG,
   * restores styles in `finally`, and returns base64 + SHA-256 digest + masked element count.
   */
  async captureRedactedScreenshot(options?: {
    extraSecretSelectors?: string[];
  }): Promise<RedactedScreenshotResult> {
    await this.ensurePageEnabled();
    const extra = [...this.extraSecretSelectors, ...(options?.extraSecretSelectors ?? [])];
    const maskEval = await this.sendCommand('Runtime.evaluate', {
      expression: buildPreCaptureMaskingScript(extra),
      returnByValue: true,
    });
    const maskedElementsCount = Number((maskEval.result as { value?: unknown } | undefined)?.value ?? 0) || 0;

    try {
      const shot = await this.sendCommand('Page.captureScreenshot', { format: 'png' });
      const pngBase64 = typeof shot.data === 'string' ? shot.data : '';
      const pngSha256 = createHash('sha256').update(Buffer.from(pngBase64, 'base64')).digest('hex');
      return {
        pngBase64,
        pngSha256,
        maskedElementsCount,
        capturedAt: new Date().toISOString(),
      };
    } finally {
      await this.sendCommand('Runtime.evaluate', {
        expression: RESTORE_MASKING_SCRIPT,
        returnByValue: true,
      }).catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    const ws = this.ws;
    this.ws = null;
    this.pageEnabled = false;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error('CdpBrowserTransport closed.'));
    }
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 300);
        ws.addEventListener(
          'close',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
        try {
          ws.close();
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
  }
}

/**
 * Minimal structural interface matching a Playwright `Page` so teams already using Playwright
 * can plug into `PolicyScopedBrowserSession` without pulling Playwright into Agent OS dependencies.
 */
export interface PlaywrightPageLike {
  goto(url: string): Promise<unknown>;
  content(): Promise<string>;
  url(): string;
  fill?(selector: string, value: string): Promise<unknown>;
  click(selector: string): Promise<unknown>;
  evaluate<T = unknown>(fnOrExpr: string): Promise<T>;
  screenshot?(options?: { type?: 'png' }): Promise<Buffer>;
}

export class PlaywrightBrowserTransportAdapter implements BrowserTransport {
  constructor(private readonly page: PlaywrightPageLike) {}

  async navigate(url: string): Promise<BrowserTransportResponse> {
    await this.page.goto(url);
    return { url: this.page.url() || url, status: 200, html: await this.page.content() };
  }

  async submitForm(params: {
    url: string;
    selector: string;
    fields: Record<string, string>;
  }): Promise<BrowserTransportResponse> {
    if (this.page.url() !== params.url) {
      await this.page.goto(params.url);
    }
    if (this.page.fill) {
      for (const [k, v] of Object.entries(params.fields)) {
        await this.page.fill(`${params.selector} [name="${k}"]`, v);
      }
    }
    await this.page.click(`${params.selector} [type="submit"], ${params.selector} button`);
    return { url: this.page.url() || params.url, status: 200, html: await this.page.content() };
  }

  async click(params: { url: string; selector: string }): Promise<BrowserTransportResponse> {
    if (this.page.url() !== params.url) {
      await this.page.goto(params.url);
    }
    await this.page.click(params.selector);
    return { url: this.page.url() || params.url, status: 200, html: await this.page.content() };
  }

  async captureRedactedScreenshot(options?: {
    extraSecretSelectors?: string[];
  }): Promise<RedactedScreenshotResult> {
    const maskedElementsCount = Number(
      await this.page.evaluate(buildPreCaptureMaskingScript(options?.extraSecretSelectors ?? [])),
    ) || 0;
    try {
      const buf = this.page.screenshot ? await this.page.screenshot({ type: 'png' }) : Buffer.alloc(0);
      const pngBase64 = buf.toString('base64');
      const pngSha256 = createHash('sha256').update(buf).digest('hex');
      return {
        pngBase64,
        pngSha256,
        maskedElementsCount,
        capturedAt: new Date().toISOString(),
      };
    } finally {
      await this.page.evaluate(RESTORE_MASKING_SCRIPT).catch(() => undefined);
    }
  }
}
