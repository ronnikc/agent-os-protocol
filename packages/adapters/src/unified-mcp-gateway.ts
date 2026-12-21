// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified Local MCP & CLI Gateway (Sprint 37.1.0).
 *
 * Registers one Agent OS MCP server in each selected client's own config file:
 *
 * | Client      | File (scope)                                   | Format                           |
 * |-------------|------------------------------------------------|----------------------------------|
 * | Claude Code | `<workspace>/.mcp.json` (project)              | JSON `mcpServers`                |
 * | Codex CLI   | `$CODEX_HOME/config.toml` (user, ~/.codex)     | TOML `[mcp_servers.<name>]`      |
 * | Gemini CLI  | `<workspace>/.gemini/settings.json` (project)  | JSON `mcpServers`                |
 * | OpenCode    | `<workspace>/opencode.json` (project)          | JSON `mcp` (`type: "local"`)     |
 * | Cursor      | `<workspace>/.cursor/mcp.json` (project)       | JSON `mcpServers`                |
 *
 * Safety properties:
 * - Dry-run has no side effects. Apply requires the unchanged preview digest and a policy grant.
 * - Existing files that cannot be parsed are refused, never replaced with `{}`.
 * - Only the gateway's own entry is added or replaced; every other key is preserved.
 * - Writes are temp-file + fsync + rename, and a multi-client apply rolls back on failure.
 * - Backups live in the Panel's state directory (never in the repository) with a manifest,
 *   so restore can also delete files that apply created. Restore takes a backup id, not a path.
 * - Workspace targets are checked with realpath, and a symlinked config file is refused.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { redactSensitiveText, type ExecutionPolicyStore, type ExecutionSurface } from '@agent-os-protocol/protocol-core';

export type McpGatewayClientId = 'claude' | 'codex' | 'gemini' | 'opencode' | 'cursor' | 'vscode';

export const MCP_GATEWAY_SERVER_NAME = 'agent-os-governance';

export const MCP_GATEWAY_ERROR_CODES = {
  CONNECT_SECRET_EXPOSURE_BLOCKED: 'CONNECT_SECRET_EXPOSURE_BLOCKED',
  PREVIEW_DIGEST_MISMATCH: 'PREVIEW_DIGEST_MISMATCH',
  POLICY_DENIED: 'POLICY_DENIED',
  BACKUP_NOT_FOUND: 'BACKUP_NOT_FOUND',
  PATH_TRAVERSAL_BLOCKED: 'PATH_TRAVERSAL_BLOCKED',
  CONFIG_UNPARSEABLE: 'CONFIG_UNPARSEABLE',
  CONFIG_CHANGED_SINCE_APPLY: 'CONFIG_CHANGED_SINCE_APPLY',
  INVALID_CLIENTS: 'INVALID_CLIENTS',
  INVALID_SERVER: 'INVALID_SERVER',
  APPLY_FAILED: 'APPLY_FAILED',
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

/** The stdio MCP server registered in every client (absolute command + args). */
export interface McpGatewayServerSpec {
  command: string;
  args: string[];
}

export interface McpGatewayLocationOptions {
  /** Codex home directory (defaults to $CODEX_HOME, then ~/.codex). */
  codexHome?: string;
}

export interface McpGatewayClientStatus {
  id: McpGatewayClientId;
  label: string;
  scope: 'workspace' | 'user';
  configRelPath: string;
  configPath: string;
  exists: boolean;
  configured: boolean;
}

export interface McpGatewayClientDiff {
  clientId: McpGatewayClientId;
  scope: 'workspace' | 'user';
  configRelPath: string;
  configPath: string;
  existedBefore: boolean;
  /** Display copies, secret-redacted. The digest covers the raw bytes. */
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

export interface McpGatewayBackupEntry {
  clientId: McpGatewayClientId;
  configPath: string;
  existedBefore: boolean;
}

export interface McpGatewayApplyResult {
  ok: true;
  workspaceDir: string;
  previewDigest: string;
  backupId: string;
  appliedClients: McpGatewayClientId[];
  backups: McpGatewayBackupEntry[];
}

interface BackupManifest {
  backupId: string;
  workspaceDir: string;
  createdAt: string;
  entries: Array<McpGatewayBackupEntry & { backupFile: string | null; writtenSha256: string }>;
}

interface ClientDef {
  label: string;
  scope: 'workspace' | 'user';
  format: 'json' | 'toml';
  /** JSON section key holding servers. */
  rootKey?: 'mcpServers' | 'mcp' | 'servers';
  relPath: (loc: Required<McpGatewayLocationOptions>) => string;
  baseDir: (workspaceDir: string, loc: Required<McpGatewayLocationOptions>) => string;
}

const CLIENT_DEFS: Record<McpGatewayClientId, ClientDef> = {
  claude: {
    label: 'Claude Code',
    scope: 'workspace',
    format: 'json',
    rootKey: 'mcpServers',
    relPath: () => '.mcp.json',
    baseDir: (ws) => ws,
  },
  codex: {
    label: 'Codex CLI',
    scope: 'user',
    format: 'toml',
    relPath: () => 'config.toml',
    baseDir: (_ws, loc) => loc.codexHome,
  },
  gemini: {
    label: 'Gemini CLI',
    scope: 'workspace',
    format: 'json',
    rootKey: 'mcpServers',
    relPath: () => '.gemini/settings.json',
    baseDir: (ws) => ws,
  },
  opencode: {
    label: 'OpenCode',
    scope: 'workspace',
    format: 'json',
    rootKey: 'mcp',
    relPath: () => 'opencode.json',
    baseDir: (ws) => ws,
  },
  cursor: {
    label: 'Cursor',
    scope: 'workspace',
    format: 'json',
    rootKey: 'mcpServers',
    relPath: () => '.cursor/mcp.json',
    baseDir: (ws) => ws,
  },
  vscode: {
    label: 'VS Code',
    scope: 'workspace',
    format: 'json',
    rootKey: 'servers',
    relPath: () => '.vscode/mcp.json',
    baseDir: (ws) => ws,
  },
};

const ALL_CLIENT_IDS = Object.keys(CLIENT_DEFS) as McpGatewayClientId[];

/**
 * The stdio MCP server every client is pointed at: the Agent OS Lobby MCP server, bridged to
 * the local Panel's built-in lobby. Uses the bundled desktop sidecar when present, otherwise
 * runs the TypeScript entry through the repo's own tsx. Shared by the Panel and `agent-os connect`.
 */
export function resolveAgentOsMcpServer(opts: {
  appRoot: string;
  lobbyUrl: string;
  lobbyId?: string;
  agentId?: string;
  nodePath?: string;
}): McpGatewayServerSpec {
  const tail = ['--stdio', '--lobby-url', opts.lobbyUrl, '--lobby-id', opts.lobbyId ?? 'local', '--agent-id', opts.agentId ?? 'mcp-client'];
  const node = opts.nodePath ?? process.execPath;
  const root = resolve(opts.appRoot);
  const sidecar = join(root, 'dist', 'sidecar', 'lobby-mcp-server.mjs');
  if (existsSync(sidecar)) return { command: node, args: [sidecar, ...tail] };
  return {
    command: node,
    args: [join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(root, 'packages', 'relay', 'src', 'lobby-mcp-server.ts'), ...tail],
  };
}

function resolveLocations(loc: McpGatewayLocationOptions = {}): Required<McpGatewayLocationOptions> {
  return {
    codexHome: resolve(loc.codexHome ?? (process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'))),
  };
}

const SECRET_GUARD_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{10,}\b/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{12,}\b/,
  /\bAIza[0-9A-Za-z\-_]{20,}\b/,
  /"(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|NPM_TOKEN|CARGO_REGISTRY_TOKEN|PRIVATE_KEY)"\s*:\s*"[^"$][^"]*"/i,
  /\.vault-device-key/i,
];

/** The gateway never writes secret material it was given into a client config. */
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

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Resolve a config path inside `baseDir` and make sure no symlink (on the file itself or
 * any existing ancestor) lets the write escape it.
 */
function safeConfigPath(baseDir: string, relPath: string): string {
  const absBase = resolve(baseDir);
  const target = resolve(absBase, relPath);
  if (!isInside(absBase, target) || target === absBase) {
    throw new McpGatewayError(403, MCP_GATEWAY_ERROR_CODES.PATH_TRAVERSAL_BLOCKED, `Path escapes its root: ${relPath}`);
  }
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
    throw new McpGatewayError(403, MCP_GATEWAY_ERROR_CODES.PATH_TRAVERSAL_BLOCKED, `Refusing to write through symlinked config ${target}.`);
  }
  if (existsSync(absBase)) {
    const realBase = realpathSync(absBase);
    let probe = dirname(target);
    while (!existsSync(probe) && probe !== dirname(probe)) probe = dirname(probe);
    if (existsSync(probe) && !isInside(realBase, realpathSync(probe))) {
      throw new McpGatewayError(403, MCP_GATEWAY_ERROR_CODES.PATH_TRAVERSAL_BLOCKED, `Config directory for ${relPath} resolves outside ${absBase}.`);
    }
  }
  return target;
}

function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

function validateServer(server: McpGatewayServerSpec | undefined): McpGatewayServerSpec {
  if (!server || typeof server.command !== 'string' || !server.command.trim() || !Array.isArray(server.args)) {
    throw new McpGatewayError(500, MCP_GATEWAY_ERROR_CODES.INVALID_SERVER, 'Gateway server command is not configured.');
  }
  return { command: server.command, args: server.args.map(String) };
}

function sanitizeEnv(extraEnv?: Record<string, string>): Record<string, string> | undefined {
  if (!extraEnv) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(extraEnv)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) || typeof v !== 'string') {
      throw new McpGatewayError(400, MCP_GATEWAY_ERROR_CODES.INVALID_SERVER, `Invalid environment variable name "${k}".`);
    }
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildJsonEntry(clientId: McpGatewayClientId, server: McpGatewayServerSpec, env?: Record<string, string>): Record<string, unknown> {
  if (clientId === 'opencode') {
    return {
      type: 'local',
      command: [server.command, ...server.args],
      enabled: true,
      ...(env ? { environment: env } : {}),
    };
  }
  return {
    ...(clientId === 'claude' || clientId === 'vscode' ? { type: 'stdio' } : {}),
    command: server.command,
    args: server.args,
    ...(env ? { env } : {}),
  };
}

function parseJsonConfig(filePath: string, raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new McpGatewayError(
      409,
      MCP_GATEWAY_ERROR_CODES.CONFIG_UNPARSEABLE,
      `${filePath} is not strict JSON (${err instanceof Error ? err.message : String(err)}). Fix or remove comments before syncing; it was not modified.`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new McpGatewayError(409, MCP_GATEWAY_ERROR_CODES.CONFIG_UNPARSEABLE, `${filePath} must contain a JSON object; it was not modified.`);
  }
  return parsed as Record<string, unknown>;
}

function mergeJson(clientId: McpGatewayClientId, filePath: string, raw: string, entry: Record<string, unknown>): string {
  const def = CLIENT_DEFS[clientId];
  const existing = parseJsonConfig(filePath, raw);
  const key = def.rootKey!;
  const section = existing[key];
  if (section !== undefined && (typeof section !== 'object' || section === null || Array.isArray(section))) {
    throw new McpGatewayError(409, MCP_GATEWAY_ERROR_CODES.CONFIG_UNPARSEABLE, `${filePath}: "${key}" is not an object; it was not modified.`);
  }
  const merged = {
    ...existing,
    [key]: { ...((section as Record<string, unknown>) ?? {}), [MCP_GATEWAY_SERVER_NAME]: entry },
  };
  return `${JSON.stringify(merged, null, 2)}\n`;
}

function tomlString(value: string): string {
  return JSON.stringify(value); // JSON string escapes are valid TOML basic-string escapes.
}

const TOML_TABLE_RE = new RegExp(`^\\s*\\[\\s*mcp_servers\\.(?:"${MCP_GATEWAY_SERVER_NAME}"|${MCP_GATEWAY_SERVER_NAME})(?:\\.[A-Za-z0-9_"-]+)?\\s*\\]\\s*(?:#.*)?$`);
const TOML_ANY_TABLE_RE = /^\s*\[\[?[^\]]+\]\]?\s*(?:#.*)?$/;
const TOML_DOTTED_RE = new RegExp(`^\\s*mcp_servers\\.(?:"${MCP_GATEWAY_SERVER_NAME}"|${MCP_GATEWAY_SERVER_NAME})\\b`);
const TOML_INLINE_SECTION_RE = /^\s*mcp_servers\s*=/;

/**
 * Replace (or append) only the gateway's `[mcp_servers.agent-os-governance]` table and its
 * sub-tables, leaving every other byte of the user's config.toml untouched.
 */
function mergeToml(filePath: string, raw: string, server: McpGatewayServerSpec, env?: Record<string, string>): string {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.length > 0 ? raw.split(/\r?\n/) : [];
  if (lines.some((l) => TOML_DOTTED_RE.test(l) || TOML_INLINE_SECTION_RE.test(l))) {
    throw new McpGatewayError(
      409,
      MCP_GATEWAY_ERROR_CODES.CONFIG_UNPARSEABLE,
      `${filePath} defines mcp_servers with dotted keys or an inline table; edit it manually. It was not modified.`,
    );
  }
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (TOML_TABLE_RE.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && TOML_ANY_TABLE_RE.test(line)) skipping = false;
    if (!skipping) kept.push(line);
  }
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop();
  const block = [
    `[mcp_servers.${MCP_GATEWAY_SERVER_NAME}]`,
    `command = ${tomlString(server.command)}`,
    `args = [${server.args.map(tomlString).join(', ')}]`,
  ];
  if (env) {
    block.push('', `[mcp_servers.${MCP_GATEWAY_SERVER_NAME}.env]`);
    for (const [k, v] of Object.entries(env)) block.push(`${k} = ${tomlString(v)}`);
  }
  const out = [...kept, ...(kept.length > 0 ? [''] : []), ...block];
  return `${out.join(eol)}${eol}`;
}

function isConfigured(clientId: McpGatewayClientId, raw: string): boolean {
  const def = CLIENT_DEFS[clientId];
  if (def.format === 'toml') return raw.split(/\r?\n/).some((l) => TOML_TABLE_RE.test(l));
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const sec = obj[def.rootKey!];
    return Boolean(sec && typeof sec === 'object' && MCP_GATEWAY_SERVER_NAME in (sec as Record<string, unknown>));
  } catch {
    return false;
  }
}

function clientLocation(clientId: McpGatewayClientId, workspaceDir: string, loc: Required<McpGatewayLocationOptions>) {
  const def = CLIENT_DEFS[clientId];
  const baseDir = def.baseDir(resolve(workspaceDir), loc);
  const relPath = def.relPath(loc);
  return { def, baseDir, relPath, configPath: safeConfigPath(baseDir, relPath) };
}

export function listMcpGatewayClients(workspaceDir: string, loc: McpGatewayLocationOptions = {}): McpGatewayClientStatus[] {
  const locations = resolveLocations(loc);
  return ALL_CLIENT_IDS.map((id) => {
    const def = CLIENT_DEFS[id];
    const baseDir = def.baseDir(resolve(workspaceDir), locations);
    const relPath = def.relPath(locations);
    const configPath = resolve(baseDir, relPath);
    const exists = existsSync(configPath);
    let configured = false;
    if (exists) {
      try {
        configured = isConfigured(id, readFileSync(configPath, 'utf8'));
      } catch {
        configured = false;
      }
    }
    return {
      id,
      label: def.label,
      scope: def.scope,
      configRelPath: def.scope === 'user' ? configPath : relPath,
      configPath,
      exists,
      configured,
    };
  });
}

interface PlannedWrite {
  clientId: McpGatewayClientId;
  scope: 'workspace' | 'user';
  configRelPath: string;
  configPath: string;
  existedBefore: boolean;
  beforeRaw: string;
  afterRaw: string;
}

function planWrites(opts: {
  workspaceDir: string;
  clientIds: McpGatewayClientId[];
  server: McpGatewayServerSpec;
  extraEnv?: Record<string, string>;
  locations?: McpGatewayLocationOptions;
}): { workspaceDir: string; previewDigest: string; writes: PlannedWrite[] } {
  const absWs = resolve(opts.workspaceDir);
  const loc = resolveLocations(opts.locations);
  const server = validateServer(opts.server);
  const env = sanitizeEnv(opts.extraEnv);
  // Guard only what the gateway itself writes; the user's other entries are theirs.
  assertNoSecrets(JSON.stringify({ server, env }));
  const uniqueIds = Array.from(new Set(opts.clientIds)).filter((id): id is McpGatewayClientId => id in CLIENT_DEFS);
  if (uniqueIds.length === 0) {
    throw new McpGatewayError(400, MCP_GATEWAY_ERROR_CODES.INVALID_CLIENTS, 'Select at least one supported CLI client.');
  }

  const writes = uniqueIds.sort().map((clientId): PlannedWrite => {
    const { def, relPath, configPath } = clientLocation(clientId, absWs, loc);
    const existedBefore = existsSync(configPath);
    const beforeRaw = existedBefore ? readFileSync(configPath, 'utf8') : '';
    const afterRaw = def.format === 'toml'
      ? mergeToml(configPath, beforeRaw, server, env)
      : mergeJson(clientId, configPath, beforeRaw, buildJsonEntry(clientId, server, env));
    return {
      clientId,
      scope: def.scope,
      configRelPath: def.scope === 'user' ? configPath : relPath,
      configPath,
      existedBefore,
      beforeRaw,
      afterRaw,
    };
  });

  const previewDigest = sha256(JSON.stringify(
    writes.map((w) => ({ clientId: w.clientId, configPath: w.configPath, beforeSha: sha256(w.beforeRaw), afterSha: sha256(w.afterRaw) })),
  ));
  return { workspaceDir: absWs, previewDigest, writes };
}

export function previewMcpGatewaySync(opts: {
  workspaceDir: string;
  clientIds: McpGatewayClientId[];
  server: McpGatewayServerSpec;
  extraEnv?: Record<string, string>;
  locations?: McpGatewayLocationOptions;
}): McpGatewayPreviewResult {
  const plan = planWrites(opts);
  return {
    ok: true,
    workspaceDir: plan.workspaceDir,
    previewDigest: plan.previewDigest,
    clients: plan.writes.map((w) => ({
      clientId: w.clientId,
      scope: w.scope,
      configRelPath: w.configRelPath,
      configPath: w.configPath,
      existedBefore: w.existedBefore,
      beforeJson: redactSensitiveText(w.beforeRaw).text,
      afterJson: redactSensitiveText(w.afterRaw).text,
      changed: w.beforeRaw !== w.afterRaw,
    })),
  };
}

function writeFileAtomic(target: string, content: string | Buffer): void {
  mkdirSync(dirname(target), { recursive: true });
  const tmp = join(dirname(target), `.${basename(target)}.agent-os-tmp-${randomUUID().slice(0, 8)}`);
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, typeof content === 'string' ? Buffer.from(content, 'utf8') : content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function backupsRoot(stateDir: string): string {
  return join(resolve(stateDir), 'mcp-gateway-backups');
}

function checkPolicy(opts: {
  policyStore: ExecutionPolicyStore;
  grantId: string | undefined;
  surface: ExecutionSurface;
  workspaceDir: string;
  action: 'cli-config:apply' | 'cli-config:restore';
}): void {
  const decision = opts.policyStore.evaluate({
    grantId: opts.grantId,
    surface: opts.surface,
    workspaceDir: opts.workspaceDir,
    target: 'mcp-gateway',
    action: opts.action,
  });
  if (!decision.allowed) {
    throw new McpGatewayError(403, decision.code, decision.reason);
  }
}

export function applyMcpGatewaySync(opts: {
  workspaceDir: string;
  clientIds: McpGatewayClientId[];
  previewDigest: string;
  server: McpGatewayServerSpec;
  stateDir: string;
  extraEnv?: Record<string, string>;
  locations?: McpGatewayLocationOptions;
  policyStore: ExecutionPolicyStore;
  grantId: string | undefined;
  surface: ExecutionSurface;
}): McpGatewayApplyResult {
  checkPolicy({ ...opts, action: 'cli-config:apply' });

  const plan = planWrites(opts);
  if (plan.previewDigest !== opts.previewDigest) {
    throw new McpGatewayError(
      409,
      MCP_GATEWAY_ERROR_CODES.PREVIEW_DIGEST_MISMATCH,
      `Preview digest drifted (${opts.previewDigest.slice(0, 10)} -> ${plan.previewDigest.slice(0, 10)}). Re-run dry-run preview before applying.`,
    );
  }

  const backupId = `mcpb_${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}_${randomUUID().slice(0, 8)}`;
  const backupDir = join(backupsRoot(opts.stateDir), backupId);
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  const manifest: BackupManifest = {
    backupId,
    workspaceDir: plan.workspaceDir,
    createdAt: new Date().toISOString(),
    entries: plan.writes.map((w) => {
      let backupFile: string | null = null;
      if (w.existedBefore) {
        backupFile = `${w.clientId}.bak`;
        writeFileAtomic(join(backupDir, backupFile), Buffer.from(w.beforeRaw, 'utf8'));
      }
      return {
        clientId: w.clientId,
        configPath: w.configPath,
        existedBefore: w.existedBefore,
        backupFile,
        writtenSha256: sha256(w.afterRaw),
      };
    }),
  };
  writeFileAtomic(join(backupDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  // All-or-nothing: on any failure, put back what was already written.
  const done: PlannedWrite[] = [];
  try {
    for (const w of plan.writes) {
      writeFileAtomic(w.configPath, w.afterRaw);
      done.push(w);
    }
  } catch (err) {
    for (const w of done.reverse()) {
      try {
        if (w.existedBefore) writeFileAtomic(w.configPath, w.beforeRaw);
        else rmSync(w.configPath, { force: true });
      } catch {
        // Best effort; the manifest still allows a manual restore.
      }
    }
    throw new McpGatewayError(
      500,
      MCP_GATEWAY_ERROR_CODES.APPLY_FAILED,
      `Apply failed and was rolled back: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return {
    ok: true,
    workspaceDir: plan.workspaceDir,
    previewDigest: plan.previewDigest,
    backupId,
    appliedClients: plan.writes.map((w) => w.clientId),
    backups: manifest.entries.map(({ clientId, configPath, existedBefore }) => ({ clientId, configPath, existedBefore })),
  };
}

function readManifest(stateDir: string, backupId: string): BackupManifest {
  if (!/^mcpb_[A-Za-z0-9_-]{1,64}$/.test(backupId)) {
    throw new McpGatewayError(400, MCP_GATEWAY_ERROR_CODES.BACKUP_NOT_FOUND, `Invalid backup id "${backupId}".`);
  }
  const file = join(backupsRoot(stateDir), backupId, 'manifest.json');
  if (!existsSync(file)) {
    throw new McpGatewayError(404, MCP_GATEWAY_ERROR_CODES.BACKUP_NOT_FOUND, `Backup "${backupId}" not found.`);
  }
  return JSON.parse(readFileSync(file, 'utf8')) as BackupManifest;
}

export function listMcpGatewayBackups(stateDir: string, workspaceDir: string): Array<{ backupId: string; createdAt: string; entries: McpGatewayBackupEntry[] }> {
  const root = backupsRoot(stateDir);
  if (!existsSync(root)) return [];
  const ws = resolve(workspaceDir);
  const out: Array<{ backupId: string; createdAt: string; entries: McpGatewayBackupEntry[] }> = [];
  for (const name of readdirSync(root)) {
    try {
      const m = readManifest(stateDir, name);
      if (resolve(m.workspaceDir) !== ws) continue;
      out.push({
        backupId: m.backupId,
        createdAt: m.createdAt,
        entries: m.entries.map(({ clientId, configPath, existedBefore }) => ({ clientId, configPath, existedBefore })),
      });
    } catch {
      // Skip unreadable entries.
    }
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function restoreMcpGatewayBackup(opts: {
  workspaceDir: string;
  backupId: string;
  clientId?: McpGatewayClientId;
  stateDir: string;
  /** Restore even if the config was edited after apply (the edit is lost). */
  force?: boolean;
  locations?: McpGatewayLocationOptions;
  policyStore: ExecutionPolicyStore;
  grantId: string | undefined;
  surface: ExecutionSurface;
}): { ok: true; backupId: string; restored: Array<{ clientId: McpGatewayClientId; configPath: string; action: 'restored' | 'removed' }> } {
  checkPolicy({ ...opts, action: 'cli-config:restore' });

  const manifest = readManifest(opts.stateDir, opts.backupId);
  const ws = resolve(opts.workspaceDir);
  if (resolve(manifest.workspaceDir) !== ws) {
    throw new McpGatewayError(403, MCP_GATEWAY_ERROR_CODES.PATH_TRAVERSAL_BLOCKED, 'Backup belongs to a different workspace.');
  }
  const loc = resolveLocations(opts.locations);
  const entries = manifest.entries.filter((e) => !opts.clientId || e.clientId === opts.clientId);
  if (entries.length === 0) {
    throw new McpGatewayError(404, MCP_GATEWAY_ERROR_CODES.BACKUP_NOT_FOUND, `Backup "${opts.backupId}" has no entry for ${opts.clientId}.`);
  }

  // Validate everything before touching anything.
  const steps = entries.map((e) => {
    if (!(e.clientId in CLIENT_DEFS)) {
      throw new McpGatewayError(400, MCP_GATEWAY_ERROR_CODES.INVALID_CLIENTS, `Unknown client "${e.clientId}" in backup.`);
    }
    // Recompute the target from the client definition; never trust a path from disk alone.
    const { configPath } = clientLocation(e.clientId, ws, loc);
    if (configPath !== e.configPath) {
      throw new McpGatewayError(403, MCP_GATEWAY_ERROR_CODES.PATH_TRAVERSAL_BLOCKED, `Backup target for ${e.clientId} does not match its config location.`);
    }
    const current = existsSync(configPath) ? readFileSync(configPath) : null;
    if (!opts.force && current !== null && sha256(current) !== e.writtenSha256) {
      throw new McpGatewayError(
        409,
        MCP_GATEWAY_ERROR_CODES.CONFIG_CHANGED_SINCE_APPLY,
        `${configPath} changed after the gateway wrote it; restore with force to discard those edits.`,
      );
    }
    let backupBytes: Buffer | null = null;
    if (e.existedBefore) {
      const file = join(backupsRoot(opts.stateDir), manifest.backupId, e.backupFile ?? '');
      if (!e.backupFile || !existsSync(file)) {
        throw new McpGatewayError(404, MCP_GATEWAY_ERROR_CODES.BACKUP_NOT_FOUND, `Backup bytes for ${e.clientId} are missing.`);
      }
      backupBytes = readFileSync(file);
    }
    return { e, configPath, backupBytes };
  });

  const restored: Array<{ clientId: McpGatewayClientId; configPath: string; action: 'restored' | 'removed' }> = [];
  for (const { e, configPath, backupBytes } of steps) {
    if (backupBytes) {
      writeFileAtomic(configPath, backupBytes);
      restored.push({ clientId: e.clientId, configPath, action: 'restored' });
    } else {
      rmSync(configPath, { force: true });
      restored.push({ clientId: e.clientId, configPath, action: 'removed' });
    }
  }
  return { ok: true, backupId: manifest.backupId, restored };
}
