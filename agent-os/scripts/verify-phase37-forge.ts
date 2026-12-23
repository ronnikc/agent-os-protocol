// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.2.0 PR 3 of 3 Integrated Verification Gate (`AO-37B`):
 * 1. Live Panel HTTP `/api/forge/*` routes on a real Panel process (foreign Host/Origin 403,
 *    live hardware profile, workspace pinning, grant-gated capture toggle, export-repo + R-23
 *    pagination, data-bound grants, notebook export + download, tune/quantize, loopback-only
 *    qualification, runs/SelfForge summary, client report refusal). The full flow (training,
 *    SSE, evaluation, signed promotion/rollback) runs in verify-phase37-forge-service.ts.
 * 2. `agent-os forge` CLI (`hardware --json`, `notebook --json`, loopback-only `qualify-model`,
 *    Panel commands fail closed when the Panel is unreachable)
 * 3. Compiled `dist/workbench-ui/` includes Forge Studio UI with zero CDN links & zero inline scripts
 * 4. Symmetrical `138 × 138 × 29` specialist roster & skills audit (`0` violations, `0` drift)
 */

import { testPanelPort } from './panel-test-port.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { auditAgentRoster } from '../../packages/protocol-core/src/roster-auditor.js';

const REPO_ROOT = resolve(process.cwd());

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack : err);
  }
}

/**
 * The paired operator factor (same-origin Origin + per-boot operator session), set once the suite
 * has redeemed the Panel's printed one-time code. Owner-consent mutations (grants, permits, enabling
 * capture) need it; an explicit `headers.Origin` override (e.g. a foreign origin) replaces it.
 */
let operatorHeaders: Record<string, string> = {};

async function pairOperator(port: number, getOut: () => string): Promise<void> {
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const code = /\/workbench\/pair#code=([A-Za-z0-9_~.-]+)/.exec(getOut())?.[1];
    if (code) {
      const r = await rawHttp({ port, path: '/api/workbench/operator/pair', method: 'POST', headers: { Origin: origin }, body: { code } });
      if (r.status === 200 && typeof r.json?.operatorSession === 'string') {
        operatorHeaders = { Origin: origin, 'X-Agent-OS-Operator-Session': r.json.operatorSession };
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Could not pair the operator with the Panel');
}

function rawHttp(opts: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; text: string; json: Record<string, unknown> | null }> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: opts.method ?? 'GET',
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...operatorHeaders,
          ...opts.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> | null = null;
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // non-json response
          }
          resolveReq({ status: res.statusCode ?? 0, text, json });
        });
      },
    );
    req.on('error', rejectReq);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForPanel(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Panel server exited early with code ${child.exitCode}`);
    }
    try {
      const res = await rawHttp({ port, path: '/api/workbench/capabilities' });
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for Panel server on port ${port}`);
}

async function main(): Promise<void> {
  console.log('verify-phase37-forge — Sprint 37.2.0 PR 3 of 3 integrated verification\n');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-p37-forge-'));

  try {
    await check('Live Panel HTTP /api/forge/* routes enforce loopback guard, R-23 pagination, permissions, datasets & notebooks', async () => {
      const wsDir = join(scratch, 'ws-http');
      mkdirSync(join(wsDir, 'src'), { recursive: true });
      writeFileSync(join(wsDir, 'src', 'hello.ts'), 'export const hello = "forge";\n', 'utf8');
      const userDataDir = join(scratch, 'user-data');
      mkdirSync(userDataDir, { recursive: true });

      const child = spawn(
        process.execPath,
        ['--import', 'tsx', join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', '0'],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            AGENT_OS_USER_DATA_DIR: userDataDir,
            AGENT_OS_ACTIVE_WORKSPACE_DIR: wsDir,
            AGENT_OS_PANEL_NO_OPEN: '1',
          },
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        },
      );
      let panelOut = '';
      child.stdout?.on('data', (c: Buffer) => {
        panelOut += c.toString('utf8');
      });

      try {
        const port = await testPanelPort(child, () => panelOut);
        await waitForPanel(port, child);

        // Owner-consent mutations are the paired human's: an unpaired loopback client (an agent) is
        // refused before any grant is issued or capture is enabled.
        const agentGrant = await rawHttp({ port, path: '/api/forge/permissions', method: 'POST', headers: { Origin: `http://127.0.0.1:${port}` }, body: { purpose: 'background-capture', eligibleSources: ['*'] } });
        assert.equal(agentGrant.status, 403);
        assert.equal(agentGrant.json?.code, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED');
        await pairOperator(port, () => panelOut);

        // Foreign Host/Origin blocked on GET & POST
        const badHost = await rawHttp({ port, path: '/api/forge/hardware', headers: { Host: 'evil.example.com' } });
        assert.equal(badHost.status, 403);
        const badOrigin = await rawHttp({
          port,
          path: '/api/forge/capture-toggle',
          method: 'POST',
          headers: { Origin: 'https://evil.example.com' },
          body: { enabled: true },
        });
        assert.equal(badOrigin.status, 403);

        // Live hardware profile (whatever this runner is): budget provenance and no cloud fallback
        const hw = await rawHttp({ port, path: '/api/forge/hardware' });
        assert.equal(hw.status, 200);
        assert.equal(hw.json?.ok, true);
        assert.ok(typeof hw.json?.recommendedVramBudgetMb === 'number');
        assert.ok(['measured', 'estimated'].includes(String(hw.json?.budgetSource)));
        assert.equal((hw.json?.trainingSupport as { neverSilentCloudFallback?: boolean })?.neverSilentCloudFallback, true);
        assert.equal((hw.json?.capture as { enabled?: boolean })?.enabled, false);
        assert.equal(hw.json?.workspaceDir, resolve(wsDir));

        // Operations are pinned to the Panel's active workspace
        const pinned = await rawHttp({ port, path: '/api/forge/export-repo', method: 'POST', body: { workspaceDir: REPO_ROOT } });
        assert.equal(pinned.status, 400);
        assert.equal(pinned.json?.code, 'FORGE_WORKSPACE_PINNED');

        // Capture: OFF by default, cannot be enabled without a background-capture grant
        const capDenied = await rawHttp({ port, path: '/api/forge/capture-toggle', method: 'POST', body: { enabled: true } });
        assert.equal(capDenied.status, 403);
        assert.equal(capDenied.json?.code, 'FORGE_CAPTURE_GRANT_REQUIRED');
        const capGrant = await rawHttp({ port, path: '/api/forge/permissions', method: 'POST', body: { purpose: 'background-capture', eligibleSources: ['*'] } });
        assert.equal(capGrant.status, 201);
        const capOn = await rawHttp({ port, path: '/api/forge/capture-toggle', method: 'POST', body: { workspaceDir: wsDir, enabled: true } });
        assert.equal(capOn.status, 200);
        assert.equal(capOn.json?.enabled, true);
        const capOff = await rawHttp({ port, path: '/api/forge/capture-toggle', method: 'POST', body: { enabled: false } });
        assert.equal(capOff.json?.enabled, false);

        // Export repo dataset + R-23 paginated listing
        const exp = await rawHttp({ port, path: '/api/forge/export-repo', method: 'POST', body: { workspaceDir: wsDir, datasetId: 'ds_http_1', formats: ['sft'] } });
        assert.equal(exp.status, 201, exp.text);
        const dsList = await rawHttp({ port, path: `/api/forge/datasets?workspaceDir=${encodeURIComponent(wsDir)}&page=1&page_size=5` });
        assert.equal(dsList.status, 200);
        assert.equal(dsList.json?.page_size, 5);
        assert.equal((dsList.json?.data as Array<{ datasetId: string }>).some((d) => d.datasetId === 'ds_http_1'), true);

        // Data-bound grants need a dataset + digest
        const unbound = await rawHttp({ port, path: '/api/forge/permissions', method: 'POST', body: { purpose: 'local-training', eligibleSources: ['src'] } });
        assert.equal(unbound.status, 400);

        // Synthetic notebook downloads; dataset export without a grant is refused
        const nbSyn = await rawHttp({ port, path: '/api/forge/notebook', method: 'POST', body: { target: 'colab', baseModel: 'Qwen/Qwen3-8B', recipe: 'sft-qlora' } });
        assert.equal(nbSyn.status, 201, nbSyn.text);
        assert.equal(nbSyn.json?.mode, 'synthetic');
        const dl = await rawHttp({ port, path: String(nbSyn.json?.downloadPath) });
        assert.equal(dl.status, 200);
        assert.equal(JSON.parse(dl.text).nbformat, 4);
        const nbCustomDenied = await rawHttp({
          port,
          path: '/api/forge/notebook',
          method: 'POST',
          body: { target: 'colab', baseModel: 'Qwen/Qwen3-8B', recipe: 'sft-qlora', mode: 'dataset', datasetId: 'ds_http_1', manifestDigest: exp.json?.manifestDigest, grantId: 'missing-grant' },
        });
        assert.equal(nbCustomDenied.status, 403);
        assert.equal(nbCustomDenied.json?.code, 'FORGE_EXPORT_PERMISSION_REQUIRED');

        // Permission revoke
        const revoked = await rawHttp({ port, path: `/api/forge/permissions/${(capGrant.json?.grant as { grantId: string }).grantId}/revoke`, method: 'POST', body: {} });
        assert.equal(revoked.status, 200);

        // Tune profile, memory plans and loopback-only qualification
        const tune = await rawHttp({ port, path: '/api/forge/tune', method: 'POST', body: { modelId: 'Qwen/Qwen3-8B', backend: 'llama-server', quant: 'Q4_K_M' } });
        assert.equal(tune.status, 200, tune.text);
        assert.match(String((tune.json?.profile as { profileDigest: string }).profileDigest), /^[0-9a-f]{64}$/);
        const quant = await rawHttp({ port, path: '/api/forge/quantize', method: 'POST', body: { modelId: 'Qwen/Qwen3-1.5B', quant: 'IQ4_XS', paramsBillions: 1.5, contextTokens: 2048 } });
        assert.ok(quant.status === 200 || quant.status === 400, `Unexpected quantize status ${quant.status}`);
        assert.ok(typeof (quant.json?.plan as { totalEstimatedMb?: number })?.totalEstimatedMb === 'number');
        const quantOver = await rawHttp({ port, path: '/api/forge/quantize', method: 'POST', body: { modelId: 'Llama-405B', quant: 'BF16', paramsBillions: 405, contextTokens: 32768 } });
        assert.equal(quantOver.status, 400);
        assert.equal((quantOver.json?.plan as { fits?: boolean })?.fits, false);
        const qualRemote = await rawHttp({ port, path: '/api/forge/qualify', method: 'POST', body: { baseUrl: 'http://example.com:8080', backend: 'llama-server', model: 'x' } });
        assert.equal(qualRemote.status, 400);
        assert.equal(qualRemote.json?.code, 'LOCAL_MODEL_LOOPBACK_ONLY');

        // Runs + SelfForge summary; client-supplied reports are refused before any state is touched
        const runs = await rawHttp({ port, path: '/api/forge/runs' });
        assert.equal(runs.status, 200);
        assert.ok(Array.isArray(runs.json?.data));
        assert.equal(runs.json?.baselineFrozen, false);
        const clientReport = await rawHttp({ port, path: '/api/forge/runs/run-x/promote', method: 'POST', body: { evalReport: { forged: true }, profileModelId: 'Qwen/Qwen3-8B' } });
        assert.equal(clientReport.status, 400);
        assert.equal(clientReport.json?.code, 'EVAL_CLIENT_REPORT_REFUSED');
        const clientPreview = await rawHttp({ port, path: '/api/forge/runs/run-x/promote', method: 'POST', body: { preview: true, artifactDigest: 'client-value' } });
        assert.equal(clientPreview.status, 400);
        assert.equal(clientPreview.json?.code, 'EVAL_CLIENT_REPORT_REFUSED');
        const missingCandidate = await rawHttp({ port, path: '/api/forge/runs/run-x/promote', method: 'POST', body: { preview: true, evalReportId: 'unknown' } });
        assert.equal(missingCandidate.status, 404);
        assert.equal(missingCandidate.json?.code, 'FORGE_RUN_NOT_FOUND');
        const sf = await rawHttp({ port, path: '/api/forge/selfforge' });
        assert.equal(sf.status, 200);
        assert.equal(typeof sf.json?.trustedSignerConfigured, 'boolean');
      } finally {
        if (child.exitCode === null) {
          child.kill('SIGTERM');
          await new Promise<void>((resExit) => {
            child.once('exit', () => resExit());
            setTimeout(() => {
              if (child.exitCode === null) child.kill('SIGKILL');
              resExit();
            }, 3000);
          });
        }
      }
    });

    await check('agent-os forge CLI: hardware and notebook --json, loopback-only qualify-model, unreachable Panel fails closed', () => {
      const cli = join(REPO_ROOT, 'bin', 'agent-os.mjs');
      const cliWs = join(scratch, 'ws-cli');
      mkdirSync(cliWs, { recursive: true });
      const env = { ...process.env, AGENT_OS_USER_DATA_DIR: join(scratch, 'cli-user-data'), AGENT_OS_PANEL_URL: 'http://127.0.0.1:9' };
      const run = (args: string[]) =>
        spawnSync(process.execPath, [cli, 'forge', ...args], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, env });

      const hw = run(['hardware', '--json']);
      assert.equal(hw.status, 0, hw.stderr);
      const hwOut = JSON.parse(hw.stdout) as { trainingSupport: { neverSilentCloudFallback: boolean }; budgetSource: string };
      assert.equal(hwOut.trainingSupport.neverSilentCloudFallback, true);
      assert.ok(['measured', 'estimated'].includes(hwOut.budgetSource));

      const nb = run(['notebook', '--target', 'colab', '--model', 'Qwen/Qwen3-8B', '--recipe', 'sft-qlora', '--workspace', cliWs, '--json']);
      assert.equal(nb.status, 0, nb.stderr);
      const nbOut = JSON.parse(nb.stdout) as { mode: string; filename: string; sha256: string };
      assert.equal(nbOut.mode, 'synthetic');
      const nbFile = join(cliWs, '.agent-os', 'forge', 'notebooks', nbOut.filename);
      assert.equal(JSON.parse(readFileSync(nbFile, 'utf8')).nbformat, 4);

      const qual = run(['qualify-model', '--base-url', 'http://example.com:8080', '--model', 'test-model']);
      assert.equal(qual.status, 1);
      assert.match(qual.stderr, /LOCAL_MODEL_LOOPBACK_ONLY/);

      const runs = run(['runs']);
      assert.equal(runs.status, 1);
      assert.match(runs.stderr, /FORGE_PANEL_UNREACHABLE/);
    });

    await check('Compiled dist/workbench-ui/ includes Forge Studio with zero CDN links and zero inline scripts', () => {
      const distDir = join(REPO_ROOT, 'dist', 'workbench-ui');
      const html = readFileSync(join(distDir, 'index.html'), 'utf8');
      assert.equal(/https?:\/\/(fonts\.googleapis|cdn\.|unpkg\.com|jsdelivr)/i.test(html), false);
      assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, 'index.html must not contain inline scripts');
      const assetsDir = join(distDir, 'assets');
      assert.ok(existsSync(assetsDir), 'missing dist/workbench-ui/assets');
      const jsText = readdirSync(assetsDir)
        .filter((f) => f.endsWith('.js'))
        .map((f) => readFileSync(join(assetsDir, f), 'utf8'))
        .join('\n');
      assert.ok(jsText.includes('Forge Studio'), 'Compiled bundle must include Forge Studio UI');
      assert.ok(jsText.includes('/api/forge/hardware'), 'Compiled bundle must call /api/forge/hardware');
    });

    await check('Symmetrical ≥138×≥138×≥29 catalog audit passes with zero drift and zero overlap violations', () => {
      const audit = auditAgentRoster({ rootDir: REPO_ROOT });
      assert.equal(audit.violations.length, 0, `Roster violations: ${JSON.stringify(audit.violations)}`);
      assert.ok(audit.agentCount >= 138, `Expected >=138 agents, got ${audit.agentCount}`);
      assert.ok(audit.skillCount >= 138, `Expected >=138 skills, got ${audit.skillCount}`);
      assert.equal(audit.agentCount, audit.skillCount, 'Agent/skill counts must remain symmetrical');

      const presets = JSON.parse(readFileSync(join(REPO_ROOT, 'agent-os', 'sub-agents', 'presets.json'), 'utf8')) as Record<string, unknown>;
      assert.ok(Object.keys(presets).length >= 29, `Expected >=29 presets, got ${Object.keys(presets).length}`);
      assert.ok(presets['local-llm-self-forge-lab'], 'Missing local-llm-self-forge-lab preset');

      const syncOut = execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'sync-roster-catalog.mjs'), '--check'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.ok(syncOut.includes('0 drift'), `Catalog drift detected: ${syncOut}`);
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }

  console.log(`\nverify-phase37-forge: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
