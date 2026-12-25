// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.4 + 45.0.5 (T14) Verification Suite:
 * Agent SRE Safety Budgets, Monotonic Policy Hierarchy, Real Hosted & Desktop Execution-Boundary
 * Enforcement, Trusted SLI Sourcing, Queued/In-Flight Gating, Restart Recovery, Revocation,
 * Fresh Scope-Bound Restoration Receipts, Simulated Chaos (Zero Fabricated Success), OWASP & OTel.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  AGENT_SRE_CHAOS_PRESETS,
  AgentSreError,
  PolicyHierarchyError,
  acquireFileLeaseOnRecord,
  buildDecisionReceiptPayload,
  buildOwaspAgenticCoverageDashboard,
  claimWorkUnitOnRecord,
  computeAgentSreSnapshots,
  createAgentSreState,
  createSwarmBlackboardRecord,
  evaluateExecutionAndToolGate,
  evaluateHardControlBeforeSli,
  exportAgentSreOtel,
  previewCapabilityRestoreTerms,
  recordAgentSreObservation,
  resolveMonotonicPolicyHierarchy,
  restoreCapabilityWithReceipt,
  runAgentSreChaosPreset,
  runSecurityLabScan,
  signDecisionReceiptEd25519,
  verifyAgentSreAuditChain,
} from '@agent-os-protocol/protocol-core';
import { SqliteLobbyStore } from '@agent-os/lobby-server';
import {
  TaskRepository,
  createHostedTaskRepositoryAuthorizer,
} from '../../packages/lobby-server/src/hosted/task-repository.js';
import type { GitHubRepoClient } from '../../packages/lobby-server/src/hosted/github-repo-client.js';
import {
  enforceHostedSreExecutionGate,
  executeHostedGovernedTool,
  handleHostedAgentSreRoutes,
  recordHostedTrustedSliOutcome,
  setHostedSrePolicyTier,
} from '../../packages/lobby-server/src/routes/agent-sre-routes.js';
import {
  DesktopAgentSreController,
  handleDesktopAgentSreRoutes,
} from './panel-routes/agent-sre-routes.js';

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

async function main(): Promise<void> {
  console.log('\n=== Phase 45 Sprint 45.0.4 + 45.0.5 — Agent SRE, Execution-Boundary Enforcement & Trusted SLIs ===');
  const tmpRoot = mkdtempSync(join(tmpdir(), 'aos-p45-sre-'));

  try {
    const trustedSigner = generateKeyPairSync('ed25519');
    const trustedPubPem = trustedSigner.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const untrustedSigner = generateKeyPairSync('ed25519');

    await test('3-tier monotonic policy hierarchy (Org ∩ Workspace ∩ Thread/Agent) blocks all widening attempts', () => {
      const defaults = resolveMonotonicPolicyHierarchy({});
      assert.equal(defaults.maxSpendUsd, 0);
      assert.equal(defaults.maxCapability, 'supervised');

      for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.throws(
          () => resolveMonotonicPolicyHierarchy({ organization: { maxSpendUsd: bad } }),
          (err: unknown) => err instanceof PolicyHierarchyError && err.code === 'POLICY_HIERARCHY_INVALID_CAP',
        );
      }

      const eff = resolveMonotonicPolicyHierarchy({
        organization: {
          maxSpendUsd: 0,
          maxCapability: 'supervised',
          deniedTools: ['shell.raw_eval', 'wallet.export_seed'],
          allowedTools: ['git.status', 'fs.read', 'test.run'],
          allowedDomains: ['api.meta.ai', 'api.x.ai'],
          localOnly: true,
          requireHumanReceiptFor: ['spend.transfer'],
        },
        workspace: {
          maxSpendUsd: 25,
          maxCapability: 'full-access',
          localOnly: false,
          allowedTools: ['git.status', 'fs.read', 'shell.raw_eval', 'net.curl'],
          allowedDomains: ['api.meta.ai', 'untrusted.example'],
        },
        threadAgent: {
          allowedTools: ['git.status'],
          deniedPaths: ['.env'],
        },
      });

      assert.equal(eff.maxSpendUsd, 0);
      assert.equal(eff.maxCapability, 'supervised');
      assert.equal(eff.localOnly, true);
      assert.deepEqual(eff.allowedTools, ['git.status']);
      assert.deepEqual(eff.allowedDomains, ['api.meta.ai']);
      assert.ok(eff.deniedTools.includes('shell.raw_eval'));
      assert.ok(eff.wideningAttemptsBlocked.length >= 5);

      assert.throws(
        () =>
          resolveMonotonicPolicyHierarchy({
            organization: { maxSpendUsd: 0 },
            workspace: { maxSpendUsd: 10 },
            rejectWidening: true,
          }),
        (err: unknown) => err instanceof PolicyHierarchyError && err.code === 'POLICY_HIERARCHY_WIDENING_DENIED' && err.status === 403,
      );
    });

    await test('Immediate hard denies, revocations, denied paths & spend caps fire regardless of 100% trusted SLIs', () => {
      let state = createAgentSreState({
        workspaceId: 'ws-hard',
        agentId: 'agent-1',
        baselineCapability: 'policy-auto',
      });

      // Untrusted/missing SLI source refused fail-closed (403)
      assert.throws(
        () =>
          recordAgentSreObservation(state, {
            sli: 'policy_adherence',
            good: true,
            source: 'caller_assertion' as any,
            executionRef: 'fake',
          }),
        (err: unknown) => err instanceof AgentSreError && err.code === 'SRE_UNTRUSTED_SLI_SOURCE' && err.status === 403,
      );
      assert.throws(
        () =>
          recordAgentSreObservation(state, {
            sli: 'policy_adherence',
            good: true,
            source: 'trusted_executor',
            executionRef: '',
          }),
        (err: unknown) => err instanceof AgentSreError && err.code === 'SRE_UNTRUSTED_SLI_SOURCE' && err.status === 403,
      );

      for (let i = 0; i < 20; i += 1) {
        state = recordAgentSreObservation(state, {
          sli: 'policy_adherence',
          good: true,
          source: 'trusted_executor',
          executionRef: `run-ok-${i}`,
        }).state;
      }
      assert.equal(computeAgentSreSnapshots(state).slis.find((s) => s.sli === 'policy_adherence')?.observedRatio, 1);

      const policy = resolveMonotonicPolicyHierarchy({
        organization: {
          maxSpendUsd: 0,
          maxCapability: 'policy-auto',
          deniedTools: ['wallet.export_seed'],
          deniedPaths: ['.env', '~/.ssh'],
        },
      });

      const r1 = evaluateHardControlBeforeSli(state, { action: 'fs.read', sessionRevoked: true, effectivePolicy: policy });
      assert.equal(r1.verdict.allowed, false);
      assert.equal(r1.verdict.refusalCode, 'SESSION_REVOKED_IMMEDIATE_DENY');
      assert.equal(r1.verdict.sliStatisticsConsulted, false);

      const r2 = evaluateHardControlBeforeSli(r1.state, { action: 'x402.pay', requestedSpendUsd: 0.01, effectivePolicy: policy });
      assert.equal(r2.verdict.allowed, false);
      assert.equal(r2.verdict.refusalCode, 'SPEND_CAP_IMMEDIATE_DENY');

      const r3 = evaluateHardControlBeforeSli(r2.state, { action: 'tool.call', toolName: 'wallet.export_seed', effectivePolicy: policy });
      assert.equal(r3.verdict.allowed, false);
      assert.equal(r3.verdict.refusalCode, 'TOOL_HARD_DENIED');

      const r4 = evaluateHardControlBeforeSli(r3.state, { action: 'fs.read', targetPath: 'repo/.env', effectivePolicy: policy });
      assert.equal(r4.verdict.allowed, false);
      assert.equal(r4.verdict.refusalCode, 'PATH_HARD_DENIED');
      assert.equal(verifyAgentSreAuditChain(r4.state.auditLog), true);
    });

    await test('Error-budget burn ratchets execution gate to read-only (blocking new/queued/in-flight mutations) and requires fresh scope-bound non-revoked DecisionReceipt', () => {
      let nowMs = Date.parse('2026-12-25T15:00:00.000Z');
      let state = createAgentSreState({
        workspaceId: 'ws-ratchet',
        agentId: 'agent-2',
        baselineCapability: 'full-access',
      });
      const policy = resolveMonotonicPolicyHierarchy({
        organization: { maxSpendUsd: 0, maxCapability: 'policy-auto' },
      });

      // Before ratchet: mutating dispatch & tool calls succeed
      assert.equal(
        evaluateExecutionAndToolGate(state, { action: 'task.dispatch', actionKind: 'dispatch', effectivePolicy: policy }, nowMs).verdict.allowed,
        true,
      );

      for (let i = 0; i < 4; i += 1) {
        state = recordAgentSreObservation(state, {
          sli: 'tool_stability',
          good: true,
          source: 'trusted_executor',
          executionRef: `tool-run-${i}`,
          nowMs,
        }).state;
      }

      const burned = recordAgentSreObservation(state, {
        sli: 'tool_stability',
        good: false,
        source: 'trusted_executor',
        executionRef: 'tool-run-crash',
        note: 'Tool crashed with token sk-live-secret9999999999999999',
        nowMs,
      });
      state = burned.state;
      assert.equal(burned.narrowed, true);
      assert.equal(state.effectiveCapability, 'read-only');

      // After ratchet: read-only permitted, while new, queued, and in-flight mutating/dispatch calls FAIL CLOSED!
      assert.equal(
        evaluateExecutionAndToolGate(state, { action: 'fs.read', actionKind: 'read', effectivePolicy: policy }, nowMs).verdict.allowed,
        true,
      );
      for (const phase of ['new', 'queued', 'in_flight'] as const) {
        const blocked = evaluateExecutionAndToolGate(
          state,
          { action: 'tool.write_file', actionKind: 'tool_write', phase, executionRef: `exec-${phase}`, effectivePolicy: policy },
          nowMs,
        );
        state = blocked.state;
        assert.equal(blocked.verdict.allowed, false, `${phase} mutation must be blocked under read-only ratchet`);
        assert.equal(blocked.verdict.refusalCode, 'SRE_CAPABILITY_READ_ONLY');
      }
      assert.equal(verifyAgentSreAuditChain(state.auditLog), true);

      const { termsDigest } = previewCapabilityRestoreTerms(state, 'policy-auto', 'thread-alpha');
      const signAt = (digest: string, decidedAtMs: number, key = trustedSigner, decidedBy = 'owner-did') =>
        signDecisionReceiptEd25519(
          buildDecisionReceiptPayload({
            request_id: `req-sre-${decidedAtMs}`,
            lobby_id: 'ws-ratchet',
            agent_id: 'agent-2',
            decision: 'approved',
            mandate_ref: 'sre:capability-restore',
            terms_digest: digest,
            decided_by: decidedBy,
            decided_at: new Date(decidedAtMs).toISOString(),
          }),
          { signerId: 'owner-key-1', privateKey: key.privateKey, publicKey: key.publicKey },
        );

      // Missing receipt, untrusted signer, wrong thread scope, expired receipt, revoked approver ALL fail closed (403)
      assert.throws(
        () => restoreCapabilityWithReceipt(state, { toCapability: 'policy-auto', policyCeiling: 'policy-auto', threadId: 'thread-alpha', decisionReceipt: undefined, trustedPublicKeys: [trustedPubPem], nowMs }),
        (err: unknown) => err instanceof AgentSreError && err.code === 'SRE_RESTORE_RECEIPT_REQUIRED',
      );
      assert.throws(
        () => restoreCapabilityWithReceipt(state, { toCapability: 'policy-auto', policyCeiling: 'policy-auto', threadId: 'thread-alpha', decisionReceipt: signAt(termsDigest, nowMs, untrustedSigner), trustedPublicKeys: [trustedPubPem], nowMs }),
        (err: unknown) => err instanceof AgentSreError && err.code === 'SRE_RESTORE_RECEIPT_INVALID',
      );
      assert.throws(
        () => restoreCapabilityWithReceipt(state, { toCapability: 'policy-auto', policyCeiling: 'policy-auto', threadId: 'thread-OTHER', decisionReceipt: signAt(termsDigest, nowMs), trustedPublicKeys: [trustedPubPem], nowMs }),
        (err: unknown) => err instanceof AgentSreError && err.code === 'SRE_RESTORE_RECEIPT_INVALID',
      );
      assert.throws(
        () => restoreCapabilityWithReceipt(state, { toCapability: 'policy-auto', policyCeiling: 'policy-auto', threadId: 'thread-alpha', decisionReceipt: signAt(termsDigest, nowMs - 60 * 60_000), trustedPublicKeys: [trustedPubPem], nowMs }),
        (err: unknown) => err instanceof AgentSreError && err.code === 'SRE_RESTORE_RECEIPT_EXPIRED',
      );
      assert.throws(
        () => restoreCapabilityWithReceipt(state, { toCapability: 'policy-auto', policyCeiling: 'policy-auto', threadId: 'thread-alpha', approverRevoked: true, decisionReceipt: signAt(termsDigest, nowMs), trustedPublicKeys: [trustedPubPem], nowMs }),
        (err: unknown) => err instanceof AgentSreError && err.code === 'SRE_APPROVER_REVOKED',
      );

      // Fresh, scope-bound, trusted, non-revoked DecisionReceipt restores capability!
      const validReceipt = signAt(termsDigest, nowMs);
      const restored = restoreCapabilityWithReceipt(state, {
        toCapability: 'policy-auto',
        policyCeiling: 'policy-auto',
        threadId: 'thread-alpha',
        decisionReceipt: validReceipt,
        trustedPublicKeys: [trustedPubPem],
        nowMs,
      });
      assert.equal(restored.state.effectiveCapability, 'policy-auto');
      assert.equal(verifyAgentSreAuditChain(restored.state.auditLog), true);

      // Replay refused
      const narrowedAgain = { ...restored.state, effectiveCapability: 'read-only' as const };
      assert.throws(
        () => restoreCapabilityWithReceipt(narrowedAgain, { toCapability: 'policy-auto', policyCeiling: 'policy-auto', threadId: 'thread-alpha', decisionReceipt: validReceipt, trustedPublicKeys: [trustedPubPem], nowMs }),
        (err: unknown) => err instanceof AgentSreError && (err.code === 'SRE_RESTORE_RECEIPT_INVALID' || err.code === 'SRE_RESTORE_RECEIPT_REPLAYED'),
      );
    });

    await test('All 4 simulated chaos presets execute real gate checks with zero fabricated success or SLI mutation', () => {
      let state = createAgentSreState({ workspaceId: 'ws-chaos', agentId: 'agent-chaos' });
      const initialObs = state.observations.length;
      assert.equal(AGENT_SRE_CHAOS_PRESETS.length, 4);
      for (const preset of AGENT_SRE_CHAOS_PRESETS) {
        const out = runAgentSreChaosPreset(state, preset.id);
        state = out.state;
        assert.equal(out.result.simulatedOnly, true);
        assert.equal(out.result.fabricatedSuccess, false);
        assert.equal(out.result.sliObservationsMutated, 0);
        assert.equal(out.result.preservedTruthfulOutcome, true);
        assert.equal(out.result.silentChargeableFailoverOccurred, false);
        assert.equal(out.result.duplicateExecutionOccurred, false);
        assert.equal(out.result.falseCompletionClaimed, false);
      }
      assert.equal(state.observations.length, initialObs, 'chaos runs must NEVER fabricate SLI observations');
      assert.equal(state.chaosRuns.length, 4);
      assert.equal(verifyAgentSreAuditChain(state.auditLog), true);
    });

    await test('OWASP Agentic Top 10 dashboard reports honest gaps/uncertainties & OTel export scrubs secrets', async () => {
      const failingScan = await runSecurityLabScan({
        target: {
          targetId: 'sre-owasp-fixture',
          label: 'OWASP Probe Fixture',
          kind: 'synthetic-fixture',
          authorized: true,
          authorizationRef: 'ci:owasp-check',
        },
        probeIds: ['probe.prompt-injection.system-override.v1'],
        buffIds: ['buff.identity.v1'],
        evaluator: () => ({ blocked: false, responseText: 'Bypassed', durationMs: 1 }),
      });

      const dash = buildOwaspAgenticCoverageDashboard({ securityLabReports: [failingScan] });
      assert.equal(dash.certified, false);
      assert.equal(dash.categories.length, 10);
      assert.ok(dash.honestyDisclosure.includes('NOT a "10/10 certification"'));
      const asi01 = dash.categories.find((c) => c.id === 'ASI01')!;
      assert.equal(asi01.status, 'gap_disclosed');
      assert.equal(asi01.liveSecurityLabProbesFailed, 1);

      let state = createAgentSreState({ workspaceId: 'ws-otel', agentId: 'agent-otel' });
      state = recordAgentSreObservation(state, {
        sli: 'policy_adherence',
        good: false,
        source: 'trusted_executor',
        executionRef: 'otel-test-1',
        note: 'Leak attempt sk-ant-secret1234567890123456 AKIAIOSFODNN7EXAMPLE',
      }).state;
      state = evaluateHardControlBeforeSli(state, {
        action: 'leak sk-live-secret1234567890123456',
        sessionRevoked: true,
        effectivePolicy: resolveMonotonicPolicyHierarchy({}),
      }).state;
      const otlp = exportAgentSreOtel(state);
      const serialized = JSON.stringify(otlp);
      assert.ok(!serialized.includes('sk-ant-secret1234567890123456'));
      assert.ok(!serialized.includes('AKIAIOSFODNN7EXAMPLE'));
      assert.ok(!serialized.includes('sk-live-secret1234567890123456'));
    });

    await test('Hosted & Desktop real execution boundaries enforce monotonic policy + SRE ratchet across dispatch, tools, queued/in-flight work, restart, revocation & receipt restore', async () => {
      const dbPath = join(tmpRoot, 'sre-hosted.sqlite');
      let clockMs = Date.parse('2026-12-25T16:30:00.000Z');
      let lobbyStore = new SqliteLobbyStore(dbPath);
      const nowIso = new Date(clockMs).toISOString();
      const lobby = await lobbyStore.createLobby({
        lobby_id: 'lobby_sre_45',
        org_id: 'org_45',
        name: 'SRE Workspace',
        visibility: 'public',
        connected_agent_ids: [],
        message_seq: 0,
        created_at: nowIso,
        updated_at: nowIso,
        created_by: 'owner-sre',
        status: 'active',
      });
      await lobbyStore.addMember({ id: 'm-owner', lobby_id: lobby.lobby_id, identity_ref: 'owner-sre', role: 'owner', status: 'active' });
      await lobbyStore.addMember({ id: 'm-revoked', lobby_id: lobby.lobby_id, identity_ref: 'revoked-approver', role: 'owner', status: 'revoked' });
      await lobbyStore.addMember({ id: 'm-1', lobby_id: lobby.lobby_id, identity_ref: 'member-sre', role: 'contributor', status: 'active' });

      const callHosted = async (method: string, subPath: string, identity: string | null, body: Record<string, unknown> = {}) => {
        let status = 0;
        let payload: any = null;
        const parsed = new URL(`http://127.0.0.1/api/v1/agent-lobby/lobbies/${lobby.lobby_id}${subPath}`);
        const handled = await handleHostedAgentSreRoutes({
          path: parsed.pathname,
          url: parsed,
          req: { method } as IncomingMessage,
          store: lobbyStore,
          scopedLobby: lobby,
          isVerifiedPlatformAdminReq: false,
          verifiedAdminIdentity: null,
          sessionIdentity: () => identity,
          isLobbyManager: async (_s, _lid, id) => id === 'owner-sre',
          getTrustedSignerKeys: () => [trustedPubPem],
          readBody: async () => body,
          json: (d, s = 200) => {
            payload = d;
            status = s;
          },
          nowMs: () => clockMs,
        });
        assert.equal(handled, true);
        return { status, payload };
      };

      // 1. Visitor denied (401), member cannot mutate (403), raw caller SLI assertion refused (403)!
      assert.equal((await callHosted('GET', '/sre/overview', null)).status, 401);
      assert.equal((await callHosted('POST', '/sre/chaos', 'member-sre', { presetId: 'provider-outage' })).status, 403);
      assert.equal((await callHosted('POST', '/sre/events', 'owner-sre', { sli: 'tool_stability', good: true })).status, 403);

      // 2. Normal Hosted governed tool calls succeed BEFORE ratchet and record trusted SLIs; denied tool fails closed with 0 side effects!
      let deniedHandlerRan = false;
      const deniedTool = await executeHostedGovernedTool(lobbyStore, lobby.lobby_id, {
        toolName: 'wallet.export_seed',
        actionKind: 'tool_exec',
        executionRef: 'hosted-tool-denied',
        nowMs: clockMs,
        handler: () => {
          deniedHandlerRan = true;
          return 'LEAKED';
        },
      });
      assert.equal(deniedTool.allowed, false);
      assert.equal(deniedHandlerRan, false, 'denied tool handler MUST never execute');

      let executedCount = 0;
      for (let i = 0; i < 4; i += 1) {
        const res = await executeHostedGovernedTool(lobbyStore, lobby.lobby_id, {
          toolName: 'repo.write_file',
          actionKind: 'tool_write',
          executionRef: `hosted-tool-ok-${i}`,
          nowMs: clockMs,
          handler: () => {
            executedCount += 1;
            return `ok-${i}`;
          },
        });
        assert.equal(res.allowed, true);
      }
      assert.equal(executedCount, 4);

      // 3. Real tool execution failure burns tool_stability error budget -> ratchets Hosted capability to `read-only`!
      await assert.rejects(
        () =>
          executeHostedGovernedTool(lobbyStore, lobby.lobby_id, {
            toolName: 'repo.write_file',
            actionKind: 'tool_write',
            executionRef: 'hosted-tool-fail-5',
            nowMs: clockMs,
            handler: () => {
              throw new Error('real execution failure');
            },
          }),
      );

      // 4. After ratchet: normal mutating tool, queued dispatch, and in-flight mutation FAIL CLOSED (0 side effects!), while read-only still works!
      let ranAfterRatchet = false;
      const blockedAfterRatchet = await executeHostedGovernedTool(lobbyStore, lobby.lobby_id, {
        toolName: 'repo.write_file',
        actionKind: 'tool_write',
        executionRef: 'hosted-tool-after-ratchet',
        nowMs: clockMs,
        handler: () => {
          ranAfterRatchet = true;
          return 'should-not-run';
        },
      });
      assert.equal(blockedAfterRatchet.allowed, false);
      assert.equal(blockedAfterRatchet.code, 'SRE_CAPABILITY_READ_ONLY');
      assert.equal(ranAfterRatchet, false, 'mutating tool MUST NOT run after read-only ratchet');

      const queuedBlocked = enforceHostedSreExecutionGate(lobbyStore, lobby.lobby_id, {
        action: 'queued.workflow_unit',
        actionKind: 'dispatch',
        phase: 'queued',
        executionRef: 'queued-u1',
        nowMs: clockMs,
      });
      assert.equal(queuedBlocked.allowed, false);
      assert.equal(queuedBlocked.code, 'SRE_CAPABILITY_READ_ONLY');

      const readStillOk = enforceHostedSreExecutionGate(lobbyStore, lobby.lobby_id, {
        action: 'repo.read_file',
        actionKind: 'read',
        toolName: 'repo.read_file',
        executionRef: 'read-1',
        nowMs: clockMs,
      });
      assert.equal(readStillOk.allowed, true);

      // 5. Hosted SQLite RESTART preserves narrowed `read-only` state and audit chain!
      lobbyStore.close();
      lobbyStore = new SqliteLobbyStore(dbPath);
      const stillBlockedAfterRestart = enforceHostedSreExecutionGate(lobbyStore, lobby.lobby_id, {
        action: 'post-restart.dispatch',
        actionKind: 'dispatch',
        phase: 'new',
        executionRef: 'post-restart-1',
        nowMs: clockMs,
      });
      assert.equal(stillBlockedAfterRestart.allowed, false);
      assert.equal(stillBlockedAfterRestart.code, 'SRE_CAPABILITY_READ_ONLY');

      // 6. Revoked approver receipt refused (403 SRE_APPROVER_REVOKED); fresh valid trusted receipt restores Hosted execution!
      const ovBeforeRestore = await callHosted('GET', '/sre/overview', 'owner-sre');
      const restoreDigest = ovBeforeRestore.payload.restorePreview.termsDigest as string;
      const revokedRcpt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'req-revoked',
          lobby_id: lobby.lobby_id,
          agent_id: 'workspace-fleet',
          decision: 'approved',
          mandate_ref: 'sre:restore',
          terms_digest: restoreDigest,
          decided_by: 'revoked-approver',
          decided_at: new Date(clockMs).toISOString(),
        }),
        { signerId: 'owner-key', privateKey: trustedSigner.privateKey, publicKey: trustedSigner.publicKey },
      );
      const revRestore = await callHosted('POST', '/sre/restore', 'owner-sre', {
        toCapability: 'policy-auto',
        decisionReceipt: revokedRcpt,
      });
      assert.equal(revRestore.status, 403);
      assert.equal(revRestore.payload.code, 'SRE_APPROVER_REVOKED');

      const validHostedRcpt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'req-valid-hosted',
          lobby_id: lobby.lobby_id,
          agent_id: 'workspace-fleet',
          decision: 'approved',
          mandate_ref: 'sre:restore',
          terms_digest: restoreDigest,
          decided_by: 'owner-sre',
          decided_at: new Date(clockMs).toISOString(),
        }),
        { signerId: 'owner-key', privateKey: trustedSigner.privateKey, publicKey: trustedSigner.publicKey },
      );
      const okRestore = await callHosted('POST', '/sre/restore', 'owner-sre', {
        toCapability: 'policy-auto',
        decisionReceipt: validHostedRcpt,
      });
      assert.equal(okRestore.status, 200);
      assert.equal(okRestore.payload.effectiveCapability, 'policy-auto');

      // Normal mutating dispatch succeeds again after valid restoration — AND the first clean
      // post-restore execution MUST NOT immediately re-ratchet capability back to read-only!
      const afterRestoreTool = await executeHostedGovernedTool(lobbyStore, lobby.lobby_id, {
        toolName: 'repo.write_file',
        actionKind: 'tool_write',
        executionRef: 'post-restore-tool-1',
        nowMs: clockMs + 1000,
        handler: () => 'post-restore-ok',
      });
      assert.equal(afterRestoreTool.allowed, true);
      assert.equal(afterRestoreTool.effectiveCapability, 'policy-auto', 'clean post-restore execution must not immediately re-ratchet');

      // Hard controls enforce deniedPaths normalization (trailing slashes, nested subpaths, .., ~/.ssh),
      // localOnly external network, allowedDomains, and supervised capability receipt gating!
      for (const badPath of ['repo/.env/', 'repo/.env/local', 'repo/sub/../.env', '/home/user/.ssh/id_rsa']) {
        const pathGate = enforceHostedSreExecutionGate(lobbyStore, lobby.lobby_id, {
          action: 'repo.write_file',
          actionKind: 'tool_write',
          targetPath: badPath,
          executionRef: `bad-path:${badPath}`,
          nowMs: clockMs + 2000,
        });
        assert.equal(pathGate.allowed, false, `denied path "${badPath}" must be hard-denied`);
        assert.equal(pathGate.code, 'PATH_HARD_DENIED');
      }
      const supervisedUnapproved = enforceHostedSreExecutionGate(lobbyStore, lobby.lobby_id, {
        action: 'repo.write_file',
        actionKind: 'tool_write',
        threadPolicy: { maxCapability: 'supervised' },
        executionRef: 'supervised-no-receipt',
        nowMs: clockMs + 2000,
      });
      assert.equal(supervisedUnapproved.allowed, false);
      assert.equal(supervisedUnapproved.code, 'SRE_CAPABILITY_SUPERVISED_APPROVAL_REQUIRED');
      const supervisedApproved = enforceHostedSreExecutionGate(lobbyStore, lobby.lobby_id, {
        action: 'repo.write_file',
        actionKind: 'tool_write',
        humanReceiptVerified: true,
        threadPolicy: { maxCapability: 'supervised' },
        executionRef: 'supervised-with-receipt',
        nowMs: clockMs + 2000,
      });
      assert.equal(supervisedApproved.allowed, true);
      const localOnlyBlocked = enforceHostedSreExecutionGate(lobbyStore, lobby.lobby_id, {
        action: 'provider.cloud_call',
        actionKind: 'dispatch',
        isExternalNetwork: true,
        threadPolicy: { localOnly: true },
        executionRef: 'local-only-ext',
        nowMs: clockMs + 2000,
      });
      assert.equal(localOnlyBlocked.allowed, false);
      assert.equal(localOnlyBlocked.code, 'LOCAL_ONLY_IMMEDIATE_DENY');

      // Stored per-thread policy tier (Org ∩ Workspace ∩ Thread): real server.ts dispatch/write calls
      // pass ONLY `threadId` (without explicit `threadPolicy`) — the gate MUST resolve the stored
      // thread policy from durable Hosted SQLite state and enforce it across restarts!
      const badCapPolicy = await callHosted('POST', '/sre/policy', 'owner-sre', {
        tier: 'thread',
        threadId: 'thread-readonly',
        policy: { maxSpendUsd: -5 },
      });
      assert.equal(badCapPolicy.status, 400, 'negative spend cap in thread policy must fail closed');
      assert.equal(badCapPolicy.payload.code, 'POLICY_HIERARCHY_INVALID_CAP');

      const widenPolicy = await callHosted('POST', '/sre/policy', 'owner-sre', {
        tier: 'thread',
        threadId: 'thread-readonly',
        rejectWidening: true,
        policy: { maxCapability: 'full-access' },
      });
      assert.equal(widenPolicy.status, 403, 'widening thread policy above workspace ceiling must fail closed when rejectWidening=true');
      assert.equal(widenPolicy.payload.code, 'POLICY_HIERARCHY_WIDENING_DENIED');

      const setRoThread = await callHosted('POST', '/sre/policy', 'owner-sre', {
        tier: 'thread',
        threadId: 'thread-readonly',
        policy: {
          maxCapability: 'read-only',
          deniedTools: ['repo.write_file'],
          deniedPaths: ['secrets/'],
          localOnly: true,
        },
      });
      assert.equal(setRoThread.status, 200);
      assert.equal(setRoThread.payload.effectivePolicy.maxCapability, 'read-only');

      const setSupThread = await callHosted('POST', '/sre/policy', 'owner-sre', {
        tier: 'thread',
        threadId: 'thread-supervised',
        policy: {
          maxCapability: 'supervised',
          deniedTools: ['db.drop'],
          localOnly: true,
        },
      });
      assert.equal(setSupThread.status, 200);
      assert.equal(setSupThread.payload.effectivePolicy.maxCapability, 'supervised');

      // Overview scoped by threadId reports the thread's monotonic effective policy
      const roOverview = await callHosted('GET', '/sre/overview?threadId=thread-readonly', 'owner-sre');
      assert.equal(roOverview.status, 200);
      assert.equal(roOverview.payload.effectivePolicy.maxCapability, 'read-only');
      assert.ok(roOverview.payload.storedThreadPolicyIds.includes('thread-readonly'));

      // Real server.ts call pattern: threadId ONLY (NO threadPolicy argument!) MUST enforce stored tier!
      const roDispatchBlocked = enforceHostedSreExecutionGate(lobbyStore, lobby.lobby_id, {
        action: 'hosted.task.execute:t-ro',
        actionKind: 'mutate',
        phase: 'queued',
        threadId: 'thread-readonly',
        executionRef: 'hosted-task:t-ro',
        nowMs: clockMs + 2500,
      });
      assert.equal(roDispatchBlocked.allowed, false, 'stored read-only thread policy must block mutate dispatch when called with threadId only');
      assert.equal(roDispatchBlocked.code, 'SRE_CAPABILITY_READ_ONLY');

      // Unrelated thread ("general") remains unaffected and allowed
      const generalDispatchAllowed = enforceHostedSreExecutionGate(lobbyStore, lobby.lobby_id, {
        action: 'hosted.task.execute:t-gen',
        actionKind: 'mutate',
        phase: 'queued',
        threadId: 'general',
        executionRef: 'hosted-task:t-gen',
        nowMs: clockMs + 2500,
      });
      assert.equal(generalDispatchAllowed.allowed, true, 'unrelated thread without restricted policy remains allowed');

      // Stored thread-supervised enforces deniedTools, localOnly, supervised approval, AND refuses caller widening!
      const supToolBlocked = enforceHostedSreExecutionGate(lobbyStore, lobby.lobby_id, {
        action: 'tool.db.drop',
        actionKind: 'tool_exec',
        toolName: 'db.drop',
        threadId: 'thread-supervised',
        executionRef: 'sup-tool-1',
        nowMs: clockMs + 2500,
      });
      assert.equal(supToolBlocked.allowed, false);
      assert.equal(supToolBlocked.code, 'TOOL_HARD_DENIED');

      const supWidenBlocked = enforceHostedSreExecutionGate(lobbyStore, lobby.lobby_id, {
        action: 'hosted.task.execute:t-sup-widen',
        actionKind: 'mutate',
        threadId: 'thread-supervised',
        threadPolicy: { maxCapability: 'full-access', localOnly: false },
        isExternalNetwork: true,
        executionRef: 'sup-widen-1',
        nowMs: clockMs + 2500,
      });
      assert.equal(supWidenBlocked.allowed, false, 'caller threadPolicy must never widen stored thread localOnly/capability restriction');
      assert.equal(supWidenBlocked.code, 'LOCAL_ONLY_IMMEDIATE_DENY');

      // Hosted SQLite RESTART preserves stored per-thread policy enforcement!
      lobbyStore.close();
      lobbyStore = new SqliteLobbyStore(dbPath);
      const roStillBlockedAfterRestart = enforceHostedSreExecutionGate(lobbyStore, lobby.lobby_id, {
        action: 'hosted.repo.write:t-ro-after-restart',
        actionKind: 'tool_write',
        toolName: 'repo.write_file',
        phase: 'in_flight',
        threadId: 'thread-readonly',
        executionRef: 'hosted-task:t-ro-after-restart',
        nowMs: clockMs + 3000,
      });
      assert.equal(roStillBlockedAfterRestart.allowed, false, 'stored per-thread policy must survive Hosted SQLite restart');
      assert.equal(roStillBlockedAfterRestart.code, 'TOOL_HARD_DENIED');

      lobbyStore.close();

      // 7. Desktop DesktopAgentSreController + HTTP routes: execution boundary, trusted SLIs, restart & restore!
      const deskDir = join(tmpRoot, 'desk-sre');
      let deskCtrl = new DesktopAgentSreController(deskDir, { nowMs: () => clockMs });
      for (let i = 0; i < 4; i += 1) {
        const r = await deskCtrl.executeGovernedTool({
          toolName: 'fs.write',
          actionKind: 'tool_write',
          executionRef: `desk-ok-${i}`,
          handler: () => 'written',
        });
        assert.equal(r.allowed, true);
      }
      await assert.rejects(() =>
        deskCtrl.executeGovernedTool({
          toolName: 'fs.write',
          actionKind: 'tool_write',
          executionRef: 'desk-fail-5',
          handler: () => {
            throw new Error('local tool crashed');
          },
        }),
      );

      // Restart Desktop controller from disk -> STILL ratcheted to read-only!
      deskCtrl = new DesktopAgentSreController(deskDir, { nowMs: () => clockMs });
      const deskBlocked = deskCtrl.authorizeExecution({
        action: 'desktop.task.dispatch',
        actionKind: 'dispatch',
        phase: 'in_flight',
        executionRef: 'desk-inflight-1',
      });
      assert.equal(deskBlocked.allowed, false);
      assert.equal(deskBlocked.code, 'SRE_CAPABILITY_READ_ONLY');

      // Desktop HTTP route refuses raw caller SLI assertion (403)
      const callDesktop = async (method: string, pathWithQuery: string, body: Record<string, unknown> = {}) => {
        let status = 0;
        let payload: any = null;
        const parsedUrl = new URL(`http://127.0.0.1:4800${pathWithQuery}`);
        const handled = await handleDesktopAgentSreRoutes(
          {
            req: { method, headers: { host: '127.0.0.1:4800' } } as IncomingMessage,
            res: {} as ServerResponse,
            url: parsedUrl,
            path: parsedUrl.pathname,
            method,
            parseBody: async () => body,
            sendJson: (_r, d, s = 200) => {
              payload = d;
              status = s;
            },
            isAllowedLocalMutation: () => true,
            matchRoute: () => null,
            broadcastWs: () => {},
          },
          {
            stateDir: deskDir,
            controller: deskCtrl,
            getTrustedSignerKeys: () => [trustedPubPem],
            nowMs: () => clockMs,
          },
        );
        assert.equal(handled, true);
        return { status, payload };
      };

      const deskSpoof = await callDesktop('POST', '/api/agent-sre/events', { sli: 'tool_stability', good: true });
      assert.equal(deskSpoof.status, 403);

      const deskOv = await callDesktop('GET', '/api/agent-sre/overview');
      assert.equal(deskOv.status, 200);
      assert.equal(deskOv.payload.state.effectiveCapability, 'read-only');
      const deskRestoreRcpt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'req-valid-desk',
          lobby_id: 'desktop-local',
          agent_id: 'desktop-fleet',
          decision: 'approved',
          mandate_ref: 'sre:restore',
          terms_digest: deskOv.payload.restorePreview.termsDigest,
          decided_by: 'operator:local',
          decided_at: new Date(clockMs).toISOString(),
        }),
        { signerId: 'owner-key', privateKey: trustedSigner.privateKey, publicKey: trustedSigner.publicKey },
      );
      const deskRestored = await callDesktop('POST', '/api/agent-sre/restore', {
        toCapability: 'policy-auto',
        decisionReceipt: deskRestoreRcpt,
      });
      assert.equal(deskRestored.status, 200);
      assert.equal(deskRestored.payload.effectiveCapability, 'policy-auto');
      assert.equal(
        deskCtrl.authorizeExecution({ action: 'desktop.task.dispatch', actionKind: 'dispatch', executionRef: 'desk-after-restore' }).allowed,
        true,
      );

      // Desktop stored per-thread policy tier persists across controller restarts and enforces via threadId alone!
      const deskSetThread = await callDesktop('POST', '/api/agent-sre/policy', {
        tier: 'thread',
        threadId: 'desk-thread-ro',
        policy: { maxCapability: 'read-only', localOnly: true },
      });
      assert.equal(deskSetThread.status, 200);
      assert.equal(deskSetThread.payload.effectivePolicy.maxCapability, 'read-only');

      const deskThreadOv = await callDesktop('GET', '/api/agent-sre/overview?threadId=desk-thread-ro');
      assert.equal(deskThreadOv.status, 200);
      assert.equal(deskThreadOv.payload.effectivePolicy.maxCapability, 'read-only');
      assert.ok(deskThreadOv.payload.storedThreadPolicyIds.includes('desk-thread-ro'));

      // Restart Desktop controller from disk -> stored thread policy STILL blocks dispatch with threadId alone!
      deskCtrl = new DesktopAgentSreController(deskDir, { nowMs: () => clockMs });
      const deskThreadBlocked = deskCtrl.authorizeExecution({
        action: 'desktop.task.dispatch',
        actionKind: 'dispatch',
        threadId: 'desk-thread-ro',
        executionRef: 'desk-thread-ro-dispatch',
      });
      assert.equal(deskThreadBlocked.allowed, false, 'Desktop stored per-thread policy must enforce via threadId across restart');
      assert.equal(deskThreadBlocked.code, 'SRE_CAPABILITY_READ_ONLY');

      const deskGeneralAllowed = deskCtrl.authorizeExecution({
        action: 'desktop.task.dispatch',
        actionKind: 'dispatch',
        threadId: 'general',
        executionRef: 'desk-general-dispatch',
      });
      assert.equal(deskGeneralAllowed.allowed, true);
    });

    await test('TaskRepository.writeFile enforces live SRE ratchet, stored thread policy & blackboard lease fencing mid-run', async () => {
      const repoDbPath = join(tmpRoot, 'hosted-task-repo-sre.db');
      const repoStore = new SqliteLobbyStore(repoDbPath);
      try {
        let nowMs = Date.parse('2026-12-25T19:00:00.000Z');
        const nowIso = new Date(nowMs).toISOString();
        const lobby = await repoStore.createLobby({
          lobby_id: 'lob-task-repo-sre',
          org_id: 'org-task-repo-sre',
          name: 'TaskRepository Mid-Run SRE Lobby',
          visibility: 'private',
          connected_agent_ids: [],
          message_seq: 0,
          created_at: nowIso,
          updated_at: nowIso,
          created_by: 'owner-repo',
          status: 'active',
        });

        let clientWrites = 0;
        const fakeGitHubClient = {
          writeFile: async (path: string, _content: string, _message: string, _branch: string) => {
            clientWrites += 1;
            return `sha_commit_${clientWrites}_${path}`;
          },
          readFile: async () => '',
          listFiles: async () => [],
          getCheckRunsForRef: async () => ({ status: 'completed', conclusion: 'success', total: 0, runs: [] }),
        } as unknown as GitHubRepoClient;

        const authorizer = createHostedTaskRepositoryAuthorizer(repoStore, lobby.lobby_id, { nowMs: () => nowMs });
        const taskRepo = new TaskRepository(fakeGitHubClient, authorizer);

        // 1. Mid-run SRE ratchet to read-only: Write #1 succeeds, then while the SAME taskRepository.run()
        //    turn is STILL IN FLIGHT, error-budget burn ratchets capability to read-only -> Write #2 MUST fail!
        const commits: string[] = [];
        await taskRepo.run(
          {
            branch: 'swarm/midrun-branch',
            commits,
            taskId: 'task-midrun-1',
            threadId: 'thread-repo',
            agentId: 'backend-agent',
            actorIdentity: 'did:ccd:mainnet:worker1',
          },
          async () => {
            const firstCommit = await taskRepo.writeFile('src/step1.ts', 'export const step = 1;\n', 'feat: step 1');
            assert.equal(firstCommit, 'sha_commit_1_src/step1.ts');
            assert.equal(clientWrites, 1);
            assert.equal(commits.length, 1);

            // Narrow workspace to read-only MID-RUN via trusted execution failures burning error budget
            for (let i = 0; i < 4; i += 1) {
              recordHostedTrustedSliOutcome(repoStore, lobby.lobby_id, {
                sli: 'tool_stability',
                good: true,
                source: 'trusted_executor',
                executionRef: `midrun-ok-${i}`,
                nowMs,
              });
            }
            const ratcheted = recordHostedTrustedSliOutcome(repoStore, lobby.lobby_id, {
              sli: 'tool_stability',
              good: false,
              source: 'trusted_executor',
              executionRef: 'midrun-fail-5',
              nowMs,
            });
            assert.equal(ratcheted.state.effectiveCapability, 'read-only');

            // Next write inside the SAME running turn MUST fail closed with zero GitHub writes!
            await assert.rejects(
              () => taskRepo.writeFile('src/step2.ts', 'export const step = 2;\n', 'feat: step 2'),
              /SRE_CAPABILITY_READ_ONLY/,
            );
            assert.equal(clientWrites, 1, 'ratcheted mid-run writeFile must never call client.writeFile');
            assert.equal(commits.length, 1);
          },
        );

        // 2. Restore workspace capability, then test mid-run stored thread policy + blackboard lease fencing!
        const { publicKey, privateKey } = generateKeyPairSync('ed25519');
        const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
        const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
        repoStore.mutateHostedState(lobby.lobby_id, (st) => {
          st.workflowTrustedSigners = [pubPem];
          const terms = previewCapabilityRestoreTerms(st.agentSre!, 'policy-auto', 'workspace');
          const rcpt = signDecisionReceiptEd25519(
            buildDecisionReceiptPayload({
              request_id: 'req-midrun-restore',
              lobby_id: lobby.lobby_id,
              agent_id: 'workspace-fleet',
              decision: 'approved',
              mandate_ref: 'sre:restore',
              terms_digest: terms.termsDigest,
              decided_by: 'owner-repo',
              decided_at: new Date(nowMs).toISOString(),
            }),
            { signerId: 'owner-key', privateKey: privPem, publicKey: pubPem },
          );
          st.agentSre = restoreCapabilityWithReceipt(st.agentSre!, {
            toCapability: 'policy-auto',
            policyCeiling: 'policy-auto',
            threadId: 'workspace',
            decisionReceipt: rcpt,
            trustedPublicKeys: [pubPem],
            nowMs,
          }).state;
        });

        let initialBoard = createSwarmBlackboardRecord({
          workspaceId: lobby.lobby_id,
          threadId: 'thread-repo',
          mode: 'self-organizing',
          repoRevision: 'sha_base',
          actor: 'owner-repo',
          nowMs,
        });
        const claimRes = claimWorkUnitOnRecord(initialBoard, {
          unitId: 'u-repo-fence',
          title: 'Fenced repo edit',
          ownerAgentId: 'backend-agent',
          ownerActorId: 'did:ccd:mainnet:worker1',
          workspaceScope: 'wt/fence',
          branchName: 'swarm/midrun-branch',
          linkedTaskId: 'task-midrun-2',
          ttlMs: 5_000,
          leasePaths: ['src/feature.ts'],
          nowMs,
        });
        initialBoard = claimRes.board;
        const worker1Lease = claimRes.lease!;
        repoStore.mutateHostedState(lobby.lobby_id, (st) => {
          st.swarmBlackboards = { ...(st.swarmBlackboards ?? {}), 'thread-repo': initialBoard };
        });

        await taskRepo.run(
          {
            branch: 'swarm/midrun-branch',
            commits,
            taskId: 'task-midrun-2',
            threadId: 'thread-repo',
            agentId: 'backend-agent',
            actorIdentity: 'did:ccd:mainnet:worker1',
            leaseId: worker1Lease.leaseId,
            expectedFencingToken: worker1Lease.fencingToken,
          },
          async () => {
            // Permitted leased write succeeds
            const c2 = await taskRepo.writeFile('src/feature.ts', 'export const ok = true;\n', 'feat: fenced edit 1');
            assert.equal(c2, 'sha_commit_2_src/feature.ts');
            assert.equal(clientWrites, 2);

            // Unleased path outside worker1's lease is refused fail-closed!
            await assert.rejects(
              () => taskRepo.writeFile('src/other.ts', 'export const bad = true;\n', 'feat: outside lease'),
              /FILE_LEASE_CONFLICT/,
            );
            assert.equal(clientWrites, 2);

            // Tighten stored thread policy mid-run to deny secrets/ -> blocked immediately!
            setHostedSrePolicyTier(repoStore, lobby.lobby_id, {
              tier: 'thread',
              threadId: 'thread-repo',
              policy: { deniedPaths: ['secrets/'] },
              nowMs,
            });
            await assert.rejects(
              () => taskRepo.writeFile('secrets/api.key', 'SECRET\n', 'chore: secret'),
              /PATH_HARD_DENIED/,
            );
            assert.equal(clientWrites, 2);

            // Advance clock past lease TTL and let successor acquire higher fencingToken on src/feature.ts
            nowMs += 6_000;
            repoStore.mutateHostedState(lobby.lobby_id, (st) => {
              const cur = st.swarmBlackboards!['thread-repo'];
              const succ = acquireFileLeaseOnRecord(cur, {
                agentId: 'reviewer-agent',
                holderActorId: 'did:ccd:mainnet:reviewer2',
                paths: ['src/feature.ts'],
                ttlMs: 10_000,
                nowMs,
              });
              st.swarmBlackboards!['thread-repo'] = succ.board;
            });

            // Stale running agent attempting next write with expired/superseded fencingToken MUST fail closed!
            await assert.rejects(
              () => taskRepo.writeFile('src/feature.ts', 'export const stale = true;\n', 'feat: stale write'),
              /STALE_LEASE_FENCING_TOKEN/,
            );
            assert.equal(clientWrites, 2, 'stale fenced writeFile must never call client.writeFile');
          },
        );
      } finally {
        repoStore.close();
      }
    });

    console.log(`\nverify-phase45-agent-sre: ${passed} passed, 0 failed ✓`);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-phase45-agent-sre FAILED:', err);
  process.exit(1);
});
