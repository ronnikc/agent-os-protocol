// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 55 (Sprint 55.0.3) — Hosted Proof Pack v2 & Three-Supplier Comparison Routes.
 *
 * Security invariants:
 * - Enforces live per-request 6-role RBAC via `resolveLiveLobbyActor`.
 * - Revoked/expired sessions always receive `403 FORBIDDEN`.
 * - Private lobbies refuse unauthenticated reads (`401 AUTH_REQUIRED`) and non-members (`403 FORBIDDEN`).
 * - Public lobbies allow read-only `GET /proof-pack-v2` (zero private lobby/customer data).
 * - `POST /supplier-comparison/evaluate` requires an active authenticated member (`member`/`approver`/`admin`/`owner`),
 *   refuses unauthenticated (`401`) and guest/observer (`403`) callers, and binds `ownerId` strictly to `actor.identity`.
 */

import type { IncomingMessage } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  buildSupplierComparisonPublicTemplate,
  evaluateThreeSupplierComparison,
  evaluateV8MatchedTrialsSuite,
  SupplierComparisonError,
  type ApprovedSupplierSourceInput,
  type LobbySession,
  type V8MatchedTrialsFixture,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import { resolveLiveLobbyActor } from './project-scope.js';

export interface HostedPhase55RouteContext {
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
}

const REPO_ROOT = resolve(process.cwd());
const PROOF_PACK_V2_FILES = [
  'v8-proof-pack-witness-key.pub.pem',
  'v8-software-delivery-record-v1.json',
  'v8-supplier-comparison-delivery-record-v1.json',
  'v8-supplier-redacted-delivery-record-v1.json',
  'v8-supplier-comparison-template-v1.json',
  'v8-matched-trials-report-v1.json',
] as const;

export async function handleHostedPhase55ProofRoutes(
  ctx: HostedPhase55RouteContext,
): Promise<boolean> {
  const proofMatch = ctx.path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/proof-pack-v2$/);
  const evalMatch = ctx.path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/supplier-comparison\/evaluate$/);
  if (!proofMatch && !evalMatch) return false;

  const lobbyId = decodeURIComponent((proofMatch ?? evalMatch)![1]!);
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
  if (actor.role === 'revoked' || actor.role === 'expired') {
    ctx.json({ ok: false, code: 'FORBIDDEN', error: 'Revoked or expired session cannot access Proof Pack endpoints.' }, 403);
    return true;
  }

  if (proofMatch && ctx.req.method === 'GET') {
    if (lobby.visibility !== 'public') {
      if (!actor.identity) {
        ctx.json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required for private lobby.' }, 401);
        return true;
      }
      if (!actor.isMember && !actor.isManager) {
        ctx.json({ ok: false, code: 'FORBIDDEN', error: 'Membership required for private lobby.' }, 403);
        return true;
      }
    }
    const trialsPath = join(REPO_ROOT, 'spec', 'conformance', 'v8-matched-trials-20.json');
    const fixture = JSON.parse(readFileSync(trialsPath, 'utf8')) as V8MatchedTrialsFixture;
    const matchedTrials = evaluateV8MatchedTrialsSuite(fixture);
    const publicTemplate = buildSupplierComparisonPublicTemplate({ revision: '8.0.0' });
    const proofDir = join(REPO_ROOT, 'apps', 'website', 'proof-pack');
    ctx.json({
      ok: true,
      schemaVersion: 'agent-os/proof-pack-v2/v1',
      lobbyId,
      visibility: lobby.visibility,
      matchedTrials,
      publicTemplate,
      witnessFiles: PROOF_PACK_V2_FILES.map((name) => ({
        name,
        href: `/proof-pack/${name}`,
        present: existsSync(join(proofDir, name)),
      })),
    });
    return true;
  }

  if (evalMatch && ctx.req.method === 'POST') {
    if (!actor.identity) {
      ctx.json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required to evaluate supplier comparisons.' }, 401);
      return true;
    }
    if (!actor.isMember && !actor.isManager) {
      ctx.json({ ok: false, code: 'FORBIDDEN', error: 'Active member role required to evaluate supplier comparisons.' }, 403);
      return true;
    }
    try {
      const body = await ctx.readBody(ctx.req, 262_144);
      const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : `lobby:${lobbyId}`;
      const taskId = typeof body.taskId === 'string' && body.taskId.trim() ? body.taskId.trim() : 'task-hosted-supplier-comparison';
      const rawSources = Array.isArray(body.sources) ? (body.sources as ApprovedSupplierSourceInput[]) : [];
      const boundSources: ApprovedSupplierSourceInput[] = rawSources.map((s) => ({
        ...s,
        approvedBy: s && s.approved === true ? actor.identity! : '',
      }));
      const comparison = evaluateThreeSupplierComparison({
        projectId,
        taskId,
        ownerId: actor.identity,
        worker: {
          account_id: actor.identity,
          agent_id: 'agent-procurement-analyst',
          model_id: 'deterministic-hosted-comparator',
          display_name: 'Procurement Analyst (Hosted)',
          runtime_profile: 'hosted-text',
        },
        sources: boundSources,
      });
      ctx.json({ ok: true, comparison }, 200);
    } catch (err: unknown) {
      if (err instanceof SupplierComparisonError) {
        ctx.json({ ok: false, code: err.code, error: err.message }, err.httpStatus);
      } else {
        ctx.json(
          { ok: false, code: 'INVALID_SUPPLIER_SOURCE', error: err instanceof Error ? err.message : String(err) },
          400,
        );
      }
    }
    return true;
  }

  ctx.json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed.' }, 405);
  return true;
}
