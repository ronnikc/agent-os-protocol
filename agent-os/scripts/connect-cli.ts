#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Zero-Config IDE & Agent Connector CLI:
 *   agent-os connect <claude|codex|gemini|opencode|cursor|vscode|mcp>
 *     [--workspace <dir>] [--apply] [--restore <backupId>] [--force] [--lobby-url <url>] [--codex-home <dir>] [--json]
 *
 * A thin front end over the Unified MCP Gateway (`@agent-os/adapters`), so the CLI and the
 * Workbench write the same, correct config for each client:
 *   claude / mcp → .mcp.json            codex  → $CODEX_HOME/config.toml (user-wide)
 *   gemini       → .gemini/settings.json opencode → opencode.json
 *   cursor       → .cursor/mcp.json      vscode → .vscode/mcp.json
 * The registered server is the Agent OS Lobby MCP server (stdio), bridged to the local Panel's
 * lobby. Defaults to a read-only preview. `--apply` writes atomically, keeps a backup outside the
 * workspace, and prints a backup id for `--restore`. Refuses unparseable or symlinked configs and
 * fails closed (`CONNECT_SECRET_EXPOSURE_BLOCKED`) on secret material in the generated entry.
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ExecutionPolicyStore, resolveRuntimePaths } from '@agent-os-protocol/protocol-core';
import {
  McpGatewayError,
  applyMcpGatewaySync,
  previewMcpGatewaySync,
  resolveAgentOsMcpServer,
  restoreMcpGatewayBackup,
  type McpGatewayClientId,
  type McpGatewayServerSpec,
} from '@agent-os/adapters';

export type ConnectTarget = 'claude' | 'codex' | 'gemini' | 'opencode' | 'cursor' | 'vscode' | 'mcp';

export const CONNECT_SECRET_EXPOSURE_BLOCKED = 'CONNECT_SECRET_EXPOSURE_BLOCKED' as const;

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

const TARGET_CLIENT: Record<ConnectTarget, McpGatewayClientId> = {
  claude: 'claude',
  mcp: 'claude', // `.mcp.json` is Claude Code's project-scoped MCP file.
  codex: 'codex',
  gemini: 'gemini',
  opencode: 'opencode',
  cursor: 'cursor',
  vscode: 'vscode',
};

export class ConnectConfigError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ConnectConfigError';
    this.code = code;
  }
}

export interface ConnectOptions {
  workspaceDir: string;
  /** Where backups live (outside the workspace). Defaults to the Panel's Workbench state dir. */
  stateDir?: string;
  /** Codex home (default `$CODEX_HOME` or `~/.codex`). */
  codexHome?: string;
  /** Lobby the MCP server bridges to (default: the local Panel, http://127.0.0.1:$AGENT_OS_PANEL_PORT). */
  lobbyUrl?: string;
  /** Override the registered server (tests / custom installs). */
  server?: McpGatewayServerSpec;
}

export interface ConnectPlanResult {
  ok: true;
  target: ConnectTarget;
  clientId: McpGatewayClientId;
  configPath: string;
  applied: boolean;
  changed: boolean;
  existedBefore: boolean;
  /** Present after `apply`: pass to `--restore`. */
  backupId: string | null;
  /** Secret-redacted copy of the resulting config. */
  preview: string;
}

export function defaultConnectStateDir(): string {
  return join(resolveRuntimePaths({ defaultRepoRoot: REPO_ROOT }).userDataDir, 'workbench');
}

export function defaultConnectServer(lobbyUrl?: string): McpGatewayServerSpec {
  const port = Number(process.env.AGENT_OS_PANEL_PORT) > 0 ? Number(process.env.AGENT_OS_PANEL_PORT) : 4800;
  return resolveAgentOsMcpServer({ appRoot: REPO_ROOT, lobbyUrl: lobbyUrl ?? `http://127.0.0.1:${port}` });
}

function toConnectError(err: unknown): never {
  if (err instanceof McpGatewayError) throw new ConnectConfigError(err.code, err.message);
  throw err;
}

/** The person running the CLI is the local operator; this grant lives only for this call. */
function localOperatorGrant(workspaceDir: string) {
  const policyStore = new ExecutionPolicyStore();
  const grant = policyStore.issueGrant({
    principal: 'cli-operator',
    surface: 'local',
    workspaceDir,
    target: 'mcp-gateway',
    actions: ['cli-config:apply', 'cli-config:restore'],
    ttlMs: 60_000,
  });
  return { policyStore, grantId: grant.grantId, surface: 'local' as const };
}

export function runConnectTarget(options: ConnectOptions & {
  target: ConnectTarget;
  apply?: boolean;
  extraEnv?: Record<string, string>;
}): ConnectPlanResult {
  const clientId = TARGET_CLIENT[options.target];
  if (!clientId) throw new ConnectConfigError('INVALID_CLIENTS', `Unknown target "${options.target}".`);
  const workspaceDir = resolve(options.workspaceDir);
  const server = options.server ?? defaultConnectServer(options.lobbyUrl);
  const locations = options.codexHome ? { codexHome: options.codexHome } : {};
  try {
    const preview = previewMcpGatewaySync({ workspaceDir, clientIds: [clientId], server, extraEnv: options.extraEnv, locations });
    const diff = preview.clients[0];
    let backupId: string | null = null;
    if (options.apply && diff.changed) {
      const applied = applyMcpGatewaySync({
        workspaceDir,
        clientIds: [clientId],
        server,
        extraEnv: options.extraEnv,
        locations,
        previewDigest: preview.previewDigest,
        stateDir: options.stateDir ?? defaultConnectStateDir(),
        ...localOperatorGrant(workspaceDir),
      });
      backupId = applied.backupId;
    }
    return {
      ok: true,
      target: options.target,
      clientId,
      configPath: diff.configPath,
      applied: Boolean(options.apply && diff.changed),
      changed: diff.changed,
      existedBefore: diff.existedBefore,
      backupId,
      preview: diff.afterJson,
    };
  } catch (err) {
    toConnectError(err);
  }
}

export function restoreConnectBackup(options: ConnectOptions & {
  backupId: string;
  target?: ConnectTarget;
  force?: boolean;
}) {
  const workspaceDir = resolve(options.workspaceDir);
  try {
    return restoreMcpGatewayBackup({
      workspaceDir,
      backupId: options.backupId,
      clientId: options.target ? TARGET_CLIENT[options.target] : undefined,
      force: options.force,
      stateDir: options.stateDir ?? defaultConnectStateDir(),
      locations: options.codexHome ? { codexHome: options.codexHome } : {},
      ...localOperatorGrant(workspaceDir),
    });
  } catch (err) {
    toConnectError(err);
  }
}

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

const USAGE =
  'Usage: agent-os connect <claude|codex|gemini|opencode|cursor|vscode|mcp> [--workspace <dir>] [--apply] ' +
  '[--restore <backupId>] [--force] [--lobby-url <url>] [--codex-home <dir>] [--json]';

function main(): void {
  const args = process.argv.slice(2);
  const first = args[0];
  const target = first as ConnectTarget | undefined;
  const asJson = args.includes('--json');
  const workspaceDir = resolve(getFlag(args, '--workspace') ?? process.cwd());
  const common: ConnectOptions = {
    workspaceDir,
    lobbyUrl: getFlag(args, '--lobby-url'),
    codexHome: getFlag(args, '--codex-home'),
  };
  const restoreId = getFlag(args, '--restore');

  if (!target || !(target in TARGET_CLIENT)) {
    console.log(USAGE);
    process.exit(first === '--help' || first === '-h' || !first ? 0 : 1);
  }

  try {
    if (restoreId) {
      if (existsSync(resolve(restoreId)) && !/^mcpb_/.test(restoreId)) {
        throw new ConnectConfigError('BACKUP_NOT_FOUND', '--restore takes the backup id printed by --apply, not a file path.');
      }
      const result = restoreConnectBackup({ ...common, backupId: restoreId, target, force: args.includes('--force') });
      if (asJson) {
        console.log(JSON.stringify({ ...result, target }, null, 2));
      } else {
        for (const r of result.restored) console.log(`${r.action === 'removed' ? 'Removed' : 'Restored'} ${r.configPath}`);
      }
      return;
    }

    const result = runConnectTarget({ ...common, target, apply: args.includes('--apply') });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const mode = !result.changed
      ? 'ALREADY CONFIGURED'
      : result.applied
        ? 'APPLIED'
        : 'DRY-RUN PREVIEW (pass --apply to write)';
    console.log(`Agent OS Connect (${target}) — ${mode}`);
    console.log(`  Target file: ${result.configPath}`);
    if (result.backupId) console.log(`  Undo with:   agent-os connect ${target} --restore ${result.backupId}`);
    console.log(result.preview);
  } catch (err) {
    if (err instanceof ConnectConfigError) {
      if (asJson) {
        console.log(JSON.stringify({ ok: false, code: err.code, error: err.message }, null, 2));
      } else {
        console.error(`ERROR [${err.code}]: ${err.message}`);
      }
      process.exit(2);
    }
    console.error((err as Error).message);
    process.exit(1);
  }
}

const isDirectEntry =
  process.argv[1] &&
  (process.argv[1].endsWith('connect-cli.ts') || process.argv[1].endsWith('connect-cli.js'));
if (isDirectEntry) {
  main();
}
