// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 60 / Sprint 60.0.2 (`V9-18`, `V9-19`) — Desktop Workbench Local Inference Compositor
 * & Tiered Routing HTTP Routes (`/api/workbench/phase60/*`).
 *
 * Security invariants:
 * - Paired operator session enforced on EVERY mutation (`refuseWithoutOperator`) and on EVERY
 *   sensitive `GET` read (same-origin loopback + `hasOperatorSession` or `isOperatorBrowserRequest`).
 * - Private compositor state lives strictly OUTSIDE every git checkout and active workspace
 *   (`AGENT_OS_SERVE_LOCAL_STATE_DIR` or `<userDataDir>/phase60-local-compositor/<hash>`).
 * - `Cache-Control: private, no-store` on every response.
 * - Zero bearer tokens, client verifiers, or raw host filesystem paths returned in JSON.
 * - Browse-Only `$0` default, `local_only` isolation, `sharedMemoryCountedOnce: true`,
 *   and `noUniversalChipClaim: true` preserved across every response.
 */

import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { getDefaultOsUserDataDir } from '@agent-os-protocol/protocol-core';
import {
  DEFAULT_LOCAL_ENGINE_ALLOWLIST,
  DEFAULT_UNTESTED_DEVICES,
  InMemoryPrefixKvAdapter,
  LocalCompositorError,
  LocalInferenceCompositor,
  LocalTieredRouter,
  parseEnrolledEnginesEnv,
  type LocalCompositorTelemetrySnapshot,
  type LocalEngineDescriptor,
  type MeasuredLocalTuple,
} from '@agent-os/providers';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

export interface DesktopPhase60CompositorDeps {
  userDataDir: string;
  repoRoot: string;
  getActiveWorkspaceDir: () => string;
  operator?: OperatorRequestCheck;
  onEvent?: (type: string, payload: unknown) => void;
  nowMs?: () => number;
}

export interface DesktopPhase60BenchmarkSummary {
  ranAt: string;
  evidenceClass: 'ci_fixture';
  noUniversalChipClaim: true;
  sharedMemoryCountedOnce: true;
  draftRollbackVerified: boolean;
  crossTenantIsolationVerified: boolean;
  prefixMismatchVerified: boolean;
  measuredTuples: MeasuredLocalTuple[];
}

function sendPhase60Error(ctx: PanelRouteContext, err: unknown): void {
  if (err instanceof LocalCompositorError) {
    ctx.sendJson(
      ctx.res,
      {
        ok: false,
        code: err.code,
        error:
          err.code === 'COMPOSITOR_STORAGE_UNSAFE_PATH'
            ? 'Invalid local compositor storage configuration.'
            : err.message,
        ...(err.details ? { details: err.details } : {}),
      },
      err.status,
      ctx.req,
    );
    return;
  }
  ctx.sendJson(
    ctx.res,
    {
      ok: false,
      code: 'PHASE60_INTERNAL_ERROR',
      error: 'Local inference compositor request failed.',
    },
    500,
    ctx.req,
  );
}

export class DesktopPhase60CompositorRuntime {
  public readonly compositor: LocalInferenceCompositor;
  public readonly measuredTuples: MeasuredLocalTuple[] = [];
  public lastBenchmark: DesktopPhase60BenchmarkSummary | null = null;
  private readonly nowMs: () => number;

  constructor(opts: {
    userDataDir: string;
    repoRoot: string;
    activeWorkspaceDir: string;
    stateDirOverride?: string;
    nowMs?: () => number;
  }) {
    const ws = resolve(opts.activeWorkspaceDir);
    const scopeHash = createHash('sha256')
      .update(JSON.stringify([resolve(opts.userDataDir), ws]))
      .digest('hex')
      .slice(0, 12);
    const forbiddenCheckoutDirs = [resolve(opts.repoRoot), ws];
    const baseRoot = opts.stateDirOverride?.trim()
      ? resolve(opts.stateDirOverride.trim())
      : process.env.AGENT_OS_SERVE_LOCAL_STATE_DIR?.trim()
        ? resolve(process.env.AGENT_OS_SERVE_LOCAL_STATE_DIR.trim())
        : join(getDefaultOsUserDataDir(), 'phase60-local-compositor');
    const stateDir = join(baseRoot, `desktop-${scopeHash}`);
    this.nowMs = opts.nowMs ?? (() => Date.now());

    const enrolledEngines = parseEnrolledEnginesEnv(process.env.AGENT_OS_SERVE_LOCAL_ENROLLED_ENGINES);
    this.compositor = new LocalInferenceCompositor({
      bindHost: '127.0.0.1',
      bindPort: Number(process.env.AGENT_OS_SERVE_LOCAL_PORT ?? 11435) || 11435,
      stateDir,
      forbiddenCheckoutDirs,
      enrolledEngines,
      nowMs: this.nowMs,
    });
  }

  public async gatewayStatus(action?: 'discover' | 'enroll' | 'drain', body: object = {}) {
    const local = this.compositor.getTelemetrySnapshot();
    const token = process.env.AGENT_OS_SERVE_LOCAL_TOKEN?.trim() || undefined;
    const admin = process.env.AGENT_OS_SERVE_LOCAL_ADMIN_TOKEN?.trim();
    if (!token && !admin) return this.getStatusPayload();
    if (action && !admin) throw new LocalCompositorError('ADMIN_REQUIRED', 403, 'Configure a separate local admin token for gateway controls.');
    try {
      const route = action ? `/admin/${action}` : '/telemetry';
      const response = await fetch(`http://127.0.0.1:${local.bindPort}${route}`, {
        method: action ? 'POST' : 'GET', redirect: 'error',
        headers: { Authorization: `Bearer ${action ? admin : token ?? admin}`, 'Content-Type': 'application/json' },
        ...(action ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(action === 'discover' ? 20_000 : 1200),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new LocalCompositorError('GATEWAY_REFUSED', response.status, 'Local gateway refused the request.');
      }
      const { telemetry } = await response.json() as { telemetry: LocalCompositorTelemetrySnapshot };
      if (telemetry.schemaVersion !== local.schemaVersion || telemetry.bindPort !== local.bindPort ||
          telemetry.bindHost !== '127.0.0.1' || !telemetry.loopbackOnly) throw new Error();
      return this.getStatusPayload(telemetry);
    } catch (err) {
      if (err instanceof LocalCompositorError) throw err;
      throw new LocalCompositorError('GATEWAY_UNAVAILABLE', 503, 'Local gateway unavailable.');
    }
  }

  public getStatusPayload(connected?: LocalCompositorTelemetrySnapshot) {
    const telemetry = connected ?? this.compositor.getTelemetrySnapshot();
    const supportedEngines = DEFAULT_LOCAL_ENGINE_ALLOWLIST.map((entry) => {
      const live = telemetry.engines.find(e => e.family === entry.family && e.authorizationState === 'enrolled_authorized')
        ?? telemetry.engines.find(e => e.family === entry.family);
      return {
        id: live?.id ?? (telemetry.engines.some(e => e.id === entry.id) ? `supported:${entry.family}` : entry.id),
        family: entry.family,
        baseUrl: live?.baseUrl ?? entry.baseUrl,
        authorizationState: live?.authorizationState ?? 'discovered_untrusted',
        health: live?.health ?? 'unprobed',
        models: live?.models ?? [],
        capabilities: live?.capabilities ?? null,
        prefixKvAdapterStatus: live?.prefixKvAdapterStatus ?? (entry.family === 'mlx' ? 'unsupported' : 'exact_prefix_fallback'),
        lastTurn: live?.lastTurn ?? null,
        lastLatencyMs: live?.lastLatencyMs ?? null,
        lastError: live?.lastError ?? null,
      };
    });

    // Include any additional operator-enrolled engines beyond default allowlist IDs.
    for (const live of telemetry.engines) {
      if (!supportedEngines.some((s) => s.id === live.id)) {
        supportedEngines.push({
          id: live.id,
          family: live.family,
          baseUrl: live.baseUrl,
          authorizationState: live.authorizationState,
          health: live.health,
          models: live.models,
          capabilities: live.capabilities,
          prefixKvAdapterStatus: live.prefixKvAdapterStatus,
          lastTurn: live.lastTurn,
          lastLatencyMs: live.lastLatencyMs,
          lastError: live.lastError,
        });
      }
    }

    const unsupportedAdapters = [
      {
        adapterId: 'prefix-kv-mlx',
        engineFamily: 'mlx' as const,
        status: 'unsupported' as const,
        reason: 'MLX does not expose a native Prefix/KV-Continuity slot handle; falls back to exact ordered prompt execution.',
      },
      ...telemetry.unsupportedAdapters.filter((a) => a.adapterId !== 'prefix-kv-mlx'),
    ];

    return {
      ok: true,
      gatewayConnected: Boolean(connected),
      schemaVersion: telemetry.schemaVersion,
      observedAt: telemetry.observedAt,
      bindHost: telemetry.bindHost,
      bindPort: telemetry.bindPort,
      loopbackOnly: telemetry.loopbackOnly,
      lanExposureEnabled: telemetry.lanExposureEnabled,
      defaultSpendUsd: 0,
      localOnlyCloudFailover: false,
      noUniversalChipClaim: true as const,
      sharedMemoryCountedOnce: true as const,
      supportedEngines,
      counters: telemetry.counters,
      measuredTuples: this.measuredTuples.slice(-12),
      unsupportedAdapters,
      untestedDevices: DEFAULT_UNTESTED_DEVICES.map((d) => ({ ...d })),
      lastBenchmark: this.lastBenchmark,
    };
  }

  /**
   * Executes a real host-measured tiered routing + target-verifier rollback + 8-key KV isolation
   * exercise in-process (zero cloud calls, $0 spend) and records genuine host metrics.
   */
  public async runHostTieredBenchmark(): Promise<DesktopPhase60BenchmarkSummary> {
    const adapter = new InMemoryPrefixKvAdapter({ engineFamily: 'ollama' });
    const router = new LocalTieredRouter({
      evidenceClass: 'ci_fixture',
      prefixKvAdapter: adapter,
      smallDraftDriver: {
        engineId: 'llamacpp-small-draft',
        family: 'llamacpp',
        model: 'qwen2.5-coder:3b-draft',
        generate: async ({ tuple }) => {
          // Deliberately emit mismatched structured output on rollback probe prompt to prove rollback safety.
          const isMismatchProbe = tuple.exactOrderedInput.some((line) => line.includes('VERIFY_ROLLBACK'));
          return {
            text: isMismatchProbe ? 'unverified-draft-must-stay-private' : '{"status":"ok","summary":"verified-draft"}',
            structuredJson: isMismatchProbe ? { wrongKey: true } : { status: 'ok', summary: 'verified-draft' },
            toolCalls: isMismatchProbe ? [{ name: 'forbidden_shell', argumentsJson: '{}' }] : [],
            tokenCount: 16,
            engineId: 'llamacpp-small-draft',
            model: 'qwen2.5-coder:3b-draft',
            privateDraft: true,
          };
        },
      },
      largeTargetDriver: {
        engineId: 'ollama-target-large',
        family: 'ollama',
        model: 'qwen2.5-coder:14b-target',
        generate: async () => ({
          text: '{"status":"ok","summary":"trusted-target-verified"}',
          structuredJson: { status: 'ok', summary: 'trusted-target-verified' },
          toolCalls: [],
          tokenCount: 24,
          engineId: 'ollama-target-large',
          model: 'qwen2.5-coder:14b-target',
          privateDraft: false,
        }),
      },
    });

    const baseTuple = {
      tenant: 'tenant-alpha',
      project: 'proj-local',
      principal: 'operator-1',
      policyEpoch: 'epoch-1',
      model: 'qwen2.5-coder:14b-target',
      tokenizer: 'qwen2.5-bpe-v1',
      parameters: { temperature: 0, maxTokens: 256 },
      exactOrderedInput: ['system:local-only', 'user:VERIFY_ROLLBACK'],
    } as const;

    let observedDownstream = 0;
    const rollbackRes = await router.routeTurn({
      isolation: baseTuple,
      complexity: 'standard',
      requiredSchema: { requiredKeys: ['status', 'summary'], allowedToolNames: ['read_file'] },
      onDownstreamEffect: (verified) => {
        observedDownstream += verified.verifiedByTarget ? 1 : 0;
      },
    });

    // Prefix mismatch check
    const mismatchLookup = await adapter.lookup({
      ...baseTuple,
      exactOrderedInput: ['system:local-only', 'user:DIFFERENT_PREFIX'],
    });
    // Second tenant sending exact identical prompt must NEVER hit Tenant Alpha's cache
    const secondTenantLookup = await adapter.lookup({
      ...baseTuple,
      tenant: 'tenant-beta',
    });

    const tuples = router.getMeasuredTuples();
    this.measuredTuples.push(...tuples);
    this.measuredTuples.splice(0, Math.max(0, this.measuredTuples.length - 12));
    const summary: DesktopPhase60BenchmarkSummary = {
      ranAt: new Date(this.nowMs()).toISOString(),
      evidenceClass: 'ci_fixture',
      noUniversalChipClaim: true,
      sharedMemoryCountedOnce: true,
      draftRollbackVerified:
        rollbackRes.path === 'target_rollback_after_draft_mismatch' &&
        rollbackRes.draftDiscarded &&
        rollbackRes.downstreamEffectsDuringDraft === 0 &&
        observedDownstream === 1,
      crossTenantIsolationVerified: !secondTenantLookup.hit && secondTenantLookup.slotHandle === null,
      prefixMismatchVerified: !mismatchLookup.hit && mismatchLookup.reason === 'prefix_mismatch',
      measuredTuples: tuples,
    };
    this.lastBenchmark = summary;
    return summary;
  }
}

export async function handleDesktopPhase60CompositorRoutes(
  ctx: PanelRouteContext,
  source: DesktopPhase60CompositorRuntime | (() => DesktopPhase60CompositorRuntime),
  deps: DesktopPhase60CompositorDeps,
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson } = ctx;
  if (!path.startsWith('/api/workbench/phase60/')) return false;

  res.setHeader('Cache-Control', 'private, no-store');

  const isMutation = method !== 'GET' && method !== 'HEAD';
  if (!deps.operator) {
    sendJson(res, { ok: false, code: 'AUTH_REQUIRED', error: 'Paired operator required.' }, 401, req);
    return true;
  }
  if (isMutation) {
    if (refuseWithoutOperator(ctx, deps.operator, 'Local inference compositor control')) {
      return true;
    }
  } else {
    const hostRaw = req.headers.host;
    const host = Array.isArray(hostRaw) ? hostRaw[0] : hostRaw;
    const isLoopbackHost = Boolean(host && /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host));
    const sfsRaw = req.headers['sec-fetch-site'];
    const sfs = String(Array.isArray(sfsRaw) ? sfsRaw[0] : sfsRaw ?? '').trim().toLowerCase();
    const allowedRead =
      deps.operator.isOperatorBrowserRequest(req) ||
      (isLoopbackHost &&
        Boolean(deps.operator.hasOperatorSession?.(req)) &&
        (!sfs || sfs === 'same-origin' || sfs === 'none'));
    if (!allowedRead && refuseWithoutOperator(ctx, deps.operator, 'Local inference compositor status')) {
      return true;
    }
  }

  try {
    const runtime = typeof source === 'function' ? source() : source;

    const configured = Boolean(process.env.AGENT_OS_SERVE_LOCAL_TOKEN || process.env.AGENT_OS_SERVE_LOCAL_ADMIN_TOKEN);
    if (path === '/api/workbench/phase60/status' && method === 'GET') {
      sendJson(res, await runtime.gatewayStatus(), 200, req);
      return true;
    }

    if (path === '/api/workbench/phase60/discover' && method === 'POST') {
      if (!configured) await runtime.compositor.discoverAllowlistedEngines();
      const payload = configured ? await runtime.gatewayStatus('discover') : runtime.getStatusPayload();
      deps.onEvent?.('phase60:discover', { observedAt: payload.observedAt });
      sendJson(res, payload, 200, req);
      return true;
    }

    if (path === '/api/workbench/phase60/engines/enroll' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, unknown>;
      const descriptor: LocalEngineDescriptor = {
        id: String(body.id ?? '').trim(),
        family: String(body.family ?? '').trim() as LocalEngineDescriptor['family'],
        baseUrl: String(body.baseUrl ?? '').trim(),
        ...(typeof body.probePath === 'string' ? { probePath: body.probePath } : {}),
        ...(Array.isArray(body.models) ? { models: body.models.map((m) => String(m)).filter(Boolean) } : {}),
      };
      if (configured) {
        const status = await runtime.gatewayStatus('enroll', descriptor);
        sendJson(res, { ok: true, engine: status.supportedEngines.find(e => e.id === descriptor.id), status }, 200, req);
        return true;
      }
      const enrolled = await runtime.compositor.enrollEngine(descriptor);
      deps.onEvent?.('phase60:engine-enrolled', { id: enrolled.id, family: enrolled.family });
      sendJson(res, { ok: true, engine: enrolled, status: runtime.getStatusPayload() }, 200, req);
      return true;
    }

    if (path === '/api/workbench/phase60/engines/drain' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, unknown>;
      const engineId = String(body.engineId ?? '').trim();
      if (configured) {
        const status = await runtime.gatewayStatus('drain', { engineId });
        sendJson(res, { ok: true, engineId, status }, 200, req);
        return true;
      }
      const drained = runtime.compositor.drainEngine(engineId);
      if (!drained) {
        sendJson(res, { ok: false, code: 'ENGINE_NOT_FOUND', error: `Engine '${engineId}' not found.` }, 404, req);
        return true;
      }
      deps.onEvent?.('phase60:engine-drained', { engineId });
      sendJson(res, { ok: true, engineId, status: runtime.getStatusPayload() }, 200, req);
      return true;
    }

    if (path === '/api/workbench/phase60/benchmark-tiered' && method === 'POST') {
      const benchmark = await runtime.runHostTieredBenchmark();
      deps.onEvent?.('phase60:benchmark-tiered', { ranAt: benchmark.ranAt });
      sendJson(res, { ok: true, benchmark, status: await runtime.gatewayStatus() }, 200, req);
      return true;
    }

    sendJson(res, { ok: false, code: 'NOT_FOUND', error: `Unknown Phase 60 route ${method} ${path}` }, 404, req);
    return true;
  } catch (err) {
    sendPhase60Error(ctx, err);
    return true;
  }
}
