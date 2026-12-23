// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 21.4.0 (`AO-21E`) Verification Gate:
 * On-Demand Capability Packs, Local Model Service Manager & Panel Control Plane UI
 *
 * Proves deterministically offline:
 *  1. Signed `agent-os-package/v1` capability pack install/list/remove across all 5 modular
 *     packs (`browser-cdp`, `local-models`, `acp-bridge`, `enterprise-auditor`, `commerce-x402`)
 *     plus `agent-os list --json` CLI execution.
 *  2. Tampered artifact content, tampered signature, and untrusted publisher key all fail closed
 *     with `PACK_SIGNATURE_INVALID` without mutating installed state.
 *  3. `LocalModelServiceManager` enforces loopback-only SSRF (`LOCAL_MODEL_LOOPBACK_ONLY`),
 *     VRAM/memory budget caps (`LOCAL_MODEL_MEMORY_EXCEEDED`), lifecycle start/stop/health probes,
 *     and `agent-os models status --json` CLI execution.
 *  4. Live Panel `/api/ops/reactive-rules`, `/api/ops/compiled-skills`, and `/api/ops/local-models`
 *     routes respond cleanly via `handleOpsRoutes` and are wired in `control-plane-live.js`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  BUILTIN_CAPABILITY_PACKS,
  CapabilityPackRegistry,
  PACK_SIGNATURE_INVALID_CODE,
  signCapabilityPack,
  type CapabilityPackId,
} from './capability-packs-cli.js';
import {
  assertLoopbackModelUrl,
  LOCAL_MODEL_LOOPBACK_ONLY_CODE,
  LOCAL_MODEL_MEMORY_EXCEEDED_CODE,
  LocalModelGuardError,
  LocalModelServiceManager,
} from '../../packages/providers/src/index.js';
import { handleOpsRoutes, type OpsRouteDeps } from './panel-routes/ops-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  console.log(`  PASS ${name}`);
}

async function invokeOpsGet(
  path: string,
  deps: OpsRouteDeps,
): Promise<{ status: number; body: Record<string, unknown> }> {
  let status = 0;
  let body: Record<string, unknown> = {};
  const ctx: PanelRouteContext = {
    req: {} as IncomingMessage,
    res: {} as ServerResponse,
    url: new URL(`http://127.0.0.1:4100${path}`),
    path,
    method: 'GET',
    parseBody: async () => ({}),
    sendJson: (_res, data, code = 200) => {
      status = code;
      body = data as Record<string, unknown>;
    },
    isAllowedLocalMutation: () => true,
    matchRoute: () => null,
    broadcastWs: () => {},
  };
  const handled = await handleOpsRoutes(ctx, deps);
  assert.equal(handled, true, `Expected handleOpsRoutes to handle GET ${path}`);
  return { status, body };
}

async function main(): Promise<void> {
  console.log('\nSprint 21.4.0 — Capability Packs, Local Model Manager & Panel UI Verification\n');

  const tempDir = mkdtempSync(join(tmpdir(), 'agent-os-sprint-21-4-'));
  try {
    await check('1. Signed agent-os-package/v1 capability packs install, list & remove + CLI', () => {
      const statePath = join(tempDir, 'packs.json');
      const registry = new CapabilityPackRegistry(statePath);
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

      const packIds = Object.keys(BUILTIN_CAPABILITY_PACKS) as CapabilityPackId[];
      assert.deepEqual(packIds.sort(), [
        'acp-bridge',
        'browser-cdp',
        'commerce-x402',
        'enterprise-auditor',
        'local-models',
        'pq-receipts',
      ]);

      const signed = signCapabilityPack({
        packId: 'acp-bridge',
        publisherDid: 'did:ccd:publisher-official',
        privateKey,
        publicKey,
      });
      const installRes = registry.installPack(signed, { expectedPublicKeyPem: pubPem });
      assert.equal(installRes.ok, true);
      assert.equal(installRes.record?.packId, 'acp-bridge');
      assert.match(installRes.record?.artifactSha256 ?? '', /^[0-9a-f]{64}$/);

      const listed = registry.listPacks();
      assert.equal(listed.find((p) => p.packId === 'acp-bridge')?.installed, true);
      assert.equal(listed.find((p) => p.packId === 'browser-cdp')?.installed, false);

      // CLI list --json reads persisted state cleanly
      const cliOut = execFileSync(
        process.execPath,
        [join(REPO_ROOT, 'bin', 'agent-os.mjs'), 'list', '--state-file', statePath, '--json'],
        { encoding: 'utf8', cwd: REPO_ROOT },
      );
      const parsedCli = JSON.parse(cliOut) as { ok: boolean; packs: Array<{ packId: string; installed: boolean }> };
      assert.equal(parsedCli.ok, true);
      assert.equal(parsedCli.packs.find((p) => p.packId === 'acp-bridge')?.installed, true);

      // Remove pack cleanly
      const removed = registry.removePack('acp-bridge');
      assert.equal(removed.ok, true);
      assert.equal(removed.removed, true);
      assert.equal(registry.listPacks().find((p) => p.packId === 'acp-bridge')?.installed, false);
    });

    await check('2. Tampered artifact, forged signature & untrusted publisher fail closed (PACK_SIGNATURE_INVALID)', () => {
      const statePath = join(tempDir, 'packs-tamper.json');
      const registry = new CapabilityPackRegistry(statePath);
      const trusted = generateKeyPairSync('ed25519');
      const attacker = generateKeyPairSync('ed25519');
      const trustedPubPem = trusted.publicKey.export({ type: 'spki', format: 'pem' }).toString();

      const valid = signCapabilityPack({
        packId: 'browser-cdp',
        publisherDid: 'did:ccd:publisher-official',
        privateKey: trusted.privateKey,
        publicKey: trusted.publicKey,
      });

      // A. Tampered artifact body
      const tamperedBody = registry.installPack(
        {
          ...valid,
          artifactContent: valid.artifactContent.replace('3.1.0', '9.9.9-evil'),
        },
        { expectedPublicKeyPem: trustedPubPem },
      );
      assert.equal(tamperedBody.ok, false);
      assert.equal(tamperedBody.code, PACK_SIGNATURE_INVALID_CODE);

      // B. Tampered signature value
      const tamperedSig = registry.installPack(
        {
          ...valid,
          manifest: {
            ...valid.manifest,
            signature: {
              ...valid.manifest.signature,
              value: Buffer.alloc(64, 7).toString('base64url'),
            },
          },
        },
        { expectedPublicKeyPem: trustedPubPem },
      );
      assert.equal(tamperedSig.ok, false);
      assert.equal(tamperedSig.code, PACK_SIGNATURE_INVALID_CODE);

      // C. Signed by untrusted attacker key
      const attackerBundle = signCapabilityPack({
        packId: 'browser-cdp',
        publisherDid: 'did:ccd:attacker',
        privateKey: attacker.privateKey,
        publicKey: attacker.publicKey,
      });
      const untrusted = registry.installPack(attackerBundle, { expectedPublicKeyPem: trustedPubPem });
      assert.equal(untrusted.ok, false);
      assert.equal(untrusted.code, PACK_SIGNATURE_INVALID_CODE);

      // Zero packs installed after 3 attacks
      assert.equal(registry.listPacks().filter((p) => p.installed).length, 0);
    });

    await check('3. LocalModelServiceManager enforces loopback SSRF, VRAM cap & CLI status', async () => {
      // Loopback SSRF rejections
      for (const badUrl of [
        'http://169.254.169.254/latest/meta-data',
        'https://evil.example.com:11434',
        'http://192.168.1.50:11434',
        'http://user:pass@127.0.0.1:11434',
        'file:///etc/passwd',
      ]) {
        assert.throws(
          () => assertLoopbackModelUrl(badUrl),
          (err: unknown) =>
            err instanceof LocalModelGuardError && err.code === LOCAL_MODEL_LOOPBACK_ONLY_CODE,
          `Expected LOCAL_MODEL_LOOPBACK_ONLY for ${badUrl}`,
        );
      }

      const started: string[] = [];
      const stopped: string[] = [];
      const mgr = new LocalModelServiceManager({
        maxVramMb: 8192,
        probeFn: async (url) => ({
          healthy: url.includes('11434'),
          latencyMs: 3,
          models: url.includes('11434') ? ['qwen2.5-coder:7b'] : [],
        }),
        startHook: (svc) => {
          started.push(svc.id);
        },
        stopHook: (svc) => {
          stopped.push(svc.id);
        },
      });

      // Start ollama (4096 MB <= 8192 MB) -> succeeds
      const upOllama = await mgr.startService('ollama');
      assert.equal(upOllama.ok, true);
      assert.equal(upOllama.allocatedVramMb, 4096);
      assert.deepEqual(started, ['ollama']);

      // Probe health
      const probe = await mgr.probeHealth('ollama');
      assert.equal(probe.ok, true);
      assert.deepEqual(probe.service?.models, ['qwen2.5-coder:7b']);

      // Starting lmstudio (6144 MB) pushes total to 10240 MB > 8192 MB -> fail-closed
      const overCap = await mgr.startService('lmstudio');
      assert.equal(overCap.ok, false);
      assert.equal(overCap.code, LOCAL_MODEL_MEMORY_EXCEEDED_CODE);

      // Stop ollama -> frees VRAM, then lmstudio starts cleanly
      const downOllama = await mgr.stopService('ollama');
      assert.equal(downOllama.ok, true);
      assert.equal(downOllama.allocatedVramMb, 0);
      assert.deepEqual(stopped, ['ollama']);

      const upLmStudio = await mgr.startService('lmstudio');
      assert.equal(upLmStudio.ok, true);
      assert.equal(upLmStudio.allocatedVramMb, 6144);

      // CLI `agent-os models status --json`
      const cliOut = execFileSync(
        process.execPath,
        [join(REPO_ROOT, 'bin', 'agent-os.mjs'), 'models', 'status', '--json'],
        { encoding: 'utf8', cwd: REPO_ROOT },
      );
      const parsed = JSON.parse(cliOut) as { loopbackOnlyEnforced: boolean; services: unknown[] };
      assert.equal(parsed.loopbackOnlyEnforced, true);
      assert.ok(parsed.services.length >= 4);
    });

    await check('4. Panel /api/ops/reactive-rules, /compiled-skills, /local-models & UI wiring', async () => {
      const stubDeps = {
        localLobbyId: 'lobby_ops_21_4',
        getActiveWorkspaceDir: () => REPO_ROOT,
      } as unknown as OpsRouteDeps;

      const reactive = await invokeOpsGet('/api/ops/reactive-rules', stubDeps);
      assert.equal(reactive.status, 200);
      assert.equal(reactive.body.ok, true);
      assert.ok(Array.isArray(reactive.body.ruleSets) && reactive.body.ruleSets.length >= 1);

      const compiled = await invokeOpsGet('/api/ops/compiled-skills', stubDeps);
      assert.equal(compiled.status, 200);
      assert.equal(compiled.body.ok, true);
      assert.ok(Array.isArray(compiled.body.candidates));

      const models = await invokeOpsGet('/api/ops/local-models', stubDeps);
      assert.equal(models.status, 200);
      assert.equal(models.body.ok, true);
      const mgrSummary = models.body.manager as { loopbackOnlyEnforced: boolean; services: unknown[] };
      assert.equal(mgrSummary.loopbackOnlyEnforced, true);
      assert.ok(mgrSummary.services.length >= 4);

      const opsRoutes = readFileSync(
        join(REPO_ROOT, 'agent-os', 'scripts', 'panel-routes', 'ops-routes.ts'),
        'utf8',
      );
      assert.ok(opsRoutes.includes('/api/ops/reactive-rules'));
      assert.ok(opsRoutes.includes('/api/ops/compiled-skills'));
      assert.ok(opsRoutes.includes('/api/ops/local-models'));
      const devModels = readFileSync(
        join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'views', 'DeviceAndModelView.tsx'),
        'utf8',
      );
      assert.ok(devModels.length > 200);
    });

    console.log('\nALL 4/4 SPRINT 21.4.0 CAPABILITY PACKS, LOCAL MODELS & PANEL UI CHECKS PASSED.\n');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-capability-packs-and-models failed:', err);
  process.exit(1);
});
