// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hosted Lobby HTTP routes for Phase 46 Sprint 46.0.4 (T18) + Sprint 46.0.5 Hardened —
 * Authorized Repository Harness Migration wired directly into real `HostedState` workflows.
 *
 * Security & workflow invariants:
 * - REFUSES raw caller-supplied `body.files` arrays (`400 MIGRATE_RAW_FILES_FORBIDDEN`):
 *   every Hosted preview and apply scans ONLY the lobby's connected authorized GitHub repository
 *   pinned to an immutable 40-char commit SHA via `resolveAuthorizedRepoSnapshot`.
 * - Fails closed (`409 MIGRATE_REPO_NOT_CONNECTED`) when no authorized repository is connected.
 * - Wires approved imports directly into REAL Hosted workflows (NOT an orphaned archive map):
 *   - Skills -> `HostedState.skills` (`status: 'draft'`, `origin: 'imported'`, visible in `/skills`)
 *   - Agents & Commands -> `HostedState.rosterDrafts` (`kind: 'import'`, `status: 'draft'`, never auto-executed)
 *   - Instructions & Rules -> `HostedState.memories` (`provenance: 'repo-sync'`, `pinned: false`)
 *   - MCP Servers -> `HostedState.harnessMigration.pendingMcpServers` (`enabled: false, autoStart: false, reviewRequired: true`)
 * - Intervening-edit-protected atomic rollback (`409 MIGRATE_ROLLBACK_INTERVENING_EDIT`):
 *   refuses rollback if any imported skill, draft, memory, or MCP entry was edited or activated since apply!
 * - Active workspace membership required for reads/preview; owner/admin manager required for apply & rollback.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  renderSkillMarkdown,
  slugifySkillName,
  type LobbySession,
  type SkillRecord,
} from '@agent-os-protocol/protocol-core';
import {
  HarnessMigrationError,
  buildHarnessMigrationPreviewFromFiles,
  type HarnessConflictPolicy,
  type HarnessMigrationPreview,
  type UnsupportedHarnessItem,
  type VirtualFileInput,
} from '@agent-os/adapters';
import type {
  HostedHarnessMigrationBackup,
  HostedHarnessMigrationPendingMcp,
  HostedHarnessMigrationState,
  HostedMemoryEntry,
} from '../hosted/hosted-state.js';
import type { RosterDraft } from '../hosted/roster-drafts.js';
import type { LobbyStore } from '../store.js';

export interface AuthorizedRepoSnapshot {
  repoFullName: string;
  revisionSha: string;
  files: VirtualFileInput[];
  unsupported?: UnsupportedHarnessItem[];
}

export interface HostedMigrateRouteDeps {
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
  /** Reads harness files exclusively from the workspace's connected authorized GitHub repository at a pinned 40-char commit SHA. */
  resolveAuthorizedRepoSnapshot?: (lobbyId: string, requestedRef?: string) => Promise<AuthorizedRepoSnapshot | null>;
  enforceSreGate?: (
    lobbyId: string,
    ctx: {
      action: string;
      actionKind: 'dispatch' | 'mutate' | 'read';
      threadId?: string;
      executionRef?: string;
    },
  ) => { allowed: boolean; status: number; code?: string; reason: string };
  nowMs?: () => number;
}

const ROUTE_RE = /^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/migrate\/(status|preview|apply|rollback)$/;

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function parseHostedConflictPolicy(raw: unknown): 'skip' | 'fail-on-conflict' | null {
  if (raw === undefined || raw === null || raw === '' || raw === 'skip') return 'skip';
  if (raw === 'fail-on-conflict') return 'fail-on-conflict';
  return null;
}

function emptyMigrationState(): HostedHarnessMigrationState {
  return {
    pendingMcpServers: [],
    backups: [],
    lastPreviewDigestSha256: null,
    lastPreviewRepo: null,
    lastPreviewRevisionSha: null,
    lastPreviewAt: null,
  };
}

function skillFingerprint(s: SkillRecord): string {
  return sha256(
    JSON.stringify({
      slug: s.slug,
      title: s.title,
      status: s.status,
      body: s.body,
      version: s.version,
      keywords: s.keywords,
      whenToUse: s.whenToUse,
      scope: s.scope,
      agents: s.agents,
      rooms: s.rooms,
    }),
  );
}

function draftFingerprint(d: RosterDraft): string {
  return sha256(
    JSON.stringify({
      slug: d.slug,
      title: d.title,
      kind: d.kind,
      status: d.status,
      content: d.content,
      tools: d.tools ?? null,
    }),
  );
}

function memoryFingerprint(m: HostedMemoryEntry): string {
  return sha256(
    JSON.stringify({
      title: m.title,
      content: m.content,
      scope: m.scope,
      tags: m.tags,
      revision: m.revision,
      pinned: m.pinned,
    }),
  );
}

function mcpFingerprint(m: HostedHarnessMigrationPendingMcp): string {
  return sha256(
    JSON.stringify({
      name: m.name,
      transport: m.transport,
      command: m.command ?? null,
      args: m.args ?? null,
      url: m.url ?? null,
      requiredEnvVarNames: m.requiredEnvVarNames,
      enabled: m.enabled,
      autoStart: m.autoStart,
      reviewRequired: m.reviewRequired,
      approvalStatus: m.approvalStatus,
    }),
  );
}

async function resolveMigrateActor(deps: HostedMigrateRouteDeps, lobby: LobbySession, nowMs: number) {
  if (deps.isVerifiedPlatformAdminReq) {
    return {
      role: 'admin' as const,
      identity: deps.verifiedAdminIdentity ?? deps.sessionIdentity(lobby.lobby_id) ?? 'platform-admin',
      isManager: true,
      isMember: true,
      revoked: false,
    };
  }
  const identity = deps.sessionIdentity(lobby.lobby_id);
  if (!identity) return { role: 'visitor' as const, identity: null, isManager: false, isMember: false, revoked: false };
  const member = await deps.store.getMember(lobby.lobby_id, identity);
  const status = String(member?.status ?? '');
  if (status === 'revoked') return { role: 'revoked' as const, identity, isManager: false, isMember: false, revoked: true };
  if (status === 'invited' || status === 'pending') return { role: 'guest' as const, identity, isManager: false, isMember: false, revoked: false };
  const expired = Boolean(member?.expires_at && Date.parse(member.expires_at) <= nowMs);
  if (expired) return { role: 'expired' as const, identity, isManager: false, isMember: false, revoked: false };
  const mgr = await deps.isLobbyManager(deps.store, lobby.lobby_id, identity);
  if (mgr || (status === 'active' && member?.role === 'owner')) {
    return { role: 'owner' as const, identity, isManager: true, isMember: true, revoked: false };
  }
  const role = String(member?.role ?? '');
  if (status === 'active' && !['viewer', 'guest', 'observer'].includes(role)) {
    return { role: 'member' as const, identity, isManager: false, isMember: true, revoked: false };
  }
  return { role: 'guest' as const, identity, isManager: false, isMember: false, revoked: false };
}

export async function handleHostedMigrateRoutes(deps: HostedMigrateRouteDeps): Promise<boolean> {
  const { path, req, store, scopedLobby, readBody, json } = deps;
  const m = path.match(ROUTE_RE);
  if (!m) return false;

  const lobbyId = decodeURIComponent(m[1]!);
  const action = m[2]! as 'status' | 'preview' | 'apply' | 'rollback';
  const method = req.method ?? 'GET';
  const nowMs = deps.nowMs?.() ?? Date.now();

  const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
  if (!lobby) {
    json({ ok: false, error: 'lobby not found' }, 404);
    return true;
  }

  const actor = await resolveMigrateActor(deps, lobby, nowMs);
  if (actor.revoked) {
    json({ ok: false, code: 'MEMBERSHIP_REVOKED', error: 'Workspace membership has been revoked.' }, 403);
    return true;
  }
  if (!actor.isMember) {
    json(
      {
        ok: false,
        code: 'MIGRATE_FORBIDDEN',
        error: actor.role === 'visitor' ? 'authentication required' : 'active member access required for harness migration',
      },
      actor.role === 'visitor' ? 401 : 403,
    );
    return true;
  }

  try {
    if (action === 'status' && method === 'GET') {
      const hs = store.readHostedState(lobbyId);
      const mig = hs.harnessMigration ?? emptyMigrationState();
      const importedSkills = (hs.skills ?? []).filter((s) => s.origin === 'imported' && String(s.source ?? '').startsWith('migrate:'));
      const importedDrafts = (hs.rosterDrafts ?? []).filter((d) => d.kind === 'import' && String(d.source ?? '').startsWith('migrate:'));
      const importedMemories = (hs.memories ?? []).filter((mem) => Array.isArray(mem.tags) && mem.tags.includes('imported-instruction'));
      json(
        {
          ok: true,
          repoConnected: Boolean(deps.resolveAuthorizedRepoSnapshot),
          importedSkillCount: importedSkills.length,
          importedDraftCount: importedDrafts.length,
          importedMemoryCount: importedMemories.length,
          pendingMcpServers: mig.pendingMcpServers ?? [],
          importedSkills: importedSkills.map((s) => ({ id: s.id, slug: s.slug, title: s.title, status: s.status, source: s.source })),
          importedDrafts: importedDrafts.map((d) => ({ id: d.id, slug: d.slug, title: d.title, status: d.status, source: d.source })),
          importedMemories: importedMemories.map((mem) => ({ id: mem.id, title: mem.title, tags: mem.tags })),
          backups: mig.backups ?? [],
          lastPreviewDigestSha256: mig.lastPreviewDigestSha256,
          lastPreviewRepo: mig.lastPreviewRepo,
          lastPreviewRevisionSha: mig.lastPreviewRevisionSha,
          lastPreviewAt: mig.lastPreviewAt,
          autoExecuted: false,
          entitlementsTransferred: false,
        },
        200,
      );
      return true;
    }

    if (method !== 'POST') {
      json({ ok: false, error: 'Method not allowed.' }, 405);
      return true;
    }

    const body = await readBody(req);

    // STRICTLY REFUSE caller-supplied raw file arrays on preview & apply!
    if ((action === 'preview' || action === 'apply') && body.files !== undefined) {
      json(
        {
          ok: false,
          code: 'MIGRATE_RAW_FILES_FORBIDDEN',
          error: 'Hosted harness migration scans only the connected authorized GitHub repository at a pinned commit SHA; caller-supplied file arrays are forbidden.',
        },
        400,
      );
      return true;
    }

    if (action === 'preview') {
      if (!deps.resolveAuthorizedRepoSnapshot) {
        json(
          {
            ok: false,
            code: 'MIGRATE_REPO_NOT_CONNECTED',
            error: 'Connect an authorized GitHub repository to this workspace before previewing Hosted harness migration.',
          },
          409,
        );
        return true;
      }
      const requestedRef = typeof body.ref === 'string' && body.ref.trim() ? body.ref.trim() : undefined;
      const snap = await deps.resolveAuthorizedRepoSnapshot(lobbyId, requestedRef);
      if (!snap || !/^[a-f0-9]{40}$/i.test(snap.revisionSha)) {
        json(
          {
            ok: false,
            code: 'MIGRATE_REPO_NOT_CONNECTED',
            error: 'No authorized GitHub repository or pinned 40-char commit revision could be resolved for this workspace.',
          },
          409,
        );
        return true;
      }

      const conflictPolicy = parseHostedConflictPolicy(body.conflictPolicy);
      if (!conflictPolicy) {
        json({ ok: false, code: 'MIGRATE_INVALID_INPUT', error: 'Hosted migration supports conflictPolicy "skip" or "fail-on-conflict" only.' }, 400);
        return true;
      }
      const preview: HarnessMigrationPreview = buildHarnessMigrationPreviewFromFiles({
        sourceLabel: `${snap.repoFullName}@${snap.revisionSha}`,
        files: snap.files,
        conflictPolicy,
      });
      if (snap.unsupported?.length) {
        preview.unsupportedItems.push(...snap.unsupported);
      }

      const hsLive = store.readHostedState(lobbyId);
      const hostedConflicts: string[] = [];
      for (const art of preview.artifacts) {
        if (art.format === 'claude-skill' || art.format === 'custom-skill') {
          const slug = slugifySkillName(art.slug || art.title);
          if ((hsLive.skills ?? []).some((s) => s.slug === slug)) hostedConflicts.push(`skill:${slug}`);
        } else if (['claude-agent', 'custom-agent', 'claude-command', 'custom-command'].includes(art.format)) {
          const slug = slugifySkillName(art.slug || art.title);
          if ((hsLive.rosterDrafts ?? []).some((d) => d.slug === slug && d.kind === 'import')) hostedConflicts.push(`draft:${slug}`);
        } else if (['claude-md', 'agents-md', 'gemini-md', 'cursorrules', 'cursor-rule', 'copilot-instructions'].includes(art.format)) {
          const title = `[Migrated ${art.format}] ${art.sourcePath}`.slice(0, 160);
          if ((hsLive.memories ?? []).some((mem) => mem.title === title)) hostedConflicts.push(`memory:${art.sourcePath}`);
        }
      }
      for (const srv of preview.mcpServers) {
        if ((hsLive.harnessMigration?.pendingMcpServers ?? []).some((p) => p.name === srv.name)) {
          hostedConflicts.push(`mcp:${srv.name}`);
        }
      }
      preview.conflictCount = hostedConflicts.length;

      // Reject oversized artifacts explicitly during preview instead of silently truncating during apply
      const HOSTED_MAX_SKILL_CHARS = 12_000;
      const HOSTED_MAX_DRAFT_CHARS = 8_000;
      const HOSTED_MAX_MEMORY_CHARS = 12_000;
      const oversizedItems: Array<{ sourcePath: string; format: string; actualChars: number; maxChars: number }> = [];
      for (const art of preview.artifacts) {
        const bodyLen = (art.scrubbedBody || art.title || '').length;
        const maxChars =
          art.format === 'claude-skill' || art.format === 'custom-skill'
            ? HOSTED_MAX_SKILL_CHARS
            : ['claude-agent', 'custom-agent', 'claude-command', 'custom-command'].includes(art.format)
              ? HOSTED_MAX_DRAFT_CHARS
              : HOSTED_MAX_MEMORY_CHARS;
        if (bodyLen > maxChars) {
          oversizedItems.push({ sourcePath: art.sourcePath, format: art.format, actualChars: bodyLen, maxChars });
          preview.unsupportedItems.push({
            sourcePath: art.sourcePath,
            reason: `Exceeds Hosted ${art.format} limit (${bodyLen} > ${maxChars} chars); refused instead of silently truncating.`,
          });
        }
      }

      store.mutateHostedState(lobbyId, (st) => {
        if (!st.harnessMigration) st.harnessMigration = emptyMigrationState();
        st.harnessMigration.lastPreviewDigestSha256 = preview.previewDigestSha256;
        st.harnessMigration.lastPreviewRepo = snap.repoFullName;
        st.harnessMigration.lastPreviewRevisionSha = snap.revisionSha;
        st.harnessMigration.lastPreviewAt = new Date(nowMs).toISOString();
        st.audit.push({
          at: nowMs,
          actor: actor.identity!,
          action: 'migrate.preview',
          subject: `${snap.repoFullName}@${snap.revisionSha.slice(0, 12)}:${preview.previewDigestSha256.slice(0, 12)}`,
        });
      });

      json(
        {
          ok: true,
          sourceRepo: snap.repoFullName,
          sourceRevisionSha: snap.revisionSha,
          hostedConflicts,
          oversizedItems,
          preview,
        },
        200,
      );
      return true;
    }

    if (!actor.isManager) {
      json(
        {
          ok: false,
          code: 'MIGRATE_ROLE_DENIED',
          error: `Role "${actor.role}" cannot apply or roll back Hosted harness migrations (requires owner or admin).`,
        },
        403,
      );
      return true;
    }
    if (lobby.status === 'quarantined' || lobby.status === 'closed') {
      json({ ok: false, code: 'LOBBY_NOT_ACTIVE', error: `Workspace is ${lobby.status}; migration mutations are disabled.` }, 403);
      return true;
    }

    if (action === 'apply') {
      if (body.explicitApproval !== true) {
        json(
          {
            ok: false,
            code: 'MIGRATE_APPROVAL_REQUIRED',
            error: 'Explicit human approval (explicitApproval=true) is required to apply harness migration.',
          },
          403,
        );
        return true;
      }
      const approvedDigest = String(body.approvedPreviewDigestSha256 ?? '').trim();
      const sourceRevisionSha = String(body.sourceRevisionSha ?? '').trim();
      if (!approvedDigest) {
        json({ ok: false, code: 'MIGRATE_INVALID_INPUT', error: 'approvedPreviewDigestSha256 is required.' }, 400);
        return true;
      }
      if (!/^[a-f0-9]{40}$/i.test(sourceRevisionSha)) {
        json({ ok: false, code: 'MIGRATE_INVALID_INPUT', error: 'A pinned 40-char sourceRevisionSha from preview is required.' }, 400);
        return true;
      }
      if (!deps.resolveAuthorizedRepoSnapshot) {
        json(
          {
            ok: false,
            code: 'MIGRATE_REPO_NOT_CONNECTED',
            error: 'Connect an authorized GitHub repository before applying Hosted harness migration.',
          },
          409,
        );
        return true;
      }

      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate(lobbyId, {
          action: 'hosted.migrate.apply',
          actionKind: 'mutate',
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          executionRef: `hosted-migrate-apply:${nowMs}`,
        });
        if (!gate.allowed) {
          json({ ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status);
          return true;
        }
      }

      const snap = await deps.resolveAuthorizedRepoSnapshot(lobbyId, sourceRevisionSha);
      if (!snap || snap.revisionSha.toLowerCase() !== sourceRevisionSha.toLowerCase()) {
        json(
          {
            ok: false,
            code: 'MIGRATE_PREVIEW_DRIFT',
            error: 'Authorized repository snapshot could not be verified at the exact pinned commit SHA.',
          },
          409,
        );
        return true;
      }

      const conflictPolicy = parseHostedConflictPolicy(body.conflictPolicy);
      if (!conflictPolicy) {
        json({ ok: false, code: 'MIGRATE_INVALID_INPUT', error: 'Hosted migration supports conflictPolicy "skip" or "fail-on-conflict" only.' }, 400);
        return true;
      }
      const livePreview = buildHarnessMigrationPreviewFromFiles({
        sourceLabel: `${snap.repoFullName}@${snap.revisionSha}`,
        files: snap.files,
        conflictPolicy,
      });
      if (livePreview.previewDigestSha256 !== approvedDigest) {
        json(
          {
            ok: false,
            code: 'MIGRATE_PREVIEW_DRIFT',
            error: 'Repository preview digest changed since review; re-preview and approve the current diff.',
          },
          409,
        );
        return true;
      }

      const oversizedApply: Array<{ sourcePath: string; format: string; actualChars: number; maxChars: number }> = [];
      for (const art of livePreview.artifacts) {
        const bodyLen = (art.scrubbedBody || art.title || '').length;
        const maxChars =
          art.format === 'claude-skill' || art.format === 'custom-skill'
            ? 12_000
            : ['claude-agent', 'custom-agent', 'claude-command', 'custom-command'].includes(art.format)
              ? 8_000
              : 12_000;
        if (bodyLen > maxChars) {
          oversizedApply.push({ sourcePath: art.sourcePath, format: art.format, actualChars: bodyLen, maxChars });
        }
      }
      if (oversizedApply.length > 0) {
        json(
          {
            ok: false,
            code: 'MIGRATE_ARTIFACT_TOO_LARGE',
            error: `Refused migration instead of truncating oversized artifact(s): ${oversizedApply
              .map((o) => `${o.sourcePath} (${o.actualChars} > ${o.maxChars} chars)`)
              .join(', ')}.`,
            oversizedItems: oversizedApply,
          },
          422,
        );
        return true;
      }

      type ApplyOutcome =
        | { ok: true; payload: Record<string, unknown> }
        | { ok: false; status: number; code: string; error: string };
      const outcomeBox: { value: ApplyOutcome } = {
        value: { ok: false, status: 500, code: 'MIGRATE_INTERNAL', error: 'Unexpected migration error.' },
      };

      const isoNow = new Date(nowMs).toISOString();
      const backupId = `hmig_${nowMs}_${randomBytes(4).toString('hex')}`;

      store.mutateHostedState(lobbyId, (st) => {
        if (!st.harnessMigration) st.harnessMigration = emptyMigrationState();
        st.skills ??= [];
        st.rosterDrafts ??= [];
        st.memories ??= [];

        const createdSkillIds: string[] = [];
        const createdDraftIds: string[] = [];
        const createdMemoryIds: string[] = [];
        const createdMcpServerNames: string[] = [];
        const appliedDigests: Record<string, string> = {};
        const skippedItems: string[] = [];
        const conflicts: string[] = [];

        const sourcePrefix = `migrate:${snap.repoFullName}@${snap.revisionSha.slice(0, 12)}`;

        // 1. Skills -> REAL `HostedState.skills` (status: 'draft', origin: 'imported')
        for (const art of livePreview.artifacts.filter((a) => a.format === 'claude-skill' || a.format === 'custom-skill')) {
          const slug = slugifySkillName(art.slug || art.title);
          const existingSkill = st.skills.find((s) => s.slug === slug);
          if (existingSkill) {
            if (conflictPolicy === 'fail-on-conflict') {
              conflicts.push(`skill:${slug}`);
              continue;
            }
            skippedItems.push(`skill:${slug}`);
            continue;
          }
          const id = `skill_mig_${randomBytes(4).toString('hex')}`;
          const bodyText = art.scrubbedBody || art.title;
          const content = renderSkillMarkdown({
            slug,
            title: art.title,
            version: 1,
            keywords: ['migrated', 'imported-draft'],
            whenToUse: `Imported from ${art.sourcePath}; review before activating.`,
            scope: `Imported draft skill from ${art.sourcePath}`,
            agents: [],
            updatedAt: isoNow,
            body: bodyText,
          });
          const revSha = sha256(content);
          const rec: SkillRecord = {
            id,
            slug,
            title: art.title,
            version: 1,
            keywords: ['migrated', 'imported-draft'],
            whenToUse: `Imported from ${art.sourcePath}; review before activating.`,
            scope: `Imported draft skill from ${art.sourcePath}`,
            agents: [],
            rooms: [],
            body: bodyText,
            origin: 'imported',
            source: `${sourcePrefix}:${art.sourcePath}`,
            status: 'draft',
            revisions: [{ version: 1, at: isoNow, actor: actor.identity!, note: `Imported via harness migration`, content, sha256: revSha }],
            createdAt: isoNow,
            updatedAt: isoNow,
          };
          st.skills.push(rec);
          createdSkillIds.push(id);
          appliedDigests[`skill:${id}`] = skillFingerprint(rec);
        }

        // 2. Agents & Commands -> REAL `HostedState.rosterDrafts` (kind: 'import', status: 'draft', autoExecuted=false)
        for (const art of livePreview.artifacts.filter((a) =>
          ['claude-agent', 'custom-agent', 'claude-command', 'custom-command'].includes(a.format),
        )) {
          const slug = slugifySkillName(art.slug || art.title);
          const existingDraft = st.rosterDrafts.find((d) => d.slug === slug && d.kind === 'import');
          if (existingDraft) {
            if (conflictPolicy === 'fail-on-conflict') {
              conflicts.push(`draft:${slug}`);
              continue;
            }
            skippedItems.push(`draft:${slug}`);
            continue;
          }
          const id = `draft_mig_${randomBytes(4).toString('hex')}`;
          const draft: RosterDraft = {
            id,
            kind: 'import',
            slug,
            title: art.title.slice(0, 120),
            content: art.scrubbedBody || art.title,
            source: `${sourcePrefix}:${art.sourcePath}`,
            status: 'draft',
            tools: 'read-only',
          };
          st.rosterDrafts.push(draft);
          createdDraftIds.push(id);
          appliedDigests[`draft:${id}`] = draftFingerprint(draft);
        }

        // 3. Instructions & Rules -> REAL `HostedState.memories` (`provenance: 'repo-sync'`, `pinned: false`)
        for (const art of livePreview.artifacts.filter((a) =>
          ['claude-md', 'agents-md', 'gemini-md', 'cursorrules', 'cursor-rule', 'copilot-instructions'].includes(a.format),
        )) {
          const title = `[Migrated ${art.format}] ${art.sourcePath}`.slice(0, 160);
          const existingMem = st.memories.find((mem) => mem.title === title);
          if (existingMem) {
            if (conflictPolicy === 'fail-on-conflict') {
              conflicts.push(`memory:${art.sourcePath}`);
              continue;
            }
            skippedItems.push(`memory:${art.sourcePath}`);
            continue;
          }
          const id = `mem_mig_${randomBytes(4).toString('hex')}`;
          const mem: HostedMemoryEntry = {
            id,
            title,
            content: art.scrubbedBody || '',
            scope: 'workspace',
            tags: ['imported-instruction', art.format],
            pinned: false,
            provenance: 'repo-sync',
            revision: 1,
            created_at: isoNow,
            updated_at: isoNow,
            created_by: actor.identity!,
          };
          st.memories.push(mem);
          createdMemoryIds.push(id);
          appliedDigests[`memory:${id}`] = memoryFingerprint(mem);
        }

        // 4. MCP servers -> `pendingMcpServers` (disabled, autoStart=false, reviewRequired=true, zero secrets!)
        for (const srv of livePreview.mcpServers) {
          const existingMcp = st.harnessMigration.pendingMcpServers.find((p) => p.name === srv.name);
          if (existingMcp) {
            if (conflictPolicy === 'fail-on-conflict') {
              conflicts.push(`mcp:${srv.name}`);
              continue;
            }
            skippedItems.push(`mcp:${srv.name}`);
            continue;
          }
          const entry: HostedHarnessMigrationPendingMcp = {
            name: srv.name,
            sourcePath: srv.sourcePath,
            transport: srv.transport,
            ...(srv.command ? { command: srv.command } : {}),
            ...(srv.args ? { args: srv.args } : {}),
            ...(srv.url ? { url: srv.url } : {}),
            requiredEnvVarNames: [...srv.requiredEnvVarNames],
            enabled: false,
            autoStart: false,
            reviewRequired: true,
            approvalStatus: 'pending-human-review',
            importedAt: isoNow,
            sourceRevisionSha: snap.revisionSha,
          };
          st.harnessMigration.pendingMcpServers.push(entry);
          createdMcpServerNames.push(srv.name);
          appliedDigests[`mcp:${srv.name}`] = mcpFingerprint(entry);
        }

        if (conflicts.length > 0) {
          // Roll back all partial in-memory pushes before returning 409!
          st.skills = st.skills.filter((s) => !createdSkillIds.includes(s.id));
          st.rosterDrafts = st.rosterDrafts.filter((d) => !createdDraftIds.includes(d.id));
          st.memories = st.memories.filter((mem) => !createdMemoryIds.includes(mem.id));
          st.harnessMigration.pendingMcpServers = st.harnessMigration.pendingMcpServers.filter((p) => !createdMcpServerNames.includes(p.name));
          outcomeBox.value = {
            ok: false,
            status: 409,
            code: 'MIGRATE_CONFLICT',
            error: `Refused migration due to ${conflicts.length} existing target conflict(s): ${conflicts.join(', ')}.`,
          };
          return;
        }

        const totalCreated =
          createdSkillIds.length + createdDraftIds.length + createdMemoryIds.length + createdMcpServerNames.length;
        if (totalCreated === 0) {
          outcomeBox.value = {
            ok: true,
            payload: {
              ok: true,
              backupId: null,
              sourceRepo: snap.repoFullName,
              sourceRevisionSha: snap.revisionSha,
              previewDigestSha256: livePreview.previewDigestSha256,
              idempotentNoOp: true,
              createdSkillIds: [],
              createdDraftIds: [],
              createdMemoryIds: [],
              createdMcpServerNames: [],
              skippedItems,
              excludedSecretsCount: livePreview.excludedSecrets.length,
              unsupportedCount: livePreview.unsupportedItems.length,
              autoExecuted: false,
              entitlementsTransferred: false,
              entitlementNotices: livePreview.entitlementNotices,
            },
          };
          return;
        }

        const backup: HostedHarnessMigrationBackup = {
          backupId,
          createdAt: isoNow,
          actor: actor.identity!,
          sourceRepo: snap.repoFullName,
          sourceRevisionSha: snap.revisionSha,
          previewDigestSha256: livePreview.previewDigestSha256,
          createdSkillIds,
          createdDraftIds,
          createdMemoryIds,
          createdMcpServerNames,
          appliedDigests,
          rolledBackAt: null,
          rolledBackBy: null,
        };
        st.harnessMigration.backups.push(backup);
        if (st.harnessMigration.backups.length > 30) {
          st.harnessMigration.backups = st.harnessMigration.backups.slice(-30);
        }
        st.audit.push({
          at: nowMs,
          actor: actor.identity!,
          action: 'migrate.apply',
          subject: `${backupId}:${snap.repoFullName}@${snap.revisionSha.slice(0, 12)}:${totalCreated}items`,
        });

        outcomeBox.value = {
          ok: true,
          payload: {
            ok: true,
            backupId,
            sourceRepo: snap.repoFullName,
            sourceRevisionSha: snap.revisionSha,
            previewDigestSha256: livePreview.previewDigestSha256,
            idempotentNoOp: false,
            createdSkillIds,
            createdDraftIds,
            createdMemoryIds,
            createdMcpServerNames,
            skippedItems,
            excludedSecretsCount: livePreview.excludedSecrets.length,
            unsupportedCount: livePreview.unsupportedItems.length,
            autoExecuted: false,
            entitlementsTransferred: false,
            entitlementNotices: livePreview.entitlementNotices,
          },
        };
      });

      const outcome = outcomeBox.value;
      if (!outcome.ok) {
        json({ ok: false, code: outcome.code, error: outcome.error }, outcome.status);
        return true;
      }
      json(outcome.payload, 200);
      return true;
    }

    if (action === 'rollback') {
      const backupId = String(body.backupId ?? '').trim();
      if (!backupId) {
        json({ ok: false, code: 'MIGRATE_INVALID_INPUT', error: 'backupId is required.' }, 400);
        return true;
      }
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate(lobbyId, {
          action: 'hosted.migrate.rollback',
          actionKind: 'mutate',
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          executionRef: `hosted-migrate-rollback:${backupId}`,
        });
        if (!gate.allowed) {
          json({ ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status);
          return true;
        }
      }

      type RbOutcome =
        | { ok: true; payload: Record<string, unknown> }
        | { ok: false; status: number; code: string; error: string; details?: Record<string, unknown> };
      const rbBox: { value: RbOutcome } = {
        value: { ok: false, status: 404, code: 'MIGRATE_BACKUP_NOT_FOUND', error: `Backup "${backupId}" not found.` },
      };

      store.mutateHostedState(lobbyId, (st) => {
        if (!st.harnessMigration) return;
        const bak = st.harnessMigration.backups.find((b) => b.backupId === backupId);
        if (!bak) return;
        if (bak.rolledBackAt) {
          rbBox.value = {
            ok: false,
            status: 409,
            code: 'MIGRATE_ALREADY_ROLLED_BACK',
            error: `Backup "${backupId}" was already rolled back at ${bak.rolledBackAt}.`,
          };
          return;
        }

        // Pre-flight intervening-edit verification BEFORE mutating any collection (FAIL CLOSED if digest missing!)
        const validDigest = (d: string | undefined): boolean => Boolean(d && /^[a-f0-9]{64}$/i.test(d));
        const modifiedItems: string[] = [];
        for (const sid of bak.createdSkillIds) {
          const found = (st.skills ?? []).find((s) => s.id === sid);
          const expected = bak.appliedDigests?.[`skill:${sid}`];
          if (!found || !validDigest(expected) || skillFingerprint(found) !== expected || found.status !== 'draft') {
            modifiedItems.push(`skill:${sid}`);
          }
        }
        for (const did of bak.createdDraftIds) {
          const found = (st.rosterDrafts ?? []).find((d) => d.id === did);
          const expected = bak.appliedDigests?.[`draft:${did}`];
          if (!found || !validDigest(expected) || draftFingerprint(found) !== expected || found.status !== 'draft') {
            modifiedItems.push(`draft:${did}`);
          }
        }
        for (const mid of bak.createdMemoryIds) {
          const found = (st.memories ?? []).find((mem) => mem.id === mid);
          const expected = bak.appliedDigests?.[`memory:${mid}`];
          if (!found || !validDigest(expected) || memoryFingerprint(found) !== expected) {
            modifiedItems.push(`memory:${mid}`);
          }
        }
        for (const name of bak.createdMcpServerNames) {
          const found = (st.harnessMigration.pendingMcpServers ?? []).find((p) => p.name === name);
          const expected = bak.appliedDigests?.[`mcp:${name}`];
          if (!found || !validDigest(expected) || mcpFingerprint(found) !== expected) {
            modifiedItems.push(`mcp:${name}`);
          }
        }

        if (modifiedItems.length > 0) {
          rbBox.value = {
            ok: false,
            status: 409,
            code: 'MIGRATE_ROLLBACK_INTERVENING_EDIT',
            error: `Refused rollback of "${backupId}": ${modifiedItems.length} imported item(s) were edited, activated, or removed after migration (${modifiedItems.join(', ')}).`,
            details: { modifiedItems },
          };
          return;
        }

        // Atomic removal of all records created by this backup
        st.skills = (st.skills ?? []).filter((s) => !bak.createdSkillIds.includes(s.id));
        st.rosterDrafts = (st.rosterDrafts ?? []).filter((d) => !bak.createdDraftIds.includes(d.id));
        st.memories = (st.memories ?? []).filter((mem) => !bak.createdMemoryIds.includes(mem.id));
        st.harnessMigration.pendingMcpServers = (st.harnessMigration.pendingMcpServers ?? []).filter(
          (p) => !bak.createdMcpServerNames.includes(p.name),
        );

        const rolledBackAt = new Date(nowMs).toISOString();
        bak.rolledBackAt = rolledBackAt;
        bak.rolledBackBy = actor.identity!;
        st.audit.push({
          at: nowMs,
          actor: actor.identity!,
          action: 'migrate.rollback',
          subject: backupId,
        });

        rbBox.value = {
          ok: true,
          payload: {
            ok: true,
            backupId,
            removedSkillIds: [...bak.createdSkillIds],
            removedDraftIds: [...bak.createdDraftIds],
            removedMemoryIds: [...bak.createdMemoryIds],
            removedMcpServerNames: [...bak.createdMcpServerNames],
            rolledBackAt,
          },
        };
      });

      const rb = rbBox.value;
      if (!rb.ok) {
        json({ ok: false, code: rb.code, error: rb.error, ...(rb.details ? { details: rb.details } : {}) }, rb.status);
        return true;
      }
      json(rb.payload, 200);
      return true;
    }

    return false;
  } catch (err) {
    if (err instanceof HarnessMigrationError) {
      json({ ok: false, code: err.code, error: err.message, details: err.details }, err.status);
      return true;
    }
    json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    return true;
  }
}
