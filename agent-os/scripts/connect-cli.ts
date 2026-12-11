#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 25 Sprint 25.2.0 (`AO-25C`) — Zero-Config IDE & Agent Connector CLI:
 *   agent-os connect <claude|codex|cursor|vscode|mcp> [--workspace <dir>] [--apply] [--restore <backup>] [--json]
 *
 * Defaults to read-only `--dry-run` preview. Writes a timestamped backup before `--apply`,
 * supports lossless `--restore`, and fails closed (`CONNECT_SECRET_EXPOSURE_BLOCKED`) if any
 * secret/token/key literal appears in the generated configuration payload.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export type ConnectTarget = 'claude' | 'codex' | 'cursor' | 'vscode' | 'mcp';

export const CONNECT_SECRET_EXPOSURE_BLOCKED = 'CONNECT_SECRET_EXPOSURE_BLOCKED' as const;

export class ConnectConfigError extends Error {
  readonly code: typeof CONNECT_SECRET_EXPOSURE_BLOCKED;

  constructor(message: string) {
    super(`${CONNECT_SECRET_EXPOSURE_BLOCKED}: ${message}`);
    this.name = 'ConnectConfigError';
    this.code = CONNECT_SECRET_EXPOSURE_BLOCKED;
  }
}

const SECRET_GUARD_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{10,}\b/,
  /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{12,}\b/,
  /\bAIza[0-9A-Za-z\-_]{20,}\b/,
  /"(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|NPM_TOKEN|CARGO_REGISTRY_TOKEN|PRIVATE_KEY)"\s*:\s*"[^"$][^"]*"/i,
  /\.vault-device-key/i,
];

export interface ConnectPlanResult {
  ok: true;
  target: ConnectTarget;
  configPath: string;
  applied: boolean;
  backupPath: string | null;
  existedBefore: boolean;
  previewJson: string;
}

const TARGET_FILE_MAP: Record<ConnectTarget, string> = {
  claude: '.claude/settings.local.json',
  codex: '.codex/mcp.json',
  cursor: '.cursor/mcp.json',
  vscode: '.vscode/mcp.json',
  mcp: '.mcp.json',
};

export function assertNoSecretsInConnectPayload(serialized: string): void {
  for (const rx of SECRET_GUARD_PATTERNS) {
    if (rx.test(serialized)) {
      throw new ConnectConfigError(
        `Refused to generate or write IDE config containing secret/key material matching ${rx.source}.`,
      );
    }
  }
}

export function buildConnectConfigObject(
  target: ConnectTarget,
  existing: Record<string, unknown>,
  extraEnv?: Record<string, string>,
): Record<string, unknown> {
  const serverEntry = {
    command: 'npx',
    args: ['-y', '@agent-os-protocol/governance-bridge', 'mcp-proxy'],
    ...(extraEnv && Object.keys(extraEnv).length > 0 ? { env: extraEnv } : {}),
  };

  if (target === 'vscode') {
    const existingServers =
      existing.servers && typeof existing.servers === 'object' && !Array.isArray(existing.servers)
        ? (existing.servers as Record<string, unknown>)
        : {};
    return {
      ...existing,
      servers: {
        ...existingServers,
        'agent-os-governance': {
          type: 'stdio',
          ...serverEntry,
        },
      },
    };
  }

  const existingMcp =
    existing.mcpServers && typeof existing.mcpServers === 'object' && !Array.isArray(existing.mcpServers)
      ? (existing.mcpServers as Record<string, unknown>)
      : {};

  if (target === 'claude') {
    return {
      ...existing,
      mcpServers: {
        ...existingMcp,
        'agent-os-governance': serverEntry,
      },
    };
  }

  return {
    ...existing,
    mcpServers: {
      ...existingMcp,
      'agent-os-governance': serverEntry,
    },
  };
}

export function runConnectTarget(options: {
  target: ConnectTarget;
  workspaceDir: string;
  apply?: boolean;
  extraEnv?: Record<string, string>;
}): ConnectPlanResult {
  const relFile = TARGET_FILE_MAP[options.target];
  const configPath = resolve(options.workspaceDir, relFile);
  const existedBefore = existsSync(configPath);
  const existingObj: Record<string, unknown> = existedBefore
    ? (JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>)
    : {};

  const merged = buildConnectConfigObject(options.target, existingObj, options.extraEnv);
  const previewJson = JSON.stringify(merged, null, 2) + '\n';
  assertNoSecretsInConnectPayload(previewJson);

  let backupPath: string | null = null;
  if (options.apply) {
    mkdirSync(dirname(configPath), { recursive: true });
    if (existedBefore) {
      backupPath = `${configPath}.agent-os-connect-backup.${Date.now()}.json`;
      copyFileSync(configPath, backupPath);
    }
    writeFileSync(configPath, previewJson, 'utf8');
  }

  return {
    ok: true,
    target: options.target,
    configPath,
    applied: Boolean(options.apply),
    backupPath,
    existedBefore,
    previewJson,
  };
}

export function restoreConnectBackup(targetPath: string, backupPath: string): void {
  const absBackup = resolve(backupPath);
  const absTarget = resolve(targetPath);
  if (!existsSync(absBackup)) {
    throw new Error(`Backup file not found: ${absBackup}`);
  }
  copyFileSync(absBackup, absTarget);
}

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function main(): void {
  const args = process.argv.slice(2);
  const target = args[0] as ConnectTarget | undefined;
  const asJson = args.includes('--json');
  const apply = args.includes('--apply');
  const workspaceDir = resolve(getFlag(args, '--workspace') ?? process.cwd());
  const restoreBackup = getFlag(args, '--restore');

  if (!target || !(target in TARGET_FILE_MAP)) {
    console.log('Usage: agent-os connect <claude|codex|cursor|vscode|mcp> [--workspace <dir>] [--apply] [--restore <backup>] [--json]');
    process.exit(target === '--help' || target === '-h' || !target ? 0 : 1);
  }

  try {
    if (restoreBackup) {
      const configPath = resolve(workspaceDir, TARGET_FILE_MAP[target]);
      restoreConnectBackup(configPath, restoreBackup);
      if (asJson) {
        console.log(JSON.stringify({ ok: true, restored: true, target, configPath, backupPath: resolve(restoreBackup) }, null, 2));
      } else {
        console.log(`Restored ${configPath} from ${resolve(restoreBackup)}`);
      }
      return;
    }

    const result = runConnectTarget({ target, workspaceDir, apply });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `Agent OS Connect (${target}) — ${result.applied ? 'APPLIED' : 'DRY-RUN PREVIEW (pass --apply to write)'}`,
      );
      console.log(`  Target file: ${result.configPath}`);
      if (result.backupPath) console.log(`  Backup saved: ${result.backupPath}`);
      console.log(result.previewJson);
    }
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
