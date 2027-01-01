// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 59 / Sprint 59.0.2 (`V9-17`) — Hosted Declarative Swarm Protocols & Budgeted
 * Message Bus Routes (`/api/v1/agent-lobby/lobbies/:lobbyId/swarm-protocols/*`).
 *
 * Security invariants:
 * - Enforces live 6-role RBAC via `resolveLiveLobbyActor` across SQLite WAL v3 & v4 stores:
 *   - Unauthenticated / guest -> `401 AUTH_REQUIRED`.
 *   - Revoked / invited / expired / non-member (`viewer`) -> `403 ACCESS_REVOKED`.
 *   - Active non-manager (`contributor`, `approver`) -> redacted read-only `GET /status`
 *     (`canManage: false`, zero vote signatures, zero raw host paths); ANY mutation returns
 *     `403 ROLE_FORBIDDEN`.
 *   - Owner / Admin / Manager -> full `canManage: true` + lifecycle mutations, with fresh
 *     live RBAC recheck AFTER `ctx.readBody(ctx.req)` so mid-request revocation fails closed.
 * - `Cache-Control: private, no-store` on every response.
 */

import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  SwarmMessageBusError,
  SwarmProtocolEngine,
  SwarmProtocolError,
  assertSafeSwarmBusStorageDir,
  parseSwarmProtocolYaml,
  runThreeProtocolComparison,
  type LobbySession,
  type SignedProtocolVoteInput,
  type SwarmProtocolKind,
  type ThreeProtocolComparisonReport,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import { resolveLiveLobbyActor } from './project-scope.js';

export interface HostedSwarmProtocolState {
  engine: SwarmProtocolEngine;
  compareDir: string;
  lastComparison: ThreeProtocolComparisonReport | null;
}

export interface HostedSwarmProtocolRouteContext {
  path: string;
  req: IncomingMessage;
  res: ServerResponse;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
  statesByLobby: Map<string, HostedSwarmProtocolState>;
  nowMs?: () => number;
}

function getOrCreateLobbyState(
  map: Map<string, HostedSwarmProtocolState>,
  lobbyId: string,
  nowMs?: () => number,
): HostedSwarmProtocolState {
  const existing = map.get(lobbyId);
  if (existing) return existing;

  const lobbyHash = createHash('sha256').update(lobbyId).digest('hex').slice(0, 24);
  const ephemeralNonce = `${process.pid}-${randomBytes(6).toString('hex')}`;
  const baseRoot = process.env.AGENT_OS_PHASE59_STATE_DIR?.trim() || join(tmpdir(), 'agent-os-lobby-phase59');
  const rootDir = assertSafeSwarmBusStorageDir(
    join(baseRoot, `lobby-${lobbyHash}-${ephemeralNonce}`),
    [process.cwd()],
  );
  const state: HostedSwarmProtocolState = {
    engine: new SwarmProtocolEngine({
      storeDir: join(rootDir, 'engine'),
      forbiddenCheckoutDirs: [process.cwd()],
      journalHmacKey: randomBytes(32),
      nowMs,
    }),
    compareDir: join(rootDir, 'comparisons'),
    lastComparison: null,
  };
  map.set(lobbyId, state);
  return state;
}

export async function handleHostedSwarmProtocolRoutes(
  ctx: HostedSwarmProtocolRouteContext,
): Promise<boolean> {
  const match = ctx.path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/swarm-protocols(\/.*)$/);
  if (!match) return false;

  ctx.res.setHeader('Cache-Control', 'private, no-store');

  const lobbyId = decodeURIComponent(match[1]!);
  const subPath = match[2]!;
  const method = ctx.req.method ?? 'GET';

  const lobby = ctx.scopedLobby?.lobby_id === lobbyId ? ctx.scopedLobby : await ctx.store.getLobby(lobbyId);
  if (!lobby) {
    ctx.json({ ok: false, code: 'LOBBY_NOT_FOUND', error: `Lobby "${lobbyId}" not found.` }, 404);
    return true;
  }

  const resolveActor = async () =>
    resolveLiveLobbyActor(
      {
        store: ctx.store,
        scopedLobby: await ctx.store.getLobby(lobbyId),
        isVerifiedPlatformAdminReq: ctx.isVerifiedPlatformAdminReq,
        verifiedAdminIdentity: ctx.verifiedAdminIdentity,
        sessionIdentity: ctx.sessionIdentity,
        isLobbyManager: ctx.isLobbyManager,
      },
      lobby,
    );

  const actor = await resolveActor();
  if (!actor.identity) {
    ctx.json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required for swarm protocol routes.' }, 401);
    return true;
  }
  if (
    actor.role === 'revoked' ||
    actor.role === 'invited' ||
    actor.role === 'expired' ||
    (!actor.isMember && !actor.isManager)
  ) {
    ctx.json({ ok: false, code: 'ACCESS_REVOKED', error: 'Active lobby membership required.' }, 403);
    return true;
  }

  try {
    const state = getOrCreateLobbyState(ctx.statesByLobby, lobbyId, ctx.nowMs);

    // GET .../swarm-protocols/status
    if (subPath === '/status' && method === 'GET') {
      const runs = state.engine.listRunSummaries();
      if (!actor.isManager) {
        // Redacted read-only summary for active non-manager members (no vote signatures or raw bus internals)
        ctx.json(
          {
            ok: true,
            surface: 'hosted',
            lobbyId,
            canManage: false,
            role: actor.role,
            defaultSpendMode: 'Browse only · $0',
            busMessagesNeverCountAsVotes: true,
            authorityBoundary: 'recommendation-only-human-approval-required',
            runCount: runs.length,
            runs: runs.map((r) => ({
              runId: r.runId,
              name: r.name,
              protocol: r.protocol,
              executionMode: r.executionMode,
              evidenceRevision: r.evidenceRevision,
              currentRoundNumber: r.currentRoundNumber,
              messageCount: r.busSnapshot.messageCount,
              refusalCount: r.busSnapshot.refusalCount,
              spentCostMicroUsd: r.busSnapshot.spentCostMicroUsd,
            })),
            hasComparison: Boolean(state.lastComparison),
          },
          200,
        );
        return true;
      }

      ctx.json(
        {
          ok: true,
          surface: 'hosted',
          lobbyId,
          canManage: true,
          role: actor.role,
          defaultSpendMode: 'Browse only · $0',
          busMessagesNeverCountAsVotes: true,
          authorityBoundary: 'recommendation-only-human-approval-required',
          supportedProtocols: ['hierarchical', 'peer_to_peer', 'adversarial_debate', 'self_organizing'],
          runCount: runs.length,
          runs,
          lastComparison: state.lastComparison,
        },
        200,
      );
      return true;
    }

    // All remaining endpoints are manager-only POST mutations
    if (method !== 'POST') {
      ctx.json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: `Method ${method} not allowed.` }, 405);
      return true;
    }
    if (!actor.isManager) {
      ctx.json(
        { ok: false, code: 'ROLE_FORBIDDEN', error: 'Only an active lobby manager/owner/admin may mutate swarm protocols.' },
        403,
      );
      return true;
    }

    const body = await ctx.readBody(ctx.req);

    // Re-evaluate LIVE RBAC after async body read so mid-request revocation fails closed
    const liveActor = await resolveActor();
    if (!liveActor.identity || !liveActor.isManager) {
      ctx.json({ ok: false, code: 'ACCESS_REVOKED', error: 'Manager privileges revoked before commit.' }, 403);
      return true;
    }

    if (subPath === '/validate-yaml') {
      const spec = parseSwarmProtocolYaml(String(body.yaml ?? ''));
      ctx.json({ ok: true, valid: true, spec }, 200);
      return true;
    }

    if (subPath === '/compare') {
      const runDir = join(state.compareDir, `cmp-${Date.now()}-${randomBytes(4).toString('hex')}`);
      const report = runThreeProtocolComparison({
        storeDir: runDir,
        forbiddenCheckoutDirs: [process.cwd()],
        question: typeof body.question === 'string' && body.question.trim() ? body.question.trim() : undefined,
        evidenceRevision:
          typeof body.evidenceRevision === 'string' && body.evidenceRevision.trim()
            ? body.evidenceRevision.trim()
            : undefined,
        options: Array.isArray(body.options) ? body.options.map(String) : undefined,
        nowMs: ctx.nowMs,
      });
      state.lastComparison = report;
      ctx.json({ ok: true, report }, 200);
      return true;
    }

    if (subPath === '/runs') {
      const run = state.engine.createRun({
        runId: String(body.runId ?? '').trim(),
        specOrYaml: typeof body.yaml === 'string' ? body.yaml : body.spec,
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
      ctx.json({ ok: true, run }, 201);
      return true;
    }

    const sendMatch = subPath.match(/^\/runs\/([^/]+)\/send$/);
    if (sendMatch) {
      const runId = decodeURIComponent(sendMatch[1]!);
      const result = state.engine.sendBusMessage(runId, {
        messageId: String(body.messageId ?? ''),
        senderAgentId: String(body.senderAgentId ?? ''),
        channelId: String(body.channelId ?? ''),
        recipientAgentIds: Array.isArray(body.recipientAgentIds) ? body.recipientAgentIds.map(String) : undefined,
        roundNumber: typeof body.roundNumber === 'number' ? body.roundNumber : 1,
        content: String(body.content ?? ''),
        costMicroUsd: typeof body.costMicroUsd === 'number' ? body.costMicroUsd : 0,
      });
      ctx.json({ ok: true, result }, 200);
      return true;
    }

    const switchMatch = subPath.match(/^\/runs\/([^/]+)\/switch-protocol$/);
    if (switchMatch) {
      const runId = decodeURIComponent(switchMatch[1]!);
      const run = state.engine.switchProtocol(runId, {
        toProtocol: String(body.toProtocol ?? '') as SwarmProtocolKind,
        proposedChannels: Array.isArray(body.proposedChannels) ? body.proposedChannels : undefined,
        proposedMaxCostMicroUsd:
          typeof body.proposedMaxCostMicroUsd === 'number' ? body.proposedMaxCostMicroUsd : undefined,
        evidenceRevision: typeof body.evidenceRevision === 'string' ? body.evidenceRevision : undefined,
      });
      ctx.json({ ok: true, run }, 200);
      return true;
    }

    const voteMatch = subPath.match(/^\/runs\/([^/]+)\/vote$/);
    if (voteMatch) {
      const runId = decodeURIComponent(voteMatch[1]!);
      const vote = state.engine.submitAuthenticatedVote(runId, body as SignedProtocolVoteInput);
      ctx.json({ ok: true, vote }, 200);
      return true;
    }

    const finalizeMatch = subPath.match(/^\/runs\/([^/]+)\/finalize$/);
    if (finalizeMatch) {
      const runId = decodeURIComponent(finalizeMatch[1]!);
      const consensus = state.engine.finalizeRound(runId);
      ctx.json({ ok: true, consensus }, 200);
      return true;
    }

    ctx.json({ ok: false, code: 'NOT_FOUND', error: `Unknown Hosted Phase 59 route: ${method} ${subPath}` }, 404);
    return true;
  } catch (err) {
    if (err instanceof SwarmProtocolError || err instanceof SwarmMessageBusError) {
      ctx.json({ ok: false, code: err.code, error: err.message, details: err.details ?? undefined }, err.status);
      return true;
    }
    ctx.json(
      { ok: false, code: 'PHASE59_INTERNAL_ERROR', error: err instanceof Error ? err.message : String(err) },
      500,
    );
    return true;
  }
}
