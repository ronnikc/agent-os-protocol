// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.3.0 PR 1 of 3 verification:
 *   1. Zero-credential env builder & leak blocker (`SANDBOX_CREDENTIAL_LEAK_BLOCKED`)
 *   2. `CredentialIsolatingProxy` (loopback Host check, scoped tokens, expiry,
 *      revocation, target/action scope, SSRF/metadata/redirect blocking, budget
 *      cap, host-side secret injection, zero token/secret leaks in audit/export)
 *   3. `NocaOpenShellAdapter` (HTTPS/mTLS validation, SSRF refusal, disconnect
 *      pause requiring a fresh grant, separated local suspension vs remote kill
 *      ack, Open Protocol v2.0 redacted audit records)
 *   4. Forge inference tuning settings evolution (`kvCacheQuant` memory scaling,
 *      `gpuLayers`, `flashAttention`, `minP`, `systemPrompt`,
 *      `chatTemplateOverride`, digest binding, 400 validation, CLI round-trip)
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CredentialIsolatingProxy,
  NocaAdapterError,
  NocaOpenShellAdapter,
  NOCA_DISCONNECTED_PAUSED_CODE,
  NOCA_GRANT_REQUIRED_CODE,
  NOCA_MTLS_INVALID_CODE,
  NOCA_SSRF_BLOCKED_CODE,
  NOCA_TLS_REQUIRED_CODE,
  SANDBOX_BUDGET_EXCEEDED_CODE,
  SANDBOX_CREDENTIAL_LEAK_BLOCKED_CODE,
  SANDBOX_HOST_HEADER_INVALID_CODE,
  SANDBOX_SCOPE_DENIED_CODE,
  SANDBOX_SSRF_BLOCKED_CODE,
  SANDBOX_TOKEN_EXPIRED_CODE,
  SANDBOX_TOKEN_INVALID_CODE,
  SANDBOX_TOKEN_REVOKED_CODE,
  SandboxCredentialError,
  assertZeroCredentialEnv,
  buildZeroCredentialSandboxEnv,
  inspectEnvForCredentialLeaks,
  validateNocaEndpointUrl,
} from '@agent-os/local-sandbox';
import { ForgeService } from './forge-service.js';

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

async function rawHttp(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; text: string; json: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: options.method ?? 'GET',
    headers: options.headers,
    body: options.body,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // non-JSON
  }
  return { status: res.status, text, json };
}

async function main(): Promise<void> {
  console.log('verify-phase37-noca-proxy — Sprint 37.3.0 PR 1 verification\n');
  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-noca-proxy-'));

  try {
    await check('Zero-credential env builder strips raw keys and blocks leaked secrets in extraSafeEnv', () => {
      const hostEnv: Record<string, string> = {
        PATH: '/usr/bin:/bin',
        HOME: '/home/dev',
        LANG: 'en_US.UTF-8',
        OPENAI_API_KEY: 'sk-openai-super-secret-value-123456',
        ANTHROPIC_API_KEY: 'sk-ant-super-secret-value-123456',
        GEMINI_API_KEY: 'AIzaSyDummyKeyValue123456789012345',
        GH_TOKEN: 'ghp_1234567890abcdefghij123456',
        AWS_SECRET_ACCESS_KEY: 'aws-secret-value',
        CONCORDIUM_SEED_PHRASE: 'alpha beta gamma',
        MY_PRIVATE_KEY: 'deadbeef',
      };
      const clean = buildZeroCredentialSandboxEnv(hostEnv, {
        proxyUrl: 'http://127.0.0.1:48999',
        sessionToken: 'ephemeral-session-token-abc',
        extraSafeEnv: { AGENT_OS_MODE: 'sandbox' },
      });
      assert.equal(clean.PATH, '/usr/bin:/bin');
      assert.equal(clean.AGENT_OS_PROXY_URL, 'http://127.0.0.1:48999');
      assert.equal(clean.AGENT_OS_SESSION_TOKEN, 'ephemeral-session-token-abc');
      assert.equal(clean.AGENT_OS_MODE, 'sandbox');
      for (const secretKey of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GH_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'CONCORDIUM_SEED_PHRASE', 'MY_PRIVATE_KEY']) {
        assert.equal(secretKey in clean, false, `${secretKey} must be stripped`);
      }
      assertZeroCredentialEnv(clean);

      const dirtyCheck = inspectEnvForCredentialLeaks({
        PATH: '/usr/bin',
        HARMLESS_NAME: 'sk-ant-leaked-under-innocuous-key-12345',
        GITHUB_TOKEN: 'ghp_token1234567890123456789',
      });
      assert.equal(dirtyCheck.clean, false);
      assert.deepEqual(dirtyCheck.leakedKeys.sort(), ['GITHUB_TOKEN', 'HARMLESS_NAME']);

      assert.throws(
        () => buildZeroCredentialSandboxEnv(hostEnv, {
          proxyUrl: 'http://127.0.0.1:48999',
          sessionToken: 'tok',
          extraSafeEnv: { NOTE: 'ghp_1234567890abcdefghij123456' },
        }),
        (err: unknown) => err instanceof SandboxCredentialError && err.code === SANDBOX_CREDENTIAL_LEAK_BLOCKED_CODE && !err.message.includes('ghp_1234567890'),
      );
    });

    await check('CredentialIsolatingProxy enforces tokens, scope, SSRF, redirects, budgets, Host header, and redacts secrets', async () => {
      let nowMs = 1_700_000_000_000;
      const upstreamSecret = 'sk-upstream-injected-secret-value-99999';
      let lastUpstreamAuth: string | null = null;
      const proxy = new CredentialIsolatingProxy({
        now: () => nowMs,
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url.includes('redirect.example.com')) {
            return new Response('', { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data/' } });
          }
          const headers = new Headers(init?.headers);
          lastUpstreamAuth = headers.get('authorization');
          return new Response(
            JSON.stringify({ ok: true, echoedSecret: upstreamSecret, echoedToken: headers.get('x-sandbox-token') ?? '' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      });
      const { url: proxyUrl } = await proxy.start();
      try {
        // Invalid non-loopback Host header (DNS rebinding guard)
        const badHostStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
          import('node:http').then(({ request }) => {
            const req = request(`${proxyUrl}/proxy/status`, { headers: { Host: 'evil.example.com' } }, (res) => {
              res.resume();
              resolveStatus(res.statusCode ?? 0);
            });
            req.on('error', rejectStatus);
            req.end();
          });
        });
        assert.equal(badHostStatus, 403);

        // Missing token
        const missing = await rawHttp(`${proxyUrl}/proxy/forward`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://api.example.com/v1/chat', action: 'llm.chat', target: 'model-a' }),
        });
        assert.equal(missing.status, 401);
        assert.equal(missing.json.error, SANDBOX_TOKEN_INVALID_CODE);

        const issued = proxy.issueSessionToken({
          principalId: 'user-1',
          agentId: 'agent-1',
          target: 'model-a',
          allowedHosts: ['api.example.com', 'redirect.example.com'],
          allowedActions: ['llm.chat'],
          ttlMs: 10_000,
          maxRequests: 2,
          injectedHeadersByHost: {
            'api.example.com': { Authorization: `Bearer ${upstreamSecret}` },
          },
        });

        // Happy path injects secret host-side and scrubs echoed secret from response
        const okRes = await rawHttp(`${proxyUrl}/proxy/forward`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Sandbox-Token': issued.token },
          body: JSON.stringify({
            url: 'https://api.example.com/v1/chat',
            action: 'llm.chat',
            target: 'model-a',
            method: 'POST',
            body: { prompt: 'hi' },
          }),
        });
        assert.equal(okRes.status, 200);
        assert.equal(lastUpstreamAuth, `Bearer ${upstreamSecret}`);
        assert.equal(okRes.text.includes(upstreamSecret), false, 'upstream secret must be scrubbed from response');
        assert.equal(okRes.text.includes(issued.token), false, 'session token must be scrubbed from response');

        // Wrong target -> 403
        const wrongTarget = await rawHttp(`${proxyUrl}/proxy/forward`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Sandbox-Token': issued.token },
          body: JSON.stringify({ url: 'https://api.example.com/v1/chat', action: 'llm.chat', target: 'model-b' }),
        });
        assert.equal(wrongTarget.status, 403);
        assert.equal(wrongTarget.json.error, SANDBOX_SCOPE_DENIED_CODE);

        // Wrong action -> 403
        const wrongAction = await rawHttp(`${proxyUrl}/proxy/forward`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Sandbox-Token': issued.token },
          body: JSON.stringify({ url: 'https://api.example.com/v1/chat', action: 'fs.delete', target: 'model-a' }),
        });
        assert.equal(wrongAction.status, 403);
        assert.equal(wrongAction.json.error, SANDBOX_SCOPE_DENIED_CODE);

        // Metadata / SSRF -> 403
        const ssrf = await rawHttp(`${proxyUrl}/proxy/forward`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Sandbox-Token': issued.token },
          body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/', action: 'llm.chat', target: 'model-a' }),
        });
        assert.equal(ssrf.status, 403);
        assert.equal(ssrf.json.error, SANDBOX_SSRF_BLOCKED_CODE);

        // Upstream redirect -> 403
        const redir = await rawHttp(`${proxyUrl}/proxy/forward`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Sandbox-Token': issued.token },
          body: JSON.stringify({ url: 'https://redirect.example.com/step1', action: 'llm.chat', target: 'model-a' }),
        });
        assert.equal(redir.status, 403);
        assert.equal(redir.json.error, SANDBOX_SSRF_BLOCKED_CODE);

        // Request budget cap (maxRequests=2 already consumed by okRes + redir) -> 429
        const overBudget = await rawHttp(`${proxyUrl}/proxy/forward`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Sandbox-Token': issued.token },
          body: JSON.stringify({ url: 'https://api.example.com/v1/chat', action: 'llm.chat', target: 'model-a' }),
        });
        assert.equal(overBudget.status, 429);
        assert.equal(overBudget.json.error, SANDBOX_BUDGET_EXCEEDED_CODE);

        // Expiry -> 401
        nowMs += 20_000;
        const expired = await rawHttp(`${proxyUrl}/proxy/forward`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Sandbox-Token': issued.token },
          body: JSON.stringify({ url: 'https://api.example.com/v1/chat', action: 'llm.chat', target: 'model-a' }),
        });
        assert.equal(expired.status, 401);
        assert.equal(expired.json.error, SANDBOX_TOKEN_EXPIRED_CODE);

        // Revocation -> 401
        const issued2 = proxy.issueSessionToken({
          principalId: 'user-1',
          agentId: 'agent-1',
          target: 'model-a',
          allowedHosts: ['api.example.com'],
          allowedActions: ['llm.chat'],
        });
        assert.equal(proxy.revokeSessionToken(issued2.sessionId, `operator revoked ${issued2.token}`), true);
        const revoked = await rawHttp(`${proxyUrl}/proxy/forward`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Sandbox-Token': issued2.token },
          body: JSON.stringify({ url: 'https://api.example.com/v1/chat', action: 'llm.chat', target: 'model-a' }),
        });
        assert.equal(revoked.status, 401);
        assert.equal(revoked.json.error, SANDBOX_TOKEN_REVOKED_CODE);

        // Audit export must never contain session tokens or injected secrets
        proxy.recordBlockedCredentialLeak(`blocked ${upstreamSecret} and ${issued.token}`);
        const exported = JSON.stringify(proxy.exportAudit());
        assert.equal(exported.includes(issued.token), false, 'exported audit must redact issued token');
        assert.equal(exported.includes(issued2.token), false, 'exported audit must redact revoked token');
        assert.equal(exported.includes(upstreamSecret), false, 'exported audit must redact upstream secret');
        assert.equal(exported.includes(SANDBOX_HOST_HEADER_INVALID_CODE), true);
        assert.equal(proxy.getStatus().blockedCredentialLeaks, 1);
        // zeroSecretEnvVerified is true ONLY after a real sandbox child env was verified clean;
        // this proxy never verified one, so it must be false (previously the suite asserted the
        // inverted meaning "false because a leak was blocked").
        assert.equal(proxy.getStatus().zeroSecretEnvVerified, false);
        assert.equal(proxy.getStatus().lastVerification, null);
      } finally {
        await proxy.stop();
      }
    });

    await check('NocaOpenShellAdapter enforces TLS/mTLS/SSRF, pauses on disconnect requiring fresh grant, and separates kill ack', async () => {
      // TLS / SSRF / mTLS guards
      assert.throws(
        () => validateNocaEndpointUrl('http://noca.example.com'),
        (err: unknown) => err instanceof NocaAdapterError && err.code === NOCA_TLS_REQUIRED_CODE,
      );
      assert.throws(
        () => validateNocaEndpointUrl('https://169.254.169.254/latest/meta-data/'),
        (err: unknown) => err instanceof NocaAdapterError && err.code === NOCA_SSRF_BLOCKED_CODE,
      );
      assert.throws(
        () => validateNocaEndpointUrl('https://10.0.0.5:8443'),
        (err: unknown) => err instanceof NocaAdapterError && err.code === NOCA_SSRF_BLOCKED_CODE,
      );
      assert.throws(
        () => validateNocaEndpointUrl('https://user:pass@noca.example.com'),
        (err: unknown) => err instanceof NocaAdapterError && err.code === NOCA_SSRF_BLOCKED_CODE,
      );
      assert.throws(
        () => new NocaOpenShellAdapter({
          endpointUrl: 'https://noca.example.com',
          mtls: { clientCertPem: 'not-a-cert', clientKeyPem: 'not-a-key' },
        }),
        (err: unknown) => err instanceof NocaAdapterError && err.code === NOCA_MTLS_INVALID_CODE,
      );

      let failNetwork = false;
      let killAckStatus = 200;
      const adapter = new NocaOpenShellAdapter({
        endpointUrl: 'https://noca.example.com',
        initialGrantId: 'grant-1',
        transportImpl: async (req) => {
          if (failNetwork) throw new Error('ECONNRESET upstream lost');
          if (req.url.endsWith('/kill')) {
            return { status: killAckStatus, body: JSON.stringify({ killed: true }) };
          }
          return { status: 200, body: JSON.stringify({ ok: true }) };
        },
      });

      const ok = await adapter.dispatchAction({
        sessionId: 'sess-1',
        grantId: 'grant-1',
        controller: 'browser',
        action: 'navigate',
        payload: { url: 'https://example.org' },
      });
      assert.equal(ok.ok, true);

      // Network failure pauses automation and revokes grant-1
      failNetwork = true;
      await assert.rejects(
        () => adapter.dispatchAction({ sessionId: 'sess-1', grantId: 'grant-1', controller: 'terminal', action: 'exec' }),
        (err: unknown) => err instanceof NocaAdapterError && err.code === NOCA_DISCONNECTED_PAUSED_CODE,
      );
      assert.equal(adapter.isPaused(), true);
      assert.equal(adapter.getConnectionState(), 'paused_on_disconnect');
      assert.equal(adapter.getActiveGrantId(), null);

      // Even after network recovers, automation stays paused and old grant cannot resume
      failNetwork = false;
      await assert.rejects(
        () => adapter.dispatchAction({ sessionId: 'sess-1', grantId: 'grant-1', controller: 'terminal', action: 'exec' }),
        (err: unknown) => err instanceof NocaAdapterError && err.code === NOCA_DISCONNECTED_PAUSED_CODE,
      );
      assert.throws(
        () => adapter.resumeWithFreshGrant('grant-1'),
        (err: unknown) => err instanceof NocaAdapterError && err.code === NOCA_GRANT_REQUIRED_CODE,
      );

      // Fresh grant resumes cleanly
      adapter.resumeWithFreshGrant('grant-2');
      assert.equal(adapter.isPaused(), false);
      const resumed = await adapter.dispatchAction({ sessionId: 'sess-1', grantId: 'grant-2', controller: 'computer', action: 'screenshot' });
      assert.equal(resumed.ok, true);

      // Kill with remote failure separates local suspension from unknown remote ack
      failNetwork = true;
      const kill1 = await adapter.killSession('sess-1');
      assert.ok(kill1.localSuspendedAt);
      assert.equal(kill1.remoteAcknowledged, 'unknown');
      assert.equal(kill1.alreadyKilled, false);

      // Idempotent kill with remote ack
      failNetwork = false;
      killAckStatus = 200;
      const kill2 = await adapter.killSession('sess-1');
      assert.equal(kill2.localSuspendedAt, kill1.localSuspendedAt);
      assert.equal(kill2.remoteAcknowledged, true);
      assert.equal(kill2.alreadyKilled, true);

      const audits = adapter.getAuditRecords();
      // Unverified client-supplied receipt ids are no longer recorded (only verified receipts are;
      // see verify-phase37-noca-hardening for the signed-receipt path).
      assert.ok(audits.some((a) => a.action === 'navigate' && a.outcome === 'ok' && a.receiptId === undefined));
      assert.equal(adapter.verifyAuditChain(), true);
      assert.ok(audits.some((a) => a.outcome === 'unknown'));
      assert.ok(audits.every((a) => a.schema === 'agent-os-noca-audit/v2'));
    });

    await check('Forge inference tuning settings expose kvCacheQuant, gpuLayers, flashAttention, minP, systemPrompt, chatTemplateOverride', async () => {
      const stateDir = join(tmpDir, 'forge-state');
      const svc = new ForgeService({
        stateDir,
        getTrustedSignerKeys: () => [],
        hardwareProbeInput: {
          platform: 'linux',
          arch: 'x64',
          totalRamMb: 65_536,
          cpuModel: 'Test CPU',
          gpus: [{ vendor: 'nvidia', model: 'RTX 4090', vramMb: 24_576, cudaAvailable: true }],
          uvAvailable: true,
        },
      });

      const f16 = await svc.planQuantize({ modelId: 'Qwen/Qwen3-8B', quant: 'Q4_K_M', kvCacheQuant: 'f16', paramsBillions: 8, contextTokens: 32_768 });
      const q8 = await svc.planQuantize({ modelId: 'Qwen/Qwen3-8B', quant: 'Q4_K_M', kvCacheQuant: 'q8_0', paramsBillions: 8, contextTokens: 32_768 });
      const q4 = await svc.planQuantize({ modelId: 'Qwen/Qwen3-8B', quant: 'Q4_K_M', kvCacheQuant: 'q4_0', paramsBillions: 8, contextTokens: 32_768 });
      assert.ok(q8.plan.estimatedKvCacheMb < f16.plan.estimatedKvCacheMb, 'q8_0 KV cache must use less memory than f16');
      assert.ok(q4.plan.estimatedKvCacheMb < q8.plan.estimatedKvCacheMb, 'q4_0 KV cache must use less memory than q8_0');

      const saved = await svc.saveTuningProfile({
        modelId: 'Qwen/Qwen3-8B',
        backend: 'llama-server',
        quant: 'Q4_K_M',
        kvCacheQuant: 'q8_0',
        gpuLayers: 48,
        flashAttention: true,
        contextTokens: 16_384,
        temperature: 0.3,
        topP: 0.9,
        minP: 0.08,
        maxTokens: 2048,
        paramsBillions: 8,
        systemPrompt: 'You are a concise coding assistant.\nFollow repo conventions.',
        chatTemplateOverride: '{% for m in messages %}{{ m.content }}{% endfor %}',
      });
      assert.equal(saved.kvCacheQuant, 'q8_0');
      assert.equal(saved.gpuLayers, 48);
      assert.equal(saved.flashAttention, true);
      // llama.cpp needs flash attention for a quantized V cache: q8_0 + flashAttention:false is refused.
      await assert.rejects(
        () => svc.saveTuningProfile({ modelId: 'Qwen/Qwen3-8B', kvCacheQuant: 'q8_0', flashAttention: false }),
        (err: unknown) => (err as { code?: string }).code === 'FORGE_KV_CACHE_REQUIRES_FLASH_ATTENTION' && (err as { status?: number }).status === 400,
      );
      assert.equal(saved.minP, 0.08);
      assert.equal(saved.systemPrompt?.includes('concise'), true);
      assert.equal(saved.chatTemplateOverride?.includes('messages'), true);

      // Changing minP changes the profileDigest
      const changed = await svc.saveTuningProfile({
        modelId: 'Qwen/Qwen3-8B',
        backend: 'llama-server',
        quant: 'Q4_K_M',
        kvCacheQuant: 'q8_0',
        gpuLayers: 48,
        flashAttention: true,
        contextTokens: 16_384,
        temperature: 0.3,
        topP: 0.9,
        minP: 0.12,
        maxTokens: 2048,
        paramsBillions: 8,
      });
      assert.notEqual(changed.profileDigest, saved.profileDigest);

      // Invalid fields fail closed with 400
      await assert.rejects(() => svc.saveTuningProfile({ modelId: 'm', kvCacheQuant: 'q2_bad' }));
      await assert.rejects(() => svc.saveTuningProfile({ modelId: 'm', gpuLayers: -1 }));
      await assert.rejects(() => svc.saveTuningProfile({ modelId: 'm', flashAttention: 'yes' }));
      await assert.rejects(() => svc.saveTuningProfile({ modelId: 'm', minP: 1.5 }));
      await assert.rejects(() => svc.saveTuningProfile({ modelId: 'm', systemPrompt: 'bad\0null' }));

      // CLI round-trip
      const cliOut = execFileSync(
        process.execPath,
        [
          join(REPO_ROOT, 'bin', 'agent-os.mjs'),
          'forge',
          'tune',
          'save',
          '--model',
          'Qwen/Qwen3-4B',
          '--kv-cache',
          'q4_0',
          '--gpu-layers',
          'auto',
          '--flash-attention',
          '--min-p',
          '0.06',
          '--json',
        ],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, AGENT_OS_FORGE_STATE_DIR: stateDir },
          encoding: 'utf8',
        },
      );
      const cliJson = JSON.parse(cliOut) as { ok: boolean; profile: { kvCacheQuant: string; gpuLayers: string; flashAttention: boolean; minP: number } };
      assert.equal(cliJson.ok, true);
      assert.equal(cliJson.profile.kvCacheQuant, 'q4_0');
      assert.equal(cliJson.profile.gpuLayers, 'auto');
      assert.equal(cliJson.profile.flashAttention, true);
      assert.equal(cliJson.profile.minP, 0.06);

      // CLI: a quantized KV cache with --no-flash-attention fails closed.
      let cliRefused = false;
      try {
        execFileSync(
          process.execPath,
          [join(REPO_ROOT, 'bin', 'agent-os.mjs'), 'forge', 'tune', 'save', '--model', 'Qwen/Qwen3-4B', '--kv-cache', 'q4_0', '--no-flash-attention', '--json'],
          { cwd: REPO_ROOT, env: { ...process.env, AGENT_OS_FORGE_STATE_DIR: stateDir }, encoding: 'utf8', stdio: 'pipe' },
        );
      } catch (err) {
        cliRefused = true;
        const out = String((err as { stdout?: string }).stdout ?? '') + String((err as { stderr?: string }).stderr ?? '');
        assert.match(out, /FORGE_KV_CACHE_REQUIRES_FLASH_ATTENTION/);
      }
      assert.equal(cliRefused, true, 'q4_0 KV cache with --no-flash-attention must be refused by the CLI');
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\nverify-phase37-noca-proxy: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('verify-phase37-noca-proxy crashed:', err);
  process.exit(1);
});
