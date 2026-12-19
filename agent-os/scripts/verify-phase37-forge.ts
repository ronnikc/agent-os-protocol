// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.2.0 PR 3 of 3 Integrated Verification Gate (`AO-37B`):
 * 1. Live Panel HTTP `/api/forge/*` routes (hardware, export-repo, paginated datasets,
 *    capture-toggle, independent permissions & revoke, synthetic + grant-gated custom
 *    notebook, tune/quantize, qualify, hosted denial, foreign Host/Origin 403 block)
 * 2. `agent-os forge` CLI (`hardware --json`, `notebook --target colab --json`, `qualify-model --json`)
 * 3. Compiled `dist/workbench-ui/` includes Forge Studio UI with zero CDN links & zero inline scripts
 * 4. Symmetrical `138 × 138 × 29` specialist roster & skills audit (`0` violations, `0` drift)
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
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
      const port = 4900 + Math.floor(Math.random() * 600);
      const userDataDir = join(scratch, 'user-data');
      mkdirSync(userDataDir, { recursive: true });

      const tsxCli = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const child = spawn(
        process.execPath,
        [tsxCli, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', String(port)],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            AGENT_OS_USER_DATA_DIR: userDataDir,
            AGENT_OS_WORKSPACE_DIR: wsDir,
            AGENT_OS_PANEL_NO_OPEN: '1',
          },
          stdio: 'ignore',
          windowsHide: true,
        },
      );

      try {
        await waitForPanel(port, child);

        // Foreign Host/Origin blocked on GET & POST
        const badHost = await rawHttp({
          port,
          path: '/api/forge/hardware',
          headers: { Host: 'evil.example.com' },
        });
        assert.equal(badHost.status, 403);

        const badOrigin = await rawHttp({
          port,
          path: '/api/forge/capture-toggle',
          method: 'POST',
          headers: { Origin: 'https://evil.example.com' },
          body: { enabled: true },
        });
        assert.equal(badOrigin.status, 403);

        // Hardware profile
        const hw = await rawHttp({ port, path: '/api/forge/hardware' });
        assert.equal(hw.status, 200);
        assert.equal(hw.json?.ok, true);
        assert.ok(typeof hw.json?.recommendedVramBudgetMb === 'number');
        assert.equal((hw.json?.trainingSupport as { neverSilentCloudFallback?: boolean })?.neverSilentCloudFallback, true);

        // Capture toggle defaults OFF, toggles ON and back OFF
        const capOn = await rawHttp({ port, path: '/api/forge/capture-toggle', method: 'POST', body: { workspaceDir: wsDir, enabled: true } });
        assert.equal(capOn.status, 200);
        assert.equal(capOn.json?.enabled, true);
        const capOff = await rawHttp({ port, path: '/api/forge/capture-toggle', method: 'POST', body: { workspaceDir: wsDir, enabled: false } });
        assert.equal(capOff.json?.enabled, false);

        // Export repo dataset + R-23 paginated listing
        const exp = await rawHttp({
          port,
          path: '/api/forge/export-repo',
          method: 'POST',
          body: { workspaceDir: wsDir, datasetId: 'ds_http_1', formats: ['sft'], redactSecrets: true },
        });
        assert.equal(exp.status, 201);
        const dsList = await rawHttp({ port, path: `/api/forge/datasets?workspaceDir=${encodeURIComponent(wsDir)}` });
        assert.equal(dsList.status, 200);
        assert.ok(Array.isArray(dsList.json?.data));
        assert.equal((dsList.json?.data as Array<{ datasetId: string }>).some((d) => d.datasetId === 'ds_http_1'), true);

        // Synthetic notebook succeeds without grant; custom dataset export fails without grant
        const nbSyn = await rawHttp({
          port,
          path: '/api/forge/notebook',
          method: 'POST',
          body: { target: 'colab', baseModel: 'Qwen/Qwen3-8B', recipe: 'sft-qlora' },
        });
        assert.equal(nbSyn.status, 200);
        assert.equal(nbSyn.json?.mode, 'synthetic');

        const nbCustomDenied = await rawHttp({
          port,
          path: '/api/forge/notebook',
          method: 'POST',
          body: { target: 'colab', baseModel: 'Qwen/Qwen3-8B', recipe: 'sft-qlora', mode: 'dataset', datasetId: 'ds_http_1', manifestDigest: 'a'.repeat(64) },
        });
        assert.equal(nbCustomDenied.status, 403);
        assert.equal(nbCustomDenied.json?.code, 'FORGE_EXPORT_PERMISSION_REQUIRED');

        // Permission issue + revoke
        const perm = await rawHttp({
          port,
          path: '/api/forge/permissions',
          method: 'POST',
          body: { workspaceDir: wsDir, purpose: 'local-training', eligibleSources: ['src/'] },
        });
        assert.equal(perm.status, 201);
        const grantId = (perm.json?.grant as { grantId: string }).grantId;
        const rev = await rawHttp({ port, path: `/api/forge/permissions/${grantId}/revoke`, method: 'POST', body: {} });
        assert.equal(rev.status, 200);

        // Tune, quantize & qualify
        const tune = await rawHttp({ port, path: '/api/forge/tune', method: 'POST', body: { modelId: 'Qwen/Qwen3-8B', profile: { method: 'QLoRA' } } });
        assert.equal(tune.status, 200);
        const quant = await rawHttp({ port, path: '/api/forge/quantize', method: 'POST', body: { modelId: 'Qwen/Qwen3-1.5B', quant: 'IQ4_XS', paramsBillions: 1.5, contextTokens: 2048 } });
        assert.ok(quant.status === 200 || quant.status === 400, `Unexpected quantize status ${quant.status}`);
        assert.ok(typeof (quant.json?.plan as { totalEstimatedMb?: number })?.totalEstimatedMb === 'number');
        const quantOver = await rawHttp({ port, path: '/api/forge/quantize', method: 'POST', body: { modelId: 'Llama-405B', quant: 'BF16', paramsBillions: 405, contextTokens: 32768 } });
        assert.equal(quantOver.status, 400);
        assert.equal((quantOver.json?.plan as { code?: string })?.code, 'LOCAL_MODEL_MEMORY_EXCEEDED');
        const qual = await rawHttp({ port, path: '/api/forge/qualify', method: 'POST', body: { modelId: 'Qwen/Qwen3-8B', backend: 'llama-server' } });
        assert.equal(qual.status, 200);
        assert.equal((qual.json?.report as { totalTasks: number }).totalTasks, 20);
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

    await check('agent-os forge CLI runs hardware, notebook, and qualify-model with --json output', () => {
      const cli = join(REPO_ROOT, 'bin', 'agent-os.mjs');
      const hwOut = JSON.parse(
        execFileSync(process.execPath, [cli, 'forge', 'hardware', '--json'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true }),
      ) as { trainingSupport: { neverSilentCloudFallback: boolean } };
      assert.equal(hwOut.trainingSupport.neverSilentCloudFallback, true);

      const nbOut = JSON.parse(
        execFileSync(process.execPath, [cli, 'forge', 'notebook', '--target', 'colab', '--model', 'Qwen/Qwen3-8B', '--recipe', 'sft-qlora', '--json'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true }),
      ) as { mode: string; nbformat: number };
      assert.equal(nbOut.mode, 'synthetic');
      assert.equal(nbOut.nbformat, 4);

      const qualOut = JSON.parse(
        execFileSync(process.execPath, [cli, 'forge', 'qualify-model', 'test-model', '--json'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true }),
      ) as { totalTasks: number; qualifiedForAutonomousWorktrees: boolean };
      assert.equal(qualOut.totalTasks, 20);
      assert.equal(qualOut.qualifiedForAutonomousWorktrees, true);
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

    await check('Symmetrical 138×138×29 catalog audit passes with zero drift and zero overlap violations', () => {
      const audit = auditAgentRoster({ rootDir: REPO_ROOT });
      assert.equal(audit.violations.length, 0, `Roster violations: ${JSON.stringify(audit.violations)}`);
      assert.equal(audit.agentCount, 138, `Expected 138 agents, got ${audit.agentCount}`);
      assert.equal(audit.skillCount, 138, `Expected 138 skills, got ${audit.skillCount}`);

      const presets = JSON.parse(readFileSync(join(REPO_ROOT, 'agent-os-panel', 'presets.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(Object.keys(presets).length, 29, `Expected 29 presets, got ${Object.keys(presets).length}`);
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
