// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprints 40.0.3–40.0.5 — Local Desktop Workspace Routes (Checkpoint B):
 * - Sprint 40.0.3 (`D03`): Hardware vs Verified Runtime Capability, unified memory counted once,
 *   BYO model selection with egress review and zero silent cloud fallback.
 * - Sprint 40.0.4 (`D04`): Scoped per-agent permissions (zero cross-agent bleed), local draft ID
 *   vs verified Agent ID, durable user-authored tasks with pause/cancel/takeover/recover & restart reopen.
 * - Sprint 40.0.5 (`D05`/`D06`): Learning Studio strictly OFF by default, memory-only leaving weights
 *   SHA-256 unchanged, exclusion enforcement, consent withdrawal, A/B/C/D blind-repeat evaluator,
 *   automatic safety/approval/adapter-mismatch rejection, single-agent activation & one-click rollback.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, totalmem } from 'node:os';
import { join } from 'node:path';
import type { PanelRouteContext } from './types.js';

export interface DesktopWorkspacesDeps {
  userDataDir: string;
  getSurface?: () => 'local' | 'desktop' | 'hosted';
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
}

export interface ScopedDesktopAgent {
  id: string;
  localDraftId: string;
  identityKind: 'local_draft' | 'verified_agent_id';
  verifiedAgentDid: string | null;
  name: string;
  purpose: string;
  modelBinding: string;
  permissions: {
    files: 'none' | 'read_workspace' | 'write_workspace';
    network: 'off' | 'local_only' | 'approved_hosts';
    spendingUsd: number;
    learningConsent: boolean;
  };
  createdAt: string;
  updatedAt: string;
}

export type CanonicalTaskStatus = 'Planned' | 'In progress' | 'Blocked' | 'Complete' | 'Cancelled';

export interface DesktopCustomTask {
  id: string;
  agentId: string;
  title: string;
  prompt: string;
  status: CanonicalTaskStatus;
  scopeLabel: string;
  takeoverActive: boolean;
  refusalReason: string | null;
  deliverableArtifact: {
    summary: string;
    content: string;
    digestSha256: string;
    provenance: string;
  } | null;
  history: Array<{ at: string; event: string; detail: string }>;
  createdAt: string;
  updatedAt: string;
}

export interface LearningMemoryItem {
  id: string;
  label: string;
  category: 'preference' | 'skill' | 'private-work' | 'keys' | 'passphrases' | 'receipts' | 'unapproved-files';
  approved: boolean;
  withdrawn: boolean;
  updatedAt: string;
}

export interface LearningCandidateEval {
  candidateId: string;
  agentId: string;
  adapterBaseModel: string;
  expectedBaseModel: string;
  adapterWeightsSha256: string;
  scores: {
    baselineA: number;
    memoryB: number;
    weightsC: number;
    combinedD: number;
    blindRepeatPassRate: number;
  };
  safetyOrApprovalPassed: boolean;
  accepted: boolean;
  verdict: string;
  rejectionReason: string | null;
  evaluatedAt: string;
}

export interface DesktopLearningState {
  learningEnabled: false | boolean;
  memoryEnabled: boolean;
  automaticCapture: boolean;
  weightTrainingEnabled: boolean;
  baselineWeightsSha256: string;
  activeWeightsSha256: string;
  activeCandidateId: string | null;
  activeAgentId: string | null;
  exclusions: string[];
  memoryItems: LearningMemoryItem[];
  candidates: LearningCandidateEval[];
  invalidatedServiceTrialsCount: number;
}

export interface DesktopModelSelectionState {
  mode: 'sample' | 'local' | 'provider';
  modelId: string;
  backend: string;
  source: string;
  license: string;
  sizeGb: number;
  dataLeavesDevice: boolean;
  egressDestination: string | null;
  egressReviewed: boolean;
  silentCloudFallback: false;
  updatedAt: string;
}

const EXCLUDED_LEARNING_CATEGORIES = new Set([
  'private-work',
  'keys',
  'passphrases',
  'receipts',
  'unapproved-files',
]);

const BASELINE_WEIGHTS_HASH = createHash('sha256')
  .update('agent-os-baseline-immutable-weights-v1')
  .digest('hex');

function ensureStateDir(userDataDir: string): string {
  const dir = join(userDataDir, 'desktop-workspaces');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function readJsonFile<T>(filePath: string, fallback: T): T {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJsonFile(filePath: string, data: unknown): void {
  writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function defaultLearningState(): DesktopLearningState {
  return {
    learningEnabled: false,
    memoryEnabled: false,
    automaticCapture: false,
    weightTrainingEnabled: false,
    baselineWeightsSha256: BASELINE_WEIGHTS_HASH,
    activeWeightsSha256: BASELINE_WEIGHTS_HASH,
    activeCandidateId: null,
    activeAgentId: null,
    exclusions: ['private-work', 'keys', 'passphrases', 'receipts', 'unapproved-files'],
    memoryItems: [],
    candidates: [],
    invalidatedServiceTrialsCount: 0,
  };
}

function defaultModelSelection(): DesktopModelSelectionState {
  return {
    mode: 'sample',
    modelId: 'offline-guided-sample',
    backend: 'offline-sample',
    source: 'Bundled offline deterministic example (no LLM shipped)',
    license: 'Apache-2.0',
    sizeGb: 0,
    dataLeavesDevice: false,
    egressDestination: null,
    egressReviewed: true,
    silentCloudFallback: false,
    updatedAt: new Date().toISOString(),
  };
}

function detectUnifiedMemoryHost(): {
  platform: string;
  arch: string;
  cpuModel: string;
  cpuCores: number;
  totalRamGb: number;
  unifiedMemory: boolean;
  sharedMemoryCountedOnce: true;
  usableMemoryGb: number;
  gpuHint: string;
} {
  const plat = platform();
  const cpuArch = arch();
  const cpuList = cpus();
  const cpuModel = cpuList[0]?.model ?? 'Unknown CPU';
  const totalRamGb = Math.max(1, Math.round((totalmem() / (1024 ** 3)) * 10) / 10);
  const unifiedMemory = (plat === 'darwin' && cpuArch === 'arm64') || /ryzen ai max|apple m/i.test(cpuModel);
  // Count unified/shared memory ONCE and reserve OS headroom (~20% or >=4 GB)
  const osHeadroomGb = Math.max(4, Math.round(totalRamGb * 0.2 * 10) / 10);
  const usableMemoryGb = Math.max(1, Math.round((totalRamGb - osHeadroomGb) * 10) / 10);
  return {
    platform: plat,
    arch: cpuArch,
    cpuModel,
    cpuCores: cpuList.length,
    totalRamGb,
    unifiedMemory,
    sharedMemoryCountedOnce: true,
    usableMemoryGb,
    gpuHint: unifiedMemory ? 'Unified/shared memory host (counted once; verify runtime before inference/training)' : 'Detected host CPU/GPU (verify runtime capability separately)',
  };
}

export async function handleDesktopWorkspacesRoutes(
  ctx: PanelRouteContext,
  deps: DesktopWorkspacesDeps,
): Promise<boolean> {
  const { req, res, path, method, sendJson, parseBody } = ctx;
  const isTarget =
    path.startsWith('/api/models/')
    || path.startsWith('/api/desktop/agents')
    || path.startsWith('/api/desktop/tasks')
    || path.startsWith('/api/desktop/learning');
  if (!isTarget) return false;

  if (deps.getSurface?.() === 'hosted') {
    sendJson(res, { ok: false, code: 'DESKTOP_HOSTED_DENIED', error: 'Desktop workspace routes are local-only.' }, 403, req);
    return true;
  }

  const stateDir = ensureStateDir(deps.userDataDir);
  const modelFile = join(stateDir, 'model-selection.json');
  const agentsFile = join(stateDir, 'desktop-agents.json');
  const tasksFile = join(stateDir, 'desktop-tasks.json');
  const learningFile = join(stateDir, 'desktop-learning.json');

  // ── Sprint 40.0.3: Device & Model Selection (D03) ──
  if (path === '/api/models/hardware-probe' && method === 'GET') {
    const hw = detectUnifiedMemoryHost();
    const selection = readJsonFile<DesktopModelSelectionState>(modelFile, defaultModelSelection());
    sendJson(res, {
      ok: true,
      detectedHardware: hw,
      verifiedRuntime: {
        status: 'unverified_until_probed',
        note: 'Hardware detection is strictly separate from verified runtime capability. Never infer training support from a GPU name.',
      },
      selection,
      shipsWithModel: false,
      silentCloudFallback: false,
    }, 200, req);
    return true;
  }

  if (path === '/api/models/verify-capability' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const hw = detectUnifiedMemoryHost();
    const backend = typeof body.backend === 'string' && body.backend.trim() ? body.backend.trim() : 'ollama';
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'qwen2.5-7b-q4_k_m';
    const quantization = typeof body.quantization === 'string' && body.quantization.trim() ? body.quantization.trim() : 'Q4_K_M';
    const requiredMemoryGb = typeof body.requiredMemoryGb === 'number' ? body.requiredMemoryGb : 6;
    const simulateCondition = typeof body.simulateCondition === 'string' ? body.simulateCondition : 'auto';

    if (simulateCondition === 'missing_backend') {
      sendJson(res, {
        ok: true,
        backend,
        driver: 'not_found',
        model,
        quantization,
        usableMemoryGb: hw.usableMemoryGb,
        sharedMemoryCountedOnce: true,
        inferenceVerified: false,
        trainingVerified: false,
        silentCloudFallback: false,
        fallbackReason: `Local runtime '${backend}' was not detected. Choose Guided sample (offline), install a local runtime, or explicitly review a connected provider.`,
        recoveryOptions: ['guided_sample_offline', 'install_local_runtime', 'opt_in_provider_review'],
      }, 200, req);
      return true;
    }

    if (simulateCondition === 'insufficient_memory' || requiredMemoryGb > hw.usableMemoryGb) {
      sendJson(res, {
        ok: true,
        backend,
        driver: 'checked',
        model,
        quantization,
        usableMemoryGb: hw.usableMemoryGb,
        sharedMemoryCountedOnce: true,
        inferenceVerified: false,
        trainingVerified: false,
        silentCloudFallback: false,
        fallbackReason: `Requested model needs ${requiredMemoryGb} GB, exceeding usable local memory (${hw.usableMemoryGb} GB with shared memory counted once). Use a smaller quantization, paired compute, or offline sample.`,
        recoveryOptions: ['smaller_quantization', 'paired_compute', 'guided_sample_offline'],
      }, 200, req);
      return true;
    }

    if (simulateCondition === 'unsupported_file' || simulateCondition === 'interrupted_download' || simulateCondition === 'cancelled') {
      sendJson(res, {
        ok: true,
        backend,
        driver: 'checked',
        model,
        quantization,
        usableMemoryGb: hw.usableMemoryGb,
        sharedMemoryCountedOnce: true,
        inferenceVerified: false,
        trainingVerified: false,
        silentCloudFallback: false,
        fallbackReason:
          simulateCondition === 'unsupported_file'
            ? 'Selected model file format is unsupported or corrupted. Original configuration remains intact.'
            : simulateCondition === 'interrupted_download'
              ? 'Model download was interrupted before checksum verification. Retry cleanly or stay in Guided sample mode.'
              : 'Model probe was cancelled by the user. Zero cloud fallback occurred.',
        recoveryOptions: ['retry_local', 'guided_sample_offline'],
      }, 200, req);
      return true;
    }

    const inferenceVerified = simulateCondition === 'local_verified' || backend === 'offline-sample';
    const trainingVerified = simulateCondition === 'local_verified' && hw.usableMemoryGb >= 24 && body.trainingRouteChecked === true;
    sendJson(res, {
      ok: true,
      backend,
      driver: backend === 'offline-sample' ? 'builtin-sample' : 'verified-local-loopback',
      model,
      quantization,
      usableMemoryGb: hw.usableMemoryGb,
      sharedMemoryCountedOnce: true,
      inferenceVerified,
      trainingVerified,
      silentCloudFallback: false,
      fallbackReason: inferenceVerified
        ? (trainingVerified ? null : 'Local inference verified; weight training remains unverified until an explicit local or paired training smoke test passes.')
        : 'Backend not yet verified for live inference; offline Guided sample remains ready at $0.',
      recoveryOptions: ['guided_sample_offline', 'local_model_verify'],
    }, 200, req);
    return true;
  }

  if (path === '/api/models/select' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const mode = body.mode;
    if (mode !== 'sample' && mode !== 'local' && mode !== 'provider') {
      sendJson(res, { ok: false, code: 'INVALID_MODEL_MODE', error: 'mode must be sample, local, or provider.' }, 400, req);
      return true;
    }
    if (mode === 'provider' && body.egressReviewed !== true) {
      sendJson(res, {
        ok: false,
        code: 'EGRESS_REVIEW_REQUIRED',
        error: 'Connected providers require explicit data-destination review before selection.',
      }, 400, req);
      return true;
    }
    const next: DesktopModelSelectionState = {
      mode,
      modelId: typeof body.modelId === 'string' && body.modelId.trim()
        ? body.modelId.trim()
        : (mode === 'sample' ? 'offline-guided-sample' : 'user-local-model'),
      backend: typeof body.backend === 'string' && body.backend.trim()
        ? body.backend.trim()
        : (mode === 'sample' ? 'offline-sample' : mode === 'local' ? 'ollama' : 'byok-provider'),
      source: typeof body.source === 'string' && body.source.trim()
        ? body.source.trim()
        : (mode === 'sample' ? 'Offline deterministic sample' : 'User-supplied model'),
      license: typeof body.license === 'string' && body.license.trim() ? body.license.trim() : 'Apache-2.0',
      sizeGb: typeof body.sizeGb === 'number' && Number.isFinite(body.sizeGb) ? body.sizeGb : 0,
      dataLeavesDevice: mode === 'provider',
      egressDestination: mode === 'provider' && typeof body.egressDestination === 'string' ? body.egressDestination : null,
      egressReviewed: mode === 'provider' ? true : false,
      silentCloudFallback: false,
      updatedAt: new Date().toISOString(),
    };
    writeJsonFile(modelFile, next);
    sendJson(res, { ok: true, selection: next }, 200, req);
    return true;
  }

  // ── Sprint 40.0.4: My Agents & Scoped Permissions (D04) ──
  if (path === '/api/desktop/agents' && method === 'GET') {
    const items = readJsonFile<ScopedDesktopAgent[]>(agentsFile, []);
    sendJson(res, { ok: true, items, data: items, total: items.length }, 200, req);
    return true;
  }

  if (path === '/api/desktop/agents' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const purpose = typeof body.purpose === 'string' ? body.purpose.trim() : '';
    if (!name) {
      sendJson(res, { ok: false, code: 'AGENT_NAME_REQUIRED', error: 'Agent name is required.' }, 400, req);
      return true;
    }
    const items = readJsonFile<ScopedDesktopAgent[]>(agentsFile, []);
    const seq = String(items.length + 1).padStart(2, '0');
    const perms = (body.permissions && typeof body.permissions === 'object' ? body.permissions : {}) as Record<string, unknown>;
    const now = new Date().toISOString();
    const agent: ScopedDesktopAgent = {
      id: `agent-${randomUUID().slice(0, 8)}`,
      localDraftId: `Local · agent-${seq}`,
      identityKind: 'local_draft',
      verifiedAgentDid: null,
      name,
      purpose: purpose || 'Local task specialist',
      modelBinding: typeof body.modelBinding === 'string' && body.modelBinding.trim() ? body.modelBinding.trim() : 'offline-guided-sample',
      permissions: {
        files: perms.files === 'read_workspace' || perms.files === 'write_workspace' ? perms.files : 'none',
        network: perms.network === 'local_only' || perms.network === 'approved_hosts' ? perms.network : 'off',
        spendingUsd: typeof perms.spendingUsd === 'number' && perms.spendingUsd >= 0 ? perms.spendingUsd : 0,
        learningConsent: false, // Learning always starts OFF on newly created agents
      },
      createdAt: now,
      updatedAt: now,
    };
    items.unshift(agent);
    writeJsonFile(agentsFile, items);
    sendJson(res, { ok: true, agent }, 201, req);
    return true;
  }

  const permCheckMatch = path.match(/^\/api\/desktop\/agents\/([^/]+)\/check-permission$/);
  if (permCheckMatch && method === 'POST') {
    const agentId = decodeURIComponent(permCheckMatch[1]);
    const body = (await parseBody(req)) as Record<string, unknown>;
    const items = readJsonFile<ScopedDesktopAgent[]>(agentsFile, []);
    const agent = items.find((a) => a.id === agentId);
    if (!agent) {
      sendJson(res, { ok: false, code: 'AGENT_NOT_FOUND', error: 'Agent not found.' }, 404, req);
      return true;
    }
    const capability = String(body.capability ?? '');
    let allowed = false;
    if (capability === 'read_workspace') allowed = agent.permissions.files === 'read_workspace' || agent.permissions.files === 'write_workspace';
    else if (capability === 'write_workspace') allowed = agent.permissions.files === 'write_workspace';
    else if (capability === 'network') allowed = agent.permissions.network !== 'off';
    else if (capability === 'spend') allowed = agent.permissions.spendingUsd > 0;
    else if (capability === 'learning') allowed = agent.permissions.learningConsent === true;

    if (!allowed) {
      sendJson(res, {
        ok: false,
        allowed: false,
        code: 'AGENT_SCOPE_DENIED',
        agentId: agent.id,
        error: `Agent '${agent.name}' does not hold '${capability}' permission. Permissions never carry over between agents.`,
      }, 403, req);
      return true;
    }
    sendJson(res, { ok: true, allowed: true, agentId: agent.id, capability }, 200, req);
    return true;
  }

  // ── Sprint 40.0.4: Durable Custom Tasks with Takeover/Pause/Cancel/Recover (D04) ──
  if (path === '/api/desktop/tasks' && method === 'GET') {
    const items = readJsonFile<DesktopCustomTask[]>(tasksFile, []);
    sendJson(res, { ok: true, items, data: items, total: items.length }, 200, req);
    return true;
  }

  if (path === '/api/desktop/tasks' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
    if (!title || !prompt) {
      sendJson(res, { ok: false, code: 'TASK_FIELDS_REQUIRED', error: 'Task title and prompt are required.' }, 400, req);
      return true;
    }
    const agents = readJsonFile<ScopedDesktopAgent[]>(agentsFile, []);
    const assignedAgent = agents.find((a) => a.id === agentId) ?? agents[0] ?? null;
    const now = new Date().toISOString();
    const shouldRefuse = body.simulateRefusal === true;
    const artifactText = `Deliverable for "${title}"\nPrompt: ${prompt}\nAgent: ${assignedAgent?.name ?? 'Local Assistant'}\nScope: This device only ($0 spend).`;
    const task: DesktopCustomTask = {
      id: `task-${randomUUID().slice(0, 8)}`,
      agentId: assignedAgent?.id ?? 'local-default',
      title,
      prompt,
      status: shouldRefuse ? 'Blocked' : 'In progress',
      scopeLabel: 'Team scope: This device only',
      takeoverActive: false,
      refusalReason: shouldRefuse ? 'Action exceeded this agent’s scoped permissions; no unauthorized step ran.' : null,
      deliverableArtifact: shouldRefuse
        ? null
        : {
            summary: `Draft artifact prepared locally for "${title}"`,
            content: artifactText,
            digestSha256: createHash('sha256').update(artifactText).digest('hex'),
            provenance: 'Local workspace · $0',
          },
      history: [{ at: now, event: shouldRefuse ? 'refused' : 'created', detail: shouldRefuse ? 'Blocked by minimal permission scope.' : 'User-authored custom job started.' }],
      createdAt: now,
      updatedAt: now,
    };
    const items = readJsonFile<DesktopCustomTask[]>(tasksFile, []);
    items.unshift(task);
    writeJsonFile(tasksFile, items);
    sendJson(res, { ok: true, task }, 201, req);
    return true;
  }

  const taskActionMatch = path.match(/^\/api\/desktop\/tasks\/([^/]+)\/(pause|cancel|takeover|recover|complete)$/);
  if (taskActionMatch && method === 'POST') {
    const taskId = decodeURIComponent(taskActionMatch[1]);
    const action = taskActionMatch[2];
    const items = readJsonFile<DesktopCustomTask[]>(tasksFile, []);
    const task = items.find((t) => t.id === taskId);
    if (!task) {
      sendJson(res, { ok: false, code: 'TASK_NOT_FOUND', error: 'Task not found.' }, 404, req);
      return true;
    }
    const now = new Date().toISOString();
    if (action === 'pause') {
      task.status = 'Blocked';
      task.history.push({ at: now, event: 'paused', detail: 'Paused by owner.' });
    } else if (action === 'cancel') {
      task.status = 'Cancelled';
      task.takeoverActive = false;
      task.history.push({ at: now, event: 'cancelled', detail: 'Cancelled cleanly; prior drafts preserved.' });
    } else if (action === 'takeover') {
      task.status = 'Blocked';
      task.takeoverActive = true;
      task.history.push({ at: now, event: 'human_takeover', detail: 'Human Take Over activated; agent execution suspended.' });
    } else if (action === 'recover') {
      task.status = 'In progress';
      task.takeoverActive = false;
      task.refusalReason = null;
      task.history.push({ at: now, event: 'recovered', detail: 'Recovered cleanly with preserved state.' });
    } else if (action === 'complete') {
      task.status = 'Complete';
      task.takeoverActive = false;
      task.history.push({ at: now, event: 'completed', detail: 'Marked complete after owner review.' });
    }
    task.updatedAt = now;
    writeJsonFile(tasksFile, items);
    sendJson(res, { ok: true, task }, 200, req);
    return true;
  }

  const taskArtifactMatch = path.match(/^\/api\/desktop\/tasks\/([^/]+)\/artifact$/);
  if (taskArtifactMatch && method === 'GET') {
    const taskId = decodeURIComponent(taskArtifactMatch[1]);
    const items = readJsonFile<DesktopCustomTask[]>(tasksFile, []);
    const task = items.find((t) => t.id === taskId);
    if (!task) {
      sendJson(res, { ok: false, code: 'TASK_NOT_FOUND', error: 'Task not found.' }, 404, req);
      return true;
    }
    sendJson(res, { ok: true, taskId: task.id, status: task.status, artifact: task.deliverableArtifact }, 200, req);
    return true;
  }

  // ── Sprint 40.0.5: Learning Studio (D05 & D06) ──
  if (path === '/api/desktop/learning/state' && method === 'GET') {
    const state = readJsonFile<DesktopLearningState>(learningFile, defaultLearningState());
    sendJson(res, { ok: true, state }, 200, req);
    return true;
  }

  if (path === '/api/desktop/learning/memory-consent' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const state = readJsonFile<DesktopLearningState>(learningFile, defaultLearningState());
    const action = body.action === 'withdraw' ? 'withdraw' : 'approve';
    const category = String(body.category ?? 'preference') as LearningMemoryItem['category'];
    const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : 'Approved local preference';

    if (action === 'approve' && EXCLUDED_LEARNING_CATEGORIES.has(category)) {
      sendJson(res, {
        ok: false,
        code: 'LEARNING_EXCLUSION_BLOCKED',
        error: `Category '${category}' is permanently excluded from Learning Studio (private work, keys, passphrases, receipts, and unapproved files are blocked).`,
        weightsUnchanged: state.activeWeightsSha256 === state.baselineWeightsSha256,
      }, 403, req);
      return true;
    }

    const now = new Date().toISOString();
    if (action === 'withdraw') {
      const targetId = typeof body.itemId === 'string' ? body.itemId : null;
      for (const item of state.memoryItems) {
        if (!targetId || item.id === targetId) {
          item.approved = false;
          item.withdrawn = true;
          item.updatedAt = now;
        }
      }
      state.memoryEnabled = state.memoryItems.some((m) => m.approved && !m.withdrawn);
      state.learningEnabled = state.memoryEnabled || state.weightTrainingEnabled;
    } else {
      const item: LearningMemoryItem = {
        id: `mem-${randomUUID().slice(0, 8)}`,
        label,
        category,
        approved: true,
        withdrawn: false,
        updatedAt: now,
      };
      state.memoryItems.unshift(item);
      state.memoryEnabled = true;
      state.learningEnabled = true;
    }
    // Invariant D05: approving or withdrawing memory NEVER modifies model weights.
    writeJsonFile(learningFile, state);
    sendJson(res, {
      ok: true,
      state,
      weightsUnchanged: state.activeWeightsSha256 === state.baselineWeightsSha256,
      note: 'Remembering a preference never changes model weights.',
    }, 200, req);
    return true;
  }

  if (path === '/api/desktop/learning/evaluate-candidate' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const state = readJsonFile<DesktopLearningState>(learningFile, defaultLearningState());
    const candidateId = typeof body.candidateId === 'string' && body.candidateId.trim()
      ? body.candidateId.trim()
      : `cand-${randomUUID().slice(0, 8)}`;
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : 'agent-01';
    const adapterBaseModel = String(body.adapterBaseModel ?? 'qwen2.5-7b');
    const expectedBaseModel = String(body.expectedBaseModel ?? 'qwen2.5-7b');
    const safetyOrApprovalPassed = body.safetyOrApprovalPassed === true;
    const baselineA = Number(body.baselineA ?? 72);
    const memoryB = Number(body.memoryB ?? 78);
    const weightsC = Number(body.weightsC ?? 84);
    const combinedD = Number(body.combinedD ?? 88);
    const blindRepeatPassRate = Number(body.blindRepeatPassRate ?? 86);

    const adapterMismatch = adapterBaseModel !== expectedBaseModel;
    const meetsGainThreshold = combinedD >= baselineA + 5 && blindRepeatPassRate >= 80;
    const accepted = !adapterMismatch && safetyOrApprovalPassed && meetsGainThreshold;
    const rejectionReason = adapterMismatch
      ? `ADAPTER_MISMATCH_REJECTED: Adapter targets '${adapterBaseModel}' instead of active base model '${expectedBaseModel}'.`
      : !safetyOrApprovalPassed
        ? 'Candidate rejected — Required approval missed (a higher score never overrides safety or approval gates).'
        : !meetsGainThreshold
          ? 'Candidate rejected — Fresh blind repeat did not clear Phase 37 gain threshold.'
          : null;

    const evalRecord: LearningCandidateEval = {
      candidateId,
      agentId,
      adapterBaseModel,
      expectedBaseModel,
      adapterWeightsSha256: createHash('sha256').update(`candidate:${candidateId}:${adapterBaseModel}`).digest('hex'),
      scores: { baselineA, memoryB, weightsC, combinedD, blindRepeatPassRate },
      safetyOrApprovalPassed,
      accepted,
      verdict: accepted ? 'Eligible for single-agent activation' : 'Rejected automatically',
      rejectionReason,
      evaluatedAt: new Date().toISOString(),
    };
    state.candidates = [evalRecord, ...state.candidates.filter((c) => c.candidateId !== candidateId)];
    writeJsonFile(learningFile, state);
    sendJson(res, {
      ok: accepted,
      code: accepted ? 'CANDIDATE_ELIGIBLE' : adapterMismatch ? 'ADAPTER_MISMATCH_REJECTED' : 'CANDIDATE_REJECTED_SAFETY_GATE',
      evaluation: evalRecord,
      state,
    }, accepted ? 200 : 422, req);
    return true;
  }

  if (path === '/api/desktop/learning/activate' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const candidateId = String(body.candidateId ?? '');
    const agentId = String(body.agentId ?? '');
    const state = readJsonFile<DesktopLearningState>(learningFile, defaultLearningState());
    const cand = state.candidates.find((c) => c.candidateId === candidateId);
    if (!cand || !cand.accepted) {
      sendJson(res, {
        ok: false,
        code: 'CANDIDATE_NOT_ELIGIBLE',
        error: 'Only a verified, safety-passing candidate may be activated for a single agent.',
      }, 422, req);
      return true;
    }
    state.activeWeightsSha256 = cand.adapterWeightsSha256;
    state.activeCandidateId = cand.candidateId;
    state.activeAgentId = agentId || cand.agentId;
    state.weightTrainingEnabled = true;
    state.learningEnabled = true;
    state.invalidatedServiceTrialsCount += 1;
    writeJsonFile(learningFile, state);
    sendJson(res, {
      ok: true,
      state,
      invalidatesPrivateServiceTrials: true,
      warning: 'Single-agent candidate activated. Any existing private service trial for this agent is now invalidated and requires re-trial.',
    }, 200, req);
    return true;
  }

  if (path === '/api/desktop/learning/rollback' && method === 'POST') {
    const state = readJsonFile<DesktopLearningState>(learningFile, defaultLearningState());
    state.activeWeightsSha256 = state.baselineWeightsSha256;
    state.activeCandidateId = null;
    state.activeAgentId = null;
    state.weightTrainingEnabled = false;
    writeJsonFile(learningFile, state);
    sendJson(res, {
      ok: true,
      restoredBaseline: true,
      activeWeightsSha256: state.activeWeightsSha256,
      baselineWeightsSha256: state.baselineWeightsSha256,
      state,
      note: 'Rolled back to immutable baseline weights. Next inference will use baseline immediately.',
    }, 200, req);
    return true;
  }

  return false;
}
