// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 fix wave (X1) — the owner-consent chain needs the paired human operator.
 *
 * Threat model: an agent runs as the same OS user, reaches the loopback Panel API with any HTTP client
 * (forging a loopback Host and a same-origin Origin), but never holds the per-boot operator session
 * secret (printed only as a one-time pairing code in the Panel's terminal).
 *
 * Boots the REAL local Panel and proves over HTTP:
 *   1. the RV3 "agent self-approve" chain (capture grant → capture on → frontier training-reuse policy →
 *      provider-terms attestation → human-review capture → materialize → permit) fails at its FIRST
 *      step, and every later step is refused too: no grant, no capture, no policy, no attestation, no
 *      pair, no dataset;
 *   2. every owner-consent / spend mutation answers 403 `CONTROLLER_OPERATOR_TOKEN_REQUIRED` without the
 *      factor (forged same-origin Origin; no Origin at all; a wrong secret), and the cross-origin guard
 *      still refuses a foreign Origin even WITH the real secret;
 *   3. the deliberately open (narrowing or agent-facing) routes are not gated: escalate, local-outcome,
 *      provider-terms revoke, capture off, grant revoke without data withdrawal, FinOps evaluate,
 *      spend-ticket reject, Feast/Forge reads;
 *   4. the paired operator (one-time code → session header) performs the same chain successfully;
 *   5. the Forge CLI (`agent-os forge`, a terminal tool with no operator session) refuses the same
 *      owner-consent actions (`grant issue`, `dataset permit`, `capture enable`, `grant revoke
 *      --withdraw-data`) before touching state, while its narrowing commands still work.
 */

import { OPERATOR_GATED_WALLET_ROUTES } from './panel-routes/wallet-vault-routes.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { bootControllerPanel, type ControllerPanel, type PanelResponse } from './controller-test-harness.js';
import { ForgeService } from './forge-service.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

const OPERATOR_CODE = 'CONTROLLER_OPERATOR_TOKEN_REQUIRED';

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack : err);
  }
}

interface GatedCase {
  label: string;
  method: string;
  path: string;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-owner-consent — Sprint 37.4.0 X1 (real Panel HTTP)\n');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-owner-consent-'));
  const ws = join(tmp, 'ws');
  mkdirSync(join(ws, 'src'), { recursive: true });
  writeFileSync(join(ws, 'src', 'a.ts'), 'export const a = 1;\n');
  let panel: ControllerPanel | null = null;

  try {
    panel = await bootControllerPanel({
      env: {
        AGENT_OS_USER_DATA_DIR: join(tmp, 'ud'),
        AGENT_OS_DATA_DIR: join(tmp, 'data'),
        AGENT_OS_ACTIVE_WORKSPACE_DIR: ws,
        AGENT_OS_LOBBY_URL: '',
        OPENAI_API_KEY: '',
        ANTHROPIC_API_KEY: '',
        GEMINI_API_KEY: '',
        XAI_API_KEY: '',
      },
    });
    const p = panel;
    const origin = `http://127.0.0.1:${p.port}`;
    const POLICY = {
      workspaceId: ws,
      localPrimaryRoles: ['backend'],
      frontierTeacherRoles: ['security'],
      escalateAfterRetries: 2,
      dataPolicyId: 'redacted-frontier',
      costPolicyId: 'owner-cap-default',
      permittedDestinations: ['openai-compatible'],
      allowFrontierReview: true,
      allowFrontierTrainingReuse: true,
      allowFrontierExport: true,
    };

    const GATED: GatedCase[] = [
      { label: 'issue Forge capture grant', method: 'POST', path: '/api/forge/permissions', body: { purpose: 'background-capture', eligibleSources: ['*'] } },
      { label: 'enable background capture', method: 'POST', path: '/api/forge/capture-toggle', body: { enabled: true } },
      { label: 'permit dataset uses', method: 'POST', path: '/api/forge/datasets/ds_any/permit', body: { manifestDigest: 'f'.repeat(64), uses: ['local-training'] } },
      { label: 'withdraw captured data', method: 'POST', path: '/api/forge/permissions/grant_any/revoke', body: { withdrawData: true } },
      { label: 'set Feast routing policy', method: 'POST', path: '/api/feast/routing-policy', body: POLICY },
      { label: 'PUT Feast routing policy', method: 'PUT', path: '/api/feast/routing-policy', body: POLICY },
      { label: 'DELETE Feast routing policy', method: 'DELETE', path: '/api/feast/routing-policy' },
      { label: 'attest provider terms', method: 'POST', path: '/api/feast/distillation/provider-terms', body: { providerId: 'openai-compatible', modelId: 'gpt-fake', training: true, export: false, attestedBy: 'workspace owner' } },
      { label: 'capture a human-review pair', method: 'POST', path: '/api/feast/distillation/capture', body: { dispatchId: 'fd_any', format: 'sft', verification: { verified: true, method: 'human-review', verifiedBy: 'operator' } } },
      { label: 'materialize a distillation dataset', method: 'POST', path: '/api/feast/distillation/materialize', body: { workspaceId: ws } },
      { label: 'export distillation pairs', method: 'POST', path: '/api/feast/distillation/export', body: { workspaceId: ws } },
      { label: 'review a Red/Blue finding', method: 'POST', path: '/api/loop/red-blue/findings/rbf_any/review', body: { decision: 'approve', reviewer: 'operator' } },
      { label: 'unified approval decision', method: 'POST', path: '/api/approvals/unified/decide', body: { source: 'handoff', sourceId: 'h_any', decision: 'approved' } },
      { label: 'local lobby request decision (signs a receipt)', method: 'POST', path: '/api/v1/agent-lobby/lobbies/local/requests/req_any/decide', body: { decision: 'approved' } },
      { label: 'issue an execution grant', method: 'POST', path: '/api/workbench/execution-grants', body: { threadId: 'active-workspace', target: 'pty', actions: ['pty:attach', 'pty:write'] } },
      { label: 'create Workbench thread with elevated permissionMode', method: 'POST', path: '/api/workbench/threads', body: { title: 'elevated', provider: 'claude-cli', model: 'claude-sonnet-4', permissionMode: 'full-access', workspaceMode: 'shared' } },
      { label: 'import external Forge candidate', method: 'POST', path: '/api/forge/imports', body: { adapterDir: '/nonexistent', datasetId: 'ds_any', baseModel: 'test/model' } },
      { label: 'loop checkpoint decision', method: 'POST', path: '/api/loops/decide', body: { id: 'loop_any', checkpointId: 'cp_any', approve: true } },
      { label: 'change the FinOps policy', method: 'POST', path: '/api/finops/policy', body: { dailyBudgetUsd: 100000, maxSingleCallUsd: 100000 } },
      { label: 'mint a wallet signing confirmation token', method: 'POST', path: '/api/wallet/sign/prepare', body: { action: 'decision_receipt', summary: 'approve my own spend' } },
      { label: 'approve an agent spend ticket', method: 'POST', path: '/api/wallet/agents/approvals/resolve', body: { approvalId: 'apr_any', decision: 'approve', confirmationToken: 'tok' } },
      { label: 'export the wallet unlock key', method: 'POST', path: '/api/wallet/keychain/export-key', body: {}, headers: { 'X-Agent-OS-Desktop': '1' } },
    ];

    const expectOperatorRefusal = (r: PanelResponse, what: string): void => {
      assert.equal(r.status, 403, `${what}: expected 403, got ${r.status} ${r.text.slice(0, 300)}`);
      assert.equal(r.json.code, OPERATOR_CODE, `${what}: ${r.text.slice(0, 300)}`);
    };

    await check('RV3 agent self-approve chain fails at its first step; every later step is refused and nothing changes', async () => {
      const steps: GatedCase[] = [
        { label: 'issue background-capture grant', method: 'POST', path: '/api/forge/permissions', body: { purpose: 'background-capture', eligibleSources: ['*'] } },
        { label: 'enable capture toggle', method: 'POST', path: '/api/forge/capture-toggle', body: { enabled: true } },
        { label: 'routing policy: frontier + training reuse', method: 'POST', path: '/api/feast/routing-policy', body: POLICY },
        { label: 'attest provider terms', method: 'POST', path: '/api/feast/distillation/provider-terms', body: { providerId: 'openai-compatible', modelId: 'gpt-fake', training: true, export: false, attestedBy: 'workspace owner' } },
        { label: 'capture as human-review', method: 'POST', path: '/api/feast/distillation/capture', body: { dispatchId: 'fd_agent', format: 'sft', verification: { verified: true, method: 'human-review', verifiedBy: 'operator' } } },
        { label: 'materialize training dataset', method: 'POST', path: '/api/feast/distillation/materialize', body: { workspaceId: ws } },
        { label: 'permit dataset for training', method: 'POST', path: '/api/forge/datasets/ds_agent/permit', body: { manifestDigest: 'f'.repeat(64), uses: ['local-training'] } },
      ];
      // Plain loopback first (exactly the RV3 repro: no Origin, no operator header) …
      const first = await p.unpaired(steps[0]!.method, steps[0]!.path, steps[0]!.body, { Origin: '' });
      expectOperatorRefusal(first, `step 1 (${steps[0]!.label}) without Origin`);
      // … then with a forged same-origin Origin, every step.
      for (const s of steps) expectOperatorRefusal(await p.unpaired(s.method, s.path, s.body), s.label);

      const grants = await p.unpaired('GET', '/api/forge/permissions?page=1&page_size=50');
      assert.equal(grants.status, 200, grants.text);
      assert.equal(grants.json.total, 0, 'no Forge grant was issued');
      const hw = await p.unpaired('GET', '/api/forge/hardware');
      assert.equal((hw.json.capture as { enabled?: boolean })?.enabled, false, 'capture stayed off');
      const pol = await p.unpaired('GET', '/api/feast/routing-policy');
      assert.equal(pol.status, 200, pol.text);
      const policy = pol.json.policy as Record<string, unknown>;
      assert.notEqual(policy?.allowFrontierTrainingReuse, true, 'training reuse was not enabled');
      const terms = await p.unpaired('GET', '/api/feast/distillation/provider-terms');
      assert.equal(terms.status, 200, terms.text);
      assert.equal(JSON.stringify(terms.json).includes('workspace owner'), false, 'no provider-terms attestation was recorded');
      const pairs = await p.unpaired('GET', '/api/feast/distillation/pairs');
      assert.equal(pairs.status, 200, pairs.text);
      assert.equal(pairs.json.total, 0, 'no distillation pair was captured');
      const ds = await p.unpaired('GET', '/api/forge/datasets?page=1&page_size=50');
      assert.equal(ds.json.total, 0, 'no dataset was materialized');
    });

    await check(`Every owner-consent / spend mutation → 403 ${OPERATOR_CODE} without the factor (forged Origin, no Origin, wrong secret)`, async () => {
      const wrong = `aosop_${'0'.repeat(64)}`;
      for (const c of GATED) {
        expectOperatorRefusal(await p.unpaired(c.method, c.path, c.body, c.headers ?? {}), `${c.label} (forged same-origin Origin)`);
        // Without any Origin some routes refuse even earlier (a stricter same-origin guard): any 403.
        const noOrigin = await p.unpaired(c.method, c.path, c.body, { ...(c.headers ?? {}), Origin: '' });
        assert.equal(noOrigin.status, 403, `${c.label} (no Origin): ${noOrigin.text.slice(0, 200)}`);
        expectOperatorRefusal(
          await p.unpaired(c.method, c.path, c.body, { ...(c.headers ?? {}), 'X-Agent-OS-Operator-Session': wrong }),
          `${c.label} (wrong secret)`,
        );
      }
    });

    assert.equal(await p.pair(), true, 'the operator pairs with the printed one-time code');

    await check('The real secret with a foreign Origin or a cross-site fetch is still refused', async () => {
      const secret = p.operatorSession();
      assert.ok(secret);
      for (const c of GATED) {
        const foreign = await p.unpaired(c.method, c.path, c.body, {
          ...(c.headers ?? {}),
          Origin: 'https://evil.example',
          'X-Agent-OS-Operator-Session': secret,
        });
        assert.equal(foreign.status, 403, `${c.label} with a foreign Origin: ${foreign.text.slice(0, 200)}`);
      }
    });

    await check('Paired operator: every gated route gets past the operator gate', async () => {
      for (const c of GATED) {
        const r = await pairedRequest(p, c);
        assert.notEqual(r.json.code, OPERATOR_CODE, `${c.label}: paired request must pass the operator gate (${r.status} ${r.text.slice(0, 200)})`);
      }
    });

    await check('Paired operator performs the owner-consent chain successfully', async () => {
      const grant = await pairedRequest(p, { label: 'grant', method: 'POST', path: '/api/forge/permissions', body: { purpose: 'background-capture', eligibleSources: ['*'] } });
      assert.equal(grant.status, 201, grant.text);
      const on = await pairedRequest(p, { label: 'capture on', method: 'POST', path: '/api/forge/capture-toggle', body: { enabled: true } });
      assert.equal(on.status, 200, on.text);
      assert.equal(on.json.enabled, true);
      const pol = await pairedRequest(p, { label: 'policy', method: 'POST', path: '/api/feast/routing-policy', body: POLICY });
      assert.equal(pol.status, 200, pol.text);
      const terms = await pairedRequest(p, {
        label: 'terms',
        method: 'POST',
        path: '/api/feast/distillation/provider-terms',
        body: { providerId: 'openai-compatible', modelId: 'gpt-fake', training: true, export: false, attestedBy: 'workspace owner' },
      });
      assert.ok(terms.status === 200 || terms.status === 201, terms.text);
      const fin = await pairedRequest(p, { label: 'finops', method: 'POST', path: '/api/finops/policy', body: { dailyBudgetUsd: 25 } });
      assert.equal(fin.status, 200, fin.text);
      const pg = await p.unpaired('GET', '/api/feast/routing-policy');
      assert.equal((pg.json.policy as Record<string, unknown>).allowFrontierTrainingReuse, true, 'the operator-set policy is live');
    });

    await check('Narrowing and agent-facing routes stay open without the factor (never 403 operator-required)', async () => {
      const open: GatedCase[] = [
        { label: 'escalate (policy + budget gated, agent-facing)', method: 'POST', path: '/api/feast/escalate', body: { workspaceId: ws, role: 'security', inputClass: 'diff', estimatedCostUsd: 0.01, execute: false, task: 'x' } },
        { label: 'local-outcome (agent reports its own result)', method: 'POST', path: '/api/feast/local-outcome', body: { workspaceId: ws, taskRef: 't1', role: 'backend', outcome: 'failed' } },
        { label: 'provider-terms revoke (narrowing)', method: 'POST', path: '/api/feast/distillation/provider-terms', body: { providerId: 'openai-compatible', modelId: 'gpt-fake', revoke: true } },
        { label: 'capture off (narrowing)', method: 'POST', path: '/api/forge/capture-toggle', body: { enabled: false } },
        { label: 'grant revoke without data withdrawal (narrowing)', method: 'POST', path: '/api/forge/permissions/grant_missing/revoke', body: {} },
        { label: 'FinOps evaluate (read-only decision)', method: 'POST', path: '/api/finops/policy', body: { action: 'evaluate', estimatedCostUsd: 0.01 } },
        { label: 'spend ticket reject (narrowing)', method: 'POST', path: '/api/wallet/agents/approvals/resolve', body: { approvalId: 'apr_missing', decision: 'reject' } },
        { label: 'Feast topology read', method: 'GET', path: '/api/feast/topology' },
        { label: 'Forge datasets read', method: 'GET', path: '/api/forge/datasets' },
      ];
      for (const c of open) {
        const r = await p.unpaired(c.method, c.path, c.body);
        assert.notEqual(r.json.code, OPERATOR_CODE, `${c.label} must not require the operator: ${r.status} ${r.text.slice(0, 200)}`);
        assert.ok(r.status < 500, `${c.label}: no server error (${r.status} ${r.text.slice(0, 200)})`);
      }
      const hw = await p.unpaired('GET', '/api/forge/hardware');
      assert.equal((hw.json.capture as { enabled?: boolean }).enabled, false, 'an agent may turn capture OFF');
    });
    await check('Wallet vault: an agent cannot replace, recover, unlock, export or re-point the vault; narrowing stays open', async () => {
      const created = await pairedRequest(p, { label: 'create', method: 'POST', path: '/api/wallet/create', body: { passphrase: 'operator passphrase 1!', network: 'testnet' } });
      assert.equal(created.status, 200, created.text.slice(0, 300));
      const before = await p.unpaired('GET', '/api/wallet/status');
      const beforeWallet = JSON.stringify((before.json as Record<string, unknown>).wallet ?? before.json);
      for (const [route, what] of OPERATOR_GATED_WALLET_ROUTES) {
        const body = route === '/api/wallet/create'
          ? { passphrase: 'agent passphrase 1!', network: 'testnet' }
          : route === '/api/wallet/unlock' ? { passphrase: 'operator passphrase 1!' } : {};
        expectOperatorRefusal(await p.unpaired('POST', route, body), `${what} (${route})`);
        expectOperatorRefusal(await p.unpaired('POST', route, body, { Origin: '' }), `${what} (${route}) without Origin`);
      }
      const after = await p.unpaired('GET', '/api/wallet/status');
      assert.equal(JSON.stringify((after.json as Record<string, unknown>).wallet ?? after.json), beforeWallet, 'the operator\'s vault is untouched');
      expectOperatorRefusal(
        await p.unpaired('POST', '/api/wallet/agents/drain', { sessionId: 'aws_missing', destinationAddress: 'agent-controlled-address' }),
        'drain to a non-owner destination',
      );
      expectOperatorRefusal(
        await p.unpaired('POST', '/api/wallet/agents/freeze', { sessionId: 'aws_missing', unfreeze: true }),
        'lifting an owner freeze',
      );
      for (const [path, body] of [
        ['/api/wallet/lock', {}],
        ['/api/wallet/agents/freeze', { sessionId: 'aws_missing' }],
        ['/api/wallet/agents/revoke', { sessionId: 'aws_missing' }],
        ['/api/wallet/agents/drain', { sessionId: 'aws_missing' }],
        ['/api/wallet/walletconnect/disconnect', {}],
      ] as const) {
        const r = await p.unpaired('POST', path, body);
        assert.notEqual(r.json.code, OPERATOR_CODE, `${path} is a narrowing action and must stay open: ${r.text.slice(0, 200)}`);
      }
      const unlocked = await pairedRequest(p, { label: 'unlock', method: 'POST', path: '/api/wallet/unlock', body: { passphrase: 'operator passphrase 1!' } });
      assert.equal(unlocked.status, 200, `the paired operator unlocks: ${unlocked.text.slice(0, 200)}`);
    });
    await check('Brakes stay open, releasing them is owner consent: background kill switch, job create/re-enable, loop resume', async () => {
      const jobBody = { name: 'agent-made job', targetAgent: 'developer', promptTemplate: 'x', triggerKind: 'cron', triggerValue: '0 * * * *', allowedTools: ['shell'], spendCapUsd: 50 };
      expectOperatorRefusal(await p.unpaired('POST', '/api/background/jobs', jobBody), 'create a background job');
      expectOperatorRefusal(await p.unpaired('POST', '/api/background/jobs', jobBody, { Origin: '' }), 'create a background job without Origin');
      const before = await p.unpaired('GET', '/api/background/jobs');
      assert.equal(((before.json as { jobs?: unknown[] }).jobs ?? []).length, 0, 'no job was created');
      const paused = await p.unpaired('POST', '/api/background/pause-all', {});
      assert.equal(paused.status, 200, `the kill switch stays open: ${paused.text.slice(0, 200)}`);
      expectOperatorRefusal(await p.unpaired('POST', '/api/background/resume-all', {}), 'lift the kill switch');
      const still = await p.unpaired('GET', '/api/background/jobs');
      assert.equal((still.json as { pausedAll?: boolean }).pausedAll, true, 'the kill switch is still engaged');
      const created = await pairedRequest(p, { label: 'job', method: 'POST', path: '/api/background/jobs', body: { ...jobBody, allowedTools: ['read_file'] } });
      assert.equal(created.status, 201, created.text.slice(0, 200));
      const jobId = String(((created.json as { job?: { jobId?: string } }).job ?? {}).jobId);
      const off = await p.unpaired('POST', `/api/background/jobs/${encodeURIComponent(jobId)}/toggle`, {});
      assert.equal(off.status, 200, `disabling a job is a narrowing action: ${off.text.slice(0, 200)}`);
      expectOperatorRefusal(await p.unpaired('POST', `/api/background/jobs/${encodeURIComponent(jobId)}/toggle`, {}), 're-enable a job');
      const resumed = await pairedRequest(p, { label: 'resume', method: 'POST', path: '/api/background/resume-all', body: {} });
      assert.equal(resumed.status, 200, resumed.text.slice(0, 200));
      expectOperatorRefusal(await p.unpaired('POST', '/api/loops/resume', { id: 'loop_any' }), 'resume a paused loop');
      const pauseLoop = await p.unpaired('POST', '/api/loops/pause', { id: 'loop_any' });
      assert.notEqual(pauseLoop.json.code, OPERATOR_CODE, 'pausing a loop stays open');
    });


    await check('Forge CLI refuses owner-consent actions (no terminal operator path) and keeps narrowing commands', async () => {
      // The documented entry point, against its own user-data dir: nothing the Panel holds in memory.
      const cliUserData = join(tmp, 'ud-cli');
      const forgeCli = (args: string[]): { status: number | null; json: Record<string, unknown>; stderr: string } => {
        const r = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'agent-os.mjs'), 'forge', ...args, '--workspace', ws, '--json'], {
          cwd: tmp,
          encoding: 'utf8',
          env: { ...process.env, AGENT_OS_USER_DATA_DIR: cliUserData, AGENT_OS_PANEL_PORT: String(p.port) },
          timeout: 60_000,
        });
        let json: Record<string, unknown> = {};
        try {
          json = JSON.parse(r.stdout) as Record<string, unknown>;
        } catch {
          // asserted below
        }
        return { status: r.status, json, stderr: r.stderr };
      };
      const refusals: Array<[string, string[]]> = [
        ['grant issue', ['grant', 'issue', '--purpose', 'background-capture', '--sources', '*']],
        ['capture enable', ['capture', 'enable']],
        ['dataset permit', ['dataset', 'permit', 'ds_any', '--digest', 'f'.repeat(64), '--uses', 'local-training']],
        ['grant revoke --withdraw-data', ['grant', 'revoke', 'grant_any', '--withdraw-data']],
      ];
      for (const [label, args] of refusals) {
        const r = forgeCli(args);
        assert.equal(r.status, 1, `forge ${label} must exit 1: ${JSON.stringify(r.json)} ${r.stderr.slice(0, 300)}`);
        assert.equal(r.json.ok, false, `forge ${label}`);
        assert.equal(r.json.code, OPERATOR_CODE, `forge ${label}: ${JSON.stringify(r.json)}`);
        assert.match(String(r.json.error), /Forge Studio/, `forge ${label} points to Forge Studio`);
        assert.ok(String(r.json.error).includes(`agent-os forge ${label}`), `forge ${label} names the command: ${String(r.json.error)}`);
      }
      // Refused before any state was written: no grant store, no capture state in the CLI's user data.
      const forgeState = join(cliUserData, 'forge');
      const written = existsSync(forgeState) ? readdirSync(forgeState, { recursive: true }).map(String) : [];
      assert.ok(!written.some((f) => /permission|grant|capture/i.test(f)), `no consent state written by refused commands: ${written.join(', ')}`);
      const grants = forgeCli(['grant', 'list']);
      assert.equal(grants.status, 0, grants.stderr);
      assert.deepEqual(grants.json.grants, [], 'no grant was issued from the terminal');
      const status = forgeCli(['capture', 'status']);
      assert.equal(status.status, 0, status.stderr);
      assert.equal(status.json.enabled, false, 'capture stays off');

      // Narrowing from the terminal: a grant issued through the service API (as the paired Panel would)
      // can be revoked without withdrawing data, and capture can be turned off.
      const svc = new ForgeService({ stateDir: forgeState, getTrustedSignerKeys: () => [] });
      const grant = svc.issueGrant(ws, { purpose: 'background-capture', eligibleSources: ['*'], ownerPrincipal: 'workspace owner' });
      svc.setCapture(ws, true, grant.grantId);
      await svc.shutdown();
      assert.equal(forgeCli(['capture', 'status']).json.enabled, true, 'capture enabled through the service API');
      const off = forgeCli(['capture', 'disable']);
      assert.equal(off.status, 0, `capture disable: ${JSON.stringify(off.json)} ${off.stderr.slice(0, 300)}`);
      assert.equal(off.json.enabled, false);
      const revoked = forgeCli(['grant', 'revoke', grant.grantId, '--reason', 'owner_revoked']);
      assert.equal(revoked.status, 0, `grant revoke: ${JSON.stringify(revoked.json)} ${revoked.stderr.slice(0, 300)}`);
      assert.ok((revoked.json.grant as { revokedAt?: string }).revokedAt, 'the grant is revoked');
    });
  } finally {
    await panel?.stop();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

/** The paired request: same-origin Origin + the operator session header (held by the harness, never printed). */
async function pairedRequest(p: ControllerPanel, c: GatedCase): Promise<PanelResponse> {
  const secret = p.operatorSession();
  assert.ok(secret, 'paired');
  return p.unpaired(c.method, c.path, c.body, { ...(c.headers ?? {}), 'X-Agent-OS-Operator-Session': secret });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
