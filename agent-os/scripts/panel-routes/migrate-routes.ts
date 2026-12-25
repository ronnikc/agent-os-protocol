// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Desktop Panel HTTP routes for Phase 46 Sprint 46.0.4 (T18) — One-Click Harness Migration.
 *
 * - `GET  /api/migrate/preview`  (read-only workspace scan + diff preview, zero writes)
 * - `GET  /api/migrate/backups`  (list transactional migration backups)
 * - `POST /api/migrate/apply`    (requires paired operator + explicitApproval + approvedPreviewDigestSha256 + SRE gate)
 * - `POST /api/migrate/rollback` (requires paired operator + backupId, restores exact prior bytes)
 */

import { resolve } from 'node:path';
import type { ExecutionSurface } from '@agent-os-protocol/protocol-core';
import {
  HarnessMigrationError,
  applyHarnessMigration,
  listHarnessMigrationBackups,
  previewHarnessMigration,
  rollbackHarnessMigration,
  type HarnessConflictPolicy,
} from '@agent-os/adapters';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export interface DesktopMigrateRouteDeps {
  getSurface?: () => ExecutionSurface;
  getActiveWorkspaceDir: () => string;
  operator?: OperatorRequestCheck;
  enforceSreGate?: (input: {
    action: string;
    actionKind: 'dispatch' | 'mutate' | 'read';
    threadId?: string;
    executionRef?: string;
  }) => { allowed: boolean; status: number; code?: string; reason: string };
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
  nowMs?: () => number;
}

function parseConflictPolicy(raw: unknown): HarnessConflictPolicy {
  if (raw === 'backup-and-overwrite' || raw === 'fail-on-conflict') return raw;
  return 'skip';
}

export async function handleDesktopMigrateRoutes(
  ctx: PanelRouteContext,
  deps: DesktopMigrateRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation } = ctx;
  if (!path.startsWith('/api/migrate/')) return false;

  if (!isAllowedLocalMutation(req)) {
    sendJson(res, { ok: false, error: 'Cross-origin requests are blocked on the local Panel.' }, 403, req);
    return true;
  }

  const surface: ExecutionSurface = deps.getSurface?.() ?? 'local';
  if (surface === 'hosted') {
    sendJson(
      res,
      {
        ok: false,
        code: 'MIGRATE_HOSTED_USE_LOBBY_ROUTE',
        error: 'Local filesystem migration is Desktop-only; use the Hosted Lobby repo-migration endpoint.',
      },
      403,
      req,
    );
    return true;
  }

  const ws = resolve(deps.getActiveWorkspaceDir());

  try {
    if (path === '/api/migrate/preview' && method === 'GET') {
      const conflictPolicy = parseConflictPolicy(url.searchParams.get('conflictPolicy'));
      const preview = previewHarnessMigration(ws, { conflictPolicy });
      sendJson(res, { ok: true, preview }, 200, req);
      return true;
    }

    if (path === '/api/migrate/backups' && method === 'GET') {
      sendJson(res, { ok: true, backups: listHarnessMigrationBackups(ws) }, 200, req);
      return true;
    }

    if (method !== 'POST') {
      sendJson(res, { ok: false, error: 'Method not allowed.' }, 405, req);
      return true;
    }
    if (deps.operator && refuseWithoutOperator(ctx, deps.operator, 'Applying or rolling back harness migration')) {
      return true;
    }
    const body = await parseBody(req);

    if (path === '/api/migrate/apply') {
      if (deps.enforceSreGate) {
        const gate = deps.enforceSreGate({
          action: 'desktop.migrate.apply',
          actionKind: 'mutate',
          threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
          executionRef: `desktop-migrate-apply:${Date.now()}`,
        });
        if (!gate.allowed) {
          sendJson(res, { ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status, req);
          return true;
        }
      }

      const result = applyHarnessMigration({
        sourceDir: ws,
        explicitApproval: body.explicitApproval === true,
        approvedPreviewDigestSha256: String(body.approvedPreviewDigestSha256 ?? ''),
        actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'desktop-operator',
        conflictPolicy: parseConflictPolicy(body.conflictPolicy),
        nowMs: deps.nowMs,
      });
      deps.onEvent?.('harness_migration_applied', {
        backupId: result.backupId,
        writtenCount: result.writtenFiles.length,
        idempotentNoOp: result.idempotentNoOp,
      });
      sendJson(res, result, 200, req);
      return true;
    }

    if (path === '/api/migrate/rollback') {
      const result = rollbackHarnessMigration({
        sourceDir: ws,
        backupId: String(body.backupId ?? ''),
        actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'desktop-operator',
        nowMs: deps.nowMs,
      });
      deps.onEvent?.('harness_migration_rolled_back', {
        backupId: result.backupId,
        restoredCount: result.restoredFiles.length,
        removedCount: result.removedFiles.length,
      });
      sendJson(res, result, 200, req);
      return true;
    }

    sendJson(res, { ok: false, error: `Unknown migrate route: ${method} ${path}` }, 404, req);
    return true;
  } catch (err) {
    if (err instanceof HarnessMigrationError) {
      sendJson(res, { ok: false, code: err.code, error: err.message, details: err.details }, err.status, req);
      return true;
    }
    sendJson(res, { ok: false, error: err instanceof Error ? err.message : String(err) }, 500, req);
    return true;
  }
}
