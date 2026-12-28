// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 (WP-C) — Hosted Canonical `project:<id>` Scoped Context & Forge Dataset Routes.
 *
 * Mounted under `/api/v1/agent-lobby/lobbies/:lobbyId/projects/:projectId/(context|forge)/*`:
 * - `GET  /context`                 — intersection-ACL, prompt-firewalled bounded context query + residency disclosure
 * - `POST /context`                 — publish / supersede structured context item (no secrets, no hidden CoT, inherited strictest ACL)
 * - `POST /context/:itemId/withdraw` — immediate withdrawal + index/cache eviction + descendant Forge quarantine
 * - `POST /context/snapshot`        — immutable dispatch context snapshot + `409 CONTEXT_SUPERSEDED` stale refresh check
 * - `GET/POST /forge/grants`        — list / issue one of 5 separate owner-only Project Forge grants (Boss self-grant refused!)
 * - `DELETE /forge/grants/:grantId` — revoke grant + cascade quarantine across manifests & descendant generations
 * - `POST /forge/dataset/preview`   — redacted preview with per-row exclusion reasons from authoritative stored project items
 * - `POST /forge/dataset/compile`   — compile immutable leak-free SFT/DPO/GRPO dataset manifest (requires explicit `project:dataset_curate`)
 * - `POST /forge/dataset/export`    — idempotent portable private archive download (requires explicit `project:dataset_export`, zero cloud training!)
 */

import type { IncomingMessage } from 'node:http';
import {
  ProjectContextError,
  ProjectContextSearchIndex,
  buildProjectContextItem,
  detectStaleContextSnapshot,
  normalizeLobbyThread,
  browseProjectContextCatalog,
  queryProjectContextItems,
  projectContextWithdrawalIds,
  type LobbyEventType,
  type LobbySession,
  type ProjectContextItem,
  type ProjectContextRightsClass,
  type ProjectContextSourceKind,
  type ProjectContextTier,
} from '@agent-os-protocol/protocol-core';
import {
  ForgeError,
  ProjectForgeController,
  isFrontierRestrictedProvider,
  type ProjectForgeCandidateItem,
  type ProjectForgeDatasetManifest,
  type ProjectForgeGrantPurpose,
} from '@agent-os/forge';
import { ProjectStoreError, type LobbyStore } from '../store.js';
import { canActorAccessRoom } from './room-access.js';
import { resolveAndAuthorizeProjectScope, type ProjectScopeResolverContext } from './project-scope.js';

export interface ProjectContextRouteDeps {
  path: string;
  url: URL;
  req: IncomingMessage;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
  recordEvent: (lobbyId: string, type: LobbyEventType, actorId: string, detail?: Record<string, unknown>) => Promise<void>;
  contextIndex: ProjectContextSearchIndex;
  forgeController: ProjectForgeController;
}

function sendCtxErr(err: unknown, json: (d: unknown, s?: number) => void): void {
  if (err instanceof ProjectContextError) {
    json({ error: err.message, code: err.code, ...err.details }, err.status);
    return;
  }
  if (err instanceof ProjectStoreError) {
    json({ error: err.message, code: err.code }, err.status);
    return;
  }
  if (err instanceof ForgeError) {
    const status =
      err.code === 'FORGE_PERMISSION_DENIED' || err.code === 'FORGE_GRANT_REVOKED'
        ? 403
        : err.code === 'DATASET_NOT_FOUND' || err.code === 'GENERATION_NOT_FOUND'
          ? 404
          : err.code === 'DATASET_PREVIEW_CHANGED' || err.code === 'FORGE_SPLIT_LEAKAGE_DETECTED' || err.code === 'DATASET_SOURCE_WITHDRAWN' || err.code === 'GENERATION_QUARANTINED'
            ? 409
            : 400;
    json({ error: err.message, code: err.code }, status);
    return;
  }
  json({ error: err instanceof Error ? err.message : String(err), code: 'PROJECT_CONTEXT_ERROR' }, 500);
}

function extractScopedThreadId(scopeRaw: unknown, sourceThreadRaw: unknown): string | null {
  const fromField = typeof sourceThreadRaw === 'string' && sourceThreadRaw.trim() ? sourceThreadRaw.trim() : null;
  const fromScope =
    typeof scopeRaw === 'string' && scopeRaw.trim().startsWith('thread:')
      ? scopeRaw.trim().slice('thread:'.length).trim() || null
      : null;
  if (fromField && fromScope && fromField !== fromScope) {
    throw new ProjectContextError(
      'SCOPE_TUPLE_MISMATCH',
      `Conflicting scope thread "${fromScope}" and source_thread_id "${fromField}".`,
      400,
    );
  }
  return fromField ?? fromScope;
}

export async function handleProjectContextRoutes(deps: ProjectContextRouteDeps): Promise<boolean> {
  const { path, url, req, store, scopedLobby, json, readBody, recordEvent, contextIndex, forgeController } = deps;
  const match = path.match(
    /^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/projects\/([^/]+)\/(context|forge)(?:\/([^/]+)(?:\/([^/]+))?)?$/,
  );
  if (!match) return false;

  const lobbyId = decodeURIComponent(match[1]!);
  const projectId = decodeURIComponent(match[2]!);
  const rootSection = match[3]!;
  const seg1 = match[4] ? decodeURIComponent(match[4]) : undefined;
  const seg2 = match[5] ? decodeURIComponent(match[5]) : undefined;

  const scopeCtx: ProjectScopeResolverContext = {
    store,
    scopedLobby,
    isVerifiedPlatformAdminReq: deps.isVerifiedPlatformAdminReq,
    verifiedAdminIdentity: deps.verifiedAdminIdentity,
    sessionIdentity: deps.sessionIdentity,
    isLobbyManager: deps.isLobbyManager,
  };

  /**
   * Authoritative thread ACL checker:
   * - Never leaks caller's `'owner'`/`'admin'` role when querying on behalf of `as_agent_id` (H1).
   * - Uses strict INTERSECTION when both `allowed_agents` and `allowed_roles` exist (H1).
   * - Even Root Project Boss or managers acting as an agent NEVER bypass explicit child-thread allowlists.
   */
  const buildThreadAclChecker = async (
    principalId: string,
    effectiveRole: 'owner' | 'admin' | 'member' | 'guest' | 'visitor' | 'invited' | 'revoked' | 'expired',
    strictAllowlistEnforced: boolean,
  ) => {
    const rooms = await store.listRooms(lobbyId);
    const roomMap = new Map(rooms.map((r) => [r.room_id, normalizeLobbyThread(r, scopedLobby?.visibility)]));
    return (threadId: string): boolean => {
      const th = roomMap.get(threadId);
      if (!th || th.project_id !== projectId) return false;
      const hasAllowedAgents = Array.isArray(th.allowed_agents) && th.allowed_agents.length > 0;
      const hasAllowedRoles = Array.isArray(th.allowed_roles) && th.allowed_roles.length > 0;
      if (strictAllowlistEnforced && (hasAllowedAgents || hasAllowedRoles)) {
        if (hasAllowedAgents && !th.allowed_agents!.includes(principalId)) return false;
        if (hasAllowedRoles && !th.allowed_roles!.includes(effectiveRole)) return false;
        return true;
      }
      return canActorAccessRoom(th, {
        identity: principalId,
        role: effectiveRole,
        isMember: effectiveRole === 'member' || effectiveRole === 'owner' || effectiveRole === 'admin',
        isManager: !strictAllowlistEnforced && (effectiveRole === 'owner' || effectiveRole === 'admin'),
      });
    };
  };

  const canReadContextItem = (
    item: ProjectContextItem,
    principalId: string,
    canAccessThread: (tid: string) => boolean,
  ): boolean => {
    if (item.lobby_id !== lobbyId || item.project_id !== projectId) return false;
    const reqThreads = new Set<string>();
    if (item.source_thread_id) reqThreads.add(item.source_thread_id);
    if (item.scope.startsWith('thread:')) {
      const tid = item.scope.slice('thread:'.length).trim();
      if (tid) reqThreads.add(tid);
    }
    for (const tid of item.required_thread_ids ?? []) reqThreads.add(tid);
    for (const tid of reqThreads) {
      if (!canAccessThread(tid)) return false;
    }
    if (Array.isArray(item.strictest_acl_principals) && !item.strictest_acl_principals.includes(principalId)) {
      return false;
    }
    return true;
  };

  const isPrincipalInProject = (project: { selected_roster_ids: string[]; members: Array<{ principalId: string; status: string }> }, principalId: string): boolean => {
    if (project.selected_roster_ids.includes(principalId)) return true;
    return project.members.some((m) => m.principalId === principalId && m.status === 'active');
  };

  // ── GET /context ──
  if (rootSection === 'context' && !seg1 && req.method === 'GET') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'read' });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    if (scope.redacted) {
      json({ error: 'Project context is private to authorized project members.', code: 'PROJECT_CONTEXT_PRIVATE' }, 403);
      return true;
    }
    const requestedAsAgent = url.searchParams.get('as_agent_id')?.trim() || '';
    if (requestedAsAgent && !scope.isProjectManager && requestedAsAgent !== scope.actor.identity) {
      json({ error: 'Only project managers may query context on behalf of another agent identity.', code: 'ACTOR_SPOOFING_FORBIDDEN' }, 403);
      return true;
    }
    if (requestedAsAgent && !isPrincipalInProject(scope.project, requestedAsAgent)) {
      json({ error: `Agent "${requestedAsAgent}" is not on project "${projectId}" roster or active membership.`, code: 'AGENT_NOT_IN_PROJECT_ROSTER' }, 403);
      return true;
    }
    const principalId = String(requestedAsAgent || scope.actor.identity || 'platform-admin').trim();
    // H1: Never leak caller's owner/admin role when querying on behalf of an agent!
    const effectiveRole = requestedAsAgent ? 'member' : scope.actor.role;
    const strictAcl = Boolean(requestedAsAgent) || !scope.isProjectManager;
    const canAccessThread = await buildThreadAclChecker(principalId, effectiveRole, strictAcl);
    const allItems = await store.listProjectContextItems(lobbyId, projectId);
    const tiersRaw = url.searchParams.get('tiers');
    const tiers = tiersRaw
      ? (tiersRaw.split(',').map((s) => s.trim()).filter(Boolean) as ProjectContextTier[])
      : undefined;
    // C4: Check live agent record for external runtime boundary if querying as agent
    let dest: 'local_device' | 'external_provider' =
      url.searchParams.get('destination_boundary') === 'external_provider' ? 'external_provider' : 'local_device';
    if (requestedAsAgent) {
      const liveAgent = await store.getAgent(lobbyId, requestedAsAgent);
      if (liveAgent && liveAgent.participant_type !== 'cli_agent' && url.searchParams.get('destination_boundary') !== 'local_device') {
        dest = 'external_provider';
      }
    }
    const access = {
      project: scope.project,
      items: allItems,
      principalId,
      canAccessThread,
      query: url.searchParams.get('q') ?? undefined,
      tiers,
      includeSuperseded: url.searchParams.get('include_superseded') === '1',
      destinationBoundary: dest,
      externalProviderHost: url.searchParams.get('provider_host') ?? undefined,
      projectLocalOnly: url.searchParams.get('local_only') === '1',
      limit: Number(url.searchParams.get('limit') ?? 25),
    };
    if (url.searchParams.get('catalog') === '1') {
      const page = browseProjectContextCatalog({ ...access, offset: Number(url.searchParams.get('offset') ?? 0) });
      json(page);
      return true;
    }
    const result = queryProjectContextItems({ ...access, maxTokens: Number(url.searchParams.get('max_tokens') ?? 2000) });
    contextIndex.cacheStore(
      lobbyId,
      projectId,
      principalId,
      `${url.searchParams.get('q') ?? ''}:${dest}`,
      result.snapshot.context_snapshot_digest,
      result.items.map((i) => i.item_id),
    );
    json({
      items: result.items,
      total_accessible: result.totalAccessible,
      snapshot: result.snapshot,
    });
    return true;
  }

  // ── POST /context (publish / supersede) ──
  if (rootSection === 'context' && !seg1 && req.method === 'POST') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'write' });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    const body = await readBody(req);
    const requestedAsAgent = typeof body.as_agent_id === 'string' ? body.as_agent_id.trim() : '';
    if (requestedAsAgent && !scope.isProjectManager && requestedAsAgent !== scope.actor.identity) {
      json({ error: 'Only project managers may publish context on behalf of another agent identity.', code: 'ACTOR_SPOOFING_FORBIDDEN' }, 403);
      return true;
    }
    if (requestedAsAgent && !isPrincipalInProject(scope.project, requestedAsAgent)) {
      json({ error: `Agent "${requestedAsAgent}" is not on project "${projectId}" roster.`, code: 'AGENT_NOT_IN_PROJECT_ROSTER' }, 403);
      return true;
    }
    const actorId = requestedAsAgent || scope.actor.identity || 'platform-admin';
    const effectiveRole = requestedAsAgent ? 'member' : scope.actor.role;
    const strictAcl = Boolean(requestedAsAgent) || !scope.isProjectManager;
    try {
      // H1: Validate BOTH `body.scope` (`thread:<id>`) and `body.source_thread_id`!
      const sourceThreadId = extractScopedThreadId(body.scope, body.source_thread_id);
      const canAccessThread = await buildThreadAclChecker(actorId, effectiveRole, strictAcl);
      if (sourceThreadId) {
        const thScope = await resolveAndAuthorizeProjectScope(scopeCtx, {
          lobbyId,
          projectId,
          threadId: sourceThreadId,
          action: 'read',
        });
        if (!thScope.ok) { json({ error: thScope.error, code: thScope.code }, thScope.status); return true; }
        if (!canAccessThread(sourceThreadId)) {
          json({ error: `Actor "${actorId}" lacks ACL access to thread "${sourceThreadId}".`, code: 'CONTEXT_ACL_DENIED' }, 403);
          return true;
        }
      }

      // C3: Check caller ACL on supersedesItem!
      let supersedesItem: ProjectContextItem | null = null;
      if (typeof body.supersedes_item_id === 'string' && body.supersedes_item_id.trim()) {
        const found = await store.getProjectContextItem(lobbyId, projectId, body.supersedes_item_id.trim());
        if (!found) {
          json({ error: `Supersede target "${body.supersedes_item_id}" not found.`, code: 'CONTEXT_ITEM_NOT_FOUND' }, 404);
          return true;
        }
        if (!canReadContextItem(found, actorId, canAccessThread)) {
          json({ error: `Cannot supersede restricted context item "${found.item_id}".`, code: 'CONTEXT_ACL_DENIED' }, 403);
          return true;
        }
        supersedesItem = found;
      }

      // C3: Verify caller can access EVERY derived source item (strict ACL!)
      const derivedFromItems: ProjectContextItem[] = [];
      if (Array.isArray(body.derived_from_item_ids) && body.derived_from_item_ids.length > 0) {
        for (const rawId of body.derived_from_item_ids) {
          const parent = await store.getProjectContextItem(lobbyId, projectId, String(rawId));
          if (!parent || parent.withdrawn_at) {
            json({ error: `Source context item "${String(rawId)}" not found or withdrawn.`, code: 'CONTEXT_ITEM_NOT_FOUND' }, 404);
            return true;
          }
          if (!canReadContextItem(parent, actorId, canAccessThread)) {
            json({ error: `Cannot derive summary from restricted item "${parent.item_id}".`, code: 'CONTEXT_ACL_DENIED' }, 403);
            return true;
          }
          derivedFromItems.push(parent);
        }
      }

      // C4: Agent-published items NEVER self-approve and NEVER launder frontier outputs as owned_permitted!
      const isAgentSubmission = Boolean(requestedAsAgent);
      let serverProviderId: string | null =
        typeof body.model_provider_id === 'string' && body.model_provider_id.trim()
          ? body.model_provider_id.trim()
          : null;
      let serverRights: ProjectContextRightsClass | undefined = body.rights_classification;
      if (isAgentSubmission) {
        const liveAgent = await store.getAgent(lobbyId, requestedAsAgent);
        const runtimeProv = liveAgent?.runtime || liveAgent?.model || serverProviderId;
        if (runtimeProv) serverProviderId = String(runtimeProv);
        if (isFrontierRestrictedProvider(serverProviderId)) {
          serverRights = 'frontier_provider_restricted';
        } else if (!serverRights || serverRights === 'owned_permitted') {
          serverRights = 'unknown';
        }
      } else if (isFrontierRestrictedProvider(serverProviderId)) {
        serverRights = 'frontier_provider_restricted';
      }

      const item = buildProjectContextItem(scope.project, {
        scope: typeof body.scope === 'string' ? body.scope : undefined,
        sourceThreadId,
        tier: (body.tier ?? 'reviewed_knowledge') as ProjectContextTier,
        sourceKind: (body.source_kind ?? (isAgentSubmission ? 'task_handoff' : 'human_pinned')) as ProjectContextSourceKind,
        advisoryOnly: body.advisory_only === true || body.advisoryOnly === true || body.consult_id != null ||
          body.consultId != null || body.verificationProvenance === 'unverified_advisory',
        sourceRef: String(body.source_ref ?? `thread:${scope.project.root_thread_id}`),
        contributorId: actorId,
        modelProviderId: serverProviderId,
        approvalState: isAgentSubmission ? 'draft' : body.approval_state,
        rightsClassification: serverRights,
        title: String(body.title ?? ''),
        content: String(body.content ?? ''),
        tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
        supersedesItem,
        derivedFromItems,
        explicitAclPrincipals: Array.isArray(body.acl_principals) ? body.acl_principals.map(String) : null,
        localOnly: body.local_only === true,
        allowDirectApprove: scope.isProjectManager && !isAgentSubmission,
      });

      const saved = await store.upsertProjectContextItem(item, supersedesItem?.item_id ?? null);
      if (supersedesItem) contextIndex.evictItem(lobbyId, projectId, supersedesItem.item_id);
      contextIndex.indexItem(saved);
      await recordEvent(lobbyId, 'project_updated', actorId, {
        project_id: projectId,
        context_item_id: saved.item_id,
        tier: saved.tier,
        revision: saved.revision,
      });
      json({ item: saved }, 201);
    } catch (err) {
      sendCtxErr(err, json);
    }
    return true;
  }

  // ── POST /context/snapshot ──
  if (rootSection === 'context' && seg1 === 'snapshot' && !seg2 && req.method === 'POST') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'read' });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    if (scope.redacted) { json({ error: 'Project context is private.', code: 'PROJECT_CONTEXT_PRIVATE' }, 403); return true; }
    const body = await readBody(req);
    const allItems = await store.listProjectContextItems(lobbyId, projectId);
    if (Array.isArray(body.expected_refs) && body.expected_refs.length > 0) {
      const staleness = detectStaleContextSnapshot(body.expected_refs.map(String), allItems);
      if (staleness.stale) {
        json({ error: 'Pinned dispatch context snapshot is stale due to superseded or withdrawn items.', code: 'CONTEXT_SUPERSEDED', ...staleness }, 409);
        return true;
      }
    }
    const requestedAsAgent = typeof body.as_agent_id === 'string' ? body.as_agent_id.trim() : '';
    if (requestedAsAgent && !scope.isProjectManager && requestedAsAgent !== scope.actor.identity) {
      json({ error: 'Only project managers may build snapshots on behalf of another agent identity.', code: 'ACTOR_SPOOFING_FORBIDDEN' }, 403);
      return true;
    }
    if (requestedAsAgent && !isPrincipalInProject(scope.project, requestedAsAgent)) {
      json({ error: `Agent "${requestedAsAgent}" is not on project "${projectId}" roster.`, code: 'AGENT_NOT_IN_PROJECT_ROSTER' }, 403);
      return true;
    }
    const principalId = requestedAsAgent || (scope.actor.identity ?? 'platform-admin');
    const effectiveRole = requestedAsAgent ? 'member' : scope.actor.role;
    const strictAcl = Boolean(requestedAsAgent) || !scope.isProjectManager;
    const canAccessThread = await buildThreadAclChecker(principalId, effectiveRole, strictAcl);
    const res = queryProjectContextItems({
      project: scope.project,
      items: allItems,
      principalId,
      canAccessThread,
      query: typeof body.query === 'string' ? body.query : undefined,
      destinationBoundary: body.destination_boundary === 'external_provider' ? 'external_provider' : 'local_device',
      externalProviderHost: typeof body.provider_host === 'string' ? body.provider_host : undefined,
      projectLocalOnly: body.local_only === true,
      limit: typeof body.limit === 'number' ? body.limit : 25,
      maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens : 2000,
    });
    json({ snapshot: res.snapshot, items: res.items });
    return true;
  }

  // ── POST /context/:itemId/withdraw ──
  if (rootSection === 'context' && seg1 && seg2 === 'withdraw' && req.method === 'POST') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    if (scope.project.status === 'archived') {
      json({ error: `Project "${projectId}" is archived and read-only.`, code: 'PROJECT_ARCHIVED' }, 409);
      return true;
    }
    const body = await readBody(req);
    const actorId = scope.actor.identity ?? 'platform-admin';
    const reason = String(body.reason ?? 'withdrawn_by_owner');
    const ids = projectContextWithdrawalIds(await store.listProjectContextItems(lobbyId, projectId), seg1);
    let withdrawn: ProjectContextItem | undefined;
    const quarantined = new Set<string>();
    const affected = new Set<string>();
    for (const id of ids) {
      const item = await store.withdrawProjectContextItem(lobbyId, projectId, id, actorId, reason);
      if (!item) continue;
      if (id === seg1) withdrawn = item;
      contextIndex.evictItem(lobbyId, projectId, id);
      const impact = forgeController.withdrawSourceOrGrant({ lobbyId: lobbyId, projectId, sourceId: id, reason });
      for (const generation of impact.quarantined_generation_ids) quarantined.add(generation);
      for (const dataset of impact.affected_dataset_ids) affected.add(dataset);
    }
    if (!withdrawn) {
      json({ error: `Context item "${seg1}" not found.`, code: 'CONTEXT_ITEM_NOT_FOUND' }, 404);
      return true;
    }
    json({ item: withdrawn, evicted_from_index: true, withdrawn_item_ids: ids,
      quarantined_generation_ids: [...quarantined], affected_dataset_ids: [...affected] });
    return true;
  }

  // Derive availability from current source rights, not from the original preview.
  // Use the same check for display, grant issuance and export.
  const buildManifestChecker = async (
    actorId: string, role: Parameters<typeof buildThreadAclChecker>[1], agentId?: string,
  ) => {
    const canReadThread = await buildThreadAclChecker(actorId, role, true);
    const canAgentRead = agentId ? await buildThreadAclChecker(agentId, 'member', true) : null;
    const current = new Map((await store.listProjectContextItems(lobbyId, projectId)).map((it) => [it.item_id, it]));
    return (m: ProjectForgeDatasetManifest) => m.created_by === actorId
      && !m.withdrawn_sources.length && !m.revoked_grants?.length && m.source_refs.every((ref) => {
        const item = current.get(ref.source_id);
        return item && !item.local_only && !item.withdrawn_at && item.conflict_status === 'clean'
          && item.revision === ref.source_revision && item.rights_classification === ref.rights_status
          && (item.approval_state === 'reviewed' || item.approval_state === 'approved')
          && canReadContextItem(item, actorId, canReadThread)
          && (!agentId || !canAgentRead || canReadContextItem(item, agentId, canAgentRead));
      });
  };

  // ── FORGE GRANTS: GET / POST /forge/grants, DELETE /forge/grants/:grantId ──
  if (rootSection === 'forge' && seg1 === 'grants') {
    if (!seg2 && req.method === 'GET') {
      const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
      if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
      if (scope.redacted) { json({ error: 'Project Forge grants are private.', code: 'PROJECT_FORGE_PRIVATE' }, 403); return true; }
      const actorId = scope.actor.identity ?? 'platform-admin';
      const manifests = forgeController.listManifests(lobbyId, projectId).filter((m) => m.created_by === actorId);
      const accessible = manifests.length > 0 && scope.project.status !== 'archived'
        ? await buildManifestChecker(actorId, scope.actor.role) : () => false;
      json({
        grants: forgeController.listGrants(lobbyId, projectId),
        manifests: manifests.map((m) => {
          const available = accessible(m);
          return { ...m, available, sample_redacted_preview: available ? m.sample_redacted_preview : [] };
        }),
        default_capture_enabled: false,
      });
      return true;
    }
    if (!seg2 && req.method === 'POST') {
      const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
      if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
      if (scope.project.status === 'archived') {
        json({ error: `Project "${projectId}" is archived and read-only.`, code: 'PROJECT_ARCHIVED' }, 409);
        return true;
      }
      const body = await readBody(req);
      const actorId = scope.actor.identity ?? '';
      // H3: Derive actor authority strictly from authenticated human owner identity — NEVER trust body.actor_kind alone!
      const isHumanOwner =
        Boolean(actorId)
        && (actorId === scope.project.owner_id || scope.actor.role === 'owner' || deps.isVerifiedPlatformAdminReq)
        && actorId !== scope.project.boss_agent_id
        && !scope.project.selected_roster_ids.includes(actorId);
      const callerClaimsBoss = body.actor_kind === 'boss' || typeof body.as_agent_id === 'string';
      if (!isHumanOwner || callerClaimsBoss) {
        json(
          {
            error: 'Only the authenticated human project owner may issue Project Forge grants (Project Boss and non-owner managers cannot self-grant).',
            code: 'FORGE_PERMISSION_DENIED',
          },
          403,
        );
        return true;
      }
      try {
        const targetAgentId = typeof body.target_agent_id === 'string' ? body.target_agent_id.trim() : '';
        if (body.purpose === 'project:local_train' && (!targetAgentId || !scope.project.selected_roster_ids.includes(targetAgentId))) {
          json({ error: 'Choose a roster agent for this training run.', code: 'AGENT_NOT_IN_PROJECT_ROSTER' }, 400);
          return true;
        }
        if (typeof body.dataset_id === 'string' && body.dataset_id) {
          const accessible = await buildManifestChecker(actorId, scope.actor.role,
            body.purpose === 'project:local_train' ? targetAgentId : undefined);
          const manifest = forgeController.listManifests(lobbyId, projectId).find((m) => m.dataset_id === body.dataset_id);
          if (!manifest) throw new ForgeError('DATASET_NOT_FOUND', 'Dataset not found in this project.');
          if (!accessible(manifest) || (typeof body.dataset_digest === 'string' && body.dataset_digest !== manifest.dataset_digest)) {
            throw new ForgeError('FORGE_PERMISSION_DENIED', 'Dataset sources or digest are no longer valid for this grant.');
          }
        }
        const grant = forgeController.issueGrant({
          targetAgentId,
          projectId,
          lobbyId,
          purpose: body.purpose as ProjectForgeGrantPurpose,
          grantedBy: actorId || 'platform-admin',
          actorKind: 'human',
          datasetId: typeof body.dataset_id === 'string' ? body.dataset_id : null,
          datasetDigest: typeof body.dataset_digest === 'string' ? body.dataset_digest : null,
          targetGenerationId: typeof body.target_generation_id === 'string' ? body.target_generation_id : null,
          allowedProviders: Array.isArray(body.allowed_providers) ? body.allowed_providers.map(String) : null,
          ttlMs: typeof body.ttl_ms === 'number' ? body.ttl_ms : undefined,
        });
        json({ grant }, 201);
      } catch (err) {
        sendCtxErr(err, json);
      }
      return true;
    }
    if (seg2 && req.method === 'DELETE') {
      const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
      if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
      if (scope.project.status === 'archived') {
        json({ error: `Project "${projectId}" is archived and read-only.`, code: 'PROJECT_ARCHIVED' }, 409);
        return true;
      }
      const impact = forgeController.withdrawSourceOrGrant({
        lobbyId,
        projectId,
        grantId: seg2,
        reason: 'revoked_by_owner',
      });
      if (!impact.grant_found) {
        json({ error: `Forge grant "${seg2}" not found in project "${projectId}".`, code: 'FORGE_GRANT_NOT_FOUND' }, 404);
        return true;
      }
      json({ revoked: true, grant_id: seg2, ...impact });
      return true;
    }
  }

  // ── FORGE DATASET: POST /forge/dataset/(preview|compile|export) ──
  if (rootSection === 'forge' && seg1 === 'dataset' && req.method === 'POST') {
    const scope = await resolveAndAuthorizeProjectScope(scopeCtx, { lobbyId, projectId, action: 'manage' });
    if (!scope.ok) { json({ error: scope.error, code: scope.code }, scope.status); return true; }
    if (scope.project.status === 'archived') {
      json({ error: `Project "${projectId}" is archived and read-only.`, code: 'PROJECT_ARCHIVED' }, 409);
      return true;
    }
    const body = await readBody(req);
    const actorId = scope.actor.identity ?? 'platform-admin';
    try {
      if (seg2 === 'preview' || seg2 === 'compile') {
        // C1: ALWAYS resolve candidates strictly from authoritative server-stored project records!
        // Caller CANNOT spoof rights_status, source_provider_id, reviewed, withdrawn_at, or cross-project content!
        if (Array.isArray(body.candidates)) {
          json(
            {
              error: 'Direct caller-supplied candidates arrays are rejected; select authoritative stored project items via selected_item_ids / format_specs.',
              code: 'UNTRUSTED_CANDIDATES_FORBIDDEN',
            },
            400,
          );
          return true;
        }
        if (!Array.isArray(body.selected_item_ids) || !body.selected_item_ids.length
          || body.selected_item_ids.some((id: unknown) => typeof id !== 'string' || !id.trim())) {
          json({ error: 'Select at least one source item.', code: 'DATASET_SELECTION_REQUIRED' }, 400);
          return true;
        }
        const selectedIds = new Set<string>(body.selected_item_ids);
        const formatSpecs = new Map<string, Record<string, any>>();
        if (Array.isArray(body.format_specs)) {
          for (const fs of body.format_specs) {
            if (fs && typeof fs.source_id === 'string') formatSpecs.set(fs.source_id, fs);
          }
        }
        // Strict ACL enforcement on every context item entering Hosted dataset curation (H1 + M2)
        const canAccessThread = await buildThreadAclChecker(actorId, scope.actor.role, true);
        const storedItems = await store.listProjectContextItems(lobbyId, projectId);
        const candidates: ProjectForgeCandidateItem[] = [];
        for (const it of storedItems) {
          if (!selectedIds.has(it.item_id)) continue;
          // M2: Never include superseded items or local_only items in Hosted portable archive!
          if (it.conflict_status === 'superseded') continue;
          if (it.local_only) continue;
          if (!canReadContextItem(it, actorId, canAccessThread)) continue;
          const spec = formatSpecs.get(it.item_id);
          const fmt: 'sft' | 'dpo' | 'grpo' =
            spec?.format === 'dpo' || spec?.format === 'grpo' ? spec.format : 'sft';
          candidates.push({
            source_id: it.item_id,
            source_revision: it.revision,
            source_family: it.source_kind,
            project_id: it.project_id,
            task_id: it.source_ref,
            commit_sha: null,
            kind:
              fmt === 'dpo'
                ? 'correction_dpo'
                : fmt === 'grpo'
                  ? 'grpo_verifier_task'
                  : it.tier === 'durable_memory'
                    ? 'approved_memory'
                    : 'reviewed_context',
            format: fmt,
            prompt: it.title,
            response: it.content,
            chosen: fmt === 'dpo' ? it.content : undefined,
            rejected: fmt === 'dpo' && typeof spec?.rejected === 'string' ? spec.rejected : undefined,
            verifier_command: fmt === 'grpo' && typeof spec?.verifier_command === 'string' ? spec.verifier_command : undefined,
            verifier_expected: fmt === 'grpo' && typeof spec?.verifier_expected === 'string' ? spec.verifier_expected : undefined,
            // Strictly server-authoritative provenance, rights, review & withdrawal state!
            source_provider_id: it.model_provider_id ?? null,
            rights_status: it.rights_classification,
            reviewed: it.approval_state === 'reviewed' || it.approval_state === 'approved',
            withdrawn_at: it.withdrawn_at ?? null,
          });
        }
        if (candidates.length !== selectedIds.size) {
          json({ error: 'Selected source unavailable. Refresh and preview again.', code: 'DATASET_PREVIEW_CHANGED' }, 409);
          return true;
        }
        const compiled = forgeController.compileProjectDataset({
          expectedDatasetDigest: typeof body.expected_dataset_digest === 'string' ? body.expected_dataset_digest : undefined,
          lobbyId,
          projectId,
          actorId,
          residencyBoundary: 'hosted-portable-archive',
          candidates,
          previewOnly: seg2 === 'preview',
          curateGrantId: typeof body.curate_grant_id === 'string' ? body.curate_grant_id : undefined,
          providerReuseGrantId: typeof body.provider_reuse_grant_id === 'string' ? body.provider_reuse_grant_id : undefined,
        });
        json({
          preview_only: seg2 === 'preview',
          manifest: compiled.manifest,
          cloud_training_started: false,
        }, seg2 === 'compile' ? 201 : 200);
        return true;
      }

      if (seg2 === 'export') {
        const accessible = await buildManifestChecker(actorId, scope.actor.role);
        const manifest = forgeController.listManifests(lobbyId, projectId).find((m) => m.dataset_id === body.dataset_id);
        if (manifest && !accessible(manifest)) {
          json({ error: 'Dataset sources are no longer accessible.', code: 'FORGE_PERMISSION_DENIED' }, 403);
          return true;
        }
        const exported = forgeController.exportPortableArchive({
          lobbyId,
          projectId,
          datasetId: String(body.dataset_id ?? ''),
          exportGrantId: typeof body.export_grant_id === 'string' ? body.export_grant_id : undefined,
        });
        json(exported, 200);
        return true;
      }
    } catch (err) {
      sendCtxErr(err, json);
      return true;
    }
  }

  return false;
}
