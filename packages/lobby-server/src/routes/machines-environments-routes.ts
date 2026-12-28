// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 51 (Sprint 51.0.3 / P22) — Hosted Unified Machines & Environments Routes
 * (`/api/v1/agent-lobby/lobbies/:lobbyId/machines-environments*`).
 *
 * Security invariants:
 * - Enforces strict 6-role RBAC:
 *   - Unauthenticated / non-member on any lobby -> 401/403.
 *   - Active member -> redacted read-only summary (zero endpoints/keys, `canManageNodes: false`).
 *   - Owner / Admin / Manager (`isManager === true`) -> full paired node list, challenge creation & revocation.
 *   - Viewer / Contributor / Approver calling revoke or pairing mutations -> 403 FORBIDDEN.
 */

import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import {
  PairedExecutionNodeRegistry, pairedNodeSha256Hex,
  PairedNodeError,
  type LobbySession,
  type PairedNodeTransport,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import { resolveLiveLobbyActor } from './project-scope.js';

export interface HostedMachinesEnvironmentsRouteContext {
  path: string;
  req: IncomingMessage;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
  registriesByLobby: Map<string, PairedExecutionNodeRegistry>;
}

function getLobbyRegistry(
  map: Map<string, PairedExecutionNodeRegistry>,
  lobbyId: string,
): PairedExecutionNodeRegistry {
  let reg = map.get(lobbyId);
  if (!reg) {
    const root = process.env.AGENT_OS_PAIRED_STATE_DIR;
    reg = new PairedExecutionNodeRegistry({
      stateFile: root ? join(root, pairedNodeSha256Hex(lobbyId), 'paired-nodes.json') : null,
      workspaceDir: process.cwd(),
    });
    map.set(lobbyId, reg);
  }
  return reg;
}

export async function handleHostedMachinesEnvironmentsRoutes(
  ctx: HostedMachinesEnvironmentsRouteContext,
): Promise<boolean> {
  const match = ctx.path.match(
    /^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/machines-environments(?:\/(pair-challenge|pair-complete|nodes)(?:\/([^/]+)(?:\/(revoke))?)?)?$/,
  );
  if (!match) return false;

  const lobbyId = decodeURIComponent(match[1]!);
  const sub = match[2];
  const nodeId = match[3] ? decodeURIComponent(match[3]) : undefined;
  const action = match[4];

  const lobby = ctx.scopedLobby?.lobby_id === lobbyId ? ctx.scopedLobby : await ctx.store.getLobby(lobbyId);
  if (!lobby) {
    ctx.json({ ok: false, code: 'LOBBY_NOT_FOUND', error: `Lobby "${lobbyId}" not found.` }, 404);
    return true;
  }

  const actor = await resolveLiveLobbyActor(
    {
      store: ctx.store,
      scopedLobby: lobby,
      isVerifiedPlatformAdminReq: ctx.isVerifiedPlatformAdminReq,
      verifiedAdminIdentity: ctx.verifiedAdminIdentity,
      sessionIdentity: ctx.sessionIdentity,
      isLobbyManager: ctx.isLobbyManager,
    },
    lobby,
  );

  if (!actor.identity) {
    ctx.json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required to inspect Machines & Environments.' }, 401);
    return true;
  }
  if (!actor.isMember && !actor.isManager) {
    ctx.json({ ok: false, code: 'FORBIDDEN', error: 'Lobby membership required.' }, 403);
    return true;
  }

  if ((sub && ctx.req.method !== 'POST') || (!sub && ctx.req.method !== 'GET')
      || (sub === 'nodes' && (!nodeId || action !== 'revoke')) || (sub !== 'nodes' && nodeId)) {
    ctx.json({ ok: false, code: 'INVALID_NODE_INPUT' }, 400);
    return true;
  }
  let registry: PairedExecutionNodeRegistry;
  try { registry = getLobbyRegistry(ctx.registriesByLobby, lobbyId); }
  catch {
    ctx.json({ ok: false, code: 'MACHINES_STATE_UNAVAILABLE' }, 503);
    return true;
  }

  // GET /machines-environments
  if (!sub && ctx.req.method === 'GET') {
    const canManageNodes = Boolean(actor.isManager);
    const nodes = registry.listNodes().map((n) =>
      canManageNodes
        ? n
        : {
            nodeId: n.nodeId,
            displayName: n.displayName,
            platform: n.platform,
            transport: n.transport,
            status: n.status,
            heartbeatFreshness: n.heartbeatFreshness,
            heartbeatProvesConnectivityOnly: true,
            credentialsMounted: false,
            walletAccess: false,
            redacted: true,
          },
    );
    ctx.json(
      {
        ok: true,
        lobbyId,
        executionBoundary: 'hosted_cloud_distinct_from_local_only',
        canManageNodes,
        supportedTransports: ['direct_lan', 'wireguard_mesh', 'hosted_relay'],
        pairedNodes: nodes,
        recentAttempts: canManageNodes ? registry.listAttempts().slice(-20).reverse().map(a => ({
          attemptId: a.attemptId, status: a.status, nodeId: a.nodeId, telemetry: a.telemetry,
        })) : [],
        persistence: process.env.AGENT_OS_PAIRED_STATE_DIR ? 'private_state' : 'server_session',
        guardrails: {
          localOnlyCannotOffload: true,
          pinnedRunnerImagesRequired: true,
          longLivedCredentialsForbidden: true,
          fencedCode: 'WORK_UNIT_FENCED',
        },
      },
      200,
    );
    return true;
  }

  // All mutations strictly require Owner / Admin / Manager (`actor.isManager === true`)
  if (!actor.isManager) {
    ctx.json(
      { ok: false, code: 'FORBIDDEN', error: 'Only Lobby Owners/Admins/Managers can pair or revoke execution nodes.' },
      403,
    );
    return true;
  }

  try {
    const body = await ctx.readBody(ctx.req, 16_384);
    const live = await resolveLiveLobbyActor(ctx, lobby);
    if (!live.isManager || live.identity !== actor.identity) {
      ctx.json({ ok: false, code: 'FORBIDDEN' }, 403);
      return true;
    }
    if (sub === 'pair-challenge' && ctx.req.method === 'POST') {
      const challenge = registry.createPairingChallenge({
        authenticatedOwnerId: actor.identity,
        transport: String(body?.transport ?? 'wireguard_mesh') as PairedNodeTransport,
        displayNameHint: typeof body?.displayNameHint === 'string' ? body.displayNameHint : undefined,
      });
      ctx.json({ ok: true, challenge }, 201);
      return true;
    }

    if (sub === 'pair-complete' && ctx.req.method === 'POST') {
      const node = registry.completePairingChallenge({
        challengeId: String(body?.challengeId ?? ''),
        authenticatedOwnerId: actor.identity,
        nodeId: String(body?.nodeId ?? ''),
        displayName: String(body?.displayName ?? ''),
        platform: (body?.platform === 'linux' ? 'linux' : String(body?.platform ?? '')) as 'linux',
        endpoint: String(body?.endpoint ?? ''),
        publicKeyPem: String(body?.publicKeyPem ?? ''),
        pinnedRunnerImages: Array.isArray(body?.pinnedRunnerImages) ? body.pinnedRunnerImages.map(String) : [],
        resourceCeilings: body?.resourceCeilings,
        signatureBase64: String(body?.signatureBase64 ?? ''),
      });
      ctx.json({ ok: true, node }, 201);
      return true;
    }

    if (sub === 'nodes' && nodeId && action === 'revoke' && ctx.req.method === 'POST') {
      const result = registry.revokeNode({
        nodeId,
        authenticatedRevokerId: actor.identity,
        reason: typeof body?.reason === 'string' ? body.reason : 'hosted_manager_revoked',
      });
      ctx.json({ ok: true, ...result }, 200);
      return true;
    }
  } catch (err) {
    if (err instanceof PairedNodeError) {
      ctx.json({ ok: false, code: err.code, error: err.message, ...(err.details ? { details: err.details } : {}) }, err.status);
      return true;
    }
    ctx.json({ ok: false, code: 'MACHINES_ENV_ERROR', error: 'Unable to process machine request.' }, 500);
    return true;
  }

  return false;
}
