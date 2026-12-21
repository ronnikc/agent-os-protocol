// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.3.0 review-fix regression suite (PR #677 findings): zero-credential sandbox model
 * wired into the REAL spawn paths, shared TS/Rust secret-env conformance vectors, proxy
 * origin-bound https-only injection, required target scope, audit redaction/truncation, bounded
 * memory, per-turn token lifecycle, connect-time SSRF, upstream deadline/size caps, and the NOCA
 * adapter's IP-parsing SSRF guard, stale-response handling, error bookkeeping, receipt gating,
 * session-bound grants, total deadline and size cap.
 *
 * Everything runs against real loopback HTTP(S) servers and real child processes; the Linux
 * bubblewrap checks run a real `bwrap` sandbox when one is usable on this host and are reported
 * as SKIPPED (not passed) otherwise.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildDecisionReceiptPayload,
  classifySandboxEnvEntry,
  signDecisionReceiptEd25519,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import { execConfinedProcess, resolveOsSandboxExecution } from '@agent-os/adapters';
import {
  CredentialIsolatingProxy,
  MAX_SESSION_TOKEN_TTL_MS,
  NOCA_DISCONNECTED_PAUSED_CODE,
  NOCA_GRANT_REQUIRED_CODE,
  NOCA_MTLS_INVALID_CODE,
  NOCA_RECEIPT_REQUIRED_CODE,
  NOCA_RESPONSE_TOO_LARGE_CODE,
  NOCA_SSRF_BLOCKED_CODE,
  NOCA_STALE_RESPONSE_DISCARDED_CODE,
  NOCA_TLS_REQUIRED_CODE,
  NocaAdapterError,
  NocaOpenShellAdapter,
  SANDBOX_CREDENTIAL_LEAK_BLOCKED_CODE,
  SANDBOX_PROXY_NOT_STARTED_CODE,
  SANDBOX_SCOPE_DENIED_CODE,
  SANDBOX_SESSION_LIMIT_CODE,
  SANDBOX_SSRF_BLOCKED_CODE,
  SANDBOX_TLS_REQUIRED_CODE,
  SANDBOX_TOKEN_REVOKED_CODE,
  SANDBOX_UPSTREAM_TIMEOUT_CODE,
  SANDBOX_UPSTREAM_TOO_LARGE_CODE,
  SandboxCredentialError,
  buildLinuxBwrapArgs,
  buildNocaActionTerms,
  buildZeroCredentialSandboxEnv,
  defaultNocaTransport,
  inspectEnvForCredentialLeaks,
  runSandboxedCommand,
  validateNocaEndpointUrl,
} from '@agent-os/local-sandbox';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const VECTORS_PATH = join(REPO_ROOT, 'packages', 'local-sandbox', 'fixtures', 'sandbox-secret-env-vectors.json');

let passed = 0;
let failed = 0;
let skipped = 0;

async function check(name: string, fn: () => void | Promise<void | 'skip'> | 'skip'): Promise<void> {
  try {
    const r = await fn();
    if (r === 'skip') {
      skipped += 1;
      console.log(`  - SKIPPED ${name}`);
      return;
    }
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

interface Upstream {
  server: Server;
  port: number;
  seen: Array<{ url: string; authorization?: string; host?: string }>;
  close: () => Promise<void>;
}

async function startUpstream(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  tls?: { key: string; cert: string },
): Promise<Upstream> {
  const seen: Upstream['seen'] = [];
  const wrapped = (req: IncomingMessage, res: ServerResponse) => {
    seen.push({ url: req.url ?? '', authorization: req.headers.authorization, host: req.headers.host });
    handler(req, res);
  };
  const server = tls ? createHttpsServer({ key: tls.key, cert: tls.cert }, wrapped) : createHttpServer(wrapped);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    port,
    seen,
    close: () => new Promise<void>((r) => {
      server.closeAllConnections?.();
      server.close(() => r());
    }),
  };
}

async function forward(proxyUrl: string, token: string, body: Record<string, unknown>): Promise<{ status: number; text: string; json: Record<string, unknown> }> {
  const res = await fetch(`${proxyUrl}/proxy/forward`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sandbox-Token': token },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // non-JSON upstream body
  }
  return { status: res.status, text, json };
}

function makeTlsMaterial(dir: string): { key: string; cert: string } | null {
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,DNS:api.internal.test,IP:127.0.0.1',
      '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
    ], { stdio: 'pipe' });
    return { key: readFileSync(join(dir, 'key.pem'), 'utf8'), cert: readFileSync(join(dir, 'cert.pem'), 'utf8') };
  } catch {
    return null;
  }
}

function bwrapUsable(): boolean {
  if (process.platform !== 'linux') return false;
  const r = spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-net', '--unshare-pid', '--dev', '/dev', '--proc', '/proc', '--', '/bin/true'], { stdio: 'pipe', timeout: 5000 });
  return r.status === 0;
}

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const APPROVER_PUB = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const APPROVER_PRIV = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
let receiptCounter = 0;
function signReceipt(termsDigest: string, decision: 'approved' | 'rejected' = 'approved'): DecisionReceipt {
  receiptCounter += 1;
  return signDecisionReceiptEd25519(
    buildDecisionReceiptPayload({
      request_id: `req-noca-${receiptCounter}`,
      lobby_id: 'local',
      agent_id: 'noca-operator',
      decision,
      terms_digest: termsDigest,
      decided_by: 'operator@local',
      decided_at: new Date().toISOString(),
    }),
    { privateKey: APPROVER_PRIV, publicKey: APPROVER_PUB, signerId: 'operator@local' },
  );
}

async function main(): Promise<void> {
  console.log('verify-phase37-noca-hardening — Sprint 37.3.0 PR #677 review-fix regressions\n');
  const tmp = mkdtempSync(join(tmpdir(), 'agent-os-noca-hardening-'));
  const tls = makeTlsMaterial(tmp);
  const canEnvSecrets = {
    OPENAI_API_KEY: 'sk-proj-canary-must-never-reach-child-0123456789',
    AGENT_OS_DEDICATED_PAYER_KEY_HEX: '4f3edf983ac636a65a842ce7c78d9aa706d3b113bce9c46f30d7d21715b23b1d',
    AGENT_OS_WALLET_PASS: 'correct horse battery staple',
    GITHUB_PAT: 'github_pat_11ABCDEFG0123456789_abcdefghijklmnop',
  };

  try {
    // ------------------------------------------------------------------ secret-env vectors (finding 5/11/12)
    await check('Shared TS/Rust secret-env conformance vectors: every vector classified exactly as listed', () => {
      const doc = JSON.parse(readFileSync(VECTORS_PATH, 'utf8')) as { vectors: Array<{ name: string; value: string; sensitive: boolean }> };
      assert.ok(doc.vectors.length >= 30, 'vector file must be loaded');
      const mismatches: string[] = [];
      for (const v of doc.vectors) {
        const c = classifySandboxEnvEntry(v.name, v.value);
        const inspected = inspectEnvForCredentialLeaks({ [v.name]: v.value });
        if (c.sensitive !== v.sensitive) mismatches.push(`${v.name}: classify=${c.sensitive}`);
        if (inspected.clean === v.sensitive) mismatches.push(`${v.name}: inspect.clean=${inspected.clean}`);
      }
      assert.deepEqual(mismatches, []);

      // The builder never passes a sensitive vector; non-sensitive allowlisted ones survive verbatim.
      const host: Record<string, string> = {};
      for (const v of doc.vectors) host[v.name] = v.value;
      const env = buildZeroCredentialSandboxEnv(host, { proxyUrl: 'http://127.0.0.1:1', sessionToken: 'a'.repeat(64), platform: 'linux' });
      for (const v of doc.vectors) {
        if (v.sensitive) assert.equal(v.name in env, false, `${v.name} must not reach the sandbox env`);
      }
      assert.equal(env.PATH, '/home/u/task-runner/bin:/usr/bin:/bin', 'task-runner PATH must not be mistaken for an sk- key');
      assert.equal(env.HOME, '/home/desk-user', 'desk-user HOME must not be mistaken for an sk- key');
      assert.equal(env.TZ, 'Europe/Copenhagen');
      // Windows: case-insensitive allowlist keeps `Path` (exactly one PATH spelling survives).
      const win = buildZeroCredentialSandboxEnv({ Path: 'C:\\Windows\\system32', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\cmd.exe' }, { proxyUrl: 'http://127.0.0.1:1', sessionToken: 't', platform: 'win32' });
      assert.equal(win.Path, 'C:\\Windows\\system32');
      assert.equal(win.SystemRoot, 'C:\\Windows');
      // extraSafeEnv cannot smuggle any vector secret.
      for (const v of doc.vectors.filter((x) => x.sensitive)) {
        assert.throws(
          () => buildZeroCredentialSandboxEnv({}, { proxyUrl: 'http://127.0.0.1:1', sessionToken: 't', extraSafeEnv: { [v.name]: v.value } }),
          (err: unknown) => err instanceof SandboxCredentialError && err.code === SANDBOX_CREDENTIAL_LEAK_BLOCKED_CODE && (v.value.length < 12 || !err.message.includes(v.value)),
        );
      }
    });

    await check('Reserved sandbox-owned names: host copies dropped, builder-set 64-hex token allowed, provider-key value still a leak', () => {
      const hostToken = 'f'.repeat(64);
      const env = buildZeroCredentialSandboxEnv(
        { PATH: '/usr/bin', AGENT_OS_SESSION_TOKEN: hostToken, agent_os_proxy_url: 'http://evil' },
        { proxyUrl: 'http://127.0.0.1:9', sessionToken: 'b'.repeat(64) },
      );
      assert.equal(env.AGENT_OS_SESSION_TOKEN, 'b'.repeat(64));
      assert.equal(env.AGENT_OS_PROXY_URL, 'http://127.0.0.1:9');
      assert.equal('agent_os_proxy_url' in env, false);
      assert.equal(inspectEnvForCredentialLeaks({ AGENT_OS_SESSION_TOKEN: 'c'.repeat(64) }).clean, true);
      const bad = inspectEnvForCredentialLeaks({ AGENT_OS_PROXY_URL: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz' });
      assert.equal(bad.clean, false);
      assert.deepEqual(bad.leaks, [{ name: 'AGENT_OS_PROXY_URL', reason: 'sensitive-value-format' }]);
    });

    // ------------------------------------------------------------------ real spawn path (finding 1/13, AC1)
    await check('runSandboxedCommand (real child): zero raw secrets, per-turn token injected, verification recorded, token revoked at turn end and redacted from output', async () => {
      const upstream = await startUpstream((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, reply: 'hello from upstream' }));
      });
      const proxy = new CredentialIsolatingProxy({ allowLoopbackHttp: true });
      await proxy.start();
      const prev: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(canEnvSecrets)) {
        prev[k] = process.env[k];
        process.env[k] = v;
      }
      const work = join(tmp, 'spawn-work');
      mkdirSync(work, { recursive: true });
      try {
        const before = proxy.getStatus();
        assert.equal(before.zeroSecretEnvVerified, false, 'never verified ⇒ false');
        assert.equal(before.lastVerification, null);
        // The check-env helper is a pure dry-run: no counters move.
        const dry = inspectEnvForCredentialLeaks({ ...canEnvSecrets, PATH: '/usr/bin' });
        assert.equal(dry.clean, false);
        assert.equal(dry.leaks.length, 4);
        assert.deepEqual(proxy.getStatus(), before);

        const childScript = `
          const env = process.env;
          const token = env.AGENT_OS_SESSION_TOKEN || '';
          (async () => {
            const r = await fetch(env.AGENT_OS_PROXY_URL + '/proxy/forward', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Sandbox-Token': token },
              body: JSON.stringify({ url: 'http://127.0.0.1:${upstream.port}/v1/chat', action: 'llm.chat', target: 'model-a' }),
            });
            console.log(JSON.stringify({
              keys: Object.keys(env).sort(),
              values: Object.values(env),
              echoToken: token,
              proxyStatus: r.status,
              proxyBody: await r.text(),
            }));
          })();`;
        const res = await runSandboxedCommand({
          command: process.execPath,
          args: ['-e', childScript],
          sandboxWorkDir: work,
          useNativeConfinement: false,
          timeoutMs: 15_000,
          credentialProxy: proxy,
          credentialScope: {
            principalId: 'user-1',
            agentId: 'agent-1',
            target: 'model-a',
            allowedHosts: ['127.0.0.1'],
            allowedActions: ['llm.chat'],
          },
        });
        assert.equal(res.exitCode, 0, res.stderr);
        const out = JSON.parse(res.stdout.trim()) as { keys: string[]; values: string[]; echoToken: string; proxyStatus: number; proxyBody: string };
        for (const k of Object.keys(canEnvSecrets)) assert.equal(out.keys.includes(k), false, `${k} leaked into child env`);
        for (const v of Object.values(canEnvSecrets)) assert.equal(out.values.includes(v), false, 'secret value leaked into child env');
        assert.ok(out.keys.includes('AGENT_OS_SESSION_TOKEN') && out.keys.includes('AGENT_OS_PROXY_URL'));
        assert.equal(out.echoToken, '[REDACTED_SESSION_TOKEN]', 'the per-turn token must be redacted from captured child stdout');
        assert.equal(out.proxyStatus, 200, out.proxyBody);
        assert.match(out.proxyBody, /hello from upstream/);

        const after = proxy.getStatus();
        assert.equal(after.zeroSecretEnvVerified, true, 'a real child env was verified clean');
        assert.equal(after.lastVerification?.leakCount, 0);
        assert.equal(after.lastVerification?.source, 'local-sandbox:runSandboxedCommand');
        assert.equal(after.activeSessions, 0, 'per-turn token must be revoked when the turn ends');
        assert.equal(after.revokedSessions, 1);
        const audit = JSON.stringify(proxy.exportAudit());
        for (const v of Object.values(canEnvSecrets)) assert.equal(audit.includes(v), false);
      } finally {
        for (const [k, v] of Object.entries(prev)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        await proxy.stop();
        await upstream.close();
      }
    });

    await check('resolveOsSandboxExecution plans: zero-credential env + masks for .env / .env.* (templates readable) + honest network mode', () => {
      const ws = join(tmp, 'plan-ws');
      mkdirSync(join(ws, 'sub', '.ssh'), { recursive: true });
      writeFileSync(join(ws, '.env'), 'ANTHROPIC_API_KEY=sk-ant-api03-planleakplanleakplanleak\n');
      writeFileSync(join(ws, '.env.local'), 'X=1\n');
      writeFileSync(join(ws, '.env.example'), 'ANTHROPIC_API_KEY=\n');
      const plan = resolveOsSandboxExecution({
        workspaceRoot: ws,
        command: '/bin/sh',
        args: ['-c', 'true'],
        tier: 'os-native-strict',
        platform: 'linux',
        allowNetwork: false,
        env: { PATH: '/usr/bin', ...canEnvSecrets },
        probeOverride: { nativeAvailable: true, binaryPath: '/usr/bin/bwrap' },
        proxySession: { proxyUrl: 'http://127.0.0.1:4555', sessionToken: 'd'.repeat(64), proxySocketPath: join(tmp, 'proxy.sock') },
      });
      assert.equal(plan.ok, true);
      if (!plan.ok) return;
      for (const k of Object.keys(canEnvSecrets)) assert.equal(k in plan.env, false);
      assert.equal(plan.env.AGENT_OS_PROXY_SOCKET, '/run/agent-os/proxy.sock');
      assert.equal(plan.env.AGENT_OS_SESSION_TOKEN, 'd'.repeat(64));
      assert.equal(plan.zeroCredentialVerification.leakCount, 0);
      assert.deepEqual(plan.network, { networkMode: 'proxy-socket-only', proxyReachable: true, unrestrictedEgress: false });
      const args = plan.args.join(' ');
      if (process.platform === 'linux') {
        // Workspace secret files are only scanned when the plan targets the host platform.
        assert.ok(args.includes(`--ro-bind /dev/null ${join(ws, '.env')}`));
        assert.ok(args.includes(`--ro-bind /dev/null ${join(ws, '.env.local')}`));
        assert.ok(!args.includes('.env.example'), 'templates stay readable');
        assert.ok(args.includes(`--tmpfs ${join(ws, 'sub', '.ssh')}`));
      } else {
        // A Linux plan built on another host cannot scan the workspace, so it must not claim masks.
        assert.deepEqual(plan.maskedSecretPaths, []);
        assert.ok(!args.includes('/dev/null'), 'no mask is claimed for a foreign-platform plan');
      }
      assert.ok(args.includes(`--bind ${join(tmp, 'proxy.sock')} /run/agent-os/proxy.sock`));
      assert.ok(plan.args.indexOf('--unshare-net') > 0);

      const open = resolveOsSandboxExecution({ workspaceRoot: ws, command: '/bin/true', tier: 'os-native', platform: 'linux', allowNetwork: true, env: {}, probeOverride: { nativeAvailable: true } });
      assert.equal(open.ok && open.network.networkMode, 'unrestricted');
      assert.equal(open.ok && open.network.unrestrictedEgress, true);
      const isolated = resolveOsSandboxExecution({ workspaceRoot: ws, command: '/bin/true', tier: 'os-native', platform: 'linux', allowNetwork: false, env: {}, probeOverride: { nativeAvailable: true } });
      assert.deepEqual(isolated.ok && isolated.network, { networkMode: 'isolated', proxyReachable: false, unrestrictedEgress: false });
      const snap = resolveOsSandboxExecution({ workspaceRoot: ws, command: '/bin/true', tier: 'snapshot', env: {} });
      assert.equal(snap.ok && snap.network.networkMode, 'unrestricted', 'snapshot tier must not claim network confinement');
      const mac = resolveOsSandboxExecution({ workspaceRoot: ws, command: '/bin/true', tier: 'os-native', platform: 'darwin', allowNetwork: false, env: {}, probeOverride: { nativeAvailable: true, binaryPath: '/usr/bin/sandbox-exec' }, proxySession: { proxyUrl: 'http://127.0.0.1:4555', sessionToken: 'e'.repeat(64) } });
      assert.ok(mac.ok && mac.seatbeltProfile!.includes('(allow network-outbound (remote ip "localhost:4555"))'));
      assert.ok(mac.ok && mac.seatbeltProfile!.includes('\\.env'));
      assert.ok(mac.ok && mac.seatbeltProfile!.indexOf('\\.env') > mac.seatbeltProfile!.indexOf('(subpath "' + ws + '")'), 'secret masks must follow the workspace allow rule');

      const local = buildLinuxBwrapArgs({ sandboxWorkDir: ws, command: 'sh', args: [], isolateNetwork: true, proxySocketPath: '/tmp/x.sock' }).join(' ');
      assert.ok(local.includes('--ro-bind /dev/null /workspace/.env '));
      assert.ok(local.includes('--bind /tmp/x.sock /run/agent-os/proxy.sock'));
    });

    await check('Linux bwrap (real sandbox): .env masked, template readable, env credential-free, proxy reachable ONLY via bind-mounted socket with --unshare-net', async () => {
      if (!bwrapUsable()) return 'skip';
      const upstream = await startUpstream((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sawAuth: Boolean(req.headers.authorization) }));
      });
      const sock = join(tmp, 'px.sock');
      const proxy = new CredentialIsolatingProxy({ allowLoopbackHttp: true, socketPath: sock });
      await proxy.start();
      const ws = join(tmp, 'bwrap-ws');
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, '.env'), 'ANTHROPIC_API_KEY=sk-ant-api03-bwrapcanarybwrapcanary0000\n');
      writeFileSync(join(ws, '.env.example'), 'TEMPLATE_OK=1\n');
      try {
        const script = [
          'echo "ENV_FILE=[$(cat .env 2>&1)]"',
          'echo "TEMPLATE=[$(cat .env.example)]"',
          'echo "SOCKET=$AGENT_OS_PROXY_SOCKET"',
          `curl -s --max-time 5 --unix-socket "$AGENT_OS_PROXY_SOCKET" -H "X-Sandbox-Token: $AGENT_OS_SESSION_TOKEN" -H 'Content-Type: application/json' -d '{"url":"http://127.0.0.1:${upstream.port}/v1","action":"llm.chat","target":"model-a"}' http://localhost/proxy/forward; echo`,
          `curl -s --max-time 3 http://127.0.0.1:${upstream.port}/direct >/dev/null 2>&1 && echo DIRECT=reachable || echo DIRECT=blocked`,
          'env',
        ].join('; ');
        const res = await execConfinedProcess({
          workspaceRoot: ws,
          command: '/bin/sh',
          args: ['-c', script],
          tier: 'os-native-strict',
          allowNetwork: false,
          env: { PATH: '/usr/bin:/bin', ...canEnvSecrets },
          timeoutMs: 20_000,
          credentialBroker: proxy,
          credentialScope: {
            principalId: 'user-1',
            agentId: 'agent-1',
            target: 'model-a',
            allowedHosts: ['127.0.0.1'],
            allowedActions: ['llm.chat'],
          },
        });
        assert.equal(res.ok, true, `${res.stderr} ${res.error ?? ''}`);
        assert.equal(res.backend, 'linux-bubblewrap');
        assert.deepEqual(res.network, { networkMode: 'proxy-socket-only', proxyReachable: true, unrestrictedEgress: false });
        assert.ok(!res.stdout.includes('bwrapcanary'), '.env content must be masked inside the sandbox');
        // Masked either as an empty /dev/null bind or (on nodev mounts) as an unreadable node — never the content.
        assert.match(res.stdout, /ENV_FILE=\[(?:|cat: \.env: Permission denied)\]/);
        assert.match(res.stdout, /TEMPLATE=\[TEMPLATE_OK=1\]/);
        assert.match(res.stdout, /SOCKET=\/run\/agent-os\/proxy\.sock/);
        assert.match(res.stdout, /"ok":true/, 'proxy must be reachable through the socket');
        assert.match(res.stdout, /DIRECT=blocked/, 'direct egress must be blocked by --unshare-net');
        for (const [k, v] of Object.entries(canEnvSecrets)) {
          assert.equal(res.stdout.includes(`${k}=`), false, `${k} leaked`);
          assert.equal(res.stdout.includes(v), false);
        }
        assert.match(res.stdout, /AGENT_OS_SESSION_TOKEN=\[REDACTED[^\]]*\]\n/, 'token redacted from captured output');
        const st = proxy.getStatus();
        assert.equal(st.zeroSecretEnvVerified, true);
        assert.equal(st.lastVerification?.source, 'adapters:spawnConfinedProcess');
        assert.equal(st.activeSessions, 0, 'token revoked when the confined child exits');
      } finally {
        await proxy.stop();
        await upstream.close();
      }
    });

    // ------------------------------------------------------------------ proxy (findings 2, 3, 6, 10, nits)
    await check('Proxy: credentials injected only for the exact https origin; http refused without opt-in; :8080 gets no key', async () => {
      const calls: Array<{ url: string; auth: string | null }> = [];
      const proxy = new CredentialIsolatingProxy({
        fetchImpl: async (u, init) => {
          calls.push({ url: String(u), auth: new Headers(init?.headers).get('authorization') });
          return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
        },
      });
      const { url } = await proxy.start();
      try {
        const t = proxy.issueSessionToken({
          principalId: 'p', agentId: 'a', target: 'openai', allowedHosts: ['api.openai.com'], allowedActions: ['llm.chat'],
          injectedHeadersByHost: { 'api.openai.com': { Authorization: 'Bearer sk-proj-REALKEYREALKEYREALKEY' } },
        });
        const plain = await forward(url, t.token, { url: 'http://api.openai.com/v1/chat/completions', action: 'llm.chat', target: 'openai' });
        assert.equal(plain.status, 403);
        assert.equal(plain.json.error, SANDBOX_TLS_REQUIRED_CODE);
        assert.equal(calls.length, 0, 'plaintext request must never reach upstream');
        const otherPort = await forward(url, t.token, { url: 'https://api.openai.com:8080/x', action: 'llm.chat', target: 'openai' });
        assert.equal(otherPort.status, 200);
        assert.equal(calls.at(-1)!.auth, null, 'a different port is a different origin: no credential');
        const good = await forward(url, t.token, { url: 'https://api.openai.com/v1/chat', action: 'llm.chat', target: 'openai' });
        assert.equal(good.status, 200);
        assert.equal(calls.at(-1)!.auth, 'Bearer sk-proj-REALKEYREALKEYREALKEY');
        assert.throws(
          () => proxy.issueSessionToken({ principalId: 'p', agentId: 'a', target: 't', allowedHosts: [], allowedActions: [], injectedHeadersByHost: { 'http://api.openai.com': { Authorization: 'x' } } }),
          (err: unknown) => err instanceof SandboxCredentialError && err.code === SANDBOX_TLS_REQUIRED_CODE,
        );
      } finally {
        await proxy.stop();
      }
    });

    await check('Proxy: target is required (omitted target refused, upstream never called)', async () => {
      const upstream = await startUpstream((_q, r) => { r.writeHead(200); r.end('{}'); });
      const proxy = new CredentialIsolatingProxy({ allowLoopbackHttp: true });
      const { url } = await proxy.start();
      try {
        const t = proxy.issueSessionToken({ principalId: 'p', agentId: 'a', target: 'model-a', allowedHosts: ['127.0.0.1'], allowedActions: ['llm.chat'] });
        const noTarget = await forward(url, t.token, { url: `http://127.0.0.1:${upstream.port}/v1`, action: 'llm.chat' });
        assert.equal(noTarget.status, 403);
        assert.equal(noTarget.json.error, SANDBOX_SCOPE_DENIED_CODE);
        assert.equal(upstream.seen.length, 0);
        const ok = await forward(url, t.token, { url: `http://127.0.0.1:${upstream.port}/v1`, action: 'llm.chat', target: 'model-a' });
        assert.equal(ok.status, 200);
      } finally {
        await proxy.stop();
        await upstream.close();
      }
    });

    await check('Proxy: every audit/export string field is redacted and length-capped (token/secret in action & target, 900k action)', async () => {
      const SECRET = 'sk-live-upstream-secret-ABCDEFGHIJKLMNOP';
      const upstream = await startUpstream((_q, r) => { r.writeHead(200); r.end('{}'); });
      const proxy = new CredentialIsolatingProxy({ allowLoopbackHttp: true });
      const { url } = await proxy.start();
      try {
        const tok = proxy.issueSessionToken({
          principalId: 'p', agentId: 'a', target: 'model-a', allowedHosts: ['127.0.0.1'], allowedActions: ['llm.chat'],
          injectedHeadersByHost: { [`http://127.0.0.1:${upstream.port}`]: { Authorization: `Bearer ${SECRET}` } },
        });
        await forward(url, tok.token, { url: `http://127.0.0.1:${upstream.port}/v1`, action: `leak:${tok.token}`, target: 'model-a' });
        await forward(url, tok.token, { url: `http://127.0.0.1:${upstream.port}/v1`, action: 'llm.chat', target: `t:${SECRET}` });
        await forward(url, tok.token, { url: `http://127.0.0.1:${upstream.port}/v1`, action: 'A'.repeat(900_000), target: 'model-a' });
        const ok = await forward(url, tok.token, { url: `http://127.0.0.1:${upstream.port}/v1`, action: 'llm.chat', target: 'model-a' });
        assert.equal(ok.status, 200);
        assert.equal(upstream.seen.at(-1)!.authorization, `Bearer ${SECRET}`, 'explicit loopback origin injection works with opt-in');
        const exported = JSON.stringify(proxy.exportAudit());
        assert.equal(exported.includes(tok.token), false);
        assert.equal(exported.includes(SECRET), false);
        for (const e of proxy.getAuditLog()) {
          for (const [k, v] of Object.entries(e)) {
            if (typeof v === 'string') assert.ok(v.length <= 400, `${k} length ${v.length} must be capped`);
          }
          if (e.action) assert.ok(e.action.length <= 128);
          if (e.target) assert.ok(e.target.length <= 128);
        }
      } finally {
        await proxy.stop();
        await upstream.close();
      }
    });

    await check('Proxy: per-turn token lifecycle — default 5 min, hard cap 15 min (configurable lower), endTurn revokes, dead sessions pruned, live sessions capped', async () => {
      let nowMs = 1_800_000_000_000;
      const proxy = new CredentialIsolatingProxy({ now: () => nowMs });
      assert.throws(
        () => proxy.issueSessionToken({ principalId: 'p', agentId: 'a', target: 't', allowedHosts: [], allowedActions: [] }),
        (err: unknown) => err instanceof SandboxCredentialError && err.code === SANDBOX_PROXY_NOT_STARTED_CODE,
        'issuing before start() must not hand out a ":0" proxy URL',
      );
      const { url } = await proxy.start();
      try {
        const spec = { principalId: 'p', agentId: 'a', target: 't', allowedHosts: ['api.example.com'], allowedActions: ['x'] };
        const d = proxy.issueSessionToken(spec);
        assert.equal(Date.parse(d.expiresAt) - nowMs, 5 * 60 * 1000);
        const big = proxy.issueSessionToken({ ...spec, ttlMs: 24 * 60 * 60 * 1000 });
        assert.equal(Date.parse(big.expiresAt) - nowMs, MAX_SESSION_TOKEN_TTL_MS);
        assert.equal(MAX_SESSION_TOKEN_TTL_MS, 15 * 60 * 1000);
        assert.ok(new URL(d.proxyUrl).port !== '0');
        assert.equal(proxy.endTurn(d.sessionId), true);
        const dead = await forward(url, d.token, { url: 'https://api.example.com/', action: 'x', target: 't' });
        assert.equal(dead.json.error, SANDBOX_TOKEN_REVOKED_CODE);
        const lower = new CredentialIsolatingProxy({ maxTtlMs: 60_000, now: () => nowMs });
        await lower.start();
        const l = lower.issueSessionToken({ ...spec, ttlMs: 10 * 60 * 1000 });
        assert.equal(Date.parse(l.expiresAt) - nowMs, 60_000);
        await lower.stop();

        for (let i = 0; i < 50; i += 1) proxy.issueSessionToken({ ...spec, ttlMs: 1000 });
        assert.ok(proxy.trackedSessionCount >= 52);
        nowMs += 16 * 60 * 1000 + 10 * 60 * 1000;
        proxy.getStatus();
        assert.equal(proxy.trackedSessionCount, 0, 'expired/revoked sessions must be pruned');
        // A pruned token is still redacted (bounded ring).
        assert.equal(proxy.redactSensitiveAndSessionTokens(`x ${d.token} y`).includes(d.token), false);
        for (let i = 0; i < 1024; i += 1) proxy.issueSessionToken(spec);
        assert.throws(
          () => proxy.issueSessionToken(spec),
          (err: unknown) => err instanceof SandboxCredentialError && err.code === SANDBOX_SESSION_LIMIT_CODE,
        );
      } finally {
        await proxy.stop();
      }
    });

    await check('Proxy: real-IP SSRF (no prefix over-blocking of 10.example.com; mapped metadata IPv6 blocked) and connect-time resolved-address guard', async () => {
      const proxyA = new CredentialIsolatingProxy({ fetchImpl: async () => new Response('{"ok":true}', { status: 200 }) });
      const { url: urlA } = await proxyA.start();
      try {
        const t = proxyA.issueSessionToken({ principalId: 'p', agentId: 'a', target: 't', allowedHosts: ['.example.com', '0.pool.ntp.org'], allowedActions: ['x'] });
        assert.equal((await forward(urlA, t.token, { url: 'https://10.example.com/', action: 'x', target: 't' })).status, 200);
        assert.equal((await forward(urlA, t.token, { url: 'https://0.pool.ntp.org/', action: 'x', target: 't' })).status, 200);
        for (const bad of ['https://10.0.0.1/', 'https://[::ffff:169.254.169.254]/', 'https://metadata.google.internal./', 'https://2130706433/']) {
          const r = await forward(urlA, t.token, { url: bad, action: 'x', target: 't' });
          assert.equal(r.status, 403, bad);
          assert.equal(r.json.error, SANDBOX_SSRF_BLOCKED_CODE, bad);
        }
      } finally {
        await proxyA.stop();
      }
      // Default transport: an allowlisted name that RESOLVES to a private address is refused at connect.
      const proxyB = new CredentialIsolatingProxy({
        lookupImpl: ((host: string, _opts: unknown, cb: (e: null, a: Array<{ address: string; family: number }>) => void) =>
          cb(null, [{ address: host === 'api.internal.test' ? '10.0.0.5' : '93.184.216.34', family: 4 }])) as never,
      });
      const { url: urlB } = await proxyB.start();
      try {
        const t = proxyB.issueSessionToken({ principalId: 'p', agentId: 'a', target: 't', allowedHosts: ['api.internal.test'], allowedActions: ['x'] });
        const r = await forward(urlB, t.token, { url: 'https://api.internal.test/v1', action: 'x', target: 't' });
        assert.equal(r.status, 403, r.text);
        assert.equal(r.json.error, SANDBOX_SSRF_BLOCKED_CODE);
      } finally {
        await proxyB.stop();
      }
    });

    await check('Proxy: real HTTPS upstream — injection over TLS, explicitly allowed private resolution, real redirect blocked', async () => {
      if (!tls) return 'skip';
      const up = await startUpstream((req, res) => {
        if (req.url === '/redir') {
          res.writeHead(302, { Location: 'http://169.254.169.254/' });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, auth: req.headers.authorization ?? null }));
      }, tls);
      const proxy = new CredentialIsolatingProxy({
        upstreamCa: tls.cert,
        privateResolutionAllowedHosts: ['api.internal.test'],
        lookupImpl: ((_h: string, _o: unknown, cb: (e: null, a: Array<{ address: string; family: number }>) => void) => cb(null, [{ address: '127.0.0.1', family: 4 }])) as never,
      });
      const { url } = await proxy.start();
      try {
        const t = proxy.issueSessionToken({
          principalId: 'p', agentId: 'a', target: 't', allowedHosts: ['api.internal.test'], allowedActions: ['x'],
          injectedHeadersByHost: { [`https://api.internal.test:${up.port}`]: { Authorization: 'Bearer sk-tls-injected-secret-0000000' } },
        });
        const r = await forward(url, t.token, { url: `https://api.internal.test:${up.port}/v1`, action: 'x', target: 't' });
        assert.equal(r.status, 200, r.text);
        assert.equal(up.seen.at(-1)!.authorization, 'Bearer sk-tls-injected-secret-0000000');
        assert.equal(r.text.includes('sk-tls-injected-secret'), false, 'echoed secret redacted');
        const redir = await forward(url, t.token, { url: `https://api.internal.test:${up.port}/redir`, action: 'x', target: 't' });
        assert.equal(redir.status, 403);
        assert.equal(redir.json.error, SANDBOX_SSRF_BLOCKED_CODE);
      } finally {
        await proxy.stop();
        await up.close();
      }
    });

    await check('Proxy: upstream TOTAL deadline (504) and response size cap (502, never truncated)', async () => {
      const up = await startUpstream((req, res) => {
        if (req.url === '/slow') {
          res.writeHead(200);
          const iv = setInterval(() => res.write('x'), 50);
          res.on('close', () => clearInterval(iv));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('y'.repeat(200 * 1024));
      });
      const proxy = new CredentialIsolatingProxy({ allowLoopbackHttp: true, upstreamTimeoutMs: 400, maxResponseBytes: 64 * 1024 });
      const { url } = await proxy.start();
      try {
        const t = proxy.issueSessionToken({ principalId: 'p', agentId: 'a', target: 't', allowedHosts: ['127.0.0.1'], allowedActions: ['x'] });
        const started = Date.now();
        const slow = await forward(url, t.token, { url: `http://127.0.0.1:${up.port}/slow`, action: 'x', target: 't' });
        assert.equal(slow.status, 504);
        assert.equal(slow.json.error, SANDBOX_UPSTREAM_TIMEOUT_CODE);
        assert.ok(Date.now() - started < 3000, 'trickling upstream must hit the total deadline');
        const big = await forward(url, t.token, { url: `http://127.0.0.1:${up.port}/big`, action: 'x', target: 't' });
        assert.equal(big.status, 502);
        assert.equal(big.json.error, SANDBOX_UPSTREAM_TOO_LARGE_CODE);
      } finally {
        await proxy.stop();
        await up.close();
      }
    });

    await check('Proxy: IPv6 loopback bind produces a parseable bracketed listenUrl', async () => {
      const p = new CredentialIsolatingProxy({ bindHost: '::1' });
      try {
        await p.start();
      } catch {
        return 'skip';
      }
      try {
        const u = new URL(p.listenUrl!);
        assert.equal(u.hostname, '[::1]');
        const st = await fetch(`${p.listenUrl}/proxy/status`, { headers: { Host: '[::1]' } });
        assert.equal(st.status, 200);
      } finally {
        await p.stop();
      }
    });

    await check('Proxy: recordSandboxEnvVerification — leak ⇒ zeroSecretEnvVerified false + blocked counter; clean ⇒ true', async () => {
      const p = new CredentialIsolatingProxy();
      p.recordSandboxEnvVerification({ verifiedAt: new Date().toISOString(), leakCount: 0, source: 'test' });
      assert.equal(p.getStatus().zeroSecretEnvVerified, true);
      p.recordSandboxEnvVerification({ verifiedAt: new Date().toISOString(), leakCount: 2, source: 'test' });
      const st = p.getStatus();
      assert.equal(st.zeroSecretEnvVerified, false);
      assert.equal(st.blockedCredentialLeaks, 1);
      assert.equal(st.lastVerification?.leakCount, 2);
    });

    // ------------------------------------------------------------------ NOCA (findings 7, 8, 9, AC3/4)
    await check('NOCA endpoint SSRF: IP-parsed guard blocks mapped/ULA/link-local/CGNAT/unspecified/metadata/loopback forms; loopback only with opt-in; no secrets in errors', () => {
      for (const u of [
        'https://[::ffff:169.254.169.254]/', 'https://[::ffff:a9fe:a9fe]/', 'https://[::ffff:127.0.0.1]/', 'https://[::ffff:10.0.0.1]/',
        'https://[fd12:3456::1]/', 'https://[fe90::1]/', 'https://[::]/', 'https://100.64.0.1/', 'https://169.254.170.2/',
        'https://metadata.google.internal./', 'https://[fd00:ec2:0::254]/', 'https://0.0.0.0/', 'https://instance-data/',
        'https://2130706433/', 'https://0x7f.1/', 'https://localhost/', 'https://127.0.0.1:2375/',
      ]) {
        assert.throws(() => validateNocaEndpointUrl(u), (err: unknown) => err instanceof NocaAdapterError && err.code === NOCA_SSRF_BLOCKED_CODE, u);
      }
      assert.equal(validateNocaEndpointUrl('https://127.0.0.1:8443/', { allowLoopback: true }).hostname, '127.0.0.1');
      assert.throws(() => validateNocaEndpointUrl('http://127.0.0.1:8443/', { allowLoopback: true }), (e: unknown) => e instanceof NocaAdapterError && e.code === NOCA_TLS_REQUIRED_CODE);
      assert.equal(validateNocaEndpointUrl('https://noca.example.com/').hostname, 'noca.example.com');
      assert.throws(() => validateNocaEndpointUrl('https://10.1.2.3/'));
      assert.equal(validateNocaEndpointUrl('https://10.1.2.3/', { allowPrivateNetwork: true }).hostname, '10.1.2.3');
      try {
        validateNocaEndpointUrl('https://user:sk-ant-secretsecretsecret@[bad');
        assert.fail('must throw');
      } catch (err) {
        assert.ok(err instanceof NocaAdapterError);
        assert.equal(err.message.includes('sk-ant-secret'), false, 'raw URL with credentials must not be echoed');
      }
      assert.throws(
        () => new NocaOpenShellAdapter({
          endpointUrl: 'http://127.0.0.1:9',
          allowLoopbackHttp: true,
          mtls: { clientCertPem: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----', clientKeyPem: '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----' },
        }),
        (err: unknown) => err instanceof NocaAdapterError && err.code === NOCA_MTLS_INVALID_CODE,
        'mTLS must never be silently dropped for a plaintext endpoint',
      );
    });

    await check('NOCA default transport: resolved private address refused at connect; real redirect, size cap and TOTAL deadline fail closed with bookkeeping', async () => {
      await assert.rejects(
        () => defaultNocaTransport({
          url: 'https://noca.test/v1', method: 'GET', headers: {}, timeoutMs: 2000, maxResponseBytes: 1024, netPolicy: {},
          resolver: ((_h: string, _o: unknown, cb: (e: null, a: Array<{ address: string; family: number }>) => void) => cb(null, [{ address: '10.1.2.3', family: 4 }])) as never,
        }),
        (err: unknown) => err instanceof NocaAdapterError && err.code === NOCA_SSRF_BLOCKED_CODE,
      );
      const up = await startUpstream((req, res) => {
        if (req.url?.includes('redirect')) { res.writeHead(302, { Location: 'http://169.254.169.254/' }); res.end(); return; }
        if (req.url?.includes('big')) { res.writeHead(200); res.end('z'.repeat(300 * 1024)); return; }
        if (req.url?.includes('trickle')) { res.writeHead(200); const iv = setInterval(() => res.write(' '), 50); res.on('close', () => clearInterval(iv)); return; }
        res.writeHead(200); res.end('{}');
      });
      try {
        const mk = (grant: string, extra: Partial<ConstructorParameters<typeof NocaOpenShellAdapter>[0]> = {}) => new NocaOpenShellAdapter({
          endpointUrl: `http://127.0.0.1:${up.port}`, allowLoopbackHttp: true, initialGrantId: grant, timeoutMs: 400, maxResponseBytes: 64 * 1024, ...extra,
        });
        for (const [sid, code] of [['redirect', NOCA_SSRF_BLOCKED_CODE], ['big', NOCA_RESPONSE_TOO_LARGE_CODE], ['trickle', NOCA_DISCONNECTED_PAUSED_CODE]] as const) {
          const a = mk(`g-${sid}`);
          const started = Date.now();
          await assert.rejects(
            () => a.dispatchAction({ sessionId: sid, grantId: `g-${sid}`, controller: 'terminal', action: 'exec' }),
            (err: unknown) => err instanceof NocaAdapterError && err.code === code,
            sid,
          );
          assert.ok(Date.now() - started < 3000, `${sid}: total deadline`);
          assert.equal(a.isPaused(), true, `${sid}: adapter must pause`);
          assert.equal(a.getActiveGrantId(), null, `${sid}: grant revoked`);
          assert.equal(a.getInFlightCount(), 0, `${sid}: in-flight op settled`);
          const recs = a.getAuditRecords();
          assert.equal(recs.length, 1, `${sid}: audited`);
          assert.notEqual(recs[0]!.outcome, 'ok');
        }
      } finally {
        await up.close();
      }
    });

    await check('NOCA: a response arriving after Kill or pause is discarded (never ok, never flips state); kill reports in-flight outcomes honestly', async () => {
      let release: (() => void) | null = null;
      let killBody = '{}';
      const a = new NocaOpenShellAdapter({
        endpointUrl: 'https://noca.example.com',
        initialGrantId: 'g1',
        transportImpl: async (req) => {
          if (req.url.endsWith('/kill')) return { status: 200, body: killBody };
          await new Promise<void>((r) => { release = r; });
          return { status: 200, body: '{"ok":true}' };
        },
      });
      const p = a.dispatchAction({ sessionId: 's2', grantId: 'g1', controller: 'terminal', action: 'exec' });
      await new Promise((r) => setTimeout(r, 10));
      const k = await a.killSession('s2');
      assert.equal(k.remoteAcknowledged, true);
      assert.equal(k.inFlightOutcomes.length, 1);
      assert.equal(k.inFlightOutcomes[0]!.outcome, 'unknown', 'remote ack alone does not prove the op was killed');
      release!();
      await assert.rejects(() => p, (err: unknown) => err instanceof NocaAdapterError && err.code === NOCA_STALE_RESPONSE_DISCARDED_CODE);
      const outcomes = a.getAuditRecords().map((r) => `${r.action}:${r.outcome}`);
      assert.ok(outcomes.includes('exec:stale_discarded'), outcomes.join(','));
      assert.ok(!outcomes.includes('exec:ok'));

      // Pause on disconnect while another op is in flight: the late response must not flip state.
      const b = new NocaOpenShellAdapter({
        endpointUrl: 'https://noca.example.com',
        initialGrantId: 'g1',
        transportImpl: async (req) => {
          if (req.url.endsWith('/kill')) return { status: 200, body: killBody };
          if (req.body?.includes('"action":"fail"')) throw new Error('ECONNRESET');
          await new Promise<void>((r) => { release = r; });
          return { status: 200, body: '{}' };
        },
      });
      const slow = b.dispatchAction({ sessionId: 's1', grantId: 'g1', controller: 'terminal', action: 'exec' });
      await new Promise((r) => setTimeout(r, 10));
      await assert.rejects(() => b.dispatchAction({ sessionId: 's1', grantId: 'g1', controller: 'terminal', action: 'fail' }), (e: unknown) => e instanceof NocaAdapterError && e.code === NOCA_DISCONNECTED_PAUSED_CODE);
      release!();
      await assert.rejects(() => slow, (e: unknown) => e instanceof NocaAdapterError && e.code === NOCA_STALE_RESPONSE_DISCARDED_CODE);
      assert.equal(b.getConnectionState(), 'paused_on_disconnect');
      assert.equal(b.isPaused(), true);

      // Remote confirms per-op outcome explicitly.
      const c = new NocaOpenShellAdapter({
        endpointUrl: 'https://noca.example.com', initialGrantId: 'g9',
        transportImpl: async (req) => {
          if (req.url.endsWith('/kill')) return { status: 200, body: killBody };
          await new Promise<void>((r) => { release = r; });
          return { status: 200, body: '{}' };
        },
      });
      const pc = c.dispatchAction({ sessionId: 's3', grantId: 'g9', controller: 'browser', action: 'navigate' });
      await new Promise((r) => setTimeout(r, 10));
      // The kill path reports op ids; read the pending one the same way an operator UI would.
      const pendingOp = [...(c as unknown as { inFlightOps: Map<string, { opId: string }> }).inFlightOps.values()][0];
      assert.ok(pendingOp, 'one op in flight');
      const opId = pendingOp.opId;
      killBody = JSON.stringify({ killedOpIds: [opId] });
      const kc = await c.killSession('s3');
      assert.equal(kc.inFlightOutcomes[0]!.outcome, 'killed');
      release!();
      await assert.rejects(() => pc);
      assert.equal(c.verifyAuditChain(), true);
    });

    await check('NOCA: irreversible/financial/external actions require a verified trusted-signer DecisionReceipt bound to exact terms (replay refused); grants bound to one session', async () => {
      const calls: string[] = [];
      const a = new NocaOpenShellAdapter({
        endpointUrl: 'https://noca.example.com',
        initialGrantId: 'g',
        getTrustedSignerKeys: () => [APPROVER_PUB],
        transportImpl: async (req) => { calls.push(req.body ?? ''); return { status: 200, body: '{}' }; },
      });
      await assert.rejects(
        () => a.dispatchAction({ sessionId: 's', grantId: 'g', controller: 'computer', action: 'submit_payment_form', payload: { amount: 10 } }),
        (e: unknown) => e instanceof NocaAdapterError && e.code === NOCA_RECEIPT_REQUIRED_CODE,
      );
      assert.equal(calls.length, 0, 'refused action must never be dispatched');
      const terms = buildNocaActionTerms({ endpointOrigin: 'https://noca.example.com', sessionId: 's', controller: 'computer', action: 'submit_payment_form', payload: { amount: 10 } });
      const wrongTerms = buildNocaActionTerms({ endpointOrigin: 'https://noca.example.com', sessionId: 's', controller: 'computer', action: 'submit_payment_form', payload: { amount: 10_000 } });
      await assert.rejects(
        () => a.dispatchAction({ sessionId: 's', grantId: 'g', controller: 'computer', action: 'submit_payment_form', payload: { amount: 10 }, decisionReceipt: signReceipt(wrongTerms.termsDigest) }),
        (e: unknown) => e instanceof NocaAdapterError && e.code === NOCA_RECEIPT_REQUIRED_CODE,
      );
      await assert.rejects(
        () => a.dispatchAction({ sessionId: 's', grantId: 'g', controller: 'computer', action: 'submit_payment_form', payload: { amount: 10 }, decisionReceipt: signReceipt(terms.termsDigest, 'rejected') }),
        (e: unknown) => e instanceof NocaAdapterError && e.code === NOCA_RECEIPT_REQUIRED_CODE,
      );
      const receipt = signReceipt(terms.termsDigest);
      const ok = await a.dispatchAction({ sessionId: 's', grantId: 'g', controller: 'computer', action: 'submit_payment_form', payload: { amount: 10 }, decisionReceipt: receipt });
      assert.equal(ok.receiptId, receipt.payload.request_id);
      await assert.rejects(
        () => a.dispatchAction({ sessionId: 's', grantId: 'g', controller: 'computer', action: 'submit_payment_form', payload: { amount: 10 }, decisionReceipt: receipt }),
        (e: unknown) => e instanceof NocaAdapterError && e.code === NOCA_RECEIPT_REQUIRED_CODE && /replay/.test(e.message),
      );
      const rec = a.getAuditRecords().find((r) => r.outcome === 'ok')!;
      assert.equal(rec.receiptId, receipt.payload.request_id);
      assert.equal(rec.receiptDigest, receipt.payload_digest);
      assert.equal(JSON.stringify(a.getAuditRecords()).includes('"g"'), false, 'grant id never stored in audit');
      // Grant bound on first use to session 's'.
      await assert.rejects(
        () => a.dispatchAction({ sessionId: 'other-session', grantId: 'g', controller: 'terminal', action: 'exec' }),
        (e: unknown) => e instanceof NocaAdapterError && e.code === NOCA_GRANT_REQUIRED_CODE,
      );
      // No trusted signers configured ⇒ gated actions refused (fail closed).
      const noSigners = new NocaOpenShellAdapter({ endpointUrl: 'https://noca.example.com', initialGrantId: 'h', transportImpl: async () => ({ status: 200, body: '{}' }) });
      await assert.rejects(
        () => noSigners.dispatchAction({ sessionId: 's', grantId: 'h', controller: 'terminal', action: 'deploy', decisionReceipt: signReceipt('0'.repeat(64)) }),
        (e: unknown) => e instanceof NocaAdapterError && e.code === NOCA_RECEIPT_REQUIRED_CODE,
      );
      assert.equal(a.verifyAuditChain(), true);
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\nverify-phase37-noca-hardening: ${passed} passed, ${failed} failed, ${skipped} skipped`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('verify-phase37-noca-hardening crashed:', err);
  process.exit(1);
});
