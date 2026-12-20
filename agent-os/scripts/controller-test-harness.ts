// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Shared harness for the controller driver suite and the Take Over benchmark:
 *  - `startFakeCdpBrowser()` — a REAL loopback HTTP + WebSocket server speaking real CDP JSON-RPC
 *    frames (flat sessions, Target/Page/Fetch/DOM/Input/Runtime). Page scripts sent by the driver
 *    (masking, select) are actually executed against a small DOM shim in a `vm` context, so the
 *    masking count and the select change events are produced by the driver's own code.
 *  - `bootControllerPanel()` — boots the REAL Panel server and transparently pairs the operator
 *    (one-time pairing code from Panel stdout → `POST /api/workbench/operator/pair` → session secret in
 *    the JSON body → `X-Agent-OS-Operator-Session` header with a same-origin `Origin`, exactly like the
 *    Workbench page) when a route answers 403.
 */

import { testPanelPort } from './panel-test-port.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';

// ---------------------------------------------------------------------------
// DOM shim
// ---------------------------------------------------------------------------

export interface FakeElementSpec {
  tag: string;
  id?: string;
  attrs?: Record<string, string>;
  /** `data-*` attributes (camelCase keys, like `HTMLElement.dataset`). */
  dataset?: Record<string, string>;
  box?: { x: number; y: number; width: number; height: number } | null;
  value?: string;
  options?: Array<{ value: string; label?: string; disabled?: boolean }>;
  /** Clicking navigates the main frame to this URL (a link / form submit). */
  clickNavigatesTo?: string;
  /** Rendered text of the element (`innerText` / `textContent`), read by `browser.assert` with a text. */
  text?: string;
  /** Pressing Enter while this element is focused navigates the main frame here (a form submit). */
  enterNavigatesTo?: string;
}

export class FakeElement {
  tagName: string;
  id: string;
  attrs: Record<string, string>;
  dataset: Record<string, string>;
  style = { filter: '', color: '', backgroundColor: '' };
  value: string;
  options: Array<{ value: string; label: string; text: string; disabled: boolean }>;
  disabled = false;
  box: { x: number; y: number; width: number; height: number } | null;
  clickNavigatesTo?: string;
  enterNavigatesTo?: string;
  textContent: string;
  events: string[] = [];
  clicks = 0;
  constructor(spec: FakeElementSpec) {
    this.tagName = spec.tag.toUpperCase();
    this.id = spec.id ?? '';
    this.attrs = { ...(spec.attrs ?? {}) };
    if (spec.id) this.attrs.id = spec.id;
    this.dataset = { ...(spec.dataset ?? {}) };
    this.value = spec.value ?? '';
    this.options = (spec.options ?? []).map((o) => ({ value: o.value, label: o.label ?? o.value, text: o.label ?? o.value, disabled: o.disabled === true }));
    this.box = spec.box === undefined ? { x: 10, y: 10, width: 100, height: 20 } : spec.box;
    if (spec.clickNavigatesTo) this.clickNavigatesTo = spec.clickNavigatesTo;
    if (spec.enterNavigatesTo) this.enterNavigatesTo = spec.enterNavigatesTo;
    this.textContent = spec.text ?? '';
  }
  get innerText(): string {
    return this.textContent;
  }
  getAttr(name: string): string | undefined {
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
      return this.dataset[key];
    }
    return this.attrs[name];
  }
  dispatchEvent(e: { type: string }): boolean {
    this.events.push(e.type);
    return true;
  }
}

const SELECTOR_RE = /^([a-z]+)?(?:#([\w-]+))?(?:\[([\w-]+)(?:(\*?=)"([^"]*)"(\s+i)?)?\])?$/i;

export function matchesSelector(el: FakeElement, selector: string): boolean {
  const m = SELECTOR_RE.exec(selector.trim());
  if (!m || !selector.trim()) throw new SyntaxError(`unsupported selector ${selector}`);
  const [, tag, id, attr, op, val, ci] = m;
  if (tag && el.tagName !== tag.toUpperCase()) return false;
  if (id && el.id !== id) return false;
  if (attr) {
    const v = el.getAttr(attr);
    if (v === undefined) return false;
    if (op) {
      const a = ci ? v.toLowerCase() : v;
      const b = ci ? (val ?? '').toLowerCase() : (val ?? '');
      if (op === '=' ? a !== b : !a.includes(b)) return false;
    }
  }
  return true;
}

class FakeDocument {
  activeElement: FakeElement | null = null;
  constructor(public elements: FakeElement[]) {}
  get documentElement() {
    return { outerHTML: '<html></html>' };
  }
  querySelectorAll(sel: string): FakeElement[] {
    return this.elements.filter((e) => matchesSelector(e, sel));
  }
  querySelector(sel: string): FakeElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
}

// ---------------------------------------------------------------------------
// Fake CDP browser
// ---------------------------------------------------------------------------

export interface FakePageSpec {
  redirectTo?: string;
  errorText?: string;
  /** Delay before the navigation commits (ms). */
  commitDelayMs?: number;
  /** Never commit (until Page.stopLoading, which answers `net::ERR_ABORTED`). */
  hang?: boolean;
  /** Delay between commit and `Page.loadEventFired` (ms). */
  loadDelayMs?: number;
  /** Never fire `Page.loadEventFired`. */
  neverLoad?: boolean;
  elements?: FakeElementSpec[];
  /** In-process subframe documents requested after commit (`Fetch.requestPaused` with a subframe `frameId` on the page session). */
  subframes?: string[];
  /**
   * Out-of-process iframes: the initial document is paused on the PARENT session (frameId = the
   * OOPIF target id, like Chromium); if continued and auto-attach is on, the child is attached
   * (`Target.attachedToTarget` type `iframe`, `waitingForDebugger`) and, once resumed, navigates
   * itself to `navigatesTo` through its OWN session.
   */
  oopifs?: Array<{ url: string; navigatesTo?: string }>;
  /** A dedicated worker is auto-attached (waiting for the debugger) after commit. */
  worker?: boolean;
  /**
   * `window.open` on load: a new page target is created in the opener's browser context
   * (`openerId` unless `noopener`), announced to discovery sockets and via `Page.windowOpen`; it
   * "loads" its URL after `loadAfterMs` unless closed first.
   */
  popup?: { url: string; noopener?: boolean; loadAfterMs?: number };
}

/** A document load observed by the fake browser and how the client decided it. */
export interface FakeFrameLoad {
  kind: 'subframe' | 'oopif-initial' | 'oopif-navigation' | 'page-script' | 'popup';
  url: string;
  /** CDP session the request was paused on (`null` when it was never paused). */
  sessionId: string | null;
  decision: 'continue' | 'fail' | 'unguarded' | 'closed-before-load';
}

interface FakeTarget {
  targetId: string;
  frameId: string;
  type: string;
  openerId: string | null;
  browserContextId: string | null;
  sessionId: string | null;
  socket: WsSocket | null;
  history: string[];
  index: number;
  doc: FakeDocument;
  nodeIds: Map<FakeElement, number>;
  nodes: Map<number, FakeElement>;
  fetchEnabled: boolean;
  pendingNav: { id: number; socket: WsSocket } | null;
  autoAttach: boolean;
  waitingForDebugger: boolean;
  onResume: (() => void) | null;
}

export interface FakeCdpLogEntry {
  t: number;
  method: string;
  sessionId?: string;
  params: Record<string, unknown>;
}

export interface FakeCdpBrowser {
  port: number;
  httpUrl: string;
  browserWsUrl: string;
  pages: Record<string, FakePageSpec>;
  log: FakeCdpLogEntry[];
  httpPaths: string[];
  wsPaths: string[];
  closedTargets: string[];
  disposedContexts: string[];
  /** Fetch domain support (false → Fetch.enable fails like a browser without it). */
  fetchSupported: boolean;
  /** Make the masking `Runtime.evaluate` throw in-page. */
  failMasking: boolean;
  /** Override the ws URL `/json/version` reports (discovery pivot tests). */
  versionWsOverride: string | null;
  /** `Target.setDiscoverTargets` support (false → it fails like a browser without discovery). */
  discoverySupported: boolean;
  /** `Target.setAutoAttach` support (false → it fails like a browser without auto-attach). */
  autoAttachSupported: boolean;
  /** The next N `Target.closeTarget` calls on popups answer `success` but leave the popup open (a close lost by the browser). */
  ignoreNextPopupCloses: number;
  /** Subframe / OOPIF / popup / page-script document loads and the client's decision for each. */
  frameLoads: FakeFrameLoad[];
  /** Page targets created by `window.open` (popups), with their opener. */
  popups: Array<{ targetId: string; openerId: string | null; browserContextId: string | null }>;
  /** Attached OOPIF / worker child sessions. */
  children: Array<{ sessionId: string; targetId: string; type: string; parentSessionId: string; resumed: boolean; fetchEnabled: boolean; autoAttach: boolean; detached: boolean }>;
  targets(): Array<{ targetId: string; url: string; browserContextId: string | null }>;
  target(targetId: string): { url: string; doc: FakeDocument } | null;
  count(method: string): number;
  onCommand(listener: (entry: FakeCdpLogEntry) => void): () => void;
  /** Page JavaScript (not the client) navigates the main frame, e.g. `location.href = url` between actions. */
  pageScriptNavigate(targetId: string, url: string): Promise<Record<string, unknown>>;
  /** A tab the USER opened in their own browser context (never the client's): announced to discovery sockets. */
  openUserTab(url: string, options?: { browserContextId?: string | null; openerId?: string }): string;
  close(): Promise<void>;
}

export async function startFakeCdpBrowser(options: { pages?: Record<string, FakePageSpec> } = {}): Promise<FakeCdpBrowser> {
  const server: Server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  const state = {
    pages: { ...(options.pages ?? {}) } as Record<string, FakePageSpec>,
    log: [] as FakeCdpLogEntry[],
    httpPaths: [] as string[],
    wsPaths: [] as string[],
    closedTargets: [] as string[],
    disposedContexts: [] as string[],
    fetchSupported: true,
    failMasking: false,
    versionWsOverride: null as string | null,
    discoverySupported: true,
    autoAttachSupported: true,
    ignoreNextPopupCloses: 0,
    frameLoads: [] as FakeFrameLoad[],
    popups: [] as Array<{ targetId: string; openerId: string | null; browserContextId: string | null }>,
  };
  const discoverySockets = new Set<WsSocket>();
  const childInfo = new Map<string, { sessionId: string; targetId: string; type: string; parentSessionId: string; resumed: boolean; fetchEnabled: boolean; autoAttach: boolean; detached: boolean; target: FakeTarget }>();
  const targets = new Map<string, FakeTarget>();
  const bySession = new Map<string, FakeTarget>();
  const listeners = new Set<(e: FakeCdpLogEntry) => void>();
  let seq = 0;
  let requestSeq = 0;
  const pausedRequests = new Map<string, (decision: 'continue' | 'fail') => void>();

  const sendJson = (socket: WsSocket, obj: unknown) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(obj));
  };
  const event = (t: FakeTarget, method: string, params: Record<string, unknown>) => {
    if (t.socket && t.sessionId) sendJson(t.socket, { method, params, sessionId: t.sessionId });
  };
  const targetInfo = (t: FakeTarget, url = t.history[t.index] ?? '') => ({
    targetId: t.targetId,
    type: t.type,
    title: '',
    url,
    attached: !!t.sessionId,
    ...(t.openerId ? { openerId: t.openerId } : {}),
    ...(t.browserContextId ? { browserContextId: t.browserContextId } : {}),
  });
  /** Browser-level (no sessionId) event to every connection that enabled target discovery. */
  const broadcast = (method: string, params: Record<string, unknown>) => {
    for (const s of discoverySockets) sendJson(s, { method, params });
  };
  function newTarget(type: string, browserContextId: string | null, openerId: string | null, prefix = 'TGT'): FakeTarget {
    const targetId = `${prefix}${++seq}`;
    return {
      targetId,
      frameId: targetId,
      type,
      openerId,
      browserContextId,
      sessionId: null,
      socket: null,
      history: ['about:blank'],
      index: 0,
      doc: new FakeDocument([]),
      nodeIds: new Map(),
      nodes: new Map(),
      fetchEnabled: false,
      pendingNav: null,
      autoAttach: false,
      waitingForDebugger: false,
      onResume: null,
    };
  }
  /** Pause a Document request on `t`'s session and wait for the client's decision. */
  function pauseDocument(t: FakeTarget, url: string, frameId: string): Promise<'continue' | 'fail'> {
    const requestId = `req-${++requestSeq}`;
    return new Promise<'continue' | 'fail'>((r) => {
      pausedRequests.set(requestId, r);
      event(t, 'Fetch.requestPaused', { requestId, request: { url, method: 'GET' }, frameId, resourceType: 'Document' });
    });
  }

  /** After a main-frame commit: subframes, OOPIFs, workers and popups the page spec declares. */
  function runPageEffects(t: FakeTarget, url: string): void {
    const spec = state.pages[url];
    if (!spec) return;
    for (const sub of spec.subframes ?? []) {
      const frameId = `${t.frameId}.sub${++seq}`;
      if (!t.fetchEnabled) {
        state.frameLoads.push({ kind: 'subframe', url: sub, sessionId: null, decision: 'unguarded' });
        continue;
      }
      void pauseDocument(t, sub, frameId).then((decision) => state.frameLoads.push({ kind: 'subframe', url: sub, sessionId: t.sessionId, decision }));
    }
    for (const o of spec.oopifs ?? []) void loadOopif(t, o);
    if (spec.worker && t.autoAttach && t.sessionId) {
      const w = newTarget('worker', t.browserContextId, null, 'WRK');
      attachChild(t, w);
    }
    if (spec.popup) openPopup(t, spec.popup);
  }

  function attachChild(parent: FakeTarget, child: FakeTarget): void {
    child.sessionId = `SESS${++seq}`;
    child.socket = parent.socket;
    child.waitingForDebugger = true;
    bySession.set(child.sessionId, child);
    childInfo.set(child.sessionId, { sessionId: child.sessionId, targetId: child.targetId, type: child.type, parentSessionId: parent.sessionId!, resumed: false, fetchEnabled: false, autoAttach: false, detached: false, target: child });
    event(parent, 'Target.attachedToTarget', { sessionId: child.sessionId, targetInfo: { ...targetInfo(child, ''), parentId: parent.targetId }, waitingForDebugger: true });
  }

  async function loadOopif(parent: FakeTarget, o: { url: string; navigatesTo?: string }): Promise<void> {
    const child = newTarget('iframe', parent.browserContextId, null, 'OOPIF');
    let decision: FakeFrameLoad['decision'] = 'unguarded';
    if (parent.fetchEnabled) decision = await pauseDocument(parent, o.url, child.frameId);
    state.frameLoads.push({ kind: 'oopif-initial', url: o.url, sessionId: parent.fetchEnabled ? parent.sessionId : null, decision });
    if (decision === 'fail' || !parent.autoAttach || !parent.sessionId) return;
    child.history = [o.url];
    child.onResume = () => {
      if (!o.navigatesTo) return;
      const next = o.navigatesTo;
      if (!child.fetchEnabled) {
        child.history.push(next);
        child.index = child.history.length - 1;
        state.frameLoads.push({ kind: 'oopif-navigation', url: next, sessionId: null, decision: 'unguarded' });
        return;
      }
      void pauseDocument(child, next, child.frameId).then((d) => {
        if (d === 'continue') {
          child.history.push(next);
          child.index = child.history.length - 1;
        }
        state.frameLoads.push({ kind: 'oopif-navigation', url: next, sessionId: child.sessionId, decision: d });
      });
    };
    attachChild(parent, child);
  }

  function openPopup(opener: FakeTarget, p: { url: string; noopener?: boolean; loadAfterMs?: number }): FakeTarget {
    const pop = newTarget('page', opener.browserContextId, p.noopener ? null : opener.targetId, 'POP');
    pop.history = [''];
    targets.set(pop.targetId, pop);
    state.popups.push({ targetId: pop.targetId, openerId: pop.openerId, browserContextId: pop.browserContextId });
    broadcast('Target.targetCreated', { targetInfo: targetInfo(pop, '') });
    event(opener, 'Page.windowOpen', { url: p.url, windowName: '', windowFeatures: [], userGesture: false });
    setTimeout(() => {
      if (!targets.has(pop.targetId)) {
        state.frameLoads.push({ kind: 'popup', url: p.url, sessionId: null, decision: 'closed-before-load' });
        return;
      }
      commit(pop, p.url);
      broadcast('Target.targetInfoChanged', { targetInfo: targetInfo(pop) });
      state.frameLoads.push({ kind: 'popup', url: p.url, sessionId: null, decision: 'unguarded' });
    }, p.loadAfterMs ?? 40);
    return pop;
  }

  function loadDocument(t: FakeTarget, url: string): void {
    const spec = state.pages[url];
    const els = (spec?.elements ?? []).map((e) => new FakeElement(e));
    t.doc = new FakeDocument(els);
    t.nodeIds = new Map();
    t.nodes = new Map();
    els.forEach((el, i) => {
      t.nodeIds.set(el, i + 2);
      t.nodes.set(i + 2, el);
    });
  }

  function commit(t: FakeTarget, url: string): void {
    t.history = t.history.slice(0, t.index + 1);
    t.history.push(url);
    t.index = t.history.length - 1;
    loadDocument(t, url);
  }

  /** Real-browser-like main-frame navigation: Fetch pause per hop, redirects, commit, load. */
  async function navigate(t: FakeTarget, url: string): Promise<Record<string, unknown>> {
    const loaderId = `loader-${++seq}`;
    let current = url;
    for (let hop = 0; hop < 10; hop += 1) {
      if (t.fetchEnabled) {
        const decision = await pauseDocument(t, current, t.frameId);
        if (decision === 'fail') {
          commit(t, 'chrome-error://chromewebdata/');
          return { frameId: t.frameId, loaderId, errorText: 'net::ERR_BLOCKED_BY_CLIENT' };
        }
      }
      const spec = state.pages[current];
      if (spec?.redirectTo) {
        current = spec.redirectTo;
        continue;
      }
      break;
    }
    const spec = state.pages[current] ?? {};
    if (spec.errorText) return { frameId: t.frameId, loaderId, errorText: spec.errorText };
    if (spec.commitDelayMs) await new Promise((r) => setTimeout(r, spec.commitDelayMs));
    event(t, 'Page.frameStartedLoading', { frameId: t.frameId });
    commit(t, current);
    event(t, 'Page.frameNavigated', { frame: { id: t.frameId, url: current, loaderId } });
    runPageEffects(t, current);
    if (!spec.neverLoad) {
      setTimeout(() => event(t, 'Page.loadEventFired', { timestamp: Date.now() / 1000 }), spec.loadDelayMs ?? 5);
    }
    return { frameId: t.frameId, loaderId };
  }

  function nodeFor(t: FakeTarget, nodeId: unknown): FakeElement {
    const el = typeof nodeId === 'number' ? t.nodes.get(nodeId) : undefined;
    if (!el) throw Object.assign(new Error('Could not find node with given id'), { cdpCode: -32000 });
    return el;
  }

  function vmContext(t: FakeTarget): Record<string, unknown> {
    return {
      document: t.doc,
      location: { href: t.history[t.index] },
      Event: class {
        constructor(public type: string) {}
      },
    };
  }

  async function handle(socket: WsSocket, msg: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string }): Promise<Record<string, unknown>> {
    const p = msg.params ?? {};
    const t = msg.sessionId ? bySession.get(msg.sessionId) : undefined;
    if (msg.sessionId && !t) throw Object.assign(new Error('Session with given id not found.'), { cdpCode: -32001 });
    switch (msg.method) {
      case 'Browser.getVersion': {
        return { protocolVersion: '1.3', product: 'FakeChrome/1.0', revision: 'fake', userAgent: 'FakeChrome', jsVersion: '0' };
      }
      case 'Target.createBrowserContext': {
        return { browserContextId: `ctx-${++seq}` };
      }
      case 'Target.createTarget': {
        const nt = newTarget('page', typeof p.browserContextId === 'string' ? p.browserContextId : null, null);
        targets.set(nt.targetId, nt);
        if (discoverySockets.size) broadcast('Target.targetCreated', { targetInfo: targetInfo(nt) });
        return { targetId: nt.targetId };
      }
      case 'Target.attachToTarget': {
        const nt = targets.get(String(p.targetId));
        if (!nt) throw Object.assign(new Error('No target with given id found'), { cdpCode: -32602 });
        nt.sessionId = `SESS${++seq}`;
        nt.socket = socket;
        bySession.set(nt.sessionId, nt);
        return { sessionId: nt.sessionId };
      }
      case 'Target.closeTarget': {
        const nt = targets.get(String(p.targetId));
        if (nt && state.ignoreNextPopupCloses > 0 && state.popups.some((x) => x.targetId === nt.targetId)) {
          state.ignoreNextPopupCloses -= 1;
          return { success: true };
        }
        if (nt) {
          targets.delete(nt.targetId);
          if (nt.sessionId) bySession.delete(nt.sessionId);
          state.closedTargets.push(nt.targetId);
          broadcast('Target.targetDestroyed', { targetId: nt.targetId });
        }
        return { success: !!nt };
      }
      case 'Target.setDiscoverTargets': {
        if (!state.discoverySupported) throw Object.assign(new Error("'Target.setDiscoverTargets' wasn't found"), { cdpCode: -32601 });
        if (msg.sessionId) throw Object.assign(new Error('Only available at the browser target'), { cdpCode: -32000 });
        if (p.discover === true) {
          discoverySockets.add(socket);
          // Like Chromium: announce every existing target (the user's tabs included) right away.
          for (const et of targets.values()) sendJson(socket, { method: 'Target.targetCreated', params: { targetInfo: targetInfo(et) } });
        } else discoverySockets.delete(socket);
        return {};
      }
      case 'Target.setAutoAttach': {
        if (!state.autoAttachSupported) throw Object.assign(new Error("'Target.setAutoAttach' wasn't found"), { cdpCode: -32601 });
        if (t) {
          t.autoAttach = p.autoAttach === true;
          const ci = childInfo.get(t.sessionId ?? '');
          if (ci) ci.autoAttach = t.autoAttach;
        }
        return {};
      }
      case 'Target.getTargets': {
        return { targetInfos: [...targets.values()].map((et) => targetInfo(et)) };
      }
      case 'Target.detachFromTarget': {
        const ci = childInfo.get(String(p.sessionId));
        if (ci) {
          ci.detached = true;
          bySession.delete(ci.sessionId);
          if (t) event(t, 'Target.detachedFromTarget', { sessionId: ci.sessionId, targetId: ci.targetId });
        }
        return {};
      }
      case 'Target.disposeBrowserContext': {
        state.disposedContexts.push(String(p.browserContextId));
        return {};
      }
    }
    if (!t) throw Object.assign(new Error(`'${msg.method}' wasn't found`), { cdpCode: -32601 });
    switch (msg.method) {
      case 'Page.enable':
      case 'DOM.scrollIntoViewIfNeeded':
      case 'Runtime.releaseObject':
        return {};
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: t.frameId, url: t.history[t.index] } } };
      case 'Fetch.enable': {
        if (!state.fetchSupported) throw Object.assign(new Error("'Fetch.enable' wasn't found"), { cdpCode: -32601 });
        t.fetchEnabled = true;
        const ci = childInfo.get(t.sessionId ?? '');
        if (ci) ci.fetchEnabled = true;
        return {};
      }
      case 'Runtime.runIfWaitingForDebugger': {
        const ci = childInfo.get(t.sessionId ?? '');
        if (t.waitingForDebugger) {
          t.waitingForDebugger = false;
          if (ci) ci.resumed = true;
          const resume = t.onResume;
          t.onResume = null;
          if (resume) setTimeout(resume, 1);
        }
        return {};
      }
      case 'Fetch.continueRequest':
      case 'Fetch.failRequest': {
        const r = pausedRequests.get(String(p.requestId));
        pausedRequests.delete(String(p.requestId));
        r?.(msg.method === 'Fetch.failRequest' ? 'fail' : 'continue');
        return {};
      }
      case 'Page.navigate': {
        const url = String(p.url ?? '');
        if (url === 'about:blank') {
          commit(t, 'about:blank');
          return { frameId: t.frameId };
        }
        if (state.pages[url]?.hang) {
          return await new Promise((res) => {
            t.pendingNav = { id: msg.id, socket };
            (t as unknown as { resolveNav: (v: Record<string, unknown>) => void }).resolveNav = res;
          });
        }
        return navigate(t, url);
      }
      case 'Page.stopLoading': {
        const pending = (t as unknown as { resolveNav?: (v: Record<string, unknown>) => void }).resolveNav;
        if (pending) {
          (t as unknown as { resolveNav?: unknown }).resolveNav = undefined;
          t.pendingNav = null;
          pending({ frameId: t.frameId, loaderId: 'aborted', errorText: 'net::ERR_ABORTED' });
        }
        return {};
      }
      case 'Page.getNavigationHistory':
        return { currentIndex: t.index, entries: t.history.map((url, id) => ({ id, url, title: '' })) };
      case 'Runtime.evaluate': {
        const expr = String(p.expression ?? '');
        if (state.failMasking && expr.includes('agentOsPrevFilter')) {
          return { result: { type: 'object', subtype: 'error' }, exceptionDetails: { text: 'Uncaught' } };
        }
        try {
          const value = runInNewContext(expr, vmContext(t), { timeout: 1000 }) as unknown;
          return { result: { type: typeof value, value: JSON.parse(JSON.stringify(value ?? null)) } };
        } catch (err) {
          return { result: { type: 'object', subtype: 'error' }, exceptionDetails: { text: String(err) } };
        }
      }
      case 'DOM.getDocument':
        return { root: { nodeId: 1, nodeName: '#document' } };
      case 'DOM.querySelector': {
        let el: FakeElement | null;
        try {
          el = t.doc.querySelector(String(p.selector ?? ''));
        } catch {
          throw Object.assign(new Error('DOM Error while querying'), { cdpCode: -32000 });
        }
        return { nodeId: el ? (t.nodeIds.get(el) ?? 0) : 0 };
      }
      case 'DOM.getBoxModel': {
        const el = nodeFor(t, p.nodeId);
        if (!el.box) throw Object.assign(new Error('Could not compute box model.'), { cdpCode: -32000 });
        const { x, y, width: w, height: h } = el.box;
        return { model: { content: [x, y, x + w, y, x + w, y + h, x, y + h], width: w, height: h } };
      }
      case 'DOM.focus': {
        t.doc.activeElement = nodeFor(t, p.nodeId);
        return {};
      }
      case 'DOM.resolveNode': {
        nodeFor(t, p.nodeId);
        return { object: { type: 'object', objectId: `obj-${String(p.nodeId)}` } };
      }
      case 'Runtime.callFunctionOn': {
        const nodeId = Number(String(p.objectId ?? '').replace(/^obj-/, ''));
        const el = nodeFor(t, nodeId);
        const fn = runInNewContext(`(${String(p.functionDeclaration)})`, vmContext(t)) as (...a: unknown[]) => unknown;
        const args = (Array.isArray(p.arguments) ? p.arguments : []).map((a) => (a as { value?: unknown }).value);
        const value = fn.apply(el, args);
        return { result: { type: 'object', value: JSON.parse(JSON.stringify(value ?? null)) } };
      }
      case 'Input.dispatchMouseEvent': {
        if (p.type === 'mouseReleased') {
          const x = Number(p.x);
          const y = Number(p.y);
          const el = t.doc.elements.find((e) => e.box && x >= e.box.x && x <= e.box.x + e.box.width && y >= e.box.y && y <= e.box.y + e.box.height);
          if (el) {
            el.clicks += 1;
            if (el.clickNavigatesTo) void navigate(t, el.clickNavigatesTo);
          }
        }
        return {};
      }
      case 'Input.insertText': {
        if (t.doc.activeElement) t.doc.activeElement.value += String(p.text ?? '');
        return {};
      }
      case 'Input.dispatchKeyEvent': {
        if (p.type === 'keyDown' && p.key === 'Enter' && t.doc.activeElement) {
          t.doc.activeElement.events.push('enter');
          if (t.doc.activeElement.enterNavigatesTo) void navigate(t, t.doc.activeElement.enterNavigatesTo);
        }
        return {};
      }
      case 'Page.captureScreenshot': {
        const frame = {
          targetId: t.targetId,
          url: t.history[t.index],
          elements: t.doc.elements.map((e) => ({ id: e.id, tag: e.tagName, masked: e.style.backgroundColor === '#000000' && e.style.color === 'transparent' })),
        };
        return { data: Buffer.from(JSON.stringify(frame)).toString('base64') };
      }
      default:
        throw Object.assign(new Error(`'${msg.method}' wasn't found`), { cdpCode: -32601 });
    }
  }

  server.on('request', (req: IncomingMessage, res) => {
    const path = req.url ?? '/';
    state.httpPaths.push(path);
    const { port } = server.address() as AddressInfo;
    if (path === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'FakeChrome/1.0', webSocketDebuggerUrl: state.versionWsOverride ?? `ws://127.0.0.1:${port}/devtools/browser/fake-browser` }));
      return;
    }
    if (path === '/json/list' || path === '/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 'user-tab', type: 'page', url: 'https://bank.example/account', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/user-tab` }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    const path = req.url ?? '';
    state.wsPaths.push(path);
    if (!path.startsWith('/devtools/browser/')) {
      // A page socket (the user's own tab) — accepted so a misbehaving driver would be observable.
      wss.handleUpgrade(req, socket, head, (ws) => ws.on('message', () => undefined));
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data) => {
        let msg: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
        try {
          msg = JSON.parse(String(data)) as typeof msg;
        } catch {
          return;
        }
        const entry: FakeCdpLogEntry = { t: performance.now(), method: msg.method, params: msg.params ?? {}, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) };
        state.log.push(entry);
        for (const l of listeners) l(entry);
        handle(ws, msg).then(
          (result) => sendJson(ws, { id: msg.id, result, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) }),
          (err: Error & { cdpCode?: number }) => sendJson(ws, { id: msg.id, error: { code: err.cdpCode ?? -32000, message: err.message }, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) }),
        );
      });
      ws.on('close', () => {
        discoverySockets.delete(ws);
        state.log.push({ t: performance.now(), method: '__socket_closed', params: {} });
        for (const l of listeners) l({ t: performance.now(), method: '__socket_closed', params: {} });
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  const api: FakeCdpBrowser = {
    port,
    httpUrl: `http://127.0.0.1:${port}`,
    browserWsUrl: `ws://127.0.0.1:${port}/devtools/browser/fake-browser`,
    get pages() {
      return state.pages;
    },
    set pages(v) {
      state.pages = v;
    },
    log: state.log,
    httpPaths: state.httpPaths,
    wsPaths: state.wsPaths,
    closedTargets: state.closedTargets,
    disposedContexts: state.disposedContexts,
    get fetchSupported() {
      return state.fetchSupported;
    },
    set fetchSupported(v) {
      state.fetchSupported = v;
    },
    get failMasking() {
      return state.failMasking;
    },
    set failMasking(v) {
      state.failMasking = v;
    },
    get versionWsOverride() {
      return state.versionWsOverride;
    },
    set versionWsOverride(v) {
      state.versionWsOverride = v;
    },
    get discoverySupported() {
      return state.discoverySupported;
    },
    set discoverySupported(v) {
      state.discoverySupported = v;
    },
    get autoAttachSupported() {
      return state.autoAttachSupported;
    },
    set autoAttachSupported(v) {
      state.autoAttachSupported = v;
    },
    get ignoreNextPopupCloses() {
      return state.ignoreNextPopupCloses;
    },
    set ignoreNextPopupCloses(v) {
      state.ignoreNextPopupCloses = v;
    },
    frameLoads: state.frameLoads,
    popups: state.popups,
    get children() {
      return [...childInfo.values()].map(({ target: _t, ...rest }) => ({ ...rest }));
    },
    pageScriptNavigate: async (targetId, url) => {
      const t = targets.get(targetId);
      if (!t) throw new Error(`no target ${targetId}`);
      const r = await navigate(t, url);
      state.frameLoads.push({ kind: 'page-script', url, sessionId: t.fetchEnabled ? t.sessionId : null, decision: typeof r.errorText === 'string' ? 'fail' : t.fetchEnabled ? 'continue' : 'unguarded' });
      return r;
    },
    openUserTab: (url, opts = {}) => {
      const ut = newTarget('page', opts.browserContextId === undefined ? 'ctx-user' : opts.browserContextId, opts.openerId ?? null, 'USER');
      ut.history = [url];
      targets.set(ut.targetId, ut);
      broadcast('Target.targetCreated', { targetInfo: targetInfo(ut) });
      return ut.targetId;
    },
    targets: () => [...targets.values()].map((t) => ({ targetId: t.targetId, url: t.history[t.index]!, browserContextId: t.browserContextId })),
    target: (id) => {
      const t = targets.get(id);
      return t ? { url: t.history[t.index]!, doc: t.doc } : null;
    },
    count: (method) => state.log.filter((e) => e.method === method).length,
    onCommand: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    close: async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
  return api;
}

// ---------------------------------------------------------------------------
// Real Panel boot + operator pairing
// ---------------------------------------------------------------------------

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

export interface PanelResponse {
  status: number;
  text: string;
  json: Record<string, unknown>;
  headers?: Record<string, string | string[] | undefined>;
}

export interface ControllerPanel {
  port: number;
  child: ChildProcess;
  stdout: () => string;
  /** JSON request with automatic operator pairing on 403. */
  request(method: string, path: string, body?: unknown): Promise<PanelResponse>;
  /** Low-level request without retry (for timing). */
  raw(method: string, path: string, body?: unknown): Promise<PanelResponse>;
  /** Whether an operator factor was needed and obtained (`session` header / `none`). */
  operatorFactor(): 'session' | 'none';
  /** Pair now (idempotent). Resolves true once the operator factor is held. */
  pair(): Promise<boolean>;
  /**
   * Request WITHOUT the operator factor, as a same-user agent process would send it (it may forge a
   * loopback Host and a same-origin Origin, but never holds the per-boot operator secret).
   */
  unpaired(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<PanelResponse>;
  /** The paired operator session secret (tests only; never print it). Undefined before pairing. */
  operatorSession(): string | undefined;
  /** Unused one-time pairing codes printed by the Panel (newest last). */
  pairCodes(): string[];
  stop(): Promise<void>;
}

function panelHttp(port: number, method: string, path: string, body: unknown, headers: Record<string, string>): Promise<PanelResponse & { setCookie: string[] }> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        agent: false,
        headers: {
          ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // not JSON
          }
          const sc = res.headers['set-cookie'];
          resolveReq({ status: res.statusCode ?? 0, text, json, headers: res.headers, setCookie: Array.isArray(sc) ? sc : sc ? [sc] : [] });
        });
      },
    );
    req.on('error', rejectReq);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export async function bootControllerPanel(options: { port?: number; env: Record<string, string> }): Promise<ControllerPanel> {
  // The Panel keeps the wallet vault and the background-agent database under AGENT_OS_DATA_DIR, which
  // defaults to the repository's agent-os/ folder: a suite must never write (or replace) a developer's
  // real vault there. Default it next to the suite's user-data dir, else to a fresh temp dir.
  const dataDir = options.env.AGENT_OS_DATA_DIR
    ?? (options.env.AGENT_OS_USER_DATA_DIR ? join(options.env.AGENT_OS_USER_DATA_DIR, 'panel-data') : mkdtempSync(join(tmpdir(), 'aos-panel-data-')));
  mkdirSync(dataDir, { recursive: true });
  // `--import tsx` runs the Panel in this child (no tsx supervisor process), so stop() kills the Panel
  // itself and its SQLite handles are closed by the time 'exit' fires (Windows cannot delete open files).
  const child = spawn(process.execPath, ['--import', 'tsx', join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', String(options.port ?? 0)], {
    cwd: REPO_ROOT,
    env: { ...process.env, AGENT_OS_PANEL_NO_OPEN: '1', ...options.env, AGENT_OS_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  child.stdout?.on('data', (c: Buffer) => {
    out += c.toString('utf8');
    if (out.length > 256 * 1024) out = out.slice(-128 * 1024);
  });
  child.stderr?.on('data', (c: Buffer) => {
    out += c.toString('utf8');
    if (out.length > 256 * 1024) out = out.slice(-128 * 1024);
  });

  const port = await testPanelPort(child, () => out, 90_000).catch((err) => {
    child.kill();
    throw err;
  });
  if (options.port && options.port !== port) {
    child.kill();
    throw new Error('Panel did not bind the requested port');
  }
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`Panel exited early (${child.exitCode}): ${out.slice(-2000)}`);
    if (Date.now() > deadline) throw new Error(`Timed out waiting for Panel on ${port}: ${out.slice(-2000)}`);
    try {
      const r = await panelHttp(port, 'GET', '/api/isolation/proxy/status', undefined, {});
      if (r.status === 200 && r.json.active === true) break;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  let operatorSession = '';
  let factor: 'session' | 'none' = 'none';

  // Same-origin requests, exactly like the Workbench page (the operator factor needs a same-origin Origin).
  const origin = `http://127.0.0.1:${port}`;
  const headers = (): Record<string, string> => ({
    Origin: origin,
    ...(operatorSession ? { 'X-Agent-OS-Operator-Session': operatorSession } : {}),
  });

  const pairCodes = (): string[] => [...out.matchAll(/\/workbench\/pair#code=([A-Za-z0-9_~.-]+)/g)].map((m) => m[1]!);
  async function obtainFactor(): Promise<boolean> {
    // One-time pairing code printed by the Panel (`.../workbench/pair#code=<code>`); the pairing POST
    // returns the per-boot operator session secret once, in its JSON body (no cookie is ever set).
    for (const code of pairCodes().reverse()) {
      const r = await panelHttp(port, 'POST', '/api/workbench/operator/pair', { code }, { Origin: origin });
      if (r.status === 200 && typeof r.json.operatorSession === 'string') {
        operatorSession = r.json.operatorSession;
        factor = 'session';
        return true;
      }
    }
    return false;
  }

  const raw = (method: string, path: string, body?: unknown) => panelHttp(port, method, path, body, headers());
  return {
    port,
    child,
    stdout: () => out,
    raw,
    async request(method, path, body) {
      let r = await raw(method, path, body);
      if (r.status === 403 && factor === 'none' && /OPERATOR|PAIR/i.test(String(r.json.code ?? '')) && (await obtainFactor())) {
        r = await raw(method, path, body);
      }
      return r;
    },
    operatorFactor: () => factor,
    async pair() {
      if (factor === 'session') return true;
      const deadlinePair = Date.now() + 20_000;
      while (Date.now() < deadlinePair) {
        if (await obtainFactor()) return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      return false;
    },
    unpaired: (method, path, body, extraHeaders = {}) => {
      // An empty-string value removes the header (e.g. `{ Origin: '' }` sends no Origin at all).
      const h: Record<string, string> = { Origin: origin, ...extraHeaders };
      for (const k of Object.keys(h)) if (h[k] === '') delete h[k];
      return panelHttp(port, method, path, body, h);
    },
    operatorSession: () => operatorSession || undefined,
    pairCodes,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      await new Promise<void>((resExit) => {
        const t = setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL');
          resExit();
        }, 8000);
        child.once('exit', () => {
          clearTimeout(t);
          resExit();
        });
      });
    },
  };
}
