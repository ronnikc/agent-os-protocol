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

import { randomUUID } from 'node:crypto';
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
  const operations = deps.projectStore?.coordinatorOperations(workspaceDir, owner) ?? [];
  const assignments = operations.filter(op => op.status === 'active' && op.disposition === 'active'
    && !op.blocked_by_request_id && !op.blocked_reason && !op.reconciliation_required && !op.runtime_session_id
    && (!op.requires_worktree || !!op.worktree_path));
  const remoteEligible = new Set(deps.projectStore?.pairedOperations(workspaceDir, owner).map(o => o.operation_id));
  const findCurrent = (item: PublicQueueItem) => operations.find(op => op.project_id === item.projectId
    && op.operation_id === item.assignment?.operationId && op.assignment_revision === item.assignment?.revision);
  function approved(projectId: string, node: CoordinatorMachineNode, policyAt: string | null) {
    const n = live(node.nodeId);
    const policy = registry.getProjectOffloadPolicy(projectId);
    return Boolean(n && n.transport === node.transport && n.keyFingerprintSha256 === node.publicKeyFingerprintSha256
      && policy?.remoteOffloadApproved && !policy.localOnly && policy.approvedBy === owner && policy.workspaceDir === ws
      && policy.approvedEpoch === n.nodeEpoch && policy.approvedKey === n.keyFingerprintSha256
      && policy.approvedAt && policy.approvedAt === policyAt
      && policy.approvedNodeId === n.nodeId && policy.approvedRunnerImage);
  }
  const authorize = (item: PublicQueueItem, node: CoordinatorMachineNode): boolean => {
    const p = projectFor(item.projectId);
    const op = findCurrent(item);
    if (!p || !op || item.coordinatorThreadId !== p.root_thread_id || item.tenantId !== p.lobby_id) return false;
    if (node.transport === 'local_desktop') return node.nodeId === 'local_desktop' &&
      (assignments.includes(op) || Boolean(item.activeAttempt && ['completed', 'failed'].includes(op.status)));
    return Boolean(!item.localOnly && !op.local_only && assignments.includes(op) && remoteEligible.has(op.operation_id)
      && approved(item.projectId, node, item.assignment?.policyAt ?? null));
  };
  const queue = new MultiMachineCoordinatorQueue({ stateFilePath: join(dir, 'coordinator.json'), workspaceDir: ws, authorize });
  // Settle only against current project evidence or the signed, verified Machines ledger.
  // Neither browser-supplied digests nor a previous lease can retire a reservation.
  const snapshot = queue.getPublicSnapshot();
  for (const item of snapshot.items) {
    if (item.status !== 'dispatched' && item.status !== 'queued') continue;
    const op = findCurrent(item);
    const attempt = item.activeAttempt;
    const node = snapshot.nodes.find(n => n.nodeId === attempt?.nodeId);
    if (op && attempt && node && authorize(item, node)) {
      const settled = queue.reconcileReservation(attempt.attemptId, () => {
        if (node.transport === 'local_desktop') {
          const digest = op.evidence?.output_digest;
          if ((op.status === 'completed' || op.status === 'failed') && digest && /^[a-f0-9]{64}$/i.test(digest)
            && op.evidence!.reported_at >= attempt.dispatchedAt) return { outcome: op.status, resultDigestSha256: digest };
          return;
        }
        const signed = registry.listAttempts({ projectId: op.project_id, nodeId: node.nodeId }).find(a =>
          a.operationId === op.operation_id && a.executionTarget === 'paired_node' && a.workUnitId === op.work_unit_id
          && a.assignmentRevision === op.assignment_revision && a.leaseToken === hash(op.lease_token)
          && a.dispatchedAt >= attempt.dispatchedAt && a.nodeEpoch === live(node.nodeId)?.nodeEpoch
          && a.runnerImage === registry.getProjectOffloadPolicy(op.project_id)?.approvedRunnerImage);
        if (signed?.verdict?.outputDigest && (signed.status === 'completed' || signed.status === 'failed')) {
          return { outcome: signed.status, resultDigestSha256: signed.verdict.outputDigest };
        }
      });
      if (settled) continue;
    }
    if (!op || !assignments.includes(op) || !projectFor(item.projectId)
        || (node && !authorize(item, node) && live(node.nodeId))
        || (!item.localOnly && registry.getProjectOffloadPolicy(item.projectId)?.approvedAt !== item.assignment?.policyAt)) {
      const current = queue.getPublicSnapshot().items.find(i => i.unitId === item.unitId)!;
      queue.cancelReservation(current);
    }
  }
  for (const node of snapshot.nodes) {
    if (node.status === 'revoked' || node.transport === 'local_desktop') continue;
    const revoked = registry.getNode(node.nodeId)?.status === 'revoked';
    if (revoked || (node.status === 'paired' && !live(node.nodeId))) {
      queue.fenceAndRebalanceNode({ nodeId: node.nodeId, nextStatus: revoked ? 'revoked' : 'offline',
        reason: 'Peer or heartbeat no longer current' });
    }
  }
  queue.dispatchAvailable();
  return { queue, live, projectFor, registry, assignments, remoteEligible, approved };
}

// Existing unqueued runs stay independent. Queued runs must keep the exact reservation until settlement.
export function reservationForRun(deps: DesktopPhase54FlowDeps, workspace: string, owner: string,
    projectId: string, operationId: string, nodeId: string): string | null {
  const dir = join(deps.stateDir, 'paired-execution', hash(JSON.stringify([realpathSync(workspace), owner])));
  if (!existsSync(join(dir, 'coordinator.json'))) return null;
  const { queue } = scopedQueue(deps, workspace, owner);
  const item = queue.getPublicSnapshot().items.find(i => i.assignment?.operationId === operationId
    && i.projectId === projectId && (i.status === 'queued' || i.status === 'dispatched'));
  if (!item) return null;
  if (!item.activeAttempt || item.activeAttempt.nodeId !== nodeId) {
    throw new MultiMachineQueueError('WORK_UNIT_FENCED', 'This operation has no slot on the selected node.', 409);
  }
  return item.activeAttempt.attemptId;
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

  const pairedRead = method === 'GET' && deps.operator?.hasOperatorSession?.(req)
    && ['', 'same-origin', 'none'].includes(String(req.headers['sec-fetch-site'] ?? ''));
  if (!pairedRead && refuseWithoutOperator(ctx, deps.operator, 'Phase 54 daily-driver flow operations')) {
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
      const { queue, assignments, remoteEligible } = queueContext();
      sendJson(res, { ok: true, queue: queue.getPublicSnapshot(), assignments: assignments.map(o => ({
        projectId: o.project_id, operationId: o.operation_id, workUnitId: o.work_unit_id, revision: o.assignment_revision,
        canOffload: remoteEligible.has(o.operation_id),
      })) }, 200, req);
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
      queue.dispatchAvailable();
      sendJson(res, { ok: true, node }, 201, req);
      return true;
    }

    if (path === '/api/workbench/phase54/queue/enqueue' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, any>;
      const { queue, projectFor, registry, assignments, approved, remoteEligible } = queueContext();
      const project = projectFor(String(body.projectId || ''));
      const op = assignments.find(o => o.operation_id === body.unitId && o.project_id === project?.project_id
        && o.assignment_revision === body.revision);
      if (!project || !op) throw new MultiMachineQueueError('WORK_UNIT_FENCED', 'Current owned assignment required.', 409);
      if (registry.listAttempts({ projectId: op.project_id }).some(a => a.operationId === op.operation_id &&
          (a.status === 'dispatched' || a.status === 'completed'))) {
        throw new MultiMachineQueueError('WORK_UNIT_FENCED', 'Operation already running or verified.', 409);
      }
      const nodes = queue.getPublicSnapshot().nodes;
      const approvedNodeIds: string[] = Array.isArray(body.approvedNodeIds) ? body.approvedNodeIds : [];
      const localOnly = body.localOnly !== false;
      const policyAt = localOnly ? null : registry.getProjectOffloadPolicy(op.project_id)?.approvedAt ?? null;
      for (const id of approvedNodeIds) {
        if (id === 'local_desktop') continue;
        if (localOnly || op.local_only || !remoteEligible.has(op.operation_id)) {
          throw new MultiMachineQueueError('LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED', 'Remote scheduling denied.', 403, { outboundBytes: 0 });
        }
        const node = nodes.find(n => n.nodeId === id && n.status === 'paired');
        if (!node || !approved(op.project_id, node, policyAt)) {
          throw new MultiMachineQueueError('NODE_NOT_APPROVED_FOR_PROJECT', 'Approve the live node and runner in Machines first.', 403);
        }
      }
      const item = queue.enqueueItem({
        unitId: 'slot_' + randomUUID(), tenantId: project.lobby_id, projectId: op.project_id,
        assignment: { operationId: op.operation_id, revision: op.assignment_revision, policyAt },
        coordinatorThreadId: project.root_thread_id, title: op.work_unit_id, taskKind: body.taskKind,
        priority: Number(body.priority ?? 50), localOnly, approvedNodeIds,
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

    if (path === '/api/workbench/phase54/queue/cancel' && method === 'POST') {
      const body = (await parseBody(req)) as Record<string, any>;
      const { queue, projectFor } = queueContext();
      const project = projectFor(String(body.projectId || ''));
      if (!project) throw new MultiMachineQueueError('TENANT_SCOPE_MISMATCH', 'Active owned project required.', 403);
      queue.cancelReservation({ unitId: body.unitId, tenantId: project.lobby_id, projectId: project.project_id,
        assignmentEpoch: body.assignmentEpoch });
      sendJson(res, { ok: true, queue: queue.getPublicSnapshot() }, 200, req);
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
