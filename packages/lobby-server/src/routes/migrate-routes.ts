// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hosted Lobby HTTP routes for Phase 46 Sprint 46.0.4 (T18) — Authorized Repository Harness Migration.
 *
 * Routes:
 * - `GET  /api/v1/agent-lobby/lobbies/:id/migrate/status`   (active member+ read of imported sanitized configs & history)
 * - `POST /api/v1/agent-lobby/lobbies/:id/migrate/preview`  (active member+ pure read-only diff preview over authorized repo files)
 * - `POST /api/v1/agent-lobby/lobbies/:id/migrate/apply`    (manager only; explicitApproval + digest + SRE gate + atomic backup)
 * - `POST /api/v1/agent-lobby/lobbies/:id/migrate/rollback` (manager only; transactional restore of prior Hosted state)
 *
 * Security invariants:
 * - Active workspace membership required for reads (`401`/`403` for visitors/guests/revoked/expired);
 *   owner/admin manager role required for apply & rollback.
 * - Never persists raw API keys, bearer tokens, env secrets, or session cookies; only redacted artifacts and
 *   disabled MCP definitions (`enabled: false, autoStart: false, reviewRequired: true`) are stored.
 * - Never auto-executes imported commands or MCP servers; never claims third-party subscription transfer.
 */

import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { LobbySession } from '@agent-os-protocol/protocol-core';
import {
  HarnessMigrationError,
  buildHarnessMigrationPreviewFromFiles,
  type HarnessConflictPolicy,
  type HarnessMigrationPreview,
  type VirtualFileInput,
} from '@agent-os/adapters';
import type { HostedHarnessMigrationBackup, HostedHarnessMigrationState } from '../hosted/hosted-state.js';
import type { LobbyStore } from '../store.js';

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

function parseConflictPolicy(raw: unknown): HarnessConflictPolicy {
  if (raw === 'backup-and-overwrite' || raw === 'fail-on-conflict') return raw;
  return 'skip';
}

function emptyMigrationState(): HostedHarnessMigrationState {
  return { files: {}, backups: [], lastPreviewDigestSha256: null, lastPreviewAt: null };
}

function sanitizeVirtualFiles(raw: unknown): VirtualFileInput[] {
  if (!Array.isArray(raw)) return [];
  const out: VirtualFileInput[] = [];
  for (const item of raw.slice(0, 120)) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const relPath = typeof rec.relPath === 'string' ? rec.relPath.trim() : '';
    const content = typeof rec.content === 'string' ? rec.content : '';
    if (!relPath || relPath.startsWith('/') || relPath.includes('..') || content.length > 512 * 1024) {
      continue;
    }
    out.push({ relPath, content });
  }
  return out;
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
      json(
        {
          ok: true,
          fileCount: Object.keys(mig.files).length,
          files: Object.keys(mig.files).sort(),
          backups: mig.backups,
          lastPreviewDigestSha256: mig.lastPreviewDigestSha256,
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

    if (action === 'preview') {
      const repoLabel =
        typeof body.repoLabel === 'string' && body.repoLabel.trim()
          ? body.repoLabel.trim()
          : `hosted-lobby:${lobbyId}`;
      const conflictPolicy = parseConflictPolicy(body.conflictPolicy);
      const files = sanitizeVirtualFiles(body.files);
      const hs = store.readHostedState(lobbyId);
      const existingMap = new Map<string, string>(Object.entries(hs.harnessMigration?.files ?? {}));

      const preview: HarnessMigrationPreview = buildHarnessMigrationPreviewFromFiles({
        sourceLabel: repoLabel,
        files,
        existingTargetFiles: existingMap,
        conflictPolicy,
      });

      store.mutateHostedState(lobbyId, (st) => {
        if (!st.harnessMigration) st.harnessMigration = emptyMigrationState();
        st.harnessMigration.lastPreviewDigestSha256 = preview.previewDigestSha256;
        st.harnessMigration.lastPreviewAt = new Date(nowMs).toISOString();
        st.audit.push({
          at: nowMs,
          actor: actor.identity!,
          action: 'migrate.preview',
          subject: `${repoLabel}:${preview.previewDigestSha256.slice(0, 12)}`,
        });
      });

      json({ ok: true, preview }, 200);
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
      if (!approvedDigest) {
        json({ ok: false, code: 'MIGRATE_INVALID_INPUT', error: 'approvedPreviewDigestSha256 is required.' }, 400);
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

      const repoLabel =
        typeof body.repoLabel === 'string' && body.repoLabel.trim()
          ? body.repoLabel.trim()
          : `hosted-lobby:${lobbyId}`;
      const conflictPolicy = parseConflictPolicy(body.conflictPolicy);
      const files = sanitizeVirtualFiles(body.files);

      type ApplyBox =
        | { ok: true; payload: Record<string, unknown> }
        | { ok: false; status: number; code: string; error: string };
      const box: { value: ApplyBox } = {
        value: { ok: false, status: 500, code: 'MIGRATE_INTERNAL', error: 'Unexpected migration error.' },
      };

      store.mutateHostedState(lobbyId, (st) => {
        if (!st.harnessMigration) st.harnessMigration = emptyMigrationState();
        const existingMap = new Map<string, string>(Object.entries(st.harnessMigration.files));
        const livePreview = buildHarnessMigrationPreviewFromFiles({
          sourceLabel: repoLabel,
          files,
          existingTargetFiles: existingMap,
          conflictPolicy,
        });

        if (livePreview.previewDigestSha256 !== approvedDigest) {
          box.value = {
            ok: false,
            status: 409,
            code: 'MIGRATE_PREVIEW_DRIFT',
            error: 'Repository preview digest changed since review; re-preview and approve the current diff.',
          };
          return;
        }
        if (conflictPolicy === 'fail-on-conflict' && livePreview.conflictCount > 0) {
          box.value = {
            ok: false,
            status: 409,
            code: 'MIGRATE_CONFLICT',
            error: `Refused migration due to ${livePreview.conflictCount} conflicting target file(s).`,
          };
          return;
        }

        const toWrite = livePreview.plannedFiles.filter((f) => f.kind === 'added' || f.kind === 'modified');
        const skipped = livePreview.plannedFiles
          .filter((f) => f.kind === 'conflict' && conflictPolicy === 'skip')
          .map((f) => f.targetRelPath);

        if (toWrite.length === 0) {
          box.value = {
            ok: true,
            payload: {
              ok: true,
              backupId: null,
              previewDigestSha256: livePreview.previewDigestSha256,
              idempotentNoOp: true,
              writtenFiles: [],
              skippedFiles: skipped,
              excludedSecretsCount: livePreview.excludedSecrets.length,
              unsupportedCount: livePreview.unsupportedItems.length,
              autoExecuted: false,
              entitlementsTransferred: false,
              entitlementNotices: livePreview.entitlementNotices,
            },
          };
          return;
        }

        const backupId = `hmig_${nowMs}_${randomBytes(4).toString('hex')}`;
        const previousFiles: Record<string, string | null> = {};
        for (const f of toWrite) {
          previousFiles[f.targetRelPath] = Object.prototype.hasOwnProperty.call(st.harnessMigration.files, f.targetRelPath)
            ? st.harnessMigration.files[f.targetRelPath]!
            : null;
          st.harnessMigration.files[f.targetRelPath] = f.content;
        }

        const backup: HostedHarnessMigrationBackup = {
          backupId,
          createdAt: new Date(nowMs).toISOString(),
          actor: actor.identity!,
          previewDigestSha256: livePreview.previewDigestSha256,
          previousFiles,
          writtenFiles: toWrite.map((f) => f.targetRelPath),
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
          subject: `${backupId}:${toWrite.length}files`,
        });

        box.value = {
          ok: true,
          payload: {
            ok: true,
            backupId,
            previewDigestSha256: livePreview.previewDigestSha256,
            idempotentNoOp: false,
            writtenFiles: backup.writtenFiles,
            skippedFiles: skipped,
            excludedSecretsCount: livePreview.excludedSecrets.length,
            unsupportedCount: livePreview.unsupportedItems.length,
            autoExecuted: false,
            entitlementsTransferred: false,
            entitlementNotices: livePreview.entitlementNotices,
          },
        };
      });

      const out = box.value;
      if (!out.ok) {
        json({ ok: false, code: out.code, error: out.error }, out.status);
        return true;
      }
      json(out.payload, 200);
      return true;
    }

    if (action === 'rollback') {
      const backupId = String(body.backupId ?? '').trim();
      if (!backupId) {
        json({ ok: false, code: 'MIGRATE_INVALID_INPUT', error: 'backupId is required.' }, 400);
        return true;
      }

      type RbBox =
        | { ok: true; restoredFiles: string[]; removedFiles: string[]; rolledBackAt: string }
        | { ok: false; status: number; code: string; error: string };
      const box: { value: RbBox } = {
        value: { ok: false, status: 404, code: 'MIGRATE_BACKUP_NOT_FOUND', error: `Backup "${backupId}" not found.` },
      };

      store.mutateHostedState(lobbyId, (st) => {
        if (!st.harnessMigration) return;
        const bak = st.harnessMigration.backups.find((b) => b.backupId === backupId);
        if (!bak) return;
        if (bak.rolledBackAt) {
          box.value = {
            ok: false,
            status: 409,
            code: 'MIGRATE_ALREADY_ROLLED_BACK',
            error: `Backup "${backupId}" was already rolled back at ${bak.rolledBackAt}.`,
          };
          return;
        }
        const restoredFiles: string[] = [];
        const removedFiles: string[] = [];
        for (const [relPath, prev] of Object.entries(bak.previousFiles)) {
          if (prev === null) {
            delete st.harnessMigration.files[relPath];
            removedFiles.push(relPath);
          } else {
            st.harnessMigration.files[relPath] = prev;
            restoredFiles.push(relPath);
          }
        }
        const rolledBackAt = new Date(nowMs).toISOString();
        bak.rolledBackAt = rolledBackAt;
        bak.rolledBackBy = actor.identity!;
        st.audit.push({
          at: nowMs,
          actor: actor.identity!,
          action: 'migrate.rollback',
          subject: backupId,
        });
        box.value = { ok: true, restoredFiles: restoredFiles.sort(), removedFiles: removedFiles.sort(), rolledBackAt };
      });

      const out = box.value;
      if (!out.ok) {
        json({ ok: false, code: out.code, error: out.error }, out.status);
        return true;
      }
      json({ backupId, ...out }, 200);
      return true;
    }

    return false;
  } catch (err) {
    if (err instanceof HarnessMigrationError) {
      json({ ok: false, code: err.code, error: err.message }, err.status);
      return true;
    }
    json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    return true;
  }
}
