// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Feast-aware Task DAG dispatch (Sprint 37.4.0 / AO-37D, AC1).
 *
 * Plugs `HybridFeastRouter` into the lobby coordinator's existing assignment path (R-43: no new
 * scheduler). When a Task DAG node becomes ready in a lobby that is bound to a workspace with a
 * Feast routing policy, the coordinator asks the router for a decision on the node's role:
 *
 * - `local`    → the node is assigned to an online local agent of the lobby (the Boss's chosen
 *                assignee first) or proposed to an online Workstation Bridge node (zero-secret
 *                proposal; the workstation owner approves locally — no provider key ever crosses
 *                the bridge);
 * - `frontier` → executed ONLY through `HybridFeastRouter.dispatchWithGate`, which re-checks the
 *                workspace, destination, permitted input class and remaining cost budget
 *                synchronously before the provider is invoked (zero provider calls on refusal);
 * - `paused`   → the node is held (`dag_state: 'paused'`) with the router's code — never silently
 *                re-routed.
 *
 * This module holds the lobby → workspace binding and builds the per-decision agent pool; the
 * coordinator applies decisions to tasks (store, events, outbound fan-out).
 */

import {
  redactSensitiveText,
  type LobbyAgent,
  type LobbyAgentCapabilityClaims,
  type LobbyAgentTier,
  type LobbyTask,
  type LobbyTaskCategory,
} from '@agent-os-protocol/protocol-core';
import {
  FEAST_LOBBY_FRONTIER_AGENT_DESTINATION,
  normalizeFeastWorkspaceId,
  type FeastMachineNode,
  type FeastRouteDecision,
  type HybridFeastRouter,
} from './hybrid-feast-router.js';
import type { WorkstationBridgeManager } from './workstation-bridge.js';

export const FEAST_LOBBY_AGENT_PROVIDER_ID = 'lobby-agent' as const;
export const FEAST_BRIDGE_PROVIDER_ID = 'workstation-bridge' as const;
export const FEAST_FRONTIER_DISPATCH_FAILED_CODE = 'FEAST_FRONTIER_DISPATCH_FAILED' as const;
export const FEAST_BRIDGE_PROPOSAL_REFUSED_CODE = 'FEAST_BRIDGE_PROPOSAL_REFUSED' as const;
export const FEAST_INVALID_TASK_HINT_CODE = 'FEAST_INVALID_TASK_HINT' as const;

/** Max bytes of a frontier result / local attempt kept on the task. */
export const FEAST_TASK_TEXT_CAP = 32 * 1024;
export const FEAST_LOCAL_ATTEMPT_CAP = 4 * 1024;

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Default router role for a task category (used when the Boss gives no explicit `feast_role`). */
export const FEAST_CATEGORY_ROLES: Readonly<Record<LobbyTaskCategory, string>> = {
  code_review: 'code-review',
  testing: 'test',
  implementation: 'implementation',
  bug_fix: 'implementation',
  documentation: 'documentation',
  analysis: 'research',
  deployment: 'deployment',
  general: 'general',
};

/** Default input class for a task category (checked against the data policy). */
export const FEAST_CATEGORY_INPUT_CLASSES: Readonly<Record<LobbyTaskCategory, string>> = {
  code_review: 'diff',
  testing: 'test-output',
  implementation: 'summary',
  bug_fix: 'error-log',
  documentation: 'summary',
  analysis: 'summary',
  deployment: 'summary',
  general: 'summary',
};

export interface FeastFrontierTaskRequest {
  lobbyId: string;
  taskId: string;
  workspaceId: string;
  decision: FeastRouteDecision;
  /** Redacted task prompt (title + description + files). */
  prompt: string;
  /** Redacted output of the last failed local attempt, when any. */
  localAttempt?: string;
}

export interface FeastFrontierTaskResult {
  content: string;
  /** Provider-reported usage (frontier spend is reconciled to it). */
  usage?: { inputTokens?: number; outputTokens?: number };
}

/** Output tokens a DAG frontier call may produce (the executor must honour it). */
export const FEAST_DAG_MAX_OUTPUT_TOKENS = 2048;

export type FeastFrontierTaskExecutor = (req: FeastFrontierTaskRequest) => Promise<FeastFrontierTaskResult>;

export interface FeastFrontierResultInfo extends FeastFrontierTaskRequest {
  dispatchId: string;
  /** Redacted response stored on the task. */
  response: string;
}

export interface FeastDagDispatcherOptions {
  router: HybridFeastRouter;
  /** Workspace a lobby is bound to (undefined → the lobby is not Feast-managed). */
  workspaceForLobby: (lobbyId: string) => string | undefined;
  /**
   * Live frontier teachers for a workspace. Their keys stay on this host: the executor runs here,
   * and nothing about a provider key is sent to agents or Workstation Bridge nodes.
   */
  frontierAgents?: (workspaceId: string) => Promise<readonly FeastMachineNode[]> | readonly FeastMachineNode[];
  /** Real provider call for a `frontier` decision (invoked only by `dispatchWithGate`). */
  invokeFrontier?: FeastFrontierTaskExecutor;
  /** Workstation Bridge nodes of the lobby (local workstation agents). */
  bridge?: WorkstationBridgeManager;
  /** Estimated frontier cost when the Boss gives none (USD, default 0.05). */
  defaultEstimatedCostUsd?: number;
  /** Notified after a completed frontier dispatch (e.g. to keep the artifact for distillation). */
  onFrontierResult?: (info: FeastFrontierResultInfo) => void;
  /**
   * Secret redaction applied to every prompt, local attempt and response before it leaves this
   * host or is stored (default: protocol-core `redactSensitiveText`).
   */
  redact?: (text: string) => string;
  /**
   * When the router refuses a frontier node but keeps it on a local agent (teacher role with a
   * local agent online), pause it instead (`paused_needs_review` + the refusal code). Default
   * false (the Panel keeps the router's explicit "remaining on local agent" decision); the
   * standalone Swarm lobby sets it — no silent local fallback.
   */
  pauseRefusedFrontier?: boolean;
}

export interface FeastTaskHints {
  feast_role?: unknown;
  feast_input_class?: unknown;
  feast_estimated_cost_usd?: unknown;
}

/** Strict validation of Boss-supplied routing hints. Returns an error string when invalid. */
export function validateFeastTaskHints(h: FeastTaskHints): string | null {
  if (h.feast_role !== undefined && (typeof h.feast_role !== 'string' || !SLUG_RE.test(h.feast_role))) {
    return 'feast_role must be a lowercase slug (a-z, 0-9, ".", "_", "-"; ≤ 64 chars).';
  }
  if (h.feast_input_class !== undefined && (typeof h.feast_input_class !== 'string' || !SLUG_RE.test(h.feast_input_class))) {
    return 'feast_input_class must be a lowercase slug.';
  }
  if (
    h.feast_estimated_cost_usd !== undefined &&
    (typeof h.feast_estimated_cost_usd !== 'number' || !Number.isFinite(h.feast_estimated_cost_usd) || h.feast_estimated_cost_usd < 0 || h.feast_estimated_cost_usd > 1000)
  ) {
    return 'feast_estimated_cost_usd must be a finite number between 0 and 1000.';
  }
  return null;
}

export function capText(text: string, max: number): string {
  if (Buffer.byteLength(text, 'utf8') <= max) return text;
  let out = text.slice(0, max);
  while (Buffer.byteLength(out, 'utf8') > max) out = out.slice(0, -1);
  return `${out}\n…[truncated]`;
}

export function defaultFeastRedact(text: string): string {
  return redactSensitiveText(text).text;
}

/** Redacted frontier prompt for a task (secrets scrubbed before anything leaves this host). */
export function feastTaskPrompt(task: LobbyTask, redact: (text: string) => string = defaultFeastRedact): string {
  const parts = [`Task: ${task.title}`, '', task.description ?? ''];
  if (task.files?.length) parts.push('', `Files: ${task.files.slice(0, 50).join(', ')}`);
  return capText(redact(parts.join('\n')), FEAST_TASK_TEXT_CAP);
}

const TIERS = new Set(['frontier', 'local']);
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/**
 * Strict validation of self-asserted capability claims presented at registration. Returns the
 * stored claims (marked `self_asserted: true`) or an error string. Claims are NOT verified by the
 * lobby — they are routing hints the owner chose to trust by enabling Feast routing.
 */
export function validateCapabilityClaims(raw: unknown): { ok: true; claims?: LobbyAgentCapabilityClaims } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'capability_claims must be an object.' };
  const r = raw as Record<string, unknown>;
  const unknown = Object.keys(r).filter((k) => !['tier', 'roles', 'provider', 'model'].includes(k));
  if (unknown.length) return { ok: false, error: `Unknown capability_claims field(s): ${unknown.slice(0, 5).join(', ')}.` };
  const claims: LobbyAgentCapabilityClaims = { self_asserted: true };
  if (r.tier !== undefined) {
    if (typeof r.tier !== 'string' || !TIERS.has(r.tier)) return { ok: false, error: "capability_claims.tier must be 'frontier' or 'local'." };
    claims.tier = r.tier as LobbyAgentTier;
  }
  if (r.roles !== undefined) {
    if (!Array.isArray(r.roles) || r.roles.length > 32 || r.roles.some((x) => typeof x !== 'string' || !SLUG_RE.test(x))) {
      return { ok: false, error: 'capability_claims.roles must be an array of at most 32 lowercase role slugs.' };
    }
    claims.roles = [...new Set(r.roles as string[])];
  }
  for (const k of ['provider', 'model'] as const) {
    if (r[k] === undefined) continue;
    if (typeof r[k] !== 'string' || !LABEL_RE.test(r[k] as string)) return { ok: false, error: `capability_claims.${k} must be a short label (no secrets).` };
    claims[k] = r[k] as string;
  }
  return { ok: true, claims };
}

export function isHumanParticipant(agent: Pick<LobbyAgent, 'participant_type' | 'role'> | undefined): boolean {
  return Boolean(agent && (agent.participant_type === 'human' || agent.role === 'human'));
}

export class FeastDagDispatcher {
  readonly router: HybridFeastRouter;
  private readonly opts: FeastDagDispatcherOptions;

  constructor(opts: FeastDagDispatcherOptions) {
    if (!opts?.router) throw new TypeError('FeastDagDispatcher requires a router.');
    if (typeof opts.workspaceForLobby !== 'function') throw new TypeError('FeastDagDispatcher requires workspaceForLobby.');
    const d = opts.defaultEstimatedCostUsd;
    if (d !== undefined && (typeof d !== 'number' || !Number.isFinite(d) || d < 0)) {
      throw new TypeError('defaultEstimatedCostUsd must be a finite number >= 0.');
    }
    this.router = opts.router;
    this.opts = opts;
  }

  get pauseRefusedFrontier(): boolean {
    return this.opts.pauseRefusedFrontier === true;
  }

  get canInvokeFrontier(): boolean {
    return typeof this.opts.invokeFrontier === 'function';
  }

  get bridge(): WorkstationBridgeManager | undefined {
    return this.opts.bridge;
  }

  /** Redacts secrets (never throws; falls back to the protocol-core redactor). */
  redact(text: string): string {
    try {
      return this.opts.redact ? this.opts.redact(text) : defaultFeastRedact(text);
    } catch {
      return defaultFeastRedact(text);
    }
  }

  /** Workspace of a Feast-managed lobby: bound AND with a routing policy; otherwise undefined. */
  workspaceFor(lobbyId: string): string | undefined {
    let ws: string | undefined;
    try {
      ws = this.opts.workspaceForLobby(lobbyId);
    } catch {
      return undefined;
    }
    if (typeof ws !== 'string' || !ws.trim()) return undefined;
    return this.router.hasRoutingPolicy(ws) ? ws : undefined;
  }

  /** Router inputs for a task: explicit Boss hints, else category defaults. */
  taskRouting(task: LobbyTask, hints: FeastTaskHints = {}): { role: string; inputClass: string; estimatedCostUsd: number } {
    const category: LobbyTaskCategory = task.category && task.category in FEAST_CATEGORY_ROLES ? task.category : 'general';
    const role = typeof hints.feast_role === 'string' ? hints.feast_role : task.feast?.role ?? FEAST_CATEGORY_ROLES[category];
    const inputClass =
      typeof hints.feast_input_class === 'string' ? hints.feast_input_class : task.feast?.input_class ?? FEAST_CATEGORY_INPUT_CLASSES[category];
    const estimatedCostUsd =
      typeof hints.feast_estimated_cost_usd === 'number'
        ? hints.feast_estimated_cost_usd
        : task.feast?.estimated_cost_usd ?? this.opts.defaultEstimatedCostUsd ?? 0.05;
    return { role, inputClass, estimatedCostUsd };
  }

  /**
   * The agent pool for one decision: the lobby's online non-human agents (preferred agent first,
   * an agent that just stalled last), then online Workstation Bridge nodes, then the live frontier
   * teachers (only when a frontier executor is configured). Every node is bound to `workspaceId`.
   */
  async buildPool(
    lobbyId: string,
    workspaceId: string,
    role: string,
    roster: readonly LobbyAgent[],
    opts: { preferAgentId?: string; avoidAgentId?: string } = {},
  ): Promise<FeastMachineNode[]> {
    const eligible = roster.filter(
      (a) => a.status !== 'disconnected' && !isHumanParticipant(a) && a.execution_enabled !== false,
    );
    const ordered = [
      ...eligible.filter((a) => a.agent_id === opts.preferAgentId && a.agent_id !== opts.avoidAgentId),
      ...eligible.filter((a) => a.agent_id !== opts.preferAgentId && a.agent_id !== opts.avoidAgentId),
      ...eligible.filter((a) => a.agent_id === opts.avoidAgentId),
    ];
    const pool: FeastMachineNode[] = [];
    for (const a of ordered) {
      const claims = a.capability_claims;
      const label = (a.display_name || a.agent_id).slice(0, 120);
      if (claims?.tier === 'frontier') {
        // Swarm Mode frontier teacher: spends its OWN key; the lobby only assigns the node to it.
        // Registered role claims are authoritative: a teacher that claimed other roles is not a
        // candidate for this node (no claims → legacy, treated as role-capable).
        if (claims.roles?.length && !claims.roles.includes(role)) continue;
        pool.push({
          machineId: `agent:${a.agent_id}`,
          label,
          kind: 'frontier',
          providerId: FEAST_LOBBY_FRONTIER_AGENT_DESTINATION,
          model: (claims.model || a.model || 'unspecified').slice(0, 120),
          roles: claims.roles?.length ? [...claims.roles] : [role],
          online: true,
          workspaceIds: [workspaceId],
          source: 'manual',
        });
        continue;
      }
      pool.push({
        machineId: `agent:${a.agent_id}`,
        label,
        kind: 'local',
        providerId: FEAST_LOBBY_AGENT_PROVIDER_ID,
        model: (claims?.model || a.model || a.runtime || 'local-agent').slice(0, 120),
        // Registered role claims are authoritative; an agent without claims keeps the legacy
        // behaviour (treated as role-capable) and the decision event says so.
        roles: claims?.roles?.length ? [...claims.roles] : [role],
        online: true,
        workspaceIds: [workspaceId],
        source: 'manual',
      });
    }
    const nodes = (this.opts.bridge?.listNodes(lobbyId) ?? []).filter((n) => n.online && n.local_models.length > 0);
    const avoidNode = opts.avoidAgentId?.startsWith('bridge:') ? opts.avoidAgentId.slice('bridge:'.length) : undefined;
    for (const n of [...nodes.filter((x) => x.node_id !== avoidNode), ...nodes.filter((x) => x.node_id === avoidNode)]) {
      pool.push({
        machineId: `bridge:${n.node_id}`,
        label: n.display_name,
        kind: 'local',
        providerId: FEAST_BRIDGE_PROVIDER_ID,
        model: n.local_models[0],
        roles: [role],
        online: true,
        workspaceIds: [workspaceId],
        source: 'workstation-bridge',
        hostMachineId: `bridge:${n.node_id}`,
      });
    }
    if (this.opts.invokeFrontier && this.opts.frontierAgents) {
      let frontier: readonly FeastMachineNode[] = [];
      try {
        frontier = await this.opts.frontierAgents(workspaceId);
      } catch {
        frontier = [];
      }
      const key = normalizeFeastWorkspaceId(workspaceId);
      for (const f of frontier) {
        if (f.kind !== 'frontier' || !f.online) continue;
        if (!f.workspaceIds.some((w) => normalizeFeastWorkspaceId(w) === key)) continue;
        pool.push({ ...f, roles: [...f.roles], workspaceIds: [workspaceId] });
      }
    }
    return pool;
  }

  invokeFrontier(req: FeastFrontierTaskRequest): Promise<FeastFrontierTaskResult> {
    if (!this.opts.invokeFrontier) return Promise.reject(new Error('No frontier executor is configured.'));
    return this.opts.invokeFrontier(req);
  }

  notifyFrontierResult(info: FeastFrontierResultInfo): void {
    try {
      this.opts.onFrontierResult?.(info);
    } catch {
      /* observers never break dispatch */
    }
  }
}
