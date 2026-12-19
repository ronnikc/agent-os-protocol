// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified Local MCP & CLI Gateway (Sprint 37.1.0 / PR 3 of 3).
 *
 * Manages dry-run config previews, secret-exposure blocking, preview-digest
 * CAS checks, timestamped backups, scoped apply, and lossless restore across
 * Claude Code, Codex CLI, Gemini CLI, OpenCode, and Cursor.
 */

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ExecutionPolicyStore, ExecutionSurface } from '@agent-os-protocol/protocol-core';

export type McpGatewayClientId = 'claude' | 'codex' | 'gemini' | 'opencode' | 'cursor';

export const MCP_GATEWAY_ERROR_CODES = {
  CONNECT_SECRET_EXPOSURE_BLOCKED: 'CONNECT_SECRET_EXPOSURE_BLOCKED',
  PREVIEW_DIGEST_MISMATCH: 'PREVIEW_DIGEST_MISMATCH',
  POLICY_DENIED: 'POLICY_DENIED',
  BACKUP_NOT_FOUND: 'BACKUP_NOT_FOUND',
  PATH_TRAVERSAL_BLOCKED: 'PATH_TRAVERSAL_BLOCKED',
} as const;

export class McpGatewayError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'McpGatewayError';
    this.status = status;
    this.code = code;
  }
}

export interface McpGatewayClientStatus {
  id: McpGatewayClientId;
  label: string;
  configRelPath: string;
  configPath: string;
  exists: boolean;
  configured: boolean;
}

export interface McpGatewayClientDiff {
  clientId: McpGatewayClientId;
  configRelPath: string;
  configPath: string;
  existedBefore: boolean;
  beforeJson: string;
  afterJson: string;
  changed: boolean;
}

export interface McpGatewayPreviewResult {
  ok: true;
  workspaceDir: string;
  previewDigest: string;
  clients: McpGatewayClientDiff[];
}

export interface McpGatewayApplyResult {
  ok: true;
  workspaceDir: string;
  previewDigest: string;
  appliedClients: McpGatewayClientId[];
  backups: Array<{ clientId: McpGatewayClientId; configPath: string; backupPath: string | null }>;
}

const CLIENT_DEFS: Record<McpGatewayClientId, { label: string; configRelPath: string; rootKey: 'mcpServers' | 'mcp' }> = {
  claude: { label: 'Claude Code', configRelPath: '.claude/settings.local.json', rootKey: 'mcpServers' },
  codex: { label: 'Codex CLI', configRelPath: '.codex/mcp.json', rootKey: 'mcpServers' },
  gemini: { label: 'Gemini CLI', configRelPath: '.gemini/settings.json', rootKey: 'mcpServers' },
  opencode: { label: 'OpenCode', configRelPath: 'opencode.json', rootKey: 'mcp' },
  cursor: { label: 'Cursor', configRelPath: '.cursor/mcp.json', rootKey: 'mcpServers' },
};

const ALL_CLIENT_IDS = Object.keys(CLIENT_DEFS) as McpGatewayClientId[];

const SECRET_GUARD_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{10,}\b/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{12,}\b/,
  /\bAIza[0-9A-Za-z\-_]{20,}\b/,
  /"(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|NPM_TOKEN|CARGO_REGISTRY_TOKEN|PRIVATE_KEY)"\s*:\s*"[^"$][^"]*"/i,
  /\.vault-device-key/i,
];

function assertNoSecrets(serialized: string): void {
  for (const rx of SECRET_GUARD_PATTERNS) {
    if (rx.test(serialized)) {
      throw new McpGatewayError(
        400,
        MCP_GATEWAY_ERROR_CODES.CONNECT_SECRET_EXPOSURE_BLOCKED,
        `Refused to generate or write CLI config containing secret material matching ${rx.source}.`,
      );
    }
  }
}

function assertInsideWorkspace(workspaceDir: string, targetPath: string): string {
  const absRoot = resolve(workspaceDir);
  const absTarget = resolve(targetPath);
  const rel = relative(absRoot, absTarget);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new McpGatewayError(
      403,
      MCP_GATEWAY_ERROR_CODES.PATH_TRAVERSAL_BLOCKED,
      `Path escapes workspace: ${targetPath}`,
    );
  }
  return absTarget;
}

function readExistingJson(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function buildMergedConfig(
  clientId: McpGatewayClientId,
  existing: Record<string, unknown>,
  extraEnv?: Record<string, string>,
): Record<string, unknown> {
  const def = CLIENT_DEFS[clientId];
  const entry =
    clientId === 'opencode'
      ? {
          type: 'local',
          command: ['npx', '-y', '@agent-os-protocol/governance-bridge', 'mcp-proxy'],
          enabled: true,
          ...(extraEnv && Object.keys(extraEnv).length > 0 ? { environment: extraEnv } : {}),
        }
      : {
          command: 'npx',
          args: ['-y', '@agent-os-protocol/governance-bridge', 'mcp-proxy'],
          ...(extraEnv && Object.keys(extraEnv).length > 0 ? { env: extraEnv } : {}),
        };

  const existingSection =
    existing[def.rootKey] && typeof existing[def.rootKey] === 'object' && !Array.isArray(existing[def.rootKey])
      ? (existing[def.rootKey] as Record<string, unknown>)
      : {};

  return {
    ...existing,
    [def.rootKey]: {
      ...existingSection,
      'agent-os-governance': entry,
    },
  };
}

export function listMcpGatewayClients(workspaceDir: string): McpGatewayClientStatus[] {
  const absWs = resolve(workspaceDir);
  return ALL_CLIENT_IDS.map((id) => {
    const def = CLIENT_DEFS[id];
    const configPath = join(absWs, def.configRelPath);
    const exists = existsSync(configPath);
    let configured = false;
    if (exists) {
      const obj = readExistingJson(configPath);
      const sec = obj[def.rootKey];
      configured = Boolean(sec && typeof sec === 'object' && 'agent-os-governance' in (sec as Record<string, unknown>));
    }
    return {
      id,
      label: def.label,
      configRelPath: def.configRelPath,
      configPath,
      exists,
      configured,
    };
  });
}

export function previewMcpGatewaySync(opts: {
  workspaceDir: string;
  clientIds: McpGatewayClientId[];
  extraEnv?: Record<string, string>;
}): McpGatewayPreviewResult {
  const absWs = resolve(opts.workspaceDir);
  const uniqueIds = Array.from(new Set(opts.clientIds)).filter((id): id is McpGatewayClientId => id in CLIENT_DEFS);
  if (uniqueIds.length === 0) {
    throw new McpGatewayError(400, 'INVALID_CLIENTS', 'Select at least one supported CLI client.');
  }

  const clients: McpGatewayClientDiff[] = uniqueIds.sort().map((clientId) => {
    const def = CLIENT_DEFS[clientId];
    const configPath = assertInsideWorkspace(absWs, join(absWs, def.configRelPath));
    const existedBefore = existsSync(configPath);
    const beforeJson = existedBefore ? readFileSync(configPath, 'utf8') : '';
    const existingObj = readExistingJson(configPath);
    const mergedObj = buildMergedConfig(clientId, existingObj, opts.extraEnv);
    const afterJson = `${JSON.stringify(mergedObj, null, 2)}\n`;

    assertNoSecrets(afterJson);

    return {
      clientId,
      configRelPath: def.configRelPath,
      configPath,
      existedBefore,
      beforeJson,
      afterJson,
      changed: beforeJson !== afterJson,
    };
  });

  const digestInput = JSON.stringify(
    clients.map((c) => ({
      clientId: c.clientId,
      configRelPath: c.configRelPath,
      beforeSha: createHash('sha256').update(c.beforeJson, 'utf8').digest('hex'),
      afterSha: createHash('sha256').update(c.afterJson, 'utf8').digest('hex'),
    })),
  );
  const previewDigest = createHash('sha256').update(digestInput, 'utf8').digest('hex');

  return { ok: true, workspaceDir: absWs, previewDigest, clients };
}

export function applyMcpGatewaySync(opts: {
  workspaceDir: string;
  clientIds: McpGatewayClientId[];
  previewDigest: string;
  extraEnv?: Record<string, string>;
  policyStore: ExecutionPolicyStore;
  grantId: string | undefined;
  surface: ExecutionSurface;
}): McpGatewayApplyResult {
  const decision = opts.policyStore.evaluate({
    grantId: opts.grantId,
    surface: opts.surface,
    workspaceDir: opts.workspaceDir,
    target: 'mcp-gateway',
    action: 'cli-config:apply',
  });
  if (!decision.allowed) {
    throw new McpGatewayError(403, decision.code, decision.reason);
  }

  const preview = previewMcpGatewaySync({
    workspaceDir: opts.workspaceDir,
    clientIds: opts.clientIds,
    extraEnv: opts.extraEnv,
  });

  if (preview.previewDigest !== opts.previewDigest) {
    throw new McpGatewayError(
      409,
      MCP_GATEWAY_ERROR_CODES.PREVIEW_DIGEST_MISMATCH,
      `Preview digest drifted (${opts.previewDigest.slice(0, 10)} -> ${preview.previewDigest.slice(0, 10)}). Re-run dry-run preview before applying.`,
    );
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backups: McpGatewayApplyResult['backups'] = [];

  for (const client of preview.clients) {
    mkdirSync(dirname(client.configPath), { recursive: true });
    let backupPath: string | null = null;
    if (client.existedBefore) {
      backupPath = `${client.configPath}.agent-os-backup-${stamp}.json`;
      copyFileSync(client.configPath, backupPath);
    }
    writeFileSync(client.configPath, client.afterJson, 'utf8');
    backups.push({ clientId: client.clientId, configPath: client.configPath, backupPath });
  }

  return {
    ok: true,
    workspaceDir: preview.workspaceDir,
    previewDigest: preview.previewDigest,
    appliedClients: preview.clients.map((c) => c.clientId),
    backups,
  };
}

export function restoreMcpGatewayBackup(opts: {
  workspaceDir: string;
  clientId: McpGatewayClientId;
  backupPath: string;
  policyStore: ExecutionPolicyStore;
  grantId: string | undefined;
  surface: ExecutionSurface;
}): { ok: true; clientId: McpGatewayClientId; configPath: string; restoredFrom: string } {
  const decision = opts.policyStore.evaluate({
    grantId: opts.grantId,
    surface: opts.surface,
    workspaceDir: opts.workspaceDir,
    target: 'mcp-gateway',
    action: 'cli-config:restore',
  });
  if (!decision.allowed) {
    throw new McpGatewayError(403, decision.code, decision.reason);
  }

  const def = CLIENT_DEFS[opts.clientId];
  if (!def) {
    throw new McpGatewayError(400, 'INVALID_CLIENTS', `Unknown clientId "${opts.clientId}".`);
  }

  const safeBackup = assertInsideWorkspace(opts.workspaceDir, opts.backupPath);
  const safeTarget = assertInsideWorkspace(opts.workspaceDir, join(resolve(opts.workspaceDir), def.configRelPath));

  if (!existsSync(safeBackup)) {
    throw new McpGatewayError(404, MCP_GATEWAY_ERROR_CODES.BACKUP_NOT_FOUND, `Backup file not found: ${opts.backupPath}`);
  }

  mkdirSync(dirname(safeTarget), { recursive: true });
  copyFileSync(safeBackup, safeTarget);

  return { ok: true, clientId: opts.clientId, configPath: safeTarget, restoredFrom: safeBackup };
}
