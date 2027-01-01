// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 59 / Sprint 59.0.2 (`V9-17`) — Desktop Workbench Declarative Swarm Protocols &
 * Budgeted Multi-Topology Message Bus HTTP Routes (`/api/workbench/phase59/*`).
 *
 * Security invariants:
 * - Paired operator session enforced on EVERY mutation (`refuseWithoutOperator`) and on EVERY
 *   sensitive `GET` read (same-origin loopback + `hasOperatorSession` or `isOperatorBrowserRequest`).
 * - Private bus & protocol state directories live strictly OUTSIDE every git checkout and
 *   active workspace (`getDefaultOsUserDataDir()/phase59-swarm-protocols/<hash>` or
 *   `AGENT_OS_PHASE59_STATE_DIR` verified out-of-checkout).
 * - `Cache-Control: private, no-store` on every response.
 * - Zero private signing keys, HMAC keys, or raw host filesystem paths are returned in JSON.
 * - Browse-Only `$0` default (`maxMeteredCostMicroUsd: 0`) preserved unless explicitly authorized.
 */

import { createHash, randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import {
  SwarmMessageBusError,
  SwarmProtocolEngine,
  SwarmProtocolError,
  resolveSwarmRuntimeStorage,
  getDefaultOsUserDataDir,
  parseSwarmProtocolYaml,
  runThreeProtocolComparison,
  type SignedProtocolVoteInput,
  type SwarmProtocolKind,
  type SwarmProtocolSpec,
  type ThreeProtocolComparisonReport,
} from '@agent-os-protocol/protocol-core';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

export interface DesktopPhase59SwarmProtocolDeps {
  userDataDir: string;
  repoRoot: string;
  getActiveWorkspaceDir: () => string;
  operator?: OperatorRequestCheck;
  onEvent?: (type: string, payload: unknown) => void;
  nowMs?: () => number;
}

function sendPhase59Error(ctx: PanelRouteContext, err: unknown): void {
  if (err instanceof SwarmProtocolError || err instanceof SwarmMessageBusError) {
    ctx.sendJson(
      ctx.res,
      { ok: false, code: err.code, error: err.code === 'BUS_STORAGE_UNSAFE_PATH' ? 'Invalid swarm storage configuration.' : err.message, details: err.details ?? undefined },
      err.status,
      ctx.req,
    );
    return;
  }
  ctx.sendJson(
    ctx.res,
    {
      ok: false,
      code: 'PHASE59_INTERNAL_ERROR',
      error: 'Swarm protocol request failed.',
    },
    500,
    ctx.req,
  );
}

export class DesktopPhase59SwarmProtocolRuntime {
  public readonly engine: SwarmProtocolEngine;
  public readonly storeDir: string;
  public readonly compareDir: string;
  public lastComparison: ThreeProtocolComparisonReport | null = null;
  private readonly forbiddenCheckoutDirs: string[];
  private readonly nowMs?: () => number;

  constructor(opts: {
    userDataDir: string;
    repoRoot: string;
    activeWorkspaceDir: string;
    journalHmacKey?: Buffer | string;
    storeDirOverride?: string;
    nowMs?: () => number;
  }) {
    const ws = resolve(opts.activeWorkspaceDir);
    const scopeHash = createHash('sha256')
      .update(JSON.stringify([resolve(opts.userDataDir), ws]))
      .digest('hex')
      .slice(0, 12);
    this.forbiddenCheckoutDirs = [resolve(opts.repoRoot), ws];
    const baseRoot = opts.storeDirOverride?.trim()
      ? resolve(opts.storeDirOverride.trim())
      : process.env.AGENT_OS_PHASE59_STATE_DIR?.trim()
        ? resolve(process.env.AGENT_OS_PHASE59_STATE_DIR.trim())
        : join(getDefaultOsUserDataDir(), 'phase59-swarm-protocols');

    const { root: rootDir, journalHmacKey, runtimePolicy } = resolveSwarmRuntimeStorage(
      `desktop-${scopeHash}`, baseRoot, this.forbiddenCheckoutDirs, opts.journalHmacKey,
    );
    this.storeDir = join(rootDir, 'engine');
    this.compareDir = join(rootDir, 'comparisons');
    this.nowMs = opts.nowMs;

    this.engine = new SwarmProtocolEngine({
      storeDir: this.storeDir,
      forbiddenCheckoutDirs: this.forbiddenCheckoutDirs,
      journalHmacKey, runtimePolicy,
      nowMs: opts.nowMs,
    });
  }

  public runComparison(input?: {
    question?: string;
    evidenceRevision?: string;
    options?: string[];
  }): ThreeProtocolComparisonReport {
    const runDir = join(this.compareDir, `cmp-${Date.now()}-${randomBytes(4).toString('hex')}`);
    const report = runThreeProtocolComparison({
      storeDir: runDir,
      forbiddenCheckoutDirs: this.forbiddenCheckoutDirs,
      question: input?.question,
      evidenceRevision: input?.evidenceRevision,
      options: input?.options,
      nowMs: this.nowMs,
    });
    this.lastComparison = report;
    return report;
  }
}

export async function handleDesktopPhase59SwarmProtocolRoutes(
  ctx: PanelRouteContext,
  source: DesktopPhase59SwarmProtocolRuntime | (() => DesktopPhase59SwarmProtocolRuntime),
  deps: DesktopPhase59SwarmProtocolDeps,
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson } = ctx;
  if (!path.startsWith('/api/workbench/phase59/')) return false;

  res.setHeader('Cache-Control', 'private, no-store');

  const isMutation = method !== 'GET' && method !== 'HEAD';
  if (!deps.operator) {
    sendJson(res, { ok: false, code: 'AUTH_REQUIRED', error: 'Paired operator required.' }, 401, req);
    return true;
  }
  if (isMutation) {
    if (refuseWithoutOperator(ctx, deps.operator, 'Declarative swarm protocol control')) {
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
    if (!allowedRead && refuseWithoutOperator(ctx, deps.operator, 'Declarative swarm protocol status')) {
      return true;
    }
  }

  try {
    const runtime = typeof source === 'function' ? source() : source;
    const workspace = deps.getActiveWorkspaceDir();
    const read = async () => {
      const body = await parseBody(req);
      if (!deps.operator?.isOperatorBrowserRequest(req) || deps.getActiveWorkspaceDir() !== workspace) {
        throw new SwarmProtocolError('PERMISSION_EXPANSION_FORBIDDEN', 'Operator or workspace changed before commit.', 403);
      }
      return body;
    };
    if (path === '/api/workbench/phase59/status' && method === 'GET') {
      const runs = runtime.engine.listRunSummaries();
      sendJson(
        res,
        {
          ok: true,
          surface: 'desktop',
          storeIsolatedFromCheckout: true,
          defaultSpendMode: 'Browse only · $0',
          busMessagesNeverCountAsVotes: true,
          authorityBoundary: 'recommendation-only-human-approval-required',
          supportedProtocols: ['hierarchical', 'peer_to_peer', 'adversarial_debate', 'self_organizing'],
          runCount: runs.length,
          runs,
          lastComparison: runtime.lastComparison,
        },
        200,
        req,
      );
      return true;
    }

    // POST /api/workbench/phase59/validate-yaml
    if (path === '/api/workbench/phase59/validate-yaml' && method === 'POST') {
      const body = await read();
      const spec = parseSwarmProtocolYaml(String(body.yaml ?? ''));
      sendJson(res, { ok: true, valid: true, spec }, 200, req);
      return true;
    }

    // POST /api/workbench/phase59/compare
    if (path === '/api/workbench/phase59/compare' && method === 'POST') {
      const body = await read();
      const report = runtime.runComparison({
        question: typeof body.question === 'string' && body.question.trim() ? body.question.trim() : undefined,
        evidenceRevision:
          typeof body.evidenceRevision === 'string' && body.evidenceRevision.trim()
            ? body.evidenceRevision.trim()
            : undefined,
        options: Array.isArray(body.options) ? body.options.map(String) : undefined,
      });
      deps.onEvent?.('phase59_comparison_completed', {
        identicalInputsDigest: report.identicalInputsDigest,
        executionMode: report.executionMode,
      });
      sendJson(res, { ok: true, report }, 200, req);
      return true;
    }

    // POST /api/workbench/phase59/runs
    if (path === '/api/workbench/phase59/runs' && method === 'POST') {
      const body = await read();
      const run = runtime.engine.createRun({
        runId: String(body.runId ?? '').trim(),
        specOrYaml: typeof body.yaml === 'string' ? body.yaml : (body.spec as SwarmProtocolSpec),
        trustedPublicKeysByPrincipal:
          body.trustedPublicKeysByPrincipal && typeof body.trustedPublicKeysByPrincipal === 'object'
            ? (body.trustedPublicKeysByPrincipal as Record<string, string>)
            : {},
        optionAuthorsByOption:
          body.optionAuthorsByOption && typeof body.optionAuthorsByOption === 'object'
            ? (body.optionAuthorsByOption as Record<string, string[]>)
            : undefined,
        allowPositiveMeteredSpend: body.allowPositiveMeteredSpend === true,
        spendAuthorizedBy: typeof body.spendAuthorizedBy === 'string' ? body.spendAuthorizedBy : undefined,
      });
      deps.onEvent?.('phase59_run_created', { runId: run.runId, protocol: run.protocol });
      sendJson(res, { ok: true, run }, 201, req);
      return true;
    }

    // POST /api/workbench/phase59/runs/:runId/send
    const sendMatch = path.match(/^\/api\/workbench\/phase59\/runs\/([^/]+)\/send$/);
    if (sendMatch && method === 'POST') {
      const runId = decodeURIComponent(sendMatch[1]!);
      const body = await read();
      const result = runtime.engine.sendBusMessage(runId, {
        messageId: String(body.messageId ?? ''),
        senderAgentId: String(body.senderAgentId ?? ''),
        channelId: String(body.channelId ?? ''),
        recipientAgentIds: Array.isArray(body.recipientAgentIds) ? body.recipientAgentIds.map(String) : undefined,
        roundNumber: typeof body.roundNumber === 'number' ? body.roundNumber : 1,
        content: String(body.content ?? ''),
        costMicroUsd: typeof body.costMicroUsd === 'number' ? body.costMicroUsd : 0,
      });
      sendJson(res, { ok: true, result }, 200, req);
      return true;
    }

    // POST /api/workbench/phase59/runs/:runId/switch-protocol
    const switchMatch = path.match(/^\/api\/workbench\/phase59\/runs\/([^/]+)\/switch-protocol$/);
    if (switchMatch && method === 'POST') {
      const runId = decodeURIComponent(switchMatch[1]!);
      const body = await read();
      const run = runtime.engine.switchProtocol(runId, {
        toProtocol: String(body.toProtocol ?? '') as SwarmProtocolKind,
        proposedChannels: Array.isArray(body.proposedChannels) ? body.proposedChannels : undefined,
        proposedMaxCostMicroUsd:
          typeof body.proposedMaxCostMicroUsd === 'number' ? body.proposedMaxCostMicroUsd : undefined,
        evidenceRevision: typeof body.evidenceRevision === 'string' ? body.evidenceRevision : undefined,
      });
      deps.onEvent?.('phase59_protocol_switched', { runId: run.runId, protocol: run.protocol });
      sendJson(res, { ok: true, run }, 200, req);
      return true;
    }

    // POST /api/workbench/phase59/runs/:runId/vote
    const voteMatch = path.match(/^\/api\/workbench\/phase59\/runs\/([^/]+)\/vote$/);
    if (voteMatch && method === 'POST') {
      const runId = decodeURIComponent(voteMatch[1]!);
      const body = await read();
      const vote = runtime.engine.submitAuthenticatedVote(runId, body as unknown as SignedProtocolVoteInput);
      sendJson(res, { ok: true, vote }, 200, req);
      return true;
    }

    // POST /api/workbench/phase59/runs/:runId/finalize
    const finalizeMatch = path.match(/^\/api\/workbench\/phase59\/runs\/([^/]+)\/finalize$/);
    if (finalizeMatch && method === 'POST') {
      const runId = decodeURIComponent(finalizeMatch[1]!);
      const consensus = runtime.engine.finalizeRound(runId);
      deps.onEvent?.('phase59_round_finalized', { runId, outcome: consensus.outcome });
      sendJson(res, { ok: true, consensus }, 200, req);
      return true;
    }

    sendJson(res, { ok: false, code: 'NOT_FOUND', error: `Unknown Phase 59 route: ${method} ${path}` }, 404, req);
    return true;
  } catch (err) {
    sendPhase59Error(ctx, err);
    return true;
  }
}
