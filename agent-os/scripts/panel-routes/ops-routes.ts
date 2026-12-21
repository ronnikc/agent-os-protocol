// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Operations, Observability (OTLP/JSON), Governance Audit Bundle & Workspace Backup Routes
 * (Wave 2 Extraction).
 */

import { generateKeyPairSync } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { getRuntimeVersion } from '../runtime-version.js';
import {
  auditAgentRoster,
  evaluateDispatchDecision,
  auditHarnessWorkspace,
  compileNaturalLanguagePolicy,
  composeTeamPlan,
  computeReactiveRuleSetDigest,
  ExecutionTraceDebugger,
  exportGovernanceAuditBundle,
  exportWorkspaceBundle,
  importWorkspaceBundle,
  KillSwitchController,
  planSecurityCodeAudit,
  PolicySimulationError,
  REACTIVE_RULESET_SCHEMA,
  routeApprovalPolicy,
  runLiveRedTeamArena,
  simulatePolicyImpact,
  SwarmSessionRuntime,
  TeamComposerError,
  UnifiedFinOpsCostLedger,
  verifyAgentPassport,
  type AgentPassport,
  type ApprovalActionEnvelope,
  type ApprovalRiskTier,
  type ApprovalRoutingPolicy,
  type CompiledPolicyRuleSet,
  type CompiledSkillCandidate,
  type DecisionReceipt,
  type ReactiveRuleSet,
  type RecordCostLedgerInput,
  type RecordExecutionStepInput,
  type SimulationPolicySet,
  type SimulationTraceEvent,
  type SwarmDagNodeSpec,
  type VerifyAgentPassportOptions,
  type WorkspaceFinOpsGuard,
} from '@agent-os-protocol/protocol-core';
import {
  LocalModelServiceManager,
} from '@agent-os/providers';
import {
  AgentOsMetricsRegistry,
  exportOpenTelemetryTraces,
  PROMETHEUS_CONTENT_TYPE,
  type AutomationRuleEngine,
  type AutomationTrigger,
  type LobbyCoordinator,
  type LobbyStore,
  type UnifiedDecisionReceiptStore,
} from '@agent-os/lobby-server';
import type { MemoryStore, OutcomeTelemetryStore } from '@agent-os/memory';
import { probeOsSandboxCapabilities } from '@agent-os/adapters';
import { BrowserTakeoverSession } from '@agent-os/browser-tools';
import type { PanelRouteContext } from './types.js';
import { runAdversarialAttackCatalogue } from '../attack-catalogue.js';
import { runDoctorFix } from '../doctor-fix.js';
import {
  auditConcordiumContractSource,
  buildPayOnceAcknowledgePayeeUpdate,
  buildPayOncePayCcdUpdate,
  computeSealedQuoteCommitment,
  createGovernedRfq,
  PAYONCE_DEPLOYED_CONTRACTS,
  probePayOnceVop,
} from '@agent-os-protocol/concordium-commerce';

export interface OpsRouteDeps {
  localLobbyId: string;
  localLobbyStore: LobbyStore;
  coordinator: LobbyCoordinator;
  automationEngine: AutomationRuleEngine;
  workspaceFinOpsGuard: WorkspaceFinOpsGuard;
  unifiedReceiptStore: UnifiedDecisionReceiptStore;
  getActiveWorkspaceDir: () => string;
  getTelemetryStore: () => OutcomeTelemetryStore;
  getLivingMemoryStore: () => MemoryStore;
  traceDebugger?: ExecutionTraceDebugger;
  costLedger?: UnifiedFinOpsCostLedger;
  metricsRegistry?: AgentOsMetricsRegistry;
  localModelManager?: LocalModelServiceManager;
  reactiveRuleSets?: ReactiveRuleSet[];
  compiledSkills?: CompiledSkillCandidate[];
}

const defaultTraceDebugger = new ExecutionTraceDebugger();
const defaultCostLedger = new UnifiedFinOpsCostLedger();
const defaultMetricsRegistry = new AgentOsMetricsRegistry();
const defaultLocalModelManager = new LocalModelServiceManager();
const defaultOpsKillSwitch = new KillSwitchController();
const activeSwarmSessions = new Map<string, SwarmSessionRuntime>();
const activeBrowserTakeoverSessions = new Map<string, BrowserTakeoverSession>();
let ephemeralCockpitSigner: ReturnType<typeof generateKeyPairSync> | null = null;
function getCockpitSigner() {
  if (!ephemeralCockpitSigner) {
    ephemeralCockpitSigner = generateKeyPairSync('ed25519');
  }
  return ephemeralCockpitSigner;
}
const defaultReactiveRuleSets: ReactiveRuleSet[] = [
  {
    schema: REACTIVE_RULESET_SCHEMA,
    name: 'builtin-zero-token-ops',
    version: 1,
    maxTicksPerEvent: 64,
    rules: [
      {
        id: 'ci-pass-notify',
        name: 'Acknowledge green CI webhook events without waking an LLM.',
        priority: 100,
        eventTypes: ['ci.passed'],
        tree: {
          kind: 'sequence',
          id: 'seq-ci-pass',
          children: [
            { kind: 'condition', id: 'cond-ci', field: 'eventType', op: 'eq', value: 'ci.passed' },
            { kind: 'action', id: 'act-ack', action: 'lobby:post_status', resource: 'ci-status', handlerId: 'ack-ci' },
          ],
        },
      },
    ],
  },
];
const defaultCompiledSkills: CompiledSkillCandidate[] = [];

export async function handleOpsRoutes(
  ctx: PanelRouteContext,
  deps: OpsRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation } = ctx;
  const {
    localLobbyId,
    localLobbyStore,
    coordinator,
    automationEngine,
    workspaceFinOpsGuard,
    unifiedReceiptStore,
    getActiveWorkspaceDir,
    getTelemetryStore,
    getLivingMemoryStore,
  } = deps;
  const activeWorkspaceDir = getActiveWorkspaceDir();
  const workspaceName = activeWorkspaceDir.split(/[\\/]/).filter(Boolean).pop() || 'agent-os-workspace';

  if ((path === '/metrics' || path === '/api/ops/metrics') && method === 'GET') {
    const registry = deps.metricsRegistry ?? defaultMetricsRegistry;
    res.writeHead(200, {
      'Content-Type': PROMETHEUS_CONTENT_TYPE,
      'Cache-Control': 'no-store',
    });
    res.end(registry.renderPrometheusMetrics());
    return true;
  }

  if (path === '/api/ops/sandbox-status' && method === 'GET') {
    const sandbox = probeOsSandboxCapabilities();
    sendJson(
      res,
      {
        ok: true,
        sandbox,
        workspaceRoot: activeWorkspaceDir,
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/ops/otel' && method === 'GET') {
    const telemetry = getTelemetryStore();
    const outcomes = telemetry.listOutcomes(200).map((o) => ({
      id: o.id,
      taskId: o.taskId,
      agentSlug: o.agentSlug,
      skillSlugs: o.skillRefs,
      model: o.model,
      provider: o.runtime,
      status: o.status,
      tokensUsed: o.tokensUsed,
      costUsd: o.costUsd,
      latencyMs: o.durationMs,
      createdAt: o.createdAt,
    }));
    const decisionReceipts = unifiedReceiptStore
      .list()
      .map((r) => r.decision_receipt)
      .filter((r): r is DecisionReceipt => Boolean(r));
    const payload = exportOpenTelemetryTraces({
      serviceName: 'agent-os-protocol',
      serviceVersion: getRuntimeVersion(),
      workspaceName,
      outcomes,
      automations: automationEngine.listHistory(100),
      decisionReceipts,
    });
    if (url.searchParams.get('download') === '1') {
      res.setHeader('Content-Disposition', 'attachment; filename="agent-os-otel-traces.json"');
    }
    sendJson(res, payload, 200, req);
    return true;
  }

  if (path === '/api/ops/audit-bundle' && method === 'GET') {
    const events = await localLobbyStore.listEvents(localLobbyId);
    const receiptsByDigest = new Map<string, DecisionReceipt>();
    for (const r of unifiedReceiptStore.list()) {
      if (r.decision_receipt) {
        receiptsByDigest.set(r.decision_receipt.payload_digest, r.decision_receipt);
      }
    }
    for (const reqItem of await localLobbyStore.listLobbyRequests(localLobbyId)) {
      if (reqItem.decision_receipt) {
        receiptsByDigest.set(reqItem.decision_receipt.payload_digest, reqItem.decision_receipt);
      }
    }
    const bundle = exportGovernanceAuditBundle({
      workspaceName,
      protocolVersion: getRuntimeVersion(),
      lobbyId: localLobbyId,
      events,
      decisionReceipts: [...receiptsByDigest.values()],
    });
    if (url.searchParams.get('download') === '1') {
      res.setHeader('Content-Disposition', 'attachment; filename="governance.agent-os-audit.json"');
    }
    sendJson(res, { ok: true, bundle }, 200, req);
    return true;
  }

  if (path === '/api/ops/workspace-export' && method === 'GET') {
    const memStore = getLivingMemoryStore();
    const pinnedMemories = memStore.listMemories({ pinnedOnly: true, limit: 200 }).map((m) => ({
      id: m.id,
      scope: m.scopePath,
      agentSlug: m.agentSlug,
      title: m.title,
      content: m.content,
      pinned: true,
    }));
    const blackboards = coordinator.blackboards.list().map((b) => ({
      id: b.goalId,
      goalTitle: b.title,
      status: 'active',
      decisions: [...b.decisions],
      openQuestions: [...b.openQuestions],
      artifacts: b.contracts.map((c) => c.name),
    }));
    const automationRules = automationEngine.listRules().map((r) => ({
      id: r.id,
      name: r.name,
      enabled: r.enabled,
      trigger: r.trigger,
      targetAgent: r.targetAgent,
      promptTemplate: r.promptTemplate,
      cooldownMs: r.cooldownMs,
      maxBudgetUsd: r.maxBudgetUsd,
    }));
    const finopsSummary = workspaceFinOpsGuard.getSummary();
    const exported = exportWorkspaceBundle({
      workspaceName,
      protocolVersion: getRuntimeVersion(),
      pinnedMemories,
      blackboards,
      automationRules,
      finopsPolicy: finopsSummary.policy as unknown as Record<string, unknown>,
    });
    if (url.searchParams.get('download') === '1') {
      res.setHeader('Content-Disposition', 'attachment; filename="workspace.agent-os-bundle.json"');
    }
    sendJson(
      res,
      {
        ok: true,
        bundle: exported.bundle,
        strippedSecretFields: exported.strippedSecretFields,
        redactedStrings: exported.redactedStrings,
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/ops/workspace-import' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const rawBundle = body.bundle && typeof body.bundle === 'object' ? body.bundle : body;
    const imported = importWorkspaceBundle(rawBundle);
    if (!imported.ok || !imported.bundle) {
      sendJson(
        res,
        { ok: false, error: 'Bundle rejected by security or integrity checks.', rejectedReasons: imported.rejectedReasons },
        400,
        req,
      );
      return true;
    }
    const memStore = getLivingMemoryStore();
    let restoredMemories = 0;
    for (const mem of imported.bundle.pinnedMemories) {
      if (mem.content) {
        memStore.addMemory({
          title: mem.title || 'Imported memory',
          content: mem.content,
          agentSlug: mem.agentSlug || '',
          scopePath: mem.scope || '',
          pinned: true,
        });
        restoredMemories += 1;
      }
    }
    let restoredAutomations = 0;
    for (const rule of imported.bundle.automationRules) {
      if (rule.name && rule.promptTemplate && (rule.trigger?.kind === 'cron' || rule.trigger?.kind === 'event')) {
        try {
          automationEngine.addRule({
            name: rule.name,
            enabled: rule.enabled,
            trigger: rule.trigger as AutomationTrigger,
            targetAgent: rule.targetAgent || 'backend',
            promptTemplate: rule.promptTemplate,
            cooldownMs: rule.cooldownMs ?? 60_000,
            maxBudgetUsd: rule.maxBudgetUsd ?? 1.0,
          });
          restoredAutomations += 1;
        } catch {
          // Skip invalid cron/event rules on import
        }
      }
    }
    if (imported.bundle.finopsPolicy && typeof imported.bundle.finopsPolicy === 'object') {
      const fp = imported.bundle.finopsPolicy;
      workspaceFinOpsGuard.updatePolicy({
        ...(typeof fp.dailyBudgetUsd === 'number' ? { dailyBudgetUsd: fp.dailyBudgetUsd } : {}),
        ...(typeof fp.monthlyBudgetUsd === 'number' ? { monthlyBudgetUsd: fp.monthlyBudgetUsd } : {}),
        ...(typeof fp.maxSingleCallUsd === 'number' ? { maxSingleCallUsd: fp.maxSingleCallUsd } : {}),
        ...(typeof fp.requireLocalForSensitive === 'boolean'
          ? { requireLocalForSensitive: fp.requireLocalForSensitive }
          : {}),
      });
    }
    sendJson(
      res,
      {
        ok: true,
        summary: imported.summary,
        restored: { memories: restoredMemories, automations: restoredAutomations },
      },
      200,
      req,
    );
    return true;
  }

  // â”€â”€ Phase 19 Sprint 19.0.0 (`AO-19A`): Time-Travel Trace Debugger & Unified Cost Ledger â”€â”€
  const traceDebugger = deps.traceDebugger ?? defaultTraceDebugger;
  const costLedger = deps.costLedger ?? defaultCostLedger;

  if (path === '/api/ops/traces' && method === 'GET') {
    const sessionId = url.searchParams.get('sessionId')?.trim();
    if (sessionId) {
      const session = traceDebugger.getSession(sessionId);
      if (!session) {
        sendJson(res, { ok: false, error: `Trace session "${sessionId}" not found.` }, 404, req);
        return true;
      }
      sendJson(res, { ok: true, session }, 200, req);
      return true;
    }
    sendJson(res, { ok: true, sessions: traceDebugger.listSessions() }, 200, req);
    return true;
  }

  if (path === '/api/ops/traces/record' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Cross-origin trace recording blocked.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const sessionId = String(body.sessionId ?? '').trim();
    const action = String(body.action ?? '').trim();
    if (!sessionId || !action) {
      sendJson(res, { ok: false, error: 'sessionId and action are required.' }, 400, req);
      return true;
    }
    const frame = traceDebugger.recordFrame({
      ...(body as unknown as RecordExecutionStepInput),
      sessionId,
      organizationId: String(body.organizationId ?? localLobbyId),
      lobbyId: String(body.lobbyId ?? localLobbyId),
      agentId: String(body.agentId ?? 'local-agent'),
      stage: (body.stage as RecordExecutionStepInput['stage']) ?? 'confined_execution',
      callerKind: (body.callerKind as RecordExecutionStepInput['callerKind']) ?? 'local-tool',
      action,
      resource: String(body.resource ?? 'workspace'),
      status: (body.status as RecordExecutionStepInput['status']) ?? 'allowed',
    });
    sendJson(res, { ok: true, frame }, 201, req);
    return true;
  }

  if (path === '/api/ops/traces/fork' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Cross-origin trace fork blocked.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const sessionId = String(body.sessionId ?? '').trim();
    const stepIndex = Number(body.stepIndex);
    const targetMode = body.targetMode === 'eval-fixture' ? 'eval-fixture' : 'local-sandbox';
    if (!sessionId || !Number.isInteger(stepIndex)) {
      sendJson(res, { ok: false, error: 'sessionId and integer stepIndex are required.' }, 400, req);
      return true;
    }
    try {
      const forked = traceDebugger.forkSessionAtStep(sessionId, stepIndex, {
        targetMode,
        workspaceSnapshotRef: typeof body.workspaceSnapshotRef === 'string' ? body.workspaceSnapshotRef : undefined,
      });
      sendJson(res, { ok: true, fork: forked }, 200, req);
    } catch (err) {
      sendJson(res, { ok: false, error: err instanceof Error ? err.message : String(err) }, 400, req);
    }
    return true;
  }

  if (path === '/api/ops/cost-ledger' && method === 'GET') {
    const filter = {
      ...(url.searchParams.get('organizationId') ? { organizationId: url.searchParams.get('organizationId')! } : {}),
      ...(url.searchParams.get('lobbyId') ? { lobbyId: url.searchParams.get('lobbyId')! } : {}),
      ...(url.searchParams.get('agentId') ? { agentId: url.searchParams.get('agentId')! } : {}),
      ...(url.searchParams.get('taskId') ? { taskId: url.searchParams.get('taskId')! } : {}),
    };
    const format = (url.searchParams.get('format') || 'json').trim().toLowerCase();
    if (format === 'csv') {
      const csv = costLedger.exportCsv(filter);
      const headers: Record<string, string> = { 'Content-Type': 'text/csv; charset=utf-8' };
      if (url.searchParams.get('download') === '1') {
        headers['Content-Disposition'] = 'attachment; filename="agent-os-cost-ledger.csv"';
      }
      res.writeHead(200, headers);
      res.end(csv);
      return true;
    }
    const report = costLedger.exportJson(filter);
    if (url.searchParams.get('download') === '1') {
      res.setHeader('Content-Disposition', 'attachment; filename="agent-os-cost-ledger.json"');
    }
    sendJson(res, { ok: true, report }, 200, req);
    return true;
  }

  if (path === '/api/ops/cost-ledger/record' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Cross-origin cost ledger mutation blocked.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const modelOrAsset = String(body.modelOrAsset ?? '').trim();
    if (!modelOrAsset) {
      sendJson(res, { ok: false, error: 'modelOrAsset is required.' }, 400, req);
      return true;
    }
    const entry = costLedger.record({
      ...(body as unknown as RecordCostLedgerInput),
      organizationId: String(body.organizationId ?? localLobbyId),
      lobbyId: String(body.lobbyId ?? localLobbyId),
      agentId: String(body.agentId ?? 'local-agent'),
      category:
        body.category === 'x402_settlement' || body.category === 'facilitator_sponsored'
          ? body.category
          : 'llm_inference',
      modelOrAsset,
    });
    sendJson(res, { ok: true, entry }, 201, req);
    return true;
  }

  if (path === '/api/ops/reactive-rules' && method === 'GET') {
    const ruleSets = deps.reactiveRuleSets ?? defaultReactiveRuleSets;
    const summary = costLedger.exportJson().summary;
    sendJson(
      res,
      {
        ok: true,
        ruleSets: ruleSets.map((rs) => ({
          ruleSetId: rs.name,
          version: rs.version,
          ruleCount: rs.rules.length,
          maxTicksPerEvent: rs.maxTicksPerEvent ?? 64,
          digestSha256: computeReactiveRuleSetDigest(rs),
          rules: rs.rules.map((r) => ({
            ruleId: r.id,
            priority: r.priority,
            description: r.name,
          })),
        })),
        finOpsSavings: {
          savedLlmCalls: summary.savedLlmCalls,
          estimatedReactiveSavingsUsd: summary.estimatedReactiveSavingsUsd,
        },
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/ops/compiled-skills' && method === 'GET') {
    const candidates = deps.compiledSkills ?? defaultCompiledSkills;
    sendJson(
      res,
      {
        ok: true,
        count: candidates.length,
        candidates: candidates.map((c) => ({
          candidateId: c.candidateId,
          slug: c.slug,
          title: c.title,
          status: 'pending_approval',
          candidateSha256: c.candidateSha256,
          fixtureCount: c.fixtures.length,
          sourceTraceCount: c.sourceSessionIds.length,
        })),
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/ops/local-models' && method === 'GET') {
    const manager = deps.localModelManager ?? defaultLocalModelManager;
    sendJson(
      res,
      {
        ok: true,
        manager: manager.getSummary(),
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/ops/harness-audit' && method === 'GET') {
    const report = auditHarnessWorkspace({ rootDir: activeWorkspaceDir });
    sendJson(
      res,
      {
        ok: true,
        report,
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/ops/attack-scoreboard' && method === 'GET') {
    const report = await runAdversarialAttackCatalogue({ fuzzTrials: 200 });
    sendJson(
      res,
      {
        ok: true,
        report,
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/ops/wag-identities' && method === 'GET') {
    sendJson(
      res,
      {
        ok: true,
        wag: {
          profile: 'urn:ietf:params:oauth:grant-profile:wag',
          grantType: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          nonCustodialGuard: 'WAG_CANNOT_REPLACE_HUMAN_RECEIPT',
          trustedIssuers: [],
          activeSessions: [],
          revokedSubjects: [],
          replayBlocks: 0,
        },
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/ops/code-audit/latest' && method === 'GET') {
    const plan = planSecurityCodeAudit({ workspaceDir: activeWorkspaceDir, mode: 'full' });
    sendJson(
      res,
      {
        ok: true,
        audit: {
          schema: 'agent-os-code-audit/v1',
          sandboxMode: plan.sandboxMode,
          unitCount: plan.units.length,
          totalBytes: plan.totalBytes,
          estimatedInputTokens: plan.estimatedInputTokens,
          estimatedCostUsd: plan.estimatedCostUsd,
          threatModelPresent: Boolean(plan.threatModelPath),
          bugClassCoverage: plan.bugClassCoverage,
        },
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/ops/payonce/vop' && method === 'POST') {
    const body = (await parseBody(req)) as {
      payee?: string;
      name?: string;
      network?: 'mainnet' | 'testnet';
      seller?: string;
      baseUrl?: string;
    };
    if (!body?.payee || !body?.name) {
      sendJson(res, { ok: false, error: 'payee and name are required' }, 400, req);
      return true;
    }
    const probe = await probePayOnceVop({
      payee: body.payee,
      name: body.name,
      network: body.network ?? 'mainnet',
      seller: body.seller,
      ...(body.baseUrl ? { baseUrl: body.baseUrl } : {}),
    });
    sendJson(
      res,
      {
        ok: probe.ok,
        contracts: {
          mainnet: PAYONCE_DEPLOYED_CONTRACTS.mainnet.address,
          testnet: PAYONCE_DEPLOYED_CONTRACTS.testnet.address,
        },
        probe,
      },
      probe.ok ? 200 : 502,
      req,
    );
    return true;
  }

  if (path === '/api/ops/payonce/prepare-update' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback mutation' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as {
      entrypoint?: 'acknowledge_payee' | 'pay_ccd';
      vop?: Parameters<typeof buildPayOnceAcknowledgePayeeUpdate>[0]['vop'];
      seller?: string;
      payableId?: string | number;
      amountMicroCcd?: string | number;
      humanDecisionReceipt?: DecisionReceipt;
    };
    if (!body?.vop || !body.entrypoint) {
      sendJson(res, { ok: false, error: 'entrypoint and vop probe result are required' }, 400, req);
      return true;
    }
    const result =
      body.entrypoint === 'pay_ccd'
        ? buildPayOncePayCcdUpdate({
            vop: body.vop,
            seller: body.seller,
            payableId: body.payableId ?? 1,
            amountMicroCcd: body.amountMicroCcd ?? '0',
            humanDecisionReceipt: body.humanDecisionReceipt,
          })
        : buildPayOnceAcknowledgePayeeUpdate({
            vop: body.vop,
            seller: body.seller,
            humanDecisionReceipt: body.humanDecisionReceipt,
          });
    sendJson(res, result, result.allowed ? 200 : 403, req);
    return true;
  }

  if (path === '/api/ops/roster/audit' && method === 'GET') {
    const workspaceRoot = getActiveWorkspaceDir();
    const report = auditAgentRoster({ rootDir: workspaceRoot });
    sendJson(
      res,
      {
        ok: true,
        roster: {
          ok: report.ok,
          agentCount: report.agentCount,
          skillCount: report.skillCount,
          presetCount: report.presetCount,
          maxObservedOverlap: report.maxObservedOverlap,
          violationCount: report.violations.length,
          rosterAuditSha256: report.rosterAuditSha256,
        },
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/ops/concordium-contract/audit' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback contract audit request' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as {
      sourceCode?: string;
      fileName?: string;
      relativePath?: string;
    };

    if (typeof body?.relativePath === 'string' && body.relativePath.trim()) {
      const rel = body.relativePath.trim();
      if (isAbsolute(rel) || rel.includes('\0') || rel.split(/[\\/]/).includes('..')) {
        sendJson(res, { ok: false, error: 'PATH_TRAVERSAL_BLOCKED: relativePath must stay inside active workspace' }, 403, req);
        return true;
      }
      if (!rel.endsWith('.rs') && !rel.endsWith('Cargo.toml')) {
        sendJson(res, { ok: false, error: 'Only .rs and Cargo.toml files may be audited via relativePath' }, 400, req);
        return true;
      }
      const workspaceRoot = resolve(getActiveWorkspaceDir());
      const resolvedTarget = resolve(workspaceRoot, rel);
      const normRoot = existsSync(workspaceRoot) ? realpathSync(workspaceRoot) : workspaceRoot;
      if (!resolvedTarget.startsWith(workspaceRoot + sep) && resolvedTarget !== workspaceRoot) {
        sendJson(res, { ok: false, error: 'PATH_TRAVERSAL_BLOCKED: resolved path escapes workspace' }, 403, req);
        return true;
      }
      if (!existsSync(resolvedTarget)) {
        sendJson(res, { ok: false, error: `File not found: ${rel}` }, 404, req);
        return true;
      }
      const realTarget = realpathSync(resolvedTarget);
      if (!realTarget.startsWith(normRoot + sep) && realTarget !== normRoot) {
        sendJson(res, { ok: false, error: 'PATH_TRAVERSAL_BLOCKED: symlink escapes workspace' }, 403, req);
        return true;
      }
      const content = readFileSync(realTarget, 'utf8');
      const report = auditConcordiumContractSource([{ file: rel.replace(/\\/g, '/'), content }]);
      sendJson(res, { ok: true, report }, 200, req);
      return true;
    }

    if (typeof body?.sourceCode === 'string' && body.sourceCode.length > 0) {
      const fileName = (body.fileName || 'src/lib.rs').trim().replace(/\\/g, '/');
      if (!fileName.endsWith('.rs') && !fileName.endsWith('Cargo.toml')) {
        sendJson(res, { ok: false, error: 'fileName must end with .rs or Cargo.toml' }, 400, req);
        return true;
      }
      const report = auditConcordiumContractSource([{ file: fileName, content: body.sourceCode }]);
      sendJson(res, { ok: true, report }, 200, req);
      return true;
    }

    sendJson(res, { ok: false, error: 'Provide either sourceCode or workspace-relative relativePath (.rs / Cargo.toml)' }, 400, req);
    return true;
  }

  if (path === '/api/ops/policy/simulate' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback policy simulation request' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as {
      baselinePolicy?: SimulationPolicySet;
      candidatePolicy?: SimulationPolicySet;
      traceEvents?: SimulationTraceEvent[];
      includeAttacks?: boolean;
      failClosedOnRegression?: boolean;
    };
    if (!body?.baselinePolicy || !body?.candidatePolicy) {
      sendJson(res, { ok: false, error: 'baselinePolicy and candidatePolicy are required' }, 400, req);
      return true;
    }
    try {
      const report = simulatePolicyImpact({
        baselinePolicy: body.baselinePolicy,
        candidatePolicy: body.candidatePolicy,
        traceEvents: Array.isArray(body.traceEvents) ? body.traceEvents : [],
        includeAttacks: body.includeAttacks !== false,
        failClosedOnRegression: Boolean(body.failClosedOnRegression),
      });
      sendJson(res, { ok: true, report }, 200, req);
    } catch (err) {
      if (err instanceof PolicySimulationError) {
        sendJson(res, { ok: false, code: err.code, error: err.message, details: err.details }, 403, req);
      } else {
        sendJson(res, { ok: false, error: (err as Error).message }, 400, req);
      }
    }
    return true;
  }

  if (path === '/api/ops/policy/route' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback policy routing request' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as {
      envelope?: ApprovalActionEnvelope;
      routingPolicy?: ApprovalRoutingPolicy;
    };
    if (!body?.envelope || !body?.routingPolicy) {
      sendJson(res, { ok: false, error: 'envelope and routingPolicy are required' }, 400, req);
      return true;
    }
    try {
      const decision = routeApprovalPolicy(body.envelope, body.routingPolicy);
      sendJson(res, { ok: true, decision }, 200, req);
    } catch (err) {
      if (err instanceof PolicySimulationError) {
        sendJson(res, { ok: false, code: err.code, error: err.message, details: err.details }, 403, req);
      } else {
        sendJson(res, { ok: false, error: (err as Error).message }, 400, req);
      }
    }
    return true;
  }

  if (path === '/api/ops/team/compose' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback team compose request' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as {
      goal?: string;
      maxAgents?: number;
      maxBudgetUsd?: number;
      maxBudgetMicroCcd?: string;
      riskOverride?: ApprovalRiskTier;
    };
    if (!body?.goal || typeof body.goal !== 'string' || !body.goal.trim()) {
      sendJson(res, { ok: false, error: 'goal is required' }, 400, req);
      return true;
    }
    try {
      const workspaceRoot = getActiveWorkspaceDir();
      const rosterReport = auditAgentRoster({ rootDir: workspaceRoot });
      const plan = composeTeamPlan({
        goal: body.goal,
        roster: rosterReport.agents,
        maxAgents: body.maxAgents,
        maxBudgetUsd: body.maxBudgetUsd,
        maxBudgetMicroCcd: body.maxBudgetMicroCcd,
        riskOverride: body.riskOverride,
      });
      // Planning is side-effect free. Include the same uncertainty signal exercised by the
      // blind suite. Neither the plan nor the recommendation grants execution authority.
      const dispatchAdvice = evaluateDispatchDecision(body.goal, rosterReport.agents);
      sendJson(res, { ok: true, plan, dispatchAdvice }, 200, req);
    } catch (err) {
      if (err instanceof TeamComposerError) {
        sendJson(res, { ok: false, code: err.code, error: err.message, details: err.details }, 403, req);
      } else {
        sendJson(res, { ok: false, error: (err as Error).message }, 400, req);
      }
    }
    return true;
  }

  if (path === '/api/ops/system-health' && method === 'GET') {
    const workspaceRoot = getActiveWorkspaceDir();
    const stateDir = join(workspaceRoot, '.agent-os');
    let sqliteWalBytes = 0;
    if (existsSync(stateDir)) {
      for (const entry of readdirSync(stateDir)) {
        if (entry.endsWith('-wal')) {
          try {
            sqliteWalBytes += statSync(join(stateDir, entry)).size;
          } catch {
            // ignore transient WAL rename
          }
        }
      }
    }
    const doctorPlan = runDoctorFix({ workspaceDir: workspaceRoot, apply: false });
    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
    sendJson(
      res,
      {
        ok: true,
        health: {
          nodeVersion: process.version,
          platform: process.platform,
          rssMb,
          uptimeSeconds: Math.floor(process.uptime()),
          sqliteWalBytes,
          pendingDoctorFixes: doctorPlan.actionsPlanned,
          lastCompactionAt: null,
          secretLeakGuard: 'zero-env-exposed',
        },
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/ops/policy/compile' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback policy compile request' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as { intentText?: string; baseline?: Partial<CompiledPolicyRuleSet> };
    const result = compileNaturalLanguagePolicy({
      intentText: String(body?.intentText ?? ''),
      baseline: body?.baseline,
    });
    sendJson(res, result, result.ok ? 200 : 403, req);
    return true;
  }

  if (path === '/api/ops/redteam/run' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback redteam arena request' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as { workspaceLabel?: string };
    const signer = getCockpitSigner();
    const arena = await runLiveRedTeamArena({
      workspaceLabel: String(body?.workspaceLabel ?? 'local-panel-workspace').slice(0, 80),
      signerPrivateKey: signer.privateKey,
      signerPublicKey: signer.publicKey,
    });
    sendJson(res, { ok: true, ...arena }, 200, req);
    return true;
  }

  if (path === '/api/ops/passport/inspect' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback passport inspect request' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as {
      passport?: AgentPassport;
      options?: VerifyAgentPassportOptions;
    };
    if (!body?.passport) {
      sendJson(res, { ok: false, error: 'passport payload is required' }, 400, req);
      return true;
    }
    const result = await verifyAgentPassport(body.passport, body.options ?? {});
    sendJson(res, { ok: result.valid, result }, result.valid ? 200 : 403, req);
    return true;
  }

  if (path === '/api/ops/rfq/preview' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback RFQ preview request' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as {
      rfqId?: string;
      buyerAgentDid?: string;
      buyerAccount?: string;
      taskSpecSha256?: string;
      verifierContractSha256?: string;
      maxBudgetAtomic?: string;
      sellerAgentDid?: string;
      sellerAccount?: string;
      priceAtomic?: string;
      slaSeconds?: number;
      nonce?: string;
    };
    const rfq = createGovernedRfq({
      rfqId: String(body?.rfqId ?? `rfq-${Date.now()}`),
      buyerAgentDid: String(body?.buyerAgentDid ?? 'did:ccd:mainnet:buyer-agent'),
      buyerAccount: String(body?.buyerAccount ?? '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW'),
      taskSpecSha256: String(body?.taskSpecSha256 ?? 'a'.repeat(64)),
      verifierContractSha256: String(body?.verifierContractSha256 ?? 'b'.repeat(64)),
      maxBudgetAtomic: String(body?.maxBudgetAtomic ?? '5000000'),
      assetKind: 'CCD',
      network: 'ccd:mainnet',
      minDeliveryScorePct: 95,
      expiresAtUnix: Math.floor(Date.now() / 1000) + 3600,
    });
    const commitmentSha256 = computeSealedQuoteCommitment({
      rfqId: rfq.rfqId,
      sellerAgentDid: String(body?.sellerAgentDid ?? 'did:ccd:mainnet:seller-agent'),
      sellerAccount: String(body?.sellerAccount ?? '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW'),
      priceAtomic: String(body?.priceAtomic ?? '4200000'),
      slaSeconds: Number(body?.slaSeconds ?? 120),
      nonce: String(body?.nonce ?? 'preview-nonce-01'),
    });
    sendJson(res, { ok: true, rfq, commitmentSha256 }, 200, req);
    return true;
  }

  if (path === '/api/ops/swarm/run' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback swarm run request' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as {
      sessionId?: string;
      goal?: string;
      rootHumanDid?: string;
      totalBudgetUsd?: number;
      nodes?: SwarmDagNodeSpec[];
      haltBeforeRun?: boolean;
    };
    const sessionId = String(body?.sessionId ?? `swarm-${Date.now()}`).slice(0, 64);
    const nodes: SwarmDagNodeSpec[] =
      Array.isArray(body?.nodes) && body.nodes.length > 0
        ? body.nodes
        : [
            { nodeId: 'plan', agentSlug: 'planning', taskPrompt: 'Scope task', dependsOn: [], allowedActions: ['repo.read'], maxSpendUsd: 0.5 },
            { nodeId: 'audit', agentSlug: 'security', taskPrompt: 'Audit result', dependsOn: ['plan'], allowedActions: ['repo.read', 'audit.verify'], maxSpendUsd: 0.5 },
          ];
    try {
      const signer = getCockpitSigner();
      const rt = new SwarmSessionRuntime({
        sessionId,
        goal: String(body?.goal ?? 'Governed swarm session'),
        rootHumanDid: String(body?.rootHumanDid ?? 'did:ccd:mainnet:panel-operator'),
        rootAllowedActions: ['repo.read', 'repo.write', 'audit.verify'],
        totalBudgetUsd: Number(body?.totalBudgetUsd ?? 5.0),
        nodes,
        killSwitch: new KillSwitchController(),
        signer: { id: 'panel-cockpit-ed25519', privateKey: signer.privateKey, publicKey: signer.publicKey },
      });
      activeSwarmSessions.set(sessionId, rt);
      if (body?.haltBeforeRun) {
        rt.halt('Operator pre-run emergency halt', 'panel-cockpit');
      }
      const checkpoint = await rt.run(async ({ node }) => ({
        summary: `Completed ${node.agentSlug} (${node.nodeId})`,
        actualSpendUsd: Math.min(0.1, node.maxSpendUsd),
        toolCalls: [`${node.agentSlug}.exec`],
        fileDiffDigests: [],
        passed: true,
      }));
      const bundle = rt.exportRunBundle();
      sendJson(res, { ok: true, checkpoint, bundle }, 200, req);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      sendJson(res, { ok: false, code, error: (err as Error).message }, 403, req);
    }
    return true;
  }

  if (path === '/api/ops/swarm/halt' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback swarm halt request' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as { sessionId?: string; reason?: string };
    const sid = String(body?.sessionId ?? '').trim();
    const reason = String(body?.reason ?? 'Operator kill-switch triggered from Panel');
    if (sid && activeSwarmSessions.has(sid)) {
      activeSwarmSessions.get(sid)!.halt(reason, 'panel-cockpit');
    } else {
      defaultOpsKillSwitch.activate({ scope: 'global', reason, activatedBy: 'panel-cockpit' });
    }
    sendJson(res, { ok: true, code: 'KILL_SWITCH_ACTIVE', sessionId: sid || 'global', reason }, 200, req);
    return true;
  }

  if (path === '/api/ops/browser/session/start' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback browser session request' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as { sessionId?: string; allowedOrigins?: string[] };
    const sid = String(body?.sessionId ?? `browser-${Date.now()}`).slice(0, 64);
    const allowedOrigins = Array.isArray(body?.allowedOrigins) ? body.allowedOrigins.map(String) : [];
    const sess = new BrowserTakeoverSession({ sessionId: sid, allowedOrigins });
    activeBrowserTakeoverSessions.set(sid, sess);
    sendJson(res, { ok: true, sessionId: sid, mode: sess.getMode(), allowedOrigins }, 200, req);
    return true;
  }

  if (path === '/api/ops/browser/session/takeover' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback browser takeover request' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as { sessionId?: string; operatorId?: string; reason?: string };
    const sess = activeBrowserTakeoverSessions.get(String(body?.sessionId ?? ''));
    if (!sess) {
      sendJson(res, { ok: false, error: 'Browser session not found' }, 404, req);
      return true;
    }
    const resMode = sess.requestHumanTakeover(String(body?.operatorId ?? 'panel-operator'), String(body?.reason ?? 'Operator takeover'));
    sendJson(res, resMode, 200, req);
    return true;
  }

  if (path === '/api/ops/browser/session/handback' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback browser handback request' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as { sessionId?: string; operatorId?: string; note?: string };
    const sess = activeBrowserTakeoverSessions.get(String(body?.sessionId ?? ''));
    if (!sess) {
      sendJson(res, { ok: false, error: 'Browser session not found' }, 404, req);
      return true;
    }
    const resMode = sess.handBackToAgent(String(body?.operatorId ?? 'panel-operator'), String(body?.note ?? 'Resumed'));
    sendJson(res, resMode, 200, req);
    return true;
  }

  if (path === '/api/ops/browser/session/record-step' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback browser record-step request' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as {
      sessionId?: string;
      actor?: 'human' | 'agent';
      action?: 'navigate' | 'click' | 'type' | 'select' | 'assert';
      url?: string;
      selector?: string;
      value?: string;
    };
    const sess = activeBrowserTakeoverSessions.get(String(body?.sessionId ?? ''));
    if (!sess) {
      sendJson(res, { ok: false, error: 'Browser session not found' }, 404, req);
      return true;
    }
    const stepRes = sess.recordStep({
      actor: body?.actor === 'agent' ? 'agent' : 'human',
      action: body?.action ?? 'click',
      url: String(body?.url ?? ''),
      selector: body?.selector,
      value: body?.value,
    });
    sendJson(res, stepRes, stepRes.ok ? 200 : 403, req);
    return true;
  }

  if (path === '/api/ops/browser/session/compile-skill' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden non-loopback browser compile-skill request' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as { sessionId?: string; title?: string; whenToUse?: string };
    const sess = activeBrowserTakeoverSessions.get(String(body?.sessionId ?? ''));
    if (!sess) {
      sendJson(res, { ok: false, error: 'Browser session not found' }, 404, req);
      return true;
    }
    const compiled = sess.compileRecordedSkill({
      title: String(body?.title ?? 'Recorded Browser Workflow'),
      whenToUse: String(body?.whenToUse ?? 'Execute demonstrated browser workflow with receipt gating.'),
    });
    sendJson(res, compiled, compiled.ok ? 200 : 403, req);
    return true;
  }

  return false;
}
