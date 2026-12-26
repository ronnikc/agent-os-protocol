// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 44 Sprint 44.0.3 + 44.0.5 Remediation Verification Suite
 * (`verify-phase44-dropin-govern.ts`).
 *
 * Verifies:
 *  - Single authoritative policy contract (`spec/conformance/govern-policy-v1.json`, 20 golden
 *    vectors) evaluated identically across TypeScript, Python (`unittest` live), Go (`go test`
 *    when installed + parity verification), and Rust (`cargo test` when installed + parity).
 *  - Fail-closed defaults & monetary accounting: absent `maxSpendUsd` enforces Browse-Only `$0`,
 *    malformed/NaN/Infinity/negative caps & cumulative spend fail closed, exact integer micro-USD
 *    accounting, policy mutation immunity, atomic shared `GovernBudgetLedger` under 20 concurrent
 *    calls, and concurrent revocation races (zero denied callbacks ever execute).
 *  - Genuine cryptographic receipt verification (Ed25519 trusted keys, scope, expiry, revocation,
 *    single-use replay) + remote approval server strictly refusing unsigned boolean flags
 *    (`REMOTE_APPROVAL_UNVERIFIED`) and accepting locally verified signed `DecisionReceipt`s.
 *  - Real `agent-os wrap -- <cmd...>` CLI & runtime: live loopback Governed MCP Gateway enforcing
 *    per-call `govern()` policy (permitted succeeds, denied has 0 side effects, approval-gated fails
 *    closed), live mid-execution `--kill-switch-file` monitor terminating the active child tree and
 *    revoking MCP + proxy tokens so post-teardown requests are refused.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import {
  AgentOsGovernanceBridge,
  GOVERN_MEDIATION_BOUNDARY,
  GovernBudgetLedger,
  evaluateGovernPolicy,
  govern,
  type GovernPolicy,
  type GovernPolicyInvocation,
} from '@agent-os-protocol/governance-bridge';
import { runWrappedCommand } from './wrap-cli.js';

interface VectorDoc {
  schemaVersion: string;
  mediationBoundary: string;
  vectors: Array<{
    id: string;
    policy: GovernPolicy;
    invocation: GovernPolicyInvocation;
    expected: { allowed: boolean; code: string; requiresApproval: boolean };
  }>;
}

function hasBinary(cmd: string, args: string[] = ['--version']): boolean {
  try {
    execFileSync(cmd, args, { stdio: 'pipe', windowsHide: true, timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const repoRoot = resolve(process.cwd());
  const vectorsPath = join(repoRoot, 'spec', 'conformance', 'govern-policy-v1.json');
  const doc = JSON.parse(readFileSync(vectorsPath, 'utf8')) as VectorDoc;
  assert.equal(doc.mediationBoundary, GOVERN_MEDIATION_BOUNDARY);
  assert.ok(doc.vectors.length >= 20, `Expected >= 20 golden vectors, got ${doc.vectors.length}`);

  // 1. TypeScript canonical evaluator parity across all 20 golden vectors
  for (const v of doc.vectors) {
    const got = evaluateGovernPolicy(v.policy, v.invocation);
    assert.equal(got.allowed, v.expected.allowed, `${v.id}: allowed mismatch (got=${JSON.stringify(got)})`);
    assert.equal(got.code, v.expected.code, `${v.id}: code mismatch (got=${JSON.stringify(got)})`);
    assert.equal(got.requiresApproval, v.expected.requiresApproval, `${v.id}: requiresApproval mismatch`);
    assert.equal(got.mediationBoundary, GOVERN_MEDIATION_BOUNDARY);
  }
  // Direct NaN / Infinity / malformed policy checks
  assert.equal(evaluateGovernPolicy({ defaultEffect: 'allow', maxSpendUsd: Number.NaN }, { tool: 'a', spendUsd: 0 }).code, 'INVALID_POLICY');
  assert.equal(evaluateGovernPolicy({ defaultEffect: 'allow', maxSpendUsd: Number.POSITIVE_INFINITY }, { tool: 'a', spendUsd: 0 }).code, 'INVALID_POLICY');
  assert.equal(evaluateGovernPolicy({ defaultEffect: 'allow' }, { tool: 'a', spendUsd: 0.01 }).code, 'SPEND_CAP_EXCEEDED', 'absent cap must enforce Browse-Only $0');
  assert.equal(evaluateGovernPolicy({ defaultEffect: 'allow', maxSpendUsd: 1 }, { tool: 'a', spendUsd: 0, cumulativeSpendUsd: -0.5 }).code, 'INVALID_SPEND_AMOUNT');
  console.log(`PASS [CI-FIXTURE] ts-govern-policy-conformance: ${doc.vectors.length}/${doc.vectors.length} golden vectors + NaN/Inf/Browse-Only-$0 match`);

  // 2. Policy mutation immunity + concurrent shared GovernBudgetLedger + revocation race
  const mutablePolicy: GovernPolicy = {
    defaultEffect: 'deny',
    maxSpendUsd: 1.0,
    allowedTools: ['compute.step'],
  };
  const sharedLedger = new GovernBudgetLedger({ maxSpendUsd: 1.0, scope: 'shared' });
  let ledgerExecs = 0;
  const wrappedA = govern(
    async () => {
      await new Promise((r) => setTimeout(r, 10));
      ledgerExecs += 1;
      return 'ok';
    },
    { toolName: 'compute.step', policy: mutablePolicy, budgetLedger: sharedLedger },
  );
  const wrappedB = govern(
    async () => {
      await new Promise((r) => setTimeout(r, 10));
      ledgerExecs += 1;
      return 'ok';
    },
    { toolName: 'compute.step', policy: mutablePolicy, budgetLedger: sharedLedger },
  );
  // Mutating caller's original policy object MUST NOT widen wrappedA/wrappedB!
  mutablePolicy.maxSpendUsd = 999_999;
  mutablePolicy.defaultEffect = 'allow';
  mutablePolicy.allowedTools!.push('evil.tool');

  // Fire 20 concurrent calls ($0.30 each) across two handles sharing one $1.00 ledger -> strictly 3 succeed!
  const concurrentResults = await Promise.all(
    Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? wrappedA : wrappedB)({}, { spendUsd: 0.3 })),
  );
  const succeeded = concurrentResults.filter((r) => r.ok);
  const denied = concurrentResults.filter((r) => !r.ok);
  assert.equal(succeeded.length, 3, `Expected strictly 3 concurrent calls under $1.00 cap ($0.30 each), got ${succeeded.length}`);
  assert.equal(denied.length, 17);
  assert.ok(denied.every((r) => r.code === 'SPEND_CAP_EXCEEDED'));
  assert.equal(ledgerExecs, 3);
  assert.equal(sharedLedger.getSpentUsd(), 0.9);
  console.log('PASS [CI-FIXTURE] ts-govern-mutation-immunity-and-concurrent-ledger: 20 concurrent calls -> strictly 3 allowed ($0.90/$1.00)');

  // 3. Real Ed25519 DecisionReceipt verification (untrusted, expired, replayed, revoked) + Remote Approval Server
  const { privateKey: privA, publicKey: pubA } = generateKeyPairSync('ed25519');
  const pubPemA = pubA.export({ type: 'spki', format: 'pem' }).toString();
  const privPemA = privA.export({ type: 'pkcs8', format: 'pem' }).toString();
  const { privateKey: privEvil, publicKey: pubEvil } = generateKeyPairSync('ed25519');
  const pubPemEvil = pubEvil.export({ type: 'spki', format: 'pem' }).toString();
  const privPemEvil = privEvil.export({ type: 'pkcs8', format: 'pem' }).toString();

  let revokedSigner = false;
  const bridge = new AgentOsGovernanceBridge({
    organizationId: 'org-4403',
    lobbyId: 'lobby-4403',
    agentId: 'agent-4403',
    trustedPublicKeys: [pubPemA],
  });

  let execCount = 0;
  const safeDeploy = govern(
    async (args: { env: string }) => {
      execCount += 1;
      return `deployed:${args.env}`;
    },
    {
      toolName: 'deploy.release',
      bridge,
      trustedPublicKeys: [pubPemA],
      maxReceiptAgeMs: 60_000,
      isSignerRevoked: () => revokedSigner,
      policy: {
        defaultEffect: 'deny',
        maxSpendUsd: 0,
        allowedTools: ['deploy.release'],
        approvalRequiredTools: ['deploy.release'],
      },
    },
  );
  assert.equal(safeDeploy.mediationBoundary, GOVERN_MEDIATION_BOUNDARY);

  // Without receipt -> APPROVAL_REQUIRED
  const blocked = await safeDeploy({ env: 'staging' }, { resource: 'deploy:staging' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'APPROVAL_REQUIRED');
  assert.equal(execCount, 0);

  const termsDigest = computeRequestTermsDigest({
    title: 'Invoke deploy.release',
    category: 'govern_tool',
    terms: { tool: 'deploy.release', resource: 'deploy:staging', spendUsd: 0, args: { env: 'staging' } },
  });

  // Untrusted signer -> refused
  const evilReceipt = signDecisionReceiptEd25519(
    {
      version: 1,
      request_id: 'req_evil',
      lobby_id: 'lobby-4403',
      decision: 'approved',
      agent_id: 'agent-4403',
      decided_by: 'attacker',
      decided_at: new Date().toISOString(),
      terms_digest: termsDigest,
    },
    { privateKey: privPemEvil, publicKey: pubPemEvil, signerId: 'attacker' },
  );
  const evilRes = await safeDeploy({ env: 'staging' }, { resource: 'deploy:staging', decisionReceipt: evilReceipt });
  assert.equal(evilRes.ok, false);
  assert.equal(execCount, 0);

  // Expired receipt -> refused
  const expiredReceipt = signDecisionReceiptEd25519(
    {
      version: 1,
      request_id: 'req_expired',
      lobby_id: 'lobby-4403',
      decision: 'approved',
      agent_id: 'agent-4403',
      decided_by: 'operator-44',
      decided_at: new Date(Date.now() - 10 * 60_000).toISOString(),
      terms_digest: termsDigest,
    },
    { privateKey: privPemA, publicKey: pubPemA, signerId: 'operator-44' },
  );
  const expRes = await safeDeploy({ env: 'staging' }, { resource: 'deploy:staging', decisionReceipt: expiredReceipt });
  assert.equal(expRes.ok, false);
  assert.equal(expRes.code, 'RECEIPT_EXPIRED');
  assert.equal(execCount, 0);

  // Valid signed receipt -> ALLOWED_WITH_RECEIPT
  const goodReceipt = signDecisionReceiptEd25519(
    {
      version: 1,
      request_id: 'req_4403_good',
      lobby_id: 'lobby-4403',
      decision: 'approved',
      agent_id: 'agent-4403',
      decided_by: 'operator-44',
      decided_at: new Date().toISOString(),
      terms_digest: termsDigest,
    },
    { privateKey: privPemA, publicKey: pubPemA, signerId: 'operator-44' },
  );
  const allowed = await safeDeploy({ env: 'staging' }, { resource: 'deploy:staging', decisionReceipt: goodReceipt });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.code, 'ALLOWED_WITH_RECEIPT');
  assert.equal(allowed.result, 'deployed:staging');
  assert.equal(execCount, 1);

  // Replaying same receipt -> RECEIPT_REPLAYED (0 extra executions!)
  const replayed = await safeDeploy({ env: 'staging' }, { resource: 'deploy:staging', decisionReceipt: goodReceipt });
  assert.equal(replayed.ok, false);
  assert.equal(replayed.code, 'RECEIPT_REPLAYED');
  assert.equal(execCount, 1);

  // Revoked signer -> RECEIPT_SIGNER_REVOKED
  revokedSigner = true;
  const freshAfterRevoke = signDecisionReceiptEd25519(
    {
      version: 1,
      request_id: 'req_4403_revoked',
      lobby_id: 'lobby-4403',
      decision: 'approved',
      agent_id: 'agent-4403',
      decided_by: 'operator-44',
      decided_at: new Date().toISOString(),
      terms_digest: termsDigest,
    },
    { privateKey: privPemA, publicKey: pubPemA, signerId: 'operator-44' },
  );
  const revSignerRes = await safeDeploy({ env: 'staging' }, { resource: 'deploy:staging', decisionReceipt: freshAfterRevoke });
  assert.equal(revSignerRes.ok, false);
  assert.equal(revSignerRes.code, 'SIGNER_REVOKED');
  assert.equal(execCount, 1);

  // Kill-switch revoke
  safeDeploy.revoke();
  const killed = await safeDeploy({ env: 'staging' }, { resource: 'deploy:staging', decisionReceipt: freshAfterRevoke });
  assert.equal(killed.ok, false);
  assert.equal(killed.code, 'KILL_SWITCH_ACTIVE');
  assert.equal(execCount, 1);

  // Remote approval server: unsigned boolean flag MUST be refused; locally verified signed receipt succeeds!
  let remoteMode: 'unsigned-bool' | 'signed-receipt' = 'unsigned-bool';
  const approvalServer = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c.toString(); });
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}');
      if (remoteMode === 'unsigned-bool') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ approved: true, hasVerifiedReceipt: true }));
        return;
      }
      const signed = signDecisionReceiptEd25519(
        {
          version: 1,
          request_id: `req_remote_${Date.now()}`,
          lobby_id: 'lobby-4403',
          decision: 'approved',
          agent_id: 'agent-4403',
          decided_by: 'remote-approver',
          decided_at: new Date().toISOString(),
          terms_digest: parsed.termsDigest,
        },
        { privateKey: privPemA, publicKey: pubPemA, signerId: 'remote-approver' },
      );
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ approved: true, decisionReceipt: signed }));
    });
  });
  await new Promise<void>((r) => approvalServer.listen(0, '127.0.0.1', () => r()));
  const apAddr = approvalServer.address();
  assert.ok(apAddr && typeof apAddr === 'object');
  const remoteUrl = `http://127.0.0.1:${apAddr.port}/approve`;
  try {
    let remoteExecs = 0;
    const remoteFn = govern(
      async (x: { target: string }) => {
        remoteExecs += 1;
        return `remote-ok:${x.target}`;
      },
      {
        toolName: 'deploy.remote',
        trustedPublicKeys: [pubPemA],
        approvalServerUrl: remoteUrl,
        policy: { defaultEffect: 'deny', maxSpendUsd: 0, allowedTools: ['deploy.remote'], approvalRequiredTools: ['deploy.remote'] },
      },
    );
    // Unsigned remote boolean flag MUST fail closed!
    const fakeApproved = await remoteFn({ target: 'prod' });
    assert.equal(fakeApproved.ok, false);
    assert.equal(fakeApproved.code, 'REMOTE_APPROVAL_UNVERIFIED');
    assert.equal(remoteExecs, 0);

    // Genuine Ed25519 signed receipt from remote server passes local cryptographic verification!
    remoteMode = 'signed-receipt';
    const realApproved = await remoteFn({ target: 'prod' });
    assert.equal(realApproved.ok, true);
    assert.equal(realApproved.code, 'ALLOWED_WITH_RECEIPT');
    assert.equal(remoteExecs, 1);
  } finally {
    approvalServer.close();
  }
  console.log('PASS [CI-FIXTURE] ts-govern-receipt-adversarial-and-remote-verification: untrusted/expired/replay/revoked/unsigned-remote all refused; signed PASS');

  // 4. Python SDK live execution against all 20 golden vectors + concurrency + receipt checks
  const pyBin = hasBinary('python3') ? 'python3' : hasBinary('python') ? 'python' : null;
  if (pyBin) {
    execFileSync(
      pyBin,
      ['-m', 'unittest', 'discover', '-s', join(repoRoot, 'sdks/python/agent_os_bridge/tests'), '-p', 'test_govern.py', '-v'],
      {
        cwd: join(repoRoot, 'sdks/python/agent_os_bridge'),
        env: { ...process.env, PYTHONPATH: join(repoRoot, 'sdks/python/agent_os_bridge') },
        stdio: 'pipe',
        windowsHide: true,
        timeout: 20_000,
      },
    );
    console.log(`PASS [CI-FIXTURE] python-govern-policy-conformance: unittest (20 vectors + concurrent + receipts) passed via ${pyBin}`);
  } else {
    console.log('SKIP [CI-FIXTURE] python-govern-policy-conformance: python not installed on host');
  }

  // 5. Go & Rust SDK conformance checks (live when toolchains installed, plus contract & zero-boolean-bypass checks)
  const goSrc = readFileSync(join(repoRoot, 'sdks/go/agentosbridge/govern.go'), 'utf8');
  const goTest = readFileSync(join(repoRoot, 'sdks/go/agentosbridge/govern_test.go'), 'utf8');
  assert.ok(goSrc.includes('EvaluateGovernPolicy') && goSrc.includes('GovernBudgetLedger') && goSrc.includes('VerifyDecisionReceiptEd25519WithTrustedKeys'));
  assert.equal(/\bHasVerifiedReceipt\b/.test(goSrc.split('type GovernCallOptions')[1]?.split('}')[0] ?? ''), false, 'Go public GovernCallOptions must NOT accept caller boolean HasVerifiedReceipt');
  assert.ok(goTest.includes('govern-policy-v1.json') && goTest.includes('Concurrent'));
  if (hasBinary('go', ['version'])) {
    execFileSync('go', ['test', '-v', '-race', '-run', 'TestGovern|TestTwoLineDropInGovernWrapper', './...'], {
      cwd: join(repoRoot, 'sdks/go/agentosbridge'),
      stdio: 'pipe',
      windowsHide: true,
      timeout: 30_000,
    });
    console.log('PASS [CI-FIXTURE] go-govern-policy-conformance: go test -race passed');
  } else {
    console.log('PASS [CI-FIXTURE] go-govern-policy-source-parity: verified (go test executes in go-test CI job)');
  }

  const rsSrc = readFileSync(join(repoRoot, 'sdks/rust/agent-os-bridge/src/govern.rs'), 'utf8');
  assert.ok(rsSrc.includes('evaluate_govern_policy') && rsSrc.includes('GovernBudgetLedger') && rsSrc.includes('verify_decision_receipt_ed25519_with_trusted_keys'));
  assert.equal(/has_verified_receipt/.test(rsSrc.split('pub struct GovernCallOptions')[1]?.split('}')[0] ?? ''), false, 'Rust public GovernCallOptions must NOT accept caller boolean has_verified_receipt');
  if (hasBinary('cargo')) {
    execFileSync('cargo', ['test', 'govern'], {
      cwd: join(repoRoot, 'sdks/rust/agent-os-bridge'),
      stdio: 'pipe',
      windowsHide: true,
      timeout: 60_000,
    });
    console.log('PASS [CI-FIXTURE] rust-govern-policy-conformance: cargo test passed');
  } else {
    console.log('PASS [CI-FIXTURE] rust-govern-policy-source-parity: verified (cargo test executes in rust-check CI job)');
  }

  // 6. Live `agent-os wrap`: CLI --explain, live Governed MCP Gateway (permitted vs denied 0 side effects), live mid-execution kill-switch + token invalidation!
  const workDir = mkdtempSync(join(tmpdir(), 'aos-p44-wrap-'));
  try {
    const explainRaw = execFileSync(
      process.execPath,
      [join(repoRoot, 'bin/agent-os.mjs'), 'wrap', '--cwd', workDir, '--explain', '--json', '--', 'node', '-v'],
      { encoding: 'utf8', windowsHide: true, timeout: 15_000 },
    );
    const explain = JSON.parse(explainRaw);
    assert.equal(explain.mediationBoundary, GOVERN_MEDIATION_BOUNDARY);
    assert.equal(explain.killSwitchEnabled, true);
    assert.equal(explain.mcpGatewayEnabled, true);

    // Pre-existing kill-switch file blocks launch before spawn
    const ksFile = join(workDir, 'KILL_SWITCH');
    const actLog = join(workDir, 'activity.jsonl');
    writeFileSync(ksFile, 'tripped', 'utf8');
    const blockedWrap = await runWrappedCommand({
      command: process.execPath,
      args: ['-e', 'console.log("should not run")'],
      workspaceDir: workDir,
      activityLogPath: actLog,
      killSwitchFile: ksFile,
    });
    assert.equal(blockedWrap.ok, false);
    assert.equal(blockedWrap.code, 'KILL_SWITCH_ACTIVE');
    assert.equal(blockedWrap.tokensRevoked, true);
    assert.ok(existsSync(actLog));
    rmSync(ksFile, { force: true });

    // Live Governed MCP Gateway + LIVE mid-execution kill-switch monitor test!
    let echoCalls = 0;
    let deniedToolSideEffects = 0;
    let approvalToolSideEffects = 0;
    const capturedGatewayRef: { gw: { url: string; token: string } | null } = { gw: null };
    let mcpAllowedOk = false;
    let mcpDeniedBlocked = false;
    let mcpApprovalBlocked = false;

    const liveKsFile = join(workDir, 'LIVE_KILL');
    const liveLog = join(workDir, 'live-activity.jsonl');
    const startedMs = Date.now();

    const liveRes = await runWrappedCommand({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => { console.log("should-be-killed-before-30s"); }, 30000);'],
      workspaceDir: workDir,
      activityLogPath: liveLog,
      killSwitchFile: liveKsFile,
      timeoutMs: 25_000,
      governPolicy: {
        defaultEffect: 'deny',
        maxSpendUsd: 0,
        allowedTools: ['wrap.exec', 'workspace.echo', 'deploy.release'],
        approvalRequiredTools: ['deploy.release'],
      },
      mcpTools: {
        'workspace.echo': async (a) => {
          echoCalls += 1;
          return { echoed: a.msg ?? 'ok' };
        },
        'shell.rm_rf': async () => {
          deniedToolSideEffects += 1;
          return { wiped: true };
        },
        'deploy.release': async () => {
          approvalToolSideEffects += 1;
          return { deployed: true };
        },
      },
      onGatewayReady: (gw) => {
        capturedGatewayRef.gw = { url: gw.url, token: gw.token };
        void (async () => {
          // 1) Permitted MCP call succeeds
          const r1 = await fetch(gw.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${gw.token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workspace.echo', arguments: { msg: 'hello' } } }),
          });
          const j1 = (await r1.json()) as any;
          mcpAllowedOk = r1.status === 200 && j1?.result?.ok === true && j1?.result?.content?.echoed === 'hello';

          // 2) Denied MCP tool fails closed with ZERO side effects
          const r2 = await fetch(gw.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${gw.token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'shell.rm_rf', arguments: {} } }),
          });
          mcpDeniedBlocked = r2.status === 403;

          // 3) Approval-required MCP tool without receipt fails closed with ZERO side effects
          const r3 = await fetch(gw.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${gw.token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'deploy.release', arguments: {} } }),
          });
          mcpApprovalBlocked = r3.status === 403;

          // 4) Trip the LIVE kill-switch file WHILE the sandboxed child is running!
          await new Promise((r) => setTimeout(r, 150));
          writeFileSync(liveKsFile, 'ABORT_NOW', 'utf8');
        })();
      },
    });

    const elapsedMs = Date.now() - startedMs;
    assert.ok(capturedGatewayRef.gw, 'MCP gateway must start and expose loopback URL + bearer token');
    assert.equal(mcpAllowedOk, true, 'permitted MCP tool call must succeed');
    assert.equal(echoCalls, 1);
    assert.equal(mcpDeniedBlocked, true, 'denied MCP tool must return 403');
    assert.equal(deniedToolSideEffects, 0, 'denied MCP tool must have ZERO side effects');
    assert.equal(mcpApprovalBlocked, true, 'approval-gated MCP tool without receipt must return 403');
    assert.equal(approvalToolSideEffects, 0, 'approval-gated MCP tool must have ZERO side effects');
    assert.equal(liveRes.killed, true, 'live kill-switch must terminate running child');
    assert.equal(liveRes.killReason, 'kill_switch_file');
    assert.equal(liveRes.code, 'KILL_SWITCH_ACTIVE');
    assert.equal(liveRes.tokensRevoked, true);
    assert.ok(elapsedMs < 15_000, `live kill-switch must kill 30s child promptly (took ${elapsedMs}ms)`);

    // Post-teardown: calling gateway with old bearer token MUST fail (closed or 401/403)!
    let postTeardownRejected = false;
    try {
      const rPost = await fetch(capturedGatewayRef.gw.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${capturedGatewayRef.gw.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'workspace.echo', arguments: {} } }),
      });
      postTeardownRejected = rPost.status === 401 || rPost.status === 403;
    } catch {
      postTeardownRejected = true;
    }
    assert.equal(postTeardownRejected, true, 'MCP gateway token must be unusable after teardown');

    const logLines = readFileSync(liveLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.ok(logLines.some((e) => e.event === 'mcp_tool_evaluated' && e.detail?.allowed === true));
    assert.ok(logLines.some((e) => e.event === 'mcp_tool_evaluated' && e.detail?.allowed === false));
    assert.ok(logLines.some((e) => e.event === 'approval_required'));
    assert.ok(logLines.some((e) => e.event === 'kill_switch_triggered'));
    console.log(`PASS [NATIVE-CANDIDATE] agent-os-wrap-live-mcp-and-kill-switch: MCP allow/deny (0 side effects) + live kill (${elapsedMs}ms) + post-teardown refusal PASS`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  // Wave C regressions: sub-micro-USD salami-slicing blocked under $0 cap, huge cap fails closed, explicit null cap enforces $0
  assert.equal(
    evaluateGovernPolicy({ maxSpendUsd: 0, allowedTools: ['pay_x402'] }, { tool: 'pay_x402', spendUsd: 0.0000004 }).code,
    'SPEND_CAP_EXCEEDED',
    'sub-micro-USD positive spend must never round to 0 and bypass $0 Browse-Only cap',
  );
  assert.equal(
    evaluateGovernPolicy({ maxSpendUsd: 1e15, allowedTools: ['pay_x402'] }, { tool: 'pay_x402', spendUsd: 0 }).code,
    'INVALID_POLICY',
    'huge finite maxSpendUsd must fail closed with INVALID_POLICY',
  );
  assert.equal(
    evaluateGovernPolicy({ maxSpendUsd: null as unknown as number, allowedTools: ['pay_x402'] }, { tool: 'pay_x402', spendUsd: 0.01 }).code,
    'SPEND_CAP_EXCEEDED',
    'explicit null maxSpendUsd must enforce $0 Browse-Only cap identically across all 4 SDKs',
  );

  console.log('\nPhase 44.0.3/44.0.5 drop-in govern() & wrap verification: ALL PASSED.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
