// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 PR 4 of 4 integrated verification (`verify-phase37-feast-and-swarms`).
 *
 *   1. BOOTS THE REAL LOCAL PANEL (`agent-os/scripts/agent-os-panel-server.ts`) on an ephemeral
 *      loopback port with isolated temp AGENT_OS_USER_DATA_DIR & AGENT_OS_ACTIVE_WORKSPACE_DIR
 *      (ZERO fake router!). Verifies every `/api/feast/*`, `/api/loop/red-blue/*`,
 *      `/api/providers/xai/models`, and `/api/v1/agent-lobby/lobbies/:id/watercooler` endpoint over
 *      real HTTP, including strict validation, R-23 pagination, ACL revocation, workspace pinning,
 *      offline Grok curated fallback, and cross-origin 403 refusals.
 *   2. Hosted surface guard: invokes `handleFeastRoutes` directly with `getSurface: () => 'hosted'`
 *      and a `parseBody` spy that throws if called, confirming `403 FEAST_HOSTED_DENIED` on EVERY
 *      route strictly BEFORE reading the body or touching runtime state.
 *   3. Compiled `dist/workbench-ui/` bundle check: includes `SwarmFeast` markers
 *      (`/api/feast/topology`, `/api/providers/xai/models`, `aria-live`, `Pause Stream`, `grok-4`),
 *      zero CDN links, and zero inline `<script>` tags.
 *   4. Symmetrical `141 × 141 × 31` catalog audit (`auditAgentRoster` zero violations, `presets.json`
 *      count 31 incl. `frontier-local-agent-feast-squad`, `sync-roster-catalog.mjs --check` → 0 drift).
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { auditAgentRoster } from '@agent-os-protocol/protocol-core';
import {
  FEAST_HOSTED_DENIED_CODE,
  FEAST_LOOPBACK_REQUIRED_CODE,
  FEAST_WORKSPACE_PINNED_CODE,
  createDefaultFeastRuntime,
  handleFeastRoutes,
} from './panel-routes/feast-routes.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const NODE = process.execPath;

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

interface ApiResponse {
  status: number;
  text: string;
  json: Record<string, unknown>;
}

function getFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => rej(new Error('Failed to bind ephemeral port')));
        return;
      }
      srv.close(() => res(addr.port));
    });
  });
}

function api(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<ApiResponse> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) }
            : {}),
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
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function bootPanel(port: number, env: Record<string, string>): ChildProcess {
  const tsxCli = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  return spawn(
    NODE,
    [tsxCli, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', String(port)],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, AGENT_OS_PANEL_NO_OPEN: '1', XAI_API_KEY: '', ...env },
      stdio: 'ignore',
      windowsHide: true,
    },
  );
}

async function waitForPanel(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Panel server exited early with code ${child.exitCode}`);
    try {
      const res = await api(port, 'GET', '/api/workbench/capabilities');
      if (res.status === 200) {
        const topo = await api(port, 'GET', '/api/feast/topology');
        if (topo.status === 200 && topo.json.ok === true) return;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for Panel server on port ${port}`);
}

async function stopPanel(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resExit) => {
    const t = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resExit();
    }, 8_000);
    child.once('exit', () => {
      clearTimeout(t);
      resExit();
    });
  });
}

function matchRoute(pattern: string, path: string): Record<string, string> | null {
  const pParts = pattern.split('/');
  const pathParts = path.split('/');
  if (pParts.length !== pathParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pParts.length; i += 1) {
    if (pParts[i].startsWith(':')) {
      params[pParts[i].slice(1)] = decodeURIComponent(pathParts[i]);
    } else if (pParts[i] !== pathParts[i]) {
      return null;
    }
  }
  return params;
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-feast-and-swarms — Sprint 37.4.0 PR 4 (real Panel HTTP)\n');

  const tmpDir = mkdtempSync(join(tmpdir(), 'aos-feast-panel-'));
  const userDataDir = join(tmpDir, 'user-data');
  const workspaceDir = join(tmpDir, 'workspace');
  const otherDir = join(tmpDir, 'other-ws');
  const port = await getFreePort();
  let panel: ChildProcess | null = null;

  try {
    panel = bootPanel(port, {
      AGENT_OS_USER_DATA_DIR: userDataDir,
      AGENT_OS_ACTIVE_WORKSPACE_DIR: workspaceDir,
    });
    await waitForPanel(port, panel);

    await check('GET /api/feast/topology returns R-23 pagination and seeded xAI Grok frontier node', async () => {
      const r = await api(port, 'GET', '/api/feast/topology?page=1&page_size=10');
      assert.equal(r.status, 200);
      assert.equal(r.json.ok, true);
      assert.ok(Array.isArray(r.json.data), 'R-23 data[] required');
      assert.equal(typeof r.json.total, 'number');
      assert.equal(r.json.page, 1);
      assert.equal(r.json.page_size, 10);
      const machines = r.json.machines as Array<{ providerId: string }>;
      assert.ok(machines.some((m) => m.providerId === 'xai-compatible'), 'topology must include xai-compatible');
      assert.equal(typeof r.json.distillationPairsCaptured, 'number');
    });

    await check('GET/POST /api/feast/routing-policy enforces required fields & independent permission flags', async () => {
      const bad = await api(port, 'POST', '/api/feast/routing-policy', { workspaceId: workspaceDir });
      assert.equal(bad.status, 400);
      assert.equal(bad.json.code, 'FEAST_INVALID_REQUEST');

      const saved = await api(port, 'POST', '/api/feast/routing-policy', {
        workspaceId: workspaceDir,
        localPrimaryRoles: ['backend', 'test'],
        frontierTeacherRoles: ['security'],
        escalateAfterRetries: 2,
        permittedDestinations: ['xai-compatible'],
        dataPolicyId: 'dp-1',
        costPolicyId: 'cp-1',
        remainingBudgetUsd: 5,
        allowFrontierReview: true,
        allowFrontierTrainingReuse: false,
        allowFrontierExport: false,
      });
      assert.equal(saved.status, 200);
      const policy = saved.json.policy as Record<string, unknown>;
      assert.equal(policy.allowFrontierReview, true);
      assert.equal(policy.allowFrontierTrainingReuse, false);
      assert.equal(policy.allowFrontierExport, false);

      // Escalation to permitted xai-compatible allows review but NOT training/export.
      const escOk = await api(port, 'POST', '/api/feast/escalate', {
        workspaceId: workspaceDir,
        role: 'security',
        retriesSoFar: 3,
        inputClass: 'diff',
        estimatedCostUsd: 0.05,
        preferredFrontierProvider: 'xai-compatible',
      });
      assert.equal(escOk.status, 200);
      const decOk = escOk.json.decision as Record<string, unknown>;
      assert.equal(decOk.action, 'frontier');
      assert.equal(decOk.providerId, 'xai-compatible');
      assert.equal(decOk.trainingReusePermitted, false);
      assert.equal(decOk.exportPermitted, false);

      // Disallowed destination stays local with zero frontier calls.
      const escDenied = await api(port, 'POST', '/api/feast/escalate', {
        workspaceId: workspaceDir,
        role: 'security',
        retriesSoFar: 3,
        inputClass: 'diff',
        estimatedCostUsd: 0.05,
        preferredFrontierProvider: 'anthropic-compatible',
      });
      assert.equal(escDenied.status, 200);
      const decDenied = escDenied.json.decision as Record<string, unknown>;
      assert.equal(decDenied.action, 'local');
      assert.equal(decDenied.frontierCalled, false);
    });

    await check('Watercooler routes support signed beacons, R-23 pagination & 403 WATERCOOLER_ACL_ISOLATED after revocation', async () => {
      const lobby = 'local-feast-lobby';
      const post = await api(port, 'POST', `/api/v1/agent-lobby/lobbies/${lobby}/watercooler`, {
        roomId: 'general',
        summary: 'Verified xAI Grok proxy exact-origin guard.',
        tags: ['xai', 'proxy'],
      });
      assert.equal(post.status, 201);
      const beacon = post.json.beacon as { summary: string; informationalOnly: boolean; signature: string };
      assert.ok(beacon.summary.length <= 280);
      assert.equal(beacon.informationalOnly, true);
      assert.ok(beacon.signature.length >= 32);

      const listed = await api(port, 'GET', `/api/v1/agent-lobby/lobbies/${lobby}/watercooler?roomId=general&page=1&page_size=10`);
      assert.equal(listed.status, 200);
      assert.ok(Array.isArray(listed.json.data) && (listed.json.data as unknown[]).length >= 1);

      const revokedList = await api(
        port,
        'GET',
        `/api/v1/agent-lobby/lobbies/${lobby}/watercooler?roomId=general&memberId=revoked-user`,
      );
      assert.equal(revokedList.status, 403);
      assert.equal(revokedList.json.code, 'WATERCOOLER_ACL_ISOLATED');

      // Grant then revoke explicit member and confirm 403 immediately afterward.
      const g = await api(port, 'POST', `/api/v1/agent-lobby/lobbies/${lobby}/watercooler/members`, {
        roomId: 'general',
        memberId: 'temp-reviewer',
        action: 'grant',
      });
      assert.equal(g.status, 200);
      const okRead = await api(
        port,
        'GET',
        `/api/v1/agent-lobby/lobbies/${lobby}/watercooler?roomId=general&memberId=temp-reviewer`,
      );
      assert.equal(okRead.status, 200);
      const rv = await api(port, 'POST', `/api/v1/agent-lobby/lobbies/${lobby}/watercooler/members`, {
        roomId: 'general',
        memberId: 'temp-reviewer',
        action: 'revoke',
      });
      assert.equal(rv.status, 200);
      const blocked = await api(
        port,
        'GET',
        `/api/v1/agent-lobby/lobbies/${lobby}/watercooler?roomId=general&memberId=temp-reviewer`,
      );
      assert.equal(blocked.status, 403);
      assert.equal(blocked.json.code, 'WATERCOOLER_ACL_ISOLATED');
    });

    await check('Red/Blue sweep routes validate input, pin workspace, enforce humanReviewRequired & R-23 paginate findings', async () => {
      const badCap = await api(port, 'POST', '/api/loop/red-blue/start', {
        workspaceDir,
        targets: [{ id: 'c1', kind: 'soc-policy', target: 'agent-os/' }],
        budgetCapUsd: 0,
      });
      assert.equal(badCap.status, 400);

      const pinned = await api(port, 'POST', '/api/loop/red-blue/start', {
        workspaceDir: otherDir,
        targets: [{ id: 'c1', kind: 'soc-policy', target: 'agent-os/' }],
        budgetCapUsd: 0.2,
      });
      assert.equal(pinned.status, 403);
      assert.equal(pinned.json.code, FEAST_WORKSPACE_PINNED_CODE);

      const start = await api(port, 'POST', '/api/loop/red-blue/start', {
        workspaceDir,
        targets: [{ id: 'cbom-1', kind: 'cbom-inventory', target: 'packages/' }],
        budgetCapUsd: 0.25,
      });
      assert.equal(start.status, 200);
      const findings = start.json.findings as Array<Record<string, unknown>>;
      assert.ok(findings.length >= 1);
      assert.equal(findings[0].humanReviewRequired, true);
      assert.equal(findings[0].autoApplied, false);

      const list = await api(port, 'GET', '/api/loop/red-blue/findings?page=1&page_size=10');
      assert.equal(list.status, 200);
      assert.ok(Array.isArray(list.json.data) && (list.json.data as unknown[]).length >= 1);
    });

    await check('GET /api/providers/xai/models returns curated fallback offline without crashing', async () => {
      const r = await api(port, 'GET', '/api/providers/xai/models');
      assert.equal(r.status, 200);
      assert.equal(r.json.provider, 'xai-compatible');
      assert.equal(r.json.source, 'fallback');
      const models = r.json.models as string[];
      assert.ok(models.includes('grok-4') && models.includes('grok-3') && models.includes('grok-3-mini'));
    });

    await check('Cross-origin requests receive 403 FEAST_LOOPBACK_REQUIRED on every new route', async () => {
      const evilHeaders = { Origin: 'https://evil.example' };
      const cases: Array<[string, string]> = [
        ['GET', '/api/feast/topology'],
        ['GET', '/api/feast/routing-policy'],
        ['POST', '/api/feast/routing-policy'],
        ['POST', '/api/feast/escalate'],
        ['GET', '/api/v1/agent-lobby/lobbies/local-feast-lobby/watercooler'],
        ['POST', '/api/v1/agent-lobby/lobbies/local-feast-lobby/watercooler'],
        ['GET', '/api/loop/red-blue/findings'],
        ['POST', '/api/loop/red-blue/start'],
        ['GET', '/api/providers/xai/models'],
      ];
      for (const [m, p] of cases) {
        const r = await api(port, m, p, m === 'POST' ? {} : undefined, evilHeaders);
        assert.equal(r.status, 403, `${m} ${p} should reject cross-origin`);
        if (m === 'GET') {
          assert.equal(r.json.code, FEAST_LOOPBACK_REQUIRED_CODE, `${m} ${p} code`);
        } else {
          // Panel's global cross-origin mutation guard may reject POSTs before handleFeastRoutes runs.
          assert.ok(
            r.json.code === FEAST_LOOPBACK_REQUIRED_CODE || typeof r.json.error === 'string',
            `${m} ${p} expected refusal code or error message, got ${r.text}`,
          );
        }
      }
    });

    await check('Hosted surface returns 403 FEAST_HOSTED_DENIED BEFORE parseBody or any state mutation', async () => {
      const runtime = createDefaultFeastRuntime(workspaceDir);
      const initialSweeps = runtime.sweeps.length;
      const initialFindings = runtime.findings.length;
      const initialPolicy = runtime.router.getRoutingPolicy(resolve(workspaceDir));
      let parseBodyCalls = 0;

      const cases: Array<[string, string]> = [
        ['GET', '/api/feast/topology'],
        ['GET', '/api/feast/routing-policy'],
        ['POST', '/api/feast/routing-policy'],
        ['POST', '/api/feast/escalate'],
        ['GET', '/api/v1/agent-lobby/lobbies/local-feast-lobby/watercooler'],
        ['POST', '/api/v1/agent-lobby/lobbies/local-feast-lobby/watercooler'],
        ['POST', '/api/v1/agent-lobby/lobbies/local-feast-lobby/watercooler/members'],
        ['GET', '/api/loop/red-blue/findings'],
        ['POST', '/api/loop/red-blue/start'],
        ['GET', '/api/providers/xai/models'],
      ];

      for (const [m, p] of cases) {
        let statusOut = 0;
        let payloadOut: Record<string, unknown> = {};
        const handled = await handleFeastRoutes(
          {
            req: { method: m, url: p, headers: { host: '127.0.0.1:4800' } } as IncomingMessage,
            res: {} as ServerResponse,
            url: new URL(`http://127.0.0.1:4800${p}`),
            path: p,
            method: m,
            parseBody: async () => {
              parseBodyCalls += 1;
              throw new Error('parseBody MUST NOT be called on hosted surface!');
            },
            sendJson: (_res, data, status = 200) => {
              statusOut = status;
              payloadOut = data as Record<string, unknown>;
            },
            isAllowedLocalMutation: () => true,
            matchRoute,
            broadcastWs: () => undefined,
          },
          {
            getSurface: () => 'hosted',
            getActiveWorkspaceDir: () => workspaceDir,
            runtime,
          },
        );
        assert.equal(handled, true, `${m} ${p} must be handled`);
        assert.equal(statusOut, 403, `${m} ${p} must return 403 on hosted`);
        assert.equal(payloadOut.code, FEAST_HOSTED_DENIED_CODE, `${m} ${p} code`);
      }

      assert.equal(parseBodyCalls, 0, 'parseBody must be called 0 times on hosted surface');
      assert.equal(runtime.sweeps.length, initialSweeps);
      assert.equal(runtime.findings.length, initialFindings);
      assert.deepEqual(runtime.router.getRoutingPolicy(resolve(workspaceDir)), initialPolicy);
    });

    await check('Compiled dist/workbench-ui/ includes SwarmFeast & xAI Grok with zero CDN links or inline scripts', () => {
      const distDir = join(REPO_ROOT, 'dist', 'workbench-ui');
      assert.ok(existsSync(join(distDir, 'index.html')), 'dist/workbench-ui/index.html missing');
      const html = readFileSync(join(distDir, 'index.html'), 'utf8');
      assert.equal(/https?:\/\/(?!127\.0\.0\.1|localhost)/.test(html), false, 'index.html must have zero CDN links');
      const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(
        (m) => !/\bsrc=/.test(m[1]) && m[2].trim().length > 0,
      );
      assert.equal(inlineScripts.length, 0, 'index.html must have zero inline <script> tags');
      const assetsDir = join(distDir, 'assets');
      const jsText = readdirSync(assetsDir)
        .filter((f) => f.endsWith('.js'))
        .map((f) => readFileSync(join(assetsDir, f), 'utf8'))
        .join('\n');
      assert.ok(jsText.includes('/api/feast/topology'), 'bundle missing /api/feast/topology');
      assert.ok(jsText.includes('/api/providers/xai/models'), 'bundle missing /api/providers/xai/models');
      assert.ok(jsText.includes('aria-live'), 'bundle missing aria-live');
      assert.ok(jsText.includes('Pause Stream'), 'bundle missing Pause Stream');
      assert.ok(jsText.includes('grok-4'), 'bundle missing grok-4');
    });

    await check('Symmetrical 141×141×31 catalog audit passes with zero drift and zero overlap violations', () => {
      const audit = auditAgentRoster({ rootDir: REPO_ROOT });
      assert.equal(audit.violations.length, 0, `Roster violations: ${JSON.stringify(audit.violations)}`);
      assert.equal(audit.agentCount, 141, `Expected 141 agents, got ${audit.agentCount}`);
      assert.equal(audit.skillCount, 141, `Expected 141 skills, got ${audit.skillCount}`);
      const presets = JSON.parse(readFileSync(join(REPO_ROOT, 'agent-os-panel', 'presets.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(Object.keys(presets).length, 31, `Expected 31 presets, got ${Object.keys(presets).length}`);
      assert.ok(presets['frontier-local-agent-feast-squad'], 'Missing frontier-local-agent-feast-squad preset');
      const syncOut = execFileSync(NODE, [join(REPO_ROOT, 'scripts', 'sync-roster-catalog.mjs'), '--check'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.ok(syncOut.includes('0 drift'), `Catalog drift detected: ${syncOut}`);
    });
  } finally {
    if (panel) await stopPanel(panel);
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nverify-phase37-feast-and-swarms: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('verify-phase37-feast-and-swarms crashed:', err);
  process.exit(1);
});
