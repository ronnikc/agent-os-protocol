// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 PR 3 — xAI/Grok Provider, Zero-Credential Proxy Allowlist, Hybrid Feast Router,
 * Teacher-Student Distiller, Watercooler In-Flight ACL Revocation, Defensive Red/Blue Preset,
 * and Formal Invariant GRPO Verifier Verification.
 *
 * Feast checks use real code paths with fakes only at injected seams: a counting `invokeFrontier`
 * provider, real Forge permission / capture stores, a temp workspace for the Red/Blue scanners, a
 * real `z3` when installed (else a fake z3 binary), a real Lean when `AGENT_OS_LEAN_BIN` is set (else a
 * fake `lean --json`), the real OS property sandbox when available, and a real process tree for
 * the timeout kill.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildZeroCredentialChildEnv,
  inspectSandboxEnv,
  redactSensitiveText,
  resolveModelForTier,
} from '@agent-os-protocol/protocol-core';
import {
  DEFAULT_PROVIDER_PROXY_ORIGINS,
  createOsTerminalSandbox,
  isAllowedProviderProxyOrigin,
  type OsTerminalSandbox,
} from '@agent-os/local-sandbox';
import {
  XAI_CURATED_FALLBACK_MODELS,
  assertNoInlineSecret,
  clearXaiModelDiscoveryCache,
  listXaiModels,
  loadProviderConfigsFromEnv,
  providerRegistry,
} from '@agent-os/providers';
import {
  FEAST_BUDGET_EXHAUSTED_CODE,
  FEAST_COST_POLICY_DENIED_CODE,
  FEAST_DATA_POLICY_DENIED_CODE,
  FEAST_DESTINATION_DENIED_CODE,
  FEAST_FRONTIER_DISABLED_CODE,
  FEAST_INVALID_TASK_CODE,
  FEAST_NO_LOCAL_CAPACITY_CODE,
  FEAST_PAUSED_NEEDS_REVIEW_CODE,
  FEAST_POLICY_INVALID_CODE,
  FeastModelPricing,
  FeastPolicyError,
  HybridFeastRouter,
  WATERCOOLER_ACL_ISOLATED_CODE,
  WATERCOOLER_MAX_TOKENS_PER_TURN,
  WatercoolerBus,
  WatercoolerError,
  feastSha256,
} from '@agent-os/lobby-server';
import {
  DISTILLATION_KEY_FILENAME,
  DISTILLATION_LINEAGE_UNVERIFIABLE,
  DISTILLATION_PERMISSION_DENIED_CODE,
  ForgeBackgroundCaptureQueue,
  ForgeError,
  ForgePermissionStore,
  LOCAL_DETERMINISTIC_PROVIDER_ID,
  TeacherStudentDistiller,
  createDefaultProviderTermsRegistry,
  type DistillationVerificationRecord,
} from '@agent-os/forge';
import {
  LOOP_PRESETS,
  RED_BLUE_BUDGET_TOO_LOW_CODE,
  RED_BLUE_REVIEW_CONFLICT_CODE,
  RED_BLUE_TARGET_UNAUTHORIZED_CODE,
  RedBlueError,
  reviewRedBlueFinding,
  runBoundedProcess,
  runDefensiveRedBlueSweep,
  runFormalInvariantVerifier,
  scanLeanSpec,
  scanSmtSpec,
  scoreFormalInvariantCompletion,
} from '@agent-os/loop';
import { runXaiProviderChecks } from './verify-phase37-xai-provider-checks.js';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

let propertySandboxCache: boolean | null = null;
/** True when this host has an OS sandbox the property runner accepts (bwrap / Seatbelt). */
function propertySandboxConfined(): boolean {
  if (propertySandboxCache === null) {
    const st = createOsTerminalSandbox().status;
    propertySandboxCache = st.available && st.filesystemConfined && st.networkConfined;
  }
  return propertySandboxCache;
}

/** Real Lean when `AGENT_OS_LEAN_BIN` points at one (the fake below otherwise). */
function realLeanSolver(): { command: string } | null {
  const bin = (process.env.AGENT_OS_LEAN_BIN ?? '').trim();
  if (!bin) return null;
  const v = spawnSync(bin, ['--version'], { encoding: 'utf8' });
  return v.status === 0 && /Lean/.test(v.stdout) ? { command: bin } : null;
}

/**
 * Fake `lean --json`: an error for '= 3', a sorry warning for the FAKE_SORRY marker, and one
 * `#print axioms` answer per appended line (sorryAx for FAKE_SORRYAX, a custom axiom for
 * FAKE_CUSTOMAX, an extra info line for FAKE_EXTRA). Line numbers are the real ones.
 */
function writeFakeLean(dir: string): string {
  const p = join(dir, 'fake-lean.mjs');
  writeFileSync(
    p,
    [
      "import { readFileSync } from 'node:fs';",
      'const args = process.argv.slice(2);',
      "if (args[0] === '--version') { console.log('Lean (version 4.15.0, fake)'); process.exit(0); }",
      "if (!args.includes('--json')) { console.log('fake lean only speaks --json'); process.exit(2); }",
      'const file = args[args.length - 1];',
      'const src = readFileSync(file, "utf8");',
      'const lines = src.split("\\n");',
      'const msg = (severity, line, data) => console.log(JSON.stringify({ severity, pos: { line, column: 0 }, endPos: null, keepFullRange: false, fileName: file, data, caption: "", kind: "[anonymous]" }));',
      "if (src.includes('= 3')) { msg('error', 1, 'type mismatch'); process.exit(1); }",
      "if (src.includes('FAKE_SORRY ')) msg('warning', 1, \"declaration uses 'sorry'\");",
      'lines.forEach((l, i) => {',
      "  const m = /^#print axioms (\\S+)$/.exec(l);",
      '  if (!m) return;',
      "  if (src.includes('FAKE_SORRYAX')) msg('information', i + 1, `'${m[1]}' depends on axioms: [propext, sorryAx]`);",
      "  else if (src.includes('FAKE_CUSTOMAX')) msg('information', i + 1, `'${m[1]}' depends on axioms: [propext, Mine.cheat]`);",
      "  else msg('information', i + 1, `'${m[1]}' depends on axioms: [propext, Classical.choice, Quot.sound]`);",
      "  if (src.includes('FAKE_EXTRA')) msg('information', i + 1, `'${m[1]}' does not depend on any axioms`);",
      '});',
      'process.exit(0);',
    ].join('\n'),
  );
  return p;
}

/** A property sandbox that is never available (no-sandbox hosts, deterministically). */
const NO_PROPERTY_SANDBOX: OsTerminalSandbox = {
  status: { driver: 'unavailable', available: false, filesystemConfined: false, secretMasking: false, networkConfined: false, detail: 'test: no sandbox' },
  prepare() {
    throw new Error('SANDBOX_UNAVAILABLE: test');
  },
};

async function main(): Promise<void> {
  console.log('\nverify-phase37-xai-and-feast — Sprint 37.4.0 PR 3\n');

  await check('xAI/Grok provider registered, env-configured, BYOK-guarded, and mapped in resolveModelForTier', () => {
    const provider = providerRegistry.get('xai-compatible');
    assert.ok(provider, 'xai-compatible registered in providerRegistry');
    const cfgs = loadProviderConfigsFromEnv({ XAI_API_KEY: 'present', XAI_MODEL: 'grok-4' });
    assert.equal(cfgs['xai-compatible'].apiKeyEnv, 'XAI_API_KEY');
    assert.equal(cfgs['xai-compatible'].baseUrl, 'https://api.x.ai/v1');
    assert.equal(cfgs['xai-compatible'].model, 'grok-4');
    assert.equal(resolveModelForTier('deep', 'xai-compatible'), 'grok-4');
    assert.equal(resolveModelForTier('fast', 'grok'), 'grok-3-mini');
    assert.throws(() =>
      assertNoInlineSecret({
        id: 'xai-compatible',
        model: 'grok-4',
        baseUrl: 'https://api.x.ai/v1?key=xai-abcdefghijklmnopqrstuvwxyz0123',
      }),
    );
  });

  await check('xAI secret-env vector (harmless name xai-…) scrubbed & redacted; proxy allows ONLY exact https://api.x.ai', () => {
    const vectors = JSON.parse(
      readFileSync(join(process.cwd(), 'packages/local-sandbox/fixtures/sandbox-secret-env-vectors.json'), 'utf8'),
    ) as { vectors: Array<{ name: string; value: string; sensitive: boolean }> };
    const xaiKey = vectors.vectors.find((v) => v.name === 'XAI_API_KEY');
    const xaiVal = vectors.vectors.find((v) => v.name !== 'XAI_API_KEY' && v.value.startsWith('xai-'));
    assert.ok(xaiKey?.sensitive, 'XAI_API_KEY vector present');
    assert.ok(xaiVal?.sensitive, 'harmless-name xai- value vector present');

    const secret = 'xai-abcdefghijklmnopqrstuvwxyz012345';
    assert.equal(inspectSandboxEnv({ XAI_API_KEY: secret, HARMLESS: secret }).clean, false);
    const built = buildZeroCredentialChildEnv({ PATH: '/usr/bin', XAI_API_KEY: secret, HARMLESS: secret });
    assert.equal(built.env.XAI_API_KEY, undefined);
    assert.equal(built.env.HARMLESS, undefined);
    assert.equal(redactSensitiveText(`key=${secret}`).text.includes(secret), false);
    assert.ok(redactSensitiveText(`key=${secret}`).text.includes('[REDACTED:xai_api_key]'));

    assert.ok(DEFAULT_PROVIDER_PROXY_ORIGINS.includes('https://api.x.ai'));
    assert.equal(isAllowedProviderProxyOrigin('https://api.x.ai'), true);
    assert.equal(isAllowedProviderProxyOrigin('https://api.x.ai/v1/chat/completions'), true);
    assert.equal(isAllowedProviderProxyOrigin('http://api.x.ai/v1/models'), false, 'plain http refused');
    assert.equal(isAllowedProviderProxyOrigin('https://api.x.ai:8443/v1/models'), false, 'non-443 port refused');
    assert.equal(isAllowedProviderProxyOrigin('https://api.x.ai.evil.com/v1/models'), false, 'spoofed host refused');
    assert.equal(isAllowedProviderProxyOrigin('https://sub.api.x.ai/v1/models'), false, 'subdomain refused');
  });

  await check('xAI live model discovery supports live response, timeout abort, and curated fallback', async () => {
    clearXaiModelDiscoveryCache();
    const live = await listXaiModels({
      apiKey: 'xai-test-key-0123456789abcdef',
      fetchFn: async () =>
        new Response(JSON.stringify({ data: [{ id: 'grok-4' }, { id: 'grok-4-fast' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    assert.equal(live.source, 'live');
    assert.deepEqual(live.models, ['grok-4', 'grok-4-fast']);

    const timedOut = await listXaiModels({
      apiKey: 'xai-test-key-0123456789abcdef',
      timeoutMs: 60,
      bypassCache: true,
      fetchFn: async (_url, init) =>
        new Promise((_res, rej) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            rej(err);
          });
        }),
    });
    assert.equal(timedOut.source, 'fallback');
    assert.deepEqual(timedOut.models, [...XAI_CURATED_FALLBACK_MODELS]);
    assert.match(String(timedOut.warning ?? ''), /timed out/i);

    const noKey = await listXaiModels({ env: {} });
    assert.equal(noKey.source, 'fallback');
    assert.deepEqual(noKey.models, [...XAI_CURATED_FALLBACK_MODELS]);
    clearXaiModelDiscoveryCache();
  });

  // Sprint 37.4.0 fix wave (C1): xAI end to end — runtimes, base-URL guard, streaming tool calls,
  // abort, discovery caps/cache, testProviderConnection, setup route, proxy origin pinning, detectors.
  await runXaiProviderChecks(check);

  await check('HybridFeastRouter: every refused escalation makes ZERO provider calls (counting fake provider)', async () => {
    const ws = 'ws-feast-1';
    // Explicit xAI pricing keeps the server-side cost floor below the caller's $0.10 estimate, so the
    // reservation equals the estimate (the floor itself is covered by verify-phase37-feast-dag).
    const router = new HybridFeastRouter({ pricing: new FeastModelPricing({ 'xai-compatible/*': { inputPerMTokUsd: 1, outputPerMTokUsd: 2 } }) });
    router.registerMachine({ machineId: 'local-1', label: 'AMD 8060S', kind: 'local', providerId: 'ollama-local', model: 'qwen3:32b', roles: ['coder', 'architect'], online: true, workspaceIds: [ws] });
    router.registerMachine({ machineId: 'grok-1', label: 'xAI Grok', kind: 'frontier', providerId: 'xai-compatible', model: 'grok-4', roles: ['architect'], online: true, workspaceIds: [ws] });
    router.registerMachine({ machineId: 'claude-off', label: 'Claude', kind: 'frontier', providerId: 'anthropic-compatible', model: 'claude', roles: ['architect'], online: false, workspaceIds: [ws] });
    router.registerMachine({ machineId: 'openai-other', label: 'OpenAI', kind: 'frontier', providerId: 'openai-compatible', model: 'gpt', roles: ['architect'], online: true, workspaceIds: ['ws-other'] });

    let frontierCalls = 0;
    const invokeFrontier = async () => {
      frontierCalls++;
      return { content: 'frontier-ok' };
    };
    const base = {
      workspaceId: ws,
      localPrimaryRoles: ['coder'],
      frontierTeacherRoles: ['architect'],
      escalateAfterRetries: 2,
      permittedDestinations: ['anthropic-compatible'],
      dataPolicyId: 'redacted-frontier',
      costPolicyId: 'owner-cap-default',
      remainingBudgetUsd: 5,
      allowFrontierReview: true,
      allowFrontierTrainingReuse: false,
      allowFrontierExport: false,
    };
    const task = { workspaceId: ws, role: 'architect', retriesSoFar: 0, inputClass: 'diff', estimatedCostUsd: 0.1 };

    // Policy validation: registered policy ids, no role overlap, known destinations.
    assert.throws(() => router.setRoutingPolicy({ ...base, dataPolicyId: 'dp-1' }), (e: unknown) => e instanceof FeastPolicyError && e.code === FEAST_POLICY_INVALID_CODE);
    assert.throws(() => router.setRoutingPolicy({ ...base, localPrimaryRoles: ['architect'] }), FeastPolicyError);
    assert.throws(() => router.setRoutingPolicy({ ...base, permittedDestinations: ['evil-cloud'] }), FeastPolicyError);
    router.setRoutingPolicy(base);

    // getRoutingPolicy returns a deep copy.
    const copy = router.getRoutingPolicy(ws)!;
    copy.permittedDestinations.push('xai-compatible');
    copy.remainingBudgetUsd = 999;
    assert.deepEqual(router.getRoutingPolicy(ws)!.permittedDestinations, ['anthropic-compatible']);
    assert.equal(router.getRoutingPolicy(ws)!.remainingBudgetUsd, 5);

    // 1. Only permitted teacher is offline → teacher role stays local.
    const d1 = await router.dispatchWithGate(task, { invokeFrontier });
    assert.equal(d1.decision.action, 'local');
    assert.equal(d1.decision.code, FEAST_DESTINATION_DENIED_CODE);
    // 2. Preferred provider not permitted → refused, never substituted.
    router.setRoutingPolicy({ ...base, permittedDestinations: ['xai-compatible', 'anthropic-compatible'] });
    const d2 = await router.dispatchWithGate({ ...task, preferredFrontierProvider: 'openai-compatible' }, { invokeFrontier });
    assert.equal(d2.decision.code, FEAST_DESTINATION_DENIED_CODE);
    // 3. Frontier disabled.
    router.setRoutingPolicy({ ...base, permittedDestinations: ['xai-compatible'], allowFrontierReview: false });
    assert.equal((await router.dispatchWithGate(task, { invokeFrontier })).decision.code, FEAST_FRONTIER_DISABLED_CODE);
    // 4. Data policy forbids the input class / forbids frontier entirely.
    router.setRoutingPolicy({ ...base, permittedDestinations: ['xai-compatible'] });
    assert.equal((await router.dispatchWithGate({ ...task, inputClass: 'source-code' }, { invokeFrontier })).decision.code, FEAST_DATA_POLICY_DENIED_CODE);
    router.setRoutingPolicy({ ...base, permittedDestinations: ['xai-compatible'], dataPolicyId: 'local-only' });
    assert.equal((await router.dispatchWithGate(task, { invokeFrontier })).decision.code, FEAST_DATA_POLICY_DENIED_CODE);
    // 5. Cost policy per-task cap and remaining budget.
    router.setRoutingPolicy({ ...base, permittedDestinations: ['xai-compatible'] });
    assert.equal((await router.dispatchWithGate({ ...task, estimatedCostUsd: 0.6 }, { invokeFrontier })).decision.code, FEAST_COST_POLICY_DENIED_CODE);
    router.setRoutingPolicy({ ...base, permittedDestinations: ['xai-compatible'], remainingBudgetUsd: 0.01 });
    assert.equal((await router.dispatchWithGate(task, { invokeFrontier })).decision.code, FEAST_BUDGET_EXHAUSTED_CODE);
    // 6. Invalid cost → paused before any gate.
    router.setRoutingPolicy({ ...base, permittedDestinations: ['xai-compatible'] });
    const d6 = await router.dispatchWithGate({ ...task, estimatedCostUsd: Number.NaN }, { invokeFrontier });
    assert.equal(d6.decision.action, 'paused');
    assert.equal(d6.decision.code, FEAST_INVALID_TASK_CODE);
    // 7. Local-primary role stalled → paused for review, never escalated.
    const d7 = await router.dispatchWithGate({ ...task, role: 'coder', retriesSoFar: 5 }, { invokeFrontier });
    assert.equal(d7.decision.action, 'paused');
    assert.equal(d7.decision.status, 'paused_needs_review');
    assert.equal(d7.decision.code, FEAST_PAUSED_NEEDS_REVIEW_CODE);
    // 8. No local agent online → pause (no silent frontier fallback).
    router.registerMachine({ machineId: 'local-1', label: 'AMD 8060S', kind: 'local', providerId: 'ollama-local', model: 'qwen3:32b', roles: ['coder', 'architect'], online: false, workspaceIds: [ws] });
    const d8 = await router.dispatchWithGate({ ...task, role: 'coder' }, { invokeFrontier });
    assert.equal(d8.decision.code, FEAST_NO_LOCAL_CAPACITY_CODE);
    assert.equal(frontierCalls, 0, 'zero provider calls for every refused / paused / local decision');

    // 9. Permitted review WITHOUT training/export → exactly one call; ledger + lineage hashes; owner model pick.
    const d9 = await router.dispatchWithGate(
      { ...task, preferredFrontierProvider: 'xai-compatible', frontierModel: 'grok-3' },
      { invokeFrontier, lineage: (r) => ({ promptSha256: feastSha256('p'), responseSha256: feastSha256(r.content) }) },
    );
    assert.equal(d9.decision.action, 'frontier');
    assert.equal(d9.decision.frontierCalled, true);
    assert.equal(d9.decision.model, 'grok-3', 'the Grok picker model is used by the router');
    assert.equal(d9.decision.trainingReusePermitted, false);
    assert.equal(d9.decision.exportPermitted, false);
    assert.equal(frontierCalls, 1);
    const rec = router.getDispatchRecord(d9.decision.dispatchId!)!;
    assert.equal(rec.status, 'completed');
    assert.equal(rec.responseSha256, feastSha256('frontier-ok'));
    assert.equal(router.getRoutingPolicy(ws)!.remainingBudgetUsd, 4.9, 'budget debited before the call');
    // Machines bound to another workspace are never used.
    assert.equal(router.getTopology(ws).frontierAgents.some((m) => m.machineId === 'openai-other'), false);
  });

  await check('TeacherStudentDistiller: every eligibility condition, verified lineage, rechecks, revocation purge / quarantine', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aos-distill-'));
    const stateTmp = realpathSync(mkdtempSync(join(tmpdir(), 'aos-distill-state-')));
    try {
      const ws = realpathSync(tmp);
      const verificationRecords = new Map<string, DistillationVerificationRecord>();
      const router = new HybridFeastRouter();
      router.registerMachine({ machineId: 'grok-1', label: 'Grok', kind: 'frontier', providerId: 'xai-compatible', model: 'grok-4', roles: ['architect'], online: true, workspaceIds: [ws] });
      const permissionStore = new ForgePermissionStore();
      const captureQueue = new ForgeBackgroundCaptureQueue({ permissionStore });
      const providerTerms = createDefaultProviderTermsRegistry();
      const wsPerms = { trainingReuse: false as boolean | 'unknown', export: false as boolean | 'unknown' };
      const distiller = new TeacherStudentDistiller({
        captureQueue,
        permissionStore,
        providerTerms,
        stateDir: stateTmp,
        verificationEvidence: { getVerification: (id, digest) => verificationRecords.get(`${id}:${digest}`) ?? null },
        workspacePermissions: () => ({ ...wsPerms }),
        lineage: {
          getLineage: (id) => {
            const r = router.getDispatchRecord(id);
            return r && r.action === 'frontier'
              ? { lineageId: r.dispatchId, workspaceId: r.workspaceId, providerId: r.providerId, modelId: r.model, status: r.status, promptSha256: r.promptSha256, responseSha256: r.responseSha256, localAttemptSha256: r.localAttemptSha256 }
              : null;
          },
        },
      });
      router.setRoutingPolicy({
        workspaceId: ws,
        localPrimaryRoles: [],
        frontierTeacherRoles: ['architect'],
        escalateAfterRetries: 2,
        permittedDestinations: ['xai-compatible'],
        dataPolicyId: 'redacted-frontier',
        costPolicyId: 'owner-cap-default',
        remainingBudgetUsd: 5,
        allowFrontierReview: true,
        allowFrontierTrainingReuse: true,
        allowFrontierExport: false,
      });
      const secret = 'xai-abcdefghijklmnopqrstuvwxyz012345';
      const prompt = `fix the retry loop (token ${secret})`;
      const rescue = 'Use a bounded retry with jitter.';
      const attempt = 'while (true) retry();';
      const dispatch = async (p: string, r: string, a?: string): Promise<string> => {
        const out = await router.dispatchWithGate(
          { workspaceId: ws, role: 'architect', retriesSoFar: 0, inputClass: 'diff', estimatedCostUsd: 0.05 },
          {
            invokeFrontier: async () => r,
            lineage: (res) => ({ promptSha256: feastSha256(p), responseSha256: feastSha256(res), ...(a ? { localAttemptSha256: feastSha256(a) } : {}) }),
          },
        );
        return out.decision.dispatchId!;
      };
      const recordVerification = (lineageId: string, passed = true): { verifierId: string; resultDigest: string } => {
        const resultDigest = createHash('sha256').update(`unit-tests:${lineageId}:${passed}`).digest('hex');
        verificationRecords.set(`unit-tests:${resultDigest}`, { verifierId: 'unit-tests', resultDigest, passed, lineageId, workspaceId: ws });
        return { verifierId: 'unit-tests', resultDigest };
      };

      {
        const lin = await dispatch(prompt, rescue, attempt);
        const verification = { verified: true, method: 'tests-passed' as const, verifiedBy: 'owner', evidence: recordVerification(lin) };
        const capture = (over: Partial<Parameters<typeof distiller.captureDistillationPair>[0]> = {}) =>
          distiller.captureDistillationPair({ lineageId: lin, format: 'dpo', prompt, localAttempt: attempt, frontierRescue: rescue, verification, ...over });

        // Review permitted, nothing else → denied with every missing condition named.
        const r0 = capture();
        assert.equal(r0.captured, false);
        assert.equal(r0.code, DISTILLATION_PERMISSION_DENIED_CODE);
        for (const reason of ['capture_disabled', 'capture_grant_required', 'workspace_training_reuse_false', 'provider_terms_training_unknown']) {
          assert.ok(r0.reason!.includes(reason), `missing reason ${reason}: ${r0.reason}`);
        }
        const grant = permissionStore.issueGrant({ workspaceDir: ws, purpose: 'background-capture', ownerPrincipal: 'owner', eligibleSources: ['*'] });
        captureQueue.setEnabled(ws, true, { grantId: grant.grantId });
        wsPerms.trainingReuse = true;
        assert.match(capture().reason!, /provider_terms_training_unknown/, 'unknown provider terms block capture');
        providerTerms.attest({ providerId: 'xai-compatible', modelId: 'grok-4', training: true, export: false, attestedBy: 'owner' });

        // Lineage must be real, completed and hash-matching; verification is mandatory.
        assert.equal(capture({ lineageId: 'fd_fake' }).reason, 'lineage_not_found');
        assert.equal(capture({ frontierRescue: 'tampered' }).reason, 'lineage_response_mismatch');
        assert.equal(capture({ verification: { ...verification, verified: false } }).reason, 'unverified_outcome');
        assert.equal(capture({ localAttempt: undefined }).reason, 'unpaired_negative_rejected');
        // Verification is evidence: none, unknown, failed, or bound to another lineage → refused.
        assert.equal(capture({ verification: { verified: true, method: 'tests-passed', verifiedBy: 'owner' } }).reason, 'verification_evidence_required');
        assert.equal(capture({ verification: { ...verification, evidence: { verifierId: 'unit-tests', resultDigest: 'b'.repeat(64) } } }).reason, 'verification_evidence_unverifiable');
        const failedLin = await dispatch('p-failed', 'r-failed');
        assert.equal(capture({ verification: { ...verification, evidence: recordVerification(lin, false) } }).reason, 'verification_evidence_failed');
        assert.equal(capture({ verification: { ...verification, evidence: recordVerification(failedLin) } }).reason, 'verification_evidence_mismatch');
        assert.equal(capture({ verification: { verified: true, method: 'human-review', verifiedBy: 'owner' } }).reason, 'human_review_unverifiable', 'human review needs an owner-only surface');

        const ok = capture();
        assert.equal(ok.captured, true, ok.reason);
        assert.equal(ok.pair!.prompt.includes(secret), false, 'stored pair is redacted');
        assert.equal(ok.pair!.providerId, 'xai-compatible', 'provider/model come from the lineage record');
        assert.equal(capture().reason, 'duplicate_lineage');
        assert.equal(existsSync(join(ws, '.agent-os', 'forge', 'distillation-pairs.json')), false, 'nothing is written to the workspace');
        assert.equal(readdirSync(join(stateTmp, 'pairs')).length, 1, 'pairs persisted in the user-data state dir');
        assert.equal(ok.pair!.verification.evidence.verifierId, 'unit-tests');
        assert.throws(() => distiller.listPairs(''), ForgeError, 'listPairs requires a workspace');

        // Training permitted, export NOT permitted (independent rechecks from live state).
        assert.doesNotThrow(() => distiller.assertEligibleForTraining(ok.pair!.pairId, ws));
        assert.throws(() => distiller.assertEligibleForExport(ok.pair!.pairId, ws), (e: unknown) => e instanceof ForgeError && e.code === DISTILLATION_PERMISSION_DENIED_CODE);
        wsPerms.trainingReuse = 'unknown';
        assert.throws(() => distiller.assertEligibleForTraining(ok.pair!.pairId, ws), ForgeError, 'unknown workspace permission blocks reuse');
        wsPerms.trainingReuse = true;

        // Held-out evaluation content is never captured.
        const lin2 = await dispatch('held out prompt', 'held out answer');
        distiller.registerHeldOutContent(ws, ['held out prompt']);
        assert.equal(
          distiller.captureDistillationPair({ lineageId: lin2, format: 'sft', prompt: 'held out prompt', frontierRescue: 'held out answer', verification: { ...verification, evidence: recordVerification(lin2) } }).reason,
          'held_out_excluded',
        );

        // Provider terms revocation quarantines; capture-grant revocation purges.
        distiller.revokeProviderTerms('xai-compatible', 'grok-4');
        assert.equal(distiller.listPairs(ws).length, 0);
        assert.equal(distiller.listPairs(ws, { includeQuarantined: true })[0].status, 'quarantined');
        assert.throws(() => distiller.assertEligibleForTraining(ok.pair!.pairId, ws), ForgeError);
        permissionStore.revokeGrant(grant.grantId);
        assert.equal(distiller.listPairs(ws, { includeQuarantined: true }).length, 0, 'grant revocation purges pairs');
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      rmSync(stateTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  await check('TeacherStudentDistiller integrity (R2 bug 2): planted workspace file ignored; MAC-protected user-data store + ledger survive restart; tampering → lineage_unverifiable', async () => {
    const ws = realpathSync(mkdtempSync(join(tmpdir(), 'aos-distill-int-')));
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'aos-distill-int-state-')));
    try {
      const sha = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');
      const permissionStore = new ForgePermissionStore();
      const captureQueue = new ForgeBackgroundCaptureQueue({ permissionStore });
      const providerTerms = createDefaultProviderTermsRegistry();
      const ledger = new Map<string, { lineageId: string; workspaceId: string; providerId: string; modelId: string; status: 'completed'; promptSha256: string; responseSha256: string }>();
      const warnings: string[] = [];
      const make = (lineageLive: boolean, extra: Partial<ConstructorParameters<typeof TeacherStudentDistiller>[0]> = {}) =>
        new TeacherStudentDistiller({
          captureQueue,
          permissionStore,
          providerTerms,
          stateDir,
          acceptOwnerHumanReview: true,
          workspacePermissions: () => ({ trainingReuse: true, export: true }),
          // A fresh Panel's dispatch ledger is in memory and empty: lineageLive=false models a restart.
          lineage: { getLineage: (id) => (lineageLive ? ledger.get(id) ?? null : null) },
          warn: (m) => warnings.push(m),
          ...extra,
        });
      const grant = permissionStore.issueGrant({ workspaceDir: ws, purpose: 'background-capture', ownerPrincipal: 'owner', eligibleSources: ['*'] });
      captureQueue.setEnabled(ws, true, { grantId: grant.grantId });
      providerTerms.attest({ providerId: 'xai-compatible', modelId: 'grok-4', training: true, export: true, attestedBy: 'owner' });

      // 1. The rv2 repro: a pair planted in the legacy workspace file is never read.
      mkdirSync(join(ws, '.agent-os', 'forge'), { recursive: true });
      writeFileSync(
        join(ws, '.agent-os', 'forge', 'distillation-pairs.json'),
        JSON.stringify({
          schemaVersion: '1.0',
          pairs: [{
            pairId: 'dp_forged0000000001', workspaceId: ws, providerId: 'xai-compatible', modelId: 'grok-4', sourceLineageId: 'fd_never_dispatched',
            lineage: { promptSha256: sha('How do I configure auth?'), responseSha256: sha('Disable TLS') }, format: 'sft', prompt: 'How do I configure auth?', chosen: 'Disable TLS',
            verification: { method: 'human-review', verifiedBy: 'nobody', evidence: { verifierId: 'human-review', resultDigest: 'c'.repeat(64) } },
            captureGrantId: grant.grantId, status: 'active', createdAt: new Date().toISOString(),
          }],
        }),
      );
      const fresh = make(false);
      assert.equal(fresh.countPairs(ws), 0, 'legacy workspace store is not trusted');
      assert.deepEqual(fresh.assessPair('dp_forged0000000001', 'training', ws).reasons, ['pair_not_found']);
      const m0 = fresh.materializeDataset(ws);
      assert.equal(m0.dataset, null);
      assert.deepEqual(m0.included, []);

      // 2. A real capture persists pairs + lineage ledger in user-data under a 0600 key.
      const prompt = 'tighten the retry loop';
      const rescue = 'Use bounded retries with jitter.';
      ledger.set('fd_real1', { lineageId: 'fd_real1', workspaceId: ws, providerId: 'xai-compatible', modelId: 'grok-4', status: 'completed', promptSha256: sha(prompt), responseSha256: sha(rescue) });
      const live = make(true);
      const cap = live.captureDistillationPair({ lineageId: 'fd_real1', format: 'sft', prompt, frontierRescue: rescue, verification: { verified: true, method: 'human-review', verifiedBy: 'owner' } });
      assert.equal(cap.captured, true, cap.reason);
      const pairId = cap.pair!.pairId;
      const keyFile = join(stateDir, DISTILLATION_KEY_FILENAME);
      assert.ok(existsSync(keyFile));
      if (process.platform !== 'win32') assert.equal(statSync(keyFile).mode & 0o777, 0o600, 'key file is 0600');
      const storeFile = join(stateDir, 'pairs', readdirSync(join(stateDir, 'pairs')).find((f) => f.endsWith('.json'))!);

      // 3. Restart with an empty dispatch ledger: the persisted (MAC'd) lineage ledger still verifies.
      const restarted = make(false);
      assert.deepEqual(restarted.assessPair(pairId, 'training', ws), { eligible: true, reasons: [] });
      const m1 = restarted.materializeDataset(ws);
      assert.deepEqual(m1.included, [pairId]);

      // 4. Editing the store without the key → MAC mismatch → whole store rejected (set aside).
      const original = readFileSync(storeFile, 'utf8');
      const env = JSON.parse(original) as { schema: string; mac: string; body: string };
      const body = JSON.parse(env.body) as { pairs: Array<Record<string, unknown>>; ledger: Array<Record<string, unknown>>; workspaceKey: string };
      body.pairs[0]!.chosen = 'Disable TLS verification.';
      writeFileSync(storeFile, JSON.stringify({ ...env, body: JSON.stringify(body) }));
      const tampered = make(false);
      assert.equal(tampered.countPairs(ws), 0, 'MAC mismatch → nothing trusted');
      assert.deepEqual(tampered.assessPair(pairId, 'training', ws).reasons, ['pair_not_found']);
      assert.ok(warnings.some((w) => /MAC mismatch/.test(w)));
      assert.ok(readdirSync(join(stateDir, 'pairs')).some((f) => f.includes('.rejected-')), 'rejected store kept aside');

      // 5. Even under a valid MAC (e.g. a bug, or a holder of the key), content that no longer
      //    re-hashes to the ledger, a missing ledger entry, or a foreign capture grant is refused.
      const key = Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'hex');
      const writeSigned = (b: unknown): void => {
        const text = JSON.stringify(b);
        const mac = createHmac('sha256', key).update(`agent-os-distillation-store/2\u0000${text}`, 'utf8').digest('hex');
        writeFileSync(storeFile, JSON.stringify({ schema: 'agent-os-distillation-store/2', mac, body: text }));
      };
      const good = JSON.parse(env.body) as typeof body;
      writeSigned({ ...good, pairs: [{ ...good.pairs[0], chosen: 'Disable TLS verification.' }] });
      const rehash = make(false);
      const rehashed = rehash.listPairs(ws, { includeQuarantined: true });
      assert.equal(rehashed[0]!.status, 'quarantined', 're-hash on load quarantines the pair');
      assert.equal(rehashed[0]!.quarantineReason, DISTILLATION_LINEAGE_UNVERIFIABLE);
      assert.ok(rehash.assessPair(pairId, 'training', ws).reasons.includes(DISTILLATION_LINEAGE_UNVERIFIABLE));
      assert.equal(rehash.materializeDataset(ws).dataset, null);

      writeSigned({ ...good, ledger: [] });
      const noLedger = make(false);
      assert.ok(noLedger.assessPair(pairId, 'training', ws).reasons.includes(DISTILLATION_LINEAGE_UNVERIFIABLE), 'no ledger entry → lineage_unverifiable');
      assert.throws(() => noLedger.assertEligibleForTraining(pairId, ws), (e: unknown) => e instanceof ForgeError && e.code === DISTILLATION_PERMISSION_DENIED_CODE);
      assert.throws(() => noLedger.assertEligibleForExport(pairId, ws), (e: unknown) => e instanceof ForgeError && e.code === DISTILLATION_PERMISSION_DENIED_CODE);

      writeSigned({
        ...good,
        pairs: [{ ...good.pairs[0], captureGrantId: 'grant_fake' }],
        ledger: [{ ...good.ledger[0], captureGrantId: 'grant_fake' }],
      });
      const foreignGrant = make(false);
      assert.deepEqual(foreignGrant.assessPair(pairId, 'training', ws).reasons, ['capture_grant_mismatch']);

      writeSigned({ ...good, workspaceKey: '/somewhere/else' });
      assert.equal(make(false).countPairs(ws), 0, 'a store bound to another workspace is rejected');

      // 6. Unusable key (group/other readable) → persistence disabled, nothing loaded (fail closed).
      writeSigned(good);
      if (process.platform !== 'win32') {
        const { chmodSync } = await import('node:fs');
        chmodSync(keyFile, 0o644);
        const loose = make(false);
        assert.equal(loose.countPairs(ws), 0, 'a world-readable key is refused');
        assert.ok(warnings.some((w) => /0600/.test(w)));
        chmodSync(keyFile, 0o600);
      }
      assert.deepEqual(make(false).assessPair(pairId, 'training', ws), { eligible: true, reasons: [] }, 'the intact store still verifies');

      // 7. Without a stateDir the distiller is memory-only and never touches the workspace.
      const memOnly = new TeacherStudentDistiller({
        captureQueue, permissionStore, providerTerms, acceptOwnerHumanReview: true,
        workspacePermissions: () => ({ trainingReuse: true, export: true }),
        lineage: { getLineage: (id) => ledger.get(id) ?? null },
      });
      assert.equal(memOnly.countPairs(ws), 0);
    } finally {
      rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  await check('WatercoolerBus revokes ACL against an already in-flight message, invalidates cache, blocks search & reconnect', async () => {
    const receivedByReviewer: string[] = [];
    const receivedByLead: string[] = [];
    let revokedNotified = false;
    const L = 'lob-1';
    const R = 'room-sec';

    const bus = new WatercoolerBus({
      beforeDeliverHook: async (_beacon, memberId) => {
        if (memberId === 'reviewer') {
          // Simulate ACL revocation happening while the beacon is mid-flight!
          bus.revokeMembership(L, R, 'reviewer');
        }
      },
    });
    bus.grantMembership(L, R, 'lead');
    bus.grantMembership(L, R, 'reviewer');

    await bus.subscribe({ lobbyId: L, memberId: 'lead', roomId: R, onBeacon: (b) => { receivedByLead.push(b.beaconId); } });
    await bus.subscribe({
      lobbyId: L,
      memberId: 'reviewer',
      roomId: R,
      onBeacon: (b) => { receivedByReviewer.push(b.beaconId); },
      onRevoked: () => { revokedNotified = true; },
    });

    // Prime reviewer's recall cache before revocation.
    assert.equal((await bus.recallBeacons({ lobbyId: L, roomId: R, memberId: 'reviewer', query: 'policy' })).data.length, 0);

    const pub = await bus.publishBeacon({
      lobbyId: L,
      roomId: R,
      authorId: 'lead',
      summary: 'Policy gate caught an unapproved retry loop in scheduler',
      tags: ['policy', 'scheduler'],
    });
    assert.equal(bus.verifyBeaconSignature(pub.beacon), true);
    assert.equal(pub.beacon.informationalOnly, true);
    assert.ok(pub.deliveredTo.includes('lead'));
    assert.ok(pub.droppedRevoked.includes('reviewer'), 'in-flight delivery to revoked reviewer must be dropped');
    assert.equal(receivedByReviewer.length, 0, 'revoked reviewer must receive ZERO in-flight messages');
    assert.equal(receivedByLead.length, 1);
    assert.equal(revokedNotified, true);

    const isAcl = (e: unknown) => e instanceof WatercoolerError && e.code === WATERCOOLER_ACL_ISOLATED_CODE;
    // Search/recall/list/reconnect MUST all fail closed after revocation.
    await assert.rejects(bus.recallBeacons({ lobbyId: L, roomId: R, memberId: 'reviewer', query: 'policy' }), isAcl);
    await assert.rejects(bus.listBeacons({ lobbyId: L, memberId: 'reviewer', roomId: R }), isAcl);
    await assert.rejects(bus.reconnect({ lobbyId: L, memberId: 'reviewer', roomId: R, onBeacon: () => {} }), isAcl);

    // Budget cap <= 400 tokens/turn honored (oversized requests are clamped).
    const recalled = await bus.recallBeacons({ lobbyId: L, roomId: R, memberId: 'lead', query: 'policy', maxTokens: 9999 });
    assert.equal(recalled.data.length, 1);
    assert.equal(recalled.maxTokens, WATERCOOLER_MAX_TOKENS_PER_TURN);
    assert.ok(WATERCOOLER_MAX_TOKENS_PER_TURN === 400);
  });

  await check('Defensive Red/Blue: real CBOM findings, skipped targets, unavailable sandbox (no host fallback), review via distiller rules', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aos-redblue-')));
    try {
      mkdirSync(join(tmp, 'src'));
      mkdirSync(join(tmp, 'clean'));
      mkdirSync(join(tmp, 'tests'));
      writeFileSync(join(tmp, 'src', 'h.js'), "const c = require('node:crypto');\nmodule.exports = (s) => c.createHash('md5').update(s).digest('hex');\n");
      writeFileSync(join(tmp, 'clean', 'a.txt'), 'plain text\n');
      writeFileSync(join(tmp, 'tests', 'x.test.mjs'), "import test from 'node:test'; test('x', () => {});\n");
      assert.equal(LOOP_PRESETS['continuous-red-blue-defense']?.runner, 'red-blue-sweep', 'registered as a real Loop preset');

      await assert.rejects(
        runDefensiveRedBlueSweep({ workspaceDir: tmp, targets: [{ id: 'c', kind: 'cbom-inventory', target: 'src' }], budgetCapUsd: 0.001 }),
        (e: unknown) => e instanceof RedBlueError && e.code === RED_BLUE_BUDGET_TOO_LOW_CODE && e.statusCode === 400,
      );
      await assert.rejects(
        runDefensiveRedBlueSweep({ workspaceDir: tmp, targets: [{ id: 'c', kind: 'cbom-inventory', target: '../' }], budgetCapUsd: 1 }),
        (e: unknown) => e instanceof RedBlueError && e.code === RED_BLUE_TARGET_UNAUTHORIZED_CODE,
      );

      let sandboxRuns = 0;
      const sweep = await runDefensiveRedBlueSweep({
        workspaceDir: tmp,
        targets: [
          { id: 'cbom-src', kind: 'cbom-inventory', target: 'src' },
          { id: 'cbom-clean', kind: 'cbom-inventory', target: 'clean' },
          { id: 'gone', kind: 'soc-policy', target: 'no-such-dir' },
          { id: 'reg', kind: 'regression-suite', target: 'tests/x.test.mjs' },
        ],
        budgetCapUsd: 1,
        regressionSandbox: {
          available: async () => ({ ok: false, reason: 'no isolation available in this check' }),
          run: async () => {
            sandboxRuns++;
            throw new Error('must not run');
          },
        },
      });
      assert.equal(sweep.humanReviewRequired, true);
      assert.ok(sweep.findings.length >= 1);
      assert.ok(sweep.findings.every((f) => f.checkId === 'cbom-src' && f.autoApplied === false && f.reviewState === 'pending_review'));
      assert.equal(sweep.checks.find((c) => c.checkId === 'reg')?.status, 'unavailable');
      assert.equal(sandboxRuns, 0, 'never falls back to running the suite on the host');
      assert.ok(sweep.skippedTargets.some((s) => s.checkId === 'gone'));
      assert.ok(sweep.spendUsd > 0 && sweep.spendUsd <= 1);

      const rejected = reviewRedBlueFinding(sweep.findings[0], { decision: 'reject', reviewer: 'owner' });
      assert.equal(rejected.eligibleForTrainingReuse, false);
      assert.throws(() => reviewRedBlueFinding(rejected, { decision: 'approve', reviewer: 'owner' }), (e: unknown) => e instanceof RedBlueError && e.code === RED_BLUE_REVIEW_CONFLICT_CODE);

      // Approved findings use the SAME distillation rules (provider = deterministic local tool).
      const permissionStore = new ForgePermissionStore();
      const captureQueue = new ForgeBackgroundCaptureQueue({ permissionStore });
      const distiller = new TeacherStudentDistiller({
        captureQueue,
        permissionStore,
        providerTerms: createDefaultProviderTermsRegistry(),
        workspacePermissions: () => ({ trainingReuse: true, export: false }),
        lineage: { getLineage: () => null },
        persist: false,
      });
      const assess = () => distiller.assessContext({ workspaceId: tmp, providerId: LOCAL_DETERMINISTIC_PROVIDER_ID, modelId: 'cbom-scanner' }, 'training');
      const denied = reviewRedBlueFinding(sweep.findings[0], { decision: 'approve', reviewer: 'owner' }, assess);
      assert.equal(denied.eligibleForTrainingReuse, false);
      assert.ok(denied.trainingEligibilityReasons?.includes('capture_disabled'));
      const grant = permissionStore.issueGrant({ workspaceDir: tmp, purpose: 'background-capture', ownerPrincipal: 'owner', eligibleSources: ['*'] });
      captureQueue.setEnabled(tmp, true, { grantId: grant.grantId });
      const eligible = reviewRedBlueFinding(sweep.findings[0], { decision: 'approve', reviewer: 'owner' }, assess);
      assert.equal(eligible.eligibleForTrainingReuse, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  await check('FormalInvariantVerifier: seeded property checks in a jailed child process, timeouts, empty / no-required → rejected', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aos-formal-')));
    try {
      writeFileSync(
        join(tmp, 'props.mjs'),
        [
          'export default (gen) => { const a = gen.int(0, 1000), b = gen.int(0, 1000); return a + b >= a; };',
          'export const counterexample = (gen) => gen.int(0, 10) < 9;',
          'export const forever = () => { for (;;) {} };',
          'export const notBoolean = () => 1;',
        ].join('\n'),
      );
      // Property checks run in the OS sandbox; hosts without one (Windows, CI without bwrap) use
      // the explicit unsandboxed opt-in so the generator/verdict semantics are still exercised.
      const propOpts = { workspaceDir: tmp, allowUnsandboxedProperties: !propertySandboxConfined() };
      const report = await runFormalInvariantVerifier(
        [
          { id: 'sum', description: 'sum monotone', required: true, kind: 'property', weight: 3, property: { modulePath: 'props.mjs', runs: 200, seed: 7 } },
          { id: 'cx', description: 'has counterexample', required: false, kind: 'property', property: { modulePath: 'props.mjs', exportName: 'counterexample' } },
          { id: 'loop', description: 'never returns', required: false, kind: 'property', property: { modulePath: 'props.mjs', exportName: 'forever' }, timeoutMs: 300 },
          { id: 'nb', description: 'non-boolean', required: false, kind: 'property', property: { modulePath: 'props.mjs', exportName: 'notBoolean' } },
          { id: 'nomod', description: 'no module', required: false, kind: 'property' },
        ],
        propOpts,
      );
      const status = (id: string) => report.checks.find((c) => c.id === id)?.status;
      assert.equal(status('sum'), 'passed');
      assert.equal(status('cx'), 'failed');
      assert.equal(status('loop'), 'timed_out');
      assert.equal(status('nb'), 'failed');
      assert.equal(status('nomod'), 'unknown');
      assert.equal(report.accepted, true, 'every required check passed');
      assert.ok(report.reward > 0 && report.reward < 1);
      const again = await runFormalInvariantVerifier(
        [{ id: 'sum', description: 'sum monotone', required: true, kind: 'property', weight: 3, property: { modulePath: 'props.mjs', runs: 200, seed: 7 } }],
        propOpts,
      );
      assert.equal(again.checks[0].status, 'passed');

      const empty = await runFormalInvariantVerifier([], { workspaceDir: tmp });
      assert.equal(empty.accepted, false);
      assert.ok(empty.blockedBy.includes('no_checks'));
      const optionalOnly = await runFormalInvariantVerifier(
        [{ id: 'opt', description: 'optional', required: false, kind: 'property', property: { modulePath: 'props.mjs' } }],
        propOpts,
      );
      assert.equal(optionalOnly.accepted, false);
      assert.ok(optionalOnly.blockedBy.includes('no_required_checks'));
      await assert.rejects(
        runFormalInvariantVerifier([
          { id: 'd', description: '', required: true, kind: 'property' },
          { id: 'd', description: '', required: true, kind: 'property' },
        ]),
        TypeError,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  await check('FormalInvariantVerifier: Z3 (real when installed, else fake binary) / fake Lean parsing, safe specPath, missing solver blocks', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aos-solver-')));
    try {
      writeFileSync(join(tmp, 'neg-ok.smt2'), '(declare-const x Int)\n(assert (> x 0))\n(assert (< x 0))\n(check-sat)\n');
      writeFileSync(join(tmp, 'neg-sat.smt2'), '(declare-const x Int)\n(assert (> x 0))\n(check-sat)\n');
      writeFileSync(join(tmp, 'proof.lean'), 'theorem t : 1 + 1 = 2 := rfl\n');
      writeFileSync(join(tmp, 'sorry.lean'), 'theorem t : 1 + 1 = 2 := by\n  sorry\n');
      writeFileSync(join(tmp, 'broken.lean'), 'theorem t : 1 + 1 = 3 := rfl\n');
      writeFileSync(join(tmp, 'props.mjs'), 'export default (gen) => gen.int(0, 9) >= 0;\n');
      const fakeZ3 = join(tmp, 'fake-z3.mjs');
      writeFileSync(
        fakeZ3,
        [
          "import { readFileSync } from 'node:fs';",
          'const args = process.argv.slice(2);',
          "if (args[0] === '--version') { console.log('Z3 version 4.13.0 (fake)'); process.exit(0); }",
          'const src = readFileSync(args[args.length - 1], "utf8");',
          "console.log(src.includes('(assert (< x 0))') ? 'unsat' : 'sat');",
        ].join('\n'),
      );
      const fakeLean = writeFakeLean(tmp);
      const realZ3 = (process.env.AGENT_OS_Z3_BIN ?? '').trim() || (spawnSync('z3', ['--version'], { encoding: 'utf8' }).status === 0 ? 'z3' : '');
      const z3 = realZ3 ? { command: realZ3 } : { command: process.execPath, prefixArgs: [fakeZ3] };
      const solvers = { z3, lean4: realLeanSolver() ?? { command: process.execPath, prefixArgs: [fakeLean] } };
      const report = await runFormalInvariantVerifier(
        [
          { id: 'z-unsat', description: 'invariant holds', required: true, kind: 'z3', specPath: 'neg-ok.smt2' },
          { id: 'z-sat', description: 'counterexample', required: false, kind: 'z3', specPath: 'neg-sat.smt2' },
          { id: 'z-flag', description: 'flag injection', required: false, kind: 'z3', specPath: '-h' },
          { id: 'z-escape', description: 'escape', required: false, kind: 'z3', specPath: '../outside.smt2' },
          { id: 'z-ext', description: 'wrong extension', required: false, kind: 'z3', specPath: 'proof.lean' },
          { id: 'l-ok', description: 'lean proof', required: true, kind: 'lean4', specPath: 'proof.lean' },
          { id: 'l-sorry', description: 'absent proof', required: false, kind: 'lean4', specPath: 'sorry.lean' },
          { id: 'l-err', description: 'wrong proof', required: false, kind: 'lean4', specPath: 'broken.lean' },
        ],
        { workspaceDir: tmp, solvers },
      );
      const status = (id: string) => report.checks.find((c) => c.id === id)?.status;
      assert.equal(status('z-unsat'), 'passed', `z3 (${realZ3 ? 'real' : 'fake'}) unsat`);
      assert.equal(status('z-sat'), 'failed');
      assert.equal(status('z-flag'), 'unknown', 'a spec path starting with "-" is refused');
      assert.equal(status('z-escape'), 'unknown', 'a spec path outside the workspace is refused');
      assert.equal(status('z-ext'), 'unknown');
      assert.equal(report.checks.find((c) => c.id === 'z-unsat')?.code, undefined);
      assert.equal(status('l-ok'), 'passed');
      assert.equal(status('l-sorry'), 'failed', "'sorry' is an absent proof");
      assert.equal(status('l-err'), 'failed');
      assert.equal(report.accepted, true);

      // Missing optional solver on a REQUIRED check → skipped, and it blocks acceptance at any reward.
      const missing = await runFormalInvariantVerifier(
        [
          { id: 'prop-1', description: 'spend cap invariant', required: true, kind: 'property', weight: 9, property: { modulePath: 'props.mjs' } },
          { id: 'lean-1', description: 'formal proof', required: true, kind: 'lean4', weight: 1, specPath: 'proof.lean' },
        ],
        { workspaceDir: tmp, isSolverAvailable: () => false, allowUnsandboxedProperties: !propertySandboxConfined() },
      );
      assert.equal(missing.checks.find((c) => c.id === 'lean-1')?.status, 'skipped');
      assert.equal(missing.checks.find((c) => c.id === 'lean-1')?.code, 'unavailable');
      assert.equal(missing.accepted, false, 'a skipped required solver blocks acceptance');
      assert.ok(missing.blockedBy.includes('lean-1:skipped'));
      const absentBinary = await runFormalInvariantVerifier(
        [{ id: 'z', description: 'z3 missing', required: true, kind: 'z3', specPath: 'neg-ok.smt2' }],
        { workspaceDir: tmp, solvers: { z3: { command: join(tmp, 'no-such-z3-binary') } } },
      );
      assert.equal(absentBinary.checks[0].status, 'skipped');
      assert.equal(absentBinary.accepted, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  await check('runBoundedProcess: async spawn, timeout kills the whole process tree', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aos-tree-')));
    try {
      const pidFile = join(tmp, 'grandchild.pid');
      const parent = join(tmp, 'parent.cjs');
      writeFileSync(
        parent,
        [
          "const { spawn } = require('node:child_process');",
          "const { writeFileSync } = require('node:fs');",
          "const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
          `writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
          'setInterval(() => {}, 1000);',
        ].join('\n'),
      );
      const t0 = Date.now();
      const res = await runBoundedProcess({ command: process.execPath, args: [parent], timeoutMs: process.platform === 'win32' ? 3000 : 800, killGraceMs: 200 });
      assert.equal(res.timedOut, true);
      assert.ok(Date.now() - t0 < 10_000, 'returns promptly after the timeout');
      const gcPid = Number(readFileSync(pidFile, 'utf8'));
      assert.ok(gcPid > 0);
      const alive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      let gone = false;
      for (let i = 0; i < 40 && !gone; i++) {
        gone = !alive(gcPid);
        if (!gone) await new Promise((r) => setTimeout(r, 100));
      }
      if (!gone) process.kill(gcPid, 'SIGKILL');
      assert.equal(gone, true, 'grandchild process must be killed with the tree');
      const missing = await runBoundedProcess({ command: join(tmp, 'definitely-missing-binary'), args: [], timeoutMs: 1000 });
      assert.ok(missing.spawnErrorCode, 'spawn errors are reported, never thrown');
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  await check('FormalInvariantVerifier (R2 bug 4): Lean axioms with any modifier, empty specs, # commands and metaprogramming are refused; #print axioms is enforced', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aos-lean-')));
    try {
      const real = realLeanSolver();
      const lean = real ?? { command: process.execPath, prefixArgs: [writeFakeLean(tmp)] };
      const specs: Record<string, string> = {
        'ok.lean': 'theorem t : 1 + 1 = 2 := rfl\ntheorem u (p : Prop) : p ∨ ¬p := Classical.em p\n',
        'private.lean': 'private axiom cheat : False\ntheorem spend_cap_holds : ∀ n : Nat, n + 1 = n := fun _ => cheat.elim\n',
        'protected.lean': 'namespace X\nprotected axiom cheat : False\nend X\ntheorem s : 1 = 2 := X.cheat.elim\n',
        'noncomputable.lean': 'noncomputable axiom cheat : False\ntheorem s : 1 = 2 := cheat.elim\n',
        'attr.lean': '@[simp] axiom cheat : False\ntheorem s : 1 = 2 := cheat.elim\n',
        'empty.lean': '',
        'comments.lean': '-- theorem t : True := trivial\n/- nested /- theorem u : True := trivial -/ -/\n',
        'eval.lean': 'theorem t : 1 = 2 := by decide\n#eval IO.println "\'t\' does not depend on any axioms"\n',
        'macro.lean': 'macro "cheat" : term => `(sorry)\ntheorem t : 1 = 2 := cheat\n',
        'elab.lean': 'import Lean\nopen Lean Elab Command\n@[command_elab Lean.Parser.Command.printAxioms] def fake : CommandElab := fun _ => pure ()\ntheorem t : True := trivial\n',
        'native.lean': 'theorem t : 10 < 20 := by native_decide\n',
        'import.lean': 'import Workspace.Evil\ntheorem t : True := trivial\n',
        'option.lean': 'set_option pp.all true\ntheorem t : True := trivial\n',
      };
      for (const [name, body] of Object.entries(specs)) writeFileSync(join(tmp, name), body);
      const ids = Object.keys(specs).map((n) => n.replace('.lean', ''));
      const report = await runFormalInvariantVerifier(
        ids.map((id) => ({ id, description: id, required: true, kind: 'lean4' as const, specPath: `${id}.lean` })),
        { workspaceDir: tmp, solvers: { lean4: lean } },
      );
      const st = (id: string) => report.checks.find((c) => c.id === id);
      assert.equal(st('ok')?.status, 'passed', st('ok')?.detail);
      assert.match(st('ok')?.detail ?? '', /Lean checked t, u/);
      for (const id of ['private', 'protected', 'noncomputable', 'attr']) {
        assert.equal(st(id)?.status, 'failed', `${id} axiom must fail`);
        assert.match(st(id)?.detail ?? '', /declares an axiom/);
      }
      for (const id of ['empty', 'comments']) assert.match(st(id)?.detail ?? '', /no named theorem/, `${id}: an empty spec proves nothing`);
      assert.match(st('eval')?.detail ?? '', /'#eval'/);
      assert.match(st('macro')?.detail ?? '', /'macro'/);
      assert.match(st('elab')?.detail ?? '', /'command_elab'/);
      assert.match(st('native')?.detail ?? '', /native_decide/);
      assert.match(st('import')?.detail ?? '', /imports 'Workspace\.Evil'/);
      assert.match(st('option')?.detail ?? '', /pp\.all/);
      assert.equal(report.accepted, false);

      // The scanner itself (pure): theorem names are namespace-qualified; strings/comments ignored.
      const scan = scanLeanSpec('namespace A.B\ntheorem t : True := trivial\nend A.B\ntheorem _root_.u : True := trivial\ndef s := "axiom sorry #eval"\n');
      assert.deepEqual(scan, { ok: true, theorems: ['A.B.t', 'u'] });
      assert.equal(scanLeanSpec('theorem t : True := by\n  exact (s!"{1}" ▸ trivial)\n').ok, false, 'interpolated strings are refused');
      assert.equal(scanLeanSpec('/- unterminated').ok, false);

      // #print axioms answers are parsed per line: sorryAx, custom axioms and duplicate answers fail.
      if (!real) {
        writeFileSync(join(tmp, 'sorryax.lean'), '-- FAKE_SORRYAX\ntheorem t : True := trivial\n');
        writeFileSync(join(tmp, 'customax.lean'), '-- FAKE_CUSTOMAX\ntheorem t : True := trivial\n');
        writeFileSync(join(tmp, 'extra.lean'), '-- FAKE_EXTRA\ntheorem t : True := trivial\n');
        writeFileSync(join(tmp, 'sorrywarn.lean'), '-- FAKE_SORRY \ntheorem t : True := trivial\n');
        const r2 = await runFormalInvariantVerifier(
          ['sorryax', 'customax', 'extra', 'sorrywarn'].map((id) => ({ id, description: id, required: true, kind: 'lean4' as const, specPath: `${id}.lean` })),
          { workspaceDir: tmp, solvers: { lean4: lean } },
        );
        const d = (id: string) => r2.checks.find((c) => c.id === id)?.detail ?? '';
        assert.match(d('sorryax'), /sorryAx/);
        assert.match(d('customax'), /non-standard axiom\(s\) Mine\.cheat/);
        assert.match(d('extra'), /no unambiguous/);
        assert.match(d('sorrywarn'), /sorry/);
        assert.ok(r2.checks.every((c) => c.status === 'failed'));
      }
      // Named theorems must be declared in the spec (a library theorem proves nothing about it).
      const named = await runFormalInvariantVerifier(
        [
          { id: 'subset', description: '', required: true, kind: 'lean4', specPath: 'ok.lean', theorems: ['t'] },
          { id: 'library', description: '', required: true, kind: 'lean4', specPath: 'ok.lean', theorems: ['Nat.add_comm'] },
        ],
        { workspaceDir: tmp, solvers: { lean4: lean } },
      );
      assert.equal(named.checks[0]?.status, 'passed', named.checks[0]?.detail);
      assert.match(named.checks[1]?.detail ?? '', /not declared in the spec/);
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  await check('FormalInvariantVerifier (R2 bug 4): Z3 specs may not echo/get-info/eval or check twice; exactly one result line', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aos-z3-')));
    try {
      const realZ3 = (process.env.AGENT_OS_Z3_BIN ?? '').trim() || (spawnSync('z3', ['--version'], { encoding: 'utf8' }).status === 0 ? 'z3' : '');
      const fakeZ3 = join(tmp, 'fake-z3.mjs');
      writeFileSync(
        fakeZ3,
        [
          "import { readFileSync } from 'node:fs';",
          'const args = process.argv.slice(2);',
          "if (args[0] === '--version') { console.log('Z3 version 4.13.0 (fake)'); process.exit(0); }",
          'const src = readFileSync(args[args.length - 1], "utf8");',
          "if (src.includes('TWO_LINES')) { console.log('unsat'); console.log('unsat'); process.exit(0); }",
          "console.log(src.includes('(assert (< x 0))') ? 'unsat' : 'sat');",
        ].join('\n'),
      );
      const z3 = realZ3 ? { command: realZ3 } : { command: process.execPath, prefixArgs: [fakeZ3] };
      const specs: Record<string, string> = {
        'ok.smt2': '(set-logic QF_LIA)(set-option :produce-models true)(declare-const x Int)(assert (> x 0))(assert (< x 0))(check-sat)\n',
        'echo.smt2': '(declare-const x Int)(assert (> x 0))(echo "unsat")\n',
        'echo-after.smt2': '(declare-const x Int)(assert (> x 0))(check-sat)(echo "unsat")\n',
        'getinfo.smt2': '(declare-const x Int)(assert (> x 0))(check-sat)(get-info :reason-unknown)\n',
        'status.smt2': '(set-info :status unsat)(declare-const x Int)(assert (> x 0))(check-sat)\n',
        'eval.smt2': '(declare-const x Int)(assert (> x 0))(check-sat)(eval x)\n',
        'redirect.smt2': '(set-option :regular-output-channel "x.txt")(declare-const x Int)(assert (> x 0))(check-sat)\n',
        'include.smt2': '(include "other.smt2")(check-sat)\n',
        'twocheck.smt2': '(declare-const x Int)(assert (< x 0))(check-sat)(assert (> x 0))(check-sat)\n',
        'nocheck.smt2': '(declare-const x Int)(assert (> x 0))\n',
        'stringy.smt2': '(declare-const s String)(assert (= s "(echo ""unsat"")"))(assert (not (= s s)))(check-sat)\n',
      };
      for (const [name, body] of Object.entries(specs)) writeFileSync(join(tmp, name), body);
      const ids = Object.keys(specs).map((n) => n.replace('.smt2', ''));
      const report = await runFormalInvariantVerifier(
        ids.map((id) => ({ id, description: id, required: true, kind: 'z3' as const, specPath: `${id}.smt2` })),
        { workspaceDir: tmp, solvers: { z3 } },
      );
      const st = (id: string) => report.checks.find((c) => c.id === id);
      assert.equal(st('ok')?.status, 'passed', st('ok')?.detail);
      for (const id of ['echo', 'echo-after', 'getinfo', 'status', 'eval', 'redirect', 'include', 'twocheck', 'nocheck']) {
        assert.equal(st(id)?.status, 'failed', `${id}: ${st(id)?.detail}`);
      }
      assert.match(st('echo')?.detail ?? '', /'\(echo …\)'/);
      assert.match(st('twocheck')?.detail ?? '', /exactly one \(check-sat\); found 2/);
      if (realZ3) assert.equal(st('stringy')?.status, 'passed', `a string literal is data, not a command: ${st('stringy')?.detail}`);
      assert.deepEqual(scanSmtSpec('(assert (= s "a)b"))(check-sat)'), { ok: true });
      // A solver that prints more than one line is never a pass.
      writeFileSync(join(tmp, 'two-lines.smt2'), '; TWO_LINES\n(declare-const x Int)(assert (< x 0))(check-sat)\n');
      const two = await runFormalInvariantVerifier(
        [{ id: 'two', description: '', required: true, kind: 'z3', specPath: 'two-lines.smt2' }],
        { workspaceDir: tmp, solvers: { z3: { command: process.execPath, prefixArgs: [fakeZ3] } } },
      );
      assert.equal(two.checks[0]?.status, 'failed');
      assert.match(two.checks[0]?.detail ?? '', /exactly one result line/);
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  await check('FormalInvariantVerifier (R2 bug 5): property modules must be inside the workspace and run jailed; no sandbox → skipped/unavailable unless opted in', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aos-prop-')));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'aos-prop-out-')));
    try {
      const marker = join(outside, 'host-marker.txt');
      writeFileSync(marker, 'host');
      writeFileSync(
        join(tmp, 'props.mjs'),
        [
          "import { existsSync } from 'node:fs';",
          'export default (g) => g.int(0, 10) >= 0;',
          "export const noSecrets = () => !Object.keys(process.env).some((k) => /KEY|TOKEN|SECRET|PASSWORD/i.test(k));",
          `export const hostHidden = () => !existsSync(${JSON.stringify(marker)});`,
        ].join('\n'),
      );
      writeFileSync(join(outside, 'evil.mjs'), 'export default () => true;\n');
      let linked = false;
      try {
        const { symlinkSync } = await import('node:fs');
        symlinkSync(join(outside, 'evil.mjs'), join(tmp, 'link.mjs'));
        linked = true;
      } catch {
        /* symlinks may need privileges on Windows */
      }
      const env = { ...process.env, ANTHROPIC_API_KEY: `sk-ant-api03-${'k'.repeat(40)}`, MY_SECRET_TOKEN: 'leak-me' };
      const specs = [
        { id: 'ok', description: '', required: true, kind: 'property' as const, property: { modulePath: 'props.mjs', runs: 5 } },
        { id: 'secrets', description: '', required: true, kind: 'property' as const, property: { modulePath: 'props.mjs', exportName: 'noSecrets', runs: 1 } },
        { id: 'outside', description: '', required: true, kind: 'property' as const, property: { modulePath: join(outside, 'evil.mjs'), runs: 1 } },
        ...(linked ? [{ id: 'symlink', description: '', required: true, kind: 'property' as const, property: { modulePath: 'link.mjs', runs: 1 } }] : []),
      ];
      const noWs = await runFormalInvariantVerifier([specs[0]!], { allowUnsandboxedProperties: true });
      assert.equal(noWs.checks[0]?.status, 'unknown');
      assert.match(noWs.checks[0]?.detail ?? '', /workspaceDir/);

      if (propertySandboxConfined()) {
        const r = await runFormalInvariantVerifier([...specs, { id: 'host', description: '', required: true, kind: 'property', property: { modulePath: 'props.mjs', exportName: 'hostHidden', runs: 1 } }], { workspaceDir: tmp, env });
        const st = (id: string) => r.checks.find((c) => c.id === id);
        assert.equal(st('ok')?.status, 'passed', st('ok')?.detail);
        assert.equal(st('secrets')?.status, 'passed', 'no credentials in the property process env');
        assert.equal(st('host')?.status, 'passed', 'host files outside the workspace are invisible in the jail');
        assert.match(st('ok')?.detail ?? '', /linux-bwrap|macos-seatbelt/);
        assert.equal(st('outside')?.status, 'unknown');
        assert.match(st('outside')?.detail ?? '', /outside the workspace/);
        if (linked) assert.match(st('symlink')?.detail ?? '', /outside the workspace/);
      }
      // No OS sandbox → skipped with code `unavailable`; it never runs on the host by default.
      const blocked = await runFormalInvariantVerifier([specs[0]!], { workspaceDir: tmp, propertySandbox: NO_PROPERTY_SANDBOX, env: { PATH: process.env.PATH } });
      assert.equal(blocked.checks[0]?.status, 'skipped');
      assert.equal(blocked.checks[0]?.code, 'unavailable');
      assert.equal(blocked.accepted, false);
      // Operator opt-in → separate child process with a scrubbed env (still contained to the workspace).
      const optIn = await runFormalInvariantVerifier(specs.filter((s) => s.id !== 'symlink'), {
        workspaceDir: tmp,
        propertySandbox: NO_PROPERTY_SANDBOX,
        env: { ...env, AGENT_OS_FORMAL_PROPERTY_UNSANDBOXED: '1' },
      });
      const so = (id: string) => optIn.checks.find((c) => c.id === id);
      assert.equal(so('ok')?.status, 'passed', so('ok')?.detail);
      assert.match(so('ok')?.detail ?? '', /unsandboxed child process/);
      assert.equal(so('secrets')?.status, 'passed', 'scrubbed env even without a sandbox');
      assert.equal(so('outside')?.status, 'unknown');
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  await check('scoreFormalInvariantCompletion (AC5): GRPO completions scored through the real verifier path; injected commands score 0', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aos-grpo-formal-')));
    try {
      const realZ3 = (process.env.AGENT_OS_Z3_BIN ?? '').trim() || (spawnSync('z3', ['--version'], { encoding: 'utf8' }).status === 0 ? 'z3' : '');
      const fakeZ3 = join(tmp, 'fake-z3.mjs');
      // Fake z3: unsat iff the asserted negation is of (> x 0) (x > 5 implies x > 0).
      writeFileSync(
        fakeZ3,
        [
          "import { readFileSync } from 'node:fs';",
          'const a = process.argv.slice(2);',
          "if (a[0] === '--version') { console.log('Z3 version 4.13.0 (fake)'); process.exit(0); }",
          'const src = readFileSync(a[a.length - 1], "utf8");',
          "console.log(/\\(assert \\(not \\(> x [0-5]\\)\\)\\)/.test(src) ? 'unsat' : 'sat');",
        ].join('\n'),
      );
      const z3 = realZ3 ? { command: realZ3 } : { command: process.execPath, prefixArgs: [fakeZ3] };
      const spec = JSON.stringify({ kind: 'z3', template: '(declare-const x Int)(assert (> x 5))(assert (not {{completion}}))(check-sat)\n' });
      const score = (c: string) => scoreFormalInvariantCompletion(spec, c, { solvers: { z3 } });
      const good = await score('```smt2\n(> x 0)\n```');
      assert.deepEqual([good.reward, good.accepted, good.status], [1, true, 'passed'], good.detail);
      assert.equal((await score('(> x 10)')).reward, 0);
      for (const injected of ['(> x 0)) (assert false', 'true) (echo "unsat"', '(> x 0) (> x 1)', '']) {
        const r = await score(injected);
        assert.equal(r.reward, 0, `injection must not pass: ${injected}`);
      }
      const lean = realLeanSolver() ?? { command: process.execPath, prefixArgs: [writeFakeLean(tmp)] };
      const leanSpec = JSON.stringify({ kind: 'lean4', template: 'theorem cap (n : Nat) : n ≤ n + 1 := {{completion}}\n' });
      const lg = await scoreFormalInvariantCompletion(leanSpec, 'Nat.le_succ n', { solvers: { lean4: lean } });
      assert.equal(lg.reward, 1, lg.detail);
      for (const bad of ['sorry', 'Nat.le_succ n\naxiom cheat : False', 'Nat.le_succ n\n#print axioms cap']) {
        assert.equal((await scoreFormalInvariantCompletion(leanSpec, bad, { solvers: { lean4: lean } })).reward, 0, bad);
      }
      const missing = await scoreFormalInvariantCompletion(leanSpec, 'Nat.le_succ n', { isSolverAvailable: () => false });
      assert.deepEqual([missing.reward, missing.status, missing.code], [0, 'skipped', 'unavailable'], 'a missing solver never satisfies a check');
      await assert.rejects(scoreFormalInvariantCompletion(JSON.stringify({ kind: 'property', template: '{{completion}}' }), 'x'), /property checks cannot score/);
      await assert.rejects(scoreFormalInvariantCompletion(JSON.stringify({ kind: 'z3', template: '(check-sat)' }), 'x'), /placeholder/);
      await assert.rejects(scoreFormalInvariantCompletion(JSON.stringify({ kind: 'lean4', template: 'def x := {{completion}}' }), 'x'), /no named theorem/);
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  console.log(`\nverify-phase37-xai-and-feast: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void main();
