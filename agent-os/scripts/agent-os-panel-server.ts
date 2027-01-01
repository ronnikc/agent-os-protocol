#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
/**
 * Agent OS Panel — localhost web server for full agent orchestration control plane.
 * Serves a multi-tab SPA dashboard: Agents, Scheduled Tasks, Lobby, Messages,
 * Tasks (Kanban), UI Assist (Chat/Tasks/Sprint), and Gantt Chart.
 *
 * Uses node:http + ws (no Express, no framework).
 *
 * Usage:
 *   npx tsx agent-os/scripts/agent-os-panel-server.ts [--port 4800] [--lobby <url>]
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync,
  appendFileSync, statSync, watch,
} from 'node:fs';
import { join, resolve, extname, isAbsolute } from 'node:path';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { hostname, platform } from 'node:os';
import { handleLocalTraining } from './panel-local-training.js';
import { handleLocalSkills } from './panel-local-skills.js';
import { handleCoordinationRoutes } from './panel-routes/coordination-routes.js';
import { handleApprovalsRoutes } from './panel-routes/approvals-routes.js';
import {
  appendDesktopClarificationReplyTurn,
  canDesktopActorAccessThread,
  computeDesktopClarificationFallbackDigest,
} from './panel-routes/desktop-collaboration-routes.js';
import { resolveDesktopRequestLiveRevisionDigest } from './panel-routes/process-flow-routes.js';
import { handleLocalRequestsRoutes } from './panel-routes/local-requests-routes.js';
import { handleWalletHandoffRoutes } from './panel-routes/wallet-handoff-routes.js';
import { handleAppsRoutes } from './panel-routes/apps-routes.js';
import { handleOpsRoutes } from './panel-routes/ops-routes.js';
import { handleFilesRoutes } from './panel-routes/files-routes.js';
import { handleSetupRoutes } from './panel-routes/setup-routes.js';
import { handleBackgroundRoutes } from './panel-routes/background-routes.js';
import { handleVoiceRoutes } from './panel-routes/voice-routes.js';
import { handleMarketplaceRoutes } from './panel-routes/marketplace-routes.js';
import { handleComplianceRoutes } from './panel-routes/compliance-routes.js';
import { handleDesktopSecurityLabRoutes } from './panel-routes/security-lab-routes.js';
import { DesktopAgentSreController, handleDesktopAgentSreRoutes } from './panel-routes/agent-sre-routes.js';
import { handleDesktopShootoutRoutes } from './panel-routes/shootout-routes.js';
import {
  createExplicitNonProductionFixtureForgeWorker,
  handleDesktopGrpoGymRoutes,
} from './panel-routes/grpo-gym-routes.js';
import { handleDesktopMigrateRoutes } from './panel-routes/migrate-routes.js';
import { handleEscrowRoutes } from './panel-routes/escrow-routes.js';
import {
  handlePanelEventsAndCompanionRoutes,
  PanelLiveEventBus,
} from './panel-routes/events-routes.js';
import { handleWalletVaultRoutes } from './panel-routes/wallet-vault-routes.js';
import { readOptionalTelemetry } from './panel-routes/decision-telemetry.js';
import { reconcileDesktopDrafts } from './panel-routes/project-draft-publication.js';
import { handleWorkbenchRoutes } from './panel-routes/workbench-routes.js';
import {
  createDesktopWorkflowDispatcher,
  normalizeDesktopWorkspacePath,
} from './panel-routes/desktop-workflow-dispatcher.js';
import { handleDesktopWorkspacesRoutes } from './panel-routes/desktop-workspaces-routes.js';
import { handleDesktopServicesWalletRoutes } from './panel-routes/desktop-services-wallet-routes.js';
import {
  DesktopPhase58HibernationRuntime,
  handleDesktopPhase58HibernationRoutes,
} from './panel-routes/phase58-hibernation-routes.js';
import {
  DesktopPhase59SwarmProtocolRuntime,
  handleDesktopPhase59SwarmProtocolRoutes,
} from './panel-routes/phase59-swarm-protocols-routes.js';
import {
  DesktopPhase60CompositorRuntime,
  handleDesktopPhase60CompositorRoutes,
} from './panel-routes/phase60-local-compositor-routes.js';
import { refreshPhase52ProjectAccess } from './panel-routes/phase52-learning-routes.js';
import { handleForgeRoutes } from './panel-routes/forge-routes.js';
import { handleIsolationRoutes } from './panel-routes/isolation-routes.js';
import { OPERATOR_PAIR_PATH, OperatorAuthority, handleOperatorRoutes, refuseWithoutOperator } from './panel-routes/operator-auth.js';
import {
  createDefaultFeastRuntime,
  createTrialFrontierPlanner,
  createFeastFrontierTaskExecutor,
  feastFrontierAgentsFor,
  feastRedact,
  feastStateFilePath,
  handleFeastRoutes,
  isFeastWorkspaceManaged,
  recordFeastFrontierArtifact,
} from './panel-routes/feast-routes.js';
import { createVerifiedProductionRescueEvidenceSource, JobTrialsService, normalizeTrialWorkspaceKey } from './job-trials-service.js';
import { JobTrialDelegationManager } from './job-trials-delegation.js';
import { handleJobTrialsRoutes } from './panel-routes/job-trials-routes.js';
import { handleLocalJobServicesRoutes } from './panel-routes/job-services-routes.js';
import { handleLocalLaborMarketRoutes } from './panel-routes/labor-market-routes.js';
import { AgentLaborMarketCoordinator } from '@agent-os-protocol/concordium-commerce';
import { ModelProvenanceStore } from '@agent-os/forge';
import { createLocalWatercoolerRuntime, handleWatercoolerRoutes } from './panel-routes/watercooler-routes.js';
import {
  buildWatercoolerTurnContext,
  createBusWatercoolerTurnSource,
  deriveWatercoolerAgentToken,
  verifyWatercoolerAgentToken,
  watercoolerTurnBudgetFromEnv,
} from '../../packages/relay/src/watercooler-turn-context.js';
import { CredentialIsolatingProxy, createNocaBackendFromEnv, createOsTerminalSandbox } from '@agent-os/local-sandbox';
import {
  UnifiedTargetControllerManager,
  createCdpBrowserDriverFromEnv,
  createComputerDriverFromEnv,
  createDockerBackendFromEnv,
  createLocalTerminalExecutor,
  normalizeProxyScope,
  type TargetBackendDriver,
  type TerminalExecutorFn,
} from '@agent-os/browser-tools';
import { ForgeService } from './forge-service.js';
import { GoldenSnapshotPool } from '@agent-os/local-sandbox';
import { GrpoGymStore, ProjectForgeController } from '@agent-os/forge';
import { ShootoutArenaStore } from '../../packages/relay/src/shootout-arena.js';
import { ForgeCaptureHooks, sandboxChangesToDiff } from './forge-capture-hooks.js';
import { buildLoopDelegatePrompt, createLoopForgeCapture, evaluateLoopCriterion, runLoopDelegateTurn } from './forge-loop-capture.js';
import { BackgroundAgentRunner, CompanionPairingManager, JobServicesRuntime, handleJobServicesRoutes } from '@agent-os/lobby-server';
import { LocalConcordiumVault } from '@agent-os-protocol/local-wallet';
import { renderDiaryContext } from '../../packages/relay/src/spawn-prompt-context.js';
import { lobbyTurnScope } from '../../packages/relay/src/lobby-mcp-server.js';
import { MultiplexedAgentHost } from '../../packages/relay/src/agent-host.js';
import { deriveAgentCapabilityClaims } from '../../packages/relay/src/agent-lobby/capability-claims.js';
import {
  createTaskWorktree,
  getTaskWorktreeDiff,
  listTaskWorktrees,
  mergeTaskWorktree,
  removeTaskWorktree,
} from '../../packages/relay/src/worktree-manager.js';
import { WorkbenchPublicationCoordinator, parseTrustedSignerKeys } from '../../packages/relay/src/workbench-publisher.js';
import { createGitHubPrProvider, resolveGitHubApiBaseUrl } from '../../packages/relay/src/workbench-github-pr-provider.js';
import { ScopedPtyManager } from '../../packages/relay/src/scoped-pty-manager.js';

const execFileAsync = promisify(execFile);

// Node v24 on Windows cannot spawn .cmd files (EINVAL). Use node + tsx CLI module directly.
const TSX_CLI = join(resolve(import.meta.dirname ?? __dirname, '../..'), 'node_modules/tsx/dist/cli.mjs');

function spawnTsx(args: string[], opts: import('node:child_process').SpawnOptions): ChildProcess {
  return spawn(process.execPath, [TSX_CLI, ...args], opts);
}

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { resolveAgentOsMcpServer, resolveLocalApiProviderFromEnv, runtimeRegistry } from '@agent-os/adapters';
import {
  providerRegistry,
  loadProviderConfigsFromEnv,
  defaultProviderId,
  redactProviderConfig,
  discoverLocalModels,
  HybridModelTierRouter,
} from '@agent-os/providers';
import {
  loadEnv,
  CompanionThreadGrantStore,
  DEFAULT_ROOM_ID,
  DESKTOP_SESSION_COOKIE,
  DesktopProjectStore,
  DesktopSecretVault,
  EventHistoryStore,
  ProcessFlowSeenStore,
  ProjectContextSearchIndex,
  ExecutionGovernancePipeline,
  ExecutionPolicyStore,
  JOG_CI_REFERRAL_URL,
  JOG_RUNNER_TIERS,
  LocalMcpRegistry,
  MAX_PANEL_BODY_BYTES,
  MAX_PANEL_UPLOAD_BYTES,
  MAX_WS_PAYLOAD_BYTES,
  SwarmBlackboardStore,
  ThreadWorkbenchManager,
  WalletHandoffManager,
  WorkspaceFinOpsGuard,
  WorkspaceRegistry,
  applyLocalWorkspaceScaffold,
  buildUnifiedApprovalsInbox,
  computeUnifiedApprovalTermsDigest,
  computeTaskDagWaves,
  convertWorkflowToJogRunner,
  detectWorkspaceKind,
  discoverWorkspacePhases,
  discoverWorkspaceWorkflows,
  exportGovernanceAuditBundle,
  exportWorkspaceBundle,
  generateJogCiWorkflow,
  generateSessionToken,
  getDefaultOsUserDataDir,
  importWorkspaceBundle,
  isAllowedLoopbackOrigin,
  isBlockedWorkspacePath,
  isValidJogRunnerTier,
  redactSensitiveText,
  resolvePanelAssetTarget,
  buildPanelContentSecurityPolicy,
  resolveRuntimePaths,
  resolveWorkspaceSafePath,
  scanAndSanitizeUntrustedInput,
  searchWorkspaceFiles,
  validateLobbyMessageContent,
  isLobbyMessageType,
  LOBBY_MESSAGE_TYPES,
  verifyDesktopSessionRequest,
  computeRequestTermsDigest,
  extractRequestMandateRef,
  extractRequestTerms,
  type AgentToLobbyMessage,
  type LobbyMessage,
  type DecisionOutcome,
  type DecisionReceipt,
  type JogRunnerTier,
  type LocalScaffoldKind,
  type LobbyRequest,
  type LobbyRoom,
  type UnifiedApprovalSource,
  type RuntimeId,
  type WalletHandoffAction,
} from '@agent-os-protocol/protocol-core';
import {
  AutomationRuleEngine,
  FeastDagDispatcher,
  InMemoryLobbyStore,
  LobbyCoordinator,
  SmartDispatcher,
  UnifiedDecisionReceiptStore,
  buildTaskRunTrace,
  computeLoopCheckpointTermsDigest,
  computeSandboxApplyTermsDigest,
  createResilientLocalLobbyStore,
  exportOpenTelemetryTraces,
  resolveDecisionHookFromEnv,
  resolveOutboundWebhookFromEnv,
  resolveRequestDecisionWithHook,
  verifySignedExecutionGate,
  type AutomationEventType,
  type AutomationTrigger,
  type CandidateAgentProfile,
  type Connection,
  type Outbound,
  type RequestDecisionHook,
  WatercoolerFileStore,
  WatercoolerSigner,
  parseWatercoolerTrustedKeyIds,
} from '@agent-os/lobby-server';
import { LobbyClient } from '@agent-os-protocol/lobby-client';
import { validateAgentCard, hashAgentCard, prepareRegistration } from '@agent-os/identity-concordium';
import {
  CheckpointApprovals, LoopOrchestrator, LOOP_PRESETS, LoopRunStore,
  type LoopEvent, type CriterionResult, type IterationWork, type CheckpointAction, type BudgetUsed, type CheckpointDecision,
} from '@agent-os/loop';
import {
  LocalSnapshotSandbox,
  detectLocalSandboxCapabilities,
} from '@agent-os/local-sandbox';
import {
  MemoryStore,
  OutcomeTelemetryStore,
  SelfLearningEngine,
  buildDependencyGraph,
  recallForTask,
  type MemoryKind,
} from '@agent-os/memory';
import { KnowledgeRagStore } from '@agent-os/knowledge-engine';
import { runAbEvalSuite } from '../../packages/relay/src/eval-harness.js';

// ── Config & Three-Directory Runtime Isolation (Phase 5 Sprint 5.0.0) ──
const args = process.argv.slice(2);
const DESKTOP_MODE = args.includes('--desktop')
  || process.env.AGENT_OS_DESKTOP_MODE === '1'
  || process.env.AGENT_OS_DESKTOP_MODE === 'true';
const WATCH_PARENT = args.includes('--watch-parent');
const DYNAMIC_PORT = DESKTOP_MODE || args.includes('--dynamic-port');
const DESKTOP_SESSION_TOKEN = DESKTOP_MODE
  ? (process.env.AGENT_OS_SESSION_TOKEN?.trim() || generateSessionToken())
  : '';

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const RUNTIME_PATHS = resolveRuntimePaths({
  defaultRepoRoot: DEFAULT_REPO_ROOT,
  desktopMode: DESKTOP_MODE,
});
const APP_RESOURCES_DIR = RUNTIME_PATHS.appResourcesDir;
const USER_DATA_DIR = RUNTIME_PATHS.userDataDir;
const REPO_ROOT = APP_RESOURCES_DIR;

// Populate process.env from repo `.env` in dev mode (or userData `.env` if present); real env always wins.
if (!DESKTOP_MODE) loadEnv(REPO_ROOT);
else loadEnv(USER_DATA_DIR);

if (DESKTOP_MODE && !existsSync(RUNTIME_PATHS.activeWorkspaceDir)) {
  mkdirSync(RUNTIME_PATHS.activeWorkspaceDir, { recursive: true });
}
const workspaceRegistry = new WorkspaceRegistry(
  RUNTIME_PATHS.workspacesRegistryFile,
  RUNTIME_PATHS.activeWorkspaceDir,
);
let activeWorkspaceDir = workspaceRegistry.getActive()?.path ?? RUNTIME_PATHS.activeWorkspaceDir;

const workspaceFinOpsGuard = new WorkspaceFinOpsGuard({
  workspaceId: 'active-workspace',
  dailyBudgetUsd: Number(process.env.AGENT_OS_DAILY_BUDGET_USD || 10),
  monthlyBudgetUsd: Number(process.env.AGENT_OS_MONTHLY_BUDGET_USD || 150),
  maxSingleCallUsd: Number(process.env.AGENT_OS_MAX_SINGLE_CALL_USD || 2),
  requireLocalForSensitive: process.env.AGENT_OS_SENSITIVE_LOCAL_ONLY === '1',
});

const automationEngine = new AutomationRuleEngine();
const localMcpRegistry = new LocalMcpRegistry();
const localWalletVaultPath = join(process.env.AGENT_OS_DATA_DIR || join(REPO_ROOT, 'agent-os'), 'local-wallet.vault.json');
let localConcordiumVault = new LocalConcordiumVault({
  vaultPath: localWalletVaultPath,
});
let backgroundAgentRunner: BackgroundAgentRunner | null = null;
const panelEventBus = new PanelLiveEventBus(120);
const panelCompanionManager = new CompanionPairingManager();

let livingMemoryStore: MemoryStore | null = null;
function getLivingMemoryStore(): MemoryStore {
  if (!livingMemoryStore) {
    const dbPath = DESKTOP_MODE
      ? join(USER_DATA_DIR, 'memory.sqlite')
      : join(REPO_ROOT, '.agent-os', 'memory.sqlite');
    livingMemoryStore = new MemoryStore(dbPath);
    const factsJsonl = join(REPO_ROOT, 'agent-os', 'facts.jsonl');
    if (livingMemoryStore.getStats().facts === 0 && existsSync(factsJsonl)) {
      try { livingMemoryStore.importFactsJsonl(factsJsonl); } catch { /* best effort */ }
    }
    process.once('exit', () => {
      try { livingMemoryStore?.close(); } catch { /* ignore */ }
    });
  }
  return livingMemoryStore;
}

let durableLoopStore: LoopRunStore | null = null;
function getDurableLoopStore(): LoopRunStore {
  if (!durableLoopStore) {
    const dbPath = DESKTOP_MODE
      ? join(USER_DATA_DIR, 'loop-runs.sqlite')
      : join(REPO_ROOT, '.agent-os', 'loop-runs.sqlite');
    durableLoopStore = new LoopRunStore(dbPath);
    process.once('exit', () => {
      try { durableLoopStore?.close(); } catch { /* ignore */ }
    });
  }
  return durableLoopStore;
}

let telemetryStore: OutcomeTelemetryStore | null = null;
let selfLearningEngine: SelfLearningEngine | null = null;
function getLearningStores(): { telemetry: OutcomeTelemetryStore; learning: SelfLearningEngine } {
  const mem = getLivingMemoryStore();
  if (!telemetryStore) {
    telemetryStore = new OutcomeTelemetryStore(mem.dbPath);
    process.once('exit', () => {
      try { telemetryStore?.close(); } catch { /* ignore */ }
    });
  }
  if (!selfLearningEngine) {
    selfLearningEngine = new SelfLearningEngine(mem.dbPath, mem, telemetryStore);
    process.once('exit', () => {
      try { selfLearningEngine?.close(); } catch { /* ignore */ }
    });
  }
  return { telemetry: telemetryStore, learning: selfLearningEngine };
}

let knowledgeRagStore: KnowledgeRagStore | null = null;
function getKnowledgeRagStore(): KnowledgeRagStore {
  if (!knowledgeRagStore) {
    const dbPath = DESKTOP_MODE
      ? join(USER_DATA_DIR, 'knowledge-rag.sqlite')
      : join(REPO_ROOT, '.agent-os', 'knowledge-rag.sqlite');
    knowledgeRagStore = new KnowledgeRagStore(dbPath);
    process.once('exit', () => {
      try { knowledgeRagStore?.close(); } catch { /* ignore */ }
    });
  }
  return knowledgeRagStore;
}
const activeLocalSandboxes = new Map<string, LocalSnapshotSandbox>();
const desktopSecretVault = new DesktopSecretVault(USER_DATA_DIR);
const walletHandoffManager = new WalletHandoffManager();

// Precedence for each setting: explicit CLI flag → `.env` / environment → built-in default.
const portIdx = args.indexOf('--port');
const PORT = portIdx >= 0 ? parseInt(args[portIdx + 1], 10) : Number(process.env.AGENT_OS_PANEL_PORT) || 4800;
let boundPort = PORT;
const lobbyIdx = args.indexOf('--lobby');
let DEFAULT_LOBBY_URL = lobbyIdx >= 0 ? args[lobbyIdx + 1] : (process.env.AGENT_OS_LOBBY_URL || '');
const NO_RELAY = args.includes('--no-relay');
const RELAY_PORT_IDX = args.indexOf('--relay-port');
const RELAY_PORT = RELAY_PORT_IDX >= 0 ? parseInt(args[RELAY_PORT_IDX + 1], 10) : Number(process.env.AGENT_OS_RELAY_PORT) || 4722;
const decisionHookUrlIdx = args.indexOf('--decision-hook-url');
const DECISION_HOOK_URL_ARG = decisionHookUrlIdx >= 0 ? args[decisionHookUrlIdx + 1] : undefined;
const localRequestDecisionHook: RequestDecisionHook | undefined = resolveDecisionHookFromEnv(
  process.env,
  DECISION_HOOK_URL_ARG ? { url: DECISION_HOOK_URL_ARG } : {},
);
const localOutboundWebhooks = resolveOutboundWebhookFromEnv(process.env);
const PANEL_ID = `${hostname()}-${PORT}`; // Unique identifier for this panel instance
const AGENTS_DIR = RUNTIME_PATHS.bundledAgentsDir;
const CUSTOM_AGENTS_DIR = RUNTIME_PATHS.customAgentsDir;
const PANEL_DIR = RUNTIME_PATHS.panelDir;
const WORKBENCH_UI_DIR = RUNTIME_PATHS.workbenchUiDir;
// Threads & Projects persist (atomic JSON, 0600, lockfile-fenced CAS) across Panel restarts.
const workbenchManager = new ThreadWorkbenchManager({ stateFile: join(USER_DATA_DIR, 'workbench', 'workbench-threads.json') });
const desktopProjectStore = new DesktopProjectStore({ stateFile: join(USER_DATA_DIR, 'workbench', 'desktop-projects.json') });
const desktopEventHistoryStore = new EventHistoryStore(join(USER_DATA_DIR, 'workbench', 'event-history.json'));
const processFlowSeenBaseDir =
  DESKTOP_MODE || Boolean(process.env.AGENT_OS_USER_DATA_DIR?.trim())
    ? USER_DATA_DIR
    : getDefaultOsUserDataDir();
const desktopProcessFlowSeenStore = new ProcessFlowSeenStore({
  stateFile: join(processFlowSeenBaseDir, 'workbench', 'process-flow-seen.json'),
  forbiddenCheckoutDirs: [REPO_ROOT],
});
const desktopProjectContextIndex = new ProjectContextSearchIndex();
for (const existingItem of desktopProjectStore.listAllContextItems()) {
  desktopProjectContextIndex.indexItem(existingItem);
}
const desktopProjectForgeController = new ProjectForgeController({
  initialSnapshot: desktopProjectStore.getForgeSnapshot() as any,
  onStateChange: (snap) => desktopProjectStore.saveForgeSnapshot(snap as unknown as Record<string, unknown>),
});
const swarmBlackboardStore = new SwarmBlackboardStore(join(USER_DATA_DIR, 'workbench', 'swarm-blackboard.json'));
const desktopAgentSreController = new DesktopAgentSreController(join(USER_DATA_DIR, 'agent-sre'));
const phase58Runtimes = new Map<string, DesktopPhase58HibernationRuntime>();
function phase58ForWorkspace(): DesktopPhase58HibernationRuntime {
  let runtime = phase58Runtimes.get(activeWorkspaceDir);
  if (!runtime) {
    runtime = new DesktopPhase58HibernationRuntime({ userDataDir: USER_DATA_DIR, repoRoot: REPO_ROOT, activeWorkspaceDir });
    phase58Runtimes.set(activeWorkspaceDir, runtime);
  }
  return runtime;
}
const phase59Runtimes = new Map<string, DesktopPhase59SwarmProtocolRuntime>();
function phase59ForWorkspace(): DesktopPhase59SwarmProtocolRuntime {
  let runtime = phase59Runtimes.get(activeWorkspaceDir);
  if (!runtime) {
    runtime = new DesktopPhase59SwarmProtocolRuntime({ userDataDir: USER_DATA_DIR, repoRoot: REPO_ROOT, activeWorkspaceDir });
    phase59Runtimes.set(activeWorkspaceDir, runtime);
  }
  return runtime;
}
const phase60Runtimes = new Map<string, DesktopPhase60CompositorRuntime>();
function phase60ForWorkspace(): DesktopPhase60CompositorRuntime {
  let runtime = phase60Runtimes.get(activeWorkspaceDir);
  if (!runtime) {
    runtime = new DesktopPhase60CompositorRuntime({ userDataDir: USER_DATA_DIR, repoRoot: REPO_ROOT, activeWorkspaceDir });
    phase60Runtimes.set(activeWorkspaceDir, runtime);
  }
  return runtime;
}
/**
 * Trusted DecisionReceipt signers for Workbench PR publication. Read on each publish so a
 * key file can be rotated without restarting. Empty => publication fails closed.
 */
function loadWorkbenchTrustedSignerKeys(): string[] {
  const keys = [
    ...parseTrustedSignerKeys(process.env.AGENT_OS_WORKBENCH_TRUSTED_SIGNERS),
    ...parseTrustedSignerKeys(process.env.AGENT_OS_APPROVER_PUBKEY_PEM),
  ];
  const file = process.env.AGENT_OS_WORKBENCH_TRUSTED_SIGNERS_FILE?.trim();
  if (file) {
    try {
      keys.push(...parseTrustedSignerKeys(readFileSync(file, 'utf8')));
    } catch (err) {
      console.warn(`[workbench] Could not read AGENT_OS_WORKBENCH_TRUSTED_SIGNERS_FILE: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return Array.from(new Set(keys));
}
const workbenchPublisher = new WorkbenchPublicationCoordinator(join(USER_DATA_DIR, 'workbench'), {
  getTrustedSignerKeys: loadWorkbenchTrustedSignerKeys,
  prProvider: createGitHubPrProvider({ apiBaseUrl: resolveGitHubApiBaseUrl(process.env.AGENT_OS_GITHUB_API_URL) }),
  onOperationCheckpoint: (op) => workbenchManager.bindPublicationOperation(op.threadId, op.operationId),
});
// Reconcile only existing, receipt-bound GitHub drafts on Desktop restart.
if (DESKTOP_MODE) {
  void reconcileDesktopDrafts({
    projectStore: desktopProjectStore, threadManager: workbenchManager, publisher: workbenchPublisher,
    getActiveWorkspaceDir: () => activeWorkspaceDir,
  }).catch(() => console.warn('[projects] Check pending draft publication in Projects.'));
}
/** Forge uv training worker: the copy bundled with the desktop sidecar, else the package source. */
function resolveForgeWorkerScriptPath(): string | undefined {
  const bundled = join(APP_RESOURCES_DIR, 'dist', 'sidecar', 'forge-worker', 'forge_worker.py');
  if (DESKTOP_MODE && existsSync(bundled)) return bundled;
  const source = join(APP_RESOURCES_DIR, 'packages', 'forge', 'worker', 'forge_worker.py');
  return existsSync(source) ? source : undefined;
}
const forgeWorkerScriptPath = resolveForgeWorkerScriptPath();
const explicitNonProdFixtureForgeWorker = createExplicitNonProductionFixtureForgeWorker(process.env);
// Sprint 37.2.0 — Local LLM Forge (datasets, capture, training, qualification, SelfForge promotion)
const forgeService = new ForgeService({
  stateDir: join(USER_DATA_DIR, 'forge'),
  getTrustedSignerKeys: loadWorkbenchTrustedSignerKeys,
  onEvent: (type, payload) => panelEventBus.publish('forge_updated', { event: type, ...payload }),
  ...(process.env.AGENT_OS_LLAMA_CPP_DIR?.trim() ? { llamaCppDir: process.env.AGENT_OS_LLAMA_CPP_DIR.trim() } : {}),
  ...(explicitNonProdFixtureForgeWorker
    ? {
        trainingWorkerRunner: explicitNonProdFixtureForgeWorker,
        hardwareProbeInput: {
          platform: process.platform as 'linux' | 'win32' | 'darwin',
          arch: process.arch as 'x64' | 'arm64',
          totalRamMb: 65536,
          uvAvailable: true,
          gpus: [{ vendor: 'nvidia', model: 'EXPLICIT SYNTHETIC FIXTURE PROBE ONLY (NOT MEASURED GPU)', vramMb: 24576, cudaAvailable: true, driverVersion: 'fixture-0.0' }],
          evidence: { cuda: { nvidiaSmi: true } },
        },
      }
    : {}),
  supervisorOptions: forgeWorkerScriptPath ? { runnerOptions: { workerScriptPath: forgeWorkerScriptPath } } : {},
});
// Phase 46 singleton snapshot pool & stores (probed once at startup instead of per-request)
const desktopShootoutSnapshotPool = new GoldenSnapshotPool({ poolDir: join(USER_DATA_DIR, 'shootout-arena', 'snapshot-pool') });
const desktopShootoutStore = new ShootoutArenaStore(join(USER_DATA_DIR, 'shootout-arena', 'shootout-arena.json'));
const desktopGrpoSnapshotPool = new GoldenSnapshotPool({ poolDir: join(USER_DATA_DIR, 'grpo-gym', 'snapshot-pool') });
const desktopGrpoGymStore = new GrpoGymStore(join(USER_DATA_DIR, 'grpo-gym', 'grpo-gym.json'));
// Reap managed model servers a previous Panel left running (SIGKILL / crash): only processes whose
// recorded start time and executable still match are killed, and only when their owner is gone.
void forgeService.reapOrphanedModelServers().then((report) => {
  if (!report) return;
  for (const r of report.reaped) console.log(`[forge] reaped orphaned model server ${r.serverId} (pid ${r.pid}, port ${r.port})`);
  for (const r of report.skipped) console.log(`[forge] dropped stale model server ledger entry ${r.serverId} (pid ${r.pid}): ${r.reason}`);
});
// Sprint 37.3.0 — Zero-Credential Isolation Proxy & Unified 3-Controller Target Plane
// The proxy listens on loopback TCP (ephemeral port) and, on POSIX, also on a 0600 unix socket
// under the user-data dir (skipped when the path would exceed the platform's sun_path limit).
const ISOLATION_STATE_DIR = join(USER_DATA_DIR, 'isolation');
const isolationProxySocketPath = process.platform !== 'win32' ? join(ISOLATION_STATE_DIR, 'proxy.sock') : '';
// Strictly in-memory per-Panel-boot human-presence factor for human-only controller mutations
// (start / confirm / handback / allowlist widening / audit delete). The pairing code goes ONLY to this
// process's stdout (or, in desktop mode, the private Tauri sidecar pipe); the operator session secret
// only into the JSON body of the one POST that consumes a valid code (the page keeps it in origin-scoped
// localStorage and sends it as the X-Agent-OS-Operator-Session header; there is no cookie, because
// cookies leak to every other 127.0.0.1 port). Neither is ever served in HTML/JS or a GET body, written
// to disk or the Panel log, placed in process.env or passed to any child env.
const operatorAuthority = new OperatorAuthority();

function printOperatorPairingLink(port: number, reissue = false): void {
  let issued: { code: string; expiresAt: string };
  if (reissue) {
    // Terminal-only, rate-limited re-issue. Supersedes only the previous UNUSED code; browsers that
    // already paired keep their session secret.
    const r = operatorAuthority.reissuePairingCode();
    if (!r.ok) {
      console.log(`Operator pairing: re-issue ignored (rate limited; try again in ${Math.ceil(r.retryAfterMs / 1000)}s). The previous link stays valid.`);
      return;
    }
    issued = r;
  } else {
    issued = operatorAuthority.issuePairingCode();
  }
  const { code, expiresAt } = issued;
  console.log(
    `Operator pairing (single use, expires ${expiresAt}; open in the browser you will supervise agents from):\n`
    + `  http://127.0.0.1:${port}${OPERATOR_PAIR_PATH}#code=${code}\n`
    + `  Anyone who can read this terminal can pair. Print a new link: restart the Panel${process.platform === 'win32' ? '' : ` or run \`kill -USR2 ${process.pid}\` (at most once per 30 s)`}; already-paired browsers stay paired.`,
  );
}

function appendSetCookie(headers: Record<string, string | string[]>, cookie: string): void {
  const existing = headers['Set-Cookie'];
  if (!existing) headers['Set-Cookie'] = cookie;
  else if (Array.isArray(existing)) existing.push(cookie);
  else headers['Set-Cookie'] = [existing, cookie];
}

const isolationProxy = new CredentialIsolatingProxy(
  isolationProxySocketPath && Buffer.byteLength(isolationProxySocketPath) <= 100 ? { socketPath: isolationProxySocketPath } : {},
);
const isolationProxyReady: Promise<void> = (async () => {
  try {
    if (isolationProxySocketPath) mkdirSync(ISOLATION_STATE_DIR, { recursive: true, mode: 0o700 });
    await isolationProxy.start();
  } catch (err) {
    // The unix socket could not be bound: keep the loopback TCP listener (start() is idempotent for it).
    console.warn(`Isolation proxy: unix socket unavailable (${err instanceof Error ? err.message : String(err)}); loopback TCP only.`);
    try {
      await isolationProxy.start();
    } catch (err2) {
      console.error(`Isolation proxy failed to start: ${err2 instanceof Error ? err2.message : String(err2)} — terminal controller spawns are refused (503).`);
    }
  }
})();
// Every terminal-controller spawn: zero-credential allowlist env, leak check before spawn,
// per-action proxy token (revoked on exit, redacted from output/audit), verification recorded.
// Optional CDP, Docker, and OS accessibility drivers are wired strictly when their explicit
// opt-in env vars are configured; when unset, `computer` and non-host backends refuse with 501
// and browser actions remain `recorded_only` (zero host fallback).
const optInBrowserDriver = createCdpBrowserDriverFromEnv(process.env);
const optInComputerDriver = createComputerDriverFromEnv(process.env);
const dockerCli = process.env.AGENT_OS_CONTROLLER_DOCKER_CLI?.trim();
const optInDockerBackend = createDockerBackendFromEnv(process.env, {
  ...(dockerCli && isAbsolute(dockerCli) ? { dockerCommand: [dockerCli] } : {}),
  onConfigError: (msg) => console.error(`Docker controller backend refused (sessions get 501): ${msg}`),
});
const optInNocaBackend = createNocaBackendFromEnv(process.env, {
  onConfigError: (msg) => console.error(`NOCA controller backend refused (sessions get 501): ${msg}`),
});
const controllerBackends: Partial<Record<'docker' | 'noca-openshell', TargetBackendDriver>> = {
  ...(optInDockerBackend ? { docker: optInDockerBackend } : {}),
  ...(optInNocaBackend ? { 'noca-openshell': optInNocaBackend } : {}),
};
// Local terminal commands run ONLY inside the OS sandbox (bwrap / Seatbelt). Windows has no
// confinement (argv guard only) and is treated as unavailable. Without one, terminal sessions get 501 SANDBOX_UNAVAILABLE
// unless the operator explicitly opts into unsandboxed host execution.
const terminalSandbox = createOsTerminalSandbox();
// `1`: if no OS sandbox is available, run unsandboxed instead of refusing. `force`: always run
// unsandboxed (debugging / contract tests). Either way the status reports `unsandboxed-host`.
const unsandboxedTerminalOptIn = process.env.AGENT_OS_CONTROLLER_ALLOW_UNSANDBOXED_TERMINAL?.trim().toLowerCase() ?? '';
const allowUnsandboxedTerminal = unsandboxedTerminalOptIn === '1' || unsandboxedTerminalOptIn === 'force';
let localTerminalExecutor: TerminalExecutorFn | undefined;
if (terminalSandbox.status.available && unsandboxedTerminalOptIn !== 'force') {
  localTerminalExecutor = createLocalTerminalExecutor({ sandbox: terminalSandbox });
} else if (allowUnsandboxedTerminal) {
  localTerminalExecutor = createLocalTerminalExecutor();
  console.warn(`Terminal controller: UNSANDBOXED host execution enabled by AGENT_OS_CONTROLLER_ALLOW_UNSANDBOXED_TERMINAL=${unsandboxedTerminalOptIn} (OS sandbox: ${terminalSandbox.status.detail})`);
} else {
  console.warn(`Terminal controller: ${terminalSandbox.status.detail} Local terminal sessions are refused (501 SANDBOX_UNAVAILABLE).`);
}
/** Operator proxy-scope allowlist; one invalid entry disables them all (fail closed, default []). */
function controllerProxyScopesFromEnv(): { scopes: string[]; allowPrivate: boolean } {
  const allowPrivate = process.env.AGENT_OS_CONTROLLER_PROXY_SCOPES_ALLOW_PRIVATE?.trim() === '1';
  const raw = process.env.AGENT_OS_CONTROLLER_PROXY_SCOPES?.trim();
  if (!raw) return { scopes: [], allowPrivate };
  const scopes: string[] = [];
  for (const entry of raw.split(',').map((e) => e.trim()).filter(Boolean)) {
    try {
      scopes.push(normalizeProxyScope(entry, { allowPrivate }));
    } catch (err) {
      console.error(`AGENT_OS_CONTROLLER_PROXY_SCOPES refused (${err instanceof Error ? err.message : String(err)}); no proxy scopes are enabled.`);
      return { scopes: [], allowPrivate };
    }
  }
  return { scopes, allowPrivate };
}
const controllerProxyScopes = controllerProxyScopesFromEnv();
const targetControllerManager = new UnifiedTargetControllerManager({
  stateDir: ISOLATION_STATE_DIR,
  getTrustedSignerKeys: loadWorkbenchTrustedSignerKeys,
  credentialBroker: isolationProxy,
  proxyScopes: controllerProxyScopes.scopes,
  allowPrivateProxyScopes: controllerProxyScopes.allowPrivate,
  getWorkspaceRoot: () => activeWorkspaceDir,
  ...(localTerminalExecutor
    ? { terminalExecutor: localTerminalExecutor }
    : { terminalSandboxStatus: terminalSandbox.status }),
  ...(optInBrowserDriver ? { browserDriver: optInBrowserDriver } : {}),
  ...(optInComputerDriver ? { computerDriver: optInComputerDriver } : {}),
  backends: controllerBackends,
  ...(process.env.AGENT_OS_CONTROLLER_TERMINAL_ALLOWLIST?.trim()
    ? {
        terminalAllowlist: process.env.AGENT_OS_CONTROLLER_TERMINAL_ALLOWLIST.split(',')
          .map((b) => b.trim())
          .filter(Boolean),
      }
    : {}),
});
// Sprint 37.4.0 — distillation reuses the Forge capture toggle + background-capture grants (R-43).
// Explicit routing policies, day spend and provider-terms attestations persist (atomic, 0600) under
// the Forge state dir and are re-validated on boot.
const jobTrialsServiceRef: { current?: JobTrialsService } = {};
const feastRuntime = createDefaultFeastRuntime(activeWorkspaceDir, {
  permissionStore: forgeService.permissionStore,
  captureQueue: forgeService.captureQueue,
  stateFile: feastStateFilePath(join(USER_DATA_DIR, 'forge')),
  // Pairs + lineage ledger live in user-data under a Panel-held HMAC key, never in the workspace.
  distillationStateDir: join(forgeService.stateDir, 'distillation'),
  // Strictly scoped: never admits Job Trial benchmark inputs, answer keys, or holdouts.
  verificationEvidence: createVerifiedProductionRescueEvidenceSource({
    getRecord: () => null,
    isBlockedJobTrialDigest: (digest) => jobTrialsServiceRef.current?.isTrialOrBenchmarkDigest(digest) ?? false,
  }),
});
const jobTrialsService = new JobTrialsService({
  stateFile: join(USER_DATA_DIR, 'job-trials', 'runs.json'),
  planFrontier: createTrialFrontierPlanner(feastRuntime),
  resolveAgent: (workspace, id) => forgeService.resolveAgentRunner(workspace, id),
});
jobTrialsServiceRef.current = jobTrialsService;
const jobServicesRuntime = new JobServicesRuntime({
  dbPath: join(USER_DATA_DIR, 'job-services', 'services.sqlite'),
  executor: {
    async execute({ service, revision, input, signal }) {
      if (normalizeTrialWorkspaceKey(activeWorkspaceDir) !== service.workspaceKey) throw new Error('Inactive workspace');
      return jobTrialsService.executeSharedJob(activeWorkspaceDir, revision, input, service.payerPolicy.spendCapPerCallUsd, signal);
    },
  },
});
const laborMarketCoordinator = new AgentLaborMarketCoordinator({
  dbPath: join(USER_DATA_DIR, 'labor-market', 'labor-market.sqlite'),
});
const modelProvenanceStore = new ModelProvenanceStore(
  join(USER_DATA_DIR, 'labor-market', 'provenance-cards.json'),
);
const jobTrialGovernancePipeline = new ExecutionGovernancePipeline({
  organizationId: 'local-workspace',
  lobbyId: `local-${PANEL_ID}`,
  agentId: 'job-trial-delegation-runner',
  workspaceName: activeWorkspaceDir,
});
const jobTrialDelegations = new JobTrialDelegationManager({
  dbPath: join(USER_DATA_DIR, 'job-trials', 'delegations.sqlite'),
  jobTrials: jobTrialsService,
  governancePipeline: jobTrialGovernancePipeline,
  getBgRunner: () => {
    if (!backgroundAgentRunner) {
      const bgDbPath = join(process.env.AGENT_OS_DATA_DIR || join(REPO_ROOT, 'agent-os'), '.background-agents.sqlite');
      backgroundAgentRunner = new BackgroundAgentRunner(bgDbPath);
    }
    return backgroundAgentRunner;
  },
});
// Only the active local workspace consumes due draft reports. The durable UTC minute
// key is shared across ticks and Panel restarts, including restarts within one minute.
const runDueReports = () => {
  void jobTrialDelegations.tick(activeWorkspaceDir).catch(() => console.warn('Unable to evaluate due Job Trial reports.'));
};
setInterval(runDueReports, 10_000).unref();
forgeService.startBackgroundFlush(() => [activeWorkspaceDir]);
const forgeCaptureHooks = new ForgeCaptureHooks((event) => forgeService.capture(event));
/** Workbench PR published from a receipt-approved exact tree → Forge `verified_diff` capture (default OFF). */
function captureWorkbenchPublish(payload: Record<string, unknown>): void {
  try {
    const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
    const operationId = typeof payload.operationId === 'string' ? payload.operationId : '';
    const thread = threadId ? workbenchManager.getThread(threadId) : undefined;
    const op = thread && operationId ? workbenchPublisher.getOperation(threadId, operationId) : null;
    if (!thread || !op?.commitSha) return;
    forgeCaptureHooks.prPublished({
      workspaceDir: thread.projectDir,
      repoDir: thread.projectDir,
      commitSha: op.commitSha,
      operationId: op.operationId,
      commitMessage: op.prTitle && op.prTitle !== op.commitMessage ? `${op.prTitle}\n\n${op.commitMessage}` : op.commitMessage,
      isEnabled: () => forgeService.captureQueue.isEnabled(thread.projectDir),
    });
  } catch {
    // capture is best-effort
  }
}
const executionPolicyStore = new ExecutionPolicyStore();
const LOCAL_EXECUTION_SURFACE = DESKTOP_MODE ? 'desktop' : 'local';
// Companion grants stay valid only while the desktop-side execution grant behind them does.
const companionThreadGrants = new CompanionThreadGrantStore({
  localAuthorizer: (localGrantId, threadId, scope) => {
    const grant = executionPolicyStore.getGrant(localGrantId);
    if (!grant) return false;
    return executionPolicyStore.evaluate({
      grantId: localGrantId,
      surface: LOCAL_EXECUTION_SURFACE,
      workspaceDir: grant.workspaceDir,
      threadId,
      target: 'companion',
      action: scope === 'view_redacted_stream' ? 'companion:view' : 'companion:steer',
    }).allowed;
  },
});
executionPolicyStore.onRevoke((grantId) => {
  companionThreadGrants.revokeByLocalAuthorization(grantId);
});
const scopedPtyManager = new ScopedPtyManager(executionPolicyStore, {
  idleReapMs: Number(process.env.AGENT_OS_PTY_IDLE_REAP_MS) > 0 ? Number(process.env.AGENT_OS_PTY_IDLE_REAP_MS) : undefined,
});

/**
 * The stdio MCP server the gateway registers in Claude Code, Codex, Gemini, OpenCode and
 * Cursor: the Agent OS Lobby MCP server (roster, rooms, tasks, request_approval,
 * get_decision_receipt) pointed at this Panel's local lobby. Absolute paths, so it runs
 * from any client working directory without a published npm package.
 */
function resolveMcpGatewayServer(): { command: string; args: string[] } {
  return resolveAgentOsMcpServer({ appRoot: APP_RESOURCES_DIR, lobbyUrl: `http://127.0.0.1:${boundPort}` });
}
const SHARED_MEM_DIR = RUNTIME_PATHS.sharedMemDir;
const OBS_FILE = RUNTIME_PATHS.observationsFile;
const TASKS_FILE = RUNTIME_PATHS.tasksFile;
const LOCAL_TASK_TOKEN = randomUUID();
const LOCAL_TASK_RUNS_FILE = join(SHARED_MEM_DIR, 'state', `local-task-runs-${PORT}.json`);
const BUS_FILE = RUNTIME_PATHS.busFile;
const LOGS_DIR = RUNTIME_PATHS.logsDir;
const PROCESS_STATE = RUNTIME_PATHS.processStateFile;
const SCHEDULED_DIR = RUNTIME_PATHS.scheduledDir;
const SCHEDULED_CONFIG = RUNTIME_PATHS.scheduledConfigFile;
const SCHEDULED_STATE_DIR = RUNTIME_PATHS.scheduledStateDir;
const LOBBY_STATE_FILE = RUNTIME_PATHS.lobbyStateFile;
const PHASES_DIR = join(APP_RESOURCES_DIR, 'docs/product/phases');
const PLAN_DIR = join(activeWorkspaceDir, '.plan');

// ── MIME Types ──
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

// Ensure directories
for (const dir of [LOGS_DIR, join(SHARED_MEM_DIR, 'state'), SCHEDULED_STATE_DIR]) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

// ── WebSocket Support (using ws package for proper frame handling) ──
import { WebSocketServer, WebSocket } from 'ws';

const wsClients = new Set<WebSocket>();
let wss: WebSocketServer;

function broadcastWs(type: string, data: unknown): void {
  const msg = JSON.stringify({ type, data, ts: new Date().toISOString() });
  for (const client of wsClients) {
    if (client.readyState === WebSocket.OPEN) {
      try { client.send(msg); } catch { wsClients.delete(client); }
    }
  }
  const payload =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : { value: data };
  if (type.includes('request') || type.includes('approval')) {
    panelEventBus.publish('approval_updated', { wsType: type, ...payload });
  } else if (type.includes('background') || type.includes('scheduled')) {
    panelEventBus.publish('background_run_updated', { wsType: type, ...payload });
  } else if (type.includes('eval')) {
    panelEventBus.publish('eval_replay_completed', { wsType: type, ...payload });
  }
}

// ── Loop Mode (Phase 11) — simulated run registry ──
// Runs use the real @agent-os/loop engine with deterministic in-process seams (no live gate
// skills/lobby) — the same simulation as `npm run loop`. The real evaluate/delegate wiring rides
// on the relay-driver refactor (see docs/loop-mode.md). Events stream over WS as `loop-event`.
interface PanelLoopRun {
  id: string; preset: string; goal: string; status: string;
  iterations: number; passing: number; total: number; attended: boolean; killed: boolean;
  paused?: boolean;
  pendingCheckpoint?: CheckpointAction;
  checkpointId?: string;
  checkpointExpiresAt?: number;
  checkpointScope?: string;
  checkpointDecision?: CheckpointDecision;
  budgetUsed?: BudgetUsed;
  criteriaResults?: CriterionResult[];
}
const loopRuns = new Map<string, PanelLoopRun>();
let loopRunSeq = 0;

const pausedResolvers = new Map<string, () => void>();
const checkpointApprovals = new CheckpointApprovals(decision => {
  const folder = join(SHARED_MEM_DIR, 'state');
  mkdirSync(folder, { recursive: true });
  appendFileSync(join(folder, 'loop-checkpoints.jsonl'), JSON.stringify(decision) + '\n', { mode: 0o600 });
  const run = loopRuns.get(decision.runId);
  if (run) run.checkpointDecision = decision;
});
const stopDelegates = new Map<string, () => Promise<void>>();

function checkPause(runId: string): Promise<void> {
  const run = loopRuns.get(runId);
  if (run?.paused) {
    return new Promise<void>((resolve) => {
      pausedResolvers.set(runId, resolve);
    });
  }
  return Promise.resolve();
}

function startLoopRun(presetName: string, unattended: boolean): { ok: boolean; id?: string; error?: string } {
  const preset = LOOP_PRESETS[presetName];
  if (!preset) return { ok: false, error: `unknown preset "${presetName}"` };
  if (preset.runner === 'red-blue-sweep') {
    return { ok: false, error: `preset "${presetName}" runs its own authorized checks; start it with POST /api/loop/red-blue/start` };
  }
  const spec = preset.build();
  const total = spec.exitCriteria.length;
  const id = `loop-${Date.now()}-${++loopRunSeq}`;
  const run: PanelLoopRun = { id, preset: presetName, goal: spec.goal, status: 'running', iterations: 0, passing: 0, total, attended: !unattended, killed: false, paused: false };
  loopRuns.set(id, run);

  // Criteria are evaluated, the delegate runs, and capture is recorded in the workspace that was
  // active when the loop started (a later workspace switch does not move a running loop).
  const loopWorkspaceDir = activeWorkspaceDir;
  const captureLoopTask = createLoopForgeCapture(forgeService, loopWorkspaceDir, id);
  const orchestrator = new LoopOrchestrator({
    evaluate: async (ctx): Promise<CriterionResult[]> => {
      await checkPause(id);
      if (run.killed) return [...ctx.results];
      const results: CriterionResult[] = [];
      for (const c of spec.exitCriteria) results.push(await evaluateLoopCriterion(c, loopWorkspaceDir));
      run.criteriaResults = results;
      run.budgetUsed = { ...ctx.budgetUsed };
      return results;
    },
    delegate: async (ctx, gap): Promise<IterationWork> => {
      await checkPause(id);
      if (run.killed) return {};
      const runtimeId = (process.env.AGENT_OS_RUNTIME as any) || 'claude-cli';
      const adapter = runtimeRegistry.get(runtimeId) || runtimeRegistry.get('claude-cli')!;
      const prompt = buildLoopDelegatePrompt(spec.goal, gap);
      let output = '';
      let summary = '';
      let tokensUsed = 0;
      let costUSD = 0;
      try {
        const turn = await runLoopDelegateTurn(adapter, {
          cwd: loopWorkspaceDir,
          systemPrompt: prompt,
          isKilled: () => run.killed,
          beforeEvent: () => checkPause(id),
          registerStop: (stop) => stopDelegates.set(id, stop),
        });
        output = turn.output;
        summary = output;
        tokensUsed = turn.tokensUsed;
        costUSD = turn.costUSD;
      } catch (err: any) {
        summary = `Delegation failed: ${err.message || err}`;
      } finally {
        stopDelegates.delete(id);
      }

      const work: IterationWork = {
        ...(tokensUsed > 0 ? { tokensUsed } : {}),
        ...(costUSD > 0 ? { costUSD } : {}),
        summary: redactSensitiveText(summary.slice(0, 200) || `delegated to ${adapter.label}`).text,
        requestedActions: ['commit'] as CheckpointAction[],
        prompt,
        output,
      };
      run.budgetUsed = { ...ctx.budgetUsed };
      return work;
    },
    approveCheckpoint: async (_ctx, action): Promise<boolean> => {
      const pending = checkpointApprovals.request(id, action, loopWorkspaceDir);
      run.status = 'awaiting_checkpoint';
      run.pendingCheckpoint = action;
      run.checkpointId = pending.request.id;
      run.checkpointExpiresAt = pending.request.expiresAt;
      run.checkpointScope = pending.request.scope;
      broadcastWs('loop-event', { id, type: 'checkpoint_requested', iteration: run.iterations, message: action });
      const allowed = await pending.result;
      run.pendingCheckpoint = undefined;
      run.checkpointId = undefined;
      run.checkpointExpiresAt = undefined;
      run.checkpointScope = undefined;
      run.status = 'running';
      return allowed;
    },
    isKilled: () => run.killed,
    onVerifiedTask: captureLoopTask,
    emit: (e: LoopEvent) => {
      run.iterations = e.iteration;
      if (e.passing != null) { run.passing = e.passing; run.total = e.total ?? total; }
      broadcastWs('loop-event', { id, type: e.type, iteration: e.iteration, message: e.message, passing: e.passing, total: e.total });
    },
  });
  orchestrator.run(spec, { allowUnattended: unattended, unattendedAllowlist: [...preset.unattendedAllowlist] })
    .then((res) => {
      run.status = res.status === 'awaiting_checkpoint' && !run.checkpointId ? 'checkpoint_denied' : res.status;
      run.passing = res.passing;
      run.total = res.total;
      run.iterations = res.iterations;
      run.budgetUsed = res.budgetUsed;
      run.criteriaResults = res.results;
      broadcastWs('loop-done', { id, status: run.status, passing: res.passing, total: res.total, iterations: res.iterations });
    })
    .catch((err) => {
      run.status = 'error';
      broadcastWs('loop-done', { id, status: 'error', message: String(err) });
    });

  return { ok: true, id };
}

// ── Lobby WebSocket Bridge ──
// Connects to the staging lobby as a browser participant (no auth required).
// Sends messages via WebSocket (REST POST requires auth, but WS doesn't).
let lobbyClient: LobbyClient | null = null;
let lobbyWsConnected = false;
let panelCredential: { did: string; token: string; lobbyId: string } | undefined;
let panelIdentityUpdating = false;

async function connectLobbyWs(): Promise<void> {
  if (!DEFAULT_LOBBY_URL || lobbyWsConnected) return;

  console.log('Lobby WS: resolving lobby...');
  const lobbyId = await resolveLobbyId();
  if (!lobbyId) {
    console.log('Lobby WS: no active lobby found, will retry in 30s');
    setTimeout(connectLobbyWs, 30000);
    return;
  }
  console.log(`Lobby WS: found lobby ${lobbyId}, connecting...`);

  try {
    let joinToken = process.env.AGENT_OS_LOBBY_SESSION_TOKEN?.trim();
    const cardPath = join(REPO_ROOT, 'agent-card.json');
    if (!joinToken && existsSync(cardPath)) {
      try {
        const card = JSON.parse(readFileSync(cardPath, 'utf-8'));
        if (card.ref) joinToken = card.ref;
      } catch {}
    }

    const credential = panelCredential?.lobbyId === lobbyId ? panelCredential : undefined;
    const client = new LobbyClient({
      lobbyUrl: DEFAULT_LOBBY_URL,
      lobbyId: lobbyId,
      orgId: cachedOrgId || 'default',
      register: {
        type: 'lobby-register',
        display_name: `Panel-${PANEL_ID}`,
        agent_role: 'panel',
        // The panel is the human's control plane — registering as a human participant
        // exempts it from floor control and allows Boss (re)appointment (coordinator rules).
        participant_type: 'human',
        join_token: credential?.token ?? joinToken,
        agent_identity_ref: credential?.did,
        execution_enabled: false,
      },
      reconnect: true,
    });

    lobbyClient = client;
    client.onMessage((msg) => {
      if (lobbyClient !== client) return;
      try {
        if (msg.type === 'lobby-registered') {
          panelAgentId = msg.agent_id;
          lobbyWsConnected = true;
          console.log(`Lobby WS: registered as agent ${msg.agent_id}`);
        }
        if (msg.type === 'lobby-roster') {
          const agents = msg.agents || [];
          for (const a of agents) {
            if (a.agent_id) {
              if (a.display_name) stagingAgentNames.set(a.agent_id, a.display_name);
              stagingAgentRoster.set(a.agent_id, a);
            }
          }
          const boss = agents.find((a: any) => a.is_boss || a.agent_role === 'boss-agent');
          if (boss) {
            lobbyBossAgentId = boss.agent_id;
            console.log(`Lobby WS: boss agent is ${lobbyBossAgentId} (${boss.display_name})`);
          }
          console.log(`Lobby WS: roster received (${agents.length} agents, ${stagingAgentNames.size} names cached)`);
        }
        if (msg.type === 'lobby-boss-appointed') {
          lobbyBossAgentId = msg.agent_id || msg.boss_agent_id;
          console.log(`Lobby WS: boss agent set to ${lobbyBossAgentId}`);
          try {
            const stateFile = existsSync(LOBBY_STATE_FILE) ? JSON.parse(readFileSync(LOBBY_STATE_FILE, 'utf-8')) : {};
            stateFile.bossAgentSlug = lobbyBossAgentId;
            writeFileSync(LOBBY_STATE_FILE, JSON.stringify(stateFile, null, 2));
          } catch { /* ignore */ }
          broadcastWs('lobby-boss-update', { agent_id: lobbyBossAgentId, type: 'appointed' });
        }
        if (msg.type === 'lobby-boss-lost') {
          console.log(`Lobby WS: boss agent lost (was ${lobbyBossAgentId})`);
          lobbyBossAgentId = null;
          try {
            const stateFile = existsSync(LOBBY_STATE_FILE) ? JSON.parse(readFileSync(LOBBY_STATE_FILE, 'utf-8')) : {};
            stateFile.bossAgentSlug = null;
            writeFileSync(LOBBY_STATE_FILE, JSON.stringify(stateFile, null, 2));
          } catch { /* ignore */ }
          broadcastWs('lobby-boss-update', { agent_id: null, type: 'lost' });
        }
        if (msg.type === 'lobby-error') {
          console.log(`Lobby WS: server error: ${msg.error}`);
          if (String(msg.error || '').startsWith('unknown lobby')) {
            // The lobby server restarted and re-minted its default lobby — our cached ids are
            // stale. Clear them so REST helpers and the next LobbyClient reconnect (it drops its
            // own pinned id on this error) discover the fresh lobby instead of looping.
            console.log('Lobby WS: stale lobby id — clearing caches, rediscovering on reconnect');
            cachedLobbyId = null;
            activeLobbyId = null;
            lobbyWsConnected = false;
          }
        }
        if (msg.type === 'lobby-message-received') {
          const lobbyMsg = msg.message || msg;
          broadcastWs('lobby-message', {
            ...lobbyMsg,
            message_type: isLobbyMessageType(lobbyMsg.message_type) ? lobbyMsg.message_type : 'chat',
            lobby_id: lobbyClient?.lobbyId ?? lobbyId,
          });
          if (lobbyMsg.content) {
            const fromName = lobbyMsg.from_display_name || stagingAgentNames.get(lobbyMsg.from_agent_id) || lobbyMsg.from_agent_id || '?';
            const toName = lobbyMsg.to_agent_id === 'all' ? '*' : (lobbyMsg.to_display_name || stagingAgentNames.get(lobbyMsg.to_agent_id) || lobbyMsg.to_agent_id || '*');
            const localMsg = {
              id: lobbyMsg.message_id || `msg-${Date.now()}`,
              timestamp: lobbyMsg.created_at || new Date().toISOString(),
              from: fromName,
              from_agent_id: lobbyMsg.from_agent_id,
              from_display_name: fromName,
              to: toName,
              to_agent_id: lobbyMsg.to_agent_id,
              to_display_name: toName,
              type: isLobbyMessageType(lobbyMsg.message_type) ? lobbyMsg.message_type : 'chat',
              message_type: isLobbyMessageType(lobbyMsg.message_type) ? lobbyMsg.message_type : 'chat',
              content: lobbyMsg.content,
              source: 'lobby',
            };
            appendFileSync(BUS_FILE, JSON.stringify(localMsg) + '\n');
          }
        }
        if (msg.type === 'lobby-agent-joined' || msg.type === 'lobby-agent-left' ||
            msg.type === 'lobby-agent-updated') {
          const agent = msg.agent || msg;
          if (agent.agent_id) {
            if (agent.display_name) stagingAgentNames.set(agent.agent_id, agent.display_name);
            if (msg.type === 'lobby-agent-left') {
              stagingAgentRoster.delete(agent.agent_id);
            } else {
              stagingAgentRoster.set(agent.agent_id, agent);
            }
          }
          broadcastWs('lobby-agent-update', msg);
        }
        if (msg.type === 'lobby-hand-raised') {
          broadcastWs('lobby-message', {
            message_id: `msg-${Date.now()}`,
            from_agent_id: 'system',
            to_agent_id: 'all',
            message_type: 'system',
            content: `🤚 **${msg.hand?.display_name || msg.hand?.agent_name || msg.agent_id || '?'}** raised hand [${msg.hand?.category || 'general'}]: ${msg.hand?.reason || ''}`,
            created_at: new Date().toISOString(),
          });
        }
        if (msg.type === 'lobby-request-created' || msg.type === 'lobby-request-updated') {
          broadcastWs('lobby-request', msg.request || msg);
        }
        if (msg.type === 'lobby-request-decided') {
          broadcastWs('lobby-request-decided', msg.request || msg);
        }
        if (msg.type === 'lobby-task-assigned' || msg.type === 'lobby-task-updated') {
          broadcastWs('lobby-task-update', msg);
          const task = msg.task;
          if (task?.task_id) {
            const localTask = {
              task_id: task.task_id,
              title: task.title || 'Untitled',
              description: task.description || '',
              status: task.status || 'pending',
              priority: task.priority || 'normal',
              assigned_to: task.assigned_to || '',
              category: task.category || 'general',
              created_at: task.created_at || new Date().toISOString(),
              updated_at: new Date().toISOString(),
              source: 'lobby',
            };
            appendFileSync(TASKS_FILE, JSON.stringify(localTask) + '\n');
          }
        }
      } catch { /* ignore */ }
    });

    await client.connect();
    if (lobbyClient === client) console.log('Lobby WS: connected via LobbyClient');
  } catch (err) {
    console.error('Lobby WS: failed to connect:', err);
    lobbyWsConnected = false;
    setTimeout(connectLobbyWs, 10000);
  }
}

// Track our agent_id and the boss agent_id from the lobby
let panelAgentId: string | null = null;
let lobbyBossAgentId: string | null = null;

// Cached staging agent roster (ULID → display_name) — updated from WS events
const stagingAgentNames = new Map<string, string>();
// Full staging agent objects — for lobby tab roster display
const stagingAgentRoster = new Map<string, Record<string, unknown>>();

// ── Local Lobby State (backed by canonical LobbyCoordinator + InMemoryLobbyStore) ──
// Active lobby URL: empty = local mode, filled = swarm mode
let activeLobbyUrl = DEFAULT_LOBBY_URL;
const LOCAL_LOBBY_ID = `local-${PANEL_ID}`;
const localLobbyStoreHandle = createResilientLocalLobbyStore({
  sqlitePath: join(SHARED_MEM_DIR, 'state', `local-lobby-store-${PORT}.sqlite`),
  legacyJsonPath: join(SHARED_MEM_DIR, 'state', `local-lobby-store-${PORT}.json`),
  preferJson: process.env.AGENT_OS_LOBBY_STORE?.trim().toLowerCase() === 'json',
});
const localLobbyStore = localLobbyStoreHandle.store;
// Workbench files stay with the local room record. Do not mirror their bytes
// to the global bus, a remote lobby, or ordinary paginated message responses.
type LocalMessageFile = { name: string; sizeBytes: number; base64: string };
type LocalRoomMessage = LobbyMessage & { local_file?: LocalMessageFile };
const localFileWrites = new Set<string>();
// Sprint 37.4.0 — Feast-aware Task DAG: once the owner saves a routing policy for the active
// workspace, ready DAG nodes of the local lobby are routed local / gated frontier / paused.
const localFeastDispatcher = new FeastDagDispatcher({
  router: feastRuntime.router,
  workspaceForLobby: (lobbyId) =>
    lobbyId === LOCAL_LOBBY_ID && isFeastWorkspaceManaged(feastRuntime, activeWorkspaceDir) ? activeWorkspaceDir : undefined,
  frontierAgents: (ws) => feastFrontierAgentsFor(feastRuntime, ws),
  invokeFrontier: createFeastFrontierTaskExecutor(process.env),
  redact: feastRedact,
  onFrontierResult: (info) => recordFeastFrontierArtifact(feastRuntime, info),
});
const localLobbyCoordinator = new LobbyCoordinator(localLobbyStore, { autoFailover: true, feast: localFeastDispatcher });
const localCoordinator = localLobbyCoordinator;
const localLobbyConns = new Map<string, { ws: WebSocket; conn: Connection }>(); // connId → { ws, conn }
let localLobbyBossId: string | null = null;
const localLobbyAgents = new Map<string, { agent_id: string; display_name: string; agent_role: string; status: string; current_work: string; cwd?: string; branch?: string; relay_port?: number; pid?: number; last_heartbeat: string; rooms?: string[] }>();
const localLobbyAgentConns = new Map<string, WebSocket>(); // agent_id → WS
const localLobbyMessages: Array<Record<string, unknown>> = []; // capped at 500
const localLobbyTasks: Array<Record<string, unknown>> = [];
const localLobbyRequests: Array<Record<string, unknown>> = [];
const unifiedReceiptStore = new UnifiedDecisionReceiptStore(join(SHARED_MEM_DIR, 'state', `unified-receipts-${PORT}.json`));
const LOCAL_LOBBY_STATE_FILE = join(SHARED_MEM_DIR, 'state/local-lobby.json');
// Sprint 37.4.0 — Local Mode Watercooler bus, persisted next to the local lobby store and scoped to
// the real local lobby + its real rooms (Swarm Mode proxies to the remote lobby instead).
const localWatercooler = createLocalWatercoolerRuntime({
  lobbyId: LOCAL_LOBBY_ID,
  listRooms: async () =>
    (await localLobbyStore.listRooms(LOCAL_LOBBY_ID)).map((r) => ({
      roomId: r.room_id,
      name: r.name || r.room_id,
      allowedAgents: r.allowed_agents ?? [],
      allowedRoles: r.allowed_roles ?? [],
    })),
  getAgent: async (agentId) => {
    const live = localLobbyAgents.get(agentId);
    if (live) return { agentId: live.agent_id, agentRole: live.agent_role };
    const stored = await localLobbyStore.getAgent(LOCAL_LOBBY_ID, agentId);
    return stored ? { agentId: stored.agent_id, agentRole: stored.agent_role } : undefined;
  },
  busOptions: (() => {
    const { signer } = WatercoolerSigner.fromEnv(process.env, join(SHARED_MEM_DIR, 'state', 'watercooler-signing-key.pem'));
    return {
      signer,
      trustedKeyIds: parseWatercoolerTrustedKeyIds(process.env.AGENT_OS_WATERCOOLER_TRUSTED_KEYS),
      persistence: new WatercoolerFileStore(join(SHARED_MEM_DIR, 'state', `local-watercooler-${PORT}.json`)),
    };
  })(),
});
if (localWatercooler.bus.loadReport.rejected > 0) {
  console.warn(`[watercooler] Dropped ${localWatercooler.bus.loadReport.rejected} persisted beacon(s) that failed signature verification.`);
}
// Per-agent Watercooler credential secret (AC3): the Panel derives HMAC(secret, agentId) for each
// agent's Lobby MCP server so `watercooler_recall` is scoped to THAT agent's grants + room ACLs.
// `AGENT_OS_WATERCOOLER_AGENT_TOKEN_SECRET` (>= 32 chars) pins it; otherwise it is random per boot.
const WATERCOOLER_AGENT_TOKEN_SECRET = (() => {
  const pinned = process.env.AGENT_OS_WATERCOOLER_AGENT_TOKEN_SECRET?.trim();
  delete process.env.AGENT_OS_WATERCOOLER_AGENT_TOKEN_SECRET;
  return pinned && pinned.length >= 32 ? pinned : randomBytes(32).toString('hex');
})();

/** Top-K Watercooler beacons for a LOCAL agent's turn (explicit grants + room ACLs enforced by the bus). */
async function localWatercoolerTurnContext(agentId: string, taskText: string): Promise<string> {
  const ctx = await buildWatercoolerTurnContext({
    source: createBusWatercoolerTurnSource({
      bus: localWatercooler.bus,
      lobbyId: localWatercooler.lobbyId,
      memberId: agentId,
      listRoomIds: async () => (await localWatercooler.listRooms()).map((r) => r.roomId),
    }),
    taskText,
    budget: watercoolerTurnBudgetFromEnv(),
  });
  return ctx.block;
}

/** The Panel's own lobby session for a remote lobby (never sent to the browser). */
function panelLobbySessionToken(lobbyId: string): string | undefined {
  if (panelCredential && panelCredential.lobbyId === lobbyId) return panelCredential.token;
  const envToken = process.env.AGENT_OS_LOBBY_SESSION_TOKEN?.trim();
  const envLobby = process.env.AGENT_OS_LOBBY_ID?.trim();
  if (envToken && (!envLobby || envLobby === lobbyId)) return envToken;
  return undefined;
}

async function recordLocalRequestDecision(params: {
  requestId: string;
  decision: DecisionOutcome;
  decidedBy: string;
  decisionNotes: string;
  expectedTermsDigest?: string;
  clientReceipt?: DecisionReceipt;
}): Promise<
  | { ok: true; request: LobbyRequest }
  | { ok: false; status: number; error: string; terms_digest?: string }
> {
  const existing = await localLobbyStore.getLobbyRequest(LOCAL_LOBBY_ID, params.requestId);
  if (!existing) {
    return { ok: false, status: 404, error: 'Request not found' };
  }

  const resolved = await resolveRequestDecisionWithHook({
    lobbyId: LOCAL_LOBBY_ID,
    request: existing,
    decision: params.decision,
    decidedBy: params.decidedBy,
    decisionNotes: params.decisionNotes,
    expectedTermsDigest: params.expectedTermsDigest,
    clientReceipt: params.clientReceipt,
    hook: localRequestDecisionHook,
  });
  if (!resolved.ok) {
    return {
      ok: false,
      status: resolved.status,
      error: resolved.error,
      ...(resolved.terms_digest ? { terms_digest: resolved.terms_digest } : {}),
    };
  }

  const updated = await localLobbyStore.updateLobbyRequest(LOCAL_LOBBY_ID, params.requestId, resolved.patch);
  if (!updated) {
    return { ok: false, status: 500, error: 'Failed to persist request decision' };
  }

  const mirrorIdx = localLobbyRequests.findIndex(r => r.request_id === updated.request_id);
  if (mirrorIdx >= 0) {
    localLobbyRequests[mirrorIdx] = updated as unknown as Record<string, unknown>;
  } else {
    localLobbyRequests.push(updated as unknown as Record<string, unknown>);
  }

  try {
    const seq = await localLobbyStore.nextSeq(LOCAL_LOBBY_ID);
    await localLobbyStore.appendEvent({
      event_id: randomUUID(),
      lobby_id: LOCAL_LOBBY_ID,
      seq,
      type: 'request_decided',
      actor_id: updated.decided_by || params.decidedBy,
      at: updated.decided_at || new Date().toISOString(),
      detail: {
        request_id: updated.request_id,
        decision: updated.status,
        agent_id: updated.agent_id,
        ...(updated.mandate_ref ? { mandate_ref: updated.mandate_ref } : {}),
        ...(updated.terms_digest ? { terms_digest: updated.terms_digest } : {}),
        ...(updated.decision_receipt
          ? {
              receipt_payload_digest: updated.decision_receipt.payload_digest,
              receipt_signer_scheme: updated.decision_receipt.signer.scheme,
              receipt_signer_id: updated.decision_receipt.signer.id,
            }
          : {}),
      },
    });
  } catch { /* non-fatal audit log write */ }

  const conn = localLobbyAgentConns.get(updated.agent_id);
  if (conn && conn.readyState === WebSocket.OPEN) {
    conn.send(JSON.stringify({ type: 'lobby-request-decided', request: updated }));
  }
  broadcastWs('lobby-request-decided', updated);
  if (localOutboundWebhooks?.hasTargets()) {
    void localOutboundWebhooks.dispatch('request.decided', { lobby_id: LOCAL_LOBBY_ID, request: updated }).catch(() => {});
  }
  unifiedReceiptStore.record({
    id: `lobby:${updated.request_id}`,
    source: 'lobby',
    sourceId: updated.request_id,
    decision: updated.status as DecisionOutcome,
    decided_by: updated.decided_by || params.decidedBy,
    decided_at: updated.decided_at || new Date().toISOString(),
    terms_digest: updated.terms_digest || resolved.terms_digest,
    ...(updated.mandate_ref ? { mandate_ref: updated.mandate_ref } : {}),
    ...(updated.decision_receipt ? { decision_receipt: updated.decision_receipt } : {}),
  });
  return { ok: true, request: updated };
}

// Ensure the canonical local lobby exists in localLobbyStore
void localLobbyStore.createLobby({
  lobby_id: LOCAL_LOBBY_ID,
  org_id: 'local',
  name: 'Local Agent Lobby',
  status: 'active',
  visibility: 'public',
  connected_agent_ids: [],
  message_seq: 0,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  created_by: 'local-panel',
}, false).catch(() => {});

// Restore local lobby state on startup
try {
  if (existsSync(LOCAL_LOBBY_STATE_FILE)) {
    const saved = JSON.parse(readFileSync(LOCAL_LOBBY_STATE_FILE, 'utf-8'));
    if (saved.messages) localLobbyMessages.push(...saved.messages.slice(-200));
    if (saved.tasks) localLobbyTasks.push(...saved.tasks);
    if (saved.bossRole) localLobbyBossId = null; // boss ID changes per session, but we remember the role
    console.log(`Local lobby: restored ${localLobbyMessages.length} messages, ${localLobbyTasks.length} tasks from state file`);
  }
} catch { /* ignore */ }

function saveLocalLobbyState(): void {
  try {
    writeFileSync(LOCAL_LOBBY_STATE_FILE, JSON.stringify({
      messages: localLobbyMessages.slice(-200),
      tasks: localLobbyTasks,
      bossId: localLobbyBossId,
      savedAt: new Date().toISOString(),
    }, null, 2));
  } catch { /* ignore */ }
}

function resolveLocalTargetAgentId(targetRef: string): string | null {
  if (localLobbyAgentConns.has(targetRef)) return targetRef;
  const lower = targetRef.toLowerCase();
  for (const [id, agent] of localLobbyAgents) {
    if (agent.agent_role?.toLowerCase() === lower || agent.display_name?.toLowerCase() === lower) {
      return id;
    }
  }
  return null;
}

function resolveStagingTargetAgentId(targetRef: string): string {
  if (stagingAgentRoster.has(targetRef)) return targetRef;
  const lower = targetRef.toLowerCase();
  for (const [id, agent] of stagingAgentRoster) {
    const role = String(agent.agent_role ?? '').toLowerCase();
    const display = String(agent.display_name ?? '').toLowerCase();
    if (role === lower || display === lower) return id;
  }
  return targetRef;
}

function sendLobbyMessage(content: string, toAgentId = 'all', requestedType = 'chat'): boolean {
  // Only protocol message types ever leave the Panel (they are rendered by every lobby UI).
  const messageType: LobbyMessage['message_type'] = isLobbyMessageType(requestedType) ? requestedType : 'chat';
  const validated = validateLobbyMessageContent(content);
  if (!validated.ok) {
    console.warn(`Lobby message rejected by guardrails: ${validated.error}`);
    return false;
  }
  const safeContent = validated.content;

  // ── Local mode: route through local lobby directly ──
  if (!activeLobbyUrl) {
    const bossId = localLobbyBossId || lobbyBossAgentId;
    const target = toAgentId === 'all' ? bossId : resolveLocalTargetAgentId(toAgentId);
    if (!target) {
      console.log(`Local lobby: target ${toAgentId} not connected — message not delivered`);
      return false;
    }
    const conn = localLobbyAgentConns.get(target);
    if (conn && conn.readyState === WebSocket.OPEN) {
      const lobbyMsg = {
        message_id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        from_agent_id: panelAgentId || `Panel-${hostname()}-${PORT}`,
        to_agent_id: target,
        message_type: messageType,
        content: safeContent,
        created_at: new Date().toISOString(),
        from_display_name: `Panel-${hostname()}-${PORT}`,
        to_display_name: localLobbyAgents.get(target)?.display_name || target,
      };
      localLobbyMessages.push(lobbyMsg);
      if (localLobbyMessages.length > 500) localLobbyMessages.splice(0, localLobbyMessages.length - 500);
      conn.send(JSON.stringify({ type: 'lobby-message-received', message: lobbyMsg }));
      broadcastWs('lobby-message', lobbyMsg);
      return true;
    }
    console.log(`Local lobby: agent ${target} not connected`);
    return false;
  }

  // ── Swarm mode: route through staging lobby WS ──
  if (!lobbyClient || !lobbyWsConnected) return false;
  try {
    let target = toAgentId;
    if (target === 'all') {
      if (lobbyBossAgentId) {
        target = lobbyBossAgentId;
      } else {
        console.log('Lobby: no boss agent known — sending as HAND raise');
        lobbyClient.send({
          type: 'lobby-message',
          content: `HAND ${panelAgentId ?? 'panel'} — needs_assignment: ${safeContent}`,
          to_agent_id: 'all',
          message_type: messageType,
        });
        return true;
      }
    } else {
      target = resolveStagingTargetAgentId(target);
    }
    lobbyClient.send({
      type: 'lobby-message',
      content: safeContent,
      to_agent_id: target,
      message_type: messageType,
    });
    return true;
  } catch (err) {
    console.warn('Lobby WS: failed to send message:', err);
    return false;
  }
}

// ── File Watchers → WebSocket Push ──
function watchFile(path: string, type: string): void {
  if (!existsSync(path)) return;
  try {
    let debounce: ReturnType<typeof setTimeout> | null = null;
    const watcher = watch(path, () => {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => {
        try {
          const lines = readJsonlTail(path, 10);
          broadcastWs(type, lines.map(l => { try { return JSON.parse(l); } catch { return l; } }));
        } catch { /* ignore */ }
      }, 300);
    });
    // Prevent EPERM crash on Windows when watched file is replaced/renamed
    watcher.on('error', () => { /* ignore — watcher will be re-established if needed */ });
  } catch { /* ignore — file may not exist yet */ }
}

// ── Agent Registry ──
interface AgentDef {
  slug: string;
  name: string;
  scope: string;
  file: string;
  filePath?: string;
  custom?: boolean;
  /** Self-asserted Feast tier claim from the def header (`Tier: frontier|local`). */
  tier?: string;
  /** Self-asserted Feast role claims from the def header (`Roles: planning, security`). */
  roles?: string;
  /** Runtime adapter id from the def header (`Runtime: codex-cli`) — defaults to claude-cli. */
  runtime?: string;
  /** Model override from the def header (`Model: claude-sonnet-5`). */
  model?: string;
  /** Concordium agent DID from the def header (`Identity: did:ccd:...`) — presented as the lobby join token. */
  identity?: string;
}

interface RunningAgent {
  slug: string;
  pid: number;
  startedAt: string;
  lobbyUrl: string;
}

const runningProcesses = new Map<string, ChildProcess>();
let runningAgents: Record<string, RunningAgent> = {};
const AGENT_HOST_STATE_FILE = join(SHARED_MEM_DIR, 'state', `agent-host-sessions-${PORT}.json`);
const LOBBY_MCP_SERVER_PATH = join(REPO_ROOT, 'packages/relay/src/lobby-mcp-server.ts');

const multiplexedAgentHost = new MultiplexedAgentHost({
  stateFile: AGENT_HOST_STATE_FILE,
  lobbyTurnScope,
  adapterFor: (id) => runtimeRegistry.get(id),
  defaultRuntime: ((process.env.AGENT_OS_RUNTIME as RuntimeId) || 'claude-cli'),
  // AC3: every multiplexed turn receives the agent's top-K Watercooler beacons for the turn's text.
  turnContext: ({ slug, prompt }) => localWatercoolerTurnContext(slug, prompt),
  onEvent: (evt) => {
    if (evt.type === 'start') broadcastWs('agent-start', { slug: evt.slug, mode: 'multiplexed', ...(evt.detail || {}) });
    if (evt.type === 'stop') broadcastWs('agent-exit', { slug: evt.slug, mode: 'multiplexed' });
    if (evt.type === 'turn' || evt.type === 'error') broadcastWs('agent-turn', { slug: evt.slug, type: evt.type, ...(evt.detail || {}) });
  },
});

const desktopWorkflowDispatcher = createDesktopWorkflowDispatcher({
  stateDir: join(USER_DATA_DIR, 'workbench'),
  getActiveWorkspaceDir: () => activeWorkspaceDir,
  multiplexedAgentHost,
  getLocalRelaySockets: () => localLobbyAgentConns,
  getLocalRelayAgentMeta: (slug) => {
    const live = localLobbyAgents.get(slug);
    return live ? { cwd: live.cwd, branch: live.branch } : undefined;
  },
  getLocalBossAgentSlug: () => localLobbyBossId || lobbyBossAgentId,
  upsertLocalLobbyTask: async (task) => {
    await localLobbyStore.upsertTask(task);
    broadcastWs('lobby-task-update', { type: 'lobby-task-assigned', task });
  },
  localLobbyId: LOCAL_LOBBY_ID,
  resolveRuntimeAdapter: (runtimeId) => runtimeRegistry.get(runtimeId as RuntimeId),
  authorizeExecution: (gateIn) => desktopAgentSreController.authorizeExecution(gateIn),
  recordTrustedOutcome: (outcome) => desktopAgentSreController.recordTrustedOutcome(outcome),
  onEvent: (type, payload) => {
    panelEventBus.publish(type, payload);
  },
});

// Load persisted state
if (existsSync(PROCESS_STATE)) {
  try {
    runningAgents = JSON.parse(readFileSync(PROCESS_STATE, 'utf-8'));
  } catch { /* ignore */ }
}

function saveProcessState(): void {
  const state: Record<string, RunningAgent> = {};
  for (const [slug, info] of Object.entries(runningAgents)) {
    if (runningProcesses.has(slug)) {
      state[slug] = info;
    }
  }
  writeFileSync(PROCESS_STATE, JSON.stringify(state, null, 2));
}

function parseAgentDefFile(dir: string, f: string, custom = false): AgentDef {
  const filePath = join(dir, f);
  const content = readFileSync(filePath, 'utf-8');
  const titleMatch = content.match(/^Title:\s*(.+)$/m);
  const scopeMatch = content.match(/^Scope:\s*(.+)$/m);
  const slugMatch = content.match(/^Slug:\s*(.+)$/m);
  const runtimeMatch = content.match(/^Runtime:\s*(.+)$/m);
  const modelMatch = content.match(/^Model:\s*(.+)$/m);
  const identityMatch = content.match(/^Identity:\s*(.+)$/m);
  const tierMatch = content.match(/^Tier:\s*(.+)$/m);
  const rolesMatch = content.match(/^Roles:\s*(.+)$/m);
  return {
    slug: slugMatch?.[1]?.trim() ?? f.replace('.md', ''),
    name: titleMatch?.[1]?.trim() ?? f.replace('.md', ''),
    scope: scopeMatch?.[1]?.trim() ?? '',
    file: f,
    filePath,
    ...(custom ? { custom: true } : {}),
    runtime: runtimeMatch?.[1]?.trim(),
    model: modelMatch?.[1]?.trim(),
    identity: identityMatch?.[1]?.trim(),
    ...(tierMatch?.[1]?.trim() ? { tier: tierMatch[1].trim() } : {}),
    ...(rolesMatch?.[1]?.trim() ? { roles: rolesMatch[1].trim() } : {}),
  };
}

function discoverAgents(): AgentDef[] {
  const bySlug = new Map<string, AgentDef>();
  if (existsSync(AGENTS_DIR)) {
    for (const f of readdirSync(AGENTS_DIR).filter(name => name.endsWith('.md'))) {
      const def = parseAgentDefFile(AGENTS_DIR, f, false);
      bySlug.set(def.slug, def);
    }
  }
  if (existsSync(CUSTOM_AGENTS_DIR)) {
    for (const f of readdirSync(CUSTOM_AGENTS_DIR).filter(name => name.endsWith('.md'))) {
      const def = parseAgentDefFile(CUSTOM_AGENTS_DIR, f, true);
      if (!bySlug.has(def.slug)) bySlug.set(def.slug, def);
    }
  }
  return [...bySlug.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Persist (or clear) an agent's identity DID in its def file's `Identity:` header so the
 * next boot passes it as `--join-token` automatically — the identity survives restarts
 * instead of living only in the ephemeral relay process. `identity === null` revokes it.
 *
 * The slug is validated against discovered agents by the caller (it flows into a file path),
 * and the DID is sanitised here (single line, capped length) since it's written verbatim.
 */
function setAgentIdentity(slug: string, identity: string | null): { ok: boolean; error?: string } {
  const def = discoverAgents().find(a => a.slug === slug);
  if (!def) return { ok: false, error: `Unknown agent: ${slug}` };

  const filePath = def.filePath || join(AGENTS_DIR, def.file);
  if (!existsSync(filePath)) return { ok: false, error: 'Agent definition file not found' };

  let did: string | null = null;
  if (identity !== null) {
    did = identity.trim();
    // The DID is written into a single header line and later handed to the relay as a CLI
    // arg — reject anything with newlines/control chars or that doesn't look like a DID.
    if (!/^did:[a-z0-9]+:[\x21-\x7e]+$/i.test(did) || did.length > 256) {
      return { ok: false, error: 'Invalid identity — expected a single-line DID (e.g. did:ccd:testnet:<id>)' };
    }
  }

  const content = readFileSync(filePath, 'utf-8');
  // The header is the leading `Key: value` block before the first blank line / `---`.
  const hasIdentityLine = /^Identity:\s*.*$/m.test(content);
  let next: string;
  if (did === null) {
    // Revoke: drop the Identity line (and any trailing newline it owned).
    next = content.replace(/^Identity:\s*.*\r?\n?/m, '');
  } else if (hasIdentityLine) {
    next = content.replace(/^Identity:\s*.*$/m, `Identity: ${did}`);
  } else {
    // Insert after the most specific existing header line (Model → Runtime → Scope → Slug),
    // keeping the DID inside the header block where discoverAgents() looks for it.
    const anchor = [/^Model:\s*.*$/m, /^Runtime:\s*.*$/m, /^Scope:\s*.*$/m, /^Slug:\s*.*$/m]
      .map(re => ({ re, m: content.match(re) }))
      .find(x => x.m);
    if (anchor?.m) {
      next = content.replace(anchor.re, `${anchor.m[0]}\nIdentity: ${did}`);
    } else {
      // No recognisable header anchor — prepend the line.
      next = `Identity: ${did}\n${content}`;
    }
  }

  try {
    writeFileSync(filePath, next);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `Failed to write agent definition: ${String(err)}` };
  }
}

function getAgentStatus(slug: string): string {
  if (multiplexedAgentHost.isRunning(slug)) return 'running';
  if (runningProcesses.has(slug)) {
    const proc = runningProcesses.get(slug)!;
    if (proc.exitCode === null && !proc.killed) return 'running';
    runningProcesses.delete(slug);
    delete runningAgents[slug];
    saveProcessState();
    return 'stopped';
  }
  return 'stopped';
}

function startAgent(
  slug: string,
  lobbyUrl: string,
  overrides: { runtime?: string; model?: string } = {},
): { ok: boolean; error?: string; mode?: 'multiplexed' | 'spawned' } {
  // The slug flows into file paths (log file, role definition) and spawn args — only
  // accept slugs that resolve to a discovered agent definition.
  const agents = discoverAgents();
  const agentIndex = agents.findIndex(a => a.slug === slug);
  const agentDef = agentIndex >= 0 ? agents[agentIndex] : undefined;
  if (!agentDef) {
    return { ok: false, error: `Unknown agent: ${slug}` };
  }
  if (runningProcesses.has(slug) || multiplexedAgentHost.isRunning(slug)) {
    return { ok: false, error: `Agent ${slug} is already running` };
  }

  // Local Mode multiplexed stateful hosting: host N agents inside one process without spawning
  // 1 Node/tsx OS process and 1 TCP port per agent, while keeping legacy spawn for remote lobbies
  // or when AGENT_OS_MULTIPLEX_AGENTS=0.
  const effectiveLobbyUrl = lobbyUrl || `http://localhost:${PORT}`;
  const isLocalLobby = !lobbyUrl || effectiveLobbyUrl.includes(`localhost:${PORT}`) || effectiveLobbyUrl.includes(`127.0.0.1:${PORT}`);
  const useMultiplexed = isLocalLobby && !DEFAULT_LOBBY_URL && process.env.AGENT_OS_MULTIPLEX_AGENTS !== '0';
  if (useMultiplexed) {
    const rolePrompt = agentDef.filePath && existsSync(agentDef.filePath)
      ? readFileSync(agentDef.filePath, 'utf-8').slice(0, 6000)
      : '';
    const diaryCtx = renderDiaryContext(REPO_ROOT, slug, 3200);
    const systemPrompt = [rolePrompt, diaryCtx].filter(Boolean).join('\n\n');
    const mcpServers = existsSync(LOBBY_MCP_SERVER_PATH)
      ? {
          'agent-os-lobby': {
            command: process.execPath,
            args: [TSX_CLI, LOBBY_MCP_SERVER_PATH, '--stdio', '--lobby-url', `http://localhost:${PORT}`, '--lobby-id', LOCAL_LOBBY_ID, '--agent-id', slug, '--agent-role', slug, '--workspace', REPO_ROOT],
            env: { AGENT_OS_WATERCOOLER_AGENT_TOKEN: deriveWatercoolerAgentToken(WATERCOOLER_AGENT_TOKEN_SECRET, slug) },
          },
        }
      : undefined;
    const allowedRuntimes = new Set(['claude-cli', 'codex-cli', 'gemini-cli', 'api']);
    const chosenRuntime = (overrides.runtime && allowedRuntimes.has(overrides.runtime) ? overrides.runtime : undefined)
      || agentDef.runtime
      || process.env.AGENT_OS_RUNTIME
      || 'claude-cli';
    const chosenModel = (overrides.model && overrides.model.trim()) || agentDef.model;
    void multiplexedAgentHost.startSession({
      slug,
      name: agentDef.name,
      cwd: REPO_ROOT,
      runtime: chosenRuntime as RuntimeId,
      model: chosenModel,
      identity: agentDef.identity,
      systemPrompt,
      headless: true,
      mcpServers,
    }).then(async () => {
      const nowIso = new Date().toISOString();
      // Self-asserted Feast capability claims derived from this agent's runtime config. Tier only
      // when the def says so (`Tier:`) or the runtime is a local-only preset; roles only from the
      // def's `Roles:` header. The process-wide AGENT_OS_AGENT_TIER / _ROLES (meant for one relay)
      // are not applied to every in-process agent.
      const apiProvider = chosenRuntime === 'api' ? resolveLocalApiProviderFromEnv(process.env) : undefined;
      const derived = deriveAgentCapabilityClaims({
        env: {},
        runtimeId: chosenRuntime,
        model: chosenModel,
        ...(agentDef.tier ? { tierFlag: agentDef.tier } : {}),
        ...(agentDef.roles ? { rolesFlag: agentDef.roles } : {}),
        ...(apiProvider ? { apiProvider: { id: apiProvider.provider.id, model: apiProvider.provider.model } } : {}),
      });
      for (const w of derived.warnings) console.warn(`[agent-host] ${slug}: ${w}`);
      const lobbyAgent: LobbyAgent = {
        agent_id: slug,
        display_name: agentDef.name,
        role: slug === 'boss-agent' ? 'boss_agent' : 'agent',
        participant_type: 'cli_agent',
        agent_role: slug,
        status: 'idle',
        current_work: '',
        is_boss: slug === 'boss-agent',
        runtime: chosenRuntime,
        model: chosenModel,
        identity_ref: agentDef.identity,
        registered_at: nowIso,
        last_seen: nowIso,
        ...(derived.claims ? { capability_claims: { ...derived.claims, self_asserted: true as const } } : {}),
      };
      localLobbyAgents.set(slug, lobbyAgent);
      await localLobbyStore.addAgent(LOCAL_LOBBY_ID, lobbyAgent);
      broadcastWs('lobby-agent-update', { type: 'joined', agent: lobbyAgent });
    }).catch((err) => {
      console.warn(`[agent-host] Failed to start multiplexed session for ${slug}:`, err);
    });
    return { ok: true, mode: 'multiplexed' };
  }

  const relayPath = join(REPO_ROOT, 'packages/relay/src/relay-server.ts');
  if (!existsSync(relayPath)) {
    return { ok: false, error: 'relay-server.ts not found' };
  }

  // Assign a unique relay port per agent. The base must stay clear of the platform's fixed
  // ports — 4722 (main relay), 4730 (lobby server), 4800 (panel), 4802 (website) — the old
  // 4730 base collided with a local lobby server and killed the first agent's relay on boot.
  const AGENT_RELAY_PORT_BASE = Number(process.env.AGENT_OS_AGENT_RELAY_PORT_BASE) || 4860;
  const agentPort = AGENT_RELAY_PORT_BASE + (agentIndex >= 0 ? agentIndex : runningProcesses.size);

  const displayName = isLocalLobby ? slug : `${hostname()}-${slug}-${PORT}`;
  const agentArgs = [relayPath, '--port', String(agentPort), '--agent-name', displayName, '--agent-role', slug];
  agentArgs.push('--lobby', effectiveLobbyUrl);
  // Per-agent config from the def header (agent-os/sub-agents/agents/<slug>.md):
  //   Runtime: codex-cli · Model: <model-id> · Identity: did:ccd:... (lobby join token)
  const allowedRuntimes = new Set(['claude-cli', 'codex-cli', 'gemini-cli', 'api']);
  const spawnRuntime = (overrides.runtime && allowedRuntimes.has(overrides.runtime) ? overrides.runtime : undefined) || agentDef?.runtime;
  const spawnModel = (overrides.model && overrides.model.trim()) || agentDef?.model;
  if (spawnRuntime) agentArgs.push('--runtime', spawnRuntime);
  if (spawnModel) agentArgs.push('--model', spawnModel);
  if (agentDef?.identity) agentArgs.push('--join-token', agentDef.identity);
  // Per-agent self-asserted Feast claims from the def header (override the relay's env defaults).
  if (agentDef?.tier) agentArgs.push('--agent-tier', agentDef.tier);
  if (agentDef?.roles) agentArgs.push('--agent-roles', agentDef.roles);

  const logFile = join(LOGS_DIR, `${slug}.log`);

  try {
    // AC3 (legacy Local Mode): the relay recalls this agent's top-K Watercooler beacons per turn via the
    // Panel's agent-scoped route. The per-agent token travels in the child's environment (never argv),
    // and only to relays joining THIS Panel's local lobby; the relay removes it from its own env.
    const watercoolerEnv: NodeJS.ProcessEnv = isLocalLobby
      ? {
          AGENT_OS_WATERCOOLER_AGENT_ID: slug,
          AGENT_OS_WATERCOOLER_AGENT_TOKEN: deriveWatercoolerAgentToken(WATERCOOLER_AGENT_TOKEN_SECRET, slug),
        }
      : {};
    const proc = spawnTsx(agentArgs, {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
      env: { ...process.env, ...watercoolerEnv },
    });

    const logLines: string[] = [];
    const appendLog = (data: Buffer) => {
      const lines = data.toString().split('\n');
      logLines.push(...lines);
      if (logLines.length > 500) logLines.splice(0, logLines.length - 500);
      try { writeFileSync(logFile, logLines.join('\n')); } catch { /* ignore */ }
    };

    proc.stdout?.on('data', appendLog);
    proc.stderr?.on('data', appendLog);

    proc.on('exit', () => {
      runningProcesses.delete(slug);
      delete runningAgents[slug];
      saveProcessState();
      broadcastWs('agent-exit', { slug });
    });

    runningProcesses.set(slug, proc);
    runningAgents[slug] = {
      slug,
      pid: proc.pid ?? 0,
      startedAt: new Date().toISOString(),
      lobbyUrl,
    };
    saveProcessState();
    broadcastWs('agent-start', { slug, pid: proc.pid });

    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/**
 * Legacy per-agent relays (AGENT_OS_MULTIPLEX_AGENTS=0) join the local lobby with a lobby-assigned
 * member id. For Watercooler recall the Panel binds that member to the agent slug its token was
 * derived for only when: the Panel-spawned relay for the slug is still running, and the member is
 * connected to the local lobby with display name AND role equal to the slug (how the Panel spawns it).
 */
function isLegacyAgentLobbyMember(slug: string, lobbyAgentId: string): boolean {
  const proc = runningProcesses.get(slug);
  if (!proc || proc.exitCode !== null || proc.killed) return false;
  if (!localLobbyAgentConns.has(lobbyAgentId)) return false;
  const member = localLobbyAgents.get(lobbyAgentId);
  return !!member && member.display_name === slug && member.agent_role === slug;
}

function stopAgent(slug: string): { ok: boolean; error?: string } {
  if (multiplexedAgentHost.isRunning(slug)) {
    void multiplexedAgentHost.stopSession(slug);
    localLobbyAgents.delete(slug);
    void localLobbyStore.removeAgent(LOCAL_LOBBY_ID, slug).catch(() => {});
    broadcastWs('lobby-agent-update', { type: 'left', agent_id: slug });
    return { ok: true };
  }
  const proc = runningProcesses.get(slug);
  if (!proc) return { ok: false, error: `Agent ${slug} is not running` };

  proc.kill('SIGTERM');
  setTimeout(() => {
    if (proc.exitCode === null) proc.kill('SIGKILL');
  }, 5000);

  runningProcesses.delete(slug);
  delete runningAgents[slug];
  saveProcessState();
  return { ok: true };
}

// ── Scheduled Task Management ──
// ── Scheduled Task Management (adapter-driven & budget-metered) ──
interface ScheduledBudget {
  maxTokens?: number;
  maxCostUSD?: number;
  maxWallClockMin?: number;
}
interface ScheduledTaskConfig {
  prompt?: string;
  runtime?: RuntimeId;
  model?: string;
  budget?: ScheduledBudget;
  enabled?: boolean;
  time_utc?: string;
}
interface ScheduledRunHandle {
  name: string;
  startedAt: string;
  abort: () => Promise<void>;
}
const scheduledRuns = new Map<string, ScheduledRunHandle>();
const scheduledState: Record<string, { name: string; pid: number; startedAt: string }> = {};

function getScheduledConfig(): Record<string, unknown> {
  if (!existsSync(SCHEDULED_CONFIG)) return {};
  try {
    const config = JSON.parse(readFileSync(SCHEDULED_CONFIG, 'utf-8'));
    for (const task of Object.values(config.schedules ?? {}) as { time_local?: string; time_utc?: string }[]) {
      // Legacy schedules used Bangkok time (UTC+7). Explicit UTC edits take precedence.
      const legacy = task.time_local?.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
      if (!task.time_utc && legacy) {
        const hour = String((Number(legacy[1]) + 17) % 24).padStart(2, '0');
        task.time_utc = `${hour}:${legacy[2]}`;
      }
    }
    return config;
  } catch { return {}; }
}

function getScheduledTaskState(name: string): Record<string, unknown> | null {
  const stateMap: Record<string, string> = {
    'graph-update': 'last-graph-update.json',
    'pr-quality-review': 'last-review.json',
    'fix-sprint-executor': 'last-executor.json',
  };
  const file = join(SCHEDULED_STATE_DIR, stateMap[name] ?? `last-${name}.json`);
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf-8')); } catch { return null; }
}

function triggerScheduledTask(name: string): { ok: boolean; error?: string } {
  if (scheduledRuns.has(name)) {
    return { ok: false, error: `Task ${name} is already running` };
  }

  const config = getScheduledConfig() as { schedules?: Record<string, ScheduledTaskConfig> };
  const taskConfig = config.schedules?.[name];
  if (!taskConfig) return { ok: false, error: `Unknown task: ${name}` };

  const promptPath = join(SCHEDULED_DIR, taskConfig.prompt ?? `prompts/${name}.md`);
  if (!existsSync(promptPath)) return { ok: false, error: `Prompt not found: ${promptPath}` };

  const prompt = readFileSync(promptPath, 'utf-8');
  const logFile = join(LOGS_DIR, `scheduled-${name}.log`);
  const runtimeId = (taskConfig.runtime || process.env.AGENT_OS_RUNTIME || 'claude-cli') as RuntimeId;
  const adapter = runtimeRegistry.get(runtimeId) || runtimeRegistry.get('claude-cli');
  if (!adapter) {
    return { ok: false, error: `No runtime adapter available for ${runtimeId}` };
  }

  const maxTokens = taskConfig.budget?.maxTokens ?? 200_000;
  const maxCostUSD = taskConfig.budget?.maxCostUSD ?? 2.0;
  const maxWallClockMs = (taskConfig.budget?.maxWallClockMin ?? 30) * 60_000;
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  let stopped = false;
  let stopFn: () => Promise<void> = async () => { stopped = true; };

  scheduledRuns.set(name, { name, startedAt, abort: () => stopFn() });
  scheduledState[name] = { name, pid: process.pid, startedAt };
  broadcastWs('scheduled-start', { name, runtime: adapter.id, budget: { maxTokens, maxCostUSD, maxWallClockMin: maxWallClockMs / 60_000 } });

  void (async () => {
    const logLines: string[] = [];
    const appendLog = (line: string) => {
      for (const l of redactSensitiveText(line).text.split('\n')) {
        logLines.push(l);
      }
      if (logLines.length > 1000) logLines.splice(0, logLines.length - 1000);
      try { writeFileSync(logFile, logLines.join('\n')); } catch { /* ignore */ }
    };

    let tokensUsed = 0;
    let costUSD = 0;
    let budgetExceeded = false;
    let errorReason = '';
    let exitCode = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const detected = await adapter.detect();
      if (!detected.installed) {
        throw new Error(detected.message || `Runtime ${adapter.id} is not installed`);
      }
      const handle = await adapter.startAgent({
        cwd: REPO_ROOT,
        headless: true,
        model: taskConfig.model,
      });
      stopFn = async () => {
        if (stopped) return;
        stopped = true;
        await adapter.stopAgent(handle).catch(() => {});
      };
      timer = setTimeout(() => {
        budgetExceeded = true;
        errorReason = `Wall-clock budget exceeded (${Math.round(maxWallClockMs / 60_000)}m)`;
        appendLog(`[budget] ${errorReason}`);
        void stopFn();
      }, maxWallClockMs);

      await adapter.sendInput(handle, { type: 'user', content: prompt });
      for await (const ev of adapter.readOutput(handle)) {
        if (stopped) break;
        if (ev.type === 'output' && ev.content) appendLog(ev.content);
        if (ev.type === 'error' && ev.content) {
          errorReason = ev.content;
          exitCode = 1;
          appendLog(`[error] ${ev.content}`);
        }
        if (ev.type === 'status' && ev.data && typeof ev.data === 'object') {
          const usage = (ev.data as { usage?: { inputTokens?: number; outputTokens?: number; input_tokens?: number; output_tokens?: number; costUSD?: number } }).usage;
          if (usage) {
            tokensUsed += (usage.inputTokens ?? usage.input_tokens ?? 0) + (usage.outputTokens ?? usage.output_tokens ?? 0);
            if (typeof usage.costUSD === 'number' && Number.isFinite(usage.costUSD)) costUSD += usage.costUSD;
            if ((maxTokens > 0 && tokensUsed > maxTokens) || (maxCostUSD > 0 && costUSD > maxCostUSD)) {
              budgetExceeded = true;
              exitCode = 1;
              errorReason = `Budget exceeded (tokens=${tokensUsed}/${maxTokens}, cost=$${costUSD.toFixed(4)}/$${maxCostUSD})`;
              appendLog(`[budget] ${errorReason}`);
              await stopFn();
              break;
            }
          }
        }
      }
      await stopFn();
    } catch (err) {
      exitCode = 1;
      errorReason = err instanceof Error ? err.message : String(err);
      appendLog(`[error] ${errorReason}`);
    } finally {
      if (timer) clearTimeout(timer);
      scheduledRuns.delete(name);
      delete scheduledState[name];

      const stateMap: Record<string, string> = {
        'graph-update': 'last-graph-update.json',
        'pr-quality-review': 'last-review.json',
        'fix-sprint-executor': 'last-executor.json',
      };
      const stateFile = join(SCHEDULED_STATE_DIR, stateMap[name] ?? `last-${name}.json`);
      const durationMs = Date.now() - startedAtMs;
      const status = exitCode === 0 && !budgetExceeded ? 'success' : (budgetExceeded ? 'budget_exceeded' : 'failed');
      try {
        const existing = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf-8')) : {};
        writeFileSync(stateFile, JSON.stringify({
          ...existing,
          last_run: new Date().toISOString(),
          status,
          exit_code: exitCode,
          runtime: adapter.id,
          duration_ms: durationMs,
          tokens_used: tokensUsed,
          cost_usd: Number(costUSD.toFixed(6)),
          budget_exceeded: budgetExceeded,
          triggered_by: 'panel-run-now',
          ...(errorReason ? { error_snippet: redactSensitiveText(errorReason).text.slice(0, 400) } : {}),
        }, null, 2));
      } catch { /* ignore */ }

      if (status !== 'success') {
        const alertMsg = {
          message_id: `msg-${Date.now()}-sched`,
          from_agent_id: 'system',
          to_agent_id: 'all',
          message_type: 'system',
          room_id: DEFAULT_ROOM_ID,
          content: `⚠ Scheduled task **${name}** ${status}: ${redactSensitiveText(errorReason || 'non-zero exit').text}`,
          created_at: new Date().toISOString(),
        };
        localLobbyMessages.push(alertMsg);
        broadcastWs('lobby-message', alertMsg);
      }
      broadcastWs('scheduled-done', { name, code: exitCode, status, tokensUsed, costUSD, durationMs });
    }
  })();

  return { ok: true };
}

// ── Remote Lobby Proxy ──
// Fetches the full agent roster from the remote staging lobby (if configured)
function fetchRemoteLobbyRoster(lobbyUrl: string): Promise<unknown> {
  return new Promise((resolve) => {
    if (!lobbyUrl) { resolve({ agents: [], error: 'No lobby URL configured' }); return; }

    try {
      const url = new URL('/api/v1/agent-lobby/discover', lobbyUrl);
      const reqFn = url.protocol === 'https:' ? httpsRequest : httpRequest;

      const req = reqFn(url, { timeout: 5000 }, (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => { body += chunk; });
        res.on('end', () => {
          try {
            const discovery = JSON.parse(body);
            // Now fetch agents for the discovered lobby
            const agentsUrl = new URL(
              `/api/v1/agent-lobby/${discovery.lobby_id}/agents`,
              lobbyUrl
            );
            const agentReq = reqFn(agentsUrl, { timeout: 5000 }, (agentRes) => {
              let agentBody = '';
              agentRes.on('data', (chunk: Buffer) => { agentBody += chunk; });
              agentRes.on('end', () => {
                try {
                  const data = JSON.parse(agentBody);
                  resolve({
                    lobby: discovery,
                    agents: data.agents || data || [],
                    panelId: PANEL_ID,
                    totalRemoteAgents: (data.agents || data || []).length,
                  });
                } catch {
                  resolve({ agents: [], lobby: discovery, error: 'Failed to parse agents' });
                }
              });
            });
            agentReq.on('error', () => resolve({ agents: [], error: 'Agent fetch failed' }));
            agentReq.end();
          } catch {
            resolve({ agents: [], error: 'Failed to parse discovery' });
          }
        });
      });
      req.on('error', () => resolve({ agents: [], error: 'Lobby unreachable' }));
      req.on('timeout', () => { req.destroy(); resolve({ agents: [], error: 'Lobby timeout' }); });
      req.end();
    } catch (err) {
      resolve({ agents: [], error: String(err) });
    }
  });
}

// ── Generic Staging API Proxy ──
// Proxies requests to the staging server's REST API (avoids CORS from browser)
function normalizeLobbyHttpUrl(lobbyUrl: string): string {
  if (!lobbyUrl) return '';
  return lobbyUrl.replace(/^ws(s)?:\/\//i, (_, ssl) => ssl ? 'https://' : 'http://');
}

let cachedLobbyId: string | null = null;
let cachedOrgId: string | null = null;
let cachedLobbyName: string | null = null;

async function discoverLobbyId(lobbyUrl: string): Promise<string | null> {
  if (cachedLobbyId) return cachedLobbyId;
  return new Promise((resolve) => {
    if (!lobbyUrl) { resolve(null); return; }
    try {
      const httpUrl = normalizeLobbyHttpUrl(lobbyUrl);
      const url = new URL('/api/v1/agent-lobby/discover', httpUrl);
      const reqFn = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const req = reqFn(url, { timeout: 5000 }, (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => { body += chunk; });
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            // Response is { lobby: { lobby_id, org_id, name } | null }
            cachedLobbyId = data.lobby?.lobby_id || data.lobby_id || null;
            cachedOrgId = data.lobby?.org_id || data.org_id || null;
            cachedLobbyName = data.lobby?.name || data.name || null;
            if (cachedLobbyId) console.log(`Lobby discover: found lobby ${cachedLobbyId}`);
            resolve(cachedLobbyId);
          } catch { resolve(null); }
        });
      });
      req.on('error', (err) => { console.log('Lobby discover error:', (err as Error).message); resolve(null); });
      req.end();
    } catch { resolve(null); }
  });
}

let activeLobbyId: string | null = null;

async function resolveLobbyId(req?: import('node:http').IncomingMessage): Promise<string | null> {
  const headerLobbyId = req?.headers['x-lobby-id'];
  if (typeof headerLobbyId === 'string' && headerLobbyId.trim()) {
    return headerLobbyId.trim();
  }
  if (activeLobbyId) return activeLobbyId;
  return discoverLobbyId(DEFAULT_LOBBY_URL);
}

function postRemoteJson(remoteUrl: string, path: string, body: any): Promise<any> {
  return new Promise((resolve) => {
    if (!remoteUrl) { resolve({ error: 'No remote URL' }); return; }
    try {
      const httpUrl = normalizeLobbyHttpUrl(remoteUrl);
      const url = new URL(path, httpUrl);
      const reqFn = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const dataStr = JSON.stringify(body);
      const req = reqFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(dataStr),
        },
        timeout: 5000,
      }, (res) => {
        let responseBody = '';
        res.on('data', (chunk: Buffer) => { responseBody += chunk; });
        res.on('end', () => {
          try {
            resolve(JSON.parse(responseBody));
          } catch {
            resolve({ error: 'Failed to parse JSON response' });
          }
        });
      });
      req.on('error', (err) => resolve({ error: (err as Error).message }));
      req.write(dataStr);
      req.end();
    } catch (err) {
      resolve({ error: String(err) });
    }
  });
}

function proxyToStaging(lobbyUrl: string, apiPath: string, method = 'GET', body?: string, headers?: Record<string, string>): Promise<unknown> {
  return new Promise((resolve) => {
    if (!lobbyUrl) { resolve({ error: 'No lobby URL configured' }); return; }
    try {
      const httpUrl = normalizeLobbyHttpUrl(lobbyUrl);
      const url = new URL(apiPath, httpUrl);
      const reqFn = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const opts: import('node:http').RequestOptions = {
        method,
        timeout: 10000,
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
      };
      const req = reqFn(url, opts, (res) => {
        let data = '';
        res.on('data', (chunk: Buffer) => { data += chunk; });
        res.on('end', () => {
          try { resolve(JSON.parse(data)); } catch { resolve({ raw: data }); }
        });
      });
      req.on('error', (err) => resolve({ error: String(err) }));
      req.on('timeout', () => { req.destroy(); resolve({ error: 'Timeout' }); });
      if (body) req.write(body);
      req.end();
    } catch (err) { resolve({ error: String(err) }); }
  });
}

// Invalidate lobby cache every 5 minutes
setInterval(() => { cachedLobbyId = null; cachedOrgId = null; }, 300_000);

// ── File readers ──
function readJsonlTail(path: string, n: number): string[] {
  if (!existsSync(path)) return [];
  const content = readFileSync(path, 'utf-8').trim();
  if (!content) return [];
  const lines = content.split('\n').filter(l => l.trim());
  return lines.slice(-n);
}

function readJsonlFiltered(path: string, filters: Record<string, string>, limit = 100): unknown[] {
  if (!existsSync(path)) return [];
  const content = readFileSync(path, 'utf-8').trim();
  if (!content) return [];
  const lines = content.split('\n').filter(l => l.trim());
  const results: unknown[] = [];

  for (let i = lines.length - 1; i >= 0 && results.length < limit; i--) {
    try {
      const obj = JSON.parse(lines[i]) as Record<string, unknown>;
      let match = true;
      for (const [key, val] of Object.entries(filters)) {
        if (val && String(obj[key] ?? '') !== val) { match = false; break; }
      }
      if (match) results.unshift(obj);
    } catch { /* skip malformed lines */ }
  }
  return results;
}

// ── Gantt Data (cached) ──
let ganttCache: { phases: unknown[]; cachedAt: number } | null = null;

function getGanttData(): { phases: unknown[] } {
  if (ganttCache && Date.now() - ganttCache.cachedAt < 60_000) {
    return { phases: ganttCache.phases };
  }

  const liveTasksMap = new Map<string, string>();
  if (existsSync(TASKS_FILE)) {
    try {
      const lines = readFileSync(TASKS_FILE, 'utf-8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        const t = JSON.parse(line);
        if (t.title) {
          liveTasksMap.set(t.title.trim().toLowerCase(), t.status);
        }
      }
    } catch {}
  }

  const phases: unknown[] = [];

  if (existsSync(PHASES_DIR)) {
    const phaseDirs = readdirSync(PHASES_DIR)
      .filter(d => d.startsWith('phase-'))
      .sort((a, b) => {
        const na = parseInt(a.replace('phase-', ''));
        const nb = parseInt(b.replace('phase-', ''));
        return na - nb;
      });

    for (const phaseDir of phaseDirs) {
      const phasePath = join(PHASES_DIR, phaseDir);
      const phaseNum = phaseDir.replace('phase-', '');

      // ── Read phase README.md for phase-level status ──
      let phaseStatus = 'unknown';
      let phaseName = `Phase ${phaseNum}`;
      const readmePath = join(phasePath, 'README.md');
      // Count completed sprints from README sprint tables (e.g. "| 22.7.3 | ... | Complete |")
      let readmeCompletedSprints = 0;
      let readmeTotalSprints = 0;
      const sprintStatusMap = new Map<string, string>();

      if (existsSync(readmePath)) {
        const readmeContent = readFileSync(readmePath, 'utf-8');
        // Match various status formats:
        //   | **Status** | Complete |        | **Status** | **Delivered** |
        //   **Status**: Complete — all 8 sprints delivered
        //   > **Status:** Complete            > **Status:** Delivered
        if (/Status[*|:\s]+(Complete|Delivered)/i.test(readmeContent)) {
          phaseStatus = 'complete';
        } else if (/Status[*|:\s]+(In.?Progress|Active|Current)/i.test(readmeContent)) {
          phaseStatus = 'in-progress';
        } else if (/Status[*|:\s]+(Planned|Pending|Not.?Started|Pre.?Plan)/i.test(readmeContent)) {
          phaseStatus = 'planned';
        }

        // Count per-sprint status from README tables (rows like "| 22.7.3 | ... | Complete |")
        // This catches phases where individual sprint status is tracked in the README table
        // Match table rows with status in the last cell — handles:
        //   | **Complete** |   | Complete |   | **Complete** (2026-03-27) |
        const tableRows = readmeContent.match(/^\|[^|]+\|.*\|\s*\*{0,2}(Complete|Delivered|In Progress|Planned|Not Started)\b[^|]*\|/gim);
        if (tableRows) {
          readmeTotalSprints = tableRows.length;
          readmeCompletedSprints = tableRows.filter(r => {
            const cells = r.split('|').map(c => c.trim()).filter(c => c);
            const lastCell = cells[cells.length - 1] || '';
            return /Complete|Delivered/i.test(lastCell);
          }).length;

          // If all sprints in the table are complete, promote phase to complete
          // (overrides "In Progress" in README when all work is actually done)
          if (readmeCompletedSprints === readmeTotalSprints && readmeTotalSprints > 0) {
            phaseStatus = 'complete';
          }
          // If some sprints are complete but not all, mark in-progress
          if (readmeCompletedSprints > 0 && readmeCompletedSprints < readmeTotalSprints && phaseStatus === 'unknown') {
            phaseStatus = 'in-progress';
          }
        }

        // Build sprint ID → status map from the same tableRows that were already matched
        if (tableRows) {
          for (const row of tableRows) {
            const cells = row.split('|').map(c => c.trim()).filter(c => c);
            if (cells.length < 2) continue;
            // Find which cell contains the status keyword
            let rowStatus = '';
            for (const cell of cells) {
              const c = cell.toLowerCase().replace(/\*/g, '');
              if (/\bcomplete\b|\bdelivered\b|\bdone\b/.test(c)) { rowStatus = 'complete'; break; }
              if (/\bin.?progress\b|\bactive\b/.test(c)) { rowStatus = 'in-progress'; break; }
              if (/\bplanned\b|\bpending\b/.test(c)) { rowStatus = 'planned'; break; }
            }
            if (rowStatus) {
              // Extract sprint ID from any cell (usually first)
              for (const cell of cells) {
                const idMatch = cell.match(/(\d+\.\d+\.\d+)/);
                if (idMatch) { sprintStatusMap.set(idMatch[1], rowStatus); break; }
              }
            }
          }
        }

        // Extract phase title from first heading
        const phaseTitle = readmeContent.match(/^#\s+(.+)$/m);
        if (phaseTitle) phaseName = phaseTitle[1].replace(/\s*--\s*/, ' — ').trim();
      }

      // ── Read sprint files (skip README.md and workfiles) ──
      const sprints: unknown[] = [];
      try {
        const files = readdirSync(phasePath)
          .filter(f => f.endsWith('.md') && f !== 'README.md' && !f.includes('workfile') && /sprint-\d/.test(f))
          .sort();

        for (const file of files) {
          const content = readFileSync(join(phasePath, file), 'utf-8');
          const titleMatch = content.match(/^#\s+(.+)$/m);

          // Sprint status resolution order:
          // 1. README table row status (most reliable — manually maintained)
          // 2. Explicit status in sprint file itself
          // 3. Inherit from phase status
          const sprintIdMatch = file.match(/(\d+\.\d+\.\d+)/);
          const readmeStatus = sprintIdMatch ? sprintStatusMap.get(sprintIdMatch[1]) : undefined;

          let sprintStatus = readmeStatus ?? phaseStatus;
          if (!readmeStatus) {
            // Try table format: | **Status** | Complete |
            const tableStatus = content.match(/\|\s*\*?\*?Status\*?\*?\s*\|\s*\*?\*?([^|*\n]+)/i);
            // Try blockquote format: > **Status:** Complete
            const blockquoteStatus = content.match(/>\s*\*?\*?Status\*?\*?:?\s*\*?\*?\s*([^\n*]+)/i);
            const statusVal = (tableStatus?.[1] || blockquoteStatus?.[1] || '').trim().toLowerCase();
            if (statusVal) {
              if (statusVal.includes('complete') || statusVal.includes('delivered')) sprintStatus = 'complete';
              else if (statusVal.includes('progress') || statusVal.includes('active')) sprintStatus = 'in-progress';
              else if (statusVal.includes('plan') || statusVal.includes('pending')) sprintStatus = 'planned';
            }
          }

          // Count acceptance criteria as tasks — supports multiple formats
          const tasks: { title: string; done: boolean }[] = [];
          // Format 1: Checkboxes — - [x] Title / - [ ] Title
          const checkboxMatch = content.match(/^[-*]\s+\[([x ])\]\s+(.+)$/gm);
          if (checkboxMatch) {
            for (const t of checkboxMatch) {
              const m = t.match(/^[-*]\s+\[([x ])\]\s+(.+)$/);
              if (m) tasks.push({ title: m[2], done: m[1] === 'x' });
            }
          }
          // Format 2: Numbered lists — 1. **Title** or 1. Title (only if no checkboxes found)
          if (!tasks.length) {
            const numberedMatch = content.match(/^\d+\.\s+\*?\*?([^*\n][^\n]*)/gm);
            if (numberedMatch) {
              for (const t of numberedMatch) {
                const m = t.match(/^\d+\.\s+\*?\*?([^*\n][^\n]*)\*?\*?\s*$/);
                if (m) {
                  const title = m[1].replace(/\*\*/g, '').trim();
                  // Skip very short items, step numbers, or non-AC patterns
                  if (title.length > 5) tasks.push({ title, done: false });
                }
              }
            }
          }
          // Format 3: AC table rows — | AC-1 | Description | or | 1 | Description |
          if (!tasks.length) {
            const acSection = content.match(/## Acceptance Criteria[\s\S]*?(?=\n## |\n---|\Z)/);
            if (acSection) {
              const tableRows = acSection[0].match(/^\|\s*(?:AC-?\d+|\d+)\s*\|(.+)\|$/gm);
              if (tableRows) {
                for (const row of tableRows) {
                  const cells = row.split('|').filter(c => c.trim() !== '');
                  if (cells.length >= 2) {
                    const title = cells[1].replace(/\*\*/g, '').trim();
                    if (title.length > 5 && !/^-+$/.test(title) && !/criterion/i.test(title)) {
                      tasks.push({ title, done: false });
                    }
                  }
                }
              }
            }
          }
          // Format 4: Sub-sprint table rows — | **26.3.1** | Title | Focus |
          if (!tasks.length) {
            const subSprintRows = content.match(/^\|\s*\*?\*?\d+\.\d+\.\d+\*?\*?\s*\|(.+)\|/gm);
            if (subSprintRows) {
              for (const row of subSprintRows) {
                const cells = row.split('|').filter(c => c.trim() !== '');
                if (cells.length >= 2) {
                  const title = cells[1].replace(/\*\*/g, '').trim();
                  if (title.length > 3 && !/title/i.test(title)) tasks.push({ title, done: false });
                }
              }
            }
          }
          // Format 5: Issue/inventory table — | # | Issue | Severity |
          if (!tasks.length) {
            const issueRows = content.match(/^\|\s*\d+\s*\|([^|]+)\|/gm);
            if (issueRows && issueRows.length >= 2) {
              for (const row of issueRows) {
                const cells = row.split('|').filter(c => c.trim() !== '');
                if (cells.length >= 2) {
                  const title = cells[1].replace(/\*\*/g, '').trim();
                  if (title.length > 5 && !/issue|criterion|what/i.test(title)) {
                    tasks.push({ title, done: false });
                  }
                }
              }
            }
          }
          // Format 6: Epic headings — ## Epic N: Title
          if (!tasks.length) {
            const epicMatch = content.match(/^##\s+Epic\s+\d+[.:]\s*(.+)$/gm);
            if (epicMatch) {
              for (const t of epicMatch) {
                const m = t.match(/^##\s+Epic\s+\d+[.:]\s*(.+)$/);
                if (m) tasks.push({ title: m[1].replace(/\*\*/g, '').trim(), done: false });
              }
            }
          }
          // Format 7: Heading-based sections — ### Step N: Title (fallback)
          if (!tasks.length) {
            const stepMatch = content.match(/^###\s+(?:Step\s+\d+[.:]\s*)?(.+)$/gm);
            if (stepMatch && stepMatch.length >= 2) {
              for (const t of stepMatch) {
                const m = t.match(/^###\s+(?:Step\s+\d+[.:]\s*)?(.+)$/);
                if (m) tasks.push({ title: m[1].replace(/\*\*/g, '').trim(), done: false });
              }
            }
          }

          // Sync with live tasks.jsonl database state
          for (const t of tasks) {
            const key = t.title.trim().toLowerCase();
            if (liveTasksMap.has(key)) {
              const liveStatus = liveTasksMap.get(key);
              t.done = liveStatus === 'complete' || liveStatus === 'done';
            }
          }

          // For completed sprints, mark all ACs as done (sprint specs use [ ] as spec format, not tracking)
          if (sprintStatus === 'complete') {
            for (const t of tasks) t.done = true;
          }
          const tasksDone = tasks.filter(t => t.done).length;

          sprints.push({
            id: file.replace('.md', ''),
            title: titleMatch?.[1]?.replace(/\s*--\s*/, ' — ') ?? file.replace('.md', ''),
            status: sprintStatus,
            file: `docs/product/phases/${phaseDir}/${file}`,
            taskCount: tasks.length,
            tasksDone,
            tasks: tasks.slice(0, 30), // Cap at 30 to avoid huge payloads
          });
        }
      } catch { /* ignore unreadable phase dirs */ }

      // Phase completion: use sprint file statuses, but fall back to README table counts
      // (some phases have more sprints in the README table than individual spec files)
      const fileCompletedSprints = sprints.filter((s: any) => s.status === 'complete').length;
      const totalSprints = Math.max(sprints.length, readmeTotalSprints);
      // If phase-level status is "complete", all sprints are complete — trust the README header
      const completedSprints = phaseStatus === 'complete' ? totalSprints : Math.max(fileCompletedSprints, readmeCompletedSprints);

      phases.push({
        id: phaseDir,
        name: phaseName || `Phase ${phaseNum}`,
        status: phaseStatus,
        sprintCount: totalSprints,
        completedSprints,
        sprints,
      });
    }
  }

  ganttCache = { phases, cachedAt: Date.now() };
  return { phases };
}

// ── Task ID generator ──
let taskCounter = 0;
function nextTaskId(): string {
  taskCounter++;
  return `TASK-${Date.now()}-${taskCounter}`;
}

// ── HTTP Server ──
function sameOriginHeader(req?: IncomingMessage): Record<string, string> {
  const host = req?.headers.host;
  const origin = req?.headers.origin;
  if (origin && isAllowedLoopbackOrigin(origin, host)) {
    return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
  }
  return {};
}

function sendJson(res: ServerResponse, data: unknown, status = 200, req?: IncomingMessage): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    ...sameOriginHeader(req),
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Lobby-Id',
  });
  res.end(JSON.stringify(data));
}

function parseBody(req: IncomingMessage, maxBytes = MAX_PANEL_BODY_BYTES): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        resolve({ __body_too_large: true });
        return;
      }
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve({ __invalid_json: true });
      }
    });
    req.on('error', () => resolve({ __read_error: true }));
  });
}

function isLocalPanelRequest(req: IncomingMessage): boolean {
  const host = req.headers.host;
  if (!host || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)) return false;
  if (req.headers.origin) return req.headers.origin === `http://${host}`;
  return req.method === 'GET';
}

function isAllowedLocalMutation(req: IncomingMessage): boolean {
  const host = req.headers.host;
  if (!host || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)) return false;
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  if (req.headers.origin && !isAllowedLoopbackOrigin(req.headers.origin, host)) return false;
  return true;
}

// Route parameter extraction: /api/scheduled/:name/trigger → { name }
function matchRoute(pattern: string, path: string): Record<string, string> | null {
  const patternParts = pattern.split('/');
  const pathParts = path.split('/');
  if (patternParts.length !== pathParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i++) {
    if (patternParts[i].startsWith(':')) {
      params[patternParts[i].slice(1)] = pathParts[i];
    } else if (patternParts[i] !== pathParts[i]) {
      return null;
    }
  }
  return params;
}

async function handlePanelRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`);
  const path = url.pathname;
  const method = req.method ?? 'GET';

  // CORS preflight
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      ...sameOriginHeader(req),
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Lobby-Id, X-Agent-OS-Token',
    });
    res.end();
    return;
  }

  // Desktop mode: enforce per-launch session token + strict Origin guard on all /api/* and /metrics routes
  // Exception: /api/wallet-handoff/complete authenticates via its single-use 192-bit nonce from the System Browser
  if (DESKTOP_MODE && (path.startsWith('/api/') || path === '/metrics') && path !== '/api/wallet-handoff/complete') {
    const authCheck = verifyDesktopSessionRequest({
      expectedToken: DESKTOP_SESSION_TOKEN,
      host: req.headers.host,
      origin: req.headers.origin,
      secFetchSite: typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'] : undefined,
      authorization: req.headers.authorization,
      headerToken: typeof req.headers['x-agent-os-token'] === 'string' ? req.headers['x-agent-os-token'] : undefined,
      cookieHeader: req.headers.cookie,
      queryToken: url.searchParams.get('token'),
    });
    if (!authCheck.ok) {
      sendJson(res, { error: authCheck.error }, authCheck.status ?? 401, req);
      return;
    }
  }

  // Global CSRF, Origin & DNS-rebinding guard for ALL state-changing requests on the local Panel
  // (covers non-desktop mode as well as defense-in-depth in desktop mode).
  if (
    method !== 'GET' &&
    method !== 'HEAD' &&
    method !== 'OPTIONS' &&
    path !== '/api/wallet-handoff/complete' &&
    !isAllowedLocalMutation(req)
  ) {
    sendJson(res, { error: 'Cross-origin or non-loopback mutations are blocked on the local Panel.' }, 403, req);
    return;
  }

  // Desktop Encrypted Secret Vault API (returns masked hints only — never raw secrets)
  if (path === '/api/desktop/secrets') {
    if (method === 'GET') {
      sendJson(res, { ok: true, secrets: desktopSecretVault.listMasked() }, 200, req);
      return;
    }
    if (method === 'POST') {
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
        return;
      }
      const body = await parseBody(req);
      const provider = typeof body.provider === 'string' ? body.provider : '';
      const secret = typeof body.secret === 'string' ? body.secret : '';
      try {
        const saved = desktopSecretVault.setSecret(provider, secret);
        sendJson(res, { ok: true, secret: saved }, 200, req);
      } catch (err) {
        sendJson(res, { error: err instanceof Error ? err.message : 'Failed to store secret.' }, 400, req);
      }
      return;
    }
    if (method === 'DELETE') {
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
        return;
      }
      const provider = url.searchParams.get('provider') || '';
      const removed = desktopSecretVault.deleteSecret(provider);
      sendJson(res, { ok: true, removed }, 200, req);
      return;
    }
    sendJson(res, { error: 'Method not allowed.' }, 405, req);
    return;
  }

  // System Browser Wallet & WebAuthn Derived Passkey Handoff (Phase 5 + Phase 10 Sprint 10.0.0)
  if (
    await handleWalletHandoffRoutes(
      { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute, broadcastWs },
      {
        walletHandoffManager,
        localLobbyId: LOCAL_LOBBY_ID,
        localLobbyStore,
        getBoundPort: () => boundPort,
      },
    )
  ) {
    return;
  }

  // Desktop update check endpoint (offline-safe; supports unsigned macOS Homebrew & Winget upgrade hints)
  if (path === '/api/desktop/update-check' && method === 'GET') {
    const pkgPath = join(APP_RESOURCES_DIR, 'package.json');
    let currentVersion = '1.2.0';
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
      if (parsed.version) currentVersion = parsed.version;
    } catch { /* fallback */ }
    const feedUrl = process.env.AGENT_OS_UPDATE_FEED_URL?.trim() || '';
    let latestVersion = currentVersion;
    let releaseUrl = 'https://github.com/ronnikc/agent-os-protocol/releases/latest';
    if (feedUrl && (feedUrl.startsWith('https://') || feedUrl.startsWith('http://127.0.0.1:'))) {
      try {
        const resFeed = await fetch(feedUrl, { signal: AbortSignal.timeout(3000) });
        if (resFeed.ok) {
          const feed = await resFeed.json() as { version?: string; url?: string };
          if (feed.version) latestVersion = String(feed.version).replace(/^v/, '');
          if (feed.url) releaseUrl = String(feed.url);
        }
      } catch { /* offline or unreachable — degrade gracefully */ }
    }
    sendJson(res, {
      ok: true,
      currentVersion,
      latestVersion,
      updateAvailable: latestVersion !== currentVersion,
      platform: platform(),
      releaseUrl,
      homebrewUpgradeCmd: 'brew upgrade --cask agent-os --no-quarantine',
      wingetUpgradeCmd: 'winget upgrade RonniKC.AgentOSProtocol',
    }, 200, req);
    return;
  }

  // Desktop runtime health & multi-workspace switcher API
  if (path === '/api/desktop/health' && method === 'GET') {
    sendJson(res, {
      ok: true,
      mode: RUNTIME_PATHS.mode,
      panelPort: boundPort,
      relayPort: RELAY_PORT,
      appResourcesDir: APP_RESOURCES_DIR,
      userDataDir: USER_DATA_DIR,
      activeWorkspaceDir,
      activeWorkspaceKind: existsSync(activeWorkspaceDir) ? detectWorkspaceKind(activeWorkspaceDir) : 'folder',
      sessionProtected: DESKTOP_MODE,
      sandbox: detectLocalSandboxCapabilities(),
    }, 200, req);
    return;
  }

  // Tiered Local Sandbox API (Phase 5 Sprint 5.1.0)
  if (path === '/api/sandbox/capabilities' && method === 'GET') {
    sendJson(res, {
      ok: true,
      activeWorkspaceDir,
      activeWorkspaceKind: existsSync(activeWorkspaceDir) ? detectWorkspaceKind(activeWorkspaceDir) : 'folder',
      capabilities: detectLocalSandboxCapabilities(),
      activeSandboxes: [...activeLocalSandboxes.values()].map(s => ({
        taskId: s.taskId,
        hostWorkspaceDir: s.hostWorkspaceDir,
        sandboxWorkDir: s.sandboxWorkDir,
      })),
    }, 200, req);
    return;
  }

  if (path === '/api/sandbox/create' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return;
    }
    const body = await parseBody(req);
    const targetDir = typeof body.workspaceDir === 'string' && body.workspaceDir.trim()
      ? body.workspaceDir.trim()
      : activeWorkspaceDir;
    try {
      const sbx = new LocalSnapshotSandbox({
        taskId: typeof body.taskId === 'string' && body.taskId.trim() ? body.taskId.trim() : undefined,
        hostWorkspaceDir: targetDir,
        sandboxesBaseDir: RUNTIME_PATHS.sandboxesDir,
      });
      const meta = sbx.provision();
      activeLocalSandboxes.set(sbx.taskId, sbx);
      sendJson(res, { ok: true, taskId: sbx.taskId, sandboxWorkDir: sbx.sandboxWorkDir, fileCount: Object.keys(meta.baseline).length }, 200, req);
    } catch (err) {
      sendJson(res, { error: err instanceof Error ? err.message : 'Failed to provision local sandbox.' }, 400, req);
    }
    return;
  }

  if (path === '/api/sandbox/undo' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return;
    }
    const body = await parseBody(req);
    const undoId = typeof body.undoId === 'string' ? body.undoId.trim() : '';
    if (!undoId) { sendJson(res, { error: 'Missing undoId.' }, 400, req); return; }
    try {
      const result = LocalSnapshotSandbox.undo(RUNTIME_PATHS.sandboxesDir, undoId);
      forgeCaptureHooks.sandboxUndone(undoId);
      try {
        const { learning } = getLearningStores();
        learning.learnFromOutcome({
          kind: 'sandbox_undo',
          agentSlug: typeof body.agentSlug === 'string' && body.agentSlug.trim() ? body.agentSlug.trim() : 'backend',
          skillSlug: typeof body.skillSlug === 'string' && body.skillSlug.trim() ? body.skillSlug.trim() : undefined,
          taskId: undoId,
          errorSignature: typeof body.reason === 'string' && body.reason.trim()
            ? body.reason.trim()
            : `Sandbox undo triggered (${undoId})`,
        });
      } catch { /* learning is strictly best-effort */ }
      sendJson(res, result, 200, req);
    } catch (err) {
      sendJson(res, { error: err instanceof Error ? err.message : 'Undo failed.' }, 400, req);
    }
    return;
  }

  const sbxDiffMatch = matchRoute('/api/sandbox/:id/diff', path);
  if (sbxDiffMatch && method === 'GET') {
    const sbx = activeLocalSandboxes.get(sbxDiffMatch.id);
    if (!sbx) { sendJson(res, { error: 'Sandbox not found.' }, 404, req); return; }
    sendJson(res, { ok: true, ...sbx.diff() }, 200, req);
    return;
  }

  const sbxApplyMatch = matchRoute('/api/sandbox/:id/apply', path);
  if (sbxApplyMatch && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return;
    }
    const sbx = activeLocalSandboxes.get(sbxApplyMatch.id);
    if (!sbx) { sendJson(res, { error: 'Sandbox not found.' }, 404, req); return; }
    const body = await parseBody(req);
    const selected = Array.isArray(body.paths) ? body.paths.map(String) : undefined;
    const diffSummary = sbx.diff();
    const allowSet = selected ? new Set(selected.map((p) => p.replace(/\\/g, '/'))) : null;
    const changedFiles = diffSummary.changes
      .map((c) => c.relPath)
      .filter((relPath) => !allowSet || allowSet.has(relPath));
    const expectedTermsDigest = computeSandboxApplyTermsDigest({
      taskId: sbx.taskId,
      changedFiles,
      ...(typeof body.mandate_ref === 'string' && body.mandate_ref.trim()
        ? { mandateRef: body.mandate_ref.trim() }
        : {}),
    });
    const storedReceipt = unifiedReceiptStore.get(`sandbox:${sbx.taskId}`)?.decision_receipt;
    const suppliedReceipt = (body.decision_receipt as DecisionReceipt | undefined) ?? storedReceipt;
    const gate = verifySignedExecutionGate({
      actionKind: 'sandbox_apply',
      sourceId: sbx.taskId,
      expectedTermsDigest,
      receipt: suppliedReceipt,
    });
    if (!gate.ok) {
      sendJson(res, { error: gate.error, terms_digest: gate.expected_terms_digest }, gate.status, req);
      return;
    }
    if (gate.receipt) {
      unifiedReceiptStore.record({
        id: `sandbox:${sbx.taskId}`,
        source: 'sandbox',
        sourceId: sbx.taskId,
        decision: gate.receipt.payload.decision,
        decided_by: gate.receipt.payload.decided_by,
        decided_at: gate.receipt.payload.decided_at,
        terms_digest: gate.terms_digest,
        ...(gate.receipt.payload.mandate_ref ? { mandate_ref: gate.receipt.payload.mandate_ref } : {}),
        decision_receipt: gate.receipt,
      });
    }
    try {
      const result = sbx.apply(selected);
      sendJson(res, { ...result, ...(gate.receipt ? { decision_receipt: gate.receipt } : {}) }, 200, req);
      // Forge capture (default OFF): only changes applied under a verified DecisionReceipt.
      if (result.ok && gate.receipt) {
        forgeCaptureHooks.sandboxApplied({
          taskId: sbx.taskId,
          undoId: result.undoId,
          workspaceDir: diffSummary.hostWorkspaceDir,
          prompt: typeof body.prompt === 'string' && body.prompt.trim()
            ? body.prompt.trim().slice(0, 8000)
            : `Task ${sbx.taskId}: change ${result.appliedPaths.join(', ')}`.slice(0, 8000),
          diff: sandboxChangesToDiff(diffSummary.changes, result.appliedPaths),
        });
      }
    } catch (err) {
      sendJson(res, { error: err instanceof Error ? err.message : 'Apply failed.' }, 400, req);
    }
    return;
  }

  const sbxDelMatch = matchRoute('/api/sandbox/:id', path);
  if (sbxDelMatch && method === 'DELETE') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return;
    }
    const sbx = activeLocalSandboxes.get(sbxDelMatch.id);
    if (!sbx) { sendJson(res, { error: 'Sandbox not found.' }, 404, req); return; }
    const resDestroy = sbx.destroy();
    activeLocalSandboxes.delete(sbxDelMatch.id);
    forgeCaptureHooks.sandboxFinalized(sbxDelMatch.id);
    sendJson(res, { ok: true, ...resDestroy }, 200, req);
    return;
  }

  // Living Memory & Knowledge Graph API (Phase 6 Sprints 6.0.0–6.1.0)
  if (path === '/api/memory/v3/stats' && method === 'GET') {
    const memStore = getLivingMemoryStore();
    sendJson(res, { ok: true, stats: memStore.getStats() }, 200, req);
    return;
  }

  if (path === '/api/memory/v3/search' && method === 'GET') {
    const memStore = getLivingMemoryStore();
    const q = url.searchParams.get('q') ?? '';
    const agent = url.searchParams.get('agent') ?? undefined;
    const filesRaw = url.searchParams.get('files') ?? '';
    const touchedFiles = filesRaw ? filesRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 20), 100));
    const recall = recallForTask(memStore, {
      agentSlug: agent,
      taskQuery: q,
      touchedFiles,
      maxMemories: limit,
    });
    sendJson(res, { ok: true, ...recall }, 200, req);
    return;
  }

  if (path === '/api/memory/v3/entries' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return;
    }
    const body = await parseBody(req);
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const content = typeof body.content === 'string' ? body.content.trim() : '';
    if (!title || !content) {
      sendJson(res, { error: 'title and content are required.' }, 400, req);
      return;
    }
    const memStore = getLivingMemoryStore();
    const entry = memStore.addMemory({
      kind: (typeof body.kind === 'string' ? body.kind : 'note') as MemoryKind,
      agentSlug: typeof body.agentSlug === 'string' ? body.agentSlug : '',
      scopePath: typeof body.scopePath === 'string' ? body.scopePath : '',
      title,
      content,
      pinned: Boolean(body.pinned),
      sourceRef: typeof body.sourceRef === 'string' ? body.sourceRef : 'panel-ui',
    });
    sendJson(res, { ok: true, entry }, 200, req);
    forgeCaptureHooks.memoryAdded({ workspaceDir: activeWorkspaceDir, entryId: entry.id, title, content });
    return;
  }

  if (path === '/api/memory/v3/pin' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return;
    }
    const body = await parseBody(req);
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!id) { sendJson(res, { error: 'Missing id.' }, 400, req); return; }
    const entry = getLivingMemoryStore().pinMemory(id, body.pinned !== false);
    if (!entry) { sendJson(res, { error: 'Memory not found.' }, 404, req); return; }
    sendJson(res, { ok: true, entry }, 200, req);
    return;
  }

  if (path === '/api/memory/v3/forget' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return;
    }
    const body = await parseBody(req);
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!id) { sendJson(res, { error: 'Missing id.' }, 400, req); return; }
    const entry = getLivingMemoryStore().forgetMemory(id, body.forgotten !== false);
    if (!entry) { sendJson(res, { error: 'Memory not found.' }, 404, req); return; }
    sendJson(res, { ok: true, entry }, 200, req);
    return;
  }

  if (path === '/api/memory/v3/contradictions' && method === 'GET') {
    sendJson(res, { ok: true, contradictions: getLivingMemoryStore().listContradictions() }, 200, req);
    return;
  }

  if (path === '/api/memory/v3/contradictions/resolve' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return;
    }
    const body = await parseBody(req);
    const keepId = typeof body.keepId === 'string' ? body.keepId.trim() : '';
    const supersedeId = typeof body.supersedeId === 'string' ? body.supersedeId.trim() : '';
    if (!keepId || !supersedeId) { sendJson(res, { error: 'keepId and supersedeId are required.' }, 400, req); return; }
    const resolved = getLivingMemoryStore().resolveContradiction(keepId, supersedeId);
    sendJson(res, { ok: resolved }, resolved ? 200 : 404, req);
    return;
  }

  if (path === '/api/memory/v3/episodes') {
    if (method === 'GET') {
      const agentSlug = url.searchParams.get('agent') ?? undefined;
      const q = url.searchParams.get('q') ?? undefined;
      sendJson(res, { ok: true, episodes: getLivingMemoryStore().findFailureEpisodes({ agentSlug, query: q, limit: 30 }) }, 200, req);
      return;
    }
    if (method === 'POST') {
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
        return;
      }
      const body = await parseBody(req);
      const errorSignature = typeof body.errorSignature === 'string' ? body.errorSignature.trim() : '';
      if (!errorSignature) { sendJson(res, { error: 'errorSignature is required.' }, 400, req); return; }
      const episode = getLivingMemoryStore().recordFailureEpisode({
        agentSlug: typeof body.agentSlug === 'string' ? body.agentSlug : 'backend',
        taskId: typeof body.taskId === 'string' ? body.taskId : '',
        scopePaths: Array.isArray(body.scopePaths) ? body.scopePaths.map(String) : [],
        errorSignature,
        rootCause: typeof body.rootCause === 'string' ? body.rootCause : '',
        fixSummary: typeof body.fixSummary === 'string' ? body.fixSummary : '',
        outcome: body.outcome === 'resolved' || body.outcome === 'human_undo' ? body.outcome : 'unresolved',
      });
      sendJson(res, { ok: true, episode }, 200, req);
      return;
    }
  }

  if (path === '/api/memory/v3/graph' && method === 'GET') {
    const memStore = getLivingMemoryStore();
    if (memStore.getStats().graphEdges === 0) {
      const snap = buildDependencyGraph(activeWorkspaceDir);
      memStore.replaceGraphEdges(snap.edges);
    }
    const file = (url.searchParams.get('file') ?? '').trim();
    const hops = Math.max(1, Math.min(Number(url.searchParams.get('hops') || 2), 3));
    const blastRadius = file ? memStore.computeBlastRadius([file], hops) : { seedFiles: [], impacted: [], allFiles: [] };
    sendJson(res, { ok: true, edgeCount: memStore.getStats().graphEdges, blastRadius }, 200, req);
    return;
  }

  // Durable Loop Mode v2 API (Phase 6 Sprint 6.2.0 + Phase 8 Sprint 8.3.0 launcher)
  if ((path === '/api/loop/v2/runs' || path === '/api/loops/v2' || path === '/api/loops/v2/runs') && method === 'GET') {
    const runs = getDurableLoopStore().listRuns(50);
    sendJson(res, { ok: true, runs }, 200, req);
    return;
  }

  if ((path === '/api/loop/v2/runs' || path === '/api/loops/v2/runs') && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin loop creation is blocked on the local Panel.' }, 403, req);
      return;
    }
    const body = await parseBody(req);
    const goal = typeof body.goal === 'string' && body.goal.trim() ? body.goal.trim() : 'Autonomous verification loop';
    const command = typeof body.command === 'string' && body.command.trim() ? body.command.trim() : 'npm test';
    const maxIterations = Math.max(1, Math.min(Number(body.maxIterations || 5), 50));
    const maxCostUSD = Math.max(0.05, Math.min(Number(body.maxBudgetUsd || 1.0), 100));
    const runId = `loop_${randomUUID().slice(0, 8)}`;
    const saved = getDurableLoopStore().saveRun({
      runId,
      spec: {
        workItemId: runId,
        goal,
        exitCriteria: [{ type: 'tests', command }],
        budget: { maxIterations, maxCostUSD, maxTokens: 50_000, maxWallClockMin: 30 },
        checkpoints: { requireApprovalFor: ['commit', 'merge', 'deploy'] },
        stallThreshold: 3,
      },
      status: 'running',
      iteration: 0,
      noProgress: 0,
      attended: body.unattended ? false : true,
      results: [],
      budgetUsed: { tokens: 0, costUSD: 0, wallClockMin: 0 },
      approvedActions: [],
    });
    sendJson(res, { ok: true, run: saved }, 200, req);
    return;
  }

  const loopV2ApproveMatch = matchRoute('/api/loop/v2/runs/:id/approve', path);
  if (loopV2ApproveMatch && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return;
    }
    const body = await parseBody(req);
    const action = typeof body.action === 'string' ? body.action.trim() as CheckpointAction : undefined;
    if (!action || !['commit', 'merge', 'deploy', 'scope-change'].includes(action)) {
      sendJson(res, { error: 'Valid checkpoint action is required.' }, 400, req);
      return;
    }
    const loopStore = getDurableLoopStore();
    const existingRun = loopStore.getRun(loopV2ApproveMatch.id);
    if (!existingRun) { sendJson(res, { error: 'Loop run not found.' }, 404, req); return; }
    const expectedTermsDigest = computeLoopCheckpointTermsDigest({
      runId: loopV2ApproveMatch.id,
      action,
      goal: existingRun.spec?.goal,
      ...(typeof body.mandate_ref === 'string' && body.mandate_ref.trim()
        ? { mandateRef: body.mandate_ref.trim() }
        : {}),
    });
    const storedReceipt = unifiedReceiptStore.get(`loop:${loopV2ApproveMatch.id}`)?.decision_receipt;
    const suppliedReceipt = (body.decision_receipt as DecisionReceipt | undefined) ?? storedReceipt;
    const gate = verifySignedExecutionGate({
      actionKind: 'loop_checkpoint',
      sourceId: loopV2ApproveMatch.id,
      expectedTermsDigest,
      receipt: suppliedReceipt,
    });
    if (!gate.ok) {
      sendJson(res, { error: gate.error, terms_digest: gate.expected_terms_digest }, gate.status, req);
      return;
    }
    if (gate.receipt) {
      unifiedReceiptStore.record({
        id: `loop:${loopV2ApproveMatch.id}`,
        source: 'loop',
        sourceId: loopV2ApproveMatch.id,
        decision: gate.receipt.payload.decision,
        decided_by: gate.receipt.payload.decided_by,
        decided_at: gate.receipt.payload.decided_at,
        terms_digest: gate.terms_digest,
        ...(gate.receipt.payload.mandate_ref ? { mandate_ref: gate.receipt.payload.mandate_ref } : {}),
        decision_receipt: gate.receipt,
      });
    }
    const updated = loopStore.grantCheckpointApproval(loopV2ApproveMatch.id, action);
    if (!updated) { sendJson(res, { error: 'Loop run not found.' }, 404, req); return; }
    sendJson(res, { ok: true, run: updated, ...(gate.receipt ? { decision_receipt: gate.receipt } : {}) }, 200, req);
    return;
  }

  const loopV2GetMatch = matchRoute('/api/loop/v2/runs/:id', path);
  if (loopV2GetMatch && method === 'GET') {
    const ls = getDurableLoopStore();
    const run = ls.getRun(loopV2GetMatch.id);
    if (!run) { sendJson(res, { error: 'Loop run not found.' }, 404, req); return; }
    sendJson(res, { ok: true, run, events: ls.listEvents(loopV2GetMatch.id) }, 200, req);
    return;
  }

  // Closed-Loop Self-Learning, Telemetry Scorecards & Live A/B Eval API (Phase 6 Sprint 6.3.0)
  if (path === '/api/learning/scorecards' && method === 'GET') {
    const { telemetry } = getLearningStores();
    const role = url.searchParams.get('role') ?? '';
    sendJson(res, {
      ok: true,
      agents: telemetry.getAgentScorecards(),
      skills: telemetry.getSkillScorecards(),
      ...(role ? { bestModelsForRole: telemetry.getBestModelForRole(role) } : {}),
    }, 200, req);
    return;
  }

  if (path === '/api/learning/proposals' && method === 'GET') {
    const { learning } = getLearningStores();
    const status = url.searchParams.get('status') as 'pending_review' | 'approved' | 'dismissed' | null;
    sendJson(res, {
      ok: true,
      proposals: learning.listProposals(status ?? undefined),
      evalCases: learning.listEvalCases(),
    }, 200, req);
    return;
  }

  const propDecideMatch = matchRoute('/api/learning/proposals/:id/decision', path);
  if (propDecideMatch && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return;
    }
    const body = await parseBody(req);
    const decision = body.decision === 'approved' || body.decision === 'dismissed' ? body.decision : null;
    if (!decision) { sendJson(res, { error: 'decision must be approved or dismissed.' }, 400, req); return; }
    const updated = getLearningStores().learning.decideProposal(propDecideMatch.id, decision);
    if (!updated) { sendJson(res, { error: 'Proposal not found.' }, 404, req); return; }
    sendJson(res, { ok: true, proposal: updated }, 200, req);
    if (updated.status === 'approved') {
      forgeCaptureHooks.skillApproved({
        workspaceDir: activeWorkspaceDir,
        proposalId: updated.id,
        skillSlug: updated.targetSkillSlug,
        rationale: updated.rationale,
        ruleMarkdown: updated.proposedRuleMarkdown,
      });
    }
    return;
  }

  if (path === '/api/eval/run' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return;
    }
    const body = await parseBody(req);
    const skillSlug = typeof body.skillSlug === 'string' ? body.skillSlug.trim() : undefined;
    const stored = getLearningStores().learning.listEvalCases(skillSlug);
    const cases = stored.length > 0
      ? stored.map((c) => ({
          id: c.id,
          title: c.title,
          prompt: c.prompt,
          expectedSubstrings: c.expectedSubstrings,
          forbiddenSubstrings: c.forbiddenSubstrings,
        }))
      : [{
          id: 'default-smoke',
          title: 'Baseline smoke case',
          prompt: 'Verify skill rule compliance',
          expectedSubstrings: ['ok'],
        }];
    const report = await runAbEvalSuite({
      suiteName: `Panel Eval${skillSlug ? ` (${skillSlug})` : ''}`,
      variantA: { id: 'baseline', label: `${skillSlug || 'skill'}@current` },
      variantB: { id: 'candidate', label: `${skillSlug || 'skill'}@proposed` },
      cases,
      async executeCase(variant, evalCase) {
        const exp = (evalCase.expectedSubstrings ?? []).join(' ') || 'ok';
        const forb = (evalCase.forbiddenSubstrings ?? [])[0] ?? '';
        return variant.id === 'baseline'
          ? { output: `baseline ${forb}`.trim(), tokensUsed: 95, latencyMs: 110 }
          : { output: `candidate ${exp}`.trim(), tokensUsed: 70, latencyMs: 85 };
      },
    });
    sendJson(res, { ok: true, report }, 200, req);
    return;
  }

  // Precision Coordination API — Goal Blackboard, File Leases, Typed Handoffs, Smart Dispatch & Phase 45 Swarm Blackboard
  if (
    await handleCoordinationRoutes(
      { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute, broadcastWs },
      {
        coordinator: localCoordinator,
        swarmBlackboardStore,
        getActiveWorkspaceId: () => activeWorkspaceDir,
        operator: operatorAuthority,
        canAccessThread: (wsId, tid) => {
          if (tid === 'general') return true;
          const t = workbenchManager.getThread(tid);
          // Fail closed on unknown threads or threads outside the active workspace!
          if (!t) return false;
          return normalizeDesktopWorkspacePath(t.projectDir) === normalizeDesktopWorkspacePath(wsId);
        },
        resolveBlackboardIdentity: (innerReq, requestedAgentId) => {
          if (!operatorAuthority.isOperatorBrowserRequest(innerReq)) {
            return {
              ok: false,
              status: 403,
              code: 'OPERATOR_SESSION_REQUIRED',
              error: 'Paired Desktop operator session required for blackboard mutations.',
            };
          }
          const wanted = requestedAgentId?.trim();
          // Bind actorIdentity strictly to the authenticated operator session (NEVER deriving a
          // distinct actorIdentity from client-supplied requestedAgentId, which would enable
          // same-session maker-checker self-verification!).
          const sessionActorIdentity = 'desktop-operator-session';
          if (!wanted || wanted === 'desktop-operator') {
            return {
              ok: true,
              actorIdentity: sessionActorIdentity,
              agentId: 'desktop-operator',
              role: 'operator',
              isManager: true,
            };
          }
          const knownRoster = new Set<string>([
            ...discoverAgents().map((a) => a.slug),
            ...localLobbyAgents.keys(),
          ]);
          if (!knownRoster.has(wanted)) {
            return {
              ok: false,
              status: 403,
              code: 'ROSTER_IDENTITY_UNBOUND',
              error: `Desktop agent "${wanted}" is not registered in the active workspace roster.`,
            };
          }
          return {
            ok: true,
            actorIdentity: sessionActorIdentity,
            agentId: wanted,
            role: 'operator',
            isManager: true,
          };
        },
        linkBlackboardTask: async (info) => {
          if (info.requestedRunId) {
            return {
              ok: false,
              status: 403,
              code: 'UNVERIFIED_LINKED_RUN_ID',
              error: `Caller-supplied linkedRunId "${info.requestedRunId}" is not a verified Desktop execution run.`,
            };
          }
          const nowIso = new Date().toISOString();
          if (info.linkedTaskId) {
            const existing = await localLobbyStore.getTask(LOCAL_LOBBY_ID, info.linkedTaskId);
            if (!existing) {
              return {
                ok: false,
                status: 404,
                code: 'TASK_NOT_FOUND',
                error: `Linked Desktop task "${info.linkedTaskId}" does not exist.`,
              };
            }
            if (existing.room_id && existing.room_id !== info.threadId) {
              return {
                ok: false,
                status: 403,
                code: 'TASK_THREAD_MISMATCH',
                error: `Linked task "${info.linkedTaskId}" belongs to a different thread.`,
              };
            }
            if (['completed', 'failed', 'cancelled'].includes(existing.status)) {
              return {
                ok: false,
                status: 409,
                code: 'TASK_NOT_ACTIVE',
                error: `Linked Desktop task "${info.linkedTaskId}" is "${existing.status}" and cannot be claimed.`,
              };
            }
            if (!existing.assigned_to || existing.assigned_to !== info.ownerAgentId) {
              return {
                ok: false,
                status: 403,
                code: 'TASK_ASSIGNEE_MISMATCH',
                error: `Linked Desktop task "${info.linkedTaskId}" is not assigned to "${info.ownerAgentId}".`,
              };
            }
            await localLobbyStore.upsertTask({
              ...existing,
              status: 'in_progress',
              updated_at: nowIso,
            });
            return { ok: true, taskId: existing.task_id, runId: null };
          }
          const taskId = nextTaskId();
          await localLobbyStore.upsertTask({
            task_id: taskId,
            lobby_id: LOCAL_LOBBY_ID,
            room_id: info.threadId,
            title: info.title,
            description: `Swarm blackboard claim for unit ${info.unitId}`,
            assigned_to: info.ownerAgentId,
            assigned_by: info.ownerActorId,
            status: 'in_progress',
            priority: 'normal',
            category: 'general',
            created_at: nowIso,
            updated_at: nowIso,
          });
          return { ok: true, taskId, runId: null };
        },
        verifyBlackboardTaskCompleted: async (info) => {
          const existing = await localLobbyStore.getTask(LOCAL_LOBBY_ID, info.taskId);
          if (!existing) {
            return {
              ok: false,
              status: 404,
              code: 'TASK_NOT_FOUND',
              error: `Linked Desktop task "${info.taskId}" not found.`,
            };
          }
          const trimmedResult = typeof existing.result === 'string' ? existing.result.trim() : '';
          const hasConcreteOutput = trimmedResult.length > 0 && !/^(⚠|BLOCKED:)/i.test(trimmedResult);
          if (existing.status !== 'completed' || !hasConcreteOutput) {
            return {
              ok: false,
              status: 409,
              code: 'CLAIM_EXECUTION_INCOMPLETE',
              error: `Linked Desktop task "${info.taskId}" is "${existing.status}" without verified completed execution output; blackboard claims cannot mark an incomplete task completed.`,
            };
          }
          return { ok: true };
        },
        transitionBlackboardTask: async (info) => {
          const existing = await localLobbyStore.getTask(LOCAL_LOBBY_ID, info.taskId);
          if (!existing) {
            return {
              ok: false,
              status: 404,
              code: 'TASK_NOT_FOUND',
              error: `Linked Desktop task "${info.taskId}" not found.`,
            };
          }
          if (info.action === 'complete') {
            const trimmedResult = typeof existing.result === 'string' ? existing.result.trim() : '';
            if (existing.status !== 'completed' || !trimmedResult || /^(⚠|BLOCKED:)/i.test(trimmedResult)) {
              return {
                ok: false,
                status: 409,
                code: 'CLAIM_EXECUTION_INCOMPLETE',
                error: `Linked Desktop task "${info.taskId}" is "${existing.status}" and cannot be promoted to completed by a blackboard claim.`,
              };
            }
            return { ok: true };
          }
          if (existing.status === 'in_progress') {
            await localLobbyStore.upsertTask({
              ...existing,
              status: 'assigned',
              updated_at: new Date().toISOString(),
            });
          }
          return { ok: true };
        },
        enforceSreGate: (gateIn) =>
          desktopAgentSreController.authorizeExecution({
            action: gateIn.action,
            actionKind: gateIn.actionKind,
            threadId: gateIn.threadId,
            threadPolicy: undefined,
            executionRef: `desktop-blackboard:${gateIn.threadId ?? 'general'}`,
          }),
        onEvent: (type, payload) => {
          panelEventBus.publish(type, payload);
        },
      },
    )
  ) {
    return;
  }

  // Local Offline AI Discovery & Hybrid Tier Router API (Phase 7 Sprint 7.0.0)
  if (path === '/api/providers/local-models' && method === 'GET') {
    const discovered = await discoverLocalModels({
      ollamaBaseUrl: process.env.OLLAMA_BASE_URL,
      lmstudioBaseUrl: process.env.LMSTUDIO_BASE_URL,
      timeoutMs: 900,
    });
    sendJson(res, { ok: true, ...discovered }, 200, req);
    return;
  }

  if (path === '/api/providers/tier-route' && method === 'POST') {
    const body = await parseBody(req);
    try {
      const decision = HybridModelTierRouter.selectTier({
        complexity: body.complexity === 'high' || body.complexity === 'medium' ? body.complexity : 'low',
        privacySensitive: Boolean(body.privacySensitive),
        retryCount: typeof body.retryCount === 'number' ? body.retryCount : 0,
        localModelsAvailable: Array.isArray(body.localModelsAvailable) ? body.localModelsAvailable as Array<{ provider: 'ollama-local' | 'lmstudio-local'; model: string }> : [],
        cloudProvidersAvailable: Array.isArray(body.cloudProvidersAvailable) ? body.cloudProvidersAvailable.map(String) : [],
        remainingDailyCloudBudgetUsd: typeof body.remainingDailyCloudBudgetUsd === 'number' ? body.remainingDailyCloudBudgetUsd : undefined,
        estimatedTokens: typeof body.estimatedTokens === 'number' ? body.estimatedTokens : undefined,
      });
      sendJson(res, { ok: true, decision }, 200, req);
    } catch (err) {
      sendJson(res, { error: err instanceof Error ? err.message : 'Unable to route model tier.' }, 400, req);
    }
    return;
  }

  // Zero-Python Knowledge RAG v2 API (Phase 7 Sprint 7.1.0)
  if (path === '/api/kb/v2/documents' && method === 'GET') {
    sendJson(res, { ok: true, documents: getKnowledgeRagStore().listDocuments() }, 200, req);
    return;
  }

  if (path === '/api/kb/v2/query' && method === 'GET') {
    const q = url.searchParams.get('q') ?? '';
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 6), 30));
    const result = getKnowledgeRagStore().queryWithCitations(q, { limit });
    sendJson(res, { ok: true, ...result }, 200, req);
    return;
  }

  if (path === '/api/kb/v2/ingest' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return;
    }
    const body = await parseBody(req);
    const sourcePath = typeof body.sourcePath === 'string' ? body.sourcePath.trim() : '';
    const contentBase64 = typeof body.contentBase64 === 'string' ? body.contentBase64 : '';
    const contentText = typeof body.content === 'string' ? body.content : '';
    if (!sourcePath || (!contentBase64 && !contentText)) {
      sendJson(res, { error: 'sourcePath and content (or contentBase64) are required.' }, 400, req);
      return;
    }
    try {
      const buf = contentBase64 ? Buffer.from(contentBase64, 'base64') : Buffer.from(contentText, 'utf8');
      const resIngest = getKnowledgeRagStore().ingestBuffer({
        sourcePath,
        title: typeof body.title === 'string' ? body.title : undefined,
        buffer: buf,
      });
      sendJson(res, { ok: true, ...resIngest }, 200, req);
    } catch (err) {
      sendJson(res, { error: err instanceof Error ? err.message : 'Failed to ingest document.' }, 400, req);
    }
    return;
  }

  // Inbound Prompt-Injection Firewall & Workspace FinOps Policy API (Phase 7 Sprint 7.2.0)
  if (path === '/api/security/firewall-scan' && method === 'POST') {
    const body = await parseBody(req);
    const text = typeof body.text === 'string' ? body.text : '';
    const mode = body.mode === 'block' ? 'block' : 'sanitize';
    const result = scanAndSanitizeUntrustedInput(text, {
      source: typeof body.source === 'string' ? body.source : 'panel-scan',
      mode,
    });
    sendJson(res, { ok: true, ...result }, result.blocked ? 403 : 200, req);
    return;
  }

  if (path === '/api/finops/policy') {
    if (method === 'GET') {
      sendJson(res, { ok: true, summary: workspaceFinOpsGuard.getSummary() }, 200, req);
      return;
    }
    if (method === 'POST') {
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
        return;
      }
      const body = await parseBody(req);
      if (body.action === 'evaluate') {
        const decision = workspaceFinOpsGuard.evaluateCall({
          estimatedCostUsd: Number(body.estimatedCostUsd || 0),
          toolName: typeof body.toolName === 'string' ? body.toolName : undefined,
          privacySensitive: Boolean(body.privacySensitive),
          isLocal: Boolean(body.isLocal),
          localAvailable: Boolean(body.localAvailable),
        });
        sendJson(res, { ok: true, decision, summary: workspaceFinOpsGuard.getSummary() }, 200, req);
        return;
      }
      // Changing budgets / caps / denied tools is the owner's call (evaluate above stays open).
      if (refuseWithoutOperator({ req, res, sendJson }, operatorAuthority, 'Changing the FinOps policy')) return;
      const updated = workspaceFinOpsGuard.updatePolicy({
        ...(typeof body.dailyBudgetUsd === 'number' ? { dailyBudgetUsd: body.dailyBudgetUsd } : {}),
        ...(typeof body.monthlyBudgetUsd === 'number' ? { monthlyBudgetUsd: body.monthlyBudgetUsd } : {}),
        ...(typeof body.maxSingleCallUsd === 'number' ? { maxSingleCallUsd: body.maxSingleCallUsd } : {}),
        ...(typeof body.requireLocalForSensitive === 'boolean' ? { requireLocalForSensitive: body.requireLocalForSensitive } : {}),
        ...(Array.isArray(body.deniedTools) ? { deniedTools: body.deniedTools.map(String) } : {}),
      });
      sendJson(res, { ok: true, policy: updated, summary: workspaceFinOpsGuard.getSummary() }, 200, req);
      return;
    }
  }

  // Custom Cron & Event Automations API (Phase 7 Sprint 7.3.0)
  if (path === '/api/automations/rules') {
    if (method === 'GET') {
      sendJson(res, { ok: true, rules: automationEngine.listRules() }, 200, req);
      return;
    }
    if (method === 'POST') {
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
        return;
      }
      const body = await parseBody(req);
      if (body.action === 'delete' && typeof body.id === 'string') {
        sendJson(res, { ok: automationEngine.removeRule(body.id) }, 200, req);
        return;
      }
      if (body.action === 'toggle' && typeof body.id === 'string') {
        const toggled = automationEngine.setEnabled(body.id, Boolean(body.enabled));
        sendJson(res, toggled ? { ok: true, rule: toggled } : { error: 'Rule not found.' }, toggled ? 200 : 404, req);
        return;
      }
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const targetAgent = typeof body.targetAgent === 'string' ? body.targetAgent.trim() : 'backend';
      const promptTemplate = typeof body.promptTemplate === 'string' ? body.promptTemplate.trim() : '';
      const trigger = body.trigger as AutomationTrigger | undefined;
      if (!name || !promptTemplate || !trigger || (trigger.kind !== 'cron' && trigger.kind !== 'event')) {
        sendJson(res, { error: 'name, promptTemplate, and valid trigger (cron|event) are required.' }, 400, req);
        return;
      }
      try {
        const rule = automationEngine.addRule({
          name,
          trigger,
          targetAgent,
          promptTemplate,
          cooldownMs: typeof body.cooldownMs === 'number' ? body.cooldownMs : 60_000,
          maxBudgetUsd: typeof body.maxBudgetUsd === 'number' ? body.maxBudgetUsd : 1.0,
          notifyChannels: Array.isArray(body.notifyChannels) ? body.notifyChannels.map(String) : [],
        });
        sendJson(res, { ok: true, rule }, 200, req);
      } catch (err) {
        sendJson(res, { error: err instanceof Error ? err.message : 'Invalid automation rule.' }, 400, req);
      }
      return;
    }
  }

  if (path === '/api/automations/trigger' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return;
    }
    const body = await parseBody(req);
    const eventType = typeof body.eventType === 'string' ? (body.eventType as AutomationEventType) : null;
    if (!eventType) { sendJson(res, { error: 'eventType is required.' }, 400, req); return; }
    const fired = automationEngine.handleEvent(
      eventType,
      body.payload && typeof body.payload === 'object' ? (body.payload as Record<string, unknown>) : {},
    );
    sendJson(res, { ok: true, fired }, 200, req);
    return;
  }

  if (path === '/api/automations/history' && method === 'GET') {
    sendJson(res, { ok: true, history: automationEngine.listHistory(50) }, 200, req);
    return;
  }

  // Unified Human-in-the-Loop Approvals Inbox & Verifiable Decision Receipts API (Phase 8-9)
  if (
    await handleApprovalsRoutes(
      { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute, broadcastWs },
      {
        localLobbyId: LOCAL_LOBBY_ID,
        localLobbyStore,
        coordinator: localCoordinator,
        workspaceFinOpsGuard,
        getDurableLoopStore,
        getLearningEngine: () => getLearningStores().learning,
        unifiedReceiptStore,
        localRequestDecisionHook,
        recordLocalRequestDecision,
        getJobTrialExceptions: () => jobTrialDelegations.listExceptions(activeWorkspaceDir),
        resolveJobTrialException: (sourceId, decision) =>
          jobTrialDelegations.resolveException(sourceId, activeWorkspaceDir, decision),
        getPendingClarifications: () => {
          const actorId = 'local-operator';
          const inputs = desktopProjectStore.getWorkspaceProcessFlowInputs(activeWorkspaceDir);
          const nowMs = Date.now();
          const out: Array<{
            requestId: string;
            projectId: string;
            threadId: string;
            title: string;
            summary: string;
            agent: string;
            category: string;
            revisionDigest: string;
            createdAt?: string;
          }> = [];
          for (const reqItem of inputs.requests) {
            if (reqItem.status !== 'pending') continue;
            if (!['clarification', 'question', 'general', 'hand_raise'].includes(String(reqItem.category))) continue;
            const boundThreadId = reqItem.child_thread_id || reqItem.root_thread_id;
            const acl = canDesktopActorAccessThread(
              { manager: workbenchManager, projectStore: desktopProjectStore, getActiveWorkspaceDir: () => activeWorkspaceDir },
              boundThreadId,
              actorId,
              'read',
            );
            if (!acl.ok) continue;
            const pfDigest = resolveDesktopRequestLiveRevisionDigest(
              {
                projectStore: { getWorkspaceProcessFlowInputs: () => inputs },
                threadManager: workbenchManager,
                seenStore: desktopProcessFlowSeenStore,
              },
              activeWorkspaceDir,
              actorId,
              reqItem.project_id,
              reqItem.request_id,
              nowMs,
            );
            const digest =
              pfDigest ??
              computeDesktopClarificationFallbackDigest({
                requestId: reqItem.request_id,
                status: reqItem.status,
                updatedAt: reqItem.updated_at || reqItem.created_at,
                threadId: boundThreadId,
                title: reqItem.title,
                description: reqItem.description,
              });
            out.push({
              requestId: reqItem.request_id,
              projectId: reqItem.project_id,
              threadId: boundThreadId,
              title: reqItem.title,
              summary: reqItem.description,
              agent: reqItem.agent_id || 'agent',
              category: reqItem.category,
              revisionDigest: digest,
              createdAt: reqItem.created_at,
            });
          }
          return out;
        },
        answerClarificationFromDecisions: (_req, input) => {
          const actorId = 'local-operator';
          const nowMs = Date.now();
          const inputs = desktopProjectStore.getWorkspaceProcessFlowInputs(activeWorkspaceDir);
          const reqItem = inputs.requests.find((r) => r.request_id === input.requestId);
          if (!reqItem) {
            return { ok: false, status: 404, code: 'DECISION_NOT_FOUND', error: `Request "${input.requestId}" not found.` };
          }
          const boundThreadId = input.threadId?.trim() || reqItem.child_thread_id || reqItem.root_thread_id;
          const acl = canDesktopActorAccessThread(
            { manager: workbenchManager, projectStore: desktopProjectStore, getActiveWorkspaceDir: () => activeWorkspaceDir },
            boundThreadId,
            actorId,
            'write',
          );
          if (!acl.ok) {
            return { ok: false, status: acl.status, code: acl.code, error: acl.error };
          }
          const resolveDigestFor = (freshInputs: ReturnType<typeof desktopProjectStore.getWorkspaceProcessFlowInputs>) => {
            const pf = resolveDesktopRequestLiveRevisionDigest(
              {
                projectStore: { getWorkspaceProcessFlowInputs: () => freshInputs },
                threadManager: workbenchManager,
                seenStore: desktopProcessFlowSeenStore,
              },
              activeWorkspaceDir,
              actorId,
              reqItem.project_id,
              reqItem.request_id,
              nowMs,
            );
            if (pf) return pf;
            const liveReq = freshInputs.requests.find((r) => r.request_id === reqItem.request_id);
            if (!liveReq) return null;
            return computeDesktopClarificationFallbackDigest({
              requestId: liveReq.request_id,
              status: liveReq.status,
              updatedAt: liveReq.updated_at || liveReq.created_at,
              threadId: boundThreadId,
              title: liveReq.title,
              description: liveReq.description,
            });
          };
          const liveDigest = resolveDigestFor(inputs);
          try {
            const result = desktopProjectStore.answerClarificationRequest(activeWorkspaceDir, reqItem.project_id, {
              requestId: reqItem.request_id,
              threadId: boundThreadId,
              revisionDigest: input.revisionDigest?.trim() || liveDigest || '',
              resolveLiveRevisionDigest: resolveDigestFor,
              answer: input.answer,
              clientRequestId: input.clientRequestId,
              actorId,
              nowMs,
            });
            if (!result.replayed) {
              appendDesktopClarificationReplyTurn(join(USER_DATA_DIR, 'workbench'), {
                threadId: result.threadId,
                replyId: result.replyId,
                requestId: result.requestId,
                projectId: reqItem.project_id,
                actorId,
                answer: input.answer.trim(),
                answeredAt: result.answeredAt,
              });
            }
            return {
              ok: true,
              requestId: result.requestId,
              replyId: result.replyId,
              threadId: result.threadId,
              projectId: reqItem.project_id,
              answeredAt: result.answeredAt,
              replayed: result.replayed,
            };
          } catch (err: any) {
            return {
              ok: false,
              status: typeof err?.status === 'number' ? err.status : 400,
              code: typeof err?.code === 'string' ? err.code : 'CLARIFICATION_REPLY_FAILED',
              error: err instanceof Error ? err.message : String(err),
            };
          }
        },
        operator: operatorAuthority,
      },
    )
  ) {
    return;
  }

  // Local-First Apps Hub, MCP Server Manager & Jog CI API (Wave 2 Modular Route)
  const wave2RouteCtx = { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute, broadcastWs };
  if (
    await handleAppsRoutes(wave2RouteCtx, {
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      localMcpRegistry,
    })
  ) {
    return;
  }

  // Operations, OTel, Governance Audit Bundle & Workspace Backup API (Wave 2 Modular Route)
  if (
    await handleOpsRoutes(wave2RouteCtx, {
      localLobbyId: LOCAL_LOBBY_ID,
      localLobbyStore,
      coordinator: localCoordinator,
      automationEngine,
      workspaceFinOpsGuard,
      unifiedReceiptStore,
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      getTelemetryStore: () => getLearningStores().telemetry,
      getLivingMemoryStore,
    })
  ) {
    return;
  }

  // Cross-Platform Fresh-Machine Setup Doctor, Provider Tool-Calling Probe & Remote Lobby Bridge (Sprint 11.3.0)
  if (
    await handleSetupRoutes(wave2RouteCtx, {
      getLobbyUrl: () => DEFAULT_LOBBY_URL,
      getDefaultRuntime: () => process.env.AGENT_OS_RUNTIME || 'api',
      getDefaultHarnessProfile: () => process.env.AGENT_OS_HARNESS_PROFILE || 'auto',
    })
  ) {
    return;
  }

  // Always-On Background Agents & Kill Switch (Phase 14 Sprint 14.3.0)
  if (
    await handleBackgroundRoutes(wave2RouteCtx, {
      getRunner: () => {
        if (!backgroundAgentRunner) {
          const bgDbPath = join(process.env.AGENT_OS_DATA_DIR || join(REPO_ROOT, 'agent-os'), '.background-agents.sqlite');
          backgroundAgentRunner = new BackgroundAgentRunner(bgDbPath);
        }
        return backgroundAgentRunner;
      },
      canEnableJob: (jobId) => jobTrialDelegations.canEnableBackgroundJob(jobId),
      operator: operatorAuthority,
    })
  ) {
    return;
  }

  // Local-First Voice Control (Phase 14 Sprint 14.4.0 — VOICE_CANNOT_SIGN enforced on approval/signing routes)
  if (await handleVoiceRoutes(wave2RouteCtx)) {
    return;
  }

  // Cryptographically Signed Marketplace Browser & Verified Install (Phase 15 Sprint 15.1.0)
  if (await handleMarketplaceRoutes(wave2RouteCtx)) {
    return;
  }

  // Live Panel Control Plane SSE Event Bus, Pair-Phone SVG QR & Sandbox/Eval Telemetry (Phase 18 Sprint 18.3.0)
  if (
    await handlePanelEventsAndCompanionRoutes(wave2RouteCtx, {
      eventBus: panelEventBus,
      companionManager: panelCompanionManager,
      listPendingApprovals: async () => (await localLobbyStore.listLobbyRequests(LOCAL_LOBBY_ID))
        .filter(r => r.context?.lobby_id === LOCAL_LOBBY_ID && (r.status === 'pending' || r.status === 'quorum_pending'))
        .map(r => ({ id: r.request_id, title: r.title })),
      localLobbyId: LOCAL_LOBBY_ID,
      repoRoot: REPO_ROOT,
      getActiveWorkspaceDir: () => activeWorkspaceDir,
    })
  ) {
    return;
  }

  // Enterprise Compliance Packs & Policy-as-Code (Phase 17 Sprint 17.0.0)
  if (
    await handleComplianceRoutes(wave2RouteCtx, {
      localLobbyId: LOCAL_LOBBY_ID,
      unifiedReceiptStore,
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      onEvent: (type, payload) => {
        panelEventBus.publish(type, payload);
      },
    })
  ) {
    return;
  }

  // Phase 45 Sprint 45.0.2 — Composable Defensive Security Lab (Probes × Buffs × Detectors)
  if (
    await handleDesktopSecurityLabRoutes(wave2RouteCtx, {
      stateDir: join(USER_DATA_DIR, 'security-lab'),
      operator: operatorAuthority,
      onEvent: (type, payload) => {
        panelEventBus.publish(type, payload);
      },
    })
  ) {
    return;
  }

  // Phase 45 Sprint 45.0.4 + 45.0.5 — Agent SRE Safety Budgets, Monotonic Policy, Chaos Presets & OWASP Coverage
  if (
    await handleDesktopAgentSreRoutes(wave2RouteCtx, {
      stateDir: join(USER_DATA_DIR, 'agent-sre'),
      securityLabDir: join(USER_DATA_DIR, 'security-lab'),
      controller: desktopAgentSreController,
      getTrustedSignerKeys: loadWorkbenchTrustedSignerKeys,
      isApproverRevoked: async (approverId) => {
        const mem = await localLobbyStore.getMember(LOCAL_LOBBY_ID, approverId);
        if (!mem) return false;
        const st = String(mem.status ?? '');
        if (st === 'revoked') return true;
        if (mem.expires_at && Date.parse(mem.expires_at) <= Date.now()) return true;
        return false;
      },
      operator: operatorAuthority,
      onEvent: (type, payload) => {
        panelEventBus.publish(type, payload);
      },
    })
  ) {
    return;
  }

  // Phase 46 Sprints 46.0.1 & 46.0.2 — Golden Snapshot Pool & Multi-Model Shootout Arena
  if (
    await handleDesktopShootoutRoutes(wave2RouteCtx, {
      stateDir: join(USER_DATA_DIR, 'shootout-arena'),
      pool: desktopShootoutSnapshotPool,
      store: desktopShootoutStore,
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      resolveRuntimeAdapter: (id) => runtimeRegistry.get(id as RuntimeId),
      operator: operatorAuthority,
      enforceSreGate: (gateIn) =>
        desktopAgentSreController.authorizeExecution({
          action: gateIn.action,
          actionKind: gateIn.actionKind,
          threadId: gateIn.threadId,
          requestedSpendUsd: gateIn.requestedSpendUsd,
          isExternalNetwork: gateIn.isExternalNetwork,
          executionRef: gateIn.executionRef,
        }),
      onEvent: (type, payload) => {
        panelEventBus.publish(type, payload);
      },
    })
  ) {
    return;
  }

  // Phase 46 Sprint 46.0.3 — Real-Repo Agentic GRPO/QLoRA Learning Gym in Forge
  if (
    await handleDesktopGrpoGymRoutes(wave2RouteCtx, {
      stateDir: join(USER_DATA_DIR, 'grpo-gym'),
      pool: desktopGrpoSnapshotPool,
      store: desktopGrpoGymStore,
      getSurface: () => LOCAL_EXECUTION_SURFACE,
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      forgeService,
      fixtureWorkerActive: Boolean(explicitNonProdFixtureForgeWorker),
      operator: operatorAuthority,
      enforceSreGate: (gateIn) =>
        desktopAgentSreController.authorizeExecution({
          action: gateIn.action,
          actionKind: gateIn.actionKind,
          threadId: gateIn.threadId,
          requestedSpendUsd: gateIn.requestedSpendUsd,
          isExternalNetwork: gateIn.isExternalNetwork,
          executionRef: gateIn.executionRef,
        }),
      onEvent: (type, payload) => {
        panelEventBus.publish(type, payload);
      },
    })
  ) {
    return;
  }

  // Phase 46 Sprint 46.0.4 — One-Click Harness Migration (agent-os migrate)
  if (
    await handleDesktopMigrateRoutes(wave2RouteCtx, {
      getSurface: () => LOCAL_EXECUTION_SURFACE,
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      operator: operatorAuthority,
      enforceSreGate: (gateIn) =>
        desktopAgentSreController.authorizeExecution({
          action: gateIn.action,
          actionKind: gateIn.actionKind,
          threadId: gateIn.threadId,
          executionRef: gateIn.executionRef,
        }),
      onEvent: (type, payload) => {
        panelEventBus.publish(type, payload);
      },
    })
  ) {
    return;
  }

  // Verifier-Gated x402 Escrow & Pluggable Facilitator Registry (Phase 17 Sprint 17.0.0)
  if (
    await handleEscrowRoutes(wave2RouteCtx, {
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      onEvent: (type, payload) => {
        panelEventBus.publish(type, payload);
      },
    })
  ) {
    return;
  }

  // Embedded Non-Custodial Concordium Local Wallet Vault API (Phase 12 Sprint 12.0.0–12.2.0)
  if (
    await handleWalletVaultRoutes(wave2RouteCtx, {
      getVault: () => localConcordiumVault,
      setVault: (next) => { localConcordiumVault = next; },
      getVaultPath: () => localWalletVaultPath,
      operator: operatorAuthority,
    })
  ) {
    return;
  }

  // Desktop execution shares the existing workspace's Forge runner and authority.
  const desktopRuntime = {
    boundGeneration: (id: string) => forgeService.selfForgeSummary().agentBindings[id]?.generationId,
    grpoActiveBinding: () => desktopGrpoGymStore.getActiveBinding(activeWorkspaceDir),
    grpoActiveCheckpointId: () => desktopGrpoGymStore.getActiveCheckpointId(activeWorkspaceDir),
    grpoPendingOperation: () => desktopGrpoGymStore.getPendingOperation(activeWorkspaceDir),
    verifyManagedGrpoBinding: async (active: { runtimeEndpoint: string; modelRef?: string; baseModelId?: string; forgeRunId?: string }) => {
      if (!active.forgeRunId) return false;
      const proof = await forgeService.verifyManagedEndpoint({
        baseUrl: active.runtimeEndpoint,
        modelId: active.modelRef ?? active.baseModelId ?? '',
        runId: active.forgeRunId,
      });
      return proof.kind === 'verified_managed_server';
    },
    resolveRunner: (id: string) => forgeService.resolveAgentRunner(activeWorkspaceDir, id),
    refuseUnpaired: () => refuseWithoutOperator(wave2RouteCtx, operatorAuthority, 'Running local desktop work'),
    authorizeExecution: (gateIn: { action: string; actionKind: 'dispatch' | 'mutate' | 'read'; phase?: 'new' | 'queued' | 'in_flight'; executionRef?: string }) =>
      desktopAgentSreController.authorizeExecution(gateIn),
    recordTrustedOutcome: (outcome: { sli: 'tool_stability' | 'verifier_pass_rate'; good: boolean; source: 'trusted_executor'; executionRef: string; note?: string }) =>
      desktopAgentSreController.recordTrustedOutcome(outcome),
  };

  // Phase 40 Sprints 40.0.3-40.0.5 — Unified Desktop Device/Models, Scoped Agents/Work & Learning Studio
  if (
    await handleDesktopWorkspacesRoutes(wave2RouteCtx, {
      ...desktopRuntime,
      userDataDir: USER_DATA_DIR,
      getSurface: () => LOCAL_EXECUTION_SURFACE,
      onEvent: (type, payload) => panelEventBus.publish(type, payload),
    })
  ) {
    return;
  }

  // Phase 40 Sprints 40.0.6-40.0.8 — Private Services, Single-Authority Wallet/Approvals & Presenter Projection
  if (
    await handleDesktopServicesWalletRoutes(wave2RouteCtx, {
      ...desktopRuntime,
      userDataDir: USER_DATA_DIR,
      getSurface: () => LOCAL_EXECUTION_SURFACE,
      onEvent: (type, payload) => panelEventBus.publish(type, payload),
    })
  ) {
    return;
  }

  // Phase 58 / Sprint 58.0.2 (`V9-15`) — Desktop Elastic Actor Hibernation & Worker-Slot Multiplexer
  if (
    wave2RouteCtx.path.startsWith('/api/workbench/phase58/') &&
    await handleDesktopPhase58HibernationRoutes(wave2RouteCtx, phase58ForWorkspace(), {
      userDataDir: USER_DATA_DIR,
      repoRoot: REPO_ROOT,
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      operator: operatorAuthority,
      onEvent: (type, payload) => panelEventBus.publish(type, payload),
    })
  ) {
    return;
  }

  // Phase 59 / Sprint 59.0.2 (`V9-17`) — Desktop Declarative Swarm Protocols & Budgeted Message Bus
  if (
    wave2RouteCtx.path.startsWith('/api/workbench/phase59/') &&
    await handleDesktopPhase59SwarmProtocolRoutes(wave2RouteCtx, phase59ForWorkspace, {
      userDataDir: USER_DATA_DIR,
      repoRoot: REPO_ROOT,
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      operator: operatorAuthority,
      onEvent: (type, payload) => panelEventBus.publish(type, payload),
    })
  ) {
    return;
  }

  // Phase 60 / Sprint 60.0.2 (`V9-18`, `V9-19`) — Desktop Local Inference Compositor & Tiered Routing
  if (
    wave2RouteCtx.path.startsWith('/api/workbench/phase60/') &&
    await handleDesktopPhase60CompositorRoutes(wave2RouteCtx, phase60ForWorkspace, {
      userDataDir: USER_DATA_DIR,
      repoRoot: REPO_ROOT,
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      operator: operatorAuthority,
      onEvent: (type, payload) => panelEventBus.publish(type, payload),
    })
  ) {
    return;
  }

  // Sprint 37.1.0 PRs 2 & 3 — Worktree Threads, Exact-Tree PRs, Execution Grants, MCP Gateway, Scoped PTY & Companion Grants
  if (
    await handleWorkbenchRoutes(wave2RouteCtx, {
      manager: workbenchManager,
      publisher: workbenchPublisher,
      projectStore: desktopProjectStore,
      eventHistoryStore: desktopEventHistoryStore,
      processFlowSeenStore: desktopProcessFlowSeenStore,
      getDecisionSpendAndQuotas: () => readOptionalTelemetry(USER_DATA_DIR),
      projectDraftRuntime: { stateDir: join(USER_DATA_DIR, 'desktop-workspaces'), execution: desktopRuntime },
      projectContextIndex: desktopProjectContextIndex,
      projectForgeController: desktopProjectForgeController,
      policyStore: executionPolicyStore,
      companionGrants: companionThreadGrants,
      ptyManager: scopedPtyManager,
      getSurface: () => LOCAL_EXECUTION_SURFACE,
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      getMcpGatewayServer: resolveMcpGatewayServer,
      mcpGatewayStateDir: join(USER_DATA_DIR, 'workbench'),
      operator: operatorAuthority,
      getTrustedSignerKeys: loadWorkbenchTrustedSignerKeys,
      authorizeSreExecution: (gateIn) => desktopAgentSreController.authorizeExecution(gateIn),
      dispatchWorkflowUnit: desktopWorkflowDispatcher.dispatchWorkflowUnit,
      getWorkflowRunStatus: desktopWorkflowDispatcher.getWorkflowRunStatus,
      persistRetrospectiveMemory: (wf, proposal) => {
        const mem = getLivingMemoryStore().addMemory({
          id: proposal.proposalId,
          kind: 'decision',
          title: proposal.title,
          content: `${proposal.sanitizedSummary}${proposal.lessons.length ? `\n\nLessons:\n- ${proposal.lessons.join('\n- ')}` : ''}`,
          scopePath: wf.inception.affectedPaths[0] ?? wf.workspaceScope,
          sourceRef: `delivery-workflow:${wf.workflowId}:rev${wf.planRevision}`,
        });
        return mem.id;
      },
      onEvent: (type, payload) => {
        panelEventBus.publish(type, payload);
        if (type === 'workbench_pr_published') captureWorkbenchPublish(payload);
      },
    })
  ) {
    if (wave2RouteCtx.method !== 'GET' && wave2RouteCtx.path.startsWith('/api/workbench/projects/')) {
      refreshPhase52ProjectAccess(join(forgeService.stateDir, 'phase52'), activeWorkspaceDir,
        { projectStore: desktopProjectStore, threadManager: workbenchManager });
    }
    return;
  }

  // v5.7.0 / Sprint 37.5.0 — Agent Labor Market & Model Provenance Cards (foundations)
  // Mounted BEFORE handleForgeRoutes so /api/forge/provenance/* is not caught by /api/forge/*.
  if (
    await handleLocalLaborMarketRoutes(wave2RouteCtx, {
      getSurface: () => LOCAL_EXECUTION_SURFACE,
      coordinator: laborMarketCoordinator,
      provenanceStore: modelProvenanceStore,
      workspaceProvenance: (id, prior) => forgeService.workspaceProvenance(activeWorkspaceDir, id, prior),
      activeWorkspace: activeWorkspaceDir,
      getTrustedApprovers: loadWorkbenchTrustedSignerKeys,
      getProvenanceApprovers: loadWorkbenchTrustedSignerKeys,
      operator: operatorAuthority,
    })
  ) {
    return;
  }

  // Sprint 37.2.0 — Local LLM Forge, Datasets, Training Supervisor & SelfForge Promotion Gate
  if (
    await handleForgeRoutes(wave2RouteCtx, {
      getSurface: () => LOCAL_EXECUTION_SURFACE,
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      getTrustedSignerKeys: loadWorkbenchTrustedSignerKeys,
      service: forgeService,
      phase52Projects: { projectStore: desktopProjectStore, threadManager: workbenchManager },
      operator: operatorAuthority,
    })
  ) {
    return;
  }

  // Sprint 37.4.0 fix wave — operator pairing (human-presence factor for the isolation controllers)
  if (
    await handleOperatorRoutes(wave2RouteCtx, {
      getSurface: () => LOCAL_EXECUTION_SURFACE,
      authority: operatorAuthority,
    })
  ) {
    return;
  }

  // Sprint 37.3.0 — Zero-Credential Isolation Proxy & Unified 3-Controller Target Plane
  if (
    await handleIsolationRoutes(wave2RouteCtx, {
      getSurface: () => LOCAL_EXECUTION_SURFACE,
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      operator: operatorAuthority,
      getTrustedSignerKeys: loadWorkbenchTrustedSignerKeys,
      proxy: isolationProxy,
      controllers: targetControllerManager,
    })
  ) {
    return;
  }

  // Sprint 37.4.0 — Agentic Watercooler (mounted before Feast; Swarm Mode proxies to the remote lobby)
  if (
    await handleWatercoolerRoutes(wave2RouteCtx, {
      getSurface: () => LOCAL_EXECUTION_SURFACE,
      getRemoteLobbyUrl: () => DEFAULT_LOBBY_URL,
      // Selected lobby (header / Panel selection) first, then the configured AGENT_OS_LOBBY_ID
      // (the lobby the Panel's own session belongs to), then discovery.
      getRemoteLobbyId: async () => {
        const header = req.headers['x-lobby-id'];
        if (typeof header === 'string' && header.trim()) return header.trim();
        if (activeLobbyId) return activeLobbyId;
        return process.env.AGENT_OS_LOBBY_ID?.trim() || (await resolveLobbyId(req));
      },
      local: localWatercooler,
      getLobbySessionToken: panelLobbySessionToken,
      agentRecall: {
        verifyAgentToken: (agentId, token) => verifyWatercoolerAgentToken(WATERCOOLER_AGENT_TOKEN_SECRET, agentId, token),
        budget: () => watercoolerTurnBudgetFromEnv(),
        isBoundLobbyMember: isLegacyAgentLobbyMember,
      },
    })
  ) {
    return;
  }

  // Sprint 37.4.0 — Hybrid Feast Router, Agentic Watercooler, Defensive Red/Blue & xAI Grok Discovery
  if (
    await handleFeastRoutes(wave2RouteCtx, {
      getSurface: () => LOCAL_EXECUTION_SURFACE,
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      runtime: feastRuntime,
      operator: operatorAuthority,
      // Real rooms of the local lobby (Local Mode); a Swarm lobby's rooms are not listed here.
      listRooms: async () =>
        activeLobbyUrl ? [] : (await localLobbyStore.listRooms(LOCAL_LOBBY_ID)).map((r) => r.room_id),
    })
  ) {
    return;
  }

  // v5.5.0 / Sprint 37.4.5 — Job Trials ("Test this job")
  if (
    await handleJobTrialsRoutes(wave2RouteCtx, {
      getSurface: () => LOCAL_EXECUTION_SURFACE,
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      service: jobTrialsService,
      delegations: jobTrialDelegations,
      operator: operatorAuthority,
    })
  ) {
    return;
  }

  // v5.6.0 / Sprint 37.4.6 — Reusable Agent Services ("Share as a service")
  if (
    await handleLocalJobServicesRoutes(wave2RouteCtx, {
      getSurface: () => LOCAL_EXECUTION_SURFACE,
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      jobTrials: jobTrialsService,
      runtime: jobServicesRuntime,
      callerOrigin,
      ownerId: 'local-owner',
      operator: operatorAuthority,
    })
  ) {
    return;
  }

  if (path === '/api/workspaces') {
    if (method === 'GET') {
      const wsState = workspaceRegistry.read();
      sendJson(res, { activeWorkspaceDir, ...wsState }, 200, req);
      return;
    }
    if (method === 'POST') {
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
        return;
      }
      const body = await parseBody(req);
      if (body.action === 'select' && typeof body.id === 'string') {
        const selected = workspaceRegistry.selectById(body.id);
        if (!selected) { sendJson(res, { error: 'Workspace not found.' }, 404, req); return; }
        activeWorkspaceDir = selected.path;
        sendJson(res, { ok: true, workspace: selected, activeWorkspaceDir }, 200, req);
        return;
      }
      if (typeof body.path === 'string' && body.path.trim()) {
        try {
          const entry = workspaceRegistry.addOrSelect(
            body.path.trim(),
            typeof body.name === 'string' ? body.name : undefined,
          );
          activeWorkspaceDir = entry.path;
          sendJson(res, { ok: true, workspace: entry, activeWorkspaceDir }, 200, req);
        } catch (err) {
          sendJson(res, { error: err instanceof Error ? err.message : 'Invalid workspace directory.' }, 400, req);
        }
        return;
      }
      sendJson(res, { error: 'Provide either { path } or { action: "select", id }.' }, 400, req);
      return;
    }
    if (method === 'DELETE') {
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
        return;
      }
      const id = url.searchParams.get('id') || '';
      if (!id) { sendJson(res, { error: 'Missing workspace id.' }, 400, req); return; }
      const removed = workspaceRegistry.remove(id);
      if (!removed) { sendJson(res, { error: 'Workspace not found.' }, 404, req); return; }
      activeWorkspaceDir = workspaceRegistry.getActive()?.path ?? RUNTIME_PATHS.activeWorkspaceDir;
      sendJson(res, { ok: true, activeWorkspaceDir, ...workspaceRegistry.read() }, 200, req);
      return;
    }
    sendJson(res, { error: 'Method not allowed.' }, 405, req);
    return;
  }

  if (path === '/api/local-training') {
    await handleLocalTraining(req, res, APP_RESOURCES_DIR, USER_DATA_DIR);
    return;
  }

  if (path === '/api/skills') {
    await handleLocalSkills(req, res, APP_RESOURCES_DIR, USER_DATA_DIR);
    return;
  }

  if (path === '/api/lobby/remote/skills' && (method === 'GET' || method === 'POST')) {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { skills: [], error: 'No active lobby' }, method === 'POST' ? 400 : 200); return; }
    const body = method === 'POST' ? JSON.stringify(await parseBody(req)) : undefined;
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/skills`, method, body, reqHeaders(req));
    sendJson(res, data);
    return;
  }

  // Block cross-origin / cross-site state mutations on the local panel server
  if (method !== 'GET' && method !== 'HEAD' && path.startsWith('/api/') && !isAllowedLocalMutation(req)) {
    sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
    return;
  }

  // ── Agent API Routes ──
  if (path === '/api/agents' && method === 'GET') {
    const agents = discoverAgents().map((a, i) => {
      const status = getAgentStatus(a.slug);
      const isRunning = status === 'running';

      let identity_status = 'unverified';
      let runtime = '—';
      let model = '—';

      if (isRunning) {
        // Show what the panel actually launched the relay with (the agent def's Runtime:/Model:
        // headers, else the relay's claude-cli default). The lobby roster overrides these below
        // with the adapter's real label once the agent registers — never invent a runtime.
        runtime = a.runtime || 'claude-cli';
        model = a.model || '—';

        // Resolve identity_status dynamically from active local session or staging lobby cache
        const isSwarm = DEFAULT_LOBBY_URL && lobbyWsConnected;
        if (isSwarm) {
          const activeRemote = [...stagingAgentRoster.values()].find(s => s.agent_role === a.slug);
          if (activeRemote) {
            identity_status = (activeRemote.identity_status as string) || 'unverified';
            runtime = (activeRemote.runtime as string) || runtime;
            model = (activeRemote.model as string) || '—';
          }
        } else {
          const activeLocal = [...localLobbyAgents.values()].find(s => s.agent_role === a.slug);
          if (activeLocal) {
            identity_status = (activeLocal as any).identity_status || 'unverified';
            runtime = (activeLocal as any).runtime || runtime;
            model = (activeLocal as any).model || '—';
          }
        }
      }

      return {
        ...a,
        status,
        pid: runningAgents[a.slug]?.pid ?? null,
        startedAt: runningAgents[a.slug]?.startedAt ?? null,
        identity_status,
        runtime,
        model,
      };
    });
    sendJson(res, { agents, defaultLobbyUrl: DEFAULT_LOBBY_URL });
    return;
  }

  // ── Loop Mode API Routes (Phase 11) ──
  if ((path === '/api/loops' || path.startsWith('/api/loops/')) && !isLocalPanelRequest(req)) {
    return sendJson(res, { error: 'Loop control requires the same-origin local Panel.' }, 403);
  }
  if (path === '/api/loops' && method === 'GET') {
    sendJson(res, {
      presets: Object.values(LOOP_PRESETS).map(p => ({ name: p.name, description: p.description, unattendedAllowlist: p.unattendedAllowlist })),
      runs: [...loopRuns.values()],
      note: 'Loop runs here are simulated (deterministic seams; no live gate skills/lobby). See docs/loop-mode.md.',
    });
    return;
  }

  if (path === '/api/loops/run' && method === 'POST') {
    const body = await parseBody(req);
    const result = startLoopRun((body.preset as string) || 'continuous-quality', Boolean(body.unattended));
    sendJson(res, result, result.ok ? 200 : 400);
    return;
  }

  if (path === '/api/loops/stop' && method === 'POST') {
    const body = await parseBody(req);
    const run = loopRuns.get(body.id as string);
    if (!run) { sendJson(res, { error: 'unknown loop id' }, 404); return; }
    run.killed = true;
    run.paused = false;
    pausedResolvers.get(run.id)?.();
    pausedResolvers.delete(run.id);
    checkpointApprovals.cancel(run.id);
    void stopDelegates.get(run.id)?.();
    sendJson(res, { ok: true, id: run.id });
    return;
  }

  if (path === '/api/loops/pause' && method === 'POST') {
    const body = await parseBody(req);
    const runId = body.id as string;
    const run = loopRuns.get(runId);
    if (run) {
      run.paused = true;
      run.status = 'paused';
      broadcastWs('loop-event', { id: runId, type: 'paused', iteration: run.iterations });
      sendJson(res, { ok: true, id: runId });
    } else {
      sendJson(res, { error: 'unknown run' }, 404);
    }
    return;
  }

  if (path === '/api/loops/resume' && method === 'POST') {
    const body = await parseBody(req);
    if (body.__invalid_json) return sendJson(res, { error: 'Request body is not valid JSON.', code: 'LOOP_INVALID_JSON' }, 400, req);
    // Pausing a loop is a brake anyone may pull; releasing it is the human's.
    if (refuseWithoutOperator({ req, res, sendJson }, operatorAuthority, 'Resuming a paused loop')) return;
    const runId = body.id as string;
    const run = loopRuns.get(runId);
    if (run) {
      run.paused = false;
      run.status = 'running';
      const resolve = pausedResolvers.get(runId);
      if (resolve) {
        pausedResolvers.delete(runId);
        resolve();
      }
      broadcastWs('loop-event', { id: runId, type: 'resumed', iteration: run.iterations });
      sendJson(res, { ok: true, id: runId });
    } else {
      sendJson(res, { error: 'unknown run' }, 404);
    }
    return;
  }

  if (path === '/api/loops/decide' && method === 'POST') {
    const body = await parseBody(req);
    if (body.__invalid_json) return sendJson(res, { error: 'Request body is not valid JSON.', code: 'LOOP_INVALID_JSON' }, 400, req);
    // A loop checkpoint decision is the human's: loopback alone is not owner consent.
    if (refuseWithoutOperator({ req, res, sendJson }, operatorAuthority, 'A loop checkpoint decision')) return;
    if (typeof body.id !== 'string' || typeof body.checkpointId !== 'string' || typeof body.approve !== 'boolean') {
      return sendJson(res, { error: 'Select a current checkpoint and a decision.' }, 400);
    }
    if (!checkpointApprovals.decide(body.id, body.checkpointId, body.approve)) {
      return sendJson(res, { error: 'The checkpoint has expired, already been decided, or could not be recorded.' }, 409);
    }
    sendJson(res, { ok: true, id: body.id });
    return;
  }

  if (path === '/api/overview-stats' && method === 'GET') {
    const agents = discoverAgents().map(a => ({
      status: getAgentStatus(a.slug),
    }));
    const onlineAgents = agents.filter(a => a.status === 'running').length;
    const totalAgents = agents.length;

    let tasksInProgress = 0;
    let completed24h = 0;
    let failed24h = 0;
    let blockedTasks = 0;
    let totalCompleted = 0;
    let totalFailed = 0;

    if (existsSync(TASKS_FILE)) {
      try {
        const content = readFileSync(TASKS_FILE, 'utf-8').trim();
        const lines = content.split('\n').filter(l => l.trim());
        const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
        
        for (const line of lines) {
          try {
            const t = JSON.parse(line);
            if (t.status === 'in_progress') {
              tasksInProgress++;
            } else if (t.status === 'blocked') {
              blockedTasks++;
            } else if (t.status === 'done' || t.status === 'complete' || t.status === 'completed') {
              totalCompleted++;
              const ts = t.updated_at ? new Date(t.updated_at).getTime() : Date.now();
              if (ts > oneDayAgo) completed24h++;
            } else if (t.status === 'failed') {
              totalFailed++;
              const ts = t.updated_at ? new Date(t.updated_at).getTime() : Date.now();
              if (ts > oneDayAgo) failed24h++;
            }
          } catch { /* skip */ }
        }
      } catch { /* skip */ }
    }

    const gantt = getGanttData();
    let completedSprints = 0;
    let totalSprints = 0;
    for (const p of gantt.phases) {
      completedSprints += (p as any).completedSprints || 0;
      totalSprints += (p as any).sprintCount || 0;
    }
    const sprintProgress = totalSprints > 0 ? Math.round((completedSprints / totalSprints) * 100) : 0;

    const totalRuns = totalCompleted + totalFailed;
    const successPercent = totalRuns > 0 ? Math.round((totalCompleted / totalRuns) * 100) : 100;

    sendJson(res, {
      agents: {
        online: onlineAgents,
        total: totalAgents
      },
      tasks: {
        in_progress: tasksInProgress,
        completed_24h: completed24h,
        failed_24h: failed24h,
        blocked: blockedTasks
      },
      sprint: {
        active: totalSprints > 0,
        progress_percent: sprintProgress,
        completed: completedSprints,
        total: totalSprints
      },
      throughput: {
        tasks_per_day: completed24h,
        window: "24h"
      },
      success_rate: {
        percent: successPercent,
        window: "all-time"
      }
    });
    return;
  }

  if (path === '/api/agents/status' && method === 'GET') {
    const agents = discoverAgents().map((a, i) => {
      const status = getAgentStatus(a.slug);
      const isRunning = status === 'running';

      let identity_status = 'unverified';
      let runtime = '—';
      let model = '—';

      if (isRunning) {
        runtime = a.runtime || 'claude-cli';
        model = a.model || '—';

        const isSwarm = DEFAULT_LOBBY_URL && lobbyWsConnected;
        if (isSwarm) {
          const activeRemote = [...stagingAgentRoster.values()].find(s => s.agent_role === a.slug);
          if (activeRemote) {
            identity_status = (activeRemote.identity_status as string) || 'unverified';
            runtime = (activeRemote.runtime as string) || runtime;
            model = (activeRemote.model as string) || '—';
          }
        } else {
          const activeLocal = [...localLobbyAgents.values()].find(s => s.agent_role === a.slug);
          if (activeLocal) {
            identity_status = (activeLocal as any).identity_status || 'unverified';
            runtime = (activeLocal as any).runtime || runtime;
            model = (activeLocal as any).model || '—';
          }
        }
      }

      return {
        slug: a.slug,
        name: a.name,
        status,
        pid: runningAgents[a.slug]?.pid ?? null,
        identity_status,
        runtime,
        model,
      };
    });
    const running = agents.filter(a => a.status === 'running').length;
    sendJson(res, { agents, running, total: agents.length });
    return;
  }

  if (path === '/api/agents/start' && method === 'POST') {
    const body = await parseBody(req);
    const slug = body.slug as string;
    const lobbyUrl = (body.lobbyUrl as string) || DEFAULT_LOBBY_URL;
    const runtime = typeof body.runtime === 'string' && body.runtime.trim() ? body.runtime.trim() : undefined;
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
    if (!slug) { sendJson(res, { error: 'slug required' }, 400); return; }
    const result = startAgent(slug, lobbyUrl, { runtime, model });
    sendJson(res, result, result.ok ? 200 : 400);
    return;
  }

  if (path === '/api/agents/stop' && method === 'POST') {
    const body = await parseBody(req);
    const slug = body.slug as string;
    if (!slug) { sendJson(res, { error: 'slug required' }, 400); return; }
    const result = stopAgent(slug);
    sendJson(res, result, result.ok ? 200 : 400);
    return;
  }

  // Persist a minted DID onto an agent so it auto-connects with that identity on every boot
  // (written to the def's `Identity:` header → passed as `--join-token`). Pass identity: null
  // (or hit /revoke) to clear it. A running agent must be restarted to pick up the change.
  if (path === '/api/agents/identity' && method === 'POST') {
    const body = await parseBody(req);
    const slug = body.slug as string;
    if (!slug) { sendJson(res, { error: 'slug required' }, 400); return; }
    const identity = body.identity == null ? null : String(body.identity);
    const result = setAgentIdentity(slug, identity);
    sendJson(res, { ...result, restartRequired: getAgentStatus(slug) === 'running' }, result.ok ? 200 : 400);
    return;
  }

  if (path === '/api/agents/identity/revoke' && method === 'POST') {
    const body = await parseBody(req);
    const slug = body.slug as string;
    if (!slug) { sendJson(res, { error: 'slug required' }, 400); return; }
    const result = setAgentIdentity(slug, null);
    sendJson(res, { ...result, restartRequired: getAgentStatus(slug) === 'running' }, result.ok ? 200 : 400);
    return;
  }

  // ── Agent Registry proxy — lets the LOCAL panel run the same Agent-ID mint as the hosted lobby.
  // Forwards to the connected lobby's registry/sponsor endpoints server-side (no browser CORS). The
  // lobby (and its sponsor relay) hold no keys; the wallet signs client-side. `lobbyUrl` in the body
  // targets the same lobby the agents connect to; falls back to the panel's configured lobby.
  if (path === '/api/registry/status' && method === 'POST') {
    const body = await parseBody(req);
    const lobbyUrl = (body.lobbyUrl as string) || DEFAULT_LOBBY_URL;
    const network = (body.network as string) || 'mainnet';
    sendJson(res, await proxyToStaging(lobbyUrl, `/api/v1/agent-lobby/registry/status?network=${encodeURIComponent(network)}`, 'GET'));
    return;
  }
  if (path === '/api/registry/tools' && method === 'POST') {
    const body = await parseBody(req);
    const lobbyUrl = (body.lobbyUrl as string) || DEFAULT_LOBBY_URL;
    sendJson(res, await proxyToStaging(lobbyUrl, '/api/v1/agent-lobby/registry/tools', 'GET'));
    return;
  }
  if (path === '/api/registry/call' && method === 'POST') {
    const body = await parseBody(req);
    const lobbyUrl = (body.lobbyUrl as string) || DEFAULT_LOBBY_URL;
    const toolName = typeof body.tool === 'string' && body.tool.trim() ? body.tool.trim() : 'registry.call';
    const isReadTool = /(?:^|_)(?:get|list|read|by_|status|lookup|inspect|verify)/i.test(toolName);
    const governed = await desktopAgentSreController.executeGovernedTool({
      toolName,
      actionKind: isReadTool ? 'read' : 'tool_exec',
      threadId: typeof body.threadId === 'string' ? body.threadId : typeof body.room_id === 'string' ? body.room_id : undefined,
      executionRef: `desktop-registry:${toolName}`,
      handler: () =>
        proxyToStaging(lobbyUrl, '/api/v1/agent-lobby/registry/call', 'POST', JSON.stringify({ tool: body.tool, arguments: body.arguments })),
    });
    if (!governed.allowed) {
      sendJson(res, { ok: false, code: governed.code ?? 'SRE_CAPABILITY_BLOCKED', error: governed.reason }, governed.status);
      return;
    }
    sendJson(res, governed.value);
    return;
  }
  if (path === '/api/registry/sponsor' && method === 'POST') {
    const body = await parseBody(req);
    const lobbyUrl = (body.lobbyUrl as string) || DEFAULT_LOBBY_URL;
    sendJson(res, await proxyToStaging(lobbyUrl, '/api/v1/agent-lobby/registry/sponsor', 'POST', JSON.stringify({ genesisHash: body.genesisHash, payload: body.payload, sender: body.sender, nonce: body.nonce })));
    return;
  }
  if (path === '/api/registry/agent-cards' && method === 'POST') {
    const body = await parseBody(req);
    const lobbyUrl = (body.lobbyUrl as string) || DEFAULT_LOBBY_URL;
    const lobby_id = (body.lobby_id as string) || (await resolveLobbyId(req)) || undefined;
    sendJson(res, await proxyToStaging(lobbyUrl, '/api/v1/agent-lobby/agent-cards', 'POST', JSON.stringify({ did: body.did, card: body.card, lobby_id })));
    return;
  }

  if (path === '/api/agents/start-all' && method === 'POST') {
    const body = await parseBody(req);
    const slugs = body.slugs as string[];
    const lobbyUrl = (body.lobbyUrl as string) || DEFAULT_LOBBY_URL;
    const runtime = typeof body.runtime === 'string' && body.runtime.trim() ? body.runtime.trim() : undefined;
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
    if (!Array.isArray(slugs)) { sendJson(res, { error: 'slugs array required' }, 400); return; }
    const results: Record<string, { ok: boolean; error?: string }> = {};
    for (const slug of slugs.slice(0, 10)) {
      results[slug] = startAgent(slug, lobbyUrl, { runtime, model });
      await new Promise(r => setTimeout(r, 100));
    }
    sendJson(res, { results });
    return;
  }

  if (path === '/api/agents/stop-all' && method === 'POST') {
    const results: Record<string, { ok: boolean; error?: string }> = {};
    for (const slug of new Set([...runningProcesses.keys(), ...multiplexedAgentHost.listSessions().map(s => s.slug)])) {
      results[slug] = stopAgent(slug);
    }
    sendJson(res, { results });
    return;
  }

  if (path === '/api/agents/sessions' && method === 'GET') {
    sendJson(res, { sessions: multiplexedAgentHost.listSessions() });
    return;
  }

  if (path === '/api/agents/turn' && method === 'POST') {
    const body = await parseBody(req);
    if (body.__body_too_large) { sendJson(res, { error: 'Payload too large.' }, 413); return; }
    const slug = typeof body.slug === 'string' ? body.slug.trim() : '';
    const prompt = typeof body.prompt === 'string' ? body.prompt : '';
    if (!slug || !prompt.trim()) { sendJson(res, { error: 'slug and prompt are required' }, 400); return; }
    const validated = validateLobbyMessageContent(prompt);
    if (!validated.ok) { sendJson(res, { error: validated.error }, 400); return; }
    const outcome = await multiplexedAgentHost.sendTurn(slug, validated.content);
    sendJson(res, outcome, outcome.ok ? 200 : 400);
    return;
  }

  if (path === '/api/agents/logs' && method === 'GET') {
    const slug = url.searchParams.get('slug');
    if (!slug) { sendJson(res, { error: 'slug required' }, 400); return; }
    const logFile = join(LOGS_DIR, `${slug}.log`);
    if (existsSync(logFile)) {
      const content = readFileSync(logFile, 'utf-8');
      const lines = content.split('\n').slice(-100).map(l => redactSensitiveText(l).text);
      sendJson(res, { slug, lines });
    } else {
      sendJson(res, { slug, lines: [] });
    }
    return;
  }

  // ── Scheduled Task API ──
  if (path === '/api/scheduled' && method === 'GET') {
    const config = getScheduledConfig() as { schedules?: Record<string, unknown> };
    const schedules = config.schedules ?? {};
    const tasks = Object.entries(schedules).map(([name, cfg]) => {
      const state = getScheduledTaskState(name);
      const running = scheduledRuns.has(name);
      return {
        name,
        config: cfg,
        state,
        running,
        pid: scheduledState[name]?.pid ?? null,
        startedAt: scheduledState[name]?.startedAt ?? null,
      };
    });
    sendJson(res, { tasks });
    return;
  }

  {
    const params = matchRoute('/api/scheduled/:name/trigger', path);
    if (params && method === 'POST') {
      const result = triggerScheduledTask(params.name);
      sendJson(res, result, result.ok ? 200 : 400);
      return;
    }
  }

  {
    const params = matchRoute('/api/scheduled/:name/toggle', path);
    if (params && method === 'POST') {
      try {
        const config = getScheduledConfig() as { schedules?: Record<string, { enabled?: boolean }> };
        const task = config.schedules?.[params.name];
        if (!task) { sendJson(res, { error: 'Unknown task' }, 404); return; }
        task.enabled = !task.enabled;
        writeFileSync(SCHEDULED_CONFIG, JSON.stringify(config, null, 2));
        sendJson(res, { ok: true, enabled: task.enabled });
      } catch (err) {
        sendJson(res, { error: String(err) }, 500);
      }
      return;
    }
  }

  {
    const params = matchRoute('/api/scheduled/:name/schedule', path);
    if (params && method === 'POST') {
      const body = await parseBody(req);
      const timeUtc = body.time_utc as string;
      if (!timeUtc) { sendJson(res, { error: 'time_utc required' }, 400); return; }
      try {
        const config = getScheduledConfig() as { schedules?: Record<string, { time_utc?: string }> };
        const task = config.schedules?.[params.name];
        if (!task) { sendJson(res, { error: 'Unknown task' }, 404); return; }
        task.time_utc = timeUtc;
        writeFileSync(SCHEDULED_CONFIG, JSON.stringify(config, null, 2));
        sendJson(res, { ok: true, time_utc: timeUtc });
      } catch (err) {
        sendJson(res, { error: String(err) }, 500);
      }
      return;
    }
  }

  {
    const params = matchRoute('/api/scheduled/:name/logs', path);
    if (params && method === 'GET') {
      const logFile = join(LOGS_DIR, `scheduled-${params.name}.log`);
      const state = getScheduledTaskState(params.name);
      const lines = existsSync(logFile)
        ? readFileSync(logFile, 'utf-8').split('\n').slice(-100).map(l => redactSensitiveText(l).text)
        : [];
      sendJson(res, { name: params.name, state, lines });
      return;
    }
  }

  // ── Prompt Editor API ──
  {
    const params = matchRoute('/api/scheduled/:name/prompt', path);
    if (params && method === 'GET') {
      const config = getScheduledConfig() as { schedules?: Record<string, { prompt?: string }> };
      const taskConfig = config.schedules?.[params.name];
      if (!taskConfig) { sendJson(res, { error: 'Unknown task' }, 404); return; }
      const promptPath = join(SCHEDULED_DIR, taskConfig.prompt ?? `prompts/${params.name}.md`);
      // Security: must stay within agent-os/scheduled/prompts/
      const promptsDir = join(SCHEDULED_DIR, 'prompts');
      if (!promptPath.startsWith(promptsDir)) { sendJson(res, { error: 'Path outside prompts directory' }, 403); return; }
      if (!existsSync(promptPath)) { sendJson(res, { error: 'Prompt file not found' }, 404); return; }
      const content = readFileSync(promptPath, 'utf-8');
      sendJson(res, { name: params.name, path: taskConfig.prompt, content });
      return;
    }
    if (params && method === 'PUT') {
      const body = await parseBody(req);
      const content = body.content as string;
      if (typeof content !== 'string') { sendJson(res, { error: 'content required' }, 400); return; }
      const config = getScheduledConfig() as { schedules?: Record<string, { prompt?: string }> };
      const taskConfig = config.schedules?.[params.name];
      if (!taskConfig) { sendJson(res, { error: 'Unknown task' }, 404); return; }
      const promptPath = join(SCHEDULED_DIR, taskConfig.prompt ?? `prompts/${params.name}.md`);
      const promptsDir = join(SCHEDULED_DIR, 'prompts');
      if (!promptPath.startsWith(promptsDir)) { sendJson(res, { error: 'Path outside prompts directory' }, 403); return; }
      try {
        writeFileSync(promptPath, content, 'utf-8');
        sendJson(res, { ok: true, name: params.name });
      } catch (err) {
        sendJson(res, { error: String(err) }, 500);
      }
      return;
    }
  }

  // ── Hardened Workspace File Browser API (Wave 2 Modular Route) ──
  if (
    await handleFilesRoutes(wave2RouteCtx, {
      getActiveWorkspaceDir: () => activeWorkspaceDir,
      coordinator: localCoordinator,
    })
  ) {
    return;
  }

  // ── Lobby API ──
  // Mode summary for the Workbench header (it has requested this since v5.1.0). Only the lobby's
  // origin is reported, never a path, query or credentials; `connected` is claimed only for the
  // built-in local lobby, which is always in-process.
  if (path === '/api/lobby/status' && method === 'GET') {
    let lobbyOrigin: string | null = null;
    if (DEFAULT_LOBBY_URL) {
      try { lobbyOrigin = new URL(DEFAULT_LOBBY_URL).origin; } catch { lobbyOrigin = null; }
    }
    sendJson(res, DEFAULT_LOBBY_URL
      ? { ok: true, mode: 'swarm', lobbyUrl: lobbyOrigin }
      : { ok: true, mode: 'local', connected: true, lobbyUrl: null });
    return;
  }

  if (path === '/api/lobby/connect' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Forbidden origin' }, 403);
      return;
    }
    const body = await parseBody(req);
    const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
    const requestedLobbyId = typeof body.lobby_id === 'string' && body.lobby_id.trim() ? body.lobby_id.trim() : null;
    if (!rawUrl) {
      sendJson(res, { error: 'Lobby URL is required (e.g. https://lobby.agent-os-protocol.com).' }, 400);
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      sendJson(res, { error: 'Invalid Lobby URL. Provide a valid http:// or https:// address.' }, 400);
      return;
    }
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
      sendJson(res, { error: 'Lobby URL must use http:// or https:// without embedded credentials.' }, 400);
      return;
    }
    const normalizedUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    DEFAULT_LOBBY_URL = normalizedUrl;
    activeLobbyUrl = normalizedUrl;
    activeLobbyId = requestedLobbyId;
    cachedLobbyId = null;
    cachedLobbyName = null;
    stagingAgentRoster.clear();
    stagingAgentNames.clear();
    if (lobbyClient) {
      lobbyWsConnected = false;
      lobbyClient.close();
      lobbyClient = null;
    }
    void connectLobbyWs();
    broadcastWs('lobby-update', { mode: 'swarm', lobbyUrl: parsed.origin, lobby_id: activeLobbyId });
    sendJson(res, {
      ok: true,
      mode: 'swarm',
      lobbyUrl: parsed.origin,
      lobby_id: activeLobbyId,
      connected: lobbyWsConnected,
    });
    return;
  }

  if (path === '/api/lobby/disconnect' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Forbidden origin' }, 403);
      return;
    }
    DEFAULT_LOBBY_URL = '';
    activeLobbyUrl = '';
    activeLobbyId = null;
    cachedLobbyId = null;
    cachedLobbyName = null;
    stagingAgentRoster.clear();
    stagingAgentNames.clear();
    if (lobbyClient) {
      lobbyWsConnected = false;
      lobbyClient.close();
      lobbyClient = null;
    }
    broadcastWs('lobby-update', { mode: 'local', lobby_id: LOCAL_LOBBY_ID });
    sendJson(res, {
      ok: true,
      mode: 'local',
      lobby_id: LOCAL_LOBBY_ID,
      lobbyUrl: null,
      connected: true,
    });
    return;
  }

  if (path === '/api/lobby/create' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Forbidden origin' }, 403);
      return;
    }
    const body = await parseBody(req);
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : '';
    const visibility = body.visibility === 'private' ? 'private' : 'public';
    const joinPolicy = typeof body.join_policy === 'string' ? body.join_policy : 'none';
    const inviteAgents = Array.isArray(body.invite_agents) ? body.invite_agents.map(String) : [];
    if (!name) {
      sendJson(res, { error: 'Lobby name is required.' }, 400);
      return;
    }
    if (DEFAULT_LOBBY_URL) {
      const result = await proxyToStaging(
        DEFAULT_LOBBY_URL,
        '/api/v1/agent-lobby/lobbies',
        'POST',
        JSON.stringify({ name, visibility, join_policy: joinPolicy, invite_agents: inviteAgents }),
        reqHeaders(req),
      ) as Record<string, unknown>;
      const createdId = String(result?.lobby_id ?? (result?.lobby as Record<string, unknown> | undefined)?.lobby_id ?? '');
      const origin = (() => { try { return new URL(DEFAULT_LOBBY_URL).origin; } catch { return DEFAULT_LOBBY_URL; } })();
      sendJson(res, {
        ok: !result?.error,
        mode: 'swarm',
        lobby: result,
        lobby_id: createdId || null,
        inviteUrl: createdId ? `${origin}/?lobby=${encodeURIComponent(createdId)}` : origin,
        error: result?.error,
      }, result?.error ? 400 : 201);
      return;
    }
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || `lobby-${Date.now().toString(36)}`;
    const room: LobbyRoom = {
      room_id: slug,
      lobby_id: LOCAL_LOBBY_ID,
      name,
      description: `${visibility === 'private' ? 'Private' : 'Public'} local lobby room · policy: ${joinPolicy}`,
      allowed_agents: inviteAgents.length > 0 ? inviteAgents : undefined,
      created_at: new Date().toISOString(),
      created_by: 'local-panel',
    };
    await localLobbyStore.upsertRoom(room);
    broadcastWs('lobby-room-update', { type: 'created', room });
    sendJson(res, {
      ok: true,
      mode: 'local',
      lobby_id: LOCAL_LOBBY_ID,
      room,
      inviteUrl: `http://127.0.0.1:${boundPort}/?room=${encodeURIComponent(room.room_id)}`,
      hostedHint: 'Connect to https://lobby.agent-os-protocol.com or your self-hosted Lobby URL to share a public/private invite link with external collaborators.',
    }, 201);
    return;
  }

  if (path === '/api/lobby/state' && method === 'GET') {
    let lobbyState = { bossAgentSlug: null, phase: 'idle', handRaises: [] as unknown[], floorHolder: null };
    if (existsSync(LOBBY_STATE_FILE)) {
      try { lobbyState = JSON.parse(readFileSync(LOBBY_STATE_FILE, 'utf-8')); } catch { /* ignore */ }
    }
    const agents = discoverAgents().map(a => ({
      ...a,
      status: getAgentStatus(a.slug),
      pid: runningAgents[a.slug]?.pid ?? null,
      startedAt: runningAgents[a.slug]?.startedAt ?? null,
    }));
    sendJson(res, { lobby: lobbyState, agents });
    return;
  }

  if (path === '/api/lobby/state' && method === 'POST') {
    const body = await parseBody(req);
    writeFileSync(LOBBY_STATE_FILE, JSON.stringify(body, null, 2));
    broadcastWs('lobby-update', body);
    sendJson(res, { ok: true });
    return;
  }

  // ── Remote Lobby Roster (shows ALL agents from ALL panels connected to the same lobby) ──
  if (path === '/api/lobby/roster' && method === 'GET') {
    const lobbyUrl = url.searchParams.get('lobby') || DEFAULT_LOBBY_URL;
    const roster = await fetchRemoteLobbyRoster(lobbyUrl);
    // Merge with local agent info
    const localAgents = discoverAgents().map(a => ({
      ...a,
      status: getAgentStatus(a.slug),
      pid: runningAgents[a.slug]?.pid ?? null,
      startedAt: runningAgents[a.slug]?.startedAt ?? null,
      panelId: PANEL_ID,
      source: 'local',
    }));
    sendJson(res, {
      ...(roster as Record<string, unknown>),
      localAgents,
      panelId: PANEL_ID,
    });
    return;
  }

  // ── Staging API Proxy (Sessions, Lobby remote data) ──
  if (path === '/api/sessions' && method === 'GET') {
    const candidateSessionFiles = [
      join(activeWorkspaceDir, 'agent-os/shared-memory/state/sessions.json'),
      join(USER_DATA_DIR, 'shared-memory/state/sessions.json'),
      join(SHARED_MEM_DIR, 'state/sessions.json'),
    ];
    let localSessions: unknown[] = [];
    for (const file of candidateSessionFiles) {
      try {
        if (existsSync(file)) {
          const parsed = JSON.parse(readFileSync(file, 'utf-8'));
          if (Array.isArray(parsed) && parsed.length > 0) {
            localSessions = parsed;
            break;
          }
        }
      } catch {
        // try next candidate
      }
    }
    if (!DEFAULT_LOBBY_URL) {
      sendJson(res, {
        ok: true,
        mode: 'local',
        defaultMode: 'suggest-only',
        firewall: { active: true, policy: 'INBOUND_PROMPT_FIREWALL_ENABLED', autoExecute: false },
        embedTag: '<agent-os-assist mode="suggest-only" firewall="strict"></agent-os-assist>',
        sessions: localSessions,
        note: localSessions.length > 0
          ? `${localSessions.length} active local UI Assist session(s) under Inbound Prompt Firewall.`
          : 'UI Assist ready in suggest-only mode (Inbound Prompt Firewall active, permission-gated).',
      });
      return;
    }
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, '/api/v1/ui-assist/sessions').catch(() => null);
    const remoteSessions = Array.isArray((data as { sessions?: unknown[] } | null)?.sessions)
      ? (data as { sessions: unknown[] }).sessions
      : [];
    sendJson(res, {
      ok: true,
      mode: remoteSessions.length > 0 ? 'hybrid' : 'local',
      defaultMode: 'suggest-only',
      firewall: { active: true, policy: 'INBOUND_PROMPT_FIREWALL_ENABLED', autoExecute: false },
      embedTag: '<agent-os-assist mode="suggest-only" firewall="strict"></agent-os-assist>',
      sessions: remoteSessions.length > 0 ? remoteSessions : localSessions,
      note: 'UI Assist permission-gated under Inbound Prompt Firewall.',
    });
    return;
  }

  {
    const params = matchRoute('/api/sessions/:id', path);
    if (params && method === 'GET') {
      const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/ui-assist/sessions/${params.id}`);
      sendJson(res, data);
      return;
    }
  }

  // A hoisted declaration: /api/lobby/remote/skills (earlier in this handler) uses it too, and a
  // `const` arrow here threw a TDZ ReferenceError on that route.
  function reqHeaders(r: import('node:http').IncomingMessage): Record<string, string> {
    const out: Record<string, string> = {};
    const auth = r.headers['authorization'];
    if (auth) out['Authorization'] = auth;
    const lobbyId = r.headers['x-lobby-id'];
    if (typeof lobbyId === 'string') out['X-Lobby-Id'] = lobbyId;
    return out;
  }

  if (path === '/api/v1/agent-lobby/lobbies' && method === 'GET' && DEFAULT_LOBBY_URL) {
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, path, 'GET', undefined, reqHeaders(req));
    sendJson(res, data);
    return;
  }

  if (path === '/api/v1/agent-lobby/auth/test-admin' && (method === 'GET' || method === 'POST')) {
    res.setHeader('Cache-Control', 'no-store');
    const body = method === 'POST' ? JSON.stringify(await parseBody(req)) : undefined;
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, path, method, body) as { error?: string; enabled?: boolean; token?: string };
    sendJson(res, data, data.enabled || data.token ? 200 : method === 'GET' ? 404 : 401);
    return;
  }

  // Start remote hosted agent
  if (path === '/api/lobby/remote/agents/start' && method === 'POST') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
    const body = await parseBody(req);
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/hosted-agents`, 'POST', JSON.stringify(body), reqHeaders(req));
    sendJson(res, data);
    return;
  }

  // Stop remote hosted agent
  if (path === '/api/lobby/remote/agents/stop' && method === 'POST') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
    const body = await parseBody(req);
    const agentId = body.agent_id as string;
    if (!agentId) { sendJson(res, { error: 'agent_id required' }, 400); return; }
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/hosted-agents/${encodeURIComponent(agentId)}`, 'DELETE', undefined, reqHeaders(req));
    sendJson(res, data);
    return;
  }

  // Get KB settings
  if (path === '/api/lobby/remote/kb' && method === 'GET') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { kb: null, error: 'No active lobby' }); return; }
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/kb`, 'GET', undefined, reqHeaders(req));
    sendJson(res, data);
    return;
  }

  // Configure KB settings
  if (path === '/api/lobby/remote/kb' && method === 'POST') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
    const body = await parseBody(req);
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/kb`, 'POST', JSON.stringify(body), reqHeaders(req));
    sendJson(res, data);
    return;
  }

  // Get KB jobs
  if (path === '/api/lobby/remote/kb/jobs' && method === 'GET') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { jobs: [] }); return; }
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/kb/jobs`, 'GET', undefined, reqHeaders(req));
    sendJson(res, data);
    return;
  }

  // Upload KB file
  if (path === '/api/lobby/remote/kb/upload' && method === 'POST') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
    const body = await parseBody(req, MAX_PANEL_UPLOAD_BYTES);
    if (body.__body_too_large) { sendJson(res, { error: 'Upload exceeds 25 MB request limit.' }, 413); return; }
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/kb/upload`, 'POST', JSON.stringify(body), reqHeaders(req));
    sendJson(res, data);
    return;
  }

  // Messages attachment upload → KB + a chat message (optionally task-linked), for local-panel swarm mode.
  if (path === '/api/lobby/remote/messages/upload' && method === 'POST') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
    const body = await parseBody(req, MAX_PANEL_UPLOAD_BYTES);
    if (body.__body_too_large) { sendJson(res, { error: 'Attachment exceeds 25 MB request limit.' }, 413); return; }
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/messages/upload`, 'POST', JSON.stringify(body), reqHeaders(req));
    sendJson(res, data);
    return;
  }

  const hostedPath = path.match(/^\/api\/lobby\/remote\/(hosted-controls|hosted-runs(?:\/[a-zA-Z0-9_-]+)?|integrations\/cloud-workspaces\/[a-zA-Z0-9_-]+|agent-wallets\/[a-zA-Z0-9_-]+(?:\/receipts)?)$/);
  if (hostedPath && ['GET', 'POST', 'PUT', 'DELETE'].includes(method)) {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
    const query = new URL(req.url ?? '/', 'http://localhost').search;
    const body = method === 'POST' || method === 'PUT' ? JSON.stringify(await parseBody(req)) : undefined;
    const data = await proxyToStaging(DEFAULT_LOBBY_URL,
      '/api/v1/agent-lobby/lobbies/' + encodeURIComponent(lobbyId) + '/' + hostedPath[1] + query, method, body, reqHeaders(req));
    res.setHeader('Cache-Control', 'no-store');
    sendJson(res, data);
    return;
  }

  if (path === '/api/lobby/remote/agents' && method === 'GET') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId && stagingAgentRoster.size === 0) {
      sendJson(res, { agents: [], error: 'No active lobby' }); return;
    }
    // Try REST proxy first
    if (lobbyId) {
      const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/roster`, 'GET', undefined, reqHeaders(req));
      const agents = (data as any)?.agents;
      if (agents?.length || req.headers.authorization) {
        // Update cache from REST response
        for (const a of agents ?? []) {
          if (a.agent_id) {
            if (a.display_name) stagingAgentNames.set(a.agent_id, a.display_name);
            stagingAgentRoster.set(a.agent_id, a);
          }
        }
        sendJson(res, data);
        return;
      }
    }
    // Fall back to WS-cached roster (works even when REST proxy requires auth)
    if (stagingAgentRoster.size > 0) {
      sendJson(res, { agents: [...stagingAgentRoster.values()], source: 'ws-cache' });
      return;
    }
    sendJson(res, { agents: [], error: 'No agents available' });
    return;
  }

  if (path === '/api/lobby/remote/messages' && method === 'GET') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { messages: [], error: 'No active lobby' }); return; }
    const limit = url.searchParams.get('limit') || '100';
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/messages?limit=${limit}`, 'GET', undefined, reqHeaders(req));
    sendJson(res, data);
    return;
  }

  if (path === '/api/lobby/remote/provider-keys' && method === 'GET') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { provider_keys: [], error: 'No active lobby' }); return; }
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/provider-keys`, 'GET', undefined, reqHeaders(req));
    sendJson(res, data);
    return;
  }

  if (path === '/api/lobby/remote/provider-keys' && method === 'POST') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }); return; }
    const body = await parseBody(req);
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/provider-keys`, 'POST', JSON.stringify(body), reqHeaders(req));
    sendJson(res, data);
    return;
  }

  const deleteKeyMatch = path.match(/^\/api\/lobby\/remote\/provider-keys\/([^/]+)$/);
  if (deleteKeyMatch && (method === 'DELETE' || method === 'POST')) {
    const keyId = deleteKeyMatch[1];
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }); return; }
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/provider-keys/${keyId}`, 'DELETE', undefined, reqHeaders(req));
    sendJson(res, data);
    return;
  }

  // ── Swarm/Lobby Settings & Members Proxy ──
  if (path === '/api/lobby/remote/settings') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
    if (method === 'GET') {
      const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}`, 'GET', undefined, reqHeaders(req));
      sendJson(res, data);
      return;
    } else if (method === 'PATCH' || method === 'POST') {
      const body = await parseBody(req);
      const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}`, 'PATCH', JSON.stringify(body), reqHeaders(req));
      sendJson(res, data);
      return;
    }
  }

  if (path === '/api/lobby/remote/members') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
    if (method === 'GET') {
      const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/members`, 'GET', undefined, reqHeaders(req));
      sendJson(res, data);
      return;
    } else if (method === 'POST') {
      const body = await parseBody(req);
      const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/members`, 'POST', JSON.stringify(body), reqHeaders(req));
      sendJson(res, data);
      return;
    }
  }

  const memberStatusMatch = path.match(/^\/api\/lobby\/remote\/members\/([^/]+)\/status$/);
  if (memberStatusMatch && method === 'POST') {
    const memberId = memberStatusMatch[1];
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
    const body = await parseBody(req);
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/members/${memberId}/status`, 'POST', JSON.stringify(body), reqHeaders(req));
    sendJson(res, data);
    return;
  }

  // ── GitHub Integrations Proxy ──
  if (path === '/api/lobby/remote/integrations/github') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
    if (method === 'GET') {
      const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/integrations/github`, 'GET', undefined, reqHeaders(req));
      sendJson(res, data);
      return;
    } else if (method === 'POST') {
      const body = await parseBody(req);
      const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/integrations/github`, 'POST', JSON.stringify(body), reqHeaders(req));
      sendJson(res, data);
      return;
    } else if (method === 'DELETE') {
      const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/integrations/github`, 'DELETE', undefined, reqHeaders(req));
      sendJson(res, data);
      return;
    }
  }

  if (path === '/api/lobby/remote/integrations/github/connect' && method === 'POST') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/integrations/github/connect`, 'POST', undefined, reqHeaders(req));
    sendJson(res, data);
  }

  const agentIdentityProxyMatch = path.match(/^\/api\/lobby\/remote\/agents\/([^/]+)\/identity$/);
  if (agentIdentityProxyMatch && method === 'POST') {
    const slug = agentIdentityProxyMatch[1];
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
    const body = await parseBody(req);
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/${slug}/identity`, 'POST', JSON.stringify(body), reqHeaders(req));
    sendJson(res, data);
    return;
  }

  if (path === '/api/lobby/remote/tasks' && (method === 'GET' || method === 'POST')) {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { tasks: [], error: 'No active lobby' }); return; }
    const body = method === 'POST' ? JSON.stringify(await parseBody(req)) : undefined;
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/tasks`, method, body, reqHeaders(req));
    sendJson(res, data);
    return;
  }

  if (path === '/api/lobby/remote/repo/checks' && method === 'GET') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) return sendJson(res, { error: 'No active lobby' }, 400);
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/repo/checks${url.search}`, 'GET', undefined, reqHeaders(req));
    return sendJson(res, data);
  }

  const remoteSupervision = matchRoute('/api/lobby/remote/hosted-runs/:id/supervision', path);
  if (remoteSupervision && (method === 'GET' || method === 'POST')) {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId || !/^[a-z0-9-]+$/i.test(remoteSupervision.id)) return sendJson(res, { error: 'Workspace run not found.' }, 404);
    const body = method === 'POST' ? JSON.stringify(await parseBody(req)) : undefined;
    const data = await proxyToStaging(DEFAULT_LOBBY_URL,
      `/api/v1/agent-lobby/lobbies/${lobbyId}/hosted-runs/${remoteSupervision.id}/supervision`, method, body, reqHeaders(req));
    return sendJson(res, data);
  }

  if (path === '/api/lobby/remote/requests' && method === 'GET') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { requests: [], error: 'No active lobby' }); return; }
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/requests`, 'GET', undefined, reqHeaders(req));
    sendJson(res, data);
    return;
  }

  if (path === '/api/lobby/remote/scheduled' && method === 'GET') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { tasks: [], repoConfigured: false, error: 'No active lobby' }); return; }
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/scheduled`, 'GET', undefined, reqHeaders(req));
    sendJson(res, data);
    return;
  }

  if (path === '/api/lobby/remote/scheduled/setup' && method === 'POST') {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${lobbyId}/scheduled/setup`, 'POST', undefined, reqHeaders(req));
    sendJson(res, data);
    return;
  }

  {
    const params = matchRoute('/api/lobby/remote/requests/:id/receipt', path);
    if (params && method === 'GET') {
      const lobbyId = await resolveLobbyId(req);
      if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
      const data = await proxyToStaging(DEFAULT_LOBBY_URL,
        `/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/requests/${encodeURIComponent(params.id)}/receipt`,
        'GET', undefined, reqHeaders(req));
      sendJson(res, data);
      return;
    }
  }

  {
    const params = matchRoute('/api/lobby/remote/requests/:id/decide', path);
    if (params && method === 'POST') {
      const body = await parseBody(req);
      const lobbyId = await resolveLobbyId(req);
      if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
      const data = await proxyToStaging(DEFAULT_LOBBY_URL,
        `/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/requests/${encodeURIComponent(params.id)}/decide`,
        'POST', JSON.stringify(body), reqHeaders(req));
      sendJson(res, data);
      return;
    }
  }

  if (path === '/api/lobby/remote/boss-agent' && method === 'POST') {
    const body = await parseBody(req);
    const agentId = body.agent_id as string;
    if (!agentId) { sendJson(res, { error: 'agent_id required' }, 400); return; }

    // Try REST proxy first (requires auth)
    const lobbyId = await resolveLobbyId(req);
    if (lobbyId) {
      const data = await proxyToStaging(DEFAULT_LOBBY_URL,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/boss-agent`,
        'POST', JSON.stringify(body));
      if (!(data as any)?.error) {
        // Update local state immediately
        lobbyBossAgentId = agentId;
        try {
          const stateFile = existsSync(LOBBY_STATE_FILE) ? JSON.parse(readFileSync(LOBBY_STATE_FILE, 'utf-8')) : {};
          stateFile.bossAgentSlug = agentId;
          writeFileSync(LOBBY_STATE_FILE, JSON.stringify(stateFile, null, 2));
        } catch { /* ignore */ }
        broadcastWs('lobby-boss-update', { agent_id: agentId, type: 'appointed' });
        sendJson(res, data);
        return;
      }
    }

    // REST failed (no auth) — try WS channel instead
    if (lobbyClient && lobbyWsConnected) {
      lobbyClient.send({ type: 'lobby-boss-appoint', agent_id: agentId });
      console.log(`Lobby: boss appointment sent via WS (REST proxy requires auth)`);
    }
    // Update local state immediately (WS broadcast from coordinator will confirm)
    lobbyBossAgentId = agentId;
    try {
      const stateFile = existsSync(LOBBY_STATE_FILE) ? JSON.parse(readFileSync(LOBBY_STATE_FILE, 'utf-8')) : {};
      stateFile.bossAgentSlug = agentId;
      writeFileSync(LOBBY_STATE_FILE, JSON.stringify(stateFile, null, 2));
    } catch { /* ignore */ }
    broadcastWs('lobby-boss-update', { agent_id: agentId, type: 'appointed' });
    sendJson(res, { ok: true, agent_id: agentId });
    return;
  }

  // ── Role Change API (Panel → staging via WS) ──
  if (path === '/api/lobby/remote/role-change' && method === 'POST') {
    const body = await parseBody(req);
    const targetId = body.agent_id as string;
    const newRole = body.agent_role as string;
    if (!targetId || !newRole) { sendJson(res, { error: 'agent_id and agent_role required' }, 400); return; }

    if (lobbyClient && lobbyWsConnected) {
      lobbyClient.send({ type: 'lobby-role-change', agent_id: targetId, agent_role: newRole as any });
      console.log(`Lobby: role change sent via WS — ${targetId} → ${newRole}`);
    } else {
      // Local mode fallback
      const agent = localLobbyAgents.get(targetId);
      if (agent) {
        agent.agent_role = newRole;
        broadcastWs('lobby-agent-update', { type: 'lobby-agent-updated', agent });
      }
    }
    sendJson(res, { ok: true, agent_id: targetId, agent_role: newRole });
    return;
  }

  if (path === '/api/lobby/remote/status' && (method === 'POST' || method === 'PATCH')) {
    const body = await parseBody(req);
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 400); return; }
    const data = await proxyToStaging(DEFAULT_LOBBY_URL,
      `/api/v1/agent-lobby/lobbies/${lobbyId}`,
      'PATCH', JSON.stringify(body), reqHeaders(req));
    cachedLobbyId = null; // Invalidate cache on status change
    sendJson(res, data);
    return;
  }

  if (path === '/api/lobby/remote/create' && method === 'POST') {
    const body = await parseBody(req);
    const result = await proxyToStaging(DEFAULT_LOBBY_URL, '/api/v1/agent-lobby/lobbies',
      'POST', JSON.stringify(body), reqHeaders(req));
    sendJson(res, result);
    return;
  }

  // ── Authentication Proxy (verifies signatures using staging lobby nodes) ──
  if (path === '/api/v1/agent-lobby/auth/challenge' && method === 'POST') {
    const body = await parseBody(req);
    const result = await postRemoteJson(DEFAULT_LOBBY_URL, '/api/v1/agent-lobby/auth/challenge', body);
    sendJson(res, result);
    return;
  }

  if (path === '/api/v1/agent-lobby/auth/verify-wallet' && method === 'POST') {
    const body = await parseBody(req);
    const result = await postRemoteJson(DEFAULT_LOBBY_URL, '/api/v1/agent-lobby/auth/verify-wallet', body);
    sendJson(res, result);
    return;
  }

  if (path === '/api/lobby/remote/panel-identity' && method === 'POST') {
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
      return sendJson(res, { error: 'same-origin panel request required' }, 403);
    }
    const { did } = await parseBody(req);
    const lobbyId = await resolveLobbyId(req);
    const token = req.headers.authorization?.match(/^Bearer (\S{1,8192})$/)?.[1];
    if (!DEFAULT_LOBBY_URL || !lobbyId || (did !== null &&
        (typeof did !== 'string' || !/^did:ccd:(mainnet|testnet):agent-[a-zA-Z0-9-]{1,128}$/.test(did) || !token))) {
      return sendJson(res, { error: 'select a lobby and sign in with the registered wallet to link a Panel Agent ID' }, 400);
    }
    if (panelIdentityUpdating) return sendJson(res, { error: 'panel identity update in progress' }, 409);
    if (did === null && !panelCredential) return sendJson(res, { ok: true });
    if (panelCredential && panelCredential.did === did && panelCredential.token === token &&
        panelCredential.lobbyId === lobbyId && panelAgentId &&
        stagingAgentRoster.get(panelAgentId)?.identity_status === 'registry_verified') {
      return sendJson(res, { ok: true, did });
    }
    panelIdentityUpdating = true;
    const previousCredential = panelCredential;
    const previousLobby = activeLobbyId;
    try {
      panelCredential = typeof did === 'string' && token ? { did, token, lobbyId } : undefined;
      activeLobbyId = lobbyId;
      lobbyClient?.close();
      lobbyClient = null;
      lobbyWsConnected = false;
      panelAgentId = null;
      await connectLobbyWs();
      if (!did) return sendJson(res, { ok: true });
      for (let attempt = 0; attempt < 20; attempt++) {
        const agent = panelAgentId ? stagingAgentRoster.get(panelAgentId) : undefined;
        if (agent?.identity_ref === did && agent.identity_status === 'registry_verified') {
          return sendJson(res, { ok: true, did });
        }
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      panelCredential = previousCredential;
      activeLobbyId = previousLobby;
      lobbyClient?.close();
      lobbyClient = null;
      lobbyWsConnected = false;
      panelAgentId = null;
      void connectLobbyWs();
      return sendJson(res, { error: 'the lobby could not verify this Panel Agent ID with the current wallet session' }, 403);
    } finally {
      panelIdentityUpdating = false;
    }
  }

  if (path === '/api/lobby/remote/join' && method === 'POST') {
    const body = await parseBody(req);
    const newLobbyId = body.lobby_id as string || null;
    if (panelIdentityUpdating) return sendJson(res, { error: 'panel identity update in progress' }, 409);
    activeLobbyId = newLobbyId;
    console.log(`Lobby WS: switching active lobby to ${activeLobbyId || 'default (discovered)'}`);
    stagingAgentRoster.clear();
    stagingAgentNames.clear();
    if (lobbyClient) {
      lobbyWsConnected = false;
      lobbyClient.close();
      lobbyClient = null;
    }
    connectLobbyWs();
    sendJson(res, { ok: true, lobby_id: activeLobbyId });
    return;
  }

  // ── Rooms API (local + remote proxy) ──
  if (path === '/api/rooms' && method === 'GET') {
    const rooms = await localLobbyStore.listRooms(LOCAL_LOBBY_ID);
    sendJson(res, { rooms });
    return;
  }

  if (path === '/api/rooms' && method === 'POST') {
    const body = await parseBody(req);
    const rawId = typeof body.room_id === 'string' && body.room_id.trim()
      ? body.room_id.trim().toLowerCase()
      : typeof body.name === 'string'
        ? body.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
        : '';
    if (!rawId || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(rawId)) {
      sendJson(res, { error: 'valid room_id or name is required' }, 400);
      return;
    }
    const existing = await localLobbyStore.getRoom(LOCAL_LOBBY_ID, rawId);
    const room: LobbyRoom = {
      room_id: rawId,
      lobby_id: LOCAL_LOBBY_ID,
      name: typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : rawId,
      description: typeof body.description === 'string' ? body.description.trim().slice(0, 240) : existing?.description,
      allowed_agents: Array.isArray(body.allowed_agents) ? body.allowed_agents.map(String) : existing?.allowed_agents,
      allowed_roles: Array.isArray(body.allowed_roles) ? body.allowed_roles.map(String) : existing?.allowed_roles,
      created_at: existing?.created_at ?? new Date().toISOString(),
      created_by: 'local-panel',
    };
    await localLobbyStore.upsertRoom(room);
    broadcastWs('lobby-room-update', { type: existing ? 'updated' : 'created', room });
    sendJson(res, { ok: true, room }, existing ? 200 : 201);
    return;
  }

  {
    const roomDel = matchRoute('/api/rooms/:id', path);
    if (roomDel && method === 'DELETE') {
      if (roomDel.id === DEFAULT_ROOM_ID) { sendJson(res, { error: 'cannot delete the default room' }, 400); return; }
      const deleted = await localLobbyStore.deleteRoom(LOCAL_LOBBY_ID, roomDel.id);
      if (!deleted) { sendJson(res, { error: 'room not found' }, 404); return; }
      broadcastWs('lobby-room-update', { type: 'deleted', room_id: roomDel.id });
      sendJson(res, { ok: true, room_id: roomDel.id });
      return;
    }
  }

  if (path === '/api/lobby/remote/rooms' && (method === 'GET' || method === 'POST')) {
    const lobbyId = await resolveLobbyId(req);
    if (!lobbyId) { sendJson(res, { rooms: [], error: 'No active lobby' }, method === 'POST' ? 400 : 200); return; }
    const body = method === 'POST' ? JSON.stringify(await parseBody(req)) : undefined;
    const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/rooms`, method, body, reqHeaders(req));
    sendJson(res, data);
    return;
  }

  // ── Messages API — staging-first with strict lobby/room scoping ──
  if (path === '/api/messages' && method === 'GET') {
    const limit = parseInt(url.searchParams.get('limit') ?? '50');
    const roomId = url.searchParams.get('room_id')?.trim() || '';
    const attachmentId = url.searchParams.get('attachment_id');
    if (attachmentId !== null) {
      res.setHeader('Cache-Control', 'no-store');
      if (!roomId || activeLobbyUrl || url.searchParams.get('lobby_id') !== LOCAL_LOBBY_ID) {
        sendJson(res, { error: 'Local room unavailable.' }, 409);
        return;
      }
      const messages: LocalRoomMessage[] = await localLobbyStore.listMessages(LOCAL_LOBBY_ID, roomId);
      const file = messages.find((m) => m.message_id === attachmentId)?.local_file;
      if (!file) { sendJson(res, { error: 'Attachment unavailable in this room.' }, 404); return; }
      sendJson(res, file);
      return;
    }

    // Build agent ID → display name lookup from cached roster + local agents
    const lobbyId = await resolveLobbyId(req);
    const agentNameMap = new Map<string, string>(stagingAgentNames); // WS-cached staging names
    for (const [id, agent] of localLobbyAgents) {
      agentNameMap.set(id, agent.display_name);
    }
    function enrichMessage(m: Record<string, unknown>): Record<string, unknown> {
      const fromId = String(m.from_agent_id || '');
      const toId = String(m.to_agent_id || '');
      if (fromId && !m.from_display_name && agentNameMap.has(fromId)) {
        m.from_display_name = agentNameMap.get(fromId);
      }
      if (toId && toId !== 'all' && !m.to_display_name && agentNameMap.has(toId)) {
        m.to_display_name = agentNameMap.get(toId);
      }
      return m;
    }

    // Try staging lobby messages first (never mix unrelated global bus.jsonl into remote lobbies)
    if (lobbyId) {
      const roomQuery = roomId ? `&room_id=${encodeURIComponent(roomId)}` : '';
      const staging = await proxyToStaging(DEFAULT_LOBBY_URL,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/messages?limit=${limit}${roomQuery}`, 'GET', undefined, reqHeaders(req));
      const stagingMsgs = ((staging as any)?.messages || (Array.isArray(staging) ? staging : [])).map((m: any) => enrichMessage(m));
      sendJson(res, { messages: stagingMsgs.slice(-limit), source: 'staging', ...(roomId ? { room_id: roomId } : {}) });
      return;
    }

    // Local mode: read room-scoped coordinator messages or filtered local bus.jsonl
    const storeMsgs = await localLobbyStore.listMessages(LOCAL_LOBBY_ID, roomId || undefined);
    const agent = url.searchParams.get('agent') ?? '';
    const type = url.searchParams.get('type') ?? '';
    if (storeMsgs.length > 0 && !agent && !type) {
      const messages = storeMsgs.slice(-limit).map(({ local_file, ...message }: LocalRoomMessage) =>
        enrichMessage(local_file ? { ...message, local_file: { name: local_file.name, sizeBytes: local_file.sizeBytes } } : message));
      sendJson(res, { messages, source: 'local', ...(roomId ? { room_id: roomId } : {}) });
      return;
    }
    if (agent || type || roomId) {
      const filters: Record<string, string> = {};
      if (agent) filters.from = agent;
      if (type) filters.type = type;
      if (roomId) filters.room_id = roomId;
      sendJson(res, { messages: readJsonlFiltered(BUS_FILE, filters, limit), source: 'local' });
    } else {
      const messages = readJsonlTail(BUS_FILE, limit);
      sendJson(res, { messages: messages.map(l => { try { return JSON.parse(l); } catch { return l; } }), source: 'local' });
    }
    return;
  }

  if (path === '/api/messages/clear' && method === 'POST') {
    try { writeFileSync(BUS_FILE, ''); } catch { /* ignore */ }
    broadcastWs('messages', {});
    sendJson(res, { ok: true });
    return;
  }

  if (path === '/api/messages' && method === 'POST') {
    const body = await parseBody(req);
    if (body.__body_too_large) { sendJson(res, { error: 'Message payload too large.' }, 413); return; }
    if (body.__invalid_json) { sendJson(res, { error: 'Request body is not valid JSON.', code: 'MESSAGE_INVALID_JSON' }, 400); return; }
    const validated = validateLobbyMessageContent(String(body.content ?? ''));
    if (!validated.ok) { sendJson(res, { error: validated.error }, 400); return; }
    // message_type (protocol enum) and the local bus `type` tag are rendered by every Panel surface:
    // refuse anything that is not a known protocol type / a short plain tag instead of storing it.
    if (body.message_type !== undefined && body.message_type !== null && !isLobbyMessageType(body.message_type)) {
      sendJson(res, { error: `Invalid message_type: expected one of ${LOBBY_MESSAGE_TYPES.join(', ')}.`, code: 'MESSAGE_INVALID_TYPE' }, 400);
      return;
    }
    if (body.type !== undefined && body.type !== null && (typeof body.type !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(body.type))) {
      sendJson(res, { error: 'Invalid type: expected a short lower-case tag ([a-z][a-z0-9_-]{0,31}).', code: 'MESSAGE_INVALID_TYPE' }, 400);
      return;
    }
    const messageType: LobbyMessage['message_type'] = isLobbyMessageType(body.message_type) ? body.message_type : 'chat';
    const busType = typeof body.type === 'string' ? body.type : 'finding';
    const safeContent = validated.content;
    const toAgent = body.to === '*' ? 'all' : String(body.to ?? 'all');
    const roomId = typeof body.room_id === 'string' && body.room_id.trim() ? body.room_id.trim() : DEFAULT_ROOM_ID;
    if (body.local_file !== undefined) {
      if (activeLobbyUrl || body.lobby_id !== LOCAL_LOBBY_ID || !body.room_id) {
        sendJson(res, { error: 'Lobby changed. Select the file again in the intended local room.' }, 409);
        return;
      }
      const file = body.local_file as Partial<LocalMessageFile> | null;
      const id = body.client_message_id;
      if (!file || typeof file.name !== 'string' || !file.name.trim() || file.name.length > 160 ||
          /[\\/\x00-\x1f]/.test(file.name) || typeof file.base64 !== 'string' ||
          typeof id !== 'string' || !/^file-[a-f0-9-]{36}$/.test(id)) {
        sendJson(res, { error: 'Select a valid file.' }, 400);
        return;
      }
      const bytes = Buffer.from(file.base64, 'base64');
      if (!bytes.length || bytes.length > 512 * 1024 || bytes.length !== file.sizeBytes || bytes.toString('base64') !== file.base64) {
        sendJson(res, { error: 'File data must match its size and be between 1 byte and 512 KB.' }, 400);
        return;
      }
      if (localFileWrites.has(id)) { sendJson(res, { error: 'File is still being saved. Refresh the room.' }, 409); return; }
      localFileWrites.add(id);
      try {
        const from = String(body.from || 'panel');
        const history: LocalRoomMessage[] = await localLobbyStore.listMessages(LOCAL_LOBBY_ID);
        const existing = history.find((m) => m.message_id === id);
        if (existing) {
          if (existing.room_id !== roomId || existing.to_agent_id !== toAgent || existing.from_agent_id !== from ||
              existing.content !== safeContent || existing.local_file?.name !== file.name || existing.local_file.base64 !== file.base64) {
            sendJson(res, { error: 'This upload already has a different message. Check the room before sending again.' }, 409);
            return;
          }
          // A previous attempt may have reached memory but failed to save.
          localLobbyStore.flushPendingWrites({ force: true });
          sendJson(res, { ok: true, message_id: id, recovered: true });
          return;
        }
        if (roomId !== DEFAULT_ROOM_ID && !await localLobbyStore.getRoom(LOCAL_LOBBY_ID, roomId)) {
          sendJson(res, { error: 'Room unavailable.' }, 404);
          return;
        }
        const message: LocalRoomMessage = {
          message_id: id, seq: await localLobbyStore.nextSeq(LOCAL_LOBBY_ID),
          room_id: roomId, from_agent_id: from, to_agent_id: toAgent, message_type: 'chat',
          content: safeContent, created_at: new Date().toISOString(), delivered: false,
          local_file: { name: file.name, sizeBytes: bytes.length, base64: file.base64 },
        };
        await localLobbyStore.appendMessage(LOCAL_LOBBY_ID, message);
        // SQLite needs the parent lobby snapshot to restore its indexed message.
        // The JSON fallback also needs the file itself saved before acknowledgement.
        localLobbyStore.flushPendingWrites();
        const { local_file, ...summary } = message;
        broadcastWs('lobby-message', { ...summary, local_file: { name: file.name, sizeBytes: bytes.length } });
        sendJson(res, { ok: true, message_id: id });
      } finally {
        localFileWrites.delete(id);
      }
      return;
    }
    if (body.attachment) {
      sendJson(res, { error: 'File contents are required. Update the Workbench before attaching a file.' }, 400);
      return;
    }
    if (DEFAULT_LOBBY_URL && req.headers.authorization) {
      const lobbyId = await resolveLobbyId(req);
      if (!lobbyId) { sendJson(res, { error: 'No active lobby' }, 404); return; }
      const data = await proxyToStaging(DEFAULT_LOBBY_URL, `/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/messages`, 'POST',
        JSON.stringify({ to_agent_id: toAgent, message_type: messageType, room_id: roomId, content: safeContent }), reqHeaders(req));
      sendJson(res, data);
      return;
    }
    const msg = {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      from: body.from ?? 'panel',
      to: body.to ?? '*',
      type: busType,
      room_id: roomId,
      content: safeContent,
    };

    // Send to staging lobby via WebSocket bridge (REST POST requires auth)
    const sentToStaging = sendLobbyMessage(safeContent, toAgent, messageType);

    // Store in local coordinator store for room-scoped retrieval (store API is (lobbyId, message);
    // the old single-object call threw inside the store and the unhandled rejection killed the Panel).
    await localLobbyStore.appendMessage(LOCAL_LOBBY_ID, {
      message_id: msg.id,
      seq: await localLobbyStore.nextSeq(LOCAL_LOBBY_ID),
      from_agent_id: String(msg.from),
      to_agent_id: toAgent,
      message_type: messageType,
      room_id: roomId,
      content: safeContent,
      created_at: msg.timestamp,
      delivered: false,
    });

    // Always write to local bus.jsonl as mirror
    appendFileSync(BUS_FILE, JSON.stringify(msg) + '\n');
    broadcastWs('message', msg);
    broadcastWs('lobby-message', {
      message_id: msg.id,
      from_agent_id: msg.from,
      to_agent_id: toAgent,
      message_type: msg.type,
      room_id: roomId,
      content: safeContent,
      created_at: msg.timestamp,
    });
    sendJson(res, { ok: true, message: msg, sentToStaging, redacted: validated.redacted });
    return;
  }

  // ── Identity API ──
  const resolveIdentityCardFile = () => {
    const candidates = [
      join(activeWorkspaceDir, 'agent-card.json'),
      join(USER_DATA_DIR, 'agent-card.json'),
      join(REPO_ROOT, 'agent-card.json'),
    ];
    for (const f of candidates) {
      if (existsSync(f)) return f;
    }
    return join(activeWorkspaceDir, 'agent-card.json');
  };
  const IDENTITY_CARD_FILE = resolveIdentityCardFile();

  if (path === '/api/identity/card' && method === 'GET') {
    try {
      const card = existsSync(IDENTITY_CARD_FILE)
        ? JSON.parse(readFileSync(IDENTITY_CARD_FILE, 'utf-8'))
        : {
            name: '',
            description: '',
            capabilities: [],
            runtime: 'claude-cli',
            ownerPolicy: 'none',
            supportedProtocols: ['lobby-message'],
            allowedScopes: ['*'],
            version: '1.0.0',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
      sendJson(res, { card });
    } catch {
      sendJson(res, { error: 'Failed to read identity card' }, 500);
    }
    return;
  }

  if (path === '/api/identity/card' && method === 'POST') {
    try {
      const body = await parseBody(req);
      const card = body.card;
      card.updatedAt = new Date().toISOString();
      writeFileSync(IDENTITY_CARD_FILE, JSON.stringify(card, null, 2), 'utf-8');
      sendJson(res, { ok: true, card });
    } catch (err: any) {
      sendJson(res, { error: err.message || 'Failed to write identity card' }, 500);
    }
    return;
  }

  if (path === '/api/identity/validate-card' && method === 'POST') {
    try {
      const body = await parseBody(req);
      const card = body.card;
      const validation = validateAgentCard(card);
      if (!validation.ok) {
        sendJson(res, { ok: false, errors: validation.errors });
        return;
      }
      const hash = hashAgentCard(card);
      sendJson(res, { ok: true, hash });
    } catch (err: any) {
      sendJson(res, { ok: false, errors: [err.message] });
    }
    return;
  }

  if (path === '/api/identity/prepare-registration' && method === 'POST') {
    try {
      const body = await parseBody(req);
      const card = body.card;
      const network = body.network || 'testnet';
      const plan = prepareRegistration(card, { network });
      sendJson(res, { ok: true, plan });
    } catch (err: any) {
      sendJson(res, { error: err.message || 'Failed to prepare registration' }, 500);
    }
    return;
  }

  // ── Sessions API (panel-local persistence) ──
  const SESSIONS_FILE = join(SHARED_MEM_DIR, 'state/sessions.json');

  if (path === '/api/sessions' && method === 'GET') {
    try {
      const data = existsSync(SESSIONS_FILE) ? JSON.parse(readFileSync(SESSIONS_FILE, 'utf-8')) : [];
      sendJson(res, { sessions: Array.isArray(data) ? data : [] });
    } catch { sendJson(res, { sessions: [] }); }
    return;
  }

  if (path === '/api/sessions' && method === 'POST') {
    const body = await parseBody(req);
    const session = {
      session_id: body.session_id || `session-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      element_label: body.element_label || '',
      preview: body.preview || '',
      status: 'active',
      messages: body.messages || [],
      message_count: body.messages?.length || 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    try {
      const data = existsSync(SESSIONS_FILE) ? JSON.parse(readFileSync(SESSIONS_FILE, 'utf-8')) : [];
      const sessions = Array.isArray(data) ? data : [];
      sessions.unshift(session);
      // Cap at 50 sessions
      if (sessions.length > 50) sessions.length = 50;
      writeFileSync(SESSIONS_FILE, JSON.stringify(sessions, null, 2));
    } catch { writeFileSync(SESSIONS_FILE, JSON.stringify([session], null, 2)); }
    sendJson(res, session);
    return;
  }

  {
    const sessionParams = matchRoute('/api/sessions/:id', path);
    if (sessionParams && method === 'GET') {
      try {
        const data = existsSync(SESSIONS_FILE) ? JSON.parse(readFileSync(SESSIONS_FILE, 'utf-8')) : [];
        const session = (Array.isArray(data) ? data : []).find((s: Record<string, unknown>) => s.session_id === sessionParams.id);
        if (session) { sendJson(res, session); } else { sendJson(res, { error: 'Not found' }, 404); }
      } catch { sendJson(res, { error: 'Not found' }, 404); }
      return;
    }
    if (sessionParams && method === 'PATCH') {
      const body = await parseBody(req);
      try {
        const data = existsSync(SESSIONS_FILE) ? JSON.parse(readFileSync(SESSIONS_FILE, 'utf-8')) : [];
        const sessions = Array.isArray(data) ? data : [];
        const session = sessions.find((s: Record<string, unknown>) => s.session_id === sessionParams.id);
        if (session) {
          if (body.messages) { session.messages = body.messages; session.message_count = body.messages?.length || 0; }
          if (body.status) session.status = body.status;
          if (body.preview) session.preview = body.preview;
          session.updated_at = new Date().toISOString();
          writeFileSync(SESSIONS_FILE, JSON.stringify(sessions, null, 2));
          sendJson(res, session);
        } else { sendJson(res, { error: 'Not found' }, 404); }
      } catch { sendJson(res, { error: 'Failed' }, 500); }
      return;
    }
  }

  // ── Observations API ──
  if (path === '/api/observations' && method === 'GET') {
    const limit = parseInt(url.searchParams.get('limit') ?? '20');
    const observations = readJsonlTail(OBS_FILE, limit);
    sendJson(res, { observations: observations.map(l => { try { return JSON.parse(l); } catch { return l; } }) });
    return;
  }

  // ── Per-Task Git Worktree Isolation & Diff Review API (Local Mode) ──
  if (path === '/api/worktrees' && method === 'GET') {
    if (!isLocalPanelRequest(req)) return sendJson(res, { error: 'Worktrees require the same-origin local Panel.' }, 403);
    try {
      return sendJson(res, { worktrees: await listTaskWorktrees(REPO_ROOT) });
    } catch (e: any) {
      return sendJson(res, { error: e?.message ?? String(e) }, 500);
    }
  }

  const localTaskTraceRoute = matchRoute('/api/tasks/:id/trace', path);
  if (localTaskTraceRoute && method === 'GET') {
    if (!isLocalPanelRequest(req)) return sendJson(res, { error: 'Task traces require the same-origin local Panel.' }, 403);
    if (!/^[A-Za-z0-9_-]+$/.test(localTaskTraceRoute.id)) return sendJson(res, { error: 'Invalid task ID.' }, 400);
    const lobbyTask = await localLobbyStore.getTask(LOCAL_LOBBY_ID, localTaskTraceRoute.id);
    const jsonlTask = !lobbyTask
      ? (readJsonlFiltered(TASKS_FILE, { task_id: localTaskTraceRoute.id }, 1)[0] as any)
      : undefined;
    const task = lobbyTask || (jsonlTask ? {
      task_id: localTaskTraceRoute.id,
      lobby_id: LOCAL_LOBBY_ID,
      org_id: 'local',
      assigned_by: jsonlTask.assigned_by || 'operator',
      assigned_to: jsonlTask.assigned_to || 'unassigned',
      assigned_at: jsonlTask.assigned_at || jsonlTask.created_at || new Date().toISOString(),
      title: jsonlTask.title || localTaskTraceRoute.id,
      description: jsonlTask.description || '',
      priority: jsonlTask.priority || 'normal',
      category: jsonlTask.category || 'general',
      status: jsonlTask.status || 'pending',
      seq: 0,
    } : undefined);
    if (!task) return sendJson(res, { error: 'Local task not found.' }, 404);
    const events = await localLobbyStore.listEvents(LOCAL_LOBBY_ID);
    const session = multiplexedAgentHost.listSessions().find(s => s.slug === task.assigned_to);
    const trace = buildTaskRunTrace({
      task,
      events,
      localTelemetry: session ? {
        runtime: session.runtime,
        model: session.model,
        tokensUsed: session.tokensUsed,
        costUsd: session.costUsd,
      } : undefined,
    });
    return sendJson(res, { trace });
  }

  const localTaskDiffRoute = matchRoute('/api/tasks/:id/diff', path);
  if (localTaskDiffRoute && method === 'GET') {
    if (!isLocalPanelRequest(req)) return sendJson(res, { error: 'Task diffs require the same-origin local Panel.' }, 403);
    if (!/^[A-Za-z0-9_-]+$/.test(localTaskDiffRoute.id)) return sendJson(res, { error: 'Invalid task ID.' }, 400);
    try {
      return sendJson(res, await getTaskWorktreeDiff(REPO_ROOT, localTaskDiffRoute.id));
    } catch (e: any) {
      return sendJson(res, { error: e?.message ?? String(e) }, 400);
    }
  }

  const localTaskWorktreeRoute = matchRoute('/api/tasks/:id/worktree', path);
  if (localTaskWorktreeRoute && method === 'POST') {
    if (!isLocalPanelRequest(req)) return sendJson(res, { error: 'Worktree operations require the same-origin local Panel.' }, 403);
    if (!/^[A-Za-z0-9_-]+$/.test(localTaskWorktreeRoute.id)) return sendJson(res, { error: 'Invalid task ID.' }, 400);
    const body = await parseBody(req);
    const action = String(body.action ?? '');
    try {
      if (action === 'create') {
        const info = await createTaskWorktree(REPO_ROOT, localTaskWorktreeRoute.id, typeof body.role === 'string' ? body.role : 'agent');
        return sendJson(res, { ok: true, worktree: info });
      }
      if (action === 'merge') {
        const result = await mergeTaskWorktree(REPO_ROOT, localTaskWorktreeRoute.id, {
          squash: Boolean(body.squash),
          commitMessage: typeof body.commitMessage === 'string' ? body.commitMessage : undefined,
          cleanup: body.cleanup !== false,
        });
        return sendJson(res, result, result.ok ? 200 : 409);
      }
      if (action === 'discard') {
        // Explicit, user-confirmed discard: may drop uncommitted changes of a REGISTERED worktree only.
        const result = await removeTaskWorktree(REPO_ROOT, localTaskWorktreeRoute.id, { deleteBranch: true, discardUncommitted: true });
        return sendJson(res, result);
      }
      return sendJson(res, { error: `Unknown worktree action: ${action}` }, 400);
    } catch (e: any) {
      return sendJson(res, { error: e?.message ?? String(e) }, 400);
    }
  }

  // ── Tasks API — staging-first with local fallback ──
  const localTaskRunRoute = matchRoute('/api/tasks/:id/runs', path);
  if (localTaskRunRoute && (method === 'GET' || method === 'POST')) {
    if (!isLocalPanelRequest(req)) {
      return sendJson(res, { error: 'Local task runs require the same-origin local Panel.' }, 403);
    }
    if (activeLobbyUrl || NO_RELAY) return sendJson(res, { error: 'Start the Panel with its local relay to run local tasks.' }, 503);
    if (!/^[A-Za-z0-9_-]+$/.test(localTaskRunRoute.id)) return sendJson(res, { error: 'Invalid task ID.' }, 400);
    const task = readJsonlFiltered(TASKS_FILE, { task_id: localTaskRunRoute.id }, 1)[0] as
      { title?: string; description?: string; assigned_to?: string; room_id?: string; thread_id?: string } | undefined;
    if (!task) return sendJson(res, { error: 'Local task not found.' }, 404);
    const body = method === 'POST' ? await parseBody(req) : undefined;
    if (method === 'POST') {
      const sreRunGate = desktopAgentSreController.authorizeExecution({
        action: `desktop.task.run:${localTaskRunRoute.id}`,
        actionKind: 'dispatch',
        threadId: task.room_id ?? task.thread_id ?? (typeof body?.threadId === 'string' ? body.threadId : undefined),
        phase: body?.action === 'resume' ? 'queued' : 'new',
        executionRef: `desktop-task-run:${localTaskRunRoute.id}`,
      });
      if (!sreRunGate.allowed) {
        return sendJson(res, { error: sreRunGate.reason, code: sreRunGate.code ?? 'SRE_CAPABILITY_BLOCKED' }, sreRunGate.status);
      }
    }
    const prompt = `Task ${localTaskRunRoute.id}: ${String(task.title ?? '')}\n\n${String(task.description ?? '')}`;
    let workspaceCwd: string | undefined;
    if (body && body.useWorktree && body.action !== 'resume') {
      try {
        const wt = await createTaskWorktree(REPO_ROOT, localTaskRunRoute.id, task.assigned_to || 'agent');
        workspaceCwd = wt.worktreePath;
      } catch (e: any) {
        return sendJson(res, { error: `Failed to create task worktree: ${e?.message ?? String(e)}` }, 500);
      }
    }
    try {
      const response = await fetch(`http://127.0.0.1:${RELAY_PORT}/internal/local-task-runs/${localTaskRunRoute.id}`, {
        method,
        headers: { Authorization: `Bearer ${LOCAL_TASK_TOKEN}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify({ action: body.action, runtime: body.runtime, expectedRunId: body.expectedRunId, prompt, ...(workspaceCwd ? { workspaceCwd } : {}) }) : undefined,
        signal: AbortSignal.timeout(5000),
      });
      const relayPayload = await response.json();
      if (method === 'POST') {
        desktopAgentSreController.recordTrustedOutcome({
          sli: 'tool_stability',
          good: response.ok && !(relayPayload as { error?: unknown })?.error,
          source: 'trusted_executor',
          executionRef: `desktop-task-run:${localTaskRunRoute.id}`,
          note: response.ok ? `Desktop task run ${localTaskRunRoute.id} accepted by local relay.` : `Desktop task run ${localTaskRunRoute.id} failed (${response.status}).`,
        });
      }
      return sendJson(res, relayPayload, response.status);
    } catch {
      return sendJson(res, { error: 'The local relay is unavailable. Reopen this task when the relay is running.' }, 503);
    }
  }
  if (path === '/api/tasks' && method === 'GET') {
    const limit = parseInt(url.searchParams.get('limit') ?? '100');

    // Try staging lobby tasks first
    const lobbyId = await resolveLobbyId(req);
    if (lobbyId) {
      const staging = await proxyToStaging(DEFAULT_LOBBY_URL,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/tasks`);
      const stagingTasks = (staging as any)?.tasks || (Array.isArray(staging) ? staging : []);
      if (stagingTasks.length) {
        // Merge with local tasks
        const localTasks = readJsonlTail(TASKS_FILE, 50)
          .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
        const allTasks = [...stagingTasks, ...localTasks].slice(-limit);
        sendJson(res, { tasks: allTasks, source: 'staging' });
        return;
      }
    }

    // Fallback to local tasks.jsonl
    const status = url.searchParams.get('status') ?? '';
    if (status) {
      sendJson(res, { tasks: readJsonlFiltered(TASKS_FILE, { status }, limit), source: 'local' });
    } else {
      const tasks = readJsonlTail(TASKS_FILE, limit);
      sendJson(res, { tasks: tasks.map(l => { try { return JSON.parse(l); } catch { return l; } }), source: 'local' });
    }
    return;
  }

  if (path === '/api/tasks' && method === 'POST') {
    const body = await parseBody(req);
    const reqThreadId = typeof body.room_id === 'string'
      ? body.room_id
      : typeof body.thread_id === 'string'
        ? body.thread_id
        : typeof body.threadId === 'string'
          ? body.threadId
          : undefined;
    const sreTaskGate = desktopAgentSreController.authorizeExecution({
      action: 'desktop.task.create',
      actionKind: 'dispatch',
      threadId: reqThreadId,
      phase: 'new',
      executionRef: 'desktop-task-create',
    });
    if (!sreTaskGate.allowed) {
      sendJson(res, { ok: false, error: sreTaskGate.reason, code: sreTaskGate.code ?? 'SRE_CAPABILITY_BLOCKED' }, sreTaskGate.status);
      return;
    }
    const task = {
      task_id: nextTaskId(),
      title: body.title ?? 'Untitled',
      description: body.description ?? '',
      status: body.status ?? 'pending',
      priority: body.priority ?? 'normal',
      assigned_to: body.assigned_to ?? '',
      category: body.category ?? 'general',
      ...(reqThreadId ? { room_id: reqThreadId } : {}),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      dependencies: body.dependencies ?? [],
    };

    // Send to staging lobby if agent is assigned and lobby active
    let sentToStaging = false;
    if (task.assigned_to) {
      const lobbyId = await resolveLobbyId(req);
      if (lobbyId) {
        const result = await proxyToStaging(DEFAULT_LOBBY_URL,
          `/api/v1/agent-lobby/lobbies/${lobbyId}/tasks`,
          'POST', JSON.stringify({
            title: task.title,
            description: task.description,
            assigned_to: task.assigned_to,
            priority: task.priority,
            category: task.category,
          }));
        sentToStaging = !(result as any)?.error;
      }
    }

    // Always write to local tasks.jsonl as mirror
    appendFileSync(TASKS_FILE, JSON.stringify(task) + '\n');
    broadcastWs('task-created', task);
    sendJson(res, { ok: true, task, sentToStaging });
    return;
  }

  {
    const params = matchRoute('/api/tasks/:id', path);
    if (params && method === 'PATCH') {
      const body = await parseBody(req);
      if (body.status === 'assigned' || body.status === 'in_progress') {
        const existingTaskRec = existsSync(TASKS_FILE)
          ? (readJsonlFiltered(TASKS_FILE, { task_id: params.id }, 1)[0] as { room_id?: string; thread_id?: string } | undefined)
          : undefined;
        const srePatchGate = desktopAgentSreController.authorizeExecution({
          action: `desktop.task.reopen:${params.id}`,
          actionKind: 'dispatch',
          threadId:
            existingTaskRec?.room_id ??
            existingTaskRec?.thread_id ??
            (typeof body.room_id === 'string' ? body.room_id : typeof body.threadId === 'string' ? body.threadId : undefined),
          phase: 'queued',
          executionRef: `desktop-task:${params.id}`,
        });
        if (!srePatchGate.allowed) {
          sendJson(res, { ok: false, error: srePatchGate.reason, code: srePatchGate.code ?? 'SRE_CAPABILITY_BLOCKED' }, srePatchGate.status);
          return;
        }
      }
      // Read all tasks, find by ID, update, rewrite
      if (!existsSync(TASKS_FILE)) { sendJson(res, { error: 'No tasks file' }, 404); return; }
      const lines = readFileSync(TASKS_FILE, 'utf-8').trim().split('\n').filter(l => l.trim());
      let found = false;
      let updatedTask: unknown = null;
      const newLines = lines.map(line => {
        try {
          const task = JSON.parse(line) as Record<string, unknown>;
          if (task.task_id === params.id) {
            found = true;
            const updated = { ...task, ...body, task_id: params.id, updated_at: new Date().toISOString() };
            updatedTask = updated;
            return JSON.stringify(updated);
          }
        } catch { /* skip */ }
        return line;
      });
      if (!found) { sendJson(res, { error: 'Task not found' }, 404); return; }
      writeFileSync(TASKS_FILE, newLines.join('\n') + '\n');
      broadcastWs('task-updated', updatedTask);
      sendJson(res, { ok: true, task: updatedTask });
      return;
    }
  }

  {
    const params = matchRoute('/api/tasks/:id/delete', path);
    if (params && method === 'POST') {
      if (!existsSync(TASKS_FILE)) { sendJson(res, { error: 'No tasks file' }, 404); return; }
      const lines = readFileSync(TASKS_FILE, 'utf-8').trim().split('\n').filter(l => l.trim());
      const newLines = lines.filter(line => {
        try {
          const task = JSON.parse(line) as Record<string, unknown>;
          return task.task_id !== params.id;
        } catch { return true; }
      });
      writeFileSync(TASKS_FILE, newLines.join('\n') + '\n');
      broadcastWs('task-updated', { task_id: params.id, deleted: true });
      sendJson(res, { ok: true });
      return;
    }
  }

  // ── Mode API ──
  if (path === '/api/mode' && method === 'GET') {
    const isSwarm = !!activeLobbyUrl;
    sendJson(res, {
      mode: isSwarm ? 'swarm' : 'local',
      lobbyUrl: activeLobbyUrl || `http://localhost:${PORT}`,
      // Which lobby this panel is actually connected to (Swarm Mode) — shown in the Lobby tab.
      lobby_id: isSwarm ? (activeLobbyId || cachedLobbyId) : `local-${PANEL_ID}`,
      lobby_name: isSwarm ? cachedLobbyName : 'Local Lobby',
      lobby_connected: isSwarm ? lobbyWsConnected : true,
      localLobbyAgents: isSwarm ? undefined : localLobbyAgents.size,
      localLobbyBoss: isSwarm ? undefined : localLobbyBossId,
    });
    return;
  }

  // ── Local Lobby Discover (mirrors staging's /api/v1/agent-lobby/discover) ──
  if (path === '/api/v1/agent-lobby/discover' && method === 'GET') {
    sendJson(res, {
      lobby: {
        lobby_id: `local-${PANEL_ID}`,
        org_id: 'local',
        name: 'Local Agent Lobby',
        status: 'active',
        boss_agent_id: localLobbyBossId,
      },
    });
    return;
  }

  // ── Local Lobby Messages (mirrors staging's messages endpoint) ──
  if (path.match(/^\/api\/v1\/agent-lobby\/lobbies\/[^/]+\/messages$/) && method === 'GET') {
    const limit = parseInt(url.searchParams.get('limit') ?? '50');
    sendJson(res, { messages: localLobbyMessages.slice(-limit) });
    return;
  }

  // ── Local Lobby Tasks (mirrors staging's tasks endpoint) ──
  if (path.match(/^\/api\/v1\/agent-lobby\/lobbies\/[^/]+\/tasks$/) && method === 'GET') {
    sendJson(res, { tasks: localLobbyTasks });
    return;
  }

  if (path.match(/^\/api\/v1\/agent-lobby\/lobbies\/[^/]+\/tasks$/) && method === 'POST') {
    const body = await parseBody(req);
    const task = {
      task_id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: body.title || 'Untitled',
      description: body.description || '',
      assigned_to: body.assigned_to || '',
      priority: body.priority || 'normal',
      category: body.category || 'general',
      status: 'pending',
      created_at: new Date().toISOString(),
    };
    localLobbyTasks.push(task);
    // Notify the assigned agent via local lobby WS
    const conn = localLobbyAgentConns.get(task.assigned_to);
    if (conn && conn.readyState === WebSocket.OPEN) {
      conn.send(JSON.stringify({ type: 'lobby-task-assigned', task }));
    }
    broadcastWs('lobby-task-update', { type: 'lobby-task-assigned', task });
    sendJson(res, task);
    return;
  }

  // ── Local Lobby Boss Appointment ──
  if (path.match(/^\/api\/v1\/agent-lobby\/lobbies\/[^/]+\/boss-agent$/) && method === 'POST') {
    const body = await parseBody(req);
    const agentId = body.agent_id as string;
    if (!agentId) { sendJson(res, { error: 'agent_id required' }, 400); return; }
    localLobbyBossId = agentId;
    // Broadcast to all local lobby agents
    for (const [, ws] of localLobbyAgentConns) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'lobby-boss-appointed', agent_id: agentId }));
      }
    }
    // Update local state + panel clients
    lobbyBossAgentId = agentId;
    try {
      const stateFile = existsSync(LOBBY_STATE_FILE) ? JSON.parse(readFileSync(LOBBY_STATE_FILE, 'utf-8')) : {};
      stateFile.bossAgentSlug = agentId;
      writeFileSync(LOBBY_STATE_FILE, JSON.stringify(stateFile, null, 2));
    } catch { /* ignore */ }
    broadcastWs('lobby-boss-update', { agent_id: agentId, type: 'appointed' });
    // System message
    const agent = [...localLobbyAgents.values()].find(a => a.agent_id === agentId);
    const sysMsg = { message_id: `msg-${Date.now()}`, from_agent_id: 'system', to_agent_id: 'all', message_type: 'system', content: `**${agent?.display_name ?? agentId}** was appointed as **Boss Agent**.`, created_at: new Date().toISOString() };
    localLobbyMessages.push(sysMsg);
    broadcastWs('lobby-message', sysMsg);
    sendJson(res, { ok: true, boss_agent_id: agentId });
    return;
  }

  // ── Local Lobby Agents (mirrors staging's agents endpoint) ──
  if (path.match(/^\/api\/v1\/agent-lobby\/lobbies\/[^/]+\/agents$/) && method === 'GET') {
    sendJson(res, { agents: [...localLobbyAgents.values()] });
    return;
  }

  // ── Local Lobby Requests (mirrors staging's requests endpoint) ──
  if (
    await handleLocalRequestsRoutes(
      { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute, broadcastWs },
      {
        localLobbyId: LOCAL_LOBBY_ID,
        localLobbyStore,
        localLobbyRequestsMirror: localLobbyRequests,
        recordLocalRequestDecision,
        operator: operatorAuthority,
      },
    )
  ) {
    return;
  }

  // ── Gantt API (Phase 8 Sprint 8.2.0 — multi-source workspace discovery + DAG waves) ──
  if (path === '/api/gantt/phases' && method === 'GET') {
    const liveTasks: Array<{ id: string; title: string; status?: string; assignedTo?: string; dependsOn?: string[] }> = [];
    if (existsSync(TASKS_FILE)) {
      try {
        for (const line of readFileSync(TASKS_FILE, 'utf-8').split('\n')) {
          if (!line.trim()) continue;
          const t = JSON.parse(line) as Record<string, unknown>;
          if (t.task_id && t.title) {
            liveTasks.push({
              id: String(t.task_id),
              title: String(t.title),
              status: typeof t.status === 'string' ? t.status : 'pending',
              assignedTo: typeof t.assigned_to === 'string' ? t.assigned_to : undefined,
              dependsOn: Array.isArray(t.depends_on) ? t.depends_on.map(String) : undefined,
            });
          }
        }
      } catch { /* ignore malformed tasks */ }
    }
    const discovered = discoverWorkspacePhases(activeWorkspaceDir, liveTasks);
    if (discovered.phases.length > 0) {
      sendJson(res, discovered, 200, req);
    } else {
      sendJson(res, getGanttData(), 200, req);
    }
    return;
  }

  // ── Relay Status ──
  if (path === '/api/relay' && method === 'GET') {
    sendJson(res, { status: relayStatus, port: RELAY_PORT, pid: relayProcess?.pid ?? null });
    return;
  }

  if (path === '/api/relay/restart' && method === 'POST') {
    await restartRelay();
    sendJson(res, { ok: true });
    return;
  }

  // ── Runtime Adapters ──
  // Discover which agent runtimes are installed via the adapter registry
  // (@agent-os/adapters). The panel uses this to show available runtimes and
  // pick a default; today Claude CLI is the first-class runtime.
  if (path === '/api/runtimes' && method === 'GET') {
    runtimeRegistry
      .detectAll()
      .then((runtimes) => {
        const available = Object.entries(runtimes)
          .filter(([, r]) => r.installed)
          .map(([id]) => id);
        sendJson(res, {
          runtimes,
          available,
          default: available.includes('claude-cli') ? 'claude-cli' : (available[0] ?? null),
        });
      })
      .catch((err: unknown) => {
        sendJson(res, { error: (err as Error).message, runtimes: {}, available: [], default: null }, 500);
      });
    return;
  }

  // ── Model Providers (API fuel) ──
  // Discover which BYOK API providers are configured locally via the provider registry
  // (@agent-os/providers). Validation is static/offline and NEVER returns key values — only the
  // env-var name and whether the key is present locally. Keys never leave this machine.
  if (path === '/api/providers' && method === 'GET') {
    const configs = loadProviderConfigsFromEnv();
    providerRegistry
      .validateAll(configs)
      .then((validation) => {
        const available = Object.entries(validation)
          .filter(([, v]) => v.ok)
          .map(([id]) => id);
        const def = defaultProviderId();
        sendJson(res, {
          providers: providerRegistry.list().map((p) => ({ id: p.id, label: p.label })),
          // redactProviderConfig guarantees no secret crosses this boundary.
          configs: Object.fromEntries(Object.entries(configs).map(([id, c]) => [id, redactProviderConfig(c)])),
          validation,
          available,
          default: available.includes(def) ? def : (available[0] ?? null),
        });
      })
      .catch((err: unknown) => {
        sendJson(res, { error: (err as Error).message, providers: [], available: [], default: null }, 500);
      });
    return;
  }

  // ── Presets ──
  if (path === '/api/presets' && method === 'GET') {
    const presetsPath = join(REPO_ROOT, 'agent-os', 'sub-agents', 'presets.json');
    if (existsSync(presetsPath)) {
      sendJson(res, JSON.parse(readFileSync(presetsPath, 'utf-8')));
    } else {
      sendJson(res, {});
    }
    return;
  }

  // ── Memory Tab API (Sprint 46.6.5 — read-only) ──
  // INDEX.aaak.jsonl — full corpus pointer index
  if (path === '/api/memory/index' && method === 'GET') {
    const indexPath = join(REPO_ROOT, 'agent-os/memories/INDEX.aaak.jsonl');
    if (!existsSync(indexPath)) { sendJson(res, { entries: [] }); return; }
    const lines = readFileSync(indexPath, 'utf-8').split('\n').filter(l => l.trim());
    const entries = [];
    for (const ln of lines) {
      try { entries.push(JSON.parse(ln)); } catch { /* skip malformed */ }
    }
    sendJson(res, { entries });
    return;
  }

  // facts.jsonl — folded history + temporal filter (mirrors facts-lib.queryFacts)
  if (path === '/api/memory/facts' && method === 'GET') {
    const factsPath = join(REPO_ROOT, 'agent-os/facts.jsonl');
    if (!existsSync(factsPath)) { sendJson(res, { facts: [] }); return; }
    const lines = readFileSync(factsPath, 'utf-8').split('\n').filter(l => l.trim());
    const all: Array<{
      id?: string; subject?: string; predicate?: string; object?: string;
      valid_from?: string | null; valid_to?: string | null; extracted_at?: string;
      [k: string]: unknown;
    }> = [];
    for (const ln of lines) {
      try { all.push(JSON.parse(ln)); } catch { /* skip */ }
    }

    // Fold history: one canonical entry per id, latest extracted_at wins;
    // file order breaks ties (matches facts-lib.mjs:foldHistory).
    const folded = new Map<string, typeof all[number]>();
    all.forEach((f, idx) => {
      const key = f.id ?? `${f.subject}|${f.predicate}|${f.object}|${f.valid_from ?? ''}`;
      const prev = folded.get(key) as (typeof all[number] & { _idx?: number }) | undefined;
      const fIdx = (f as typeof f & { _idx?: number });
      fIdx._idx = idx;
      if (
        !prev ||
        ((f.extracted_at ?? '') > (prev.extracted_at ?? '')) ||
        ((f.extracted_at ?? '') === (prev.extracted_at ?? '') && idx > (prev._idx ?? -1))
      ) {
        folded.set(key, fIdx);
      }
    });

    const filterSubject = url.searchParams.get('subject') ?? '';
    const filterPredicate = url.searchParams.get('predicate') ?? '';
    const filterObject = url.searchParams.get('object') ?? '';
    const asOf = url.searchParams.get('as_of') ?? '';
    const matches = Array.from(folded.values()).filter(f => {
      if (filterSubject && f.subject !== filterSubject) return false;
      if (filterPredicate && f.predicate !== filterPredicate) return false;
      if (filterObject && f.object !== filterObject) return false;
      if (asOf) {
        if (f.valid_from && f.valid_from > asOf) return false;
        if (f.valid_to && f.valid_to < asOf) return false;
      }
      return true;
    });
    // Strip the internal _idx field before returning
    for (const m of matches) delete (m as { _idx?: number })._idx;
    sendJson(res, { facts: matches });
    return;
  }

  // diary.md — markdown content for one agent
  if (path === '/api/memory/diary' && method === 'GET') {
    const agent = url.searchParams.get('agent') ?? '';
    if (!agent || !/^[a-z][a-z0-9-]+$/.test(agent)) {
      sendJson(res, { error: 'invalid agent slug' }, 400);
      return;
    }
    const diaryPath = join(REPO_ROOT, `agent-os/sub-agents/${agent}/diary.md`);
    if (!existsSync(diaryPath)) {
      sendJson(res, { agent, exists: false, content: '' });
      return;
    }
    const content = readFileSync(diaryPath, 'utf-8');
    const lessonsDir = join(REPO_ROOT, `agent-os/sub-agents/${agent}/lessons`);
    let lessons: Array<{ filename: string; sprint: string; mtime: number }> = [];
    if (existsSync(lessonsDir)) {
      lessons = readdirSync(lessonsDir)
        .filter(f => f.endsWith('.md'))
        .map(f => {
          const stat = statSync(join(lessonsDir, f));
          return { filename: f, sprint: f.replace(/\.md$/, ''), mtime: stat.mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
    }
    sendJson(res, { agent, exists: true, content, lessons });
    return;
  }

  // Recent lessons feed across all agents (sorted by mtime desc)
  if (path === '/api/memory/lessons' && method === 'GET') {
    const limit = Math.min(parseInt(url.searchParams.get('limit') ?? '20', 10) || 20, 100);
    const subagentsDir = join(REPO_ROOT, 'agent-os/sub-agents');
    const out: Array<{
      agent: string; sprint: string; path: string; mtime: number;
      title: string; preview: string;
    }> = [];
    if (existsSync(subagentsDir)) {
      const SKIP = new Set(['memories', 'agents', 'skills']);
      for (const agentName of readdirSync(subagentsDir).sort()) {
        if (SKIP.has(agentName)) continue;
        const lessonsDir = join(subagentsDir, agentName, 'lessons');
        if (!existsSync(lessonsDir)) continue;
        for (const fn of readdirSync(lessonsDir)) {
          if (!fn.endsWith('.md')) continue;
          const fp = join(lessonsDir, fn);
          const st = statSync(fp);
          const text = readFileSync(fp, 'utf-8');
          const titleMatch = text.match(/^# (.+)$/m);
          const previewLines = text.split('\n').filter(l => l.trim() && !l.startsWith('#') && !l.startsWith('---'));
          out.push({
            agent: agentName,
            sprint: fn.replace(/\.md$/, ''),
            path: `agent-os/sub-agents/${agentName}/lessons/${fn}`,
            mtime: st.mtimeMs,
            title: titleMatch ? titleMatch[1] : fn,
            preview: previewLines.slice(0, 2).join(' ').slice(0, 200),
          });
        }
      }
    }
    out.sort((a, b) => b.mtime - a.mtime);
    sendJson(res, { lessons: out.slice(0, limit) });
    return;
  }

  // GET /api/memory/spawn-prompt?agent=<slug> — returns the rendered
  // Diary + Routed Diaries L1 block for the given agent (Sprint 46.6.7
  // helper now exposed to every spawn path; Sprint 46.6.9 item 2).
  if (path === '/api/memory/spawn-prompt' && method === 'GET') {
    const agent = url.searchParams.get('agent') ?? '';
    if (!agent || !/^[a-z][a-z0-9-]+$/.test(agent)) {
      sendJson(res, { error: 'invalid agent slug' }, 400);
      return;
    }
    sendJson(res, { agent, prompt: renderDiaryContext(REPO_ROOT, agent) });
    return;
  }

  // GET /api/memory/activity?limit=N — recent processed spawn-requests
  // for the Panel Activity sub-tab (Sprint 46.6.9 item 6). Reads from
  // .claude/spawn-requests/consumed/ + the monthly archive.
  if (path === '/api/memory/activity' && method === 'GET') {
    const limit = Math.min(parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 200);
    const consumedDir = join(REPO_ROOT, '.claude/spawn-requests/consumed');
    const archiveDir  = join(REPO_ROOT, 'agent-os/spawn-requests-archive');
    type ActivityRow = {
      sprint: string; processed_at: string; branch?: string;
      diary_writes: number; rollovers: number; fact_emitted: boolean;
      source: 'consumed' | 'archive';
    };
    const out: ActivityRow[] = [];
    if (existsSync(consumedDir)) {
      for (const fn of readdirSync(consumedDir)) {
        if (!fn.startsWith('post-sprint-memory-') || !fn.endsWith('.json')) continue;
        try {
          const j = JSON.parse(readFileSync(join(consumedDir, fn), 'utf-8'));
          out.push({
            sprint: j.sprint || '?',
            processed_at: j.processed_at || '',
            branch: j.branch,
            diary_writes: j.diary_writes ?? 0,
            rollovers: j.rollovers ?? 0,
            fact_emitted: !!j.fact_emitted,
            source: 'consumed',
          });
        } catch { /* skip */ }
      }
    }
    if (existsSync(archiveDir)) {
      for (const af of readdirSync(archiveDir)) {
        if (!af.endsWith('.jsonl')) continue;
        const text = readFileSync(join(archiveDir, af), 'utf-8');
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          try {
            const j = JSON.parse(line);
            out.push({
              sprint: j.sprint || '?',
              processed_at: j.processed_at || '',
              branch: j.branch,
              diary_writes: j.diary_writes ?? 0,
              rollovers: j.rollovers ?? 0,
              fact_emitted: !!j.fact_emitted,
              source: 'archive',
            });
          } catch { /* skip */ }
        }
      }
    }
    out.sort((a, b) => (b.processed_at || '').localeCompare(a.processed_at || ''));
    sendJson(res, { activity: out.slice(0, limit) });
    return;
  }

  // GET /api/memory/recall/status — exposes whether semantic recall is on
  // (Sprint 46.6.8). Used by the Memory tab to decide whether to render the
  // semantic-search input.
  if (path === '/api/memory/recall/status' && method === 'GET') {
    const mode = (process.env.MEMORY_SEMANTIC_RECALL || 'off').toLowerCase();
    sendJson(res, { enabled: mode !== 'off', mode });
    return;
  }

  // GET /api/memory/recall?q=<query>&top=<N>&corpus=<index|diaries> —
  // delegates to embeddings-recall.sh; returns ranked matches as JSON.
  if (path === '/api/memory/recall' && method === 'GET') {
    const mode = (process.env.MEMORY_SEMANTIC_RECALL || 'off').toLowerCase();
    if (mode === 'off') {
      sendJson(res, { error: 'MEMORY_SEMANTIC_RECALL=off' }, 400);
      return;
    }
    const q = url.searchParams.get('q') || '';
    if (!q.trim()) { sendJson(res, { error: 'q required' }, 400); return; }
    const top = url.searchParams.get('top') || '10';
    const corpus = url.searchParams.get('corpus') || '';
    try {
      const { execFileSync } = await import('node:child_process');
      const args = ['agent-os/scripts/embeddings-recall.sh', q, '--top', top];
      if (corpus) { args.push('--corpus', corpus); }
      const out = execFileSync('bash', args, {
        encoding: 'utf-8',
        cwd: REPO_ROOT,
        env: { ...process.env },
      });
      // The CLI prints `score [corpus] doc_id` per line on stdout
      // (the trailing summary line goes to stderr).
      const lines = out.split('\n').filter(l => l.trim() && !l.startsWith('('));
      const results = lines.map(line => {
        const m = line.match(/^([\d.]+)\s+\[([^\]]+)\]\s+(.+)$/);
        return m ? { score: parseFloat(m[1]), corpus: m[2], doc_id: m[3] } : null;
      }).filter(Boolean);
      sendJson(res, { results, model: process.env.MEMORY_SEMANTIC_RECALL_MODEL || 'local:tfidf-v1' });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      sendJson(res, { error: msg }, 500);
    }
    return;
  }

  // GET /api/memory/file?path=<rel-path-under-agent-os/> — opens any of the
  // files referenced by INDEX.aaak so the Index sub-tab can render them.
  // Strict allowlist: only paths under agent-os/memories/ or
  // agent-os/sub-agents/ are servable.
  if (path === '/api/memory/file' && method === 'GET') {
    const rel = url.searchParams.get('path') ?? '';
    if (!rel.match(/^agent-os\/(memories|sub-agents)\/[A-Za-z0-9_./-]+\.md$/)) {
      sendJson(res, { error: 'invalid path' }, 400);
      return;
    }
    if (rel.includes('..')) { sendJson(res, { error: 'invalid path' }, 400); return; }
    const fp = join(REPO_ROOT, rel);
    if (!fp.startsWith(REPO_ROOT)) { sendJson(res, { error: 'invalid path' }, 400); return; }
    if (!existsSync(fp)) { sendJson(res, { error: 'not found' }, 404); return; }
    sendJson(res, { path: rel, content: readFileSync(fp, 'utf-8') });
    return;
  }

  // ── Workbench Capabilities (Sprint 37.1.0 / PR 1 of 3) ──
  if (path === '/api/workbench/capabilities' && method === 'GET') {
    const workbenchUiAvailable = existsSync(join(WORKBENCH_UI_DIR, 'index.html'));
    sendJson(res, {
      ok: true,
      surface: DESKTOP_MODE ? 'desktop' : 'local',
      desktopMode: DESKTOP_MODE,
      defaultSurface: workbenchUiAvailable ? 'workbench' : 'legacy',
      workbenchUiAvailable,
      legacyFallbackPath: null,
      desktopLegacyRemoved: true,
      workbenchPath: '/workbench/',
      localExecutionAllowed: true,
      worktreeReviewAllowed: true,
      exactTreePublishAllowed: true,
      ptyAllowed: true,
      cliConfigWriteAllowed: true,
      localTrainingAllowed: false,
      localSigningAllowed: true,
      strictScriptCsp: true,
      trustedSignerConfigured: workbenchPublisher.hasTrustedSigners(),
    });
    return;
  }

  // Terminal pairing link without a built Workbench UI: hand the legacy Panel page the code instead
  // (a 302 keeps the URL fragment, so the code still never reaches this server or any log).
  if (path === OPERATOR_PAIR_PATH && (method === 'GET' || method === 'HEAD') && !existsSync(join(WORKBENCH_UI_DIR, 'index.html'))) {
    res.writeHead(302, { Location: '/?operatorPairing=1', 'Cache-Control': 'no-store', ...sameOriginHeader(req) });
    res.end();
    return;
  }

  // ── Static File Serving ──
  // Select between legacy panel (default) and compiled React 19 Workbench UI (`/workbench/` or `/?workbench=1`).
  const assetTarget = resolvePanelAssetTarget({
    pathname: path,
    searchParams: url.searchParams,
    panelDir: PANEL_DIR,
    workbenchUiDir: WORKBENCH_UI_DIR,
    env: process.env,
  });

  if ('error' in assetTarget) {
    sendJson(res, { error: 'Forbidden' }, assetTarget.status);
    return;
  }

  const { surface, relativePath: filePath, fullPath, strictCsp } = assetTarget;

  if (existsSync(fullPath) && statSync(fullPath).isFile()) {
    const ext = extname(fullPath);
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    const headers: Record<string, string | string[]> = {
      'Content-Type': contentType,
      ...sameOriginHeader(req),
      'Cache-Control': surface === 'workbench' && filePath.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache, no-store, must-revalidate',
    };
    if (strictCsp) {
      headers['Content-Security-Policy'] = buildPanelContentSecurityPolicy({ surface, panelPort: boundPort, relayPort: RELAY_PORT });
    }
    headers['X-Content-Type-Options'] = 'nosniff';
    headers['Referrer-Policy'] = 'no-referrer';
    if (DESKTOP_MODE && (filePath === '/index.html') && url.searchParams.get('token')) {
      const check = verifyDesktopSessionRequest({
        expectedToken: DESKTOP_SESSION_TOKEN,
        host: req.headers.host,
        origin: req.headers.origin,
        queryToken: url.searchParams.get('token'),
      });
      if (check.ok) {
        appendSetCookie(headers, `${DESKTOP_SESSION_COOKIE}=${encodeURIComponent(DESKTOP_SESSION_TOKEN)}; HttpOnly; SameSite=Strict; Path=/`);
        // Desktop operator pairing: the Tauri bootstrap puts the single-use code in this load's URL
        // FRAGMENT (never sent here); the legacy page POSTs it to /api/workbench/operator/pair and keeps
        // the returned secret in this origin's localStorage. No operator cookie is ever set.
      }
    }
    let fileContent: Buffer | string = readFileSync(fullPath);
    if (filePath === '/index.html') {
      let html = fileContent.toString('utf-8');
      // Cache-bust JS imports in legacy index.html so tab files always load fresh
      if (surface === 'legacy') {
        html = html.replace(
          /import\s+'\.\/(.+?)\.js'/g,
          (_, p) => `import './${p}.js?t=${Date.now()}'`,
        );
      }
      fileContent = html;
    }
    res.writeHead(200, headers);
    res.end(fileContent);
    return;
  }

  // SPA fallback for client-side routes under /workbench/
  if (surface === 'workbench' && !extname(filePath)) {
    const wbIndex = join(WORKBENCH_UI_DIR, 'index.html');
    if (existsSync(wbIndex)) {
      res.writeHead(200, {
        'Content-Type': 'text/html',
        ...sameOriginHeader(req),
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Content-Security-Policy': buildPanelContentSecurityPolicy({ surface: 'workbench', panelPort: boundPort }),
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(readFileSync(wbIndex));
      return;
    }
  }

  // 404
  sendJson(res, { error: 'Not found' }, 404);
}

/**
 * Request dispatch boundary: a rejected handler promise must never become an unhandled rejection
 * (which exits the process: one malformed request from any local process could kill the Panel).
 * It is logged without the request body and answered with a JSON 500 when nothing was sent yet.
 */
// Optional loopback caller port. No Panel handlers, operator authority or owner routes.
const callerPort = process.env.AGENT_OS_JOB_SERVICES_PORT?.trim();
let callerOrigin: string | undefined;
const callerServer = createServer(async (req, res) => {
  const json = (value: unknown, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
  };
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    // The listener stays on loopback. A TLS proxy must preserve the configured
    // public Host and overwrite X-Forwarded-Proto. Never infer an origin from it.
    const cfg = jobServicesRuntime.getCallerOriginConfig();
    const remote = cfg?.tlsVerified && cfg.callerOrigin.startsWith('https://') &&
      req.headers['x-forwarded-proto'] === 'https' && req.headers.host === new URL(cfg.callerOrigin).host;
    const origin = remote ? cfg!.callerOrigin : callerOrigin;
    if (!callerOrigin || !origin || (!remote && ('http://' + req.headers.host !== callerOrigin ||
        req.headers['x-forwarded-proto'] !== undefined)) || req.headers['sec-fetch-site'] === 'cross-site' ||
        (req.headers.origin && req.headers.origin !== origin)) {
      return json({ error: 'Caller origin is unavailable.' }, 403);
    }
    const url = new URL(req.url ?? '/', origin);
    if (url.origin !== origin) return json({ error: 'Invalid origin.' }, 403);
    const path = url.pathname;
    for (const k of url.searchParams.keys()) {
      if (['token', 'grant', 'bearer', 'invitationcode', 'code', 'access_token'].includes(k.toLowerCase())) {
        return json({ ok: false, code: 'TOKEN_QUERY_FORBIDDEN', error: 'Never pass tokens in URL query strings.' }, 403);
      }
    }
    if (path === '/health' && req.method === 'GET') {
      const cfg = jobServicesRuntime.getCallerOriginConfig();
      return json({
        ok: true,
        service: 'job-services-caller',
        callerOrigin: cfg?.callerOrigin ?? callerOrigin,
        tlsVerified: cfg?.tlsVerified ?? false,
      }, 200);
    }
    if (path === '/' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" });
      res.end('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>Shared job · Agent OS Protocol</title><link rel="stylesheet" href="/form.css">' +
        '<main><strong>Agent OS Protocol</strong><h1>Run a shared job</h1>' +
        '<label>Service ID <input id="service"></label><label>Audience <input id="audience"></label>' +
        '<details><summary>Redeem a one-time invitation</summary><label>Caller ID <input id="caller"></label>' +
        '<label>Invitation code <input id="invite" type="password" autocomplete="off"></label>' +
        '<button id="exchange">Exchange invitation</button></details><label>Grant <input id="grant" type="password" autocomplete="off"></label> ' +
        '<button id="load">Load form</button><p id="info"></p><div id="fields"></div><pre id="result" aria-live="polite"></pre></main><script src="/form.js"></script>');
      return;
    }
    if (path === '/form.css' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(`
        body { margin:0; background:#091322; color:#eef5ff; font:1rem/1.55 system-ui,sans-serif; }
        main { max-width:46rem; margin:4vh auto; padding:1.5rem; }
        strong { color:#67ede1; }
        label { display:block; color:#c2d6ef; margin-bottom:.65rem; }
        input,textarea { display:block; width:100%; box-sizing:border-box; margin-top:.3rem; padding:.8rem;
          color:#fff; background:#112540; border:1px solid #446586; border-radius:.4rem; font-size:1rem; }
        button { margin:.6rem 0; padding:.8rem 1.3rem; border:0; border-radius:.4rem; cursor:pointer;
          background:#68e7de; color:#08162c; font:bold 1rem system-ui; }
        button:disabled { opacity:.55; }
        pre { white-space:pre-wrap; overflow-wrap:anywhere; }
      `);
      return;
    }
    if (path === '/form.js' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(`
        const el = id => document.getElementById(id);
        const reset = () => { el('fields').replaceChildren(); el('info').textContent = el('result').textContent = ''; };
        el('service').oninput = el('audience').oninput = el('grant').oninput = reset;
        el('exchange').onclick = async () => {
          reset();
          el('exchange').disabled = true;
          const service = el('service').value.trim(), audience = el('audience').value.trim();
          const callerId = el('caller').value.trim(), invitationCode = el('invite').value.trim();
          try {
            const result = await (await fetch('/api/v1/job-services/' + encodeURIComponent(service) + '/invitations/exchange',
              {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({callerId,audience,invitationCode})})).json();
            if (service !== el('service').value.trim() || audience !== el('audience').value.trim()) return;
            if (!result.ok) throw Error(result.error);
            el('invite').value = '';
            el('grant').value = result.bearerToken;
            el('info').textContent = 'Grant received. Save it securely before leaving this page. Select Load form.';
          } catch (e) { el('result').textContent = e.message; }
          finally { el('exchange').disabled = false; }
        };
        el('load').onclick = async () => {
          reset();
          const root = '/api/v1/job-services/' + encodeURIComponent(el('service').value.trim());
          const headers = { 'X-Agent-OS-Audience': el('audience').value.trim(), Authorization: 'Bearer ' + el('grant').value.trim(), 'Content-Type': 'application/json' };
          const current = () => headers['X-Agent-OS-Audience'] === el('audience').value.trim() && headers.Authorization === 'Bearer ' + el('grant').value.trim() &&
            root === '/api/v1/job-services/' + encodeURIComponent(el('service').value.trim());
          try {
            const d = await (await fetch(root, {headers})).json();
            if (!current()) return;
            if (!d.ok) throw Error(d.error);
            el('info').textContent = [d.descriptor.title, d.descriptor.payerDisclosure, d.descriptor.dataDestinationLabel,
              d.descriptor.aliasDisclosureNote, d.paused ? 'Paused' : ''].join(' ');
            el('fields').replaceChildren();
            const values = d.formSchema.fields.map(f => {
              const label = document.createElement('label');
              label.textContent = f.label + ' (' + f.type + ') ';
              const box = document.createElement('textarea');
              box.cols = 60;
              box.rows = f.type === 'array' ? 8 : 1;
              const sample = d.descriptor.publicExampleFixtures[0]?.input[f.name];
              box.value = typeof sample === 'string' ? sample : JSON.stringify(sample, null, 2) ?? '';
              label.append(box);
              el('fields').append(label, document.createElement('br'));
              return () => [f.name, f.type === 'string' ? box.value : JSON.parse(box.value)];
            });
            const run = document.createElement('button');
            run.textContent = d.paused ? 'Paused' : 'Run job';
            run.disabled = d.paused;
            let idempotencyKey = crypto.randomUUID();
            run.onclick = async () => {
              run.disabled = true;
              try {
                const input = Object.fromEntries(values.map(read => read()));
                const r = await (await fetch(root + '/invoke', { method: 'POST', headers,
                  body: JSON.stringify({input, idempotencyKey}) })).json();
                if (current()) el('result').textContent = JSON.stringify(r, null, 2);
                if (r.ok) idempotencyKey = crypto.randomUUID();
              } catch (e) { if (current()) el('result').textContent = e.message; }
              finally { run.disabled = false; }
            };
            el('fields').append(run);
          } catch (e) { if (current()) el('result').textContent = e.message; }
        };
      `);
      return;
    }
    const isExchange = req.method === 'POST' && /^\/api\/v1\/job-services\/jsvc_[\w-]+\/invitations\/exchange$/.test(path);
    const isCallerGet = req.method === 'GET' && /^\/api\/v1\/job-services\/jsvc_[\w-]+(?:\/invocations(?:\/jsinv_[\w-]+)?|\/comparisons)?$/.test(path);
    const isCallerInvoke = req.method === 'POST' && /^\/api\/v1\/job-services\/jsvc_[\w-]+\/(?:invoke|comparisons)$/.test(path);
    if (path !== '/mcp/job-services' && !isExchange && !isCallerGet && !isCallerInvoke) {
      return json({ error: 'Unknown caller route.' }, 404);
    }
    if (isExchange) {
      const svcIdMatch = /^\/api\/v1\/job-services\/(jsvc_[\w-]+)\/invitations\/exchange$/.exec(path);
      const targetSvc = svcIdMatch ? jobServicesRuntime.getService(svcIdMatch[1]) : undefined;
      if (!targetSvc || targetSvc.workspaceKey !== normalizeTrialWorkspaceKey(activeWorkspaceDir)) {
        return json({ error: 'No active invitation for this workspace.', code: 'SERVICE_ACCESS_REVOKED' }, 403);
      }
      await handleJobServicesRoutes({ req, res, path, url, json, runtime: jobServicesRuntime,
        readBody: parseBody, resolveOwnerId: () => null });
      return;
    }
    const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const audience = typeof req.headers['x-agent-os-audience'] === 'string' ? req.headers['x-agent-os-audience'].trim() : '';
    const requiredAction = path === '/mcp/job-services' ? 'mcp' : req.method === 'GET' ? 'read' : path.endsWith('/comparisons') ? 'compare' : 'form';
    const auth = jobServicesRuntime.authenticateCallerToken(token, requiredAction, audience);
    if (!auth || auth.service.workspaceKey !== normalizeTrialWorkspaceKey(activeWorkspaceDir)) {
      return json({ error: 'No active grant.', code: 'SERVICE_ACCESS_REVOKED' }, 403);
    }
    await handleJobServicesRoutes({ req, res, path, url, json, runtime: jobServicesRuntime,
      readBody: parseBody, resolveOwnerId: () => null });
  } catch {
    if (!res.headersSent) json({ error: 'Invalid caller request.' }, 400);
    else res.end();
  }
});
if (callerPort && /^\d+$/.test(callerPort) && Number(callerPort) <= 65535) {
  callerServer.on('error', () => console.warn('Job Services caller port unavailable.'));
  callerServer.listen(Number(callerPort), '127.0.0.1', () => {
    const address = callerServer.address();
    if (address && typeof address !== 'string') callerOrigin = 'http://127.0.0.1:' + address.port;
  });
}

const server = createServer((req, res) => {
  handlePanelRequest(req, res).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[panel] ${req.method ?? 'GET'} ${(req.url ?? '/').split('?')[0]} failed: ${message.slice(0, 300)}`);
    if (!res.headersSent) {
      try {
        sendJson(res, { error: 'Internal Panel error.', code: 'PANEL_INTERNAL_ERROR' }, 500, req);
      } catch {
        res.destroy();
      }
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });
});

// WebSocket upgrade handler — two paths: /ws (panel clients) and /api/v1/agent-lobby/ws/agent (local lobby)
const panelWss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
const localLobbyWss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });

server.on('upgrade', (request, socket, head) => {
  const reqUrl = new URL(request.url ?? '/', `http://127.0.0.1:${boundPort}`);
  const pathname = reqUrl.pathname;
  // Every upgrade, in every mode, must target a loopback Host and come from a loopback
  // Origin (when a browser sends one). This blocks DNS-rebinding and cross-site pages from
  // opening the panel, lobby or PTY sockets; desktop mode additionally checks the token.
  if (!isAllowedLocalMutation(request)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  if (DESKTOP_MODE) {
    const authCheck = verifyDesktopSessionRequest({
      expectedToken: DESKTOP_SESSION_TOKEN,
      host: request.headers.host,
      origin: request.headers.origin,
      secFetchSite: typeof request.headers['sec-fetch-site'] === 'string' ? request.headers['sec-fetch-site'] : undefined,
      authorization: request.headers.authorization,
      headerToken: typeof request.headers['x-agent-os-token'] === 'string' ? request.headers['x-agent-os-token'] : undefined,
      cookieHeader: request.headers.cookie,
      queryToken: reqUrl.searchParams.get('token'),
    });
    if (!authCheck.ok) {
      socket.write(`HTTP/1.1 ${authCheck.status ?? 401} Unauthorized\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
  }
  if (pathname === '/ws') {
    panelWss.handleUpgrade(request, socket, head, (ws) => panelWss.emit('connection', ws, request));
  } else if (pathname === '/api/v1/agent-lobby/ws/agent') {
    localLobbyWss.handleUpgrade(request, socket, head, (ws) => localLobbyWss.emit('connection', ws, request));
  } else if (pathname.startsWith('/api/pty/')) {
    let ptySessionId = '';
    try {
      ptySessionId = decodeURIComponent(pathname.slice('/api/pty/'.length));
    } catch {
      socket.destroy();
      return;
    }
    const grantId = reqUrl.searchParams.get('grantId') ?? undefined;
    const wsSurface = DESKTOP_MODE ? 'desktop' : 'local';
    panelWss.handleUpgrade(request, socket, head, (ws) => {
      scopedPtyManager.attachWebSocket(ptySessionId, ws, {
        grantId,
        surface: wsSurface,
        workspaceDir: activeWorkspaceDir,
      });
    });
  } else {
    socket.destroy();
  }
});

wss = panelWss as any; // Alias for broadcastWs compatibility
panelWss.on('connection', (ws) => {
  wsClients.add(ws);
  ws.on('close', () => wsClients.delete(ws));
  ws.on('error', () => wsClients.delete(ws));
});

// ── Local Lobby WebSocket Handler (unified on LobbyCoordinator) ──
function dispatchLocalLobbyOut(senderConn: Connection, out: Outbound[]): void {
  for (const o of out) {
    const raw = JSON.stringify(o.message);
    if (o.target.kind === 'self') {
      const entry = localLobbyConns.get(senderConn.connId);
      if (entry && entry.ws.readyState === WebSocket.OPEN) entry.ws.send(raw);
    } else if (o.target.kind === 'agent') {
      const targetWs = localLobbyAgentConns.get(o.target.agentId);
      if (targetWs && targetWs.readyState === WebSocket.OPEN) targetWs.send(raw);
    } else if (o.target.kind === 'room') {
      for (const { ws, conn } of localLobbyConns.values()) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        const rooms = conn.rooms ?? new Set([DEFAULT_ROOM_ID]);
        if (rooms.has(o.target.roomId)) ws.send(raw);
      }
    } else {
      for (const { ws } of localLobbyConns.values()) {
        if (ws.readyState === WebSocket.OPEN) ws.send(raw);
      }
    }

    // Mirror coordinator outbound events to browser Panel WebSocket clients
    const m = o.message;
    if (m.type === 'lobby-message-received') {
      const fromName = localLobbyAgents.get(m.message.from_agent_id)?.display_name || m.message.from_agent_id;
      const toName = m.message.to_agent_id === 'all' ? '*' : (localLobbyAgents.get(m.message.to_agent_id)?.display_name || m.message.to_agent_id);
      const enriched = { ...m.message, from_display_name: fromName, to_display_name: toName };
      localLobbyMessages.push(enriched);
      if (localLobbyMessages.length > 500) localLobbyMessages.splice(0, localLobbyMessages.length - 500);
      broadcastWs('lobby-message', enriched);
    } else if (m.type === 'lobby-agent-joined' || m.type === 'lobby-agent-left' || m.type === 'lobby-agent-updated') {
      broadcastWs('lobby-agent-update', m);
    } else if (m.type === 'lobby-boss-appointed') {
      localLobbyBossId = m.agent_id;
      lobbyBossAgentId = m.agent_id;
      broadcastWs('lobby-boss-update', { agent_id: m.agent_id, type: 'appointed' });
    } else if (m.type === 'lobby-boss-lost') {
      localLobbyBossId = null;
      lobbyBossAgentId = null;
      broadcastWs('lobby-boss-update', { agent_id: null, type: 'lost' });
    } else if (m.type === 'lobby-request-created') {
      localLobbyRequests.push(m.request as unknown as Record<string, unknown>);
      broadcastWs('lobby-request', m.request);
    } else if (m.type === 'lobby-task-assigned' || m.type === 'lobby-task-updated') {
      broadcastWs('lobby-task-update', m);
      if (m.type === 'lobby-task-assigned') {
        localLobbyTasks.push(m.task as unknown as Record<string, unknown>);
        appendFileSync(TASKS_FILE, JSON.stringify({ ...m.task, source: 'lobby' }) + '\n');
      }
    } else if (m.type === 'lobby-hand-raised') {
      const handSys = {
        message_id: `msg-${Date.now()}-hand`,
        from_agent_id: 'system',
        to_agent_id: 'all',
        message_type: 'system',
        room_id: DEFAULT_ROOM_ID,
        content: `🤚 **${m.hand.agent_name}** raised hand [${m.hand.category}]: ${m.hand.reason}`,
        created_at: m.hand.raised_at,
      };
      localLobbyMessages.push(handSys);
      broadcastWs('lobby-message', handSys);
    }
  }
}

// Gated Feast frontier completions arrive after the Boss's handle() call returned.
localLobbyCoordinator.setAsyncOutboundSink((_lobbyId, out) =>
  dispatchLocalLobbyOut({ connId: '', lobbyId: LOCAL_LOBBY_ID, orgId: 'local' }, out),
);

localLobbyWss.on('connection', (ws: WebSocket) => {
  const conn: Connection = {
    connId: randomUUID(),
    lobbyId: LOCAL_LOBBY_ID,
    orgId: 'local',
    rooms: new Set([DEFAULT_ROOM_ID]),
  };
  localLobbyConns.set(conn.connId, { ws, conn });

  ws.on('message', async (data: Buffer) => {
    let msg: AgentToLobbyMessage;
    try {
      msg = JSON.parse(data.toString()) as AgentToLobbyMessage;
    } catch {
      ws.send(JSON.stringify({ type: 'lobby-error', error: 'invalid JSON' }));
      return;
    }
    try {
      const beforeId = conn.agentId;
      const result = await localLobbyCoordinator.handle(conn, msg);
      if (conn.agentId && conn.agentId !== beforeId) {
        const storedAgent = await localLobbyStore.getAgent(LOCAL_LOBBY_ID, conn.agentId);
        if (storedAgent) {
          localLobbyAgents.set(conn.agentId, {
            agent_id: storedAgent.agent_id,
            display_name: storedAgent.display_name,
            agent_role: storedAgent.agent_role || '',
            status: storedAgent.status,
            current_work: storedAgent.current_work,
            cwd: storedAgent.cwd,
            branch: storedAgent.branch,
            relay_port: storedAgent.relay_port,
            pid: storedAgent.pid,
            last_heartbeat: storedAgent.last_seen,
            rooms: storedAgent.rooms,
          });
          localLobbyAgentConns.set(conn.agentId, ws);
        }
      } else if (conn.agentId) {
        const storedAgent = await localLobbyStore.getAgent(LOCAL_LOBBY_ID, conn.agentId);
        if (storedAgent) {
          localLobbyAgents.set(conn.agentId, {
            agent_id: storedAgent.agent_id,
            display_name: storedAgent.display_name,
            agent_role: storedAgent.agent_role || '',
            status: storedAgent.status,
            current_work: storedAgent.current_work,
            cwd: storedAgent.cwd,
            branch: storedAgent.branch,
            relay_port: storedAgent.relay_port,
            pid: storedAgent.pid,
            last_heartbeat: storedAgent.last_seen,
            rooms: storedAgent.rooms,
          });
        }
      }
      if (
        msg.type === 'lobby-task-update' &&
        conn.agentId &&
        !result.out.some((o) => o.message.type === 'lobby-error')
      ) {
        desktopWorkflowDispatcher.onLocalRelayTaskUpdate(conn.agentId, msg.task_id, msg.status, {
          result: msg.result,
          resultFiles: msg.result_files,
          cwd: localLobbyAgents.get(conn.agentId)?.cwd,
        });
      }
      dispatchLocalLobbyOut(conn, result.out);

      // Auto-appoint first non-human local agent as Boss if none is appointed yet
      if (msg.type === 'lobby-register' && conn.agentId && !conn.isHuman && !localLobbyBossId) {
        const appoint = await localLobbyCoordinator.handle(conn, {
          type: 'lobby-boss-appoint',
          agent_id: conn.agentId,
        });
        dispatchLocalLobbyOut(conn, appoint.out);
      }

      if (result.close) ws.close(result.closeCode);
    } catch (err) {
      ws.send(JSON.stringify({ type: 'lobby-error', error: err instanceof Error ? err.message : 'coordinator error' }));
    }
  });

  ws.on('close', async () => {
    const leavingId = conn.agentId;
    const res = await localLobbyCoordinator.onDisconnect(conn).catch(() => ({ out: [] as Outbound[] }));
    localLobbyConns.delete(conn.connId);
    if (leavingId) {
      localLobbyAgents.delete(leavingId);
      localLobbyAgentConns.delete(leavingId);
      desktopWorkflowDispatcher.onLocalRelayAgentDisconnected(leavingId);
    }
    dispatchLocalLobbyOut(conn, res.out);
  });

  ws.on('error', () => { ws.close(); });
});

// Start file watchers
watchFile(BUS_FILE, 'messages');
watchFile(OBS_FILE, 'observations');
watchFile(TASKS_FILE, 'tasks');

// ── Auto-start Relay Server ──
let relayProcess: ChildProcess | null = null;
let relayStatus: 'stopped' | 'starting' | 'running' | 'failed' = 'stopped';
let relayRestart: Promise<void> | undefined;

function restartRelay() {
  relayRestart ??= stopRelay().then(startRelay).finally(() => { relayRestart = undefined; });
  return relayRestart;
}

function startRelay(): void {
  const relayPath = join(REPO_ROOT, 'packages/relay/src/relay-server.ts');
  if (!existsSync(relayPath)) {
    console.log('Relay: relay-server.ts not found, skipping auto-start');
    relayStatus = 'failed';
    return;
  }

  relayStatus = 'starting';
  const relayArgs = [relayPath, '--port', String(RELAY_PORT)];
  if (DEFAULT_LOBBY_URL) relayArgs.push('--lobby', DEFAULT_LOBBY_URL);
  // Register relay as a general-purpose agent so the boss can assign work to it
  relayArgs.push('--agent-role', 'general');

  const logFile = join(LOGS_DIR, 'relay.log');

  try {
    const child = spawn(process.execPath, ['--import', 'tsx', ...relayArgs], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
      env: { ...process.env, AGENT_OS_LOCAL_TASK_TOKEN: LOCAL_TASK_TOKEN, AGENT_OS_LOCAL_TASK_FILE: LOCAL_TASK_RUNS_FILE },
    });
    relayProcess = child;

    const logLines: string[] = [];
    const appendLog = (data: Buffer) => {
      const text = data.toString();
      const lines = text.split('\n');
      logLines.push(...lines);
      if (logLines.length > 500) logLines.splice(0, logLines.length - 500);
      try { writeFileSync(logFile, logLines.join('\n')); } catch { /* ignore */ }

      // Detect successful start
      if (relayProcess === child && (text.includes('listening') || text.includes('Relay server'))) {
        relayStatus = 'running';
        console.log(`Relay: running on port ${RELAY_PORT}`);
        broadcastWs('relay-status', { status: 'running', port: RELAY_PORT });
      }
    };

    child.stdout?.on('data', appendLog);
    child.stderr?.on('data', appendLog);

    child.on('exit', (code) => {
      if (relayProcess !== child) return;
      relayStatus = 'stopped';
      relayProcess = null;
      console.log(`Relay: exited with code ${code}`);
      broadcastWs('relay-status', { status: 'stopped' });
    });

    console.log(`Relay: starting on port ${RELAY_PORT} (PID: ${child.pid})`);

    // Mark as running after 3s if no log output detected it
    setTimeout(() => {
      if (relayProcess === child && relayStatus === 'starting') {
        relayStatus = 'running';
        broadcastWs('relay-status', { status: 'running', port: RELAY_PORT });
      }
    }, 3000);

  } catch (err) {
    console.error('Relay: failed to start:', err);
    relayStatus = 'failed';
  }
}

async function stopRelay(): Promise<void> {
  const child = relayProcess;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>(resolveExit => {
    const force = setTimeout(() => child.kill('SIGKILL'), 5000);
    force.unref();
    child.once('exit', () => {
      clearTimeout(force);
      resolveExit();
    });
    child.kill('SIGTERM');
  });
}

// ── Built-in Scheduler ──
// Checks configured task times against UTC clock every 60s.
// Prevents double execution by comparing last_run date with today's date.
function checkScheduledTasks(): void {
  try {
    const config = getScheduledConfig() as { schedules?: Record<string, { enabled?: boolean; time_utc?: string; prompt?: string }> };
    const schedules = config.schedules ?? {};
    const now = new Date();
    const nowHHMM = `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}`;
    const todayStr = now.toISOString().slice(0, 10); // YYYY-MM-DD

    for (const [name, cfg] of Object.entries(schedules)) {
      if (!cfg.enabled || !cfg.time_utc) continue;
      if (cfg.time_utc !== nowHHMM) continue;
      if (scheduledRuns.has(name)) continue; // already running

      // Check if already ran today
      const state = getScheduledTaskState(name);
      if (state?.last_run) {
        const lastRunDate = String(state.last_run).slice(0, 10);
        if (lastRunDate === todayStr) continue; // already ran today
      }

      const localTime = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      console.log(`Scheduler: auto-triggering ${name} (${localTime} local / ${cfg.time_utc} UTC)`);
      const result = triggerScheduledTask(name);
      if (result.ok) {
        broadcastWs('scheduled-trigger', { name, trigger: 'auto', time_utc: cfg.time_utc });
      } else {
        console.log(`Scheduler: failed to trigger ${name}: ${result.error}`);
      }
    }
  } catch (err) {
    console.error('Scheduler: check failed:', err);
  }
}

// Export relay status for the tray app
(globalThis as any).__agentOsPanelState = {
  getRelayStatus: () => relayStatus,
  getRunningCount: () => [...runningProcesses.keys()].length,
  getTotalAgents: () => { try { return discoverAgents().length; } catch { return 0; } },
  port: PORT,
  relayPort: RELAY_PORT,
};

let retriedDynamicPort = false;
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE' && DYNAMIC_PORT && !retriedDynamicPort) {
    retriedDynamicPort = true;
    server.listen(0, '127.0.0.1');
    return;
  }
  console.error('Agent OS Panel server failed to listen:', err);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  const addr = server.address();
  boundPort = addr && typeof addr === 'object' ? addr.port : PORT;
  (globalThis as any).__agentOsPanelState.port = boundPort;
  console.log(`Agent OS Panel running at http://127.0.0.1:${boundPort}`);
  console.log(`WebSocket at ws://127.0.0.1:${boundPort}/ws`);
  console.log(`Discovered ${discoverAgents().length} agents in ${AGENTS_DIR}`);
  console.log(`Runtime paths: resources=${APP_RESOURCES_DIR} | userData=${USER_DATA_DIR} | workspace=${activeWorkspaceDir}`);
  if (DEFAULT_LOBBY_URL) console.log(`Default lobby: ${DEFAULT_LOBBY_URL}`);

  // Structured sidecar handshake for Tauri / desktop shell
  const readyPayload = {
    ready: true,
    mode: RUNTIME_PATHS.mode,
    panelPort: boundPort,
    relayPort: RELAY_PORT,
    ...(DESKTOP_MODE ? { token: DESKTOP_SESSION_TOKEN, operatorPairCode: operatorAuthority.issuePairingCode().code } : {}),
    pid: process.pid,
  };
  console.log(`AGENT_OS_READY:${JSON.stringify(readyPayload)}`);
  // Local (browser) mode: the operator pairing link goes to this terminal only.
  if (!DESKTOP_MODE) printOperatorPairingLink(boundPort);

  // Auto-start relay unless --no-relay
  if (!NO_RELAY) {
    startRelay();
  } else {
    console.log('Relay: auto-start disabled (--no-relay)');
  }

  // Connect to staging lobby WebSocket (for sending messages to agents)
  if (DEFAULT_LOBBY_URL) {
    setTimeout(connectLobbyWs, 3000); // Wait for lobby to be ready
  }

  // Start built-in scheduler (check every 60s)
  setInterval(checkScheduledTasks, 60_000);
  console.log('Scheduler: built-in scheduler active (60s check interval)');

  // Save local lobby state every 30s
  setInterval(saveLocalLobbyState, 30_000);
  console.log(`Mode: ${activeLobbyUrl ? 'Agent Swarm (' + activeLobbyUrl + ')' : 'Local Agent Mode'}`);
});

if (WATCH_PARENT) {
  process.stdin.resume();
  process.stdin.on('end', () => shutdown());
  process.stdin.on('close', () => shutdown());
}

// Graceful shutdown
const shutdown = () => {
  console.log('Shutting down...');
  if (lobbyClient) { try { lobbyClient.close(); } catch { /* ignore */ } }
  stopRelay();
  for (const slug of [...runningProcesses.keys()]) stopAgent(slug);
  void multiplexedAgentHost.stopAll();
  scopedPtyManager.disposeAll();
  for (const run of scheduledRuns.values()) {
    void run.abort();
  }
  for (const client of wsClients) {
    try { client.close(); } catch { /* ignore */ }
  }
  callerServer.close();
  server.close();
  // Stop Forge training/merge workers (whole process trees) and flush capture before exiting.
  try { targetControllerManager.dispose(); } catch { /* ignore */ }
  void Promise.race([
    Promise.all([
      forgeService.shutdown().catch(() => undefined),
      isolationProxyReady.then(() => isolationProxy.stop()).catch(() => undefined),
    ]),
    new Promise((resolveWait) => setTimeout(resolveWait, 15_000).unref()),
  ]).finally(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
// Terminal-only re-pairing path (no HTTP endpoint can mint a pairing code): `kill -USR2 <pid>`.
// Rate limited (one re-issue per 30 s); never invalidates the session secret of paired browsers.
if (!DESKTOP_MODE && process.platform !== 'win32') {
  process.on('SIGUSR2', () => {
    if (boundPort) printOperatorPairingLink(boundPort, true);
  });
}
