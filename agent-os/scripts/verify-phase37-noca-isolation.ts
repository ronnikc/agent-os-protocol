// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.3.0 PR 3 of 3 integrated verification (`verify-phase37-noca-isolation`):
 *   1. Live Panel HTTP `/api/isolation/*` & `/api/controllers/*` routes:
 *      - Foreign Host/Origin 403, hosted surface 403 ISOLATION_HOSTED_DENIED, malformed JSON 400
 *      - Proxy status & env-check
 *      - Session start, R-23 paginated listing, allowlist enforcement, receipt-gated delete,
 *        replay refusal, keyboard/pointer takeover (< 100ms), fresh-grant handback,
 *        idempotent kill, redacted read-only audit replay + delete
 *   2. Compiled `dist/workbench-ui/` includes LiveViewport (`Ctrl+Shift+T`, `aria-live`,
 *      `Emergency Kill`) with zero CDN links and zero inline `<script>` tags
 *   3. Symmetrical `139 × 139 × 30` catalog audit with zero drift and zero violations
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CredentialIsolatingProxy } from '@agent-os/local-sandbox';
import { UnifiedTargetControllerManager, buildControllerActionTerms } from '@agent-os/browser-tools';
import { auditAgentRoster, signDecisionReceiptEd25519 } from '@agent-os-protocol/protocol-core';
import {
  ISOLATION_HOSTED_DENIED_CODE,
  handleIsolationRoutes,
} from './panel-routes/isolation-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

function sendJson(res: ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function matchRoute(path: string, pattern: string): Record<string, string> | null {
  const keys: string[] = [];
  const regexStr = pattern.replace(/:([A-Za-z0-9_]+)/g, (_, k: string) => {
    keys.push(k);
    return '([^/]+)';
  });
  const m = new RegExp(`^${regexStr}$`).exec(path);
  if (!m) return null;
  const out: Record<string, string> = {};
  keys.forEach((k, i) => {
    out[k] = m[i + 1];
  });
  return out;
}

async function parseBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  const raw = Buffer.concat(chunks).toString('utf8');
  return (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
}

async function api(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string; json: Record<string, unknown> }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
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
            // non-JSON
          }
          resolveReq({ status: res.statusCode ?? 0, text, json });
        });
      },
    );
    req.on('error', rejectReq);
    if (body !== undefined) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

async function main(): Promise<void> {
  console.log('verify-phase37-noca-isolation — Sprint 37.3.0 PR 3 of 3 integrated verification\n');
  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-noca-iso-'));
  const kp = generateKeyPairSync('ed25519');
  const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  let surface: 'local' | 'hosted' = 'local';
  const proxy = new CredentialIsolatingProxy();
  const controllers = new UnifiedTargetControllerManager({
    stateDir: join(tmpDir, 'isolation'),
    getTrustedSignerKeys: () => [pubPem],
    computerDriver: async (req) => ({ ok: true, summary: `ok:${req.targetApp}:${req.action}` }),
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const ctx: PanelRouteContext = {
      req,
      res,
      url,
      path: url.pathname,
      method: req.method ?? 'GET',
      parseBody,
      sendJson,
      broadcastWs: () => {},
      matchRoute,
      isAllowedLocalMutation: (r) => {
        const host = String(r.headers.host ?? '');
        const origin = r.headers.origin;
        if (!/^127\.0\.0\.1(?::\d+)?$|^localhost(?::\d+)?$/i.test(host)) return false;
        if (origin && !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin)) return false;
        return true;
      },
    };
    const handled = await handleIsolationRoutes(ctx, {
      getSurface: () => surface,
      getTrustedSignerKeys: () => [pubPem],
      proxy,
      controllers,
    });
    if (!handled) sendJson(res, { error: 'not found' }, 404);
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;

  try {
    await check('Live /api/isolation/* & /api/controllers/* enforce loopback guard, hosted denial, malformed JSON 400, R-23 pagination, receipt gate, takeover, handback, kill & audit replay', async () => {
      // Foreign Host -> 403
      const badHost = await api(port, 'GET', '/api/isolation/proxy/status', undefined, { Host: 'evil.example.com' });
      assert.equal(badHost.status, 403);

      // Hosted surface -> 403 ISOLATION_HOSTED_DENIED
      surface = 'hosted';
      const hosted = await api(port, 'GET', '/api/isolation/proxy/status');
      assert.equal(hosted.status, 403);
      assert.equal(hosted.json.code, ISOLATION_HOSTED_DENIED_CODE);
      surface = 'local';

      // Proxy status & env check
      const status = await api(port, 'GET', '/api/isolation/proxy/status');
      assert.equal(status.status, 200);
      assert.equal(status.json.trustedSignerConfigured, true);

      const cleanEnv = await api(port, 'POST', '/api/isolation/proxy/check-env', {});
      assert.equal(cleanEnv.status, 200);
      assert.equal(cleanEnv.json.clean, true);

      const dirtyEnv = await api(port, 'POST', '/api/isolation/proxy/check-env', {
        env: { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-leaked1234567890' },
      });
      assert.equal(dirtyEnv.status, 403);
      assert.equal(dirtyEnv.text.includes('sk-leaked1234567890'), false, 'never echo secret values');

      // Malformed JSON -> 400
      const badJson = await api(port, 'POST', '/api/controllers/session/start', '{bad json');
      assert.equal(badJson.status, 400);

      // Start session
      const started = await api(port, 'POST', '/api/controllers/session/start', {
        controllers: ['computer', 'browser', 'terminal'],
        mode: 'native',
        appAllowlist: ['VSCode'],
        allowedOrigins: ['https://example.org'],
        targetBackend: 'local-os-sandbox',
      });
      assert.equal(started.status, 201, started.text);
      const session = started.json.session as { sessionId: string; grantSeq: number };
      const initialGrantId = started.json.initialGrantId as string;

      // R-23 list
      const list = await api(port, 'GET', '/api/controllers/sessions?page=1&page_size=10');
      assert.equal(list.status, 200);
      assert.ok(Array.isArray(list.json.data) && list.json.total === 1);

      // Non-allowlisted app refused
      const badApp = await api(port, 'POST', `/api/controllers/session/${session.sessionId}/action`, {
        controller: 'computer',
        action: 'inspect_tree',
        targetApp: 'Keychain',
        grantId: initialGrantId,
      });
      assert.equal(badApp.status, 403);
      assert.equal(badApp.json.code, 'COMPUTER_APP_NOT_ALLOWLISTED');

      // Destructive action without receipt refused
      const noRcpt = await api(port, 'POST', `/api/controllers/session/${session.sessionId}/action`, {
        controller: 'computer',
        action: 'delete',
        targetApp: 'VSCode',
        grantId: initialGrantId,
      });
      assert.equal(noRcpt.status, 403);
      assert.equal(noRcpt.json.code, 'COMPUTER_MUTATION_RECEIPT_REQUIRED');

      // Destructive action with trusted receipt succeeds
      const { termsDigest } = buildControllerActionTerms({
        sessionId: session.sessionId,
        controller: 'computer',
        action: 'delete',
        grantSeq: session.grantSeq,
        targetSummary: 'VSCode:delete',
      });
      const receipt = signDecisionReceiptEd25519(
        {
          version: 1,
          request_id: 'rcpt-http-1',
          lobby_id: 'local',
          decision: 'approved',
          agent_id: 'agent-1',
          terms_digest: termsDigest,
          decided_by: 'operator',
          decided_at: new Date().toISOString(),
        },
        { privateKey: privPem, publicKey: pubPem, signerId: 'owner' },
      );
      const okDel = await api(port, 'POST', `/api/controllers/session/${session.sessionId}/action`, {
        controller: 'computer',
        action: 'delete',
        targetApp: 'VSCode',
        grantId: initialGrantId,
        decisionReceipt: receipt,
      });
      assert.equal(okDel.status, 200, okDel.text);

      // Takeover & handback
      const to = await api(port, 'POST', `/api/controllers/session/${session.sessionId}/takeover`, {
        operatorId: 'owner',
        inputSource: 'keyboard',
      });
      assert.equal(to.status, 200);
      assert.ok((to.json.takeoverLatencyMs as number) < 100);

      const oldHandback = await api(port, 'POST', `/api/controllers/session/${session.sessionId}/handback`, {
        operatorId: 'owner',
        freshGrantId: initialGrantId,
      });
      assert.equal(oldHandback.status, 403);

      const newHandback = await api(port, 'POST', `/api/controllers/session/${session.sessionId}/handback`, {
        operatorId: 'owner',
        freshGrantId: 'fresh-http-grant-2',
      });
      assert.equal(newHandback.status, 200);

      // Idempotent kill
      const k1 = await api(port, 'POST', `/api/controllers/session/${session.sessionId}/kill`, { inputSource: 'pointer' });
      assert.equal(k1.status, 200);
      assert.equal(k1.json.alreadyKilled, false);
      assert.equal(k1.json.localTerminated, true);
      const k2 = await api(port, 'POST', `/api/controllers/session/${session.sessionId}/kill`, { inputSource: 'keyboard' });
      assert.equal(k2.status, 200);
      assert.equal(k2.json.alreadyKilled, true);

      // Read-only audit replay + delete
      const audit = await api(port, 'GET', `/api/controllers/session/${session.sessionId}/audit?page=1&page_size=20`);
      assert.equal(audit.status, 200);
      assert.ok(Array.isArray(audit.json.data) && (audit.json.total as number) >= 4);
      assert.equal(audit.json.screenshotsEnabled, false);

      const delAud = await api(port, 'DELETE', `/api/controllers/session/${session.sessionId}/audit`);
      assert.equal(delAud.status, 200);
      assert.ok((delAud.json.deleted as number) >= 4);
    });

    await check('Compiled dist/workbench-ui/ includes LiveViewport with Ctrl+Shift+T, aria-live, Emergency Kill, zero CDN links, and zero inline scripts', () => {
      const distDir = join(REPO_ROOT, 'dist', 'workbench-ui');
      assert.ok(existsSync(join(distDir, 'index.html')), 'dist/workbench-ui/index.html missing — run npm run build-workbench-ui');
      const indexHtml = readFileSync(join(distDir, 'index.html'), 'utf8');
      assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false, 'index.html must not contain inline <script>');
      assert.equal(/https?:\/\/(?:cdn\.|fonts\.googleapis\.com|unpkg\.com|jsdelivr\.net)/i.test(indexHtml), false, 'index.html must not load CDNs');

      const assetsDir = join(distDir, 'assets');
      const jsFiles = readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
      const jsText = jsFiles.map((f) => readFileSync(join(assetsDir, f), 'utf8')).join('\n');
      assert.ok(jsText.includes('Ctrl+Shift+T'), 'Compiled bundle must include Ctrl+Shift+T shortcut');
      assert.ok(jsText.includes('Emergency Kill'), 'Compiled bundle must include Emergency Kill control');
      assert.ok(jsText.includes('aria-live'), 'Compiled bundle must include aria-live announcements');
      assert.ok(jsText.includes('/api/isolation/proxy/status'), 'Compiled bundle must call /api/isolation/proxy/status');
    });

    await check('Symmetrical 139×139×30 catalog audit passes with zero drift and zero overlap violations', () => {
      const audit = auditAgentRoster({ rootDir: REPO_ROOT });
      assert.equal(audit.violations.length, 0, `Roster violations: ${JSON.stringify(audit.violations)}`);
      assert.equal(audit.agentCount, 139, `Expected 139 agents, got ${audit.agentCount}`);
      assert.equal(audit.skillCount, 139, `Expected 139 skills, got ${audit.skillCount}`);

      const presets = JSON.parse(readFileSync(join(REPO_ROOT, 'agent-os-panel', 'presets.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(Object.keys(presets).length, 30, `Expected 30 presets, got ${Object.keys(presets).length}`);
      assert.ok(presets['noca-isolated-computer-use-squad'], 'Missing noca-isolated-computer-use-squad preset');

      const syncOut = execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'sync-roster-catalog.mjs'), '--check'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.ok(syncOut.includes('0 drift'), `Catalog drift detected: ${syncOut}`);
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await proxy.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nverify-phase37-noca-isolation: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('verify-phase37-noca-isolation crashed:', err);
  process.exit(1);
});
