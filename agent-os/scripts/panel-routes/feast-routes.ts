// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Sprint 37.4.0 (`AO-37D` — `/api/feast/*`,
 * `/api/loop/red-blue/*`, `/api/providers/xai/*`). Watercooler routes live in `watercooler-routes.ts`.
 *
 * Security invariants:
 * - Every route enforces the loopback Host/Origin guard (`isAllowedLocalMutation`) and is refused
 *   on hosted surfaces (`403 FEAST_HOSTED_DENIED`) strictly BEFORE reading the request body or
 *   touching router / distiller / sweep state.
 * - Malformed JSON returns `400 FEAST_INVALID_JSON`, oversize bodies return `413 FEAST_BODY_TOO_LARGE`,
 *   unknown fields and missing/invalid fields return `400 FEAST_INVALID_REQUEST`.
 * - Every workspace-scoped body is pinned to the active Panel workspace (`403 FEAST_WORKSPACE_PINNED`).
 * - Topology is probed live (hardware, local runtimes, Workstation Bridge, keyed frontier providers);
 *   nothing is seeded and no key is ever returned.
 * - A frontier call happens only through `HybridFeastRouter.dispatchWithGate`; a refused gate makes
 *   zero provider calls. Distillation pairs are captured only from stored dispatch artifacts whose
 *   ledger hashes match, under the distiller's eligibility rules.
 * - Operational frontier review, training reuse, and export permissions are stored and resolved
 *   independently.
 */

import { readdirSync, statSync } from 'node:fs';
import { join, relative, resolve as resolvePath, sep } from 'node:path';
import type { ExecutionSurface, ProviderConfig } from '@agent-os-protocol/protocol-core';
import {
  ForgeBackgroundCaptureQueue,
  ForgeError,
  ForgePermissionStore,
  LOCAL_DETERMINISTIC_PROVIDER_ID,
  TeacherStudentDistiller,
  type DistillationVerificationEvidenceSource,
  createDefaultProviderTermsRegistry,
  forgeRedactText,
  type ProviderTermsRegistry,
  type WorkspaceDistillationPermissions,
} from '@agent-os/forge';
import {
  FeastModelPricing,
  FeastPolicyError,
  HybridFeastRouter,
  feastEstimateTokens,
  feastSha256,
  isFeastFrontierProviderId,
  isFeastDestinationId,
  FEAST_LOBBY_FRONTIER_AGENT_DESTINATION,
  normalizeFeastWorkspaceId,
  type FeastFrontierProviderId,
  type FeastFrontierTaskExecutor,
  type FeastFrontierResultInfo,
  type FeastMachineNode,
  type FeastRouteDecision,
  type FeastRouteTaskInput,
  type FeastRoutingPolicy,
} from '@agent-os/lobby-server';
import {
  RedBlueError,
  reviewRedBlueFinding,
  runDefensiveRedBlueSweep,
  type RedBlueFinding,
  type RedBlueSweepResult,
  type RedBlueTargetCheck,
  type RegressionSandboxDriver,
} from '@agent-os/loop';
import {
  AnthropicCompatibleProvider,
  DEFAULT_UNSLOTH_BASE_URL,
  GeminiCompatibleProvider,
  LocalOfflineProvider,
  OpenAICompatibleProvider,
  XaiCompatibleProvider,
  isSafeLocalBaseUrl,
  listXaiModels,
  loadProviderConfigsFromEnv,
} from '@agent-os/providers';
import {
  FEAST_DEFAULT_FRONTIER_ROLES,
  FEAST_DEFAULT_LOCAL_ROLES,
  frontierBaseUrl,
  frontierKeyEnv,
  isKeySafeBaseUrl,
  listFrontierModels,
  probeFeastTopology,
  type FeastTopologySnapshot,
} from './feast-topology.js';
import {
  FEAST_STATE_FILENAME,
  FeastStateStore,
  feastStallKey,
  pruneFeastLocalDispatches,
  pruneFeastStalls,
  type FeastEscalationStall,
  type FeastLocalDispatch,
} from './feast-state.js';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

export const FEAST_HOSTED_DENIED_CODE = 'FEAST_HOSTED_DENIED' as const;
export const FEAST_LOOPBACK_REQUIRED_CODE = 'FEAST_LOOPBACK_REQUIRED' as const;
export const FEAST_INVALID_JSON_CODE = 'FEAST_INVALID_JSON' as const;
export const FEAST_BODY_TOO_LARGE_CODE = 'FEAST_BODY_TOO_LARGE' as const;
export const FEAST_INVALID_REQUEST_CODE = 'FEAST_INVALID_REQUEST' as const;
export const FEAST_WORKSPACE_PINNED_CODE = 'FEAST_WORKSPACE_PINNED' as const;
export const FEAST_ROUTE_NOT_FOUND_CODE = 'FEAST_ROUTE_NOT_FOUND' as const;
export const FEAST_POLICY_NOT_FOUND_CODE = 'FEAST_POLICY_NOT_FOUND' as const;
export const FEAST_INVALID_MODEL_CODE = 'FEAST_INVALID_MODEL' as const;
export const FEAST_PROVIDER_UNAVAILABLE_CODE = 'FEAST_PROVIDER_UNAVAILABLE' as const;
export const FEAST_DISPATCH_FAILED_CODE = 'FEAST_DISPATCH_FAILED' as const;
export const FEAST_DISPATCH_NOT_FOUND_CODE = 'FEAST_DISPATCH_NOT_FOUND' as const;
export const FEAST_FINDING_NOT_FOUND_CODE = 'FEAST_FINDING_NOT_FOUND' as const;
export const FEAST_INTERNAL_ERROR_CODE = 'FEAST_INTERNAL_ERROR' as const;
export const FEAST_LOCAL_UNAVAILABLE_CODE = 'FEAST_LOCAL_UNAVAILABLE' as const;
export const FEAST_LOCAL_BRIDGE_APPROVAL_REQUIRED_CODE = 'FEAST_LOCAL_BRIDGE_APPROVAL_REQUIRED' as const;
export const FEAST_NO_ELIGIBLE_PAIRS_CODE = 'FEAST_NO_ELIGIBLE_PAIRS' as const;
export const FEAST_RETRIES_SERVER_COUNTED_CODE = 'FEAST_RETRIES_SERVER_COUNTED' as const;
export const FEAST_OUTCOME_ALREADY_REPORTED_CODE = 'FEAST_OUTCOME_ALREADY_REPORTED' as const;
/** Output tokens requested from a frontier teacher (also the router's output-token reservation). */
export const FEAST_FRONTIER_MAX_OUTPUT_TOKENS = 2048;
const FRONTIER_SYSTEM_PROMPT =
  'You are a frontier teacher reviewing work from a local student agent. Answer the task directly and concisely. Secrets in the input have been redacted.';
const TASK_REF_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const FEAST_DEFAULT_LOBBY_ID = 'local-feast-lobby' as const;
export const FEAST_DEFAULT_ROOM_ID = 'general' as const;
export const FEAST_DEFAULT_OPERATOR_ID = 'local-operator' as const;

/** Live topology probes are cached per workspace for this long (`?refresh=1` bypasses it). */
export const FEAST_TOPOLOGY_TTL_MS = 15_000;
const MAX_TASK_BYTES = 32 * 1024;
const MAX_ARTIFACTS = 200;
const FRONTIER_TIMEOUT_MS = 60_000;
const LOCAL_TIMEOUT_MS = 120_000;
const DATASET_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VALID_RED_BLUE_KINDS = new Set<RedBlueTargetCheck['kind']>(['cbom-inventory', 'soc-policy', 'regression-suite']);

/** What a frontier dispatch actually sent and received (redacted), kept for lineage-verified capture. */
export interface FeastDispatchArtifact {
  dispatchId: string;
  workspaceId: string;
  providerId: string;
  model: string;
  prompt: string;
  response: string;
  localAttempt?: string;
  createdAt: string;
}

export interface FeastRuntime {
  router: HybridFeastRouter;
  sweeps: RedBlueSweepResult[];
  findings: RedBlueFinding[];
  distiller: TeacherStudentDistiller;
  providerTerms: ProviderTermsRegistry;
  artifacts: Map<string, FeastDispatchArtifact>;
  topologyCache: Map<string, { snapshot: FeastTopologySnapshot; at: number }>;
  topologyInflight: Map<string, Promise<FeastTopologySnapshot>>;
  /** Explicit routing policies + provider-terms attestations (persisted when a state file is set). */
  state: FeastStateStore;
  /**
   * Server-counted local stalls per task reference (`<ws>\u0000<taskRef>`): a failed local
   * execution, or an owner-reported unsolved local dispatch. Feeds `retriesSoFar` on execution.
   */
  stalls: Map<string, FeastEscalationStall>;
  /** Completed local executions (dispatchId → task reference + redacted response). */
  localDispatches: Map<string, FeastLocalDispatch>;
}

export interface FeastRouteDeps {
  getSurface?: () => ExecutionSurface;
  getActiveWorkspaceDir: () => string;
  runtime: FeastRuntime;
  /** Optional override for xAI discovery (tests). */
  discoverXaiModels?: typeof listXaiModels;
  /** Optional override for the live topology probe (tests). */
  probeTopology?: typeof probeFeastTopology;
  /** Optional regression sandbox driver for red/blue sweeps (tests); default bubblewrap. */
  regressionSandbox?: RegressionSandboxDriver;
  /** Environment used for provider keys / base URLs (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Real rooms of the Panel's lobby (Local Mode); omitted → no rooms are reported. */
  listRooms?: () => Promise<string[]> | string[];
  /** Optional override for frontier model discovery (tests). */
  listProviderModels?: typeof listFrontierModels;
  /**
   * Human-operator factor (Sprint 37.4.0 fix wave). Loopback is not the owner: routing policy (frontier
   * spend + training reuse), provider-terms attestation, human-review distillation capture, dataset
   * materialize/export and Red/Blue finding review need the paired operator session. Absent → those
   * routes fail closed (403 CONTROLLER_OPERATOR_TOKEN_REQUIRED). Escalate, local-outcome, topology,
   * sweeps and every GET stay open to agents (they are policy-gated, not consent).
   */
  operator?: OperatorRequestCheck;
}

export interface FeastRuntimeOptions {
  /** The Panel's Forge permission store (background-capture grants). */
  permissionStore?: ForgePermissionStore;
  /** The Panel's Forge background-capture queue (`capture.json` toggle). */
  captureQueue?: { isEnabled(workspaceDir: string): boolean };
  providerTerms?: ProviderTermsRegistry;
  /**
   * Durable state file (explicit routing policies, day spend, provider-terms attestations). The
   * Panel passes `<user-data>/forge/feast-state.json`; omitted → in-memory only.
   */
  stateFile?: string;
  /** Env for `AGENT_OS_FEAST_MODEL_PRICING` (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /**
   * Panel user-data dir for the distiller's MAC'd pair stores and its `distillation.key`
   * (the Panel passes `<userData>/forge/distillation`). Omitted → pairs are kept in memory only.
   */
  distillationStateDir?: string;
  /** Resolves `tests-passed` / `verifier` evidence; without one those methods are refused. */
  verificationEvidence?: DistillationVerificationEvidenceSource;
}

/** Default durable state path under a Forge state dir. */
export function feastStateFilePath(forgeStateDir: string): string {
  return join(forgeStateDir, FEAST_STATE_FILENAME);
}

/** Independent training / export permissions: routing-policy flags AND the data policy. */
export function feastWorkspacePermissions(router: HybridFeastRouter, workspaceDir: string): WorkspaceDistillationPermissions {
  const policy = router.getRoutingPolicy(workspaceDir);
  if (!policy) return { trainingReuse: 'unknown', export: 'unknown' };
  const data = router.policyRegistry.getDataPolicy(policy.dataPolicyId);
  if (!data) return { trainingReuse: 'unknown', export: 'unknown' };
  return {
    trainingReuse: policy.allowFrontierTrainingReuse === true && data.allowTrainingReuse === true,
    export: policy.allowFrontierExport === true && data.allowExport === true,
  };
}

/** Default (most restrictive) policy for a workspace that has none yet. */
export function ensureFeastPolicy(router: HybridFeastRouter, workspaceDir: string): void {
  if (router.hasRoutingPolicy(workspaceDir)) return;
  router.setRoutingPolicy({
    workspaceId: workspaceDir,
    localPrimaryRoles: [...FEAST_DEFAULT_LOCAL_ROLES],
    frontierTeacherRoles: [...FEAST_DEFAULT_FRONTIER_ROLES],
    escalateAfterRetries: 2,
    permittedDestinations: [],
    dataPolicyId: 'local-only',
    costPolicyId: 'owner-cap-default',
    remainingBudgetUsd: 10,
    allowFrontierReview: false,
    allowFrontierTrainingReuse: false,
    allowFrontierExport: false,
  });
}

export function createDefaultFeastRuntime(defaultWorkspaceDir: string, opts: FeastRuntimeOptions = {}): FeastRuntime {
  const router = new HybridFeastRouter({ pricing: FeastModelPricing.fromEnv(opts.env ?? process.env) });
  const permissionStore = opts.permissionStore ?? new ForgePermissionStore();
  const captureQueue = opts.captureQueue ?? new ForgeBackgroundCaptureQueue({ permissionStore });
  const providerTerms = opts.providerTerms ?? createDefaultProviderTermsRegistry();
  const distiller = new TeacherStudentDistiller({
    captureQueue,
    permissionStore,
    providerTerms,
    ...(opts.distillationStateDir ? { stateDir: opts.distillationStateDir } : { persist: false }),
    ...(opts.verificationEvidence ? { verificationEvidence: opts.verificationEvidence } : {}),
    // The capture route is owner-only (loopback Panel, hosted refused): the owner's review is
    // recorded as a digest binding the reviewer to the dispatch's exact lineage hashes.
    acceptOwnerHumanReview: true,
    workspacePermissions: (ws) => feastWorkspacePermissions(router, ws),
    lineage: {
      // Only real, frontier dispatch ledger records are valid lineage.
      getLineage: (id) => {
        const r = router.getDispatchRecord(id);
        if (!r || r.action !== 'frontier') return null;
        return {
          lineageId: r.dispatchId,
          participantIds: [r.role, r.machineId, r.providerId, r.model].filter(Boolean),
          workspaceId: r.workspaceId,
          providerId: r.providerId,
          modelId: r.model,
          status: r.status,
          ...(r.promptSha256 ? { promptSha256: r.promptSha256 } : {}),
          ...(r.responseSha256 ? { responseSha256: r.responseSha256 } : {}),
          ...(r.localAttemptSha256 ? { localAttemptSha256: r.localAttemptSha256 } : {}),
        };
      },
    },
  });

  // Restore (and re-validate) persisted state BEFORE the restrictive default is ensured.
  const state = new FeastStateStore(opts.stateFile ?? null, router, providerTerms);
  const stalls = new Map<string, FeastEscalationStall>();
  const localDispatches = new Map<string, FeastLocalDispatch>();
  state.attachEscalationStalls(stalls);
  state.attachLocalDispatches(localDispatches);
  state.load();
  router.onStateChange(() => state.save());
  providerTerms.onChange(() => state.save());

  const wsId = resolvePath(defaultWorkspaceDir || '.');
  ensureFeastPolicy(router, wsId);

  return {
    router,
    sweeps: [],
    findings: [],
    distiller,
    providerTerms,
    artifacts: new Map(),
    topologyCache: new Map(),
    topologyInflight: new Map(),
    state,
    stalls,
    localDispatches,
  };
}

/**
 * A workspace is Feast-managed (its lobby's Task DAG is routed by the router) only once the owner
 * explicitly saved a routing policy for it — the auto-created restrictive default does not opt in.
 */
export function isFeastWorkspaceManaged(runtime: FeastRuntime, workspaceDir: string): boolean {
  return runtime.state.hasExplicitPolicy(workspaceDir) && runtime.router.hasRoutingPolicy(workspaceDir);
}

/** Secret redaction used for every Feast prompt / response that leaves or is stored on this host. */
export function feastRedact(text: string): string {
  return forgeRedactText(text).text;
}

/**
 * Live frontier teachers for a workspace (keyed + authenticated `/models` probe; cached). Used by
 * the local lobby's Feast Task DAG dispatcher.
 */
export async function feastFrontierAgentsFor(
  runtime: FeastRuntime,
  workspaceDir: string,
  opts: { env?: NodeJS.ProcessEnv; probeTopology?: typeof probeFeastTopology } = {},
): Promise<FeastMachineNode[]> {
  const ws = resolvePath(workspaceDir || '.');
  const { snapshot } = await liveTopology(
    {
      runtime,
      getActiveWorkspaceDir: () => ws,
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.probeTopology ? { probeTopology: opts.probeTopology } : {}),
    },
    ws,
    false,
  );
  return snapshot.frontierAgents.map((a) => ({ ...a, roles: [...a.roles], workspaceIds: [...a.workspaceIds] }));
}

/**
 * Real frontier executor for gated Task DAG dispatch: a fresh BYOK provider instance with the key
 * read from the local env (never sent to lobby agents or bridge nodes), https-or-loopback base URL,
 * `redirect: 'error'`. Called ONLY by `HybridFeastRouter.dispatchWithGate`.
 */
export function createFeastFrontierTaskExecutor(env: NodeJS.ProcessEnv = process.env): FeastFrontierTaskExecutor {
  return async (req) => {
    frontierPreflight(req.decision.providerId ?? '', env);
    const prompt = feastFrontierPrompt(req.prompt, req.localAttempt);
    const { content, usage } = await callFrontier(req.decision, prompt, env);
    return { content, ...(usage ? { usage } : {}) };
  };
}

/** Keeps a completed DAG frontier dispatch as a lineage-verifiable distillation artifact. */
export function recordFeastFrontierArtifact(runtime: FeastRuntime, info: FeastFrontierResultInfo): void {
  storeArtifact(runtime, {
    dispatchId: info.dispatchId,
    workspaceId: resolvePath(info.workspaceId),
    providerId: info.decision.providerId ?? '',
    model: info.decision.model ?? '',
    prompt: info.prompt,
    response: info.response,
    ...(info.localAttempt !== undefined ? { localAttempt: info.localAttempt } : {}),
    createdAt: new Date().toISOString(),
  });
}

function storeArtifact(runtime: FeastRuntime, art: FeastDispatchArtifact): void {
  runtime.artifacts.set(art.dispatchId, art);
  while (runtime.artifacts.size > MAX_ARTIFACTS) {
    const oldest = runtime.artifacts.keys().next().value;
    if (oldest === undefined) break;
    runtime.artifacts.delete(oldest);
  }
}

class FeastHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'FeastHttpError';
  }
}

function bad(message: string, code: string = FEAST_INVALID_REQUEST_CODE): never {
  throw new FeastHttpError(400, code, message);
}

function parsePaging(url: URL): { page: number; pageSize: number } {
  const int = (names: string[], fallback: number, min: number, max: number): number => {
    let raw: string | null = null;
    let name = names[0];
    for (const n of names) {
      const v = url.searchParams.get(n);
      if (v !== null) {
        raw = v;
        name = n;
        break;
      }
    }
    if (raw === null) return fallback;
    if (!/^\d{1,9}$/.test(raw)) bad(`${name} must be an integer.`);
    const n = Number(raw);
    if (n < min || n > max) bad(`${name} must be between ${min} and ${max}.`);
    return n;
  };
  return { page: int(['page'], 1, 1, 1_000_000), pageSize: int(['page_size', 'pageSize'], 20, 1, 200) };
}

function paginate<T>(items: readonly T[], url: URL): { data: T[]; total: number; page: number; page_size: number; pageSize: number } {
  const { page, pageSize } = parsePaging(url);
  const start = (page - 1) * pageSize;
  return { data: items.slice(start, start + pageSize), total: items.length, page, page_size: pageSize, pageSize };
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === 'string');
}

function isFeastPath(path: string): boolean {
  return (
    path.startsWith('/api/feast/') ||
    path.startsWith('/api/loop/red-blue/') ||
    path.startsWith('/api/providers/xai/')
  );
}

/**
 * Reads a JSON object body, honouring the Panel parseBody sentinels (`__invalid_json` → 400,
 * `__body_too_large` → 413, `__read_error` → 400). Sends the error itself and returns `{ ok: false }`.
 */
async function readStrictJsonBody(ctx: PanelRouteContext): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false }> {
  const fail = (status: number, code: string, error: string): { ok: false } => {
    ctx.sendJson(ctx.res, { ok: false, code, error }, status, ctx.req);
    return { ok: false };
  };
  let raw: unknown;
  try {
    raw = await ctx.parseBody(ctx.req);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return /too large|exceed|413/i.test(msg)
      ? fail(413, FEAST_BODY_TOO_LARGE_CODE, 'Request body exceeds the maximum allowed size.')
      : fail(400, FEAST_INVALID_JSON_CODE, 'Request body is not valid JSON.');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(400, FEAST_INVALID_JSON_CODE, 'Request body must be a JSON object.');
  }
  const rec = raw as Record<string, unknown>;
  if (rec.__body_too_large === true) return fail(413, FEAST_BODY_TOO_LARGE_CODE, 'Request body exceeds the maximum allowed size.');
  if (rec.__invalid_json === true) return fail(400, FEAST_INVALID_JSON_CODE, 'Request body is not valid JSON.');
  if (rec.__read_error === true) return fail(400, FEAST_INVALID_JSON_CODE, 'Request body could not be read.');
  return { ok: true, body: rec };
}

/** Strict body: sentinels handled, and any field outside `allowed` → 400. */
async function readFeastBody(ctx: PanelRouteContext, allowed: readonly string[]): Promise<Record<string, unknown> | null> {
  const parsed = await readStrictJsonBody(ctx);
  if (!parsed.ok) return null;
  const unknown = Object.keys(parsed.body).filter((k) => !allowed.includes(k));
  if (unknown.length) bad(`Unknown field(s): ${unknown.slice(0, 5).join(', ')}.`);
  return parsed.body;
}

function normalizeWorkspaceKey(dir: string): string {
  return normalizeFeastWorkspaceId(dir);
}

/** Pins a workspace field to the active Panel workspace (missing → active; invalid → 400; other → 403). */
function pinWorkspace(raw: unknown, activeWs: string, field: string, required = false): string {
  if (raw === undefined) {
    if (required) bad(`${field} is required.`);
    return activeWs;
  }
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096 || raw.includes('\0')) bad(`${field} must be a non-empty path string.`);
  if (normalizeWorkspaceKey(raw.trim()) !== normalizeWorkspaceKey(activeWs)) {
    throw new FeastHttpError(403, FEAST_WORKSPACE_PINNED_CODE, `${field} must match the active Panel workspace (${activeWs}).`);
  }
  return activeWs;
}

function optBool(v: unknown, name: string, fallback: boolean): boolean {
  if (v === undefined) return fallback;
  if (typeof v !== 'boolean') bad(`${name} must be a boolean.`);
  return v;
}

function reqString(v: unknown, name: string, max = 200): string {
  if (typeof v !== 'string' || !v.trim() || v.length > max) bad(`${name} must be a non-empty string (≤ ${max} chars).`);
  return v.trim();
}

function reqStringArray(v: unknown, name: string, maxItems = 64): string[] {
  if (!isStringArray(v) || v.length > maxItems) bad(`${name} must be an array of strings (≤ ${maxItems}).`);
  return v;
}

function reqNonNegInt(v: unknown, name: string, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) bad(`${name} must be an integer between 0 and ${max}.`);
  return v;
}

function reqNonNegNumber(v: unknown, name: string, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > max) bad(`${name} must be a finite number between 0 and ${max}.`);
  return v;
}

/** Live topology for a workspace, cached for `FEAST_TOPOLOGY_TTL_MS`; refreshes the router's agents. */
async function liveTopology(deps: FeastRouteDeps, activeWs: string, refresh: boolean): Promise<{ snapshot: FeastTopologySnapshot; cached: boolean }> {
  const rt = deps.runtime;
  const key = normalizeWorkspaceKey(activeWs);
  const hit = rt.topologyCache.get(key);
  if (!refresh && hit && Date.now() - hit.at < FEAST_TOPOLOGY_TTL_MS) return { snapshot: hit.snapshot, cached: true };
  let inflight = rt.topologyInflight.get(key);
  if (!inflight) {
    const policy = rt.router.getRoutingPolicy(activeWs);
    inflight = (deps.probeTopology ?? probeFeastTopology)(activeWs, {
      ...(deps.env ? { env: deps.env } : {}),
      ...(policy?.frontierModels ? { frontierModels: policy.frontierModels } : {}),
      // A local model can attempt any role the owner routes; teachers serve the teacher roles.
      ...(policy ? { localRoles: [...policy.localPrimaryRoles, ...policy.frontierTeacherRoles], frontierRoles: policy.frontierTeacherRoles } : {}),
    }).finally(() => rt.topologyInflight.delete(key));
    rt.topologyInflight.set(key, inflight);
  }
  const snapshot = await inflight;
  rt.topologyCache.set(key, { snapshot, at: Date.now() });
  // The router routes only among live, workspace-bound agents.
  rt.router.replaceMachines([...snapshot.localAgents, ...snapshot.frontierAgents]);
  return { snapshot, cached: false };
}

async function xaiModelIds(deps: FeastRouteDeps): Promise<{ models: string[]; source: string }> {
  const env = deps.env ?? process.env;
  const discover = deps.discoverXaiModels ?? listXaiModels;
  const r = await discover({ apiKey: env.XAI_API_KEY, baseUrl: env.XAI_BASE_URL, timeoutMs: 3_000 });
  return { models: Array.isArray(r.models) ? r.models : [], source: r.source };
}

/**
 * A picked frontier model must be a known model of the KEYED provider: xAI via its discovery
 * helper, every other provider via an authenticated `GET /models` listing. No key, an unreachable
 * listing or an unlisted id → 400 `FEAST_INVALID_MODEL` (fail closed).
 */
async function assertKnownModel(deps: FeastRouteDeps, providerId: string, model: string): Promise<void> {
  if (providerId === 'xai-compatible') {
    const { models } = await xaiModelIds(deps);
    if (!models.includes(model)) {
      throw new FeastHttpError(400, FEAST_INVALID_MODEL_CODE, `Grok model '${model.slice(0, 80)}' is not in the discovered xAI model list.`);
    }
    return;
  }
  if (!isFeastFrontierProviderId(providerId)) bad(`'${providerId.slice(0, 40)}' is not a frontier provider.`);
  const listing = await (deps.listProviderModels ?? listFrontierModels)(providerId, { env: deps.env ?? process.env });
  if (listing.status !== 'ok') {
    throw new FeastHttpError(400, FEAST_INVALID_MODEL_CODE, `Cannot verify model '${model.slice(0, 80)}' for ${providerId}: model listing ${listing.status}.`);
  }
  if (!listing.models.includes(model)) {
    throw new FeastHttpError(400, FEAST_INVALID_MODEL_CODE, `Model '${model.slice(0, 80)}' is not a known ${providerId} model for the configured key.`);
  }
}

/** Unknown query parameters → 400 (same strictness as the Watercooler routes). */
function strictQuery(url: URL, allowed: readonly string[]): void {
  const unknown = [...new Set([...url.searchParams.keys()])].filter((k) => !allowed.includes(k));
  if (unknown.length) bad(`Unknown query parameter(s): ${unknown.slice(0, 5).map((k) => k.slice(0, 40)).join(', ')}.`);
}

const PAGING_QUERY = ['page', 'page_size', 'pageSize'] as const;

const stallKey = feastStallKey;

/** Frontier teacher prompt: the redacted task plus, when known, the redacted last failed local attempt. */
export function feastFrontierPrompt(task: string, localAttempt?: string): string {
  return localAttempt ? `${task}\n\nThe local student agent's last failed attempt (redacted):\n${localAttempt}` : task;
}

/** Live (unexpired) stall entry of a task reference. */
function liveStall(runtime: FeastRuntime, workspaceDir: string, taskRef: string): FeastEscalationStall | undefined {
  pruneFeastStalls(runtime.stalls);
  return runtime.stalls.get(stallKey(workspaceDir, taskRef));
}

/**
 * Records one server-observed local stall (idempotent per dispatch id) and persists the stall
 * table with the rest of the Feast state (bounded, TTL-pruned).
 */
function recordStall(runtime: FeastRuntime, workspaceDir: string, taskRef: string, dispatchId: string, attempt?: string): number {
  const key = stallKey(workspaceDir, taskRef);
  let entry = liveStall(runtime, workspaceDir, taskRef);
  if (!entry) {
    entry = { count: 0, dispatchIds: new Set(), updatedAt: Date.now() };
    runtime.stalls.set(key, entry);
  }
  if (!entry.dispatchIds.has(dispatchId)) {
    entry.dispatchIds.add(dispatchId);
    entry.count += 1;
  }
  if (attempt !== undefined) entry.lastLocalAttempt = attempt.slice(0, 4 * 1024);
  entry.updatedAt = Date.now();
  pruneFeastStalls(runtime.stalls);
  runtime.state.save();
  return entry.count;
}

/** Fails closed BEFORE dispatch when the provider cannot be called safely (no budget is debited). */
function frontierPreflight(providerId: string, env: NodeJS.ProcessEnv): void {
  if (!isFeastFrontierProviderId(providerId)) {
    throw new FeastHttpError(501, FEAST_PROVIDER_UNAVAILABLE_CODE, `Provider '${providerId}' is not a supported frontier provider.`);
  }
  const keyEnv = frontierKeyEnv(providerId, env);
  if (!keyEnv || !env[keyEnv]?.trim()) {
    throw new FeastHttpError(501, FEAST_PROVIDER_UNAVAILABLE_CODE, `No API key is configured for ${providerId}.`);
  }
  if (!isKeySafeBaseUrl(frontierBaseUrl(providerId, env))) {
    throw new FeastHttpError(501, FEAST_PROVIDER_UNAVAILABLE_CODE, `The ${providerId} base URL must be https (or loopback) before a key is sent.`);
  }
}

// The provider config, policy, price floor and ledger are shared with Feast.
// Trial outputs are intentionally never registered as training artifacts.
export function createTrialFrontierPlanner(runtime: FeastRuntime, env: NodeJS.ProcessEnv = process.env):
  import('../job-trials-service.js').JobTrialFrontierPlanner {
  return async (workspace, candidate, prompt) => {
    const { provider, model } = candidate;
    const router = runtime.router;
    const policy = router.getRoutingPolicy(workspace);
    const base = (url: string) => new URL(url).href.replace(/\/+$/, '');
    if (!policy || !isFeastWorkspaceManaged(runtime, workspace) ||
        !isFeastFrontierProviderId(provider) || !policy.permittedDestinations.includes(provider) ||
        base(candidate.baseUrl) !== base(frontierBaseUrl(provider, env)) ||
        !policy.frontierTeacherRoles.includes('job-trial') || policy.frontierModels?.[provider] !== model) {
      throw new Error('Configure a matching Feast provider, endpoint, model and job-trial teacher role.');
    }
    frontierPreflight(provider, env);
    const machines = await feastFrontierAgentsFor(runtime, workspace, { env });
    const input = {
      workspaceId: workspace, role: 'job-trial', inputClass: 'redacted-snapshot', retriesSoFar: 0,
      preferredFrontierProvider: provider, frontierModel: model,
      estimatedCostUsd: candidate.estimatedCostPerRunUsd ?? 0, // Feast enforces the priced token floor.
      promptTokens: feastEstimateTokens(prompt) + 50, maxOutputTokens: FEAST_FRONTIER_MAX_OUTPUT_TOKENS,
    };
    const preview = router.routeTask(input, { machines });
    const costPolicy = router.policyRegistry.getCostPolicy(policy.costPolicyId);
    if (preview.action !== 'frontier' || preview.providerId !== provider || preview.model !== model ||
        preview.reservedCostUsd === undefined || !costPolicy) throw new Error(preview.reason);
    const reservedUsd = preview.reservedCostUsd;
    return {
      reservedUsd,
      remainingUsd: Math.min(policy.remainingBudgetUsd, costPolicy.perDayCapUsd - router.getDaySpendUsd(workspace)),
      execute: async (signal) => {
        signal.throwIfAborted();
        const current = router.getRoutingPolicy(workspace);
        if (current?.frontierModels?.[provider] !== model || base(candidate.baseUrl) !== base(frontierBaseUrl(provider, env))) {
          throw new Error('Provider binding changed.');
        }
        frontierPreflight(provider, env);
        const { decision, result } = await router.dispatchWithGate<Awaited<ReturnType<typeof callFrontier>>>(input, {
          invokeFrontier: (d) => {
            if (d.providerId !== provider || d.model !== model || d.reservedCostUsd !== reservedUsd) throw new Error('Plan changed.');
            return callFrontier(d, prompt, env, signal);
          },
          usage: (r) => r.usage,
        }, { machines });
        if (!result || !decision.dispatchId) throw new Error(decision.reason);
        const ledger = router.getDispatchRecord(decision.dispatchId);
        return { content: result.content, costUsd: ledger?.actualCostUsd ?? reservedUsd,
          costSource: ledger?.costBasis === 'reported-usage' ? 'reconciled' : 'estimated', observedActions: [] };
      },
    };
  };
}

/** One real completion through a fresh provider instance (BYOK key read from the local env). */
async function callFrontier(
  decision: FeastRouteDecision,
  prompt: string,
  env: NodeJS.ProcessEnv,
  trialSignal?: AbortSignal,
): Promise<{ content: string; usage?: { inputTokens?: number; outputTokens?: number } }> {
  const providerId = decision.providerId as FeastFrontierProviderId;
  const fetchNoRedirect: typeof fetch = (input, init) => globalThis.fetch(input, { ...init, redirect: 'error' });
  const provider =
    providerId === 'anthropic-compatible'
      ? new AnthropicCompatibleProvider({ fetchFn: fetchNoRedirect })
      : providerId === 'gemini-compatible'
        ? new GeminiCompatibleProvider({ fetchFn: fetchNoRedirect })
        : providerId === 'xai-compatible'
          ? new XaiCompatibleProvider({ fetchFn: fetchNoRedirect })
          : new OpenAICompatibleProvider({ fetchFn: fetchNoRedirect });
  const base = loadProviderConfigsFromEnv(env)[providerId];
  const cfg: ProviderConfig = { ...base, id: providerId, model: decision.model!, baseUrl: frontierBaseUrl(providerId, env) };
  await provider.configure(cfg);
  const result = await provider.complete({
    messages: [
      { role: 'system', content: trialSignal ? 'Return JSON only. Never perform actions.' : FRONTIER_SYSTEM_PROMPT },
      { role: 'user', content: prompt },
    ],
    maxOutputTokens: FEAST_FRONTIER_MAX_OUTPUT_TOKENS,
    signal: trialSignal ?? AbortSignal.timeout(FRONTIER_TIMEOUT_MS),
  });
  if (typeof result?.content !== 'string' || !result.content.trim()) throw new Error(`${providerId} returned an empty completion.`);
  return { content: result.content, ...(result.usage ? { usage: result.usage } : {}) };
}

/**
 * One real completion on a LOCAL runtime of this machine (Ollama / LM Studio / llama.cpp via their
 * OpenAI-compatible `/chat/completions`, Unsloth via its local Anthropic-compatible endpoint).
 * Loopback only (`isSafeLocalBaseUrl`), `redirect: 'error'`; no frontier key is involved.
 */
async function callLocalRuntime(
  machine: FeastMachineNode,
  baseUrl: string,
  prompt: string,
  env: NodeJS.ProcessEnv,
): Promise<{ content: string; usage?: { inputTokens?: number; outputTokens?: number } }> {
  if (!isSafeLocalBaseUrl(baseUrl).ok) throw new Error(`Local runtime base URL is not loopback: ${baseUrl}`);
  const fetchNoRedirect: typeof fetch = (input, init) => globalThis.fetch(input, { ...init, redirect: 'error' });
  const provider =
    machine.providerId === 'unsloth-local'
      ? new AnthropicCompatibleProvider({
          id: 'unsloth-local',
          label: 'Unsloth (local)',
          defaultBaseUrl: DEFAULT_UNSLOTH_BASE_URL,
          authScheme: 'bearer',
          requireLocalLoopback: true,
          allowKeylessLocal: true,
          fetchFn: fetchNoRedirect,
          env,
        })
      : new LocalOfflineProvider({
          // Ollama, LM Studio and llama.cpp all serve the same OpenAI-compatible loopback API.
          id: machine.providerId as 'ollama-local',
          label: machine.label,
          defaultBaseUrl: baseUrl,
          fetchFn: fetchNoRedirect,
        });
  const envCfg = loadProviderConfigsFromEnv(env)[machine.providerId];
  const cfg: ProviderConfig = { ...(envCfg ?? {}), id: machine.providerId, model: machine.model, baseUrl };
  await provider.configure(cfg);
  const result = await provider.complete({
    messages: [
      { role: 'system', content: 'You are a local student agent. Answer the task directly and concisely.' },
      { role: 'user', content: prompt },
    ],
    maxOutputTokens: 2048,
    signal: AbortSignal.timeout(LOCAL_TIMEOUT_MS),
  });
  if (typeof result?.content !== 'string' || !result.content.trim()) throw new Error(`${machine.providerId} returned an empty completion.`);
  return { content: result.content, ...(result.usage ? { usage: result.usage } : {}) };
}

/** Picker options for red/blue targets: real paths in the active workspace (no free text needed). */
function listRedBlueTargetOptions(workspaceDir: string): Array<{ kind: RedBlueTargetCheck['kind']; target: string; label: string }> {
  const out: Array<{ kind: RedBlueTargetCheck['kind']; target: string; label: string }> = [];
  const skip = new Set(['node_modules', 'dist', 'build', 'target', 'coverage', 'out']);
  const dirs: string[] = ['.'];
  const tests: string[] = [];
  const walk = (abs: string, depth: number): void => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || skip.has(e.name)) continue;
      const child = join(abs, e.name);
      const rel = relative(workspaceDir, child).split(sep).join('/');
      if (e.isDirectory()) {
        if (dirs.length < 200) dirs.push(rel);
        if (depth < 2) walk(child, depth + 1);
      } else if (e.isFile() && /\.test\.(?:mjs|cjs|js)$/.test(e.name) && tests.length < 100) {
        tests.push(rel);
      }
    }
  };
  try {
    if (statSync(workspaceDir).isDirectory()) walk(workspaceDir, 0);
  } catch {
    return out;
  }
  for (const d of dirs) out.push({ kind: 'cbom-inventory', target: d, label: d === '.' ? 'Workspace root' : d });
  for (const d of dirs) {
    if (d === '.' || /(rule|detect|sigma|soc|yara|alert)/i.test(d)) out.push({ kind: 'soc-policy', target: d, label: d === '.' ? 'Workspace root' : d });
  }
  for (const d of dirs) if (/(^|\/)(test|tests|__tests__|spec)$/i.test(d)) out.push({ kind: 'regression-suite', target: d, label: d });
  for (const t of tests) out.push({ kind: 'regression-suite', target: t, label: t });
  return out;
}

export async function handleFeastRoutes(ctx: PanelRouteContext, deps: FeastRouteDeps): Promise<boolean> {
  const { req, res, url, path, method, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  if (!isFeastPath(path)) return false;

  // CRITICAL: enforce loopback Host/Origin and hosted surface refusal STRICTLY BEFORE reading
  // the request body or touching any router, distiller, or sweep state.
  if (!isAllowedLocalMutation(req)) {
    sendJson(
      res,
      {
        ok: false,
        code: FEAST_LOOPBACK_REQUIRED_CODE,
        error: 'Cross-origin or non-loopback requests are blocked on local Feast routes.',
      },
      403,
      req,
    );
    return true;
  }

  const surface: ExecutionSurface = deps.getSurface?.() ?? 'local';
  if (surface === 'hosted') {
    sendJson(
      res,
      {
        ok: false,
        code: FEAST_HOSTED_DENIED_CODE,
        error: 'Local Hybrid Feast, distillation, Red/Blue sweep, and provider discovery routes are disabled on hosted surfaces.',
      },
      403,
      req,
    );
    return true;
  }

  const { router, distiller } = deps.runtime;
  const activeWs = resolvePath(deps.getActiveWorkspaceDir() || '.');
  const env = deps.env ?? process.env;

  try {
    ensureFeastPolicy(router, activeWs);

    // ── GET /api/feast/topology ──────────────────────────────────────────────
    if (path === '/api/feast/topology' && method === 'GET') {
      strictQuery(url, ['refresh', ...PAGING_QUERY]);
      const refreshRaw = url.searchParams.get('refresh');
      if (refreshRaw !== null && !['0', '1', 'true', 'false'].includes(refreshRaw)) bad('refresh must be 0/1/true/false.');
      const { snapshot, cached } = await liveTopology(deps, activeWs, refreshRaw === '1' || refreshRaw === 'true');
      const agents = [...snapshot.localAgents, ...snapshot.frontierAgents];
      sendJson(
        res,
        {
          ok: true,
          workspaceId: activeWs,
          machines: snapshot.machines,
          localAgents: snapshot.localAgents,
          frontierAgents: snapshot.frontierAgents,
          localRuntimes: snapshot.localRuntimes,
          frontierProviders: snapshot.frontierProviders,
          lobby: snapshot.lobby,
          probedAt: snapshot.probedAt,
          cached,
          distillationPairsCaptured: distiller.countPairs(activeWs),
          rooms: deps.listRooms ? [...new Set(await deps.listRooms())].filter((r) => typeof r === 'string' && r) : [],
          ...paginate(agents, url),
        },
        200,
        req,
      );
      return true;
    }

    // ── GET /api/feast/policies ──────────────────────────────────────────────
    if (path === '/api/feast/policies' && method === 'GET') {
      strictQuery(url, []);
      sendJson(
        res,
        {
          ok: true,
          dataPolicies: router.policyRegistry.listDataPolicies(),
          costPolicies: router.policyRegistry.listCostPolicies(),
          frontierProviders: ['anthropic-compatible', 'openai-compatible', 'gemini-compatible', 'xai-compatible'],
        },
        200,
        req,
      );
      return true;
    }

    // ── GET /api/feast/routing-policy ────────────────────────────────────────
    if (path === '/api/feast/routing-policy' && method === 'GET') {
      strictQuery(url, ['workspaceId']);
      const requested = url.searchParams.get('workspaceId');
      if (requested !== null) {
        if (!requested.trim() || requested.length > 4096) bad('workspaceId must be a non-empty path.');
        if (normalizeWorkspaceKey(requested.trim()) !== normalizeWorkspaceKey(activeWs)) {
          if (!router.hasRoutingPolicy(requested.trim())) {
            throw new FeastHttpError(404, FEAST_POLICY_NOT_FOUND_CODE, 'No routing policy exists for that workspace.');
          }
          throw new FeastHttpError(403, FEAST_WORKSPACE_PINNED_CODE, `workspaceId must match the active Panel workspace (${activeWs}).`);
        }
      }
      const policy = router.getRoutingPolicy(activeWs)!;
      sendJson(
        res,
        {
          ok: true,
          workspaceId: activeWs,
          policy,
          dataPolicy: router.policyRegistry.getDataPolicy(policy.dataPolicyId) ?? null,
          costPolicy: router.policyRegistry.getCostPolicy(policy.costPolicyId) ?? null,
          daySpendUsd: router.getDaySpendUsd(activeWs),
          permissions: feastWorkspacePermissions(router, activeWs),
        },
        200,
        req,
      );
      return true;
    }

    // Every mutation of the routing policy (POST, and any PUT / DELETE) authorises frontier spend and
    // training reuse: owner consent. Checked before the body is read for methods we do not serve.
    if (path === '/api/feast/routing-policy' && method !== 'GET' && method !== 'POST' && method !== 'HEAD') {
      if (refuseWithoutOperator(ctx, deps.operator, 'Changing the Feast routing policy')) return true;
    }

    // ── POST /api/feast/routing-policy ───────────────────────────────────────
    if (path === '/api/feast/routing-policy' && method === 'POST') {
      const b = await readFeastBody(ctx, [
        'workspaceId',
        'localPrimaryRoles',
        'frontierTeacherRoles',
        'escalateAfterRetries',
        'permittedDestinations',
        'permittedInputClasses',
        'dataPolicyId',
        'costPolicyId',
        'remainingBudgetUsd',
        'allowFrontierReview',
        'allowFrontierTrainingReuse',
        'allowFrontierExport',
        'frontierModels',
      ]);
      if (!b) return true;
      if (refuseWithoutOperator(ctx, deps.operator, 'Changing the Feast routing policy')) return true;
      const workspaceId = pinWorkspace(b.workspaceId, activeWs, 'workspaceId', true);
      const allowFrontierReview = optBool(b.allowFrontierReview, 'allowFrontierReview', false);
      const permittedDestinations = reqStringArray(b.permittedDestinations, 'permittedDestinations', 8).map((d) => d.trim().toLowerCase()).filter(Boolean);
      if (permittedDestinations.some((d) => !isFeastDestinationId(d))) {
        bad(
          `permittedDestinations may only contain: anthropic-compatible, openai-compatible, gemini-compatible, xai-compatible, ${FEAST_LOBBY_FRONTIER_AGENT_DESTINATION}.`,
        );
      }
      if (allowFrontierReview && permittedDestinations.length === 0) {
        bad('permittedDestinations must name at least one frontier provider when allowFrontierReview is true.');
      }
      let frontierModels: Record<string, string> | undefined;
      if (b.frontierModels !== undefined) {
        if (!b.frontierModels || typeof b.frontierModels !== 'object' || Array.isArray(b.frontierModels)) bad('frontierModels must be an object of provider → model.');
        frontierModels = {};
        for (const [p, m] of Object.entries(b.frontierModels as Record<string, unknown>)) {
          if (!isFeastFrontierProviderId(p)) bad(`frontierModels: unknown provider '${p.slice(0, 40)}'.`);
          frontierModels[p] = reqString(m, `frontierModels.${p}`, 128);
          await assertKnownModel(deps, p, frontierModels[p]);
        }
      }
      const prev = router.getRoutingPolicy(activeWs);
      const before = feastWorkspacePermissions(router, activeWs);
      const policy: FeastRoutingPolicy = {
        workspaceId,
        localPrimaryRoles: reqStringArray(b.localPrimaryRoles, 'localPrimaryRoles'),
        frontierTeacherRoles: reqStringArray(b.frontierTeacherRoles, 'frontierTeacherRoles'),
        escalateAfterRetries: reqNonNegInt(b.escalateAfterRetries, 'escalateAfterRetries', 100),
        permittedDestinations,
        ...(b.permittedInputClasses !== undefined ? { permittedInputClasses: reqStringArray(b.permittedInputClasses, 'permittedInputClasses') } : {}),
        dataPolicyId: reqString(b.dataPolicyId, 'dataPolicyId', 64),
        costPolicyId: reqString(b.costPolicyId, 'costPolicyId', 64),
        remainingBudgetUsd:
          b.remainingBudgetUsd === undefined ? (prev?.remainingBudgetUsd ?? 10) : reqNonNegNumber(b.remainingBudgetUsd, 'remainingBudgetUsd', 10_000),
        allowFrontierReview,
        allowFrontierTrainingReuse: optBool(b.allowFrontierTrainingReuse, 'allowFrontierTrainingReuse', false),
        allowFrontierExport: optBool(b.allowFrontierExport, 'allowFrontierExport', false),
        ...(frontierModels ? { frontierModels } : {}),
      };
      const saved = router.setRoutingPolicy(policy);
      // An explicitly saved policy opts the workspace (and its local lobby DAG) into Feast routing
      // and is persisted (re-validated on the next boot).
      deps.runtime.state.markExplicit(activeWs);
      deps.runtime.state.save();
      // Revoking training reuse purges the workspace's captured pairs (AC2).
      const after = feastWorkspacePermissions(router, activeWs);
      const purgedPairs = before.trainingReuse === true && after.trainingReuse !== true ? distiller.revokeWorkspaceTraining(activeWs) : 0;
      deps.runtime.topologyCache.delete(normalizeWorkspaceKey(activeWs));
      sendJson(res, { ok: true, policy: saved, permissions: after, purgedPairs }, 200, req);
      return true;
    }

    // ── POST /api/feast/escalate ─────────────────────────────────────────────
    if (path === '/api/feast/escalate' && method === 'POST') {
      const b = await readFeastBody(ctx, [
        'workspaceId',
        'role',
        'retriesSoFar',
        'inputClass',
        'estimatedCostUsd',
        'preferredFrontierProvider',
        'frontierModel',
        'execute',
        'task',
        'localAttempt',
        'taskRef',
      ]);
      if (!b) return true;
      const workspaceId = pinWorkspace(b.workspaceId, activeWs, 'workspaceId', true);
      const executeFlag = optBool(b.execute, 'execute', false);
      // Stalls are counted server-side: an execution never trusts a client-supplied retry count.
      // `retriesSoFar` is accepted only for a plan-only what-if preview.
      if (executeFlag && b.retriesSoFar !== undefined) {
        throw new FeastHttpError(
          400,
          FEAST_RETRIES_SERVER_COUNTED_CODE,
          'retriesSoFar is counted server-side for executions (failed / unsolved local dispatches of the same taskRef); omit it.',
        );
      }
      let taskRef: string | undefined;
      if (b.taskRef !== undefined) {
        if (typeof b.taskRef !== 'string' || !TASK_REF_RE.test(b.taskRef)) bad('taskRef must be a lowercase slug (≤ 64 chars).');
        taskRef = b.taskRef;
      }
      if (executeFlag && taskRef === undefined && typeof b.task === 'string') taskRef = `t-${feastSha256(b.task).slice(0, 16)}`;
      const stallEntry = taskRef ? liveStall(deps.runtime, activeWs, taskRef) : undefined;
      const serverRetries = stallEntry?.count ?? 0;
      const input: FeastRouteTaskInput = {
        workspaceId,
        role: reqString(b.role, 'role', 64),
        retriesSoFar: b.retriesSoFar === undefined ? serverRetries : reqNonNegInt(b.retriesSoFar, 'retriesSoFar', 1000),
        inputClass: reqString(b.inputClass, 'inputClass', 64),
        estimatedCostUsd: reqNonNegNumber(b.estimatedCostUsd, 'estimatedCostUsd', 1000),
      };
      if (b.preferredFrontierProvider !== undefined) {
        const p = reqString(b.preferredFrontierProvider, 'preferredFrontierProvider', 64).toLowerCase();
        if (!isFeastFrontierProviderId(p)) bad(`preferredFrontierProvider '${p.slice(0, 40)}' is not a frontier provider.`);
        input.preferredFrontierProvider = p;
      }
      if (b.frontierModel !== undefined) {
        if (!input.preferredFrontierProvider) bad('frontierModel requires preferredFrontierProvider.');
        input.frontierModel = reqString(b.frontierModel, 'frontierModel', 128);
        await assertKnownModel(deps, input.preferredFrontierProvider, input.frontierModel);
      }
      const execute = executeFlag;
      let task: string | undefined;
      let localAttempt: string | undefined;
      if (execute) {
        task = reqString(b.task, 'task', MAX_TASK_BYTES);
        if (b.localAttempt !== undefined) localAttempt = reqString(b.localAttempt, 'localAttempt', MAX_TASK_BYTES);
        // The last server-observed unsolved local attempt is the default lineage attempt.
        if (localAttempt === undefined && stallEntry?.lastLocalAttempt) localAttempt = stallEntry.lastLocalAttempt;
        // Server-side cost floor inputs: what will actually be sent and the output reservation.
        input.promptTokens =
          feastEstimateTokens(FRONTIER_SYSTEM_PROMPT) + feastEstimateTokens(task) + (localAttempt ? feastEstimateTokens(localAttempt) + 50 : 0) + 50;
        input.maxOutputTokens = FEAST_FRONTIER_MAX_OUTPUT_TOKENS;
      } else if (b.task !== undefined || b.localAttempt !== undefined) {
        bad('task / localAttempt are only accepted with execute: true.');
      }
      const refInfo = taskRef ? { taskRef, retriesSoFar: input.retriesSoFar, retriesSource: b.retriesSoFar === undefined ? 'server' : 'client-preview' } : {};

      // Route among live agents only.
      const { snapshot } = await liveTopology(deps, activeWs, false);
      // Per-call pool: a local runtime of THIS machine is a general-purpose model that can attempt
      // any role the owner routes to it (the policy still decides local-primary / teacher / stall
      // handling). Workstation Bridge nodes keep their advertised roles.
      const pool: { machines: FeastMachineNode[] } = {
        machines: [
          ...snapshot.localAgents.map((m) =>
            m.source === 'workstation-bridge' || m.roles.includes(input.role) ? m : { ...m, roles: [...m.roles, input.role] },
          ),
          ...snapshot.frontierAgents,
        ],
      };
      if (!execute) {
        sendJson(res, { ok: true, executed: false, ...refInfo, decision: router.routeTask(input, pool) }, 200, req);
        return true;
      }

      const preview = router.routeTask(input, pool);
      if (preview.action === 'paused') {
        // Refused / paused: zero provider calls.
        sendJson(res, { ok: true, executed: false, ...refInfo, decision: preview }, 200, req);
        return true;
      }
      if (preview.action === 'local') {
        // `local` is executed for real on the selected local runtime of THIS machine. A Workstation
        // Bridge agent runs only after its owner approves a bridge proposal (zero implicit remote
        // execution), so it is never executed from here.
        const machine = pool.machines.find((m) => m.kind === 'local' && m.machineId === preview.selectedMachineId);
        if (machine?.source === 'workstation-bridge') {
          sendJson(
            res,
            {
              ok: true,
              executed: false,
              ...refInfo,
              decision: preview,
              code: FEAST_LOCAL_BRIDGE_APPROVAL_REQUIRED_CODE,
              reason:
                'Workstation Bridge agents run only after the workstation owner approves a bridge proposal locally; route the work through the lobby Task DAG or a bridge proposal.',
            },
            200,
            req,
          );
          return true;
        }
        const rt = machine ? snapshot.localRuntimes.find((r) => r.providerId === machine.providerId && r.reachable) : undefined;
        if (!machine || !rt || !isSafeLocalBaseUrl(rt.baseUrl).ok) {
          throw new FeastHttpError(501, FEAST_LOCAL_UNAVAILABLE_CODE, `Selected local agent '${preview.selectedMachineId ?? '?'}' is not a reachable loopback runtime.`);
        }
        const localPrompt = forgeRedactText(task!).text;
        let localDispatchId = '';
        let localOutcome: Awaited<ReturnType<typeof router.dispatchWithGate<{ content: string; usage?: { inputTokens?: number; outputTokens?: number } }>>>;
        try {
          // Synchronous re-route inside the gate: identical decision (no await since the preview).
          localOutcome = await router.dispatchWithGate(input, {
            invokeFrontier: () => Promise.reject(new Error('The gate changed its decision; nothing was sent.')),
            invokeLocal: (d) => {
              localDispatchId = d.dispatchId ?? '';
              return callLocalRuntime(machine, rt.baseUrl, localPrompt, env);
            },
          }, pool);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // A failed local execution is a server-observed stall for this task reference.
          const stalls = localDispatchId ? recordStall(deps.runtime, activeWs, taskRef!, localDispatchId) : serverRetries;
          sendJson(
            res,
            {
              ok: false,
              code: FEAST_DISPATCH_FAILED_CODE,
              error: `Local dispatch failed: ${forgeRedactText(msg).text.slice(0, 300)}`,
              taskRef,
              stalls,
            },
            502,
            req,
          );
          return true;
        }
        if (!localOutcome.result || !localOutcome.decision.dispatchId) {
          sendJson(res, { ok: true, executed: false, ...refInfo, decision: localOutcome.decision }, 200, req);
          return true;
        }
        const localResponse = forgeRedactText(localOutcome.result.content).text;
        deps.runtime.localDispatches.set(localOutcome.decision.dispatchId, {
          workspaceKey: normalizeWorkspaceKey(activeWs),
          taskRef: taskRef!,
          // The response feeds the stall's last local attempt (capped at 4 KB there too).
          response: localResponse.slice(0, 4 * 1024),
          at: Date.now(),
        });
        pruneFeastLocalDispatches(deps.runtime.localDispatches);
        deps.runtime.state.save();
        sendJson(
          res,
          {
            ok: true,
            executed: true,
            ...refInfo,
            decision: localOutcome.decision,
            dispatch: {
              dispatchId: localOutcome.decision.dispatchId,
              local: true,
              providerId: machine.providerId,
              model: machine.model,
              response: localResponse,
              ...(localOutcome.result.usage ? { usage: localOutcome.result.usage } : {}),
            },
          },
          200,
          req,
        );
        return true;
      }
      frontierPreflight(preview.providerId!, env);
      const prompt = forgeRedactText(task!).text;
      const attempt = localAttempt !== undefined ? forgeRedactText(localAttempt).text : undefined;
      let outcome: Awaited<ReturnType<typeof router.dispatchWithGate<{ content: string; usage?: { inputTokens?: number; outputTokens?: number } }>>>;
      try {
        outcome = await router.dispatchWithGate(input, {
          // The teacher sees what failed: the redacted last local attempt is appended (as on the
          // Task DAG path). The stored artifact prompt stays the task alone (distillation pair).
          invokeFrontier: (d) => callFrontier(d, feastFrontierPrompt(prompt, attempt), env),
          // Spend is reconciled to the provider-reported usage (the reservation stays otherwise).
          usage: (r) => r.usage,
          lineage: (r) => ({
            promptSha256: feastSha256(prompt),
            // Hash what is stored (the redacted response) so capture can verify it.
            responseSha256: feastSha256(forgeRedactText(r.content).text),
            ...(attempt !== undefined ? { localAttemptSha256: feastSha256(attempt) } : {}),
          }),
        }, pool);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new FeastHttpError(502, FEAST_DISPATCH_FAILED_CODE, `Frontier dispatch failed: ${forgeRedactText(msg).text.slice(0, 300)}`);
      }
      const { decision, result } = outcome;
      if (!result || !decision.dispatchId) {
        sendJson(res, { ok: true, executed: false, ...refInfo, decision }, 200, req);
        return true;
      }
      const response = forgeRedactText(result.content).text;
      storeArtifact(deps.runtime, {
        dispatchId: decision.dispatchId,
        workspaceId: activeWs,
        providerId: decision.providerId!,
        model: decision.model!,
        prompt,
        response,
        ...(attempt !== undefined ? { localAttempt: attempt } : {}),
        createdAt: new Date().toISOString(),
      });
      sendJson(
        res,
        {
          ok: true,
          executed: true,
          ...refInfo,
          decision,
          dispatch: {
            dispatchId: decision.dispatchId,
            ...(() => {
              const rec = router.getDispatchRecord(decision.dispatchId!);
              return rec ? { reservedCostUsd: rec.reservedCostUsd, actualCostUsd: rec.actualCostUsd, costBasis: rec.costBasis } : {};
            })(),
            providerId: decision.providerId,
            model: decision.model,
            response,
            ...(result.usage ? { usage: result.usage } : {}),
            promptRedacted: prompt !== task,
          },
        },
        200,
        req,
      );
      return true;
    }

    // ── POST /api/feast/local-outcome ────────────────────────────────────────
    // The owner reviews a REAL local execution (a completed local ledger dispatch of this
    // workspace): `solved: false` records one server-side stall for its taskRef (idempotent).
    if (path === '/api/feast/local-outcome' && method === 'POST') {
      const b = await readFeastBody(ctx, ['workspaceId', 'dispatchId', 'solved']);
      if (!b) return true;
      pinWorkspace(b.workspaceId, activeWs, 'workspaceId');
      const dispatchId = reqString(b.dispatchId, 'dispatchId', 64);
      if (typeof b.solved !== 'boolean') bad('solved must be a boolean.');
      const local = deps.runtime.localDispatches.get(dispatchId);
      const rec = router.getDispatchRecord(dispatchId);
      if (!local || !rec || rec.action !== 'local' || rec.status !== 'completed' || local.workspaceKey !== normalizeWorkspaceKey(activeWs)) {
        throw new FeastHttpError(404, FEAST_DISPATCH_NOT_FOUND_CODE, `No completed local dispatch '${dispatchId.slice(0, 64)}' in this workspace.`);
      }
      const entry = liveStall(deps.runtime, activeWs, local.taskRef);
      if (entry?.dispatchIds.has(dispatchId)) {
        throw new FeastHttpError(409, FEAST_OUTCOME_ALREADY_REPORTED_CODE, 'An outcome was already recorded for this local dispatch.');
      }
      const stalls = b.solved
        ? (entry?.count ?? 0)
        : recordStall(deps.runtime, activeWs, local.taskRef, dispatchId, local.response);
      if (b.solved) {
        // Mark as reviewed without counting a stall.
        const e = liveStall(deps.runtime, activeWs, local.taskRef) ?? { count: 0, dispatchIds: new Set<string>(), updatedAt: Date.now() };
        e.dispatchIds.add(dispatchId);
        e.updatedAt = Date.now();
        deps.runtime.stalls.set(stallKey(activeWs, local.taskRef), e);
        pruneFeastStalls(deps.runtime.stalls);
        deps.runtime.state.save();
      }
      sendJson(res, { ok: true, taskRef: local.taskRef, solved: b.solved, stalls }, 200, req);
      return true;
    }

    // ── POST /api/feast/distillation/export ──────────────────────────────────
    // Export re-check at the moment of export: every requested pair goes through the distiller's
    // `assertEligibleForExport` (stored identity + live permissions); ineligible pairs are refused.
    if (path === '/api/feast/distillation/export' && method === 'POST') {
      const b = await readFeastBody(ctx, ['workspaceId', 'pairIds']);
      if (!b) return true;
      if (refuseWithoutOperator(ctx, deps.operator, 'Exporting distillation pairs')) return true;
      pinWorkspace(b.workspaceId, activeWs, 'workspaceId');
      const pairIds = reqStringArray(b.pairIds, 'pairIds', 200);
      if (pairIds.length === 0) bad('pairIds must name at least one pair.');
      const rows: Array<Record<string, unknown>> = [];
      const refused: Array<{ pairId: string; code: string; error: string }> = [];
      for (const pairId of [...new Set(pairIds)]) {
        try {
          const p = distiller.assertEligibleForExport(pairId, activeWs);
          rows.push({
            pairId: p.pairId,
            format: p.format,
            prompt: p.prompt,
            chosen: p.chosen,
            ...(p.rejected !== undefined ? { rejected: p.rejected } : {}),
            providerId: p.providerId,
            modelId: p.modelId,
            sourceLineageId: p.sourceLineageId,
          });
        } catch (err) {
          if (err instanceof ForgeError) refused.push({ pairId: pairId.slice(0, 64), code: err.code, error: err.message.slice(0, 300) });
          else throw err;
        }
      }
      if (rows.length === 0) {
        sendJson(res, { ok: false, code: 'DISTILLATION_PERMISSION_DENIED', error: 'No requested pair is eligible for export.', refused }, 403, req);
        return true;
      }
      sendJson(res, { ok: true, exported: rows.length, rows, refused }, 200, req);
      return true;
    }

    // ── GET /api/feast/dispatches ────────────────────────────────────────────
    if (path === '/api/feast/dispatches' && method === 'GET') {
      strictQuery(url, [...PAGING_QUERY]);
      const records = router.listDispatchRecords(activeWs).reverse().map((r) => ({ ...r, captureAvailable: deps.runtime.artifacts.has(r.dispatchId) }));
      sendJson(res, { ok: true, ...paginate(records, url) }, 200, req);
      return true;
    }

    // ── POST /api/feast/distillation/capture ─────────────────────────────────
    if (path === '/api/feast/distillation/capture' && method === 'POST') {
      const b = await readFeastBody(ctx, ['workspaceId', 'dispatchId', 'format', 'verification']);
      if (!b) return true;
      pinWorkspace(b.workspaceId, activeWs, 'workspaceId');
      const dispatchId = reqString(b.dispatchId, 'dispatchId', 64);
      if (b.format !== 'dpo' && b.format !== 'sft') bad("format must be 'dpo' or 'sft'.");
      const v = b.verification;
      if (!v || typeof v !== 'object' || Array.isArray(v)) bad('verification must be an object { verified, method, verifiedBy, evidence? }.');
      const vr = v as Record<string, unknown>;
      const extra = Object.keys(vr).filter((k) => !['verified', 'method', 'verifiedBy', 'evidence'].includes(k));
      if (extra.length) bad(`Unknown verification field(s): ${extra.join(', ')}.`);
      if (typeof vr.verified !== 'boolean') bad('verification.verified must be a boolean.');
      if (vr.method !== 'human-review' && vr.method !== 'tests-passed' && vr.method !== 'verifier') bad("verification.method must be 'human-review', 'tests-passed' or 'verifier'.");
      // A human-review verification IS owner consent: an agent cannot assert it for its own output.
      if (vr.method === 'human-review' && refuseWithoutOperator(ctx, deps.operator, 'Capturing a human-review distillation pair')) return true;
      const verifiedBy = reqString(vr.verifiedBy, 'verification.verifiedBy', 200);
      let evidence: { verifierId: string; resultDigest: string } | undefined;
      if (vr.evidence !== undefined) {
        const ev = vr.evidence;
        if (!ev || typeof ev !== 'object' || Array.isArray(ev)) bad('verification.evidence must be an object { verifierId, resultDigest }.');
        const er = ev as Record<string, unknown>;
        const evExtra = Object.keys(er).filter((k) => k !== 'verifierId' && k !== 'resultDigest');
        if (evExtra.length) bad(`Unknown verification.evidence field(s): ${evExtra.join(', ')}.`);
        const verifierId = reqString(er.verifierId, 'verification.evidence.verifierId', 200);
        if (typeof er.resultDigest !== 'string' || !/^[0-9a-f]{64}$/.test(er.resultDigest)) bad('verification.evidence.resultDigest must be a sha256 hex digest.');
        evidence = { verifierId, resultDigest: er.resultDigest as string };
      }
      const art = deps.runtime.artifacts.get(dispatchId);
      if (!art || normalizeWorkspaceKey(art.workspaceId) !== normalizeWorkspaceKey(activeWs)) {
        throw new FeastHttpError(404, FEAST_DISPATCH_NOT_FOUND_CODE, `No completed frontier dispatch '${dispatchId.slice(0, 64)}' in this workspace.`);
      }
      const result = distiller.captureDistillationPair({
        lineageId: dispatchId,
        format: b.format,
        prompt: art.prompt,
        ...(art.localAttempt !== undefined ? { localAttempt: art.localAttempt } : {}),
        frontierRescue: art.response,
        verification: { verified: vr.verified, method: vr.method, verifiedBy, ...(evidence ? { evidence } : {}) },
      });
      if (!result.captured) {
        const status = result.code === 'DISTILLATION_INVALID_INPUT' ? 400 : 403;
        sendJson(
          res,
          { ok: false, captured: false, code: result.code, error: `Distillation pair not captured: ${result.reason}.`, reasons: (result.reason ?? '').split(',') },
          status,
          req,
        );
        return true;
      }
      sendJson(res, { ok: true, captured: true, pair: result.pair, pairsCaptured: distiller.countPairs(activeWs) }, 201, req);
      return true;
    }

    // ── POST /api/feast/distillation/materialize ─────────────────────────────
    // Re-checks every pair for training (live permissions + lineage) and compiles the eligible ones
    // into a Forge dataset whose rows start with `permittedUses: ['background-capture']` only;
    // training / export rights need the separate `/api/forge/datasets/:id/permit` approval.
    if (path === '/api/feast/distillation/materialize' && method === 'POST') {
      const b = await readFeastBody(ctx, ['workspaceId', 'datasetId']);
      if (!b) return true;
      if (refuseWithoutOperator(ctx, deps.operator, 'Materializing a distillation dataset')) return true;
      pinWorkspace(b.workspaceId, activeWs, 'workspaceId');
      let datasetId: string | undefined;
      if (b.datasetId !== undefined) {
        if (typeof b.datasetId !== 'string' || !DATASET_ID_RE.test(b.datasetId)) bad('datasetId must be a lowercase slug (≤ 64 chars).');
        datasetId = b.datasetId;
      }
      const result = distiller.materializeDataset(activeWs, datasetId ? { datasetId } : {});
      if (!result.dataset) {
        sendJson(
          res,
          {
            ok: false,
            code: FEAST_NO_ELIGIBLE_PAIRS_CODE,
            error: 'No distillation pair is currently eligible for training; nothing was materialized.',
            included: [],
            excluded: result.excluded,
          },
          409,
          req,
        );
        return true;
      }
      const m = result.dataset.manifest;
      sendJson(
        res,
        {
          ok: true,
          datasetId: result.dataset.datasetId,
          manifestDigest: m.manifestDigest,
          rowCounts: m.rowCounts,
          splitCounts: m.splitCounts,
          permittedUses: [...new Set(m.lineage.flatMap((r) => [...r.permittedUses]))],
          included: result.included,
          excluded: result.excluded,
        },
        201,
        req,
      );
      return true;
    }

    // ── GET /api/feast/distillation/pairs ────────────────────────────────────
    if (path === '/api/feast/distillation/pairs' && method === 'GET') {
      strictQuery(url, ['includeQuarantined', ...PAGING_QUERY]);
      const inc = url.searchParams.get('includeQuarantined');
      if (inc !== null && !['0', '1', 'true', 'false'].includes(inc)) bad('includeQuarantined must be 0/1/true/false.');
      const pairs = distiller.listPairs(activeWs, { includeQuarantined: inc === '1' || inc === 'true' }).map((p) => ({
        pairId: p.pairId,
        providerId: p.providerId,
        modelId: p.modelId,
        sourceLineageId: p.sourceLineageId,
        format: p.format,
        status: p.status,
        ...(p.quarantineReason ? { quarantineReason: p.quarantineReason } : {}),
        verification: p.verification,
        createdAt: p.createdAt,
        promptPreview: p.prompt.slice(0, 200),
        training: distiller.assessPair(p.pairId, 'training', activeWs),
        export: distiller.assessPair(p.pairId, 'export', activeWs),
      }));
      sendJson(res, { ok: true, workspaceId: activeWs, ...paginate(pairs, url) }, 200, req);
      return true;
    }

    // ── GET / POST /api/feast/distillation/provider-terms ────────────────────
    if (path === '/api/feast/distillation/provider-terms' && method === 'GET') {
      strictQuery(url, [...PAGING_QUERY]);
      sendJson(res, { ok: true, ...paginate(deps.runtime.providerTerms.list(), url) }, 200, req);
      return true;
    }
    if (path === '/api/feast/distillation/provider-terms' && method === 'POST') {
      const b = await readFeastBody(ctx, ['providerId', 'modelId', 'training', 'export', 'attestedBy', 'revoke']);
      if (!b) return true;
      // Attesting provider terms is owner consent; revoking an attestation is narrowing (stays open).
      if (b.revoke !== true && refuseWithoutOperator(ctx, deps.operator, 'Attesting provider terms')) return true;
      const providerId = reqString(b.providerId, 'providerId', 64).toLowerCase();
      if (providerId === LOCAL_DETERMINISTIC_PROVIDER_ID) bad('The deterministic local-tools attestation is fixed.');
      if (!isFeastFrontierProviderId(providerId)) bad(`providerId '${providerId.slice(0, 40)}' is not a frontier provider.`);
      const modelId = b.modelId === undefined ? undefined : reqString(b.modelId, 'modelId', 128);
      if (optBool(b.revoke, 'revoke', false)) {
        if (b.training !== undefined || b.export !== undefined || b.attestedBy !== undefined) bad('revoke cannot be combined with training / export / attestedBy.');
        const before = distiller.listPairs(activeWs, { includeQuarantined: true }).filter((p) => p.status === 'quarantined').length;
        const revoked = deps.runtime.providerTerms.revoke(providerId, modelId);
        deps.runtime.state.save();
        const after = distiller.listPairs(activeWs, { includeQuarantined: true }).filter((p) => p.status === 'quarantined').length;
        sendJson(res, { ok: true, revoked, quarantinedPairs: after - before }, 200, req);
        return true;
      }
      const perm = (v: unknown, name: string): boolean | 'unknown' => {
        if (v !== true && v !== false && v !== 'unknown') bad(`${name} must be true, false or "unknown".`);
        return v as boolean | 'unknown';
      };
      const attestation = deps.runtime.providerTerms.attest({
        providerId,
        modelId: modelId ?? '*',
        training: perm(b.training, 'training'),
        export: perm(b.export, 'export'),
        attestedBy: reqString(b.attestedBy, 'attestedBy', 200),
      });
      deps.runtime.state.save();
      sendJson(res, { ok: true, attestation }, 200, req);
      return true;
    }

    // ── GET /api/loop/red-blue/findings ──────────────────────────────────────
    if (path === '/api/loop/red-blue/findings' && method === 'GET') {
      strictQuery(url, ['reviewState', ...PAGING_QUERY]);
      const state = url.searchParams.get('reviewState');
      if (state !== null && !['pending_review', 'approved', 'rejected'].includes(state)) bad('reviewState must be pending_review, approved or rejected.');
      const ws = normalizeWorkspaceKey(activeWs);
      const sweeps = deps.runtime.sweeps.filter((s) => normalizeWorkspaceKey(s.workspaceDir) === ws);
      const sweepIds = new Set(sweeps.map((s) => s.sweepId));
      const items = deps.runtime.findings.filter((f) => sweepIds.has(f.sweepId) && (state === null || f.reviewState === state));
      sendJson(res, { ok: true, ...paginate(items, url), sweeps: sweeps.slice(0, 20) }, 200, req);
      return true;
    }

    // ── GET /api/loop/red-blue/targets ───────────────────────────────────────
    if (path === '/api/loop/red-blue/targets' && method === 'GET') {
      strictQuery(url, []);
      sendJson(
        res,
        {
          ok: true,
          workspaceDir: activeWs,
          kinds: [
            { kind: 'cbom-inventory', label: 'Cryptography inventory (CBOM)' },
            { kind: 'soc-policy', label: 'SOC detection-rule validation' },
            { kind: 'regression-suite', label: 'Regression suite (sandboxed, no network)' },
          ],
          targets: listRedBlueTargetOptions(activeWs),
        },
        200,
        req,
      );
      return true;
    }

    // ── POST /api/loop/red-blue/start ────────────────────────────────────────
    if (path === '/api/loop/red-blue/start' && method === 'POST') {
      const b = await readFeastBody(ctx, ['workspaceDir', 'targets', 'budgetCapUsd']);
      if (!b) return true;
      pinWorkspace(b.workspaceDir, activeWs, 'workspaceDir', true);
      if (typeof b.budgetCapUsd !== 'number' || !Number.isFinite(b.budgetCapUsd)) bad('budgetCapUsd must be a finite number.');
      if (!Array.isArray(b.targets) || b.targets.length === 0 || b.targets.length > 20) bad('targets must be a non-empty array (≤ 20).');
      const targets: RedBlueTargetCheck[] = [];
      for (const raw of b.targets) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('Each target must be an object.');
        const t = raw as Record<string, unknown>;
        const extra = Object.keys(t).filter((k) => !['id', 'kind', 'target'].includes(k));
        if (extra.length) bad(`Unknown target field(s): ${extra.join(', ')}.`);
        const id = reqString(t.id, 'target.id', 64);
        const target = reqString(t.target, 'target.target', 1024);
        if (typeof t.kind !== 'string' || !VALID_RED_BLUE_KINDS.has(t.kind as RedBlueTargetCheck['kind'])) {
          bad('target.kind must be "cbom-inventory", "soc-policy" or "regression-suite".');
        }
        targets.push({ id, kind: t.kind as RedBlueTargetCheck['kind'], target });
      }
      const sweep = await runDefensiveRedBlueSweep({
        workspaceDir: activeWs,
        targets,
        budgetCapUsd: b.budgetCapUsd,
        ...(deps.regressionSandbox ? { regressionSandbox: deps.regressionSandbox } : {}),
      });
      deps.runtime.sweeps.unshift(sweep);
      if (deps.runtime.sweeps.length > 50) deps.runtime.sweeps.length = 50;
      deps.runtime.findings.unshift(...sweep.findings);
      if (deps.runtime.findings.length > 500) deps.runtime.findings.length = 500;
      sendJson(res, { ok: true, sweep, findings: sweep.findings, skippedTargets: sweep.skippedTargets }, 200, req);
      return true;
    }

    // ── POST /api/loop/red-blue/findings/:id/review ──────────────────────────
    const reviewParams = matchRoute('/api/loop/red-blue/findings/:id/review', path);
    if (reviewParams && method === 'POST') {
      const b = await readFeastBody(ctx, ['decision', 'reviewer', 'note']);
      if (!b) return true;
      // An approved finding becomes training-eligible: the review is the owner's.
      if (refuseWithoutOperator(ctx, deps.operator, 'Reviewing a Red/Blue finding')) return true;
      if (b.decision !== 'approve' && b.decision !== 'reject') bad("decision must be 'approve' or 'reject'.");
      const reviewer = reqString(b.reviewer, 'reviewer', 200);
      const note = b.note === undefined ? undefined : typeof b.note === 'string' && b.note.length <= 1000 ? b.note : bad('note must be a string (≤ 1000 chars).');
      const idx = deps.runtime.findings.findIndex((f) => f.findingId === reviewParams.id);
      const finding = idx >= 0 ? deps.runtime.findings[idx] : undefined;
      const sweep = finding ? deps.runtime.sweeps.find((s) => s.sweepId === finding.sweepId) : undefined;
      if (!finding || !sweep || normalizeWorkspaceKey(sweep.workspaceDir) !== normalizeWorkspaceKey(activeWs)) {
        throw new FeastHttpError(404, FEAST_FINDING_NOT_FOUND_CODE, 'Finding not found in this workspace.');
      }
      const tool = sweep.checks.find((c) => c.checkId === finding.checkId)?.tool ?? finding.kind;
      const reviewed = reviewRedBlueFinding(finding, { decision: b.decision, reviewer, ...(note ? { note } : {}) }, () =>
        // Same distillation eligibility rules (AC2): the producing tool is a deterministic local tool.
        distiller.assessContext({ workspaceId: activeWs, providerId: LOCAL_DETERMINISTIC_PROVIDER_ID, modelId: tool }, 'training'),
      );
      deps.runtime.findings[idx] = reviewed;
      const inSweep = sweep.findings.findIndex((f) => f.findingId === reviewed.findingId);
      if (inSweep >= 0) sweep.findings[inSweep] = reviewed;
      sendJson(res, { ok: true, finding: reviewed }, 200, req);
      return true;
    }

    // ── GET /api/providers/xai/models ────────────────────────────────────────
    if (path === '/api/providers/xai/models' && method === 'GET') {
      strictQuery(url, []);
      const discover = deps.discoverXaiModels ?? listXaiModels;
      const result = await discover({
        apiKey: env.XAI_API_KEY,
        baseUrl: env.XAI_BASE_URL,
        timeoutMs: 3_000,
      });
      sendJson(res, { ok: true, provider: 'xai-compatible', ...result }, 200, req);
      return true;
    }

    sendJson(res, { ok: false, code: FEAST_ROUTE_NOT_FOUND_CODE, error: `Unknown Feast route: ${method} ${path}` }, 404, req);
    return true;
  } catch (err) {
    if (err instanceof FeastHttpError || err instanceof FeastPolicyError || err instanceof RedBlueError) {
      sendJson(res, { ok: false, code: err.code, error: err.message }, err.statusCode, req);
      return true;
    }
    if (err instanceof ForgeError) {
      sendJson(res, { ok: false, code: err.code, error: err.message }, err.status, req);
      return true;
    }
    const msg = err instanceof Error ? err.message : String(err);
    sendJson(res, { ok: false, code: FEAST_INTERNAL_ERROR_CODE, error: forgeRedactText(msg).text.slice(0, 300) }, 500, req);
    return true;
  }
}
