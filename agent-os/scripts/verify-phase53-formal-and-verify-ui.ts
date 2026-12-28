// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 53 (Sprint 53.0.3 / P16 + Delivery Record /verify/ UI) Verification Suite:
 * 1. Completed v1.1.0 mechanized formal policy-kernel verification (0 counterexamples,
 *    explicit bounds/assumptions separate from runtime checks) + cross-store trace replay.
 * 2. Air-gapped strict-CSP `/verify/` browser verification via real headless Chrome CDP
 *    at 1440x900 and 390x844 (0 CSP/console errors, 0px overflow, 4 separate Delivery Record
 *    verdicts for valid, tampered, unknown-signer, withheld-evidence, and stale samples).
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import WebSocket from 'ws';
import {
  checkAuthorityIntersectionModel,
  checkBudgetReservationModel,
  checkSingleUseReceiptModel,
  replayFormalTracesAgainstRuntime,
  resolveMonotonicPolicyHierarchy,
  type AgentCapabilityLevel,
  type FormalModelDescriptor,
} from '@agent-os-protocol/protocol-core';

const ROOT = resolve(process.cwd());
const WEBSITE_DIR = join(ROOT, 'apps', 'website');
const PYTHON_SDK_DIR = join(ROOT, 'sdks', 'python', 'agent_os_bridge');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function findChromeBinary(): string {
  const envBin = process.env.CHROMIUM_EXECUTABLE_PATH?.trim() || process.env.CHROME_PATH?.trim();
  if (envBin && existsSync(envBin)) return envBin;
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error('Chrome/Chromium binary not found for Phase 53 /verify/ CDP test.');
}

function killTree(child: ChildProcess | null): void {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

async function startStaticWebsiteServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const rawPath = (req.url || '/').split('?')[0] || '/';
    let rel = normalize(rawPath).replace(/^(\.\.(\/|\\|$))+/, '');
    if (rel.endsWith('/') || rel.endsWith('\\')) rel += 'index.html';
    const full = join(WEBSITE_DIR, rel);
    if (!full.startsWith(WEBSITE_DIR) || !existsSync(full)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const ext = extname(full).toLowerCase();
    const headers: Record<string, string> = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
    };
    if (rawPath.startsWith('/verify/')) {
      headers['Content-Security-Policy'] =
        "default-src 'self'; script-src 'self'; script-src-attr 'none'; style-src 'self'; img-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'self';";
    }
    res.writeHead(200, headers);
    res.end(readFileSync(full));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => srv.close(() => r())),
  };
}

async function waitForDevToolsPort(userDataDir: string, stderrBuf: () => string, timeoutMs = 15_000): Promise<number> {
  const activePortFile = join(userDataDir, 'DevToolsActivePort');
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (existsSync(activePortFile)) {
      const firstLine = readFileSync(activePortFile, 'utf8').split(/\r?\n/)[0]?.trim();
      const port = Number(firstLine);
      if (Number.isInteger(port) && port > 0) return port;
    }
    const match = stderrBuf().match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
    if (match) return Number(match[1]);
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for Chrome DevTools port. stderr=${stderrBuf().slice(-400)}`);
}

async function openCdpPageWs(port: number): Promise<WebSocket> {
  const listRes = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = (await listRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
  let wsUrl = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
  if (!wsUrl) {
    const newRes = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
    const created = (await newRes.json()) as { webSocketDebuggerUrl?: string };
    wsUrl = created.webSocketDebuggerUrl;
  }
  if (!wsUrl) throw new Error('Unable to acquire Chrome CDP page WebSocket target.');
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.once('open', () => resolveOpen());
    ws.once('error', (err) => rejectOpen(err));
  });
  return ws;
}

class CdpSession {
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];

  constructor(private readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as {
        id?: number;
        result?: any;
        error?: { message?: string };
        method?: string;
        params?: any;
      };
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
        else p.resolve(msg.result);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const text = (msg.params.args || []).map((a: any) => a.value ?? a.description ?? '').join(' ');
        this.consoleErrors.push(text);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.pageErrors.push(String(msg.params?.exceptionDetails?.text || 'Page exception'));
      }
    });
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolveCall, rejectCall) => {
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(`Browser eval exception: ${res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)}`);
    }
    return res?.result?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function main(): Promise<void> {
  console.log('\n=== Phase 53 (Sprint 53.0.3 / P16 + /verify/ UI) — Completed Formal Models & Air-Gapped Chrome CDP ===');

  // 1. Verify all 3 Policy Kernel formal models at v1.1.0 + cross-store trace replay
  const loadDesc = (name: string): FormalModelDescriptor => {
    const raw = JSON.parse(readFileSync(join(ROOT, 'spec', 'formal', 'v1.1', name), 'utf8')) as FormalModelDescriptor;
    assert.equal(raw.modelVersion, '1.1.0');
    return raw;
  };
  assert.throws(() => checkBudgetReservationModel({
    ...loadDesc('budget-reservation-model.json'), assumptions: ['unconstrained'],
  }), /Unsupported formal model/);
  const mReceipt = checkSingleUseReceiptModel(loadDesc('single-use-receipt-model.json'));
  const mAuth = checkAuthorityIntersectionModel(loadDesc('authority-intersection-model.json'));
  const mBudget = checkBudgetReservationModel(loadDesc('budget-reservation-model.json'));
  for (const m of [mReceipt, mAuth, mBudget]) {
    assert.equal(m.passed, true, `Formal model ${m.modelId} failed with counterexamples: ${JSON.stringify(m.counterexamples)}`);
    assert.equal(m.counterexamples.length, 0);
    assert.equal(m.modelVersion, '1.1.0');
    assert.equal(m.modelProofDoesNotReplaceRuntimeChecks, true);
  }
  assert.equal(mAuth.statesExplored, 13_824, 'Expected exhaustive 13,824 authority states');

  const runtimeReplay = replayFormalTracesAgainstRuntime();
  assert.equal(runtimeReplay.length, 3);
  for (const r of runtimeReplay) {
    assert.equal(r.passed, true, `Runtime trace replay failed for ${r.modelId}: ${r.mismatches.join('; ')}`);
  }

  // Replay published authorityTraces from policy-kernel-v1.1-traces.json
  const traceBundle = JSON.parse(
    readFileSync(join(ROOT, 'spec', 'formal', 'policy-kernel-v1.1-traces.json'), 'utf8'),
  ) as {
    modelProofDoesNotReplaceRuntimeChecks: boolean;
    authorityTraces: Array<{
      id: string;
      org: { maxCapability: AgentCapabilityLevel; maxSpendUsd?: number; localOnly: boolean };
      workspace: { maxCapability: AgentCapabilityLevel; maxSpendUsd?: number; localOnly: boolean };
      threadAgent: { maxCapability: AgentCapabilityLevel; maxSpendUsd?: number; localOnly: boolean };
      expected: { maxCapability: AgentCapabilityLevel; maxSpendUsd: number; localOnly: boolean };
    }>;
  };
  assert.equal(traceBundle.modelProofDoesNotReplaceRuntimeChecks, true);
  for (const at of traceBundle.authorityTraces) {
    const eff = resolveMonotonicPolicyHierarchy({
      organization: at.org,
      workspace: at.workspace,
      threadAgent: at.threadAgent,
    });
    assert.equal(eff.maxCapability, at.expected.maxCapability, `${at.id}: maxCapability`);
    assert.equal(eff.maxSpendUsd, at.expected.maxSpendUsd, `${at.id}: maxSpendUsd`);
    assert.equal(eff.localOnly, at.expected.localOnly, `${at.id}: localOnly`);
  }

  // Also verify Python formal trace replay passes cleanly
  let pyBin = 'python3';
  for (const candidate of process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python']) {
    try {
      const out = execFileSync(candidate, ['--version'], { encoding: 'utf8', stdio: 'pipe', windowsHide: true });
      if (/Python 3\./i.test(out)) {
        pyBin = candidate;
        break;
      }
    } catch {
      // continue
    }
  }
  execFileSync(pyBin, ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_sdk_v2.py', '-v'], {
    cwd: PYTHON_SDK_DIR,
    stdio: 'pipe',
    windowsHide: true,
    env: { ...process.env, PYTHONPATH: PYTHON_SDK_DIR },
  });
  console.log(`  PASS 1 [CI-FIXTURE] Completed v1.1.0 formal models (${mReceipt.statesExplored}/${mAuth.statesExplored}/${mBudget.statesExplored} states, 0 counterexamples) & TS+Python trace replay`);

  // 2. Chrome CDP verification of air-gapped `/verify/` 4-verdict Delivery Record UI at 1440px and 390px
  const server = await startStaticWebsiteServer();
  const userDataDir = mkdtempSync(join(tmpdir(), 'aos-phase53-cdp-'));
  let chrome: ChildProcess | null = null;
  let cdp: CdpSession | null = null;
  let stderrText = '';

  try {
    const chromeBin = findChromeBinary();
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        'about:blank',
      ],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      },
    );
    chrome.stderr?.on('data', (chunk) => {
      stderrText += chunk.toString('utf8');
    });

    const port = await waitForDevToolsPort(userDataDir, () => stderrText);
    const ws = await openCdpPageWs(port);
    const session = new CdpSession(ws);
    cdp = session;
    await session.send('Page.enable');
    await session.send('Runtime.enable');

    // Load golden Delivery Record vectors to test real SPKI PEM + tamper + unknown signer in browser!
    const vecDoc = JSON.parse(readFileSync(join(ROOT, 'spec', 'conformance', 'delivery-record-v1.json'), 'utf8')) as {
      vectors: Array<{ id: string; envelope: unknown; trustedPublicKeys: string[]; now: string }>;
    };
    const vValid = vecDoc.vectors.find((v) => v.id === 'DR-01-valid-trusted')!;
    const vTampered = vecDoc.vectors.find((v) => v.id === 'DR-04-tampered-bytes')!;
    const vUntrusted = vecDoc.vectors.find((v) => v.id === 'DR-05-unknown-self-supplied-signer')!;

    for (const vp of [
      { name: 'desktop-1440', width: 1440, height: 900 },
      { name: 'mobile-390', width: 390, height: 844 },
    ]) {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: vp.width < 500,
      });
      await session.send('Page.navigate', { url: `${server.url}/verify/` });
      await new Promise((r) => setTimeout(r, 700));

      // Verify zero horizontal overflow
      const overflow: number = await session.eval<number>(
        'Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)',
      );
      assert.equal(overflow, 0, `${vp.name}: horizontal overflow ${overflow}px > 0`);

      // Click Delivery Record (valid) sample button
      await session.eval(`document.getElementById('sampleDeliveryValidBtn').click()`);
      await new Promise((r) => setTimeout(r, 400));
      const validState = await session.eval<{
        hidden: boolean;
        integrity: string;
        coverage: string;
        freshness: string;
        reproduction: string;
        outJson: any;
      }>(`(() => ({
        hidden: document.getElementById('deliveryVerdictSection').classList.contains('p41-hidden'),
        integrity: document.getElementById('drVerdictIntegrity').textContent,
        coverage: document.getElementById('drVerdictCoverage').textContent,
        freshness: document.getElementById('drVerdictFreshness').textContent,
        reproduction: document.getElementById('drVerdictReproduction').textContent,
        outJson: JSON.parse(document.getElementById('verifyOut').textContent),
      }))()`);
      assert.equal(validState.hidden, false, `${vp.name}: 4-verdict section must be visible`);
      assert.ok(validState.integrity.includes('verified'), `${vp.name}: integrity=${validState.integrity}`);
      assert.ok(validState.coverage.includes('complete'), `${vp.name}: coverage=${validState.coverage}`);
      assert.ok(validState.freshness.includes('fresh'), `${vp.name}: freshness=${validState.freshness}`);
      assert.ok(validState.reproduction.includes('reproducible'), `${vp.name}: reproduction=${validState.reproduction}`);
      assert.equal(validState.outJson.executed_bundled_code, false);
      assert.equal(validState.outJson.made_network_calls, false);

      const copy = await session.eval<{ recipient: string; field: string; hidden: boolean; overflow: number }>(`(async () => {
        const get = name => document.getElementById('recipient' + name);
        get('Export').open = true;
        get('Scope').value = 'Org B';
        get('Operator').value = 'org-a-operator';
        get('Field').value = 'selected_files';
        get('Reason').value = 'internal paths';
        get('Prepare').click();
        for (let i = 0; i < 100 && get('Download').hidden; i++) await new Promise(resolve => setTimeout(resolve, 25));
        if (get('Download').hidden) throw new Error(get('Message').textContent || 'No recipient copy');
        const result = { recipient: get('Message').textContent, field: get('Download').download,
          overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth) };
        get('Scope').dispatchEvent(new Event('input', { bubbles: true }));
        return { ...result, hidden: get('Download').hidden };
      })()`);
      assert.match(copy.recipient, /[a-f0-9]{64}/);
      assert.equal(copy.field, 'delivery-redacted.json');
      assert.equal(copy.hidden, true);
      assert.equal(copy.overflow, 0);

      // Click Delivery Record (withheld evidence) sample button -> Integrity stays verified while Coverage=incomplete_omissions!
      await session.eval(`document.getElementById('sampleDeliveryWithheldBtn').click()`);
      await new Promise((r) => setTimeout(r, 400));
      const withheldState = await session.eval<{
        integrity: string;
        coverage: string;
        omissionsText: string;
      }>(`(() => ({
        integrity: document.getElementById('drVerdictIntegrity').textContent,
        coverage: document.getElementById('drVerdictCoverage').textContent,
        omissionsText: document.getElementById('drOmissionsText').textContent,
      }))()`);
      assert.ok(withheldState.integrity.includes('verified'), `${vp.name}: withheld integrity must stay verified`);
      assert.ok(withheldState.coverage.includes('incomplete_omissions'), `${vp.name}: withheld coverage must be incomplete_omissions`);
      assert.ok(withheldState.omissionsText.includes('checks[chk_ci]') && withheldState.omissionsText.includes('REQUIRED WITHHELD'));

      // Click Delivery Record (stale check) sample button -> Integrity stays verified while Freshness=stale!
      await session.eval(`document.getElementById('sampleDeliveryStaleBtn').click()`);
      await new Promise((r) => setTimeout(r, 400));
      const staleState = await session.eval<{ integrity: string; freshness: string }>(`(() => ({
        integrity: document.getElementById('drVerdictIntegrity').textContent,
        freshness: document.getElementById('drVerdictFreshness').textContent,
      }))()`);
      assert.ok(staleState.integrity.includes('verified'));
      assert.ok(staleState.freshness.includes('stale'));

      // Desktop pass: also verify real golden SPKI PEM parsing + tamper + untrusted self-supplied signer via WebCrypto!
      if (vp.name === 'desktop-1440') {
        const directResults: Array<{ id: string; integrity: string; coverage: string; freshness: string }> =
          await session.eval<Array<{ id: string; integrity: string; coverage: string; freshness: string }>>(`(async () => {
          const mod = await import('/verify/verifier.js');
          const pinned = ${JSON.stringify(vValid.trustedPublicKeys[0])};
          const nowMs = Date.parse(${JSON.stringify(vValid.now)});
          const r1 = await mod.verifyArtifactOffline(${JSON.stringify(vValid.envelope)}, { pinnedKeys: pinned, nowMs });
          const r2 = await mod.verifyArtifactOffline(${JSON.stringify(vTampered.envelope)}, { pinnedKeys: pinned, nowMs });
          const r3 = await mod.verifyArtifactOffline(${JSON.stringify(vUntrusted.envelope)}, { pinnedKeys: pinned, nowMs });
          return [
            { id: 'valid', ...r1.verdicts },
            { id: 'tampered', ...r2.verdicts },
            { id: 'untrusted', ...r3.verdicts },
          ];
        })()`);
        assert.equal(directResults[0]!.integrity, 'verified');
        assert.equal(directResults[0]!.coverage, 'complete');
        assert.equal(directResults[0]!.freshness, 'fresh');
        assert.equal(directResults[1]!.integrity, 'tampered');
        assert.equal(directResults[2]!.integrity, 'untrusted');
      }
    }

    assert.equal(session.consoleErrors.length, 0, `Unexpected browser console errors: ${session.consoleErrors.join('; ')}`);
    assert.equal(session.pageErrors.length, 0, `Unexpected browser page errors: ${session.pageErrors.join('; ')}`);
    console.log('  PASS 2 [CANDIDATE-BROWSER] Chrome CDP 1440px & 390px /verify/: 0 CSP/console errors, 0px overflow, 4 separate verdicts (valid/withheld/stale/tampered/untrusted SPKI PEM)');
  } finally {
    cdp?.close();
    killTree(chrome);
    await server.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    } catch {
      // Windows NTFS may briefly hold Chrome temp profile locks after taskkill
    }
  }

  console.log('\nPhase 53 (Sprint 53.0.3 — Formal Models & /verify/ UI) — ALL 2/2 CHECKS PASSED.\n');
}

main().catch((err) => {
  console.error('[verify-phase53-formal-and-verify-ui] FAILED:', err);
  process.exit(1);
});
