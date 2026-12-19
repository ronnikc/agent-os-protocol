// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hybrid Frontier + Local "Agent Feast" Lobby Router (Phase 37 / Sprint 37.4.0 / AO-37D).
 *
 * Coordinates remote/cloud frontier teacher agents (Anthropic, OpenAI, Gemini, xAI Grok)
 * alongside local workstation student agents (Ollama, LM Studio, Unsloth, llama.cpp, Workstation
 * Bridge nodes) under an owner-defined routing policy. Tier / model selection reuses
 * `HybridModelTierRouter` (`@agent-os/providers`, R-43).
 *
 * Routing semantics (all decisions are made BEFORE any provider is invoked):
 * - Invalid task input (non-finite or negative `estimatedCostUsd`, non-integer retries, …) is
 *   refused with `paused` + `FEAST_INVALID_TASK` and zero provider calls.
 * - `localPrimaryRoles` NEVER auto-escalate. Below `escalateAfterRetries` they run on a
 *   role-capable local agent; at or beyond it they pause with `FEAST_PAUSED_NEEDS_REVIEW`
 *   (`paused_needs_review`). To let such a role use a frontier teacher, the owner moves it to
 *   `frontierTeacherRoles` in the routing policy (an explicit, reviewable policy change).
 * - `frontierTeacherRoles` go to a frontier teacher when every gate passes; otherwise they stay
 *   on a role-capable local agent, or pause when none is online.
 * - Any other role runs locally until `escalateAfterRetries` stalls, then escalates through the
 *   same gates; a refused escalation pauses (it never silently keeps retrying locally).
 * - No role-capable local agent online → pause (`FEAST_NO_LOCAL_CAPACITY`); absence of local
 *   capacity is never a reason to escalate.
 * - Frontier gates (fail closed, in order): `allowFrontierReview`; the data policy
 *   (`dataPolicyId`: `local-only` forbids frontier; `redacted-frontier` restricts input classes
 *   and requires redaction); permitted input classes; the cost policy (`costPolicyId`: per-task
 *   and per-day caps) and the remaining workspace budget; then a frontier agent that is online,
 *   bound to the workspace AND in `permittedDestinations` (a named preferred provider that is
 *   not permitted is refused, never substituted).
 * - Agents (machines) are bound to workspaces; an agent not bound to the task's workspace is
 *   never selected.
 * - Operational review, training reuse and export permissions are resolved independently.
 * - `dispatchWithGate` invokes the frontier handler ONLY for a `frontier` decision, debits the
 *   budget before the call, and records a dispatch ledger entry (the lineage record later used to
 *   verify distillation pairs).
 */

import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { HybridModelTierRouter, type HybridLocalProviderId } from '@agent-os/providers';

export const FEAST_DESTINATION_DENIED_CODE = 'FEAST_DESTINATION_DENIED' as const;
export const FEAST_WORKSPACE_MISMATCH_CODE = 'FEAST_WORKSPACE_MISMATCH' as const;
export const FEAST_INPUT_CLASS_DENIED_CODE = 'FEAST_INPUT_CLASS_DENIED' as const;
export const FEAST_BUDGET_EXHAUSTED_CODE = 'FEAST_BUDGET_EXHAUSTED' as const;
export const FEAST_FRONTIER_DISABLED_CODE = 'FEAST_FRONTIER_DISABLED' as const;
export const FEAST_INVALID_TASK_CODE = 'FEAST_INVALID_TASK' as const;
export const FEAST_PAUSED_NEEDS_REVIEW_CODE = 'FEAST_PAUSED_NEEDS_REVIEW' as const;
export const FEAST_NO_LOCAL_CAPACITY_CODE = 'FEAST_NO_LOCAL_CAPACITY' as const;
export const FEAST_DATA_POLICY_DENIED_CODE = 'FEAST_DATA_POLICY_DENIED' as const;
export const FEAST_COST_POLICY_DENIED_CODE = 'FEAST_COST_POLICY_DENIED' as const;
export const FEAST_POLICY_INVALID_CODE = 'FEAST_POLICY_INVALID' as const;

/** Frontier destinations a routing policy may permit. */
export const FEAST_FRONTIER_PROVIDER_IDS = [
  'anthropic-compatible',
  'openai-compatible',
  'gemini-compatible',
  'xai-compatible',
] as const;
export type FeastFrontierProviderId = (typeof FEAST_FRONTIER_PROVIDER_IDS)[number];

export function isFeastFrontierProviderId(id: unknown): id is FeastFrontierProviderId {
  return typeof id === 'string' && (FEAST_FRONTIER_PROVIDER_IDS as readonly string[]).includes(id);
}

/**
 * Swarm Mode frontier destination: a connected lobby agent that CLAIMS the frontier tier and
 * spends its own provider key. The lobby never calls a provider for it — the node is assigned.
 */
export const FEAST_LOBBY_FRONTIER_AGENT_DESTINATION = 'lobby-frontier-agent' as const;

/** A destination a routing policy may permit: a host-keyed frontier provider or frontier-tier lobby agents. */
export function isFeastDestinationId(id: unknown): boolean {
  return isFeastFrontierProviderId(id) || id === FEAST_LOBBY_FRONTIER_AGENT_DESTINATION;
}

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
const ROLE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const INPUT_CLASS_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export class FeastPolicyError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
    this.name = 'FeastPolicyError';
  }
}

/** Normalised workspace key (resolved path; case-folded on Windows). */
export function normalizeFeastWorkspaceId(workspaceId: string): string {
  const resolved = resolve(String(workspaceId));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// ── Data & cost policy registries ───────────────────────────────────────────

export interface FeastDataPolicy {
  id: string;
  label: string;
  /** False → frontier dispatch is forbidden entirely. */
  allowFrontier: boolean;
  /** Prompts must be redacted (secrets scrubbed) before they leave the machine. */
  redactionRequired: boolean;
  /** When set, only these input classes may be sent to a frontier provider. */
  frontierInputClasses: string[] | null;
  /** Upper bound for training reuse of teacher output (the policy flag must ALSO allow it). */
  allowTrainingReuse: boolean;
  /** Upper bound for dataset export of teacher output (the policy flag must ALSO allow it). */
  allowExport: boolean;
}

export interface FeastCostPolicy {
  id: string;
  label: string;
  /** Maximum estimated cost of a single frontier request (USD). */
  perTaskCapUsd: number;
  /** Maximum frontier spend per workspace per UTC day (USD). */
  perDayCapUsd: number;
}

export const FEAST_DEFAULT_DATA_POLICIES: readonly FeastDataPolicy[] = [
  {
    id: 'local-only',
    label: 'Local only — nothing leaves this machine',
    allowFrontier: false,
    redactionRequired: true,
    frontierInputClasses: [],
    allowTrainingReuse: false,
    allowExport: false,
  },
  {
    id: 'redacted-frontier',
    label: 'Redacted summaries, diffs and test output may go to permitted frontier teachers',
    allowFrontier: true,
    redactionRequired: true,
    frontierInputClasses: ['summary', 'diff', 'test-output', 'error-log'],
    allowTrainingReuse: true,
    allowExport: false,
  },
  {
    id: 'standard-frontier',
    label: 'Any permitted input class may go to permitted frontier teachers (secrets always redacted)',
    allowFrontier: true,
    redactionRequired: true,
    frontierInputClasses: null,
    allowTrainingReuse: true,
    allowExport: true,
  },
];

export const FEAST_DEFAULT_COST_POLICIES: readonly FeastCostPolicy[] = [
  { id: 'owner-cap-default', label: 'Owner default: $0.50 per task, $5 per day', perTaskCapUsd: 0.5, perDayCapUsd: 5 },
  { id: 'frugal', label: 'Frugal: $0.10 per task, $1 per day', perTaskCapUsd: 0.1, perDayCapUsd: 1 },
  { id: 'no-frontier-spend', label: 'No frontier spend', perTaskCapUsd: 0, perDayCapUsd: 0 },
];

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(id);
}

/** Registry of named data-classification and cost policies (clear defaults, owner-extensible). */
export class FeastPolicyRegistry {
  private readonly data = new Map<string, FeastDataPolicy>();
  private readonly cost = new Map<string, FeastCostPolicy>();

  constructor(opts: { dataPolicies?: readonly FeastDataPolicy[]; costPolicies?: readonly FeastCostPolicy[] } = {}) {
    for (const p of opts.dataPolicies ?? FEAST_DEFAULT_DATA_POLICIES) this.registerDataPolicy(p);
    for (const p of opts.costPolicies ?? FEAST_DEFAULT_COST_POLICIES) this.registerCostPolicy(p);
  }

  registerDataPolicy(p: FeastDataPolicy): void {
    if (!validId(p?.id)) throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'Data policy id must be a lowercase slug.');
    for (const k of ['allowFrontier', 'redactionRequired', 'allowTrainingReuse', 'allowExport'] as const) {
      if (typeof p[k] !== 'boolean') throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, `Data policy ${k} must be a boolean.`);
    }
    if (p.frontierInputClasses !== null && (!Array.isArray(p.frontierInputClasses) || p.frontierInputClasses.some((c) => !INPUT_CLASS_RE.test(c)))) {
      throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'Data policy frontierInputClasses must be null or an array of slugs.');
    }
    this.data.set(p.id, {
      ...p,
      label: String(p.label ?? p.id).slice(0, 200),
      frontierInputClasses: p.frontierInputClasses === null ? null : [...p.frontierInputClasses],
    });
  }

  registerCostPolicy(p: FeastCostPolicy): void {
    if (!validId(p?.id)) throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'Cost policy id must be a lowercase slug.');
    for (const k of ['perTaskCapUsd', 'perDayCapUsd'] as const) {
      if (typeof p[k] !== 'number' || !Number.isFinite(p[k]) || p[k] < 0) {
        throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, `Cost policy ${k} must be a finite number >= 0.`);
      }
    }
    this.cost.set(p.id, { ...p, label: String(p.label ?? p.id).slice(0, 200) });
  }

  getDataPolicy(id: string): FeastDataPolicy | undefined {
    const p = this.data.get(id);
    return p ? { ...p, frontierInputClasses: p.frontierInputClasses === null ? null : [...p.frontierInputClasses] } : undefined;
  }

  getCostPolicy(id: string): FeastCostPolicy | undefined {
    const p = this.cost.get(id);
    return p ? { ...p } : undefined;
  }

  listDataPolicies(): FeastDataPolicy[] {
    return [...this.data.keys()].map((id) => this.getDataPolicy(id)!);
  }

  listCostPolicies(): FeastCostPolicy[] {
    return [...this.cost.keys()].map((id) => this.getCostPolicy(id)!);
  }
}

// ── Model pricing (server-side cost floor) ─────────────────────────────────

/** USD per 1M tokens. */
export interface FeastModelPrice {
  inputPerMTokUsd: number;
  outputPerMTokUsd: number;
}

/**
 * Price used for any frontier model without an owner-configured price: deliberately conservative
 * (top-tier frontier list prices), so an unknown model can never be under-reserved. Owners set
 * real prices with `AGENT_OS_FEAST_MODEL_PRICING` (JSON `{ "<provider>/<model>" | "<provider>/*":
 * { inputPerMTokUsd, outputPerMTokUsd } }`).
 */
export const FEAST_CONSERVATIVE_MODEL_PRICE: Readonly<FeastModelPrice> = Object.freeze({ inputPerMTokUsd: 15, outputPerMTokUsd: 75 });
/** Prompt-token assumption when a caller gives none. */
export const FEAST_DEFAULT_PROMPT_TOKENS = 2000;
/** Output-token reservation when a caller gives none (matches the Panel's frontier `maxOutputTokens`). */
export const FEAST_DEFAULT_MAX_OUTPUT_TOKENS = 2048;
export const FEAST_PRICING_ENV = 'AGENT_OS_FEAST_MODEL_PRICING';

function validPrice(p: unknown): p is FeastModelPrice {
  if (!p || typeof p !== 'object') return false;
  const r = p as Record<string, unknown>;
  return ['inputPerMTokUsd', 'outputPerMTokUsd'].every((k) => typeof r[k] === 'number' && Number.isFinite(r[k] as number) && (r[k] as number) >= 0 && (r[k] as number) <= 10_000);
}

/** Conservative token estimate for text (UTF-8 bytes / 3, rounded up). */
export function feastEstimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(String(text ?? ''), 'utf8') / 3);
}

export class FeastModelPricing {
  private readonly prices = new Map<string, FeastModelPrice>();

  constructor(entries: Record<string, FeastModelPrice> = {}, readonly fallback: FeastModelPrice = FEAST_CONSERVATIVE_MODEL_PRICE) {
    if (!validPrice(fallback)) throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'Invalid fallback model price.');
    for (const [k, v] of Object.entries(entries)) this.set(k, v);
  }

  /** `key` is `<provider>/<model>` or `<provider>/*`. */
  set(key: string, price: FeastModelPrice): void {
    const k = String(key).trim();
    const slash = k.indexOf('/');
    if (slash <= 0 || slash === k.length - 1) throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, `Pricing key '${k.slice(0, 80)}' must be <provider>/<model> or <provider>/*.`);
    if (!validPrice(price)) throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, `Invalid price for '${k.slice(0, 80)}'.`);
    this.prices.set(k.slice(0, slash).toLowerCase() + k.slice(slash), { inputPerMTokUsd: price.inputPerMTokUsd, outputPerMTokUsd: price.outputPerMTokUsd });
  }

  resolve(providerId: string, model: string): { price: FeastModelPrice; source: 'configured' | 'conservative-default' } {
    const p = providerId.toLowerCase();
    const hit = this.prices.get(`${p}/${model}`) ?? this.prices.get(`${p}/*`);
    return hit ? { price: { ...hit }, source: 'configured' } : { price: { ...this.fallback }, source: 'conservative-default' };
  }

  cost(providerId: string, model: string, inputTokens: number, outputTokens: number): number {
    const { price } = this.resolve(providerId, model);
    const usd = (Math.max(0, inputTokens) * price.inputPerMTokUsd + Math.max(0, outputTokens) * price.outputPerMTokUsd) / 1_000_000;
    return Number(usd.toFixed(6));
  }

  /** Reads `AGENT_OS_FEAST_MODEL_PRICING`; malformed JSON / entries are ignored with a warning. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env, warn: (m: string) => void = (m) => console.warn(`[feast-pricing] ${m}`)): FeastModelPricing {
    const pricing = new FeastModelPricing();
    const raw = env[FEAST_PRICING_ENV]?.trim();
    if (!raw) return pricing;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      warn(`${FEAST_PRICING_ENV} is not valid JSON; using the conservative default price for every model.`);
      return pricing;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      warn(`${FEAST_PRICING_ENV} must be a JSON object; using the conservative default price.`);
      return pricing;
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      try {
        pricing.set(k, v as FeastModelPrice);
      } catch (err) {
        warn(err instanceof Error ? err.message : String(err));
      }
    }
    return pricing;
  }
}

/** Token usage a provider reported for one call. */
export interface FeastUsage {
  inputTokens?: number;
  outputTokens?: number;
}

// ── Types ───────────────────────────────────────────────────────────────────

export interface FeastMachineNode {
  machineId: string;
  label: string;
  kind: 'local' | 'frontier';
  providerId: string;
  model: string;
  roles: string[];
  online: boolean;
  /** Workspaces this agent may serve (normalised by the router). Unbound agents are never selected. */
  workspaceIds: string[];
  /** Where the node came from (informational). */
  source?: 'this-machine' | 'workstation-bridge' | 'frontier-provider' | 'manual';
  /** Physical machine hosting this agent (topology grouping). */
  hostMachineId?: string;
}

export interface FeastRoutingPolicy {
  workspaceId: string;
  localPrimaryRoles: string[];
  frontierTeacherRoles: string[];
  escalateAfterRetries: number;
  permittedDestinations: string[];
  permittedInputClasses?: string[];
  dataPolicyId: string;
  costPolicyId: string;
  remainingBudgetUsd: number;
  /** Operational frontier review allowed (separate from training/export!). */
  allowFrontierReview: boolean;
  /** Training reuse permission for frontier teacher outputs (independent!). */
  allowFrontierTrainingReuse: boolean;
  /** Export permission for frontier teacher outputs (independent!). */
  allowFrontierExport: boolean;
  /** Owner-selected model per frontier destination (e.g. `{ 'xai-compatible': 'grok-4' }`). */
  frontierModels?: Record<string, string>;
}

export interface FeastRouteTaskInput {
  workspaceId: string;
  role: string;
  retriesSoFar: number;
  inputClass: string;
  estimatedCostUsd: number;
  preferredFrontierProvider?: string;
  /**
   * Owner-picked model for `preferredFrontierProvider` (e.g. a Grok model from the xAI picker).
   * Requires `preferredFrontierProvider`; overrides the policy's `frontierModels` entry.
   */
  frontierModel?: string;
  /** Prompt tokens of the frontier request (default `FEAST_DEFAULT_PROMPT_TOKENS`). */
  promptTokens?: number;
  /** Output tokens the frontier request may produce (default `FEAST_DEFAULT_MAX_OUTPUT_TOKENS`). */
  maxOutputTokens?: number;
}

export type FeastRouteAction = 'local' | 'frontier' | 'paused';

/**
 * Per-call routing options. `machines` routes among an explicit agent set (e.g. a lobby's live
 * roster + bridge nodes + frontier teachers) instead of the router's registered agents, so a
 * caller never has to swap the shared agent registry. Policies, budgets, day spend and the
 * dispatch ledger stay shared.
 */
export interface FeastRouteOptions {
  machines?: readonly FeastMachineNode[];
}

/** Snapshot of the per-workspace UTC-day frontier spend (persisted by the Panel). */
export interface FeastDaySpendRecord {
  day: string;
  spentUsd: number;
}

export interface FeastRouteDecision {
  action: FeastRouteAction;
  /** `paused_needs_review` when a local-primary role exceeded its retry threshold. */
  status?: 'paused_needs_review';
  frontierCalled: boolean;
  selectedMachineId?: string;
  providerId?: string;
  model?: string;
  tier?: string;
  code?: string;
  reason: string;
  /** Prompts must be redacted before a frontier call (from the data policy). */
  redactionRequired?: boolean;
  /** Resolved independently from operational review. */
  trainingReusePermitted: boolean;
  /** Resolved independently from operational review and training reuse. */
  exportPermitted: boolean;
  /** Set by `dispatchWithGate` when a provider handler ran. */
  dispatchId?: string;
  /**
   * Frontier reservation: max(caller estimate, server floor = model price × (prompt tokens +
   * max output tokens)). This is what the gate checks against the caps / budget and debits.
   */
  reservedCostUsd?: number;
  /** Where the floor price came from (`conservative-default` when the model has no configured price). */
  pricingSource?: 'configured' | 'conservative-default';
}

export interface FeastDispatchRecord {
  dispatchId: string;
  workspaceId: string;
  role: string;
  action: 'local' | 'frontier';
  providerId: string;
  model: string;
  machineId: string;
  status: 'running' | 'completed' | 'failed';
  estimatedCostUsd: number;
  /** Amount debited before the call (frontier only). */
  reservedCostUsd?: number;
  /** Final cost: priced from the provider's reported usage, else the reservation. */
  actualCostUsd?: number;
  costBasis?: 'reported-usage' | 'reserved-estimate';
  usage?: FeastUsage;
  startedAt: string;
  finishedAt?: string;
  promptSha256?: string;
  responseSha256?: string;
  localAttemptSha256?: string;
  error?: string;
  /** Assigned to a frontier-tier lobby agent that spends its own key (Swarm Mode). */
  remote?: boolean;
  /** Cost the remote agent itself reported (self-asserted). */
  reportedCostUsd?: number;
  /** Settled cost above the cost policy's per-task cap. */
  capExceeded?: boolean;
}

export interface FeastDispatchLineage {
  promptSha256: string;
  responseSha256: string;
  localAttemptSha256?: string;
}

export function feastSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function cloneNode(n: FeastMachineNode): FeastMachineNode {
  return { ...n, roles: [...n.roles], workspaceIds: [...n.workspaceIds] };
}

function clonePolicy(p: FeastRoutingPolicy): FeastRoutingPolicy {
  return structuredClone(p);
}

function stringArray(v: unknown, name: string, re: RegExp): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, `${name} must be an array of strings.`);
  }
  const out = [...new Set((v as string[]).map((x) => x.trim()).filter(Boolean))];
  for (const x of out) if (!re.test(x)) throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, `${name} entry '${x.slice(0, 40)}' is not a valid slug.`);
  return out;
}

const MAX_LEDGER = 1000;
/** Persisted dispatch-ledger bounds (Panel `feast-state.json` / lobby Feast state file). */
export const FEAST_LEDGER_PERSIST_MAX = 500;
export const FEAST_LEDGER_PERSIST_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export class HybridFeastRouter {
  private readonly machines = new Map<string, FeastMachineNode>();
  private readonly policies = new Map<string, FeastRoutingPolicy>();
  private readonly daySpend = new Map<string, { day: string; spentUsd: number }>();
  private readonly ledger = new Map<string, FeastDispatchRecord>();
  readonly policyRegistry: FeastPolicyRegistry;
  readonly pricing: FeastModelPricing;
  private readonly now: () => number;
  private readonly stateListeners = new Set<() => void>();

  constructor(opts: { policyRegistry?: FeastPolicyRegistry; pricing?: FeastModelPricing; now?: () => number } = {}) {
    this.policyRegistry = opts.policyRegistry ?? new FeastPolicyRegistry();
    this.pricing = opts.pricing ?? new FeastModelPricing();
    this.now = opts.now ?? Date.now;
  }

  registerMachine(node: FeastMachineNode): void {
    if (!node || typeof node.machineId !== 'string' || !node.machineId.trim()) throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'machineId is required.');
    if (node.kind !== 'local' && node.kind !== 'frontier') throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'kind must be local or frontier.');
    if (node.kind === 'frontier' && !isFeastDestinationId(node.providerId)) {
      throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, `Unknown frontier provider '${String(node.providerId)}'.`);
    }
    if (typeof node.providerId !== 'string' || !node.providerId.trim()) throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'providerId is required.');
    if (typeof node.online !== 'boolean') throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'online must be a boolean.');
    if (!Array.isArray(node.workspaceIds) || node.workspaceIds.some((w) => typeof w !== 'string' || !w.trim())) {
      throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'workspaceIds must be an array of workspace ids.');
    }
    this.machines.set(node.machineId, {
      ...cloneNode(node),
      roles: [...new Set(node.roles.map((r) => String(r).trim()).filter(Boolean))],
      workspaceIds: [...new Set(node.workspaceIds.map(normalizeFeastWorkspaceId))],
    });
  }

  /** Atomically replaces the registered agents (used by the live topology refresh). */
  replaceMachines(nodes: readonly FeastMachineNode[]): void {
    const staged = new HybridFeastRouter({ policyRegistry: this.policyRegistry, pricing: this.pricing });
    for (const n of nodes) staged.registerMachine(n);
    this.machines.clear();
    for (const n of staged.machines.values()) this.machines.set(n.machineId, n);
  }

  removeMachine(machineId: string): boolean {
    return this.machines.delete(machineId);
  }

  /**
   * Subscribes to persistent-state changes (a routing policy was saved, or a frontier dispatch
   * debited the budget / day spend). Listeners never break routing.
   */
  onStateChange(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  private notifyState(): void {
    for (const l of this.stateListeners) {
      try {
        l();
      } catch {
        /* persistence errors never break routing */
      }
    }
  }

  /** Per-workspace frontier spend of the current records (for persistence). */
  exportDaySpend(): Record<string, FeastDaySpendRecord> {
    const out: Record<string, FeastDaySpendRecord> = {};
    for (const [k, v] of this.daySpend) out[k] = { ...v };
    return out;
  }

  /** Restores a persisted day-spend record (ignored when malformed or from another UTC day). */
  restoreDaySpend(workspaceId: string, rec: FeastDaySpendRecord): boolean {
    if (!rec || typeof rec.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(rec.day)) return false;
    if (typeof rec.spentUsd !== 'number' || !Number.isFinite(rec.spentUsd) || rec.spentUsd < 0) return false;
    if (rec.day !== utcDay(this.now())) return false;
    this.daySpend.set(normalizeFeastWorkspaceId(workspaceId), { day: rec.day, spentUsd: rec.spentUsd });
    return true;
  }

  /** Validated, normalised agent pool for one routing call (registered agents by default). */
  private pool(opts?: FeastRouteOptions): FeastMachineNode[] {
    if (!opts?.machines) return [...this.machines.values()];
    const staged = new HybridFeastRouter({ policyRegistry: this.policyRegistry });
    for (const n of opts.machines) staged.registerMachine(n);
    return [...staged.machines.values()];
  }

  setRoutingPolicy(policy: FeastRoutingPolicy): FeastRoutingPolicy {
    if (!policy || typeof policy !== 'object') throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'policy is required.');
    if (typeof policy.workspaceId !== 'string' || !policy.workspaceId.trim()) {
      throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'workspaceId is required.');
    }
    if (!Number.isInteger(policy.escalateAfterRetries) || policy.escalateAfterRetries < 0 || policy.escalateAfterRetries > 100) {
      throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'escalateAfterRetries must be an integer between 0 and 100.');
    }
    if (typeof policy.remainingBudgetUsd !== 'number' || !Number.isFinite(policy.remainingBudgetUsd) || policy.remainingBudgetUsd < 0) {
      throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'remainingBudgetUsd must be a non-negative finite number.');
    }
    for (const k of ['allowFrontierReview', 'allowFrontierTrainingReuse', 'allowFrontierExport'] as const) {
      if (typeof policy[k] !== 'boolean') throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, `${k} must be a boolean.`);
    }
    const localPrimaryRoles = stringArray(policy.localPrimaryRoles, 'localPrimaryRoles', ROLE_RE);
    const frontierTeacherRoles = stringArray(policy.frontierTeacherRoles, 'frontierTeacherRoles', ROLE_RE);
    const overlap = localPrimaryRoles.filter((r) => frontierTeacherRoles.includes(r));
    if (overlap.length) {
      throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, `Roles cannot be both local-primary and frontier-teacher: ${overlap.join(', ')}.`);
    }
    const permittedDestinations = stringArray(
      (policy.permittedDestinations ?? []).map((d) => (typeof d === 'string' ? d.toLowerCase() : d)),
      'permittedDestinations',
      /^[a-z0-9-]+$/,
    );
    const unknownDest = permittedDestinations.filter((d) => !isFeastDestinationId(d));
    if (unknownDest.length) {
      throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, `Unknown frontier destination(s): ${unknownDest.join(', ')}.`);
    }
    const permittedInputClasses =
      policy.permittedInputClasses === undefined ? undefined : stringArray(policy.permittedInputClasses, 'permittedInputClasses', INPUT_CLASS_RE);
    if (!this.policyRegistry.getDataPolicy(policy.dataPolicyId)) {
      throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, `Unknown dataPolicyId '${String(policy.dataPolicyId)}'.`);
    }
    if (!this.policyRegistry.getCostPolicy(policy.costPolicyId)) {
      throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, `Unknown costPolicyId '${String(policy.costPolicyId)}'.`);
    }
    let frontierModels: Record<string, string> | undefined;
    if (policy.frontierModels !== undefined) {
      if (!policy.frontierModels || typeof policy.frontierModels !== 'object' || Array.isArray(policy.frontierModels)) {
        throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'frontierModels must be an object of provider → model.');
      }
      frontierModels = {};
      for (const [provider, model] of Object.entries(policy.frontierModels)) {
        if (!isFeastFrontierProviderId(provider)) throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, `frontierModels: unknown provider '${provider}'.`);
        if (typeof model !== 'string' || !MODEL_ID_RE.test(model)) throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, `frontierModels: invalid model for '${provider}'.`);
        frontierModels[provider] = model;
      }
    }
    const stored: FeastRoutingPolicy = {
      workspaceId: resolve(policy.workspaceId),
      localPrimaryRoles,
      frontierTeacherRoles,
      escalateAfterRetries: policy.escalateAfterRetries,
      permittedDestinations,
      ...(permittedInputClasses ? { permittedInputClasses } : {}),
      dataPolicyId: policy.dataPolicyId,
      costPolicyId: policy.costPolicyId,
      remainingBudgetUsd: policy.remainingBudgetUsd,
      allowFrontierReview: policy.allowFrontierReview,
      allowFrontierTrainingReuse: policy.allowFrontierTrainingReuse,
      allowFrontierExport: policy.allowFrontierExport,
      ...(frontierModels ? { frontierModels } : {}),
    };
    this.policies.set(normalizeFeastWorkspaceId(stored.workspaceId), stored);
    this.notifyState();
    return clonePolicy(stored);
  }

  /** Deep copy — mutating the result never changes the stored policy. */
  getRoutingPolicy(workspaceId: string): FeastRoutingPolicy | undefined {
    const p = this.policies.get(normalizeFeastWorkspaceId(workspaceId));
    return p ? clonePolicy(p) : undefined;
  }

  hasRoutingPolicy(workspaceId: string): boolean {
    return this.policies.has(normalizeFeastWorkspaceId(workspaceId));
  }

  /** Removes a workspace's routing policy (opt-out). Returns true when one existed. */
  removeRoutingPolicy(workspaceId: string): boolean {
    const key = normalizeFeastWorkspaceId(workspaceId);
    const had = this.policies.delete(key);
    this.daySpend.delete(key);
    if (had) this.notifyState();
    return had;
  }

  /** Frontier spend recorded today (UTC) for the workspace. */
  getDaySpendUsd(workspaceId: string): number {
    const rec = this.daySpend.get(normalizeFeastWorkspaceId(workspaceId));
    return rec && rec.day === utcDay(this.now()) ? rec.spentUsd : 0;
  }

  getTopology(workspaceId?: string): { machines: FeastMachineNode[]; frontierAgents: FeastMachineNode[]; localAgents: FeastMachineNode[] } {
    const key = workspaceId ? normalizeFeastWorkspaceId(workspaceId) : null;
    const all = [...this.machines.values()].filter((m) => !key || m.workspaceIds.includes(key)).map(cloneNode);
    return {
      machines: all,
      frontierAgents: all.filter((m) => m.kind === 'frontier'),
      localAgents: all.filter((m) => m.kind === 'local'),
    };
  }

  getDispatchRecord(dispatchId: string): FeastDispatchRecord | undefined {
    const r = this.ledger.get(dispatchId);
    return r ? { ...r } : undefined;
  }

  listDispatchRecords(workspaceId: string): FeastDispatchRecord[] {
    const key = normalizeFeastWorkspaceId(workspaceId);
    return [...this.ledger.values()].filter((r) => normalizeFeastWorkspaceId(r.workspaceId) === key).map((r) => ({ ...r }));
  }

  private pickLocal(wsKey: string, role: string, pool: readonly FeastMachineNode[]): FeastMachineNode | undefined {
    return pool.find(
      (m) => m.kind === 'local' && m.online && m.workspaceIds.includes(wsKey) && m.roles.includes(role),
    );
  }

  private frontierCandidates(wsKey: string, role: string, policy: FeastRoutingPolicy, pool: readonly FeastMachineNode[]): FeastMachineNode[] {
    const permitted = pool.filter(
      (m) =>
        m.kind === 'frontier' &&
        m.online &&
        m.workspaceIds.includes(wsKey) &&
        policy.permittedDestinations.includes(m.providerId.toLowerCase()),
    );
    // Role-capable teachers first, then any other permitted teacher (stable order).
    return [...permitted.filter((m) => m.roles.includes(role)), ...permitted.filter((m) => !m.roles.includes(role))];
  }

  /**
   * Decides where to route a task without calling any provider. Every frontier check fails closed
   * before dispatch (returning `local` or `paused` with `frontierCalled: false`).
   */
  routeTask(input: FeastRouteTaskInput, opts: FeastRouteOptions = {}): FeastRouteDecision {
    const base = { frontierCalled: false, trainingReusePermitted: false, exportPermitted: false } as const;
    const paused = (code: string, reason: string, extra: Partial<FeastRouteDecision> = {}): FeastRouteDecision => ({
      ...base,
      action: 'paused',
      code,
      reason,
      ...extra,
    });

    // 1. Input validation (fail closed, zero provider calls).
    if (!input || typeof input !== 'object') return paused(FEAST_INVALID_TASK_CODE, 'Task input is required.');
    if (typeof input.workspaceId !== 'string' || !input.workspaceId.trim()) return paused(FEAST_INVALID_TASK_CODE, 'workspaceId is required.');
    if (typeof input.role !== 'string' || !ROLE_RE.test(input.role)) return paused(FEAST_INVALID_TASK_CODE, 'role must be a lowercase slug.');
    if (typeof input.inputClass !== 'string' || !INPUT_CLASS_RE.test(input.inputClass)) return paused(FEAST_INVALID_TASK_CODE, 'inputClass must be a lowercase slug.');
    if (!Number.isInteger(input.retriesSoFar) || input.retriesSoFar < 0) return paused(FEAST_INVALID_TASK_CODE, 'retriesSoFar must be a non-negative integer.');
    if (typeof input.estimatedCostUsd !== 'number' || !Number.isFinite(input.estimatedCostUsd) || input.estimatedCostUsd < 0) {
      return paused(FEAST_INVALID_TASK_CODE, 'estimatedCostUsd must be a finite number >= 0.');
    }
    if (input.preferredFrontierProvider !== undefined && typeof input.preferredFrontierProvider !== 'string') {
      return paused(FEAST_INVALID_TASK_CODE, 'preferredFrontierProvider must be a string.');
    }
    for (const k of ['promptTokens', 'maxOutputTokens'] as const) {
      const v = input[k];
      if (v !== undefined && (!Number.isInteger(v) || v < 0 || v > 2_000_000)) return paused(FEAST_INVALID_TASK_CODE, `${k} must be an integer between 0 and 2000000.`);
    }
    if (input.frontierModel !== undefined) {
      if (typeof input.frontierModel !== 'string' || !MODEL_ID_RE.test(input.frontierModel)) {
        return paused(FEAST_INVALID_TASK_CODE, 'frontierModel must be a valid model id.');
      }
      if (!input.preferredFrontierProvider?.trim()) {
        return paused(FEAST_INVALID_TASK_CODE, 'frontierModel requires preferredFrontierProvider.');
      }
    }

    const wsKey = normalizeFeastWorkspaceId(input.workspaceId);
    const pool = this.pool(opts);
    const local = this.pickLocal(wsKey, input.role, pool);
    const toLocal = (reason: string, code?: string): FeastRouteDecision => {
      const tier = HybridModelTierRouter.selectTier({
        complexity: 'low',
        retryCount: input.retriesSoFar,
        localModelsAvailable: [{ provider: local!.providerId as HybridLocalProviderId, model: local!.model }],
        cloudProvidersAvailable: [],
      });
      return {
        ...base,
        action: 'local',
        selectedMachineId: local!.machineId,
        providerId: local!.providerId,
        model: tier.model,
        tier: tier.tier,
        reason,
        ...(code ? { code } : {}),
      };
    };

    const policy = this.policies.get(wsKey);
    if (!policy) {
      return local
        ? toLocal('No routing policy configured for workspace; staying local.', FEAST_WORKSPACE_MISMATCH_CODE)
        : paused(FEAST_WORKSPACE_MISMATCH_CODE, 'No routing policy configured for workspace and no role-capable local agent online.');
    }

    const isLocalPrimary = policy.localPrimaryRoles.includes(input.role);
    const isTeacherRole = policy.frontierTeacherRoles.includes(input.role);
    const stalled = input.retriesSoFar >= policy.escalateAfterRetries;

    // 2. Local-primary roles never auto-escalate.
    if (isLocalPrimary) {
      if (stalled) {
        return paused(
          FEAST_PAUSED_NEEDS_REVIEW_CODE,
          `Local-primary role '${input.role}' stalled ${input.retriesSoFar} time(s) (threshold ${policy.escalateAfterRetries}); paused for human review — local-primary roles never auto-escalate.`,
          { status: 'paused_needs_review' },
        );
      }
      return local
        ? toLocal('Routed to local student agent (local-primary role).')
        : paused(FEAST_NO_LOCAL_CAPACITY_CODE, `No online local agent bound to this workspace can serve role '${input.role}'.`);
    }

    const wantsFrontier = isTeacherRole || stalled;
    if (!wantsFrontier) {
      return local
        ? toLocal('Routed to local student agent.')
        : paused(FEAST_NO_LOCAL_CAPACITY_CODE, `No online local agent bound to this workspace can serve role '${input.role}'.`);
    }

    // 3. Fail-closed frontier gates. A teacher role may remain local; a refused stall escalation pauses.
    const refuse = (code: string, reason: string): FeastRouteDecision =>
      isTeacherRole && local
        ? toLocal(`${reason} Remaining on local agent.`, code)
        : paused(code, isTeacherRole ? `${reason} No role-capable local agent is online.` : `${reason} Escalation refused; paused.`, isTeacherRole ? {} : { status: 'paused_needs_review' });

    if (!policy.allowFrontierReview) return refuse(FEAST_FRONTIER_DISABLED_CODE, 'Frontier review disabled by workspace policy.');

    const dataPolicy = this.policyRegistry.getDataPolicy(policy.dataPolicyId);
    if (!dataPolicy) return refuse(FEAST_DATA_POLICY_DENIED_CODE, `Data policy '${policy.dataPolicyId}' is not registered.`);
    if (!dataPolicy.allowFrontier) return refuse(FEAST_DATA_POLICY_DENIED_CODE, `Data policy '${dataPolicy.id}' forbids frontier dispatch.`);
    if (dataPolicy.frontierInputClasses && !dataPolicy.frontierInputClasses.includes(input.inputClass)) {
      return refuse(FEAST_DATA_POLICY_DENIED_CODE, `Data policy '${dataPolicy.id}' does not allow input class '${input.inputClass}' to leave this machine.`);
    }
    if (policy.permittedInputClasses && !policy.permittedInputClasses.includes(input.inputClass)) {
      return refuse(FEAST_INPUT_CLASS_DENIED_CODE, `Input class '${input.inputClass}' is not permitted for frontier dispatch.`);
    }

    const costPolicy = this.policyRegistry.getCostPolicy(policy.costPolicyId);
    if (!costPolicy) return refuse(FEAST_COST_POLICY_DENIED_CODE, `Cost policy '${policy.costPolicyId}' is not registered.`);
    if (input.estimatedCostUsd > costPolicy.perTaskCapUsd) {
      return refuse(FEAST_COST_POLICY_DENIED_CODE, `Estimated cost $${input.estimatedCostUsd} exceeds the per-task cap $${costPolicy.perTaskCapUsd} (${costPolicy.id}).`);
    }
    const daySpent = this.getDaySpendUsd(wsKey);
    const dayRemaining = Math.max(0, costPolicy.perDayCapUsd - daySpent);
    if (input.estimatedCostUsd > dayRemaining || costPolicy.perDayCapUsd <= 0) {
      return refuse(FEAST_COST_POLICY_DENIED_CODE, `Daily frontier cap $${costPolicy.perDayCapUsd} (${costPolicy.id}) would be exceeded.`);
    }
    if (policy.remainingBudgetUsd <= 0 || input.estimatedCostUsd > policy.remainingBudgetUsd) {
      return refuse(FEAST_BUDGET_EXHAUSTED_CODE, 'Remaining frontier cost budget is insufficient.');
    }

    let candidates = this.frontierCandidates(wsKey, input.role, policy, pool);
    const preferred = input.preferredFrontierProvider?.trim().toLowerCase();
    if (preferred) {
      if (!policy.permittedDestinations.includes(preferred)) {
        return refuse(FEAST_DESTINATION_DENIED_CODE, `Frontier destination '${preferred}' is not in permittedDestinations.`);
      }
      const pref = candidates.filter((m) => m.providerId.toLowerCase() === preferred);
      if (pref.length === 0) return refuse(FEAST_DESTINATION_DENIED_CODE, `Preferred frontier destination '${preferred}' is not online for this workspace.`);
      candidates = pref;
    }
    if (candidates.length === 0) {
      return refuse(FEAST_DESTINATION_DENIED_CODE, 'No online, permitted frontier teacher is bound to this workspace.');
    }

    // 4. Tier selection (R-43 reuse): high complexity → cloud frontier among permitted candidates.
    const tier = HybridModelTierRouter.selectTier({
      complexity: 'high',
      privacySensitive: false,
      retryCount: input.retriesSoFar,
      localModelsAvailable: local ? [{ provider: local.providerId as HybridLocalProviderId, model: local.model }] : [],
      cloudProvidersAvailable: candidates.map((c) => c.providerId),
      remainingDailyCloudBudgetUsd: Math.min(dayRemaining, policy.remainingBudgetUsd),
      estimatedTokens: 2000,
    });
    if (tier.isLocal) {
      return local ? toLocal(`Tier router kept the task local (${tier.reason}).`) : paused(FEAST_NO_LOCAL_CAPACITY_CODE, tier.reason);
    }
    const frontier = candidates.find((c) => c.providerId === tier.providerId) ?? candidates[0];
    const model =
      (input.frontierModel && preferred === frontier.providerId.toLowerCase() ? input.frontierModel : undefined) ??
      policy.frontierModels?.[frontier.providerId] ??
      (frontier.model || tier.model);
    // 5. Server-side cost floor: the caller's estimate can only RAISE the reservation, never lower
    //    it below the selected model's price × (prompt tokens + max output tokens).
    const { source: pricingSource } = this.pricing.resolve(frontier.providerId, model);
    const floor = this.pricing.cost(
      frontier.providerId,
      model,
      input.promptTokens ?? FEAST_DEFAULT_PROMPT_TOKENS,
      input.maxOutputTokens ?? FEAST_DEFAULT_MAX_OUTPUT_TOKENS,
    );
    const reserved = Number(Math.max(input.estimatedCostUsd, floor).toFixed(6));
    const priced = `reservation $${reserved} (floor $${floor} at ${pricingSource === 'configured' ? 'configured' : 'conservative default'} ${frontier.providerId}/${model} pricing)`;
    if (reserved > costPolicy.perTaskCapUsd) {
      return refuse(FEAST_COST_POLICY_DENIED_CODE, `Frontier ${priced} exceeds the per-task cap $${costPolicy.perTaskCapUsd} (${costPolicy.id}).`);
    }
    if (reserved > dayRemaining) {
      return refuse(FEAST_COST_POLICY_DENIED_CODE, `Frontier ${priced} would exceed the daily cap $${costPolicy.perDayCapUsd} (${costPolicy.id}).`);
    }
    if (reserved > policy.remainingBudgetUsd) {
      return refuse(FEAST_BUDGET_EXHAUSTED_CODE, `Remaining frontier cost budget $${policy.remainingBudgetUsd} is insufficient for the ${priced}.`);
    }
    return {
      action: 'frontier',
      frontierCalled: false, // dispatchWithGate flips this only after actually invoking the provider
      selectedMachineId: frontier.machineId,
      providerId: frontier.providerId,
      model,
      tier: tier.tier,
      redactionRequired: dataPolicy.redactionRequired,
      reason: isTeacherRole
        ? `Routed to frontier teacher role (${tier.reason}).`
        : `Escalated to frontier teacher after ${input.retriesSoFar} local stalls (${tier.reason}).`,
      trainingReusePermitted: policy.allowFrontierTrainingReuse === true && dataPolicy.allowTrainingReuse,
      exportPermitted: policy.allowFrontierExport === true && dataPolicy.allowExport,
      reservedCostUsd: reserved,
      pricingSource,
    };
  }

  /** Debits (positive) or credits (negative) the workspace budget and today's spend. */
  private adjustSpend(workspaceId: string, deltaUsd: number): void {
    if (!Number.isFinite(deltaUsd) || deltaUsd === 0) return;
    const wsKey = normalizeFeastWorkspaceId(workspaceId);
    const policy = this.policies.get(wsKey);
    if (policy) policy.remainingBudgetUsd = Math.max(0, Number((policy.remainingBudgetUsd - deltaUsd).toFixed(6)));
    const day = utcDay(this.now());
    const prev = this.daySpend.get(wsKey);
    const base = prev?.day === day ? prev.spentUsd : 0;
    this.daySpend.set(wsKey, { day, spentUsd: Math.max(0, Number((base + deltaUsd).toFixed(6))) });
    this.notifyState();
  }

  /** Reconciles a completed frontier call: actual usage replaces the reservation when reported. */
  private reconcile(rec: FeastDispatchRecord, workspaceId: string, reserved: number, usage: FeastUsage | undefined): void {
    const inTok = usage?.inputTokens;
    const outTok = usage?.outputTokens;
    const okTok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
    if (!usage || (!okTok(inTok) && !okTok(outTok))) {
      Object.assign(rec, { actualCostUsd: reserved, costBasis: 'reserved-estimate' });
      return;
    }
    const actual = this.pricing.cost(rec.providerId, rec.model, okTok(inTok) ? inTok : 0, okTok(outTok) ? outTok : 0);
    Object.assign(rec, {
      actualCostUsd: actual,
      costBasis: 'reported-usage',
      usage: { ...(okTok(inTok) ? { inputTokens: inTok } : {}), ...(okTok(outTok) ? { outputTokens: outTok } : {}) },
    });
    this.adjustSpend(workspaceId, Number((actual - reserved).toFixed(6)));
  }

  private pushLedger(rec: FeastDispatchRecord): void {
    this.ledger.set(rec.dispatchId, rec);
    while (this.ledger.size > MAX_LEDGER) {
      const oldest = this.ledger.keys().next().value;
      if (oldest === undefined) break;
      this.ledger.delete(oldest);
    }
    this.notifyState();
  }

  /**
   * Ledger records for persistence: the newest `max`, none older than `ttlMs` (by finish, else
   * start). Running records inside the TTL are kept so a late outcome / usage report after a
   * restart can still settle them.
   */
  exportDispatchRecords(opts: { max?: number; ttlMs?: number; workspaceId?: string } = {}): FeastDispatchRecord[] {
    const max = Math.max(0, opts.max ?? FEAST_LEDGER_PERSIST_MAX);
    const cutoff = this.now() - (opts.ttlMs ?? FEAST_LEDGER_PERSIST_TTL_MS);
    const key = opts.workspaceId !== undefined ? normalizeFeastWorkspaceId(opts.workspaceId) : undefined;
    const out = [...this.ledger.values()].filter((r) => {
      if (key !== undefined && normalizeFeastWorkspaceId(r.workspaceId) !== key) return false;
      const at = Date.parse(r.finishedAt ?? r.startedAt);
      return Number.isFinite(at) && at >= cutoff;
    });
    return out.slice(-max).map((r) => ({ ...r, ...(r.usage ? { usage: { ...r.usage } } : {}) }));
  }

  /**
   * Restores one persisted ledger record after strict validation (unknown shapes, expired or
   * duplicate ids are refused). `workspaceId` re-keys the record to the current host's workspace.
   * Spend is NOT re-debited: day spend / remaining budget are restored separately.
   */
  restoreDispatchRecord(raw: unknown, opts: { workspaceId?: string; ttlMs?: number } = {}): boolean {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const r = raw as Record<string, unknown>;
    const str = (v: unknown, max = 256): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
    const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1e9;
    const iso = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));
    if (!str(r.dispatchId, 80) || !/^fd_[A-Za-z0-9]{1,64}$/.test(r.dispatchId)) return false;
    if (this.ledger.has(r.dispatchId)) return false;
    const workspaceId = opts.workspaceId ?? r.workspaceId;
    if (!str(workspaceId, 4096) || !str(r.role, 64) || !str(r.providerId, 128) || !str(r.model, 128) || !str(r.machineId, 256)) return false;
    if (r.action !== 'local' && r.action !== 'frontier') return false;
    if (r.status !== 'running' && r.status !== 'completed' && r.status !== 'failed') return false;
    if (!num(r.estimatedCostUsd) || !iso(r.startedAt)) return false;
    for (const k of ['reservedCostUsd', 'actualCostUsd', 'reportedCostUsd'] as const) if (r[k] !== undefined && !num(r[k])) return false;
    if (r.finishedAt !== undefined && !iso(r.finishedAt)) return false;
    if (r.costBasis !== undefined && r.costBasis !== 'reported-usage' && r.costBasis !== 'reserved-estimate') return false;
    for (const k of ['promptSha256', 'responseSha256', 'localAttemptSha256'] as const) {
      if (r[k] !== undefined && !(typeof r[k] === 'string' && /^[a-f0-9]{64}$/.test(r[k] as string))) return false;
    }
    for (const k of ['remote', 'capExceeded'] as const) if (r[k] !== undefined && typeof r[k] !== 'boolean') return false;
    if (r.error !== undefined && !(typeof r.error === 'string' && r.error.length <= 300)) return false;
    let usage: FeastUsage | undefined;
    if (r.usage !== undefined) {
      const u = r.usage as Record<string, unknown>;
      if (!u || typeof u !== 'object' || Array.isArray(u)) return false;
      if ((u.inputTokens !== undefined && !num(u.inputTokens)) || (u.outputTokens !== undefined && !num(u.outputTokens))) return false;
      usage = { ...(num(u.inputTokens) ? { inputTokens: u.inputTokens } : {}), ...(num(u.outputTokens) ? { outputTokens: u.outputTokens } : {}) };
    }
    const at = Date.parse((r.finishedAt as string | undefined) ?? (r.startedAt as string));
    if (at < this.now() - (opts.ttlMs ?? FEAST_LEDGER_PERSIST_TTL_MS) || at > this.now() + 60_000) return false;
    const rec: FeastDispatchRecord = {
      dispatchId: r.dispatchId,
      workspaceId: resolve(workspaceId),
      role: r.role,
      action: r.action,
      providerId: r.providerId,
      model: r.model,
      machineId: r.machineId,
      status: r.status,
      estimatedCostUsd: r.estimatedCostUsd,
      startedAt: r.startedAt,
      ...(num(r.reservedCostUsd) ? { reservedCostUsd: r.reservedCostUsd } : {}),
      ...(num(r.actualCostUsd) ? { actualCostUsd: r.actualCostUsd } : {}),
      ...(num(r.reportedCostUsd) ? { reportedCostUsd: r.reportedCostUsd } : {}),
      ...(r.costBasis ? { costBasis: r.costBasis as FeastDispatchRecord['costBasis'] } : {}),
      ...(usage ? { usage } : {}),
      ...(iso(r.finishedAt) ? { finishedAt: r.finishedAt } : {}),
      ...(typeof r.promptSha256 === 'string' ? { promptSha256: r.promptSha256 } : {}),
      ...(typeof r.responseSha256 === 'string' ? { responseSha256: r.responseSha256 } : {}),
      ...(typeof r.localAttemptSha256 === 'string' ? { localAttemptSha256: r.localAttemptSha256 } : {}),
      ...(typeof r.error === 'string' ? { error: r.error } : {}),
      ...(r.remote === true ? { remote: true } : {}),
      ...(r.capExceeded === true ? { capExceeded: true } : {}),
    };
    this.ledger.set(rec.dispatchId, rec);
    while (this.ledger.size > MAX_LEDGER) {
      const oldest = this.ledger.keys().next().value;
      if (oldest === undefined) break;
      this.ledger.delete(oldest);
    }
    return true;
  }

  /**
   * Executes a task through the fail-closed gate: `invokeFrontier` is NEVER called when the gate
   * refuses, stays local, or pauses. The budget is debited synchronously before the frontier
   * call (so concurrent dispatches cannot overspend) and a ledger record is kept.
   */
  async dispatchWithGate<T>(
    input: FeastRouteTaskInput,
    handlers: {
      invokeFrontier: (decision: FeastRouteDecision) => Promise<T>;
      invokeLocal?: (decision: FeastRouteDecision) => Promise<T>;
      /** Content hashes recorded on the ledger (distillation lineage). */
      lineage?: (result: T) => FeastDispatchLineage | undefined;
      /** Provider-reported token usage; frontier spend is reconciled to it after the call. */
      usage?: (result: T) => FeastUsage | undefined;
    },
    opts: FeastRouteOptions = {},
  ): Promise<{ decision: FeastRouteDecision; result?: T }> {
    const decision = this.routeTask(input, opts);
    const reserved = decision.reservedCostUsd ?? input.estimatedCostUsd;
    const run = async (action: 'local' | 'frontier', invoke: (d: FeastRouteDecision) => Promise<T>) => {
      const dispatchId = `fd_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const rec: FeastDispatchRecord = {
        dispatchId,
        workspaceId: resolve(input.workspaceId),
        role: input.role,
        action,
        providerId: decision.providerId!,
        model: decision.model!,
        machineId: decision.selectedMachineId!,
        status: 'running',
        estimatedCostUsd: action === 'frontier' ? input.estimatedCostUsd : 0,
        ...(action === 'frontier' ? { reservedCostUsd: reserved } : {}),
        startedAt: new Date(this.now()).toISOString(),
      };
      this.pushLedger(rec);
      const live: FeastRouteDecision = { ...decision, dispatchId, ...(action === 'frontier' ? { frontierCalled: true } : {}) };
      try {
        const result = await invoke(live);
        const lin = handlers.lineage?.(result);
        Object.assign(rec, { status: 'completed', finishedAt: new Date(this.now()).toISOString(), ...(lin ?? {}) });
        if (action === 'frontier') this.reconcile(rec, input.workspaceId, reserved, handlers.usage?.(result));
        this.notifyState();
        return { decision: live, result };
      } catch (err) {
        Object.assign(rec, {
          status: 'failed',
          finishedAt: new Date(this.now()).toISOString(),
          error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
          // A failed call may still have been billed: the reservation stays debited.
          ...(action === 'frontier' ? { actualCostUsd: reserved, costBasis: 'reserved-estimate' as const } : {}),
        });
        this.notifyState();
        throw err;
      }
    };
    if (decision.action === 'frontier') {
      this.adjustSpend(input.workspaceId, reserved);
      return run('frontier', handlers.invokeFrontier);
    }
    if (decision.action === 'local' && handlers.invokeLocal) {
      return run('local', handlers.invokeLocal);
    }
    return { decision };
  }

  /**
   * Swarm Mode: reserves a `frontier` decision that will be ASSIGNED to a connected frontier-tier
   * lobby agent (it spends its own provider key; the lobby makes no provider call). The same
   * fail-closed gates run synchronously; the reservation (max(estimate, floor)) is debited before
   * the assignment and the ledger record stays `running` until `settleRemoteDispatch`.
   */
  reserveRemoteFrontier(input: FeastRouteTaskInput, opts: FeastRouteOptions = {}): FeastRouteDecision {
    const decision = this.routeTask(input, opts);
    if (decision.action !== 'frontier') return decision;
    const reserved = decision.reservedCostUsd ?? input.estimatedCostUsd;
    const dispatchId = `fd_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    this.pushLedger({
      dispatchId,
      workspaceId: resolve(input.workspaceId),
      role: input.role,
      action: 'frontier',
      providerId: decision.providerId!,
      model: decision.model!,
      machineId: decision.selectedMachineId!,
      status: 'running',
      estimatedCostUsd: input.estimatedCostUsd,
      reservedCostUsd: reserved,
      actualCostUsd: reserved,
      costBasis: 'reserved-estimate',
      remote: true,
      startedAt: new Date(this.now()).toISOString(),
    });
    this.adjustSpend(input.workspaceId, reserved);
    return { ...decision, dispatchId };
  }

  /**
   * Settles a remote frontier dispatch once its agent reports the outcome. Reported usage is
   * priced (configured or conservative table) and the larger of that price and the agent's own
   * reported cost replaces the reservation; without usage the reservation stays debited. A cost
   * above the per-task cap is flagged (`capExceeded`) and still debited, so the remaining budget /
   * day cap refuse further frontier work. Idempotent: a settled record is never settled twice.
   */
  settleRemoteDispatch(
    dispatchId: string,
    outcome: { status: 'completed' | 'failed'; usage?: FeastUsage; reportedCostUsd?: number; error?: string },
  ): FeastDispatchRecord | undefined {
    const rec = this.ledger.get(dispatchId);
    if (!rec || !rec.remote || rec.status !== 'running') return undefined;
    const reserved = rec.reservedCostUsd ?? rec.estimatedCostUsd;
    const okNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
    rec.status = outcome.status;
    rec.finishedAt = new Date(this.now()).toISOString();
    if (outcome.error) rec.error = outcome.error.slice(0, 300);
    const inTok = outcome.usage?.inputTokens;
    const outTok = outcome.usage?.outputTokens;
    const hasTokens = okNum(inTok) || okNum(outTok);
    const reportedCost = okNum(outcome.reportedCostUsd) ? Number(outcome.reportedCostUsd.toFixed(6)) : undefined;
    if (reportedCost !== undefined) rec.reportedCostUsd = reportedCost;
    if (hasTokens || reportedCost !== undefined) {
      const priced = hasTokens ? this.pricing.cost(rec.providerId, rec.model, okNum(inTok) ? inTok : 0, okNum(outTok) ? outTok : 0) : 0;
      const actual = Math.max(priced, reportedCost ?? 0);
      rec.actualCostUsd = actual;
      rec.costBasis = 'reported-usage';
      if (hasTokens) rec.usage = { ...(okNum(inTok) ? { inputTokens: inTok } : {}), ...(okNum(outTok) ? { outputTokens: outTok } : {}) };
      this.adjustSpend(rec.workspaceId, Number((actual - reserved).toFixed(6)));
    } else {
      rec.actualCostUsd = reserved;
      rec.costBasis = 'reserved-estimate';
    }
    const policy = this.policies.get(normalizeFeastWorkspaceId(rec.workspaceId));
    const cap = policy ? this.policyRegistry.getCostPolicy(policy.costPolicyId)?.perTaskCapUsd : undefined;
    if (cap !== undefined && (rec.actualCostUsd ?? 0) > cap) rec.capExceeded = true;
    this.notifyState();
    return { ...rec };
  }
}
