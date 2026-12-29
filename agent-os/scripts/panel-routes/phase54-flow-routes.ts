// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 54 (Sprint 54.0.3 / P22–P27) — Desktop Daily-Driver Flow Routes
 * (`/api/workbench/phase54/*`).
 *
 * Security invariants:
 * - Mounted inside `handleWorkbenchRoutes` behind loopback Host/Origin and paired operator auth.
 * - Operator identity for reprioritization/failover is bound strictly to `getOperatorIdentity()`.
 * - Public queue snapshots NEVER expose `leaseToken`s.
 * - Local-only ASR strictly blocks cloud uploads (`403 LOCAL_ONLY_ASR_CLOUD_BLOCKED`) and
 *   voice drafts always preserve `VOICE_CANNOT_SIGN` (`canSign: false`).
 * - Inline image markup enforces PNG/JPEG/WebP allowlist (415 on SVG), PNG magic bytes, and
 *   secret/prompt-injection scrubbing.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  InlineMarkupError,
  MultiMachineCoordinatorQueue,
  MultiMachineQueueError,
  runCrossProviderToolDiscoveryGate,
  validateInlineImageMarkup,
  type ToolDiscoverySuiteFixture,
} from '@agent-os-protocol/protocol-core';
import {
  LocalDictationError,
  QuickDictateWidgetController,
  assertDictationBackendAllowed,
  buildSafeVoiceDraftWithOptionalCleanup,
} from '@agent-os/adapters';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export interface DesktopPhase54FlowDeps {
  stateDir: string;
  getActiveWorkspaceDir: () => string;
  operator?: OperatorRequestCheck;
  getOperatorIdentity?: () => string;
}

const queuesByStateDir = new Map<string, MultiMachineCoordinatorQueue>();
const quickDictateByStateDir = new Map<string, QuickDictateWidgetController>();

function getQueue(stateDir: string, workspaceDir: string): MultiMachineCoordinatorQueue {
  let q = queuesByStateDir.get(stateDir);
  if (!q) {
    q = new MultiMachineCoordinatorQueue({
      stateFilePath: join(stateDir, 'phase54-coordinator-queue.json'),
      workspaceDir,
    });
    queuesByStateDir.set(stateDir, q);
  }
  return q;
}

function getQuickDictate(stateDir: string): QuickDictateWidgetController {
  let ctrl = quickDictateByStateDir.get(stateDir);
  if (!ctrl) {
    ctrl = new QuickDictateWidgetController();
    quickDictateByStateDir.set(stateDir, ctrl);
  }
  return ctrl;
}

function loadToolDiscoveryFixture(): ToolDiscoverySuiteFixture {
  const candidates = [
    resolve(process.cwd(), 'spec', 'conformance', 'tool-discovery-v1.json'),
    resolve(import.meta.dirname, '..', '..', '..', 'spec', 'conformance', 'tool-discovery-v1.json'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      return JSON.parse(readFileSync(p, 'utf8')) as ToolDiscoverySuiteFixture;
    }
  }
  throw new Error('tool-discovery-v1.json conformance fixture not found.');
}

function sendRouteError(ctx: PanelRouteContext, err: unknown): void {
  if (err instanceof MultiMachineQueueError || err instanceof LocalDictationError || err instanceof InlineMarkupError) {
    ctx.sendJson(
      ctx.res,
      { ok: false, code: err.code, error: err.message, ...('details' in err && err.details ? { details: err.details } : {}) },
      err.status,
      ctx.req,
    );
    return;
  }
  ctx.sendJson(
    ctx.res,
    { ok: false, code: 'PHASE54_ROUTE_ERROR', error: err instanceof Error ? err.message : String(err) },
    400,
    ctx.req,
  );
}

export async function handleDesktopPhase54FlowRoutes(
  ctx: PanelRouteContext,
  deps: DesktopPhase54FlowDeps,
): Promise<boolean> {
  const { method, path, req, res, sendJson, parseBody } = ctx;
  if (!path.startsWith('/api/workbench/phase54/')) return false;

  if (refuseWithoutOperator(ctx, deps.operator, 'Phase 54 daily-driver flow operations')) {
    return true;
  }

  const operatorId = deps.getOperatorIdentity?.() || 'desktop-operator';
  const workspaceDir = deps.getActiveWorkspaceDir();

  try {
    if (path === '/api/workbench/phase54/queue' && method === 'GET') {
      const queue = getQueue(deps.stateDir, workspaceDir);
      sendJson(res, { ok: true, queue: queue.getPublicSnapshot() }, 200, req);
      return true;
    }

    if (path === '/api/workbench/phase54/queue/nodes' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, any>;
      const queue = getQueue(deps.stateDir, workspaceDir);
      const node = queue.registerNode({
        nodeId: String(body.nodeId || ''),
        displayName: String(body.displayName || ''),
        transport: body.transport,
        peerAuthenticated: Boolean(body.peerAuthenticated),
        publicKeyFingerprintSha256: body.publicKeyFingerprintSha256 ?? null,
        supportedTaskKinds: Array.isArray(body.supportedTaskKinds) ? body.supportedTaskKinds : [],
        maxConcurrentUnits: Number(body.maxConcurrentUnits ?? 1),
        utilization: body.utilization,
      });
      sendJson(res, { ok: true, node }, 201, req);
      return true;
    }

    if (path === '/api/workbench/phase54/queue/enqueue' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, any>;
      const queue = getQueue(deps.stateDir, workspaceDir);
      const item = queue.enqueueItem({
        unitId: String(body.unitId || ''),
        tenantId: String(body.tenantId || 'desktop-local'),
        projectId: String(body.projectId || ''),
        coordinatorThreadId: String(body.coordinatorThreadId || ''),
        title: String(body.title || ''),
        taskKind: body.taskKind,
        priority: Number(body.priority ?? 50),
        localOnly: body.localOnly !== false,
        approvedNodeIds: Array.isArray(body.approvedNodeIds) ? body.approvedNodeIds : [],
      });
      const dispatched = queue.dispatchAvailable();
      sendJson(
        res,
        {
          ok: true,
          item,
          dispatchedCount: dispatched.length,
          queue: queue.getPublicSnapshot(),
        },
        201,
        req,
      );
      return true;
    }

    if (path === '/api/workbench/phase54/queue/reprioritize' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, any>;
      const queue = getQueue(deps.stateDir, workspaceDir);
      const item = queue.reprioritizeItem({
        unitId: String(body.unitId || ''),
        tenantId: String(body.tenantId || 'desktop-local'),
        projectId: String(body.projectId || ''),
        operatorId,
        newPriority: Number(body.newPriority),
        reason: String(body.reason || 'Operator reprioritized in Workbench'),
      });
      sendJson(res, { ok: true, item, queue: queue.getPublicSnapshot() }, 200, req);
      return true;
    }

    if (path === '/api/workbench/phase54/queue/failover' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, any>;
      const queue = getQueue(deps.stateDir, workspaceDir);
      const outcome = queue.fenceAndRebalanceNode({
        nodeId: String(body.nodeId || ''),
        nextStatus: body.nextStatus === 'revoked' ? 'revoked' : 'offline',
        reason: String(body.reason || `Operator ${operatorId} triggered failover`),
      });
      sendJson(
        res,
        {
          ok: true,
          fencedAttempts: outcome.fencedAttempts,
          requeuedUnitIds: outcome.requeuedUnitIds,
          rebalancedCount: outcome.rebalancedDispatches.length,
          queue: queue.getPublicSnapshot(),
        },
        200,
        req,
      );
      return true;
    }

    if (path === '/api/workbench/phase54/tool-discovery' && method === 'GET') {
      const fixture = loadToolDiscoveryFixture();
      const report = runCrossProviderToolDiscoveryGate(fixture);
      sendJson(res, { ok: true, report }, 200, req);
      return true;
    }

    if (path === '/api/workbench/phase54/dictation' && method === 'GET') {
      const ctrl = getQuickDictate(deps.stateDir);
      sendJson(res, { ok: true, widget: ctrl.getState() }, 200, req);
      return true;
    }

    if (path === '/api/workbench/phase54/dictation/config' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, any>;
      const ctrl = getQuickDictate(deps.stateDir);
      const widget = ctrl.configure({
        enabled: body.enabled,
        visible: body.visible,
        localOnlyAsr: body.localOnlyAsr,
        cleanupEnabled: body.cleanupEnabled,
        globalHotkeyEnabled: body.globalHotkeyEnabled,
        hotkeyCombo: body.hotkeyCombo,
        operatorConfirmedHotkey: body.operatorConfirmedHotkey === true,
      });
      sendJson(res, { ok: true, widget }, 200, req);
      return true;
    }

    if (path === '/api/workbench/phase54/dictation/draft' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, any>;
      const ctrl = getQuickDictate(deps.stateDir);
      const st = ctrl.getState();
      const backend = body.backend ?? 'browser-web-speech';
      const localOnlyAsr = body.localOnlyAsr !== undefined ? Boolean(body.localOnlyAsr) : st.localOnlyAsr;
      assertDictationBackendAllowed({
        backend,
        localOnlyAsr,
        localServerUrl: body.localServerUrl,
        cloudEndpointUrl: body.cloudEndpointUrl,
        cloudApiKey: body.cloudApiKey,
        optInCloudAudio: body.optInCloudAudio === true,
      });
      const safe = buildSafeVoiceDraftWithOptionalCleanup(
        String(body.transcript || ''),
        body.cleanupEnabled !== undefined ? Boolean(body.cleanupEnabled) : st.cleanupEnabled,
      );
      sendJson(res, { ok: true, ...safe, canSign: false, requiresVisualConfirmation: true }, 200, req);
      return true;
    }

    if (path === '/api/workbench/phase54/markup/validate' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, any>;
      const validated = validateInlineImageMarkup({
        threadId: String(body.threadId || ''),
        sourceArtifactId: String(body.sourceArtifactId || ''),
        sourceMimeType: String(body.sourceMimeType || ''),
        sourceSha256: String(body.sourceSha256 || ''),
        imageWidth: Number(body.imageWidth),
        imageHeight: Number(body.imageHeight),
        operations: Array.isArray(body.operations) ? body.operations : [],
        annotatedPngBase64: String(body.annotatedPngBase64 || ''),
        followUpNote: body.followUpNote ? String(body.followUpNote) : undefined,
      });
      sendJson(res, { ok: true, artifact: validated }, 200, req);
      return true;
    }

    return false;
  } catch (err) {
    sendRouteError(ctx, err);
    return true;
  }
}
