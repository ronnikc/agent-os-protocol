// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local-First Apps Hub, MCP Server Manager & Jog CI HTTP Routes (Wave 2 Extraction).
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  JOG_CI_REFERRAL_URL,
  JOG_RUNNER_TIERS,
  applyLocalWorkspaceScaffold,
  convertWorkflowToJogRunner,
  discoverWorkspaceWorkflows,
  generateJogCiWorkflow,
  isValidJogRunnerTier,
  type JogRunnerTier,
  type LocalMcpRegistry,
  type LocalScaffoldKind,
} from '@agent-os-protocol/protocol-core';
import { discoverLocalModels } from '@agent-os/providers';
import type { PanelRouteContext } from './types.js';

export interface AppsRouteDeps {
  getActiveWorkspaceDir: () => string;
  localMcpRegistry: LocalMcpRegistry;
}

export async function handleAppsRoutes(
  ctx: PanelRouteContext,
  deps: AppsRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation } = ctx;
  const activeWorkspaceDir = deps.getActiveWorkspaceDir();
  const { localMcpRegistry } = deps;

  if (path === '/api/apps/local/status' && method === 'GET') {
    const workflows = discoverWorkspaceWorkflows(activeWorkspaceDir);
    const localModels = await discoverLocalModels().catch(() => ({
      ollama: { reachable: false, baseUrl: 'http://127.0.0.1:11434/v1', models: [] },
      lmstudio: { reachable: false, baseUrl: 'http://127.0.0.1:1234/v1', models: [] },
      unsloth: { reachable: false, baseUrl: 'http://127.0.0.1:8888', models: [] },
      allModels: [],
    }));
    sendJson(
      res,
      {
        ok: true,
        workspaceRoot: activeWorkspaceDir,
        workspaceName: activeWorkspaceDir.split(/[\\/]/).filter(Boolean).pop() || activeWorkspaceDir,
        jogCi: {
          referralUrl: JOG_CI_REFERRAL_URL,
          tiers: JOG_RUNNER_TIERS,
          workflows,
        },
        mcpServers: localMcpRegistry.list(),
        localAi: localModels,
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/apps/local/mcp') {
    if (method === 'GET') {
      const client = (url.searchParams.get('client') || 'claude-desktop') as
        | 'claude-desktop'
        | 'cursor'
        | 'windsurf';
      sendJson(
        res,
        {
          ok: true,
          servers: localMcpRegistry.list(),
          ideConfig: localMcpRegistry.exportIdeConfig(client),
        },
        200,
        req,
      );
      return true;
    }
    if (method === 'POST') {
      if (!isAllowedLocalMutation(req)) {
        sendJson(res, { error: 'Cross-origin MCP mutations are blocked on the local Panel.' }, 403, req);
        return true;
      }
      const body = await parseBody(req);
      if (body.action === 'toggle' && typeof body.id === 'string') {
        const updated = localMcpRegistry.setEnabled(body.id, Boolean(body.enabled));
        sendJson(
          res,
          updated ? { ok: true, server: updated } : { error: 'MCP server not found.' },
          updated ? 200 : 404,
          req,
        );
        return true;
      }
      if (body.action === 'delete' && typeof body.id === 'string') {
        sendJson(res, { ok: localMcpRegistry.removeServer(body.id) }, 200, req);
        return true;
      }
      const upsert = localMcpRegistry.upsertServer({
        id: String(body.id || ''),
        name: String(body.name || ''),
        transport: body.transport === 'http' ? 'http' : 'stdio',
        command: typeof body.command === 'string' ? body.command : undefined,
        args: Array.isArray(body.args) ? body.args.map(String) : undefined,
        url: typeof body.url === 'string' ? body.url : undefined,
        envVarNames: Array.isArray(body.envVarNames) ? body.envVarNames.map(String) : [],
        enabled: body.enabled !== false,
        description: typeof body.description === 'string' ? body.description : undefined,
      });
      if (!upsert.ok) {
        sendJson(res, { ok: false, error: upsert.error }, 400, req);
        return true;
      }
      sendJson(res, { ok: true, server: upsert.server, servers: localMcpRegistry.list() }, 200, req);
      return true;
    }
  }

  if (path === '/api/apps/local/jog-ci' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin Jog CI actions are blocked on the local Panel.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const tier: JogRunnerTier =
      typeof body.runnerTier === 'string' && isValidJogRunnerTier(body.runnerTier)
        ? body.runnerTier
        : 'jog-max';
    if (body.action === 'convert') {
      const wfPath = typeof body.workflowPath === 'string' ? body.workflowPath.replace(/\\/g, '/').trim() : '';
      if (!wfPath.startsWith('.github/workflows/') || wfPath.includes('..') || !/\.(ya?ml)$/i.test(wfPath)) {
        sendJson(res, { error: 'workflowPath must be a .yml/.yaml file under .github/workflows/.' }, 400, req);
        return true;
      }
      const absPath = resolve(activeWorkspaceDir, wfPath);
      if (!absPath.startsWith(resolve(activeWorkspaceDir)) || !existsSync(absPath)) {
        sendJson(res, { error: 'Workflow file not found in active workspace.' }, 404, req);
        return true;
      }
      const currentYaml = readFileSync(absPath, 'utf8');
      const conv = convertWorkflowToJogRunner(currentYaml, tier);
      if (!body.previewOnly && conv.changed) {
        writeFileSync(absPath, conv.updatedYaml, 'utf8');
      }
      sendJson(
        res,
        {
          ok: true,
          workflowPath: wfPath,
          applied: !body.previewOnly && conv.changed,
          ...conv,
        },
        200,
        req,
      );
      return true;
    }
    const scaffold = applyLocalWorkspaceScaffold(activeWorkspaceDir, 'jog-ci', {
      runnerTier: tier,
      overwrite: Boolean(body.overwrite),
      previewOnly: Boolean(body.previewOnly),
    });
    sendJson(
      res,
      {
        ...scaffold,
        referralUrl: JOG_CI_REFERRAL_URL,
        yaml: generateJogCiWorkflow(tier),
      },
      scaffold.ok ? 200 : 400,
      req,
    );
    return true;
  }

  if (path === '/api/apps/local/scaffold' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin scaffold writes are blocked on the local Panel.' }, 403, req);
      return true;
    }
    const body = await parseBody(req);
    const kind = String(body.kind || '') as LocalScaffoldKind;
    const resScaffold = applyLocalWorkspaceScaffold(activeWorkspaceDir, kind, {
      overwrite: Boolean(body.overwrite),
      previewOnly: Boolean(body.previewOnly),
      runnerTier:
        typeof body.runnerTier === 'string' && isValidJogRunnerTier(body.runnerTier)
          ? body.runnerTier
          : undefined,
    });
    sendJson(res, resScaffold, resScaffold.ok ? 200 : 400, req);
    return true;
  }

  return false;
}
