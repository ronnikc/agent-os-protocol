// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hardened Workspace File Browser HTTP Routes (Wave 2 Extraction).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  isBlockedWorkspacePath,
  resolveWorkspaceSafePath,
  searchWorkspaceFiles,
} from '@agent-os-protocol/protocol-core';
import type { LobbyCoordinator } from '@agent-os/lobby-server';
import type { PanelRouteContext } from './types.js';

export interface FilesRouteDeps {
  getActiveWorkspaceDir: () => string;
  coordinator: LobbyCoordinator;
}

export async function handleFilesRoutes(
  ctx: PanelRouteContext,
  deps: FilesRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation } = ctx;
  const activeWorkspaceDir = deps.getActiveWorkspaceDir();
  const { coordinator } = deps;

  if (path === '/api/files/search' && method === 'GET') {
    const q = url.searchParams.get('q') ?? '';
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || '40'), 1), 100);
    const result = searchWorkspaceFiles(activeWorkspaceDir, q, { maxResults: limit });
    sendJson(res, { ok: true, workspaceRoot: activeWorkspaceDir, query: q, ...result }, 200, req);
    return true;
  }

  if (path === '/api/files/create' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin file creation is blocked on the local Panel.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const targetPath = typeof body.path === 'string' ? body.path.trim() : '';
    const content = typeof body.content === 'string' ? body.content : '';
    const safe = resolveWorkspaceSafePath(activeWorkspaceDir, targetPath);
    if (!safe.ok) { sendJson(res, { error: safe.error }, safe.status, req); return true; }
    if (!safe.relPath) { sendJson(res, { error: 'File path is required.' }, 400, req); return true; }
    if (existsSync(safe.fullPath) && !body.overwrite) {
      sendJson(res, { error: 'File already exists.' }, 409, req);
      return true;
    }
    try {
      const parentDir = resolve(safe.fullPath, '..');
      mkdirSync(parentDir, { recursive: true });
      writeFileSync(safe.fullPath, content, 'utf-8');
      sendJson(res, { ok: true, path: safe.relPath }, 200, req);
    } catch (err) {
      sendJson(res, { error: String(err) }, 500, req);
    }
    return true;
  }

  if (path === '/api/files/rename' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin file rename is blocked on the local Panel.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const fromSafe = resolveWorkspaceSafePath(activeWorkspaceDir, typeof body.from === 'string' ? body.from : '');
    const toSafe = resolveWorkspaceSafePath(activeWorkspaceDir, typeof body.to === 'string' ? body.to : '');
    if (!fromSafe.ok) { sendJson(res, { error: fromSafe.error }, fromSafe.status, req); return true; }
    if (!toSafe.ok) { sendJson(res, { error: toSafe.error }, toSafe.status, req); return true; }
    if (!fromSafe.relPath || !toSafe.relPath) {
      sendJson(res, { error: 'Both from and to paths are required.' }, 400, req);
      return true;
    }
    if (!existsSync(fromSafe.fullPath)) { sendJson(res, { error: 'Source file not found.' }, 404, req); return true; }
    if (existsSync(toSafe.fullPath)) { sendJson(res, { error: 'Destination already exists.' }, 409, req); return true; }
    try {
      mkdirSync(resolve(toSafe.fullPath, '..'), { recursive: true });
      renameSync(fromSafe.fullPath, toSafe.fullPath);
      sendJson(res, { ok: true, from: fromSafe.relPath, to: toSafe.relPath }, 200, req);
    } catch (err) {
      sendJson(res, { error: String(err) }, 500, req);
    }
    return true;
  }

  if (path === '/api/files' && (method === 'GET' || method === 'PUT' || method === 'DELETE')) {
    const requestedPath = url.searchParams.get('path') ?? '';
    const safe = resolveWorkspaceSafePath(activeWorkspaceDir, requestedPath);
    if (!safe.ok) { sendJson(res, { error: safe.error }, safe.status, req); return true; }
    const { fullPath, relPath } = safe;

    const activeLeases = coordinator.leases.listActive();
    const findLeaseOwner = (candidateRel: string): string | undefined => {
      const norm = candidateRel.replace(/\\/g, '/');
      for (const lease of activeLeases) {
        for (const pat of lease.scopes) {
          const clean = pat.replace(/\\/g, '/').replace(/\/\*+$/, '');
          if (norm === clean || norm.startsWith(`${clean}/`) || clean === '*') {
            return lease.agentId;
          }
        }
      }
      return undefined;
    };

    if (method === 'GET') {
      if (!existsSync(fullPath)) { sendJson(res, { error: 'Not found' }, 404, req); return true; }
      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        const entries = readdirSync(fullPath)
          .filter((name) => !isBlockedWorkspacePath(relPath ? `${relPath}/${name}` : name).blocked)
          .map((name) => {
            try {
              const entryPath = join(fullPath, name);
              const entryRel = relPath ? `${relPath}/${name}` : name;
              const entryStat = statSync(entryPath);
              const leasedBy = findLeaseOwner(entryRel);
              return {
                name,
                type: entryStat.isDirectory() ? 'directory' : 'file',
                size: entryStat.isFile() ? entryStat.size : undefined,
                ...(leasedBy ? { leasedBy } : {}),
              };
            } catch {
              return null;
            }
          })
          .filter((e): e is NonNullable<typeof e> => e !== null);
        entries.sort((a, b) => {
          if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        sendJson(
          res,
          {
            type: 'directory',
            path: relPath,
            workspaceRoot: activeWorkspaceDir,
            entries,
          },
          200,
          req,
        );
      } else {
        if (stat.size > 1_048_576) { sendJson(res, { error: 'File too large (>1MB)' }, 413, req); return true; }
        const content = readFileSync(fullPath, 'utf-8');
        const leasedBy = findLeaseOwner(relPath);
        sendJson(
          res,
          {
            type: 'file',
            path: relPath,
            workspaceRoot: activeWorkspaceDir,
            content,
            size: stat.size,
            ...(leasedBy ? { leasedBy } : {}),
          },
          200,
          req,
        );
      }
      return true;
    }

    if (method === 'PUT') {
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { error: 'Cross-origin file writes are blocked on the local Panel.' }, 403, req);
        return true;
      }
      const body = await parseBody(req);
      const content = body.content as string;
      if (typeof content !== 'string') { sendJson(res, { error: 'content required' }, 400, req); return true; }
      try {
        writeFileSync(fullPath, content, 'utf-8');
        sendJson(res, { ok: true, path: relPath }, 200, req);
      } catch (err) {
        sendJson(res, { error: String(err) }, 500, req);
      }
      return true;
    }

    if (method === 'DELETE') {
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { error: 'Cross-origin file deletes are blocked on the local Panel.' }, 403, req);
        return true;
      }
      if (!relPath) { sendJson(res, { error: 'Cannot delete workspace root.' }, 400, req); return true; }
      if (!existsSync(fullPath)) { sendJson(res, { error: 'File not found.' }, 404, req); return true; }
      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        sendJson(res, { error: 'Directory deletion is disabled from the Panel for safety.' }, 400, req);
        return true;
      }
      try {
        unlinkSync(fullPath);
        sendJson(res, { ok: true, deleted: relPath }, 200, req);
      } catch (err) {
        sendJson(res, { error: String(err) }, 500, req);
      }
      return true;
    }
  }

  return false;
}
