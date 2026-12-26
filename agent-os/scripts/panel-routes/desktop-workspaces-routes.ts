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
import { mkdirSync } from 'node:fs';
import { arch, cpus, platform, totalmem } from 'node:os';
import { join } from 'node:path';
import type { PanelRouteContext } from './types.js';

import {
  binding, executeDesktop, generateLocal, isRunning, paused, stopRuns,
  readState as readJsonFile, writeState as writeJsonFile, type DesktopExecution,
} from './desktop-execution.js';

export interface DesktopWorkspacesDeps extends DesktopExecution {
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
  boundDigest?: string;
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
  preferenceIds?: string[];
  status: CanonicalTaskStatus;
  scopeLabel: string;
  revision?: string;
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

export interface DesktopLearningState {
  memoryEnabled: boolean;
  memoryItems: LearningMemoryItem[];
  exclusions: string[];
}

export interface DesktopModelSelectionState {
  mode: 'sample' | 'local' | 'provider';
  modelId: string;
  modelDigest?: string;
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

function ensureStateDir(userDataDir: string): string {
  const dir = join(userDataDir, 'desktop-workspaces');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function defaultLearningState(): DesktopLearningState {
  return {
    memoryEnabled: false,
    exclusions: ['private-work', 'keys', 'passphrases', 'receipts', 'unapproved-files'],
    memoryItems: [],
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
    || path === '/api/desktop/pause'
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
  const memoryState = () => {
    const saved = readJsonFile<DesktopLearningState>(learningFile, defaultLearningState());
    // Only explicit memory approvals survive. Weight state is owned by Forge.
    const memoryItems = saved.memoryItems.filter(m => ['preference', 'skill'].includes(m.category));
    const memoryEnabled = memoryItems.some(m => m.approved && !m.withdrawn);
    return { ...defaultLearningState(), memoryItems, memoryEnabled, learningEnabled: memoryEnabled, automaticCapture: false };
  };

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
    // No single RAM estimate fits every quantization. Only apply an explicit requirement.
    const requiredMemoryGb = typeof body.requiredMemoryGb === 'number' ? body.requiredMemoryGb : 0;
    let digest: string | undefined;
    let fallbackReason = 'Use an installed Ollama model or bind a trained agent in Forge.';
    if (backend === 'offline-sample') fallbackReason = 'Sample available offline. No inference or training has been verified.';
    else if (requiredMemoryGb > hw.usableMemoryGb) fallbackReason = 'Insufficient memory. Choose a smaller model.';
    else if (backend === 'ollama') {
      if (deps.refuseUnpaired?.()) return true;
      try {
        digest = (await generateLocal(model, 'Reply with OK.', AbortSignal.timeout(30_000))).digest;
        fallbackReason = 'Local inference verified. Training needs its own Forge evaluation.';
      } catch {
        fallbackReason = 'Could not verify the local model. Start Ollama and check the installed model name.';
      }
    }
    sendJson(res, {
      ok: true, backend, model, quantization, driver: digest ? 'verified-local-loopback' : 'unverified',
      usableMemoryGb: hw.usableMemoryGb, sharedMemoryCountedOnce: true,
      inferenceVerified: Boolean(digest), trainingVerified: false, silentCloudFallback: false, fallbackReason,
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
    let destination: string | null = null;
    if (mode === 'provider') {
      try {
        const u = new URL(String(body.egressDestination));
        if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw new Error();
        destination = u.href;
      } catch {
        sendJson(res, { ok: false, error: 'Enter the HTTPS destination without credentials or query parameters.' }, 400, req);
        return true;
      }
    }
    let modelDigest: string | undefined;
    if (mode === 'local') {
      if (deps.refuseUnpaired?.()) return true;
      try {
        if (body.backend !== 'ollama' || typeof body.modelId !== 'string') throw new Error();
        modelDigest = (await generateLocal(body.modelId.trim(), 'Reply with OK.', AbortSignal.timeout(30_000))).digest;
      } catch {
        sendJson(res, { ok: false, code: 'MODEL_UNVERIFIED', error: 'Verify an installed local Ollama model before saving. Your previous selection is unchanged.' }, 409, req);
        return true;
      }
    }
    const next: DesktopModelSelectionState = {
      modelDigest,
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
      license: typeof body.license === 'string' && body.license.trim() ? body.license.trim() : (mode === 'sample' ? 'Apache-2.0' : 'User-supplied, check license'),
      sizeGb: typeof body.sizeGb === 'number' && Number.isFinite(body.sizeGb) ? body.sizeGb : 0,
      dataLeavesDevice: mode === 'provider',
      egressDestination: destination,
      egressReviewed: mode === 'provider' ? true : false,
      silentCloudFallback: false,
      updatedAt: new Date().toISOString(),
    };
    stopRuns(stateDir);
    writeJsonFile(modelFile, next);
    sendJson(res, { ok: true, selection: next }, 200, req);
    return true;
  }

  // ── Sprint 40.0.4: My Agents & Scoped Permissions (D04) ──
  if (path === '/api/desktop/agents' && method === 'GET') {
    const items = readJsonFile<ScopedDesktopAgent[]>(agentsFile, []);
    const selected = readJsonFile(modelFile, defaultModelSelection());
    const activeGrpo = deps.grpoActiveBinding?.() ?? null;
    const pendingGrpo = deps.grpoPendingOperation?.() ?? null;
    sendJson(
      res,
      {
        ok: true,
        items,
        data: items,
        total: items.length,
        activeGrpoBinding: activeGrpo
          ? {
              checkpointId: activeGrpo.checkpointId,
              generation: activeGrpo.generation,
              modelRef: activeGrpo.modelRef ?? activeGrpo.baseModelId ?? activeGrpo.checkpointId,
              adapterDigestSha256: activeGrpo.adapterDigestSha256,
              runtimeEndpoint: activeGrpo.runtimeEndpoint,
              pendingTransition: Boolean(pendingGrpo),
            }
          : null,
        selectedLocalModel:
          selected.mode === 'local' && selected.modelDigest
            ? { modelId: selected.modelId, modelDigest: selected.modelDigest, backend: selected.backend }
            : null,
      },
      200,
      req,
    );
    return true;
  }

  const editAgent = path.match(/^\/api\/desktop\/agents\/([^/]+)$/);
  if ((path === '/api/desktop/agents' && method === 'POST') || (editAgent && method === 'PUT')) {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const purpose = typeof body.purpose === 'string' ? body.purpose.trim() : '';
    if (!name) {
      sendJson(res, { ok: false, code: 'AGENT_NAME_REQUIRED', error: 'Agent name is required.' }, 400, req);
      return true;
    }
    const items = readJsonFile<ScopedDesktopAgent[]>(agentsFile, []);
    const selected = readJsonFile(modelFile, defaultModelSelection());
    const original = editAgent ? items.find((a) => a.id === editAgent[1]) : undefined;
    if (editAgent && !original) {
      sendJson(res, { ok: false, error: 'Agent not found.' }, 404, req);
      return true;
    }

    const requestedBinding = typeof body.modelBinding === 'string' ? body.modelBinding.trim() : undefined;
    let resolvedBinding: string;
    let resolvedDigest: string | undefined;

    if (requestedBinding === undefined) {
      if (original) {
        // Ordinary edits (name, purpose, permissions) preserve the agent's existing modelBinding opt-in!
        resolvedBinding = original.modelBinding;
        resolvedDigest = original.boundDigest;
      } else {
        resolvedBinding = selected.mode === 'local' && selected.modelDigest ? selected.modelId : 'offline-guided-sample';
        resolvedDigest = selected.mode === 'local' ? selected.modelDigest : undefined;
      }
    } else if (requestedBinding === 'grpo-active') {
      const pendingGrpo = deps.grpoPendingOperation?.();
      if (pendingGrpo) {
        sendJson(
          res,
          {
            ok: false,
            code: 'GRPO_TRANSITION_PENDING',
            error: 'A GRPO adapter transition is pending reconciliation; reconcile in Learning Studio before binding agents.',
          },
          409,
          req,
        );
        return true;
      }
      const activeGrpo = deps.grpoActiveBinding?.(original?.id);
      if (!activeGrpo) {
        sendJson(
          res,
          {
            ok: false,
            code: 'GRPO_ADAPTER_NOT_ACTIVE',
            error: 'No active promoted GRPO adapter is bound to this workspace. Promote an adapter in Learning Studio first.',
          },
          409,
          req,
        );
        return true;
      }
      resolvedBinding = 'grpo-active';
      resolvedDigest = activeGrpo.adapterDigestSha256;
    } else if (requestedBinding === 'offline-guided-sample') {
      resolvedBinding = 'offline-guided-sample';
      resolvedDigest = undefined;
    } else if (requestedBinding === '' || requestedBinding === 'workspace-default') {
      resolvedBinding = selected.mode === 'local' && selected.modelDigest ? selected.modelId : 'offline-guided-sample';
      resolvedDigest = selected.mode === 'local' ? selected.modelDigest : undefined;
    } else if (selected.mode === 'local' && selected.modelDigest && requestedBinding === selected.modelId) {
      resolvedBinding = selected.modelId;
      resolvedDigest = selected.modelDigest;
    } else {
      sendJson(
        res,
        {
          ok: false,
          code: 'INVALID_MODEL_BINDING',
          error: `Unsupported or unverified modelBinding "${requestedBinding}". Choose workspace default, offline-guided-sample, an active verified local Ollama model, or grpo-active.`,
        },
        400,
        req,
      );
      return true;
    }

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
      boundDigest: resolvedDigest,
      modelBinding: resolvedBinding,
      permissions: {
        files: perms.files === 'read_workspace' || perms.files === 'write_workspace' ? perms.files : 'none',
        network: perms.network === 'local_only' || perms.network === 'approved_hosts' ? perms.network : 'off',
        spendingUsd: 0,
        learningConsent: Boolean(original?.permissions?.learningConsent), // Learning always starts OFF on newly created agents
      },
      createdAt: now,
      updatedAt: now,
    };
    if (original) {
      Object.assign(original, {
        name: agent.name,
        purpose: agent.purpose,
        permissions: agent.permissions,
        modelBinding: resolvedBinding,
        boundDigest: resolvedDigest,
        updatedAt: now,
      });
      stopRuns(stateDir, undefined, original.id);
      writeJsonFile(agentsFile, items);
      sendJson(res, { ok: true, agent: original }, 200, req);
      return true;
    }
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

  const readJobs = () => readJsonFile<DesktopCustomTask[]>(tasksFile, []).map(job => {
    // Earlier previews wrote prompt echoes without a runner revision. Preserve their input only.
    if (!job.revision && job.deliverableArtifact) {
      job.deliverableArtifact = null;
      if (job.status !== 'Cancelled') job.status = 'Blocked';
      job.refusalReason = 'Legacy preview only. Review the instructions before running a local model.';
    }
    return job;
  });
  const saveJobs = (items: DesktopCustomTask[]) => writeJsonFile(tasksFile, items);
  const reject = (code: string, error: string, status = 409) => {
    sendJson(res, { ok: false, code, error }, status, req);
    return true;
  };
  if (path === '/api/desktop/pause' && (method === 'GET' || method === 'PUT')) {
    if (method === 'PUT') {
      const body = await parseBody(req);
      if (typeof body.paused !== 'boolean') return reject('INVALID_PAUSE', 'Choose pause or resume.', 400);
      if (!body.paused && deps.refuseUnpaired?.()) return true;
      writeJsonFile(join(stateDir, 'pause.json'), { paused: body.paused });
      if (body.paused) {
        stopRuns(stateDir);
        const jobs = readJobs();
        for (const job of jobs) {
          if (job.status !== 'In progress' || job.deliverableArtifact) continue;
          job.status = 'Blocked';
          job.refusalReason = 'Paused. Resume and explicitly retry to run again.';
        }
        saveJobs(jobs);
      }
    }
    sendJson(res, { ok: true, paused: paused(stateDir) }, 200, req);
    return true;
  }

  if (path === '/api/desktop/tasks' && method === 'GET') {
    const items = readJobs();
    for (const job of items) {
      if (job.status === 'In progress' && !job.deliverableArtifact && !isRunning(stateDir, job.id)) {
        job.status = 'Blocked';
        job.refusalReason = 'Interrupted. Review before retrying.';
      }
    }
    sendJson(res, { ok: true, items, data: items, total: items.length }, 200, req);
    return true;
  }

  // Journal first. A pause, takeover or cancel must win against a late response.
  const run = (job: DesktopCustomTask) => {
    const id = job.id;
    const revision = job.revision!;
    const update = (result?: { content: string; source: string }) => {
      const items = readJobs();
      const record = items.find(t => t.id === id);
      if (!record || record.status !== 'In progress' || record.revision !== revision) return;
      const at = new Date().toISOString();
      record.updatedAt = at;
      if (result && !paused(stateDir)) {
        record.deliverableArtifact = {
          summary: 'Local draft for ' + record.title, content: result.content,
          digestSha256: createHash('sha256').update(result.content).digest('hex'),
          provenance: result.source,
        };
        record.history.push({ at, event: 'review', detail: 'Local output ready for review.' });
      } else {
        record.status = 'Blocked';
        record.refusalReason = 'No verified output. Check your local model and agent before retrying.';
      }
      saveJobs(items);
    };
    // A retry may use only the original, still-approved preferences. No service can inherit them.
    const preferences = job.preferenceIds?.length ? memoryState().memoryItems
      .filter(m => m.category === 'preference' && m.approved && !m.withdrawn && job.preferenceIds!.includes(m.id))
      .map(m => m.label) : [];
    const context = preferences.length ? 'Formatting preferences: ' + JSON.stringify(preferences) : '';
    const instruction = [context, job.title, job.prompt].filter(Boolean).join('\n');
    void executeDesktop(stateDir, deps, id, job.agentId, revision, instruction, false)
      .then(result => update(result), () => update())
      .catch(() => deps.onEvent?.('desktop:save_failed', { kind: 'job' }));
  };

  if (path === '/api/desktop/tasks' && method === 'POST') {
    const body = await parseBody(req);
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
    if (!title || !prompt) return reject('TASK_FIELDS_REQUIRED', 'Task title and prompt are required.', 400);
    if (!readJsonFile<ScopedDesktopAgent[]>(agentsFile, []).some(a => a.id === agentId)) {
      return reject('AGENT_NOT_FOUND', 'Choose an existing agent. No other agent was substituted.', 400);
    }
    if (paused(stateDir)) return reject('WORK_PAUSED', 'Resume local jobs before starting a task.');
    const active = binding(stateDir, agentId, deps);
    if (active && deps.refuseUnpaired?.()) return true;
    const now = new Date().toISOString();
    const reason = active ? null : 'Saved only. Bind this agent in Forge or select a verified local model and update this agent.';
    const preferenceIds = body.usePreferences === true ? memoryState().memoryItems
      .filter(m => m.category === 'preference' && m.approved && !m.withdrawn).map(m => m.id) : [];
    const task: DesktopCustomTask = {
      preferenceIds,
      id: 'task-' + randomUUID(), title, prompt, agentId, revision: active?.revision,
      status: active ? 'In progress' : 'Blocked', scopeLabel: 'Local text only · $0', takeoverActive: false,
      refusalReason: reason, deliverableArtifact: null, createdAt: now, updatedAt: now,
      history: [{ at: now, event: 'created', detail: reason ?? 'Local job started.' }],
    };
    saveJobs([task, ...readJobs()]);
    if (active) run(task);
    sendJson(res, { ok: true, task }, 201, req);
    return true;
  }

  const taskActionMatch = path.match(/^\/api\/desktop\/tasks\/([^/]+)\/(pause|cancel|takeover|recover|complete)$/);
  if (taskActionMatch && method === 'POST') {
    const [, id, action] = taskActionMatch;
    const items = readJobs();
    const task = items.find(t => t.id === id);
    if (!task) return reject('TASK_NOT_FOUND', 'Task not found.', 404);
    if (task.status === 'Cancelled' || task.status === 'Complete') return reject('TASK_FINAL', 'This task is closed.');
    if (task.deliverableArtifact && (action === 'pause' || action === 'takeover')) {
      return reject('TASK_READY', 'Review the existing output or cancel this task.');
    }
    if (action === 'complete') {
      if (!task.revision || !task.deliverableArtifact) return reject('NO_OUTPUT', 'Review a verified result first.');
      task.status = 'Complete';
    } else if (action === 'recover') {
      if (paused(stateDir) || isRunning(stateDir, id) || task.deliverableArtifact) return reject('TASK_BUSY', 'Review the task before retrying.');
      const active = binding(stateDir, task.agentId, deps);
      if (!active || (task.revision && active.revision !== task.revision)) {
        return reject('AGENT_CHANGED', 'Check the agent and create a new job for a changed model.');
      }
      if (deps.refuseUnpaired?.()) return true;
      task.revision = active.revision;
      task.status = 'In progress';
      task.refusalReason = null;
    } else {
      stopRuns(stateDir, id);
      task.status = action === 'cancel' ? 'Cancelled' : 'Blocked';
      task.refusalReason = action === 'takeover' ? 'You have control. The local run stopped.' : null;
    }
    task.takeoverActive = action === 'takeover';
    task.updatedAt = new Date().toISOString();
    task.history.push({ at: task.updatedAt, event: action, detail: task.status });
    saveJobs(items);
    if (action === 'recover') run(task);
    sendJson(res, { ok: true, task }, 200, req);
    return true;
  }

  const taskArtifactMatch = path.match(/^\/api\/desktop\/tasks\/([^/]+)\/artifact$/);
  if (taskArtifactMatch && method === 'GET') {
    const taskId = decodeURIComponent(taskArtifactMatch[1]);
    const items = readJobs();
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
    const state = memoryState();
    sendJson(res, { ok: true, state }, 200, req);
    return true;
  }

  if (path === '/api/desktop/learning/memory-consent' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const state = memoryState();
    const action = body.action;
    if (action !== 'approve' && action !== 'withdraw') return reject('CONSENT_REQUIRED', 'Choose approve or withdraw.', 400);
    const category = String(body.category ?? 'preference') as LearningMemoryItem['category'];
    const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : '';

    if (action === 'approve' && (EXCLUDED_LEARNING_CATEGORIES.has(category) || !['preference', 'skill'].includes(category))) {
      sendJson(res, {
        ok: false,
        code: 'LEARNING_EXCLUSION_BLOCKED',
        error: `Category '${category}' is permanently excluded from Learning Studio (private work, keys, passphrases, receipts, and unapproved files are blocked).`,
        weightsUnchanged: true,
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
      state.learningEnabled = state.memoryEnabled;
    } else {
      if (!label || label.length > 500) return reject('MEMORY_REQUIRED', 'Enter a short preference.', 400);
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
      weightsUnchanged: true,
      note: 'Remembering a preference never changes model weights.',
    }, 200, req);
    return true;
  }

  // Never promote self-reported scores, fabricate weight hashes or simulate a rollback.
  // The Forge console uses evaluated run IDs, signed decisions and the pinned generation.
  if (path.startsWith('/api/desktop/learning/') && method === 'POST') {
    return reject('FORGE_RUN_REQUIRED', 'Use a real Forge run to evaluate, promote or roll back a generation.', 422);
  }

  return false;
}
