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

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  sanitizeInlineCallout, InlineMarkupError,
  MultiMachineCoordinatorQueue, PairedExecutionNodeRegistry, pairedNodeSha256Hex as hash,
  type DesktopProjectStore, type PublicQueueItem, type CoordinatorMachineNode,
  MultiMachineQueueError,
  runCrossProviderToolDiscoveryGate,
  validateInlineImageMarkup,
  type ToolDiscoverySuiteFixture,
} from '@agent-os-protocol/protocol-core';
import {
  LocalDictationError, transcribeLocalFirstDictation,
  QuickDictateWidgetController,
  assertDictationBackendAllowed,
  buildSafeVoiceDraftWithOptionalCleanup,
} from '@agent-os/adapters';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export interface DesktopPhase54FlowDeps {
  stateDir: string;
  projectStore?: DesktopProjectStore;
  getActiveWorkspaceDir: () => string;
  operator?: OperatorRequestCheck;
  getOperatorIdentity?: () => string;
}

const quickDictateByStateDir = new Map<string, QuickDictateWidgetController>();

// Use the same workspace/operator partition, peer identity and project policy as Machines.
// A queue assignment is a reservation, never a substitute for reviewed-diff dispatch.
function scopedQueue(deps: DesktopPhase54FlowDeps, workspaceDir: string, owner: string) {
  const ws = realpathSync(workspaceDir);
  const dir = join(deps.stateDir, 'paired-execution', hash(JSON.stringify([ws, owner])));
  const registry = new PairedExecutionNodeRegistry({ workspaceDir: ws, stateFile: join(dir, 'nodes.json') });
  const live = (nodeId: string) => {
    const n = registry.getNode(nodeId);
    return n && n.ownerId === owner && n.status === 'paired' && n.heartbeatFreshness === 'reported' ? n : null;
  };
  const projectFor = (projectId: string) => {
    const p = deps.projectStore?.getProject(workspaceDir, projectId);
    return p && p.owner_id === owner && p.status === 'active' ? p : null;
  };
  const authorize = (item: PublicQueueItem, node: CoordinatorMachineNode): boolean => {
    const p = projectFor(item.projectId);
    if (!p || item.coordinatorThreadId !== p.root_thread_id || item.tenantId !== p.lobby_id) return false;
    if (node.transport === 'local_desktop') return node.nodeId === 'local_desktop';
    const n = live(node.nodeId);
    const policy = registry.getProjectOffloadPolicy(item.projectId);
    return Boolean(!item.localOnly && n && n.transport === node.transport && n.keyFingerprintSha256 === node.publicKeyFingerprintSha256
      && policy?.remoteOffloadApproved && !policy.localOnly && policy.approvedBy === owner && policy.workspaceDir === ws
      && policy.approvedEpoch === n.nodeEpoch && policy.approvedKey === n.keyFingerprintSha256
      && policy.approvedNodeId === n.nodeId && policy.approvedRunnerImage
      && deps.projectStore?.pairedOperations(workspaceDir, owner).some(op =>
        op.project_id === p.project_id && op.operation_id === item.unitId && !op.reconciliation_required));
  };
  const queue = new MultiMachineCoordinatorQueue({ stateFilePath: join(dir, 'coordinator.json'), workspaceDir: ws, authorize });
  // Re-read peer and project state even when no mutation came through this route.
  const snapshot = queue.getPublicSnapshot();
  for (const node of snapshot.nodes) {
    if (node.status === 'revoked') continue;
    const remote = node.transport !== 'local_desktop';
    const revoked = remote && registry.getNode(node.nodeId)?.status === 'revoked';
    const invalid = snapshot.items.some(it => it.activeAttempt?.nodeId === node.nodeId && !authorize(it, node));
    if (revoked || (node.status === 'paired' && ((remote && !live(node.nodeId)) || invalid))) {
      queue.fenceAndRebalanceNode({ nodeId: node.nodeId, nextStatus: revoked ? 'revoked' : 'offline',
        reason: 'Pairing, heartbeat or active assignment no longer current' });
    }
  }
  return { queue, live, projectFor, registry };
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
    { ok: false, code: 'PHASE54_ROUTE_ERROR', error: 'Request refused. Check input, operator scope and private state.' },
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

  const workspaceKey = hash(JSON.stringify([deps.stateDir, workspaceDir, operatorId]));
  const queueContext = () => {
    if (workspaceDir !== deps.getActiveWorkspaceDir() || operatorId !== (deps.getOperatorIdentity?.() || 'desktop-operator')) {
      throw new MultiMachineQueueError('TENANT_SCOPE_MISMATCH', 'Workspace or operator changed.', 403);
    }
    return scopedQueue(deps, workspaceDir, operatorId);
  };
  try {
    if (path === '/api/workbench/phase54/queue' && method === 'GET') {
      const { queue } = queueContext();
      sendJson(res, { ok: true, queue: queue.getPublicSnapshot() }, 200, req);
      return true;
    }

    if (path === '/api/workbench/phase54/queue/nodes' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, any>;
      const { queue, live } = queueContext();
      const nodeId = String(body.nodeId || '').trim();
      const local = nodeId === 'local_desktop' && body.transport === 'local_desktop';
      const paired = local ? null : live(nodeId);
      if (!local && (!paired || paired.transport !== body.transport || nodeId === 'local_desktop')) {
        throw new MultiMachineQueueError('UNAUTHENTICATED_PEER_REFUSED', 'Pair this node and verify its heartbeat in Machines first.', 403);
      }
      const node = queue.registerNode({
        nodeId,
        displayName: paired?.displayName ?? 'This desktop',
        transport: paired?.transport ?? 'local_desktop',
        peerAuthenticated: true,
        publicKeyFingerprintSha256: paired?.keyFingerprintSha256 ?? null,
        lastHeartbeatAt: paired?.lastHeartbeatAt,
        supportedTaskKinds: Array.isArray(body.supportedTaskKinds) ? body.supportedTaskKinds : [],
        maxConcurrentUnits: Number(body.maxConcurrentUnits ?? 1),
      });
      sendJson(res, { ok: true, node }, 201, req);
      return true;
    }

    if (path === '/api/workbench/phase54/queue/enqueue' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, any>;
      const { queue, projectFor } = queueContext();
      const project = projectFor(String(body.projectId || ''));
      if (!project) throw new MultiMachineQueueError('TENANT_SCOPE_MISMATCH', 'Active owned project required.', 403);
      const item = queue.enqueueItem({
        unitId: String(body.unitId || ''),
        tenantId: project.lobby_id,
        projectId: String(body.projectId || ''),
        coordinatorThreadId: project.root_thread_id,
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
      const { queue, projectFor } = queueContext();
      const project = projectFor(String(body.projectId || ''));
      if (!project) throw new MultiMachineQueueError('TENANT_SCOPE_MISMATCH', 'Active owned project required.', 403);
      const item = queue.reprioritizeItem({
        unitId: String(body.unitId || ''),
        tenantId: project.lobby_id,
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
      const { queue } = queueContext();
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
      const ctrl = getQuickDictate(workspaceKey);
      sendJson(res, { ok: true, widget: ctrl.getState(), localAsrConfigured: !!process.env.AGENT_OS_LOCAL_WHISPER_URL?.trim() }, 200, req);
      return true;
    }

    if (path === '/api/workbench/phase54/dictation/config' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, any>;
      const ctrl = getQuickDictate(workspaceKey);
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

    if (path === '/api/workbench/phase54/dictation/transcribe' && method === 'POST') {
      const url = process.env.AGENT_OS_LOCAL_WHISPER_URL?.trim();
      if (!url) throw new LocalDictationError('LOCAL_ASR_UNAVAILABLE', 'Configure AGENT_OS_LOCAL_WHISPER_URL for loopback speech recognition.', 503);
      const body = await parseBody(req);
      if (typeof body.audio !== 'string' || body.audio.length > 2_000_000 || body.audio.length % 4 ||
          !/^[a-zA-Z0-9+/]+={0,2}$/.test(body.audio)) {
        throw new LocalDictationError('INVALID_DICTATION_INPUT', 'Expected a short WAV recording.', 400);
      }
      const audioBytes = Buffer.from(body.audio, 'base64');
      if (audioBytes.toString('ascii', 0, 4) !== 'RIFF' || audioBytes.toString('ascii', 8, 12) !== 'WAVE') {
        throw new LocalDictationError('INVALID_DICTATION_INPUT', 'Expected WAV audio.', 400);
      }
      const result = await transcribeLocalFirstDictation({
        config: { backend: 'local-whisper-http', localOnlyAsr: true, localServerUrl: url,
          multipart: process.env.AGENT_OS_LOCAL_WHISPER_FORMAT !== 'raw', cleanupEnabled: body.cleanupEnabled === true },
        audioBytes, mimeType: 'audio/wav',
      });
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, result, 200, req);
      return true;
    }

    if (path === '/api/workbench/phase54/dictation/draft' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, any>;
      const ctrl = getQuickDictate(workspaceKey);
      const st = ctrl.getState();
      // This endpoint handles text. It never starts a browser recognizer or accepts a client-selected audio destination.
      if (body.backend !== undefined) assertDictationBackendAllowed({
        backend: body.backend, localOnlyAsr: st.localOnlyAsr || body.localOnlyAsr !== false,
        localServerUrl: process.env.AGENT_OS_LOCAL_WHISPER_URL,
      });
      if (typeof body.transcript !== 'string' || !body.transcript.trim() || body.transcript.length > 16000) {
        throw new LocalDictationError('INVALID_DICTATION_INPUT', 'A bounded transcript is required.', 400);
      }
      const safe = buildSafeVoiceDraftWithOptionalCleanup(
        String(body.transcript || ''),
        body.cleanupEnabled !== undefined ? Boolean(body.cleanupEnabled) : st.cleanupEnabled,
      );
      sendJson(res, { ok: true, ...safe, canSign: false, requiresVisualConfirmation: true }, 200, req);
      return true;
    }

    if (path === '/api/workbench/phase54/markup/validate' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, any>;
      if (typeof body.callout === 'string') {
        sendJson(res, { ok: true, text: sanitizeInlineCallout(body.callout) }, 200, req);
        return true;
      }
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
