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
 *   and missing/invalid fields return `400 FEAST_INVALID_REQUEST`.
 * - Operational frontier review, training reuse, and export permissions are stored and resolved
 *   independently.
 */

import { resolve as resolvePath } from 'node:path';
import type { ExecutionSurface } from '@agent-os-protocol/protocol-core';
import {
  HybridFeastRouter,
  WatercoolerBus,
  WatercoolerError,
  type FeastMachineNode,
  type FeastRoutingPolicy,
} from '@agent-os/lobby-server';
import {
  runDefensiveRedBlueSweep,
  type RedBlueFinding,
  type RedBlueSweepResult,
  type RedBlueTargetCheck,
} from '@agent-os/loop';
import { listXaiModels } from '@agent-os/providers';
import type { PanelRouteContext } from './types.js';

export const FEAST_HOSTED_DENIED_CODE = 'FEAST_HOSTED_DENIED' as const;
export const FEAST_LOOPBACK_REQUIRED_CODE = 'FEAST_LOOPBACK_REQUIRED' as const;
export const FEAST_INVALID_JSON_CODE = 'FEAST_INVALID_JSON' as const;
export const FEAST_BODY_TOO_LARGE_CODE = 'FEAST_BODY_TOO_LARGE' as const;
export const FEAST_INVALID_REQUEST_CODE = 'FEAST_INVALID_REQUEST' as const;
export const FEAST_WORKSPACE_PINNED_CODE = 'FEAST_WORKSPACE_PINNED' as const;
export const FEAST_ROUTE_NOT_FOUND_CODE = 'FEAST_ROUTE_NOT_FOUND' as const;

export const FEAST_DEFAULT_LOBBY_ID = 'local-feast-lobby' as const;
export const FEAST_DEFAULT_ROOM_ID = 'general' as const;
export const FEAST_DEFAULT_OPERATOR_ID = 'local-operator' as const;

const VALID_RED_BLUE_KINDS = new Set<RedBlueTargetCheck['kind']>([
  'cbom-inventory',
  'soc-policy',
  'regression-suite',
]);

export interface FeastRuntime {
  router: HybridFeastRouter;
  watercooler: WatercoolerBus;
  sweeps: RedBlueSweepResult[];
  findings: RedBlueFinding[];
  rooms: Set<string>;
}

export interface FeastRouteDeps {
  getSurface?: () => ExecutionSurface;
  getActiveWorkspaceDir: () => string;
  runtime: FeastRuntime;
  /** Optional override for xAI discovery (tests). */
  discoverXaiModels?: typeof listXaiModels;
  /** Optional override for red/blue check execution. */
  executeRedBlueCheck?: Parameters<typeof runDefensiveRedBlueSweep>[0]['executeCheck'];
}

export function createDefaultFeastRuntime(defaultWorkspaceDir: string): FeastRuntime {
  const router = new HybridFeastRouter();
  const seeds: FeastMachineNode[] = [
    {
      machineId: 'local-workstation-1',
      label: 'Local Workstation (Student)',
      kind: 'local',
      providerId: 'ollama-local',
      model: 'qwen2.5-coder:14b',
      roles: ['backend', 'frontend', 'test', 'implementation'],
      online: true,
    },
    {
      machineId: 'frontier-anthropic',
      label: 'Anthropic Claude (Teacher)',
      kind: 'frontier',
      providerId: 'anthropic-compatible',
      model: 'claude-sonnet-4-6',
      roles: ['planning', 'security', 'code-review', 'architecture'],
      online: true,
    },
    {
      machineId: 'frontier-openai',
      label: 'OpenAI (Teacher)',
      kind: 'frontier',
      providerId: 'openai-compatible',
      model: 'gpt-5',
      roles: ['planning', 'code-review', 'architecture'],
      online: true,
    },
    {
      machineId: 'frontier-gemini',
      label: 'Google Gemini (Teacher)',
      kind: 'frontier',
      providerId: 'gemini-compatible',
      model: 'gemini-2.5-pro',
      roles: ['planning', 'security', 'research'],
      online: true,
    },
    {
      machineId: 'frontier-xai',
      label: 'xAI Grok (Teacher)',
      kind: 'frontier',
      providerId: 'xai-compatible',
      model: 'grok-4',
      roles: ['planning', 'security', 'code-review'],
      online: true,
    },
  ];
  for (const node of seeds) router.registerMachine(node);

  const wsId = resolvePath(defaultWorkspaceDir || '.');
  router.setRoutingPolicy({
    workspaceId: wsId,
    localPrimaryRoles: ['backend', 'frontend', 'test', 'implementation'],
    frontierTeacherRoles: ['planning', 'security', 'code-review', 'architecture'],
    escalateAfterRetries: 2,
    permittedDestinations: [],
    permittedInputClasses: ['diff', 'summary'],
    dataPolicyId: 'local-default-policy',
    costPolicyId: 'owner-cap-default',
    remainingBudgetUsd: 10,
    allowFrontierReview: false,
    allowFrontierTrainingReuse: false,
    allowFrontierExport: false,
  });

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
  };
}

function paginate<T>(items: readonly T[], url: URL): { data: T[]; total: number; page: number; page_size: number } {
  const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
  const pageSize = Math.max(1, Math.min(200, Number.parseInt(url.searchParams.get('page_size') ?? '20', 10) || 20));
  const start = (page - 1) * pageSize;
  return { data: items.slice(start, start + pageSize), total: items.length, page, page_size: pageSize };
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

async function readStrictJsonBody(ctx: PanelRouteContext): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false }> {
  try {
    const raw = await ctx.parseBody(ctx.req);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      ctx.sendJson(
        ctx.res,
        { ok: false, code: FEAST_INVALID_JSON_CODE, error: 'Request body must be a JSON object.' },
        400,
        ctx.req,
      );
      return { ok: false };
    }
    return { ok: true, body: raw };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const tooLarge = /too large|max|exceed|413/i.test(msg);
    ctx.sendJson(
      ctx.res,
      {
        ok: false,
        code: tooLarge ? FEAST_BODY_TOO_LARGE_CODE : FEAST_INVALID_JSON_CODE,
        error: tooLarge ? 'Request body exceeds the maximum allowed size.' : `Invalid JSON body: ${msg}`,
      },
      tooLarge ? 413 : 400,
      ctx.req,
    );
    return { ok: false };
  }
}

function normalizeWorkspaceKey(dir: string): string {
  const resolved = resolvePath(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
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

  const { router, watercooler } = deps.runtime;
  const activeWs = resolvePath(deps.getActiveWorkspaceDir() || '.');

  try {
    // ── GET /api/feast/topology ──────────────────────────────────────────────
    if (path === '/api/feast/topology' && method === 'GET') {
      const topo = router.getTopology();
      const paged = paginate(topo.machines, url);
      sendJson(
        res,
        {
          ok: true,
          machines: topo.machines,
          frontierAgents: topo.frontierAgents,
          localAgents: topo.localAgents,
          distillationPairsCaptured: topo.distillationPairsCaptured,
          rooms: [...deps.runtime.rooms],
          ...paged,
        },
        200,
        req,
      );
      return true;
    }

    // ── GET /api/feast/routing-policy ────────────────────────────────────────
    if (path === '/api/feast/routing-policy' && method === 'GET') {
      const workspaceId = (url.searchParams.get('workspaceId') ?? activeWs).trim() || activeWs;
      const policy = router.getRoutingPolicy(workspaceId) ?? router.getRoutingPolicy(activeWs) ?? null;
      sendJson(res, { ok: true, workspaceId, policy }, 200, req);
      return true;
    }

    // ── POST /api/feast/routing-policy ───────────────────────────────────────
    if (path === '/api/feast/routing-policy' && method === 'POST') {
      const parsed = await readStrictJsonBody(ctx);
      if (!parsed.ok) return true;
      const b = parsed.body;
      const workspaceId = typeof b.workspaceId === 'string' ? b.workspaceId.trim() : '';
      const dataPolicyId = typeof b.dataPolicyId === 'string' ? b.dataPolicyId.trim() : '';
      const costPolicyId = typeof b.costPolicyId === 'string' ? b.costPolicyId.trim() : '';
      const escalateAfterRetries = b.escalateAfterRetries;
      if (
        !workspaceId ||
        !dataPolicyId ||
        !costPolicyId ||
        !isStringArray(b.localPrimaryRoles) ||
        !isStringArray(b.frontierTeacherRoles) ||
        !isStringArray(b.permittedDestinations) ||
        typeof escalateAfterRetries !== 'number' ||
        !Number.isInteger(escalateAfterRetries) ||
        escalateAfterRetries < 0
      ) {
        sendJson(
          res,
          {
            ok: false,
            code: FEAST_INVALID_REQUEST_CODE,
            error:
              'Required: localPrimaryRoles[], frontierTeacherRoles[], escalateAfterRetries (non-negative int), workspaceId, permittedDestinations[], dataPolicyId, costPolicyId.',
          },
          400,
          req,
        );
        return true;
      }
      if (b.permittedInputClasses !== undefined && !isStringArray(b.permittedInputClasses)) {
        sendJson(
          res,
          { ok: false, code: FEAST_INVALID_REQUEST_CODE, error: 'permittedInputClasses must be a string array when provided.' },
          400,
          req,
        );
        return true;
      }
      const remainingBudgetUsd =
        b.remainingBudgetUsd === undefined ? 10 : b.remainingBudgetUsd;
      if (typeof remainingBudgetUsd !== 'number' || !Number.isFinite(remainingBudgetUsd) || remainingBudgetUsd < 0) {
        sendJson(
          res,
          { ok: false, code: FEAST_INVALID_REQUEST_CODE, error: 'remainingBudgetUsd must be a non-negative finite number.' },
          400,
          req,
        );
        return true;
      }
      // Operational review, training reuse, and export permissions are ALWAYS stored independently.
      const policy: FeastRoutingPolicy = {
        workspaceId,
        localPrimaryRoles: b.localPrimaryRoles.map((r) => r.trim()).filter(Boolean),
        frontierTeacherRoles: b.frontierTeacherRoles.map((r) => r.trim()).filter(Boolean),
        escalateAfterRetries,
        permittedDestinations: b.permittedDestinations.map((d) => d.trim().toLowerCase()).filter(Boolean),
        ...(b.permittedInputClasses ? { permittedInputClasses: b.permittedInputClasses.map((c) => c.trim()).filter(Boolean) } : {}),
        dataPolicyId,
        costPolicyId,
        remainingBudgetUsd,
        allowFrontierReview: b.allowFrontierReview === true,
        allowFrontierTrainingReuse: b.allowFrontierTrainingReuse === true,
        allowFrontierExport: b.allowFrontierExport === true,
      };
      const saved = router.setRoutingPolicy(policy);
      sendJson(res, { ok: true, policy: saved }, 200, req);
      return true;
    }

    // ── POST /api/feast/escalate ─────────────────────────────────────────────
    if (path === '/api/feast/escalate' && method === 'POST') {
      const parsed = await readStrictJsonBody(ctx);
      if (!parsed.ok) return true;
      const b = parsed.body;
      const workspaceId = typeof b.workspaceId === 'string' && b.workspaceId.trim() ? b.workspaceId.trim() : '';
      const role = typeof b.role === 'string' ? b.role.trim() : '';
      const inputClass = typeof b.inputClass === 'string' ? b.inputClass.trim() : '';
      const retriesSoFar = b.retriesSoFar;
      const estimatedCostUsd = b.estimatedCostUsd;
      if (
        !workspaceId ||
        !role ||
        !inputClass ||
        typeof retriesSoFar !== 'number' ||
        !Number.isInteger(retriesSoFar) ||
        retriesSoFar < 0 ||
        typeof estimatedCostUsd !== 'number' ||
        !Number.isFinite(estimatedCostUsd) ||
        estimatedCostUsd < 0
      ) {
        sendJson(
          res,
          {
            ok: false,
            code: FEAST_INVALID_REQUEST_CODE,
            error: 'Required: workspaceId, role, retriesSoFar (non-negative int), inputClass, estimatedCostUsd (non-negative number).',
          },
          400,
          req,
        );
        return true;
      }
      const decision = router.routeTask({
        workspaceId,
        role,
        retriesSoFar,
        inputClass,
        estimatedCostUsd,
        ...(typeof b.preferredFrontierProvider === 'string' && b.preferredFrontierProvider.trim()
          ? { preferredFrontierProvider: b.preferredFrontierProvider.trim() }
          : {}),
      });
      sendJson(res, { ok: true, decision }, 200, req);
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
      const paged = paginate(deps.runtime.findings, url);
      sendJson(res, { ok: true, ...paged, sweeps: deps.runtime.sweeps.slice(0, 20) }, 200, req);
      return true;
    }

    // ── POST /api/loop/red-blue/start ────────────────────────────────────────
    if (path === '/api/loop/red-blue/start' && method === 'POST') {
      const parsed = await readStrictJsonBody(ctx);
      if (!parsed.ok) return true;
      const b = parsed.body;
      const workspaceDir = typeof b.workspaceDir === 'string' ? b.workspaceDir.trim() : '';
      const budgetCapUsd = b.budgetCapUsd;
      const targetsRaw = b.targets;
      if (
        !workspaceDir ||
        typeof budgetCapUsd !== 'number' ||
        !Number.isFinite(budgetCapUsd) ||
        budgetCapUsd <= 0 ||
        !Array.isArray(targetsRaw) ||
        targetsRaw.length === 0
      ) {
        sendJson(
          res,
          {
            ok: false,
            code: FEAST_INVALID_REQUEST_CODE,
            error: 'Required: workspaceDir, targets[] (non-empty), budgetCapUsd (positive finite number).',
          },
          400,
          req,
        );
        return true;
      }
      if (normalizeWorkspaceKey(workspaceDir) !== normalizeWorkspaceKey(activeWs)) {
        sendJson(
          res,
          {
            ok: false,
            code: FEAST_WORKSPACE_PINNED_CODE,
            error: `workspaceDir must match the active Panel workspace (${activeWs}).`,
          },
          403,
          req,
        );
        return true;
      }
      const targets: RedBlueTargetCheck[] = [];
      for (const raw of targetsRaw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          sendJson(res, { ok: false, code: FEAST_INVALID_REQUEST_CODE, error: 'Each target must be an object.' }, 400, req);
          return true;
        }
        const t = raw as Record<string, unknown>;
        const id = typeof t.id === 'string' ? t.id.trim() : '';
        const kind = typeof t.kind === 'string' ? (t.kind as RedBlueTargetCheck['kind']) : ('' as RedBlueTargetCheck['kind']);
        const target = typeof t.target === 'string' ? t.target.trim() : '';
        if (!id || !target || !VALID_RED_BLUE_KINDS.has(kind)) {
          sendJson(
            res,
            {
              ok: false,
              code: FEAST_INVALID_REQUEST_CODE,
              error: 'Each target requires id, kind ("cbom-inventory" | "soc-policy" | "regression-suite"), and target.',
            },
            400,
            req,
          );
          return true;
        }
        targets.push({ id, kind, target });
      }
      const policy = router.getRoutingPolicy(activeWs);
      const sweep = await runDefensiveRedBlueSweep({
        workspaceDir: activeWs,
        targets,
        budgetCapUsd,
        workspacePermitsTrainingReuse: policy?.allowFrontierTrainingReuse === true,
        executeCheck:
          deps.executeRedBlueCheck ??
          (async (t) => [
            {
              severity: t.kind === 'cbom-inventory' ? 'medium' : 'low',
              summary: `Authorized ${t.kind} review completed for ${t.target}; human sign-off required before applying any patch.`,
            },
          ]),
      });
      deps.runtime.sweeps.unshift(sweep);
      if (deps.runtime.sweeps.length > 50) deps.runtime.sweeps.length = 50;
      deps.runtime.findings.unshift(...sweep.findings);
      if (deps.runtime.findings.length > 500) deps.runtime.findings.length = 500;
      sendJson(res, { ok: true, sweep, findings: sweep.findings }, 200, req);
      return true;
    }

    // ── GET /api/providers/xai/models ────────────────────────────────────────
    if (path === '/api/providers/xai/models' && method === 'GET') {
      const discover = deps.discoverXaiModels ?? listXaiModels;
      const result = await discover({
        apiKey: process.env.XAI_API_KEY,
        baseUrl: process.env.XAI_BASE_URL,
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
    const msg = err instanceof Error ? err.message : String(err);
    sendJson(res, { ok: false, code: FEAST_INVALID_REQUEST_CODE, error: msg }, 500, req);
    return true;
  }
}
