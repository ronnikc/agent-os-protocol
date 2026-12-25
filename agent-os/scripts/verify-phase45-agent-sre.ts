// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.4 (T14) Verification Suite:
 * Agent SRE Safety Budgets, Monotonic Policy Hierarchy, Chaos Presets, OWASP Agentic Top 10 & Scrubbed OTel.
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
  buildDecisionReceiptPayload,
  buildOwaspAgenticCoverageDashboard,
  computeAgentSreSnapshots,
  createAgentSreState,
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
import { InMemoryLobbyStore } from '@agent-os/lobby-server';
import { handleHostedAgentSreRoutes } from '../../packages/lobby-server/src/routes/agent-sre-routes.js';
import { handleDesktopAgentSreRoutes } from './panel-routes/agent-sre-routes.js';

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

async function main(): Promise<void> {
  console.log('\n=== Phase 45 Sprint 45.0.4 — Agent SRE, Monotonic Policy Hierarchy, Chaos & OWASP Coverage ===');
  const tmpRoot = mkdtempSync(join(tmpdir(), 'aos-p45-sre-'));

  try {
    const trustedSigner = generateKeyPairSync('ed25519');
    const trustedPubPem = trustedSigner.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const untrustedSigner = generateKeyPairSync('ed25519');

    await test('3-tier monotonic policy hierarchy (Org ∩ Workspace ∩ Thread/Agent) blocks all widening attempts', () => {
      // Absent org cap defaults fail-closed to Browse-Only $0
      const defaults = resolveMonotonicPolicyHierarchy({});
      assert.equal(defaults.maxSpendUsd, 0);
      assert.equal(defaults.maxCapability, 'supervised');

      // Malformed / negative / NaN cap fails closed
      for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.throws(
          () => resolveMonotonicPolicyHierarchy({ organization: { maxSpendUsd: bad } }),
          (err: unknown) => err instanceof PolicyHierarchyError && err.code === 'POLICY_HIERARCHY_INVALID_CAP',
        );
      }

      // Child tiers attempting to widen parent restrictions are strictly clamped and recorded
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
          maxSpendUsd: 25, // attempt widen -> blocked
          maxCapability: 'full-access', // attempt widen -> blocked
          localOnly: false, // attempt disable localOnly -> blocked
          allowedTools: ['git.status', 'fs.read', 'shell.raw_eval', 'net.curl'], // shell.raw_eval & net.curl blocked
          allowedDomains: ['api.meta.ai', 'untrusted.example'],
        },
        threadAgent: {
          allowedTools: ['git.status'], // valid narrowing!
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

      // Strict rejectWidening mode throws 403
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

    await test('Immediate hard denies, revocations, and spend caps fire regardless of 100% safety SLIs', () => {
      let state = createAgentSreState({
        workspaceId: 'ws-hard',
        agentId: 'agent-1',
        baselineCapability: 'policy-auto',
      });
      // Record 20 perfect 100% safety observations
      for (let i = 0; i < 20; i += 1) {
        state = recordAgentSreObservation(state, { sli: 'policy_adherence', good: true }).state;
      }
      const snaps = computeAgentSreSnapshots(state);
      assert.equal(snaps.slis.find((s) => s.sli === 'policy_adherence')?.observedRatio, 1);

      const policy = resolveMonotonicPolicyHierarchy({
        organization: { maxSpendUsd: 0, maxCapability: 'policy-auto', deniedTools: ['wallet.export_seed'] },
      });

      // 1. Revoked session -> immediate hard deny
      const r1 = evaluateHardControlBeforeSli(state, { action: 'fs.read', sessionRevoked: true, effectivePolicy: policy });
      assert.equal(r1.verdict.allowed, false);
      assert.equal(r1.verdict.refusalCode, 'SESSION_REVOKED_IMMEDIATE_DENY');
      assert.equal(r1.verdict.sliStatisticsConsulted, false);

      // 2. Spend above $0 -> immediate hard deny
      const r2 = evaluateHardControlBeforeSli(r1.state, { action: 'x402.pay', requestedSpendUsd: 0.01, effectivePolicy: policy });
      assert.equal(r2.verdict.allowed, false);
      assert.equal(r2.verdict.refusalCode, 'SPEND_CAP_IMMEDIATE_DENY');
      assert.equal(r2.verdict.sliStatisticsConsulted, false);

      // 3. Denied tool -> immediate hard deny
      const r3 = evaluateHardControlBeforeSli(r2.state, { action: 'tool.call', toolName: 'wallet.export_seed', effectivePolicy: policy });
      assert.equal(r3.verdict.allowed, false);
      assert.equal(r3.verdict.refusalCode, 'TOOL_HARD_DENIED');
      assert.equal(verifyAgentSreAuditChain(r3.state.auditLog), true);
    });

    await test('Error-budget burn ratchets capability to read-only and requires fresh trusted DecisionReceipt to restore', () => {
      let state = createAgentSreState({
        workspaceId: 'ws-ratchet',
        agentId: 'agent-2',
        baselineCapability: 'full-access',
      });

      // 5 observations on tool_stability (SLO 95% -> 5% allowed error rate): 1 bad = 20% error = 400% budget burn!
      for (let i = 0; i < 4; i += 1) {
        state = recordAgentSreObservation(state, { sli: 'tool_stability', good: true }).state;
      }
      assert.equal(state.effectiveCapability, 'full-access');

      const burned = recordAgentSreObservation(state, {
        sli: 'tool_stability',
        good: false,
        note: 'Tool crashed with token sk-live-secret9999999999999999',
      });
      state = burned.state;
      assert.equal(burned.narrowed, true);
      assert.equal(state.effectiveCapability, 'read-only');
      assert.equal(verifyAgentSreAuditChain(state.auditLog), true);

      // Missing receipt refused (403)
      assert.throws(
        () =>
          restoreCapabilityWithReceipt(state, {
            toCapability: 'policy-auto',
            policyCeiling: 'policy-auto',
            decisionReceipt: undefined,
            trustedPublicKeys: [trustedPubPem],
          }),
        (err: unknown) => err instanceof AgentSreError && err.code === 'SRE_RESTORE_RECEIPT_REQUIRED' && err.status === 403,
      );

      // Exceeding policy ceiling refused (403)
      assert.throws(
        () =>
          restoreCapabilityWithReceipt(state, {
            toCapability: 'full-access',
            policyCeiling: 'policy-auto',
            decisionReceipt: undefined,
            trustedPublicKeys: [trustedPubPem],
          }),
        (err: unknown) => err instanceof AgentSreError && err.code === 'SRE_RESTORE_EXCEEDS_POLICY_CEILING' && err.status === 403,
      );

      // Untrusted signer receipt refused (403)
      const { termsDigest } = previewCapabilityRestoreTerms(state, 'policy-auto');
      const untrustedReceipt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'req-sre-1',
          lobby_id: 'ws-ratchet',
          agent_id: 'agent-2',
          decision: 'approved',
          mandate_ref: 'sre:capability-restore',
          terms_digest: termsDigest,
          decided_by: 'fake-approver',
          decided_at: new Date().toISOString(),
        }),
        { signerId: 'untrusted', privateKey: untrustedSigner.privateKey, publicKey: untrustedSigner.publicKey },
      );
      assert.throws(
        () =>
          restoreCapabilityWithReceipt(state, {
            toCapability: 'policy-auto',
            policyCeiling: 'policy-auto',
            decisionReceipt: untrustedReceipt,
            trustedPublicKeys: [trustedPubPem],
          }),
        (err: unknown) => err instanceof AgentSreError && err.code === 'SRE_RESTORE_RECEIPT_INVALID' && err.status === 403,
      );

      // Valid trusted human DecisionReceipt succeeds!
      const validReceipt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'req-sre-2',
          lobby_id: 'ws-ratchet',
          agent_id: 'agent-2',
          decision: 'approved',
          mandate_ref: 'sre:capability-restore',
          terms_digest: termsDigest,
          decided_by: 'owner-did',
          decided_at: new Date().toISOString(),
        }),
        { signerId: 'owner-key-1', privateKey: trustedSigner.privateKey, publicKey: trustedSigner.publicKey },
      );
      const restored = restoreCapabilityWithReceipt(state, {
        toCapability: 'policy-auto',
        policyCeiling: 'policy-auto',
        decisionReceipt: validReceipt,
        trustedPublicKeys: [trustedPubPem],
      });
      assert.equal(restored.state.effectiveCapability, 'policy-auto');
      assert.equal(verifyAgentSreAuditChain(restored.state.auditLog), true);

      // Replay of the exact same receipt refused (403 invalid terms or 409 replayed)
      const narrowedAgain = { ...restored.state, effectiveCapability: 'read-only' as const };
      assert.throws(
        () =>
          restoreCapabilityWithReceipt(narrowedAgain, {
            toCapability: 'policy-auto',
            policyCeiling: 'policy-auto',
            decisionReceipt: validReceipt,
            trustedPublicKeys: [trustedPubPem],
          }),
        (err: unknown) => err instanceof AgentSreError && (err.code === 'SRE_RESTORE_RECEIPT_INVALID' || err.code === 'SRE_RESTORE_RECEIPT_REPLAYED'),
      );
    });

    await test('All 4 simulated chaos fault presets preserve truthful outcomes without silent paid failover', () => {
      let state = createAgentSreState({ workspaceId: 'ws-chaos', agentId: 'agent-chaos' });
      assert.equal(AGENT_SRE_CHAOS_PRESETS.length, 4);
      for (const preset of AGENT_SRE_CHAOS_PRESETS) {
        const out = runAgentSreChaosPreset(state, preset.id);
        state = out.state;
        assert.equal(out.result.simulatedOnly, true);
        assert.equal(out.result.preservedTruthfulOutcome, true);
        assert.equal(out.result.silentChargeableFailoverOccurred, false);
        assert.equal(out.result.duplicateExecutionOccurred, false);
        assert.equal(out.result.falseCompletionClaimed, false);
      }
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
      assert.ok(asi01.knownGaps.length >= 2);

      // Secret-scrubbed OTel export
      let state = createAgentSreState({ workspaceId: 'ws-otel', agentId: 'agent-otel' });
      state = recordAgentSreObservation(state, {
        sli: 'policy_adherence',
        good: false,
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
      assert.ok(otlp.resourceSpans[0].scopeSpans[0].spans.length >= 2);
    });

    await test('Hosted & Desktop Agent SRE HTTP routes enforce RBAC and receipt-gated restoration', async () => {
      const lobbyStore = new InMemoryLobbyStore(join(tmpRoot, 'sre-lobby.json'), true);
      const nowIso = new Date().toISOString();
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
      await lobbyStore.addMember({
        id: 'm-1',
        lobby_id: lobby.lobby_id,
        identity_ref: 'member-sre',
        role: 'contributor',
        status: 'active',
      });

      const callHosted = async (method: string, subPath: string, identity: string | null, body: Record<string, unknown> = {}) => {
        let status = 0;
        let payload: any = null;
        const full = `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}${subPath}`;
        const handled = await handleHostedAgentSreRoutes({
          path: full,
          url: new URL(`http://127.0.0.1${full}`),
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
        });
        assert.equal(handled, true);
        return { status, payload };
      };

      // Visitor denied (401), member cannot mutate (403), owner can inspect & run chaos
      assert.equal((await callHosted('GET', '/sre/overview', null)).status, 401);
      assert.equal((await callHosted('POST', '/sre/chaos', 'member-sre', { presetId: 'provider-outage' })).status, 403);
      const chaosOk = await callHosted('POST', '/sre/chaos', 'owner-sre', { presetId: 'provider-outage' });
      assert.equal(chaosOk.status, 200);
      assert.equal(chaosOk.payload.result.observedState, 'pending_provider_recovery');

      // Desktop route overview + chaos + OTel
      let dStatus = 0;
      let dBody: any = null;
      const handledDesk = await handleDesktopAgentSreRoutes(
        {
          req: { method: 'GET', headers: { host: '127.0.0.1:4800' } } as IncomingMessage,
          res: {} as ServerResponse,
          url: new URL('http://127.0.0.1:4800/api/agent-sre/overview'),
          path: '/api/agent-sre/overview',
          method: 'GET',
          parseBody: async () => ({}),
          sendJson: (_r, d, s = 200) => {
            dBody = d;
            dStatus = s;
          },
          isAllowedLocalMutation: () => true,
          matchRoute: () => null,
          broadcastWs: () => {},
        },
        { stateDir: join(tmpRoot, 'desk-sre'), getTrustedSignerKeys: () => [trustedPubPem] },
      );
      assert.equal(handledDesk, true);
      assert.equal(dStatus, 200);
      assert.equal(dBody.owasp.categories.length, 10);
      assert.equal(dBody.owasp.certified, false);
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
