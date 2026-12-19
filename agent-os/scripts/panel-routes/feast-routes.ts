// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Sprint 37.4.0 (`AO-37D` — `/api/feast/*`,
 * `/api/loop/red-blue/*`, `/api/providers/xai/*`, and `/api/v1/agent-lobby/lobbies/:id/watercooler`).
 *
 * Security invariants:
 * - Every route enforces the loopback Host/Origin guard (`isAllowedLocalMutation`) and is refused
 *   on hosted surfaces (`403 FEAST_HOSTED_DENIED`) strictly BEFORE reading the request body or
 *   touching router / watercooler / sweep state.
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
  createDefaultProviderTermsRegistry,
  forgeRedactText,
  type ProviderTermsRegistry,
  type WorkspaceDistillationPermissions,
} from '@agent-os/forge';
import {
  FeastPolicyError,
  HybridFeastRouter,
  WatercoolerBus,
  WatercoolerError,
  feastSha256,
  isFeastFrontierProviderId,
  normalizeFeastWorkspaceId,
  type FeastFrontierProviderId,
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
  GeminiCompatibleProvider,
  OpenAICompatibleProvider,
  XaiCompatibleProvider,
  listXaiModels,
  loadProviderConfigsFromEnv,
} from '@agent-os/providers';
import {
  FEAST_DEFAULT_FRONTIER_ROLES,
  FEAST_DEFAULT_LOCAL_ROLES,
  frontierBaseUrl,
  frontierKeyEnv,
  isKeySafeBaseUrl,
  probeFeastTopology,
  type FeastTopologySnapshot,
} from './feast-topology.js';
import type { PanelRouteContext } from './types.js';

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

export const FEAST_DEFAULT_LOBBY_ID = 'local-feast-lobby' as const;
export const FEAST_DEFAULT_ROOM_ID = 'general' as const;
export const FEAST_DEFAULT_OPERATOR_ID = 'local-operator' as const;

/** Live topology probes are cached per workspace for this long (`?refresh=1` bypasses it). */
export const FEAST_TOPOLOGY_TTL_MS = 15_000;
const MAX_TASK_BYTES = 32 * 1024;
const MAX_ARTIFACTS = 200;
const FRONTIER_TIMEOUT_MS = 60_000;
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
  watercooler: WatercoolerBus;
  sweeps: RedBlueSweepResult[];
  findings: RedBlueFinding[];
  rooms: Set<string>;
  distiller: TeacherStudentDistiller;
  providerTerms: ProviderTermsRegistry;
  artifacts: Map<string, FeastDispatchArtifact>;
  topologyCache: Map<string, { snapshot: FeastTopologySnapshot; at: number }>;
  topologyInflight: Map<string, Promise<FeastTopologySnapshot>>;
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
}

export interface FeastRuntimeOptions {
  /** The Panel's Forge permission store (background-capture grants). */
  permissionStore?: ForgePermissionStore;
  /** The Panel's Forge background-capture queue (`capture.json` toggle). */
  captureQueue?: { isEnabled(workspaceDir: string): boolean };
  providerTerms?: ProviderTermsRegistry;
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
  const router = new HybridFeastRouter();
  const permissionStore = opts.permissionStore ?? new ForgePermissionStore();
  const captureQueue = opts.captureQueue ?? new ForgeBackgroundCaptureQueue({ permissionStore });
  const providerTerms = opts.providerTerms ?? createDefaultProviderTermsRegistry();
  const distiller = new TeacherStudentDistiller({
    captureQueue,
    permissionStore,
    providerTerms,
    workspacePermissions: (ws) => feastWorkspacePermissions(router, ws),
    lineage: {
      // Only real, frontier dispatch ledger records are valid lineage.
      getLineage: (id) => {
        const r = router.getDispatchRecord(id);
        if (!r || r.action !== 'frontier') return null;
        return {
          lineageId: r.dispatchId,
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

  const wsId = resolvePath(defaultWorkspaceDir || '.');
  ensureFeastPolicy(router, wsId);

  const watercooler = new WatercoolerBus();
  watercooler.grantMembership(FEAST_DEFAULT_ROOM_ID, FEAST_DEFAULT_OPERATOR_ID);
  watercooler.grantMembership('security', FEAST_DEFAULT_OPERATOR_ID);
  watercooler.grantMembership('architecture', FEAST_DEFAULT_OPERATOR_ID);

  return {
    router,
    watercooler,
    sweeps: [],
    findings: [],
    rooms: new Set([FEAST_DEFAULT_ROOM_ID, 'security', 'architecture']),
    distiller,
    providerTerms,
    artifacts: new Map(),
    topologyCache: new Map(),
    topologyInflight: new Map(),
  };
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
    path.startsWith('/api/providers/xai/') ||
    /^\/api\/v1\/agent-lobby\/lobbies\/[^/]+\/watercooler(?:\/members)?$/.test(path)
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

async function assertKnownModel(deps: FeastRouteDeps, providerId: string, model: string): Promise<void> {
  if (providerId !== 'xai-compatible') return;
  const { models } = await xaiModelIds(deps);
  if (!models.includes(model)) {
    throw new FeastHttpError(400, FEAST_INVALID_MODEL_CODE, `Grok model '${model.slice(0, 80)}' is not in the discovered xAI model list.`);
  }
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

/** One real completion through a fresh provider instance (BYOK key read from the local env). */
async function callFrontier(
  decision: FeastRouteDecision,
  prompt: string,
  env: NodeJS.ProcessEnv,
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
      {
        role: 'system',
        content:
          'You are a frontier teacher reviewing work from a local student agent. Answer the task directly and concisely. Secrets in the input have been redacted.',
      },
      { role: 'user', content: prompt },
    ],
    maxOutputTokens: 2048,
    signal: AbortSignal.timeout(FRONTIER_TIMEOUT_MS),
  });
  if (typeof result?.content !== 'string' || !result.content.trim()) throw new Error(`${providerId} returned an empty completion.`);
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
  // the request body or touching any router, watercooler, or sweep state.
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
        error: 'Local Hybrid Feast, Watercooler admin, Red/Blue sweep, and provider discovery routes are disabled on hosted surfaces.',
      },
      403,
      req,
    );
    return true;
  }

  const { router, watercooler, distiller } = deps.runtime;
  const activeWs = resolvePath(deps.getActiveWorkspaceDir() || '.');
  const env = deps.env ?? process.env;

  try {
    ensureFeastPolicy(router, activeWs);

    // ── GET /api/feast/topology ──────────────────────────────────────────────
    if (path === '/api/feast/topology' && method === 'GET') {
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
          rooms: [...deps.runtime.rooms],
          ...paginate(agents, url),
        },
        200,
        req,
      );
      return true;
    }

    // ── GET /api/feast/policies ──────────────────────────────────────────────
    if (path === '/api/feast/policies' && method === 'GET') {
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
      const workspaceId = pinWorkspace(b.workspaceId, activeWs, 'workspaceId', true);
      const allowFrontierReview = optBool(b.allowFrontierReview, 'allowFrontierReview', false);
      const permittedDestinations = reqStringArray(b.permittedDestinations, 'permittedDestinations', 8).map((d) => d.trim().toLowerCase()).filter(Boolean);
      if (permittedDestinations.some((d) => !isFeastFrontierProviderId(d))) {
        bad(`permittedDestinations may only contain: anthropic-compatible, openai-compatible, gemini-compatible, xai-compatible.`);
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
      ]);
      if (!b) return true;
      const workspaceId = pinWorkspace(b.workspaceId, activeWs, 'workspaceId', true);
      const input: FeastRouteTaskInput = {
        workspaceId,
        role: reqString(b.role, 'role', 64),
        retriesSoFar: reqNonNegInt(b.retriesSoFar, 'retriesSoFar', 1000),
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
      const execute = optBool(b.execute, 'execute', false);
      let task: string | undefined;
      let localAttempt: string | undefined;
      if (execute) {
        task = reqString(b.task, 'task', MAX_TASK_BYTES);
        if (b.localAttempt !== undefined) localAttempt = reqString(b.localAttempt, 'localAttempt', MAX_TASK_BYTES);
      } else if (b.task !== undefined || b.localAttempt !== undefined) {
        bad('task / localAttempt are only accepted with execute: true.');
      }

      // Route among live agents only.
      await liveTopology(deps, activeWs, false);
      if (!execute) {
        sendJson(res, { ok: true, executed: false, decision: router.routeTask(input) }, 200, req);
        return true;
      }

      const preview = router.routeTask(input);
      if (preview.action !== 'frontier') {
        // Refused, local or paused: zero provider calls. Local execution is the agent runtime's job.
        sendJson(res, { ok: true, executed: false, decision: preview }, 200, req);
        return true;
      }
      frontierPreflight(preview.providerId!, env);
      const prompt = forgeRedactText(task!).text;
      const attempt = localAttempt !== undefined ? forgeRedactText(localAttempt).text : undefined;
      let outcome: Awaited<ReturnType<typeof router.dispatchWithGate<{ content: string; usage?: { inputTokens?: number; outputTokens?: number } }>>>;
      try {
        outcome = await router.dispatchWithGate(input, {
          invokeFrontier: (d) => callFrontier(d, prompt, env),
          lineage: (r) => ({
            promptSha256: feastSha256(prompt),
            // Hash what is stored (the redacted response) so capture can verify it.
            responseSha256: feastSha256(forgeRedactText(r.content).text),
            ...(attempt !== undefined ? { localAttemptSha256: feastSha256(attempt) } : {}),
          }),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new FeastHttpError(502, FEAST_DISPATCH_FAILED_CODE, `Frontier dispatch failed: ${forgeRedactText(msg).text.slice(0, 300)}`);
      }
      const { decision, result } = outcome;
      if (!result || !decision.dispatchId) {
        sendJson(res, { ok: true, executed: false, decision }, 200, req);
        return true;
      }
      const response = forgeRedactText(result.content).text;
      deps.runtime.artifacts.set(decision.dispatchId, {
        dispatchId: decision.dispatchId,
        workspaceId: activeWs,
        providerId: decision.providerId!,
        model: decision.model!,
        prompt,
        response,
        ...(attempt !== undefined ? { localAttempt: attempt } : {}),
        createdAt: new Date().toISOString(),
      });
      while (deps.runtime.artifacts.size > MAX_ARTIFACTS) {
        const oldest = deps.runtime.artifacts.keys().next().value;
        if (oldest === undefined) break;
        deps.runtime.artifacts.delete(oldest);
      }
      sendJson(
        res,
        {
          ok: true,
          executed: true,
          decision,
          dispatch: {
            dispatchId: decision.dispatchId,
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

    // ── GET /api/feast/dispatches ────────────────────────────────────────────
    if (path === '/api/feast/dispatches' && method === 'GET') {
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
      if (!v || typeof v !== 'object' || Array.isArray(v)) bad('verification must be an object { verified, method, verifiedBy }.');
      const vr = v as Record<string, unknown>;
      const extra = Object.keys(vr).filter((k) => !['verified', 'method', 'verifiedBy'].includes(k));
      if (extra.length) bad(`Unknown verification field(s): ${extra.join(', ')}.`);
      if (typeof vr.verified !== 'boolean') bad('verification.verified must be a boolean.');
      if (vr.method !== 'human-review' && vr.method !== 'tests-passed' && vr.method !== 'verifier') bad("verification.method must be 'human-review', 'tests-passed' or 'verifier'.");
      const verifiedBy = reqString(vr.verifiedBy, 'verification.verifiedBy', 200);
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
        verification: { verified: vr.verified, method: vr.method, verifiedBy },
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

    // ── GET /api/feast/distillation/pairs ────────────────────────────────────
    if (path === '/api/feast/distillation/pairs' && method === 'GET') {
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
      sendJson(res, { ok: true, ...paginate(deps.runtime.providerTerms.list(), url) }, 200, req);
      return true;
    }
    if (path === '/api/feast/distillation/provider-terms' && method === 'POST') {
      const b = await readFeastBody(ctx, ['providerId', 'modelId', 'training', 'export', 'attestedBy', 'revoke']);
      if (!b) return true;
      const providerId = reqString(b.providerId, 'providerId', 64).toLowerCase();
      if (providerId === LOCAL_DETERMINISTIC_PROVIDER_ID) bad('The deterministic local-tools attestation is fixed.');
      if (!isFeastFrontierProviderId(providerId)) bad(`providerId '${providerId.slice(0, 40)}' is not a frontier provider.`);
      const modelId = b.modelId === undefined ? undefined : reqString(b.modelId, 'modelId', 128);
      if (optBool(b.revoke, 'revoke', false)) {
        if (b.training !== undefined || b.export !== undefined || b.attestedBy !== undefined) bad('revoke cannot be combined with training / export / attestedBy.');
        const before = distiller.listPairs(activeWs, { includeQuarantined: true }).filter((p) => p.status === 'quarantined').length;
        const revoked = deps.runtime.providerTerms.revoke(providerId, modelId);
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
      sendJson(res, { ok: true, attestation }, 200, req);
      return true;
    }

    // ── POST /api/v1/agent-lobby/lobbies/:id/watercooler/members ─────────────
    const wcMembersParams = matchRoute('/api/v1/agent-lobby/lobbies/:id/watercooler/members', path);
    if (wcMembersParams && method === 'POST') {
      const parsed = await readStrictJsonBody(ctx);
      if (!parsed.ok) return true;
      const b = parsed.body;
      const roomId = typeof b.roomId === 'string' ? b.roomId.trim() : '';
      const memberId = typeof b.memberId === 'string' ? b.memberId.trim() : '';
      const action = b.action;
      if (!roomId || !memberId || (action !== 'grant' && action !== 'revoke')) {
        sendJson(
          res,
          { ok: false, code: FEAST_INVALID_REQUEST_CODE, error: 'Required: roomId, memberId, action ("grant" | "revoke").' },
          400,
          req,
        );
        return true;
      }
      deps.runtime.rooms.add(roomId);
      if (action === 'grant') {
        watercooler.grantMembership(roomId, memberId);
      } else {
        watercooler.revokeMembership(roomId, memberId);
      }
      sendJson(
        res,
        { ok: true, lobbyId: wcMembersParams.id, roomId, memberId, member: watercooler.isMember(roomId, memberId) },
        200,
        req,
      );
      return true;
    }

    // ── GET / POST /api/v1/agent-lobby/lobbies/:id/watercooler ───────────────
    const wcParams = matchRoute('/api/v1/agent-lobby/lobbies/:id/watercooler', path);
    if (wcParams && method === 'GET') {
      const roomId = url.searchParams.get('roomId')?.trim() || undefined;
      const memberId = (url.searchParams.get('memberId')?.trim() || FEAST_DEFAULT_OPERATOR_ID);
      const query = url.searchParams.get('query')?.trim() ?? '';
      const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
      const pageSize = Math.max(1, Math.min(200, Number.parseInt(url.searchParams.get('page_size') ?? '20', 10) || 20));
      if (query && roomId) {
        const recalled = watercooler.recallBeacons({ roomId, memberId, query, limit: pageSize });
        sendJson(res, { ok: true, data: recalled, total: recalled.length, page: 1, page_size: pageSize }, 200, req);
        return true;
      }
      const listed = watercooler.listBeacons({
        lobbyId: wcParams.id,
        memberId,
        roomId,
        page,
        pageSize,
      });
      sendJson(res, { ok: true, ...listed }, 200, req);
      return true;
    }

    if (wcParams && method === 'POST') {
      const parsed = await readStrictJsonBody(ctx);
      if (!parsed.ok) return true;
      const b = parsed.body;
      const roomId = typeof b.roomId === 'string' ? b.roomId.trim() : '';
      const summary = typeof b.summary === 'string' ? b.summary.trim() : '';
      const authorId =
        typeof b.authorId === 'string' && b.authorId.trim() ? b.authorId.trim() : FEAST_DEFAULT_OPERATOR_ID;
      if (!roomId || !summary || !isStringArray(b.tags)) {
        sendJson(
          res,
          { ok: false, code: FEAST_INVALID_REQUEST_CODE, error: 'Required: roomId, summary (1..280 chars), tags[].' },
          400,
          req,
        );
        return true;
      }
      deps.runtime.rooms.add(roomId);
      const result = await watercooler.publishBeacon({
        lobbyId: wcParams.id,
        roomId,
        authorId,
        summary,
        tags: b.tags,
      });
      sendJson(res, { ok: true, ...result }, 201, req);
      return true;
    }

    // ── GET /api/loop/red-blue/findings ──────────────────────────────────────
    if (path === '/api/loop/red-blue/findings' && method === 'GET') {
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
    if (err instanceof WatercoolerError) {
      sendJson(res, { ok: false, code: err.code, error: err.message }, err.statusCode, req);
      return true;
    }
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
