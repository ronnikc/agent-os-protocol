// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.4 (T18) — One-Click Harness Migration (`agent-os migrate` & Onboarding Importer).
 *
 * Supported input formats (Desktop local scan & Hosted authorized repo-snapshot scan):
 * - `CLAUDE.md`
 * - `.claude/` (`settings.json`, `settings.local.json`, `commands/*.md`, `agents/*.md`, `skills/**`)
 * - `.cursor/rules/**` (`.mdc`, `.md`) & `.cursorrules`
 * - `AGENTS.md`
 * - `.github/copilot-instructions.md`
 * - `GEMINI.md`
 * - MCP server JSON manifests (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `claude_desktop_config.json`)
 * - Custom skills, commands & agent definitions (`.agents/**`, `skills/**`)
 *
 * Non-negotiable safety exclusions:
 * 1. NEVER imports API keys, bearer tokens, env secrets, or session cookies — every secret value is
 *    scrubbed fail-closed before preview/storage and reported ONLY as redacted location metadata in
 *    `excludedSecrets[]`.
 * 2. NEVER auto-executes imported shell commands, hooks, or MCP servers (`autoExecuted: false`,
 *    every imported MCP server is written with `enabled: false, autoStart: false, reviewRequired: true`).
 * 3. NEVER assumes third-party subscriptions are transferable entitlements (`entitlementsTransferred: false`
 *    with explicit `entitlementNotices[]`).
 * 4. Full diff preview bound to `previewDigestSha256`, explicit human approval gate, transactional
 *    pre-import backup & rollback, idempotent rerun (0 writes when unchanged), safe conflict policies
 *    (`skip` | `backup-and-overwrite` | `fail-on-conflict`), and explicit reporting of unsupported or
 *    malformed formats without crashing.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { redactSensitiveText } from '@agent-os-protocol/protocol-core';

export type HarnessMigrationErrorCode =
  | 'MIGRATE_INVALID_INPUT'
  | 'MIGRATE_APPROVAL_REQUIRED'
  | 'MIGRATE_PREVIEW_DRIFT'
  | 'MIGRATE_CONFLICT'
  | 'MIGRATE_BACKUP_NOT_FOUND'
  | 'MIGRATE_ALREADY_ROLLED_BACK'
  | 'MIGRATE_PATH_TRAVERSAL';

export class HarnessMigrationError extends Error {
  constructor(
    public readonly code: HarnessMigrationErrorCode,
    message: string,
    public readonly status: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'HarnessMigrationError';
  }
}

export type HarnessConflictPolicy = 'skip' | 'backup-and-overwrite' | 'fail-on-conflict';

export type HarnessSourceFormat =
  | 'claude-md'
  | 'claude-settings'
  | 'claude-command'
  | 'claude-agent'
  | 'claude-skill'
  | 'cursor-rule'
  | 'cursorrules'
  | 'agents-md'
  | 'copilot-instructions'
  | 'gemini-md'
  | 'mcp-manifest'
  | 'custom-skill'
  | 'custom-agent'
  | 'custom-command';

export interface ExcludedSecretNotice {
  sourcePath: string;
  fieldOrLine: string;
  reason: string;
}

export interface UnsupportedHarnessItem {
  sourcePath: string;
  reason: string;
}

export interface MigratedMcpServerEntry {
  name: string;
  sourcePath: string;
  transport: 'stdio' | 'http' | 'unknown';
  command?: string;
  args?: string[];
  url?: string;
  /** Env var names only — secret values are NEVER imported. */
  requiredEnvVarNames: string[];
  enabled: false;
  autoStart: false;
  reviewRequired: true;
  approvalStatus: 'pending-human-review';
}

export interface MigratedArtifactItem {
  id: string;
  format: HarnessSourceFormat;
  sourcePath: string;
  targetRelPath: string;
  title: string;
  autoExecuted: false;
  reviewRequired: boolean;
}

export interface MigrationPlannedFile {
  targetRelPath: string;
  kind: 'added' | 'modified' | 'conflict' | 'unchanged';
  existingSha256: string | null;
  plannedSha256: string;
  diffPreview: string;
  content: string;
}

export interface HarnessMigrationPreview {
  schema: 'agent-os-harness-migration-preview/v1';
  sourceLabel: string;
  conflictPolicy: HarnessConflictPolicy;
  previewDigestSha256: string;
  detectedFormats: HarnessSourceFormat[];
  artifacts: MigratedArtifactItem[];
  mcpServers: MigratedMcpServerEntry[];
  excludedSecrets: ExcludedSecretNotice[];
  unsupportedItems: UnsupportedHarnessItem[];
  plannedFiles: MigrationPlannedFile[];
  conflictCount: number;
  changesCount: number;
  autoExecuted: false;
  entitlementsTransferred: false;
  entitlementNotices: string[];
}

export interface HarnessMigrationBackupRecord {
  schema: 'agent-os-harness-migration-backup/v1';
  backupId: string;
  createdAt: string;
  actor: string;
  previewDigestSha256: string;
  conflictPolicy: HarnessConflictPolicy;
  createdFiles: string[];
  overwrittenFiles: Array<{ targetRelPath: string; backupRelPath: string; previousSha256: string }>;
  skippedFiles: string[];
  rolledBackAt: string | null;
  rolledBackBy: string | null;
}

export interface HarnessMigrationApplyResult {
  ok: true;
  backupId: string | null;
  previewDigestSha256: string;
  idempotentNoOp: boolean;
  writtenFiles: string[];
  skippedFiles: string[];
  excludedSecretsCount: number;
  unsupportedCount: number;
  autoExecuted: false;
  entitlementsTransferred: false;
  entitlementNotices: string[];
}

export interface HarnessMigrationRollbackResult {
  ok: true;
  backupId: string;
  restoredFiles: string[];
  removedFiles: string[];
  rolledBackAt: string;
}

const SECRET_KEY_RE =
  /(api[_-]?key|token|secret|password|passwd|cookie|authorization|bearer|session[_-]?id|private[_-]?key|credential|auth[_-]?header|x-api-key|access[_-]?key)/i;
const INLINE_COOKIE_OR_KEY_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: 'cookie-header', re: /\b(?:Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi },
  { name: 'session-cookie-value', re: /\b(?:session_id|sessionid|connect\.sid|__Secure-[\w-]+)\s*=\s*[^\s;,'"]+/gi },
  { name: 'bearer-header', re: /\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi },
  { name: 'env-secret-assignment', re: /\b([A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|COOKIE|PRIVATE_KEY)[A-Z0-9_]*)\s*=\s*([^\s'"`#]{4,}|'[^']{4,}'|"[^"]{4,}")/g },
  { name: 'provider-token-prefix', re: /\b(?:sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g },
];

const MAX_SCAN_FILE_BYTES = 512 * 1024;
const MIGRATED_SUBDIR = '.agent-os/migrated';
const BACKUP_SUBDIR = '.agent-os/migration-backups';

const ENTITLEMENT_NOTICES: readonly string[] = Object.freeze([
  'Third-party subscriptions (Claude, Cursor, GitHub Copilot, Gemini, Antigravity, Meta Muse, xAI/Grok) are NEVER transferred as entitlements; connect each official runtime or BYOK credential explicitly in Agent OS Settings.',
  'Imported MCP servers and custom commands are registered disabled (reviewRequired=true, autoStart=false, autoExecuted=false) until explicitly reviewed and enabled by a human operator.',
  'API keys, bearer tokens, environment secrets, and session cookies are strictly excluded from migration and never copied into Agent OS files.',
]);

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\/+/, '');
}

function slugifyPath(p: string): string {
  return toPosix(p)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72) || 'item';
}

function assertSafeTarget(rootDir: string, relPath: string): string {
  const norm = toPosix(relPath);
  if (!norm || norm.startsWith('/') || isAbsolute(relPath) || norm.split('/').includes('..')) {
    throw new HarnessMigrationError('MIGRATE_PATH_TRAVERSAL', `Unsafe relative path "${relPath}".`, 400);
  }
  const absRoot = resolve(rootDir);
  const abs = resolve(absRoot, norm);
  if (abs !== absRoot && !abs.startsWith(absRoot + sep)) {
    throw new HarnessMigrationError('MIGRATE_PATH_TRAVERSAL', `Resolved path escapes workspace root: "${relPath}".`, 400);
  }
  return abs;
}

function writeAtomicSync(filePath: string, data: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, data, 0, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

function scrubTextAndRecordSecrets(
  sourcePath: string,
  rawText: string,
  excludedSecrets: ExcludedSecretNotice[],
): string {
  let text = rawText.replace(/\r\n/g, '\n');

  const lines = text.split('\n');
  const scrubbedLines = lines.map((line, idx) => {
    let cur = line;
    const red = redactSensitiveText(cur);
    if (red.redacted) {
      excludedSecrets.push({
        sourcePath,
        fieldOrLine: `line:${idx + 1}`,
        reason: 'Matched protocol-core sensitive credential/token pattern (value excluded).',
      });
      cur = red.text;
    }
    for (const pat of INLINE_COOKIE_OR_KEY_PATTERNS) {
      pat.re.lastIndex = 0;
      if (pat.re.test(cur)) {
        pat.re.lastIndex = 0;
        excludedSecrets.push({
          sourcePath,
          fieldOrLine: `line:${idx + 1}`,
          reason: `Matched ${pat.name} secret pattern (value excluded).`,
        });
        cur = cur.replace(pat.re, '[EXCLUDED_SECRET_NOT_MIGRATED]');
      }
    }
    return cur;
  });

  return scrubbedLines.join('\n');
}

function sanitizeJsonValue(
  sourcePath: string,
  keyPath: string,
  value: unknown,
  excludedSecrets: ExcludedSecretNotice[],
): unknown {
  if (typeof value === 'string') {
    const keyName = keyPath.split('.').pop() ?? '';
    if (SECRET_KEY_RE.test(keyName)) {
      excludedSecrets.push({
        sourcePath,
        fieldOrLine: keyPath,
        reason: `Secret key "${keyName}" value excluded from migration.`,
      });
      return '[EXCLUDED_SECRET_NOT_MIGRATED]';
    }
    return scrubTextAndRecordSecrets(sourcePath, value, excludedSecrets);
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => sanitizeJsonValue(sourcePath, `${keyPath}[${idx}]`, item, excludedSecrets));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = keyPath ? `${keyPath}.${k}` : k;
      if (SECRET_KEY_RE.test(k)) {
        excludedSecrets.push({
          sourcePath,
          fieldOrLine: nextPath,
          reason: `Secret field "${k}" excluded from migration.`,
        });
        continue;
      }
      out[k] = sanitizeJsonValue(sourcePath, nextPath, v, excludedSecrets);
    }
    return out;
  }
  return value;
}

function makeSimpleDiff(relPath: string, oldText: string | null, newText: string): string {
  if (oldText === null) {
    const previewLines = newText.split('\n').slice(0, 24).map((l) => `+${l}`);
    return `--- /dev/null\n+++ b/${relPath}\n${previewLines.join('\n')}`;
  }
  if (oldText === newText) return '';
  const oldLines = oldText.split('\n').slice(0, 12).map((l) => `-${l}`);
  const newLines = newText.split('\n').slice(0, 12).map((l) => `+${l}`);
  return `--- a/${relPath}\n+++ b/${relPath}\n${oldLines.join('\n')}\n${newLines.join('\n')}`;
}

export interface VirtualFileInput {
  relPath: string;
  content: string;
}

/**
 * Pure scanner over a virtual file map (used both by Desktop local directory scan AND Hosted
 * authorized repository snapshot preview — never mutates disk and never persists raw secrets).
 */
export function buildHarnessMigrationPreviewFromFiles(input: {
  sourceLabel: string;
  files: readonly VirtualFileInput[];
  existingTargetFiles?: ReadonlyMap<string, string>;
  conflictPolicy?: HarnessConflictPolicy;
}): HarnessMigrationPreview {
  const conflictPolicy: HarnessConflictPolicy = input.conflictPolicy ?? 'skip';
  const existing = input.existingTargetFiles ?? new Map<string, string>();
  const excludedSecrets: ExcludedSecretNotice[] = [];
  const unsupportedItems: UnsupportedHarnessItem[] = [];
  const artifacts: MigratedArtifactItem[] = [];
  const mcpServers: MigratedMcpServerEntry[] = [];
  const detectedFormatsSet = new Set<HarnessSourceFormat>();
  const plannedMap = new Map<string, string>();
  const instructionSections: Array<{ heading: string; sourcePath: string; body: string }> = [];
  const claudeSettingsEntries: Array<{ sourcePath: string; sanitized: unknown }> = [];

  const sortedFiles = [...input.files].sort((a, b) => toPosix(a.relPath).localeCompare(toPosix(b.relPath)));

  for (const vf of sortedFiles) {
    const rel = toPosix(vf.relPath);
    const lower = rel.toLowerCase();
    const base = basename(rel);
    const ext = extname(base).toLowerCase();

    // Refuse raw secret files outright (never read or migrate .env, credentials, cookies, private keys)
    if (
      base === '.env' ||
      base.startsWith('.env.') ||
      lower.includes('cookies') ||
      ext === '.pem' ||
      ext === '.key' ||
      ext === '.p12'
    ) {
      excludedSecrets.push({
        sourcePath: rel,
        fieldOrLine: 'file',
        reason: 'Secret/credential/cookie file strictly excluded from migration.',
      });
      continue;
    }

    // 1. Primary instruction markdown files
    if (base === 'CLAUDE.md' || base === 'AGENTS.md' || base === 'GEMINI.md' || rel === '.github/copilot-instructions.md' || base === '.cursorrules') {
      const format: HarnessSourceFormat =
        base === 'CLAUDE.md'
          ? 'claude-md'
          : base === 'AGENTS.md'
            ? 'agents-md'
            : base === 'GEMINI.md'
              ? 'gemini-md'
              : base === '.cursorrules'
                ? 'cursorrules'
                : 'copilot-instructions';
      detectedFormatsSet.add(format);
      const scrubbed = scrubTextAndRecordSecrets(rel, vf.content, excludedSecrets).trim();
      instructionSections.push({ heading: `${base} (${rel})`, sourcePath: rel, body: scrubbed });
      artifacts.push({
        id: `art_${slugifyPath(rel)}`,
        format,
        sourcePath: rel,
        targetRelPath: `${MIGRATED_SUBDIR}/instructions.md`,
        title: `Imported instructions from ${rel}`,
        autoExecuted: false,
        reviewRequired: false,
      });
      continue;
    }

    // 2. Cursor rules (.cursor/rules/**)
    if (lower.startsWith('.cursor/rules/')) {
      if (ext !== '.mdc' && ext !== '.md' && ext !== '.txt') {
        unsupportedItems.push({ sourcePath: rel, reason: `Unsupported rule extension "${ext || '(none)'}" under .cursor/rules/.` });
        continue;
      }
      detectedFormatsSet.add('cursor-rule');
      const scrubbed = scrubTextAndRecordSecrets(rel, vf.content, excludedSecrets).trim();
      const targetRelPath = `${MIGRATED_SUBDIR}/rules/${slugifyPath(rel.slice('.cursor/rules/'.length))}.md`;
      plannedMap.set(
        targetRelPath,
        `<!-- Migrated from ${rel} (autoExecuted=false, secrets excluded) -->\n\n${scrubbed}\n`,
      );
      artifacts.push({
        id: `art_${slugifyPath(rel)}`,
        format: 'cursor-rule',
        sourcePath: rel,
        targetRelPath,
        title: `Cursor rule: ${base}`,
        autoExecuted: false,
        reviewRequired: false,
      });
      continue;
    }

    // 3. MCP server manifests (.mcp.json, .cursor/mcp.json, .vscode/mcp.json, claude_desktop_config.json)
    if (
      rel === '.mcp.json' ||
      rel === '.cursor/mcp.json' ||
      rel === '.vscode/mcp.json' ||
      base === 'claude_desktop_config.json'
    ) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(vf.content);
      } catch (err) {
        unsupportedItems.push({
          sourcePath: rel,
          reason: `Malformed MCP JSON manifest: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        unsupportedItems.push({ sourcePath: rel, reason: 'MCP JSON manifest root must be an object.' });
        continue;
      }
      const rootObj = parsed as Record<string, unknown>;
      const rawServers =
        (rootObj.mcpServers && typeof rootObj.mcpServers === 'object' ? rootObj.mcpServers : null) ??
        (rootObj.servers && typeof rootObj.servers === 'object' ? rootObj.servers : null);
      if (!rawServers || Array.isArray(rawServers)) {
        unsupportedItems.push({ sourcePath: rel, reason: 'MCP manifest contains no mcpServers/servers object.' });
        continue;
      }
      detectedFormatsSet.add('mcp-manifest');
      for (const [serverName, rawCfg] of Object.entries(rawServers as Record<string, unknown>)) {
        if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) continue;
        const cfg = rawCfg as Record<string, unknown>;
        const envNames: string[] = [];
        if (cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)) {
          for (const [envKey, envVal] of Object.entries(cfg.env as Record<string, unknown>)) {
            envNames.push(envKey);
            if (typeof envVal === 'string' && envVal.trim()) {
              excludedSecrets.push({
                sourcePath: rel,
                fieldOrLine: `mcpServers.${serverName}.env.${envKey}`,
                reason: 'MCP server environment value excluded (only variable name preserved; configure in local secure vault).',
              });
            }
          }
        }
        if (cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers)) {
          for (const headerName of Object.keys(cfg.headers as Record<string, unknown>)) {
            excludedSecrets.push({
              sourcePath: rel,
              fieldOrLine: `mcpServers.${serverName}.headers.${headerName}`,
              reason: 'MCP HTTP header value excluded from migration.',
            });
          }
        }
        const command = typeof cfg.command === 'string' ? scrubTextAndRecordSecrets(rel, cfg.command, excludedSecrets) : undefined;
        const args = Array.isArray(cfg.args)
          ? cfg.args.map((a, idx) => {
              const s = String(a);
              const cleaned = scrubTextAndRecordSecrets(rel, s, excludedSecrets);
              if (/--?(token|key|secret|password|auth)/i.test(s) && s.includes('=')) {
                excludedSecrets.push({
                  sourcePath: rel,
                  fieldOrLine: `mcpServers.${serverName}.args[${idx}]`,
                  reason: 'CLI flag containing inline credential excluded.',
                });
                return `${s.split('=')[0]}=[EXCLUDED_SECRET_NOT_MIGRATED]`;
              }
              return cleaned;
            })
          : undefined;
        const url = typeof cfg.url === 'string' ? scrubTextAndRecordSecrets(rel, cfg.url, excludedSecrets) : undefined;
        const transport: MigratedMcpServerEntry['transport'] = command ? 'stdio' : url ? 'http' : 'unknown';

        mcpServers.push({
          name: serverName,
          sourcePath: rel,
          transport,
          ...(command ? { command } : {}),
          ...(args ? { args } : {}),
          ...(url ? { url } : {}),
          requiredEnvVarNames: [...new Set(envNames)].sort(),
          enabled: false,
          autoStart: false,
          reviewRequired: true,
          approvalStatus: 'pending-human-review',
        });
      }
      artifacts.push({
        id: `art_${slugifyPath(rel)}`,
        format: 'mcp-manifest',
        sourcePath: rel,
        targetRelPath: `${MIGRATED_SUBDIR}/mcp-servers.json`,
        title: `MCP manifest (${rel}) — imported disabled pending review`,
        autoExecuted: false,
        reviewRequired: true,
      });
      continue;
    }

    // 4. .claude/settings.json & settings.local.json
    if (rel === '.claude/settings.json' || rel === '.claude/settings.local.json') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(vf.content);
      } catch (err) {
        unsupportedItems.push({
          sourcePath: rel,
          reason: `Malformed JSON in ${rel}: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }
      detectedFormatsSet.add('claude-settings');
      const sanitized = sanitizeJsonValue(rel, '', parsed, excludedSecrets);
      claudeSettingsEntries.push({ sourcePath: rel, sanitized });
      artifacts.push({
        id: `art_${slugifyPath(rel)}`,
        format: 'claude-settings',
        sourcePath: rel,
        targetRelPath: `${MIGRATED_SUBDIR}/imported-settings.json`,
        title: `Sanitized settings (${rel}) — hooks/commands review-only`,
        autoExecuted: false,
        reviewRequired: true,
      });
      continue;
    }

    // 5. .claude/commands/**, .claude/agents/**, .claude/skills/**, .agents/**, skills/**
    if (
      lower.startsWith('.claude/commands/') ||
      lower.startsWith('.claude/agents/') ||
      lower.startsWith('.claude/skills/') ||
      lower.startsWith('.agents/') ||
      lower.startsWith('skills/')
    ) {
      if (ext !== '.md' && ext !== '.txt' && ext !== '.json') {
        unsupportedItems.push({ sourcePath: rel, reason: `Unsupported custom definition file extension "${ext || '(none)'}".` });
        continue;
      }
      const isCmd = lower.includes('/commands/');
      const isAgent = lower.includes('/agents/') || lower.startsWith('.agents/');
      const format: HarnessSourceFormat = lower.startsWith('.claude/commands/')
        ? 'claude-command'
        : lower.startsWith('.claude/agents/')
          ? 'claude-agent'
          : lower.startsWith('.claude/skills/')
            ? 'claude-skill'
            : isCmd
              ? 'custom-command'
              : isAgent
                ? 'custom-agent'
                : 'custom-skill';
      detectedFormatsSet.add(format);
      const bucket = isCmd ? 'commands' : isAgent ? 'agents' : 'skills';
      const targetRelPath = `${MIGRATED_SUBDIR}/${bucket}/${slugifyPath(rel)}.md`;
      const scrubbed = scrubTextAndRecordSecrets(rel, vf.content, excludedSecrets).trim();
      plannedMap.set(
        targetRelPath,
        `<!-- Migrated from ${rel} (format=${format}, autoExecuted=false, reviewRequired=${isCmd}) -->\n\n${scrubbed}\n`,
      );
      artifacts.push({
        id: `art_${slugifyPath(rel)}`,
        format,
        sourcePath: rel,
        targetRelPath,
        title: `${bucket.slice(0, -1)}: ${rel}`,
        autoExecuted: false,
        reviewRequired: isCmd,
      });
      continue;
    }

    // Anything explicitly passed in that doesn't match a documented format
    unsupportedItems.push({
      sourcePath: rel,
      reason: 'Format is outside the supported harness migration set (CLAUDE.md, .claude/, .cursor/rules, .cursorrules, AGENTS.md, copilot-instructions.md, GEMINI.md, MCP JSON manifests, custom skills/commands/agents).',
    });
  }

  // Assemble deterministic target files
  if (instructionSections.length > 0) {
    const body = [
      '# Migrated Agent Instructions',
      '',
      '> Imported by `agent-os migrate`. Secrets excluded; third-party subscriptions are not transferred; commands/MCP servers are never auto-executed.',
      '',
      ...instructionSections.flatMap((s) => [`## Source: ${s.heading}`, '', s.body, '']),
    ].join('\n');
    plannedMap.set(`${MIGRATED_SUBDIR}/instructions.md`, `${body.trimEnd()}\n`);
  }

  if (mcpServers.length > 0) {
    const deduped = [...mcpServers].sort((a, b) => `${a.name}:${a.sourcePath}`.localeCompare(`${b.name}:${b.sourcePath}`));
    plannedMap.set(
      `${MIGRATED_SUBDIR}/mcp-servers.json`,
      `${JSON.stringify(
        {
          schema: 'agent-os-migrated-mcp/v1',
          autoExecuted: false,
          reviewPolicy: 'All imported MCP servers start disabled until explicitly reviewed and enabled by a human operator.',
          servers: deduped,
        },
        null,
        2,
      )}\n`,
    );
  }

  if (claudeSettingsEntries.length > 0) {
    plannedMap.set(
      `${MIGRATED_SUBDIR}/imported-settings.json`,
      `${JSON.stringify(
        {
          schema: 'agent-os-migrated-settings/v1',
          autoExecuted: false,
          reviewPolicy: 'Imported hooks, permissions, and shell commands are stored review-only and never auto-executed.',
          entries: claudeSettingsEntries,
        },
        null,
        2,
      )}\n`,
    );
  }

  // Always include migration summary manifest when anything was detected
  if (artifacts.length > 0) {
    plannedMap.set(
      `${MIGRATED_SUBDIR}/migration-manifest.json`,
      `${JSON.stringify(
        {
          schema: 'agent-os-harness-migration-manifest/v1',
          detectedFormats: [...detectedFormatsSet].sort(),
          artifactCount: artifacts.length,
          mcpServerCount: mcpServers.length,
          excludedSecretsCount: excludedSecrets.length,
          unsupportedCount: unsupportedItems.length,
          autoExecuted: false,
          entitlementsTransferred: false,
          artifacts: artifacts.map((a) => ({
            id: a.id,
            format: a.format,
            sourcePath: a.sourcePath,
            targetRelPath: a.targetRelPath,
            reviewRequired: a.reviewRequired,
          })),
        },
        null,
        2,
      )}\n`,
    );
  }

  const plannedFiles: MigrationPlannedFile[] = [];
  let conflictCount = 0;
  let changesCount = 0;

  for (const [targetRelPath, content] of [...plannedMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const plannedSha256 = sha256Text(content);
    const oldContent = existing.has(targetRelPath) ? existing.get(targetRelPath)! : null;
    const existingSha256 = oldContent !== null ? sha256Text(oldContent) : null;
    let kind: MigrationPlannedFile['kind'];
    if (oldContent === null) {
      kind = 'added';
      changesCount += 1;
    } else if (existingSha256 === plannedSha256) {
      kind = 'unchanged';
    } else {
      kind = conflictPolicy === 'backup-and-overwrite' ? 'modified' : 'conflict';
      conflictCount += 1;
      if (conflictPolicy !== 'skip') changesCount += 1;
    }
    plannedFiles.push({
      targetRelPath,
      kind,
      existingSha256,
      plannedSha256,
      diffPreview: makeSimpleDiff(targetRelPath, oldContent, content),
      content,
    });
  }

  const previewDigestSha256 = sha256Text(
    JSON.stringify({
      conflictPolicy,
      files: plannedFiles.map((f) => ({
        targetRelPath: f.targetRelPath,
        kind: f.kind,
        existingSha256: f.existingSha256,
        plannedSha256: f.plannedSha256,
      })),
      excludedSecretsCount: excludedSecrets.length,
      unsupportedCount: unsupportedItems.length,
    }),
  );

  return {
    schema: 'agent-os-harness-migration-preview/v1',
    sourceLabel: input.sourceLabel,
    conflictPolicy,
    previewDigestSha256,
    detectedFormats: [...detectedFormatsSet].sort(),
    artifacts,
    mcpServers,
    excludedSecrets,
    unsupportedItems,
    plannedFiles,
    conflictCount,
    changesCount,
    autoExecuted: false,
    entitlementsTransferred: false,
    entitlementNotices: [...ENTITLEMENT_NOTICES],
  };
}

function collectCandidateHarnessFilesFromDisk(rootDir: string): {
  files: VirtualFileInput[];
  unsupported: UnsupportedHarnessItem[];
} {
  const absRoot = resolve(rootDir);
  const files: VirtualFileInput[] = [];
  const unsupported: UnsupportedHarnessItem[] = [];

  const tryReadFile = (relPath: string): void => {
    const abs = assertSafeTarget(absRoot, relPath);
    if (!existsSync(abs)) return;
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      unsupported.push({ sourcePath: toPosix(relPath), reason: 'Symlinks are skipped for safety during harness migration.' });
      return;
    }
    if (!st.isFile()) return;
    if (st.size > MAX_SCAN_FILE_BYTES) {
      unsupported.push({ sourcePath: toPosix(relPath), reason: `File exceeds ${MAX_SCAN_FILE_BYTES} byte scan cap.` });
      return;
    }
    const buf = readFileSync(abs);
    if (buf.subarray(0, 4096).includes(0)) {
      unsupported.push({ sourcePath: toPosix(relPath), reason: 'Binary file cannot be imported as harness configuration.' });
      return;
    }
    files.push({ relPath: toPosix(relPath), content: buf.toString('utf8') });
  };

  const walkSubdir = (relSubdir: string, depth = 0): void => {
    if (depth > 5) return;
    const abs = assertSafeTarget(absRoot, relSubdir);
    if (!existsSync(abs)) return;
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    for (const ent of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRel = `${toPosix(relSubdir)}/${ent.name}`;
      if (ent.isSymbolicLink()) {
        unsupported.push({ sourcePath: childRel, reason: 'Symlinks are skipped for safety during harness migration.' });
        continue;
      }
      if (ent.isDirectory()) {
        walkSubdir(childRel, depth + 1);
      } else if (ent.isFile()) {
        tryReadFile(childRel);
      }
    }
  };

  // Exact top-level documented config files
  for (const rel of [
    'CLAUDE.md',
    'AGENTS.md',
    'GEMINI.md',
    '.cursorrules',
    '.github/copilot-instructions.md',
    '.mcp.json',
    '.cursor/mcp.json',
    '.vscode/mcp.json',
    'claude_desktop_config.json',
    '.claude/settings.json',
    '.claude/settings.local.json',
  ]) {
    tryReadFile(rel);
  }

  // Documented subdirectories
  for (const dir of ['.cursor/rules', '.claude/commands', '.claude/agents', '.claude/skills', '.agents', 'skills']) {
    walkSubdir(dir);
  }

  return { files, unsupported };
}

/**
 * Pure read-only local directory scanner + diff preview (Desktop & `agent-os migrate`).
 */
export function previewHarnessMigration(
  sourceDir: string,
  options?: { conflictPolicy?: HarnessConflictPolicy; extraUnsupportedFiles?: string[] },
): HarnessMigrationPreview {
  const absRoot = resolve(sourceDir);
  if (!existsSync(absRoot)) {
    throw new HarnessMigrationError('MIGRATE_INVALID_INPUT', `Directory "${sourceDir}" does not exist.`, 400);
  }

  const collected = collectCandidateHarnessFilesFromDisk(absRoot);
  const existingTargets = new Map<string, string>();
  const migratedAbs = join(absRoot, MIGRATED_SUBDIR);
  if (existsSync(migratedAbs)) {
    const walkMigrated = (dir: string): void => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, ent.name);
        if (ent.isDirectory()) walkMigrated(full);
        else if (ent.isFile()) {
          const rel = toPosix(relative(absRoot, full));
          existingTargets.set(rel, readFileSync(full, 'utf8'));
        }
      }
    };
    walkMigrated(migratedAbs);
  }

  const preview = buildHarnessMigrationPreviewFromFiles({
    sourceLabel: absRoot,
    files: collected.files,
    existingTargetFiles: existingTargets,
    conflictPolicy: options?.conflictPolicy,
  });

  if (collected.unsupported.length > 0) {
    preview.unsupportedItems.push(...collected.unsupported);
  }
  return preview;
}

/**
 * Applies a previously previewed harness migration transactionally with human approval,
 * digest pinning, safe conflict handling, idempotent rerun, and atomic backup for rollback.
 */
export function applyHarnessMigration(input: {
  sourceDir: string;
  explicitApproval: boolean;
  approvedPreviewDigestSha256: string;
  actor: string;
  conflictPolicy?: HarnessConflictPolicy;
  nowMs?: () => number;
}): HarnessMigrationApplyResult {
  if (input.explicitApproval !== true) {
    throw new HarnessMigrationError(
      'MIGRATE_APPROVAL_REQUIRED',
      'Explicit human approval (explicitApproval=true) is required before writing migrated files.',
      403,
    );
  }
  const actor = String(input.actor ?? '').trim();
  if (!actor) {
    throw new HarnessMigrationError('MIGRATE_INVALID_INPUT', 'actor identity is required to apply harness migration.', 400);
  }
  const absRoot = resolve(input.sourceDir);
  const conflictPolicy: HarnessConflictPolicy = input.conflictPolicy ?? 'skip';
  const livePreview = previewHarnessMigration(absRoot, { conflictPolicy });

  if (livePreview.previewDigestSha256 !== input.approvedPreviewDigestSha256) {
    throw new HarnessMigrationError(
      'MIGRATE_PREVIEW_DRIFT',
      `Preview digest mismatch: expected ${input.approvedPreviewDigestSha256.slice(0, 12)}, live workspace preview is ${livePreview.previewDigestSha256.slice(0, 12)}. Re-run preview and approve the current diff.`,
      409,
    );
  }

  if (conflictPolicy === 'fail-on-conflict' && livePreview.conflictCount > 0) {
    const conflicts = livePreview.plannedFiles.filter((f) => f.kind === 'conflict').map((f) => f.targetRelPath);
    throw new HarnessMigrationError(
      'MIGRATE_CONFLICT',
      `Refused migration due to ${conflicts.length} existing target file conflict(s): ${conflicts.join(', ')}.`,
      409,
      { conflicts },
    );
  }

  const filesToWrite = livePreview.plannedFiles.filter((f) => f.kind === 'added' || f.kind === 'modified');
  const skippedFiles = livePreview.plannedFiles
    .filter((f) => f.kind === 'conflict' && conflictPolicy === 'skip')
    .map((f) => f.targetRelPath);

  // Idempotent no-op when everything is already up to date
  if (filesToWrite.length === 0) {
    return {
      ok: true,
      backupId: null,
      previewDigestSha256: livePreview.previewDigestSha256,
      idempotentNoOp: true,
      writtenFiles: [],
      skippedFiles,
      excludedSecretsCount: livePreview.excludedSecrets.length,
      unsupportedCount: livePreview.unsupportedItems.length,
      autoExecuted: false,
      entitlementsTransferred: false,
      entitlementNotices: livePreview.entitlementNotices,
    };
  }

  const now = (input.nowMs ?? (() => Date.now()))();
  const backupId = `migbak_${now}_${randomBytes(4).toString('hex')}`;
  const backupDir = assertSafeTarget(absRoot, `${BACKUP_SUBDIR}/${backupId}`);
  mkdirSync(backupDir, { recursive: true });

  const createdFiles: string[] = [];
  const overwrittenFiles: HarnessMigrationBackupRecord['overwrittenFiles'] = [];

  try {
    // Phase 1: Backup any existing files that will be overwritten
    for (const f of filesToWrite) {
      const targetAbs = assertSafeTarget(absRoot, f.targetRelPath);
      if (existsSync(targetAbs)) {
        const prevContent = readFileSync(targetAbs, 'utf8');
        const backupRelPath = `files/${f.targetRelPath}`;
        const backupAbs = assertSafeTarget(backupDir, backupRelPath);
        writeAtomicSync(backupAbs, prevContent);
        overwrittenFiles.push({
          targetRelPath: f.targetRelPath,
          backupRelPath,
          previousSha256: sha256Text(prevContent),
        });
      } else {
        createdFiles.push(f.targetRelPath);
      }
    }

    // Phase 2: Persist backup manifest BEFORE writing target files so crash recovery always has it
    const backupRecord: HarnessMigrationBackupRecord = {
      schema: 'agent-os-harness-migration-backup/v1',
      backupId,
      createdAt: new Date(now).toISOString(),
      actor,
      previewDigestSha256: livePreview.previewDigestSha256,
      conflictPolicy,
      createdFiles,
      overwrittenFiles,
      skippedFiles,
      rolledBackAt: null,
      rolledBackBy: null,
    };
    writeAtomicSync(join(backupDir, 'backup.json'), `${JSON.stringify(backupRecord, null, 2)}\n`);

    // Phase 3: Write all target files atomically
    for (const f of filesToWrite) {
      const targetAbs = assertSafeTarget(absRoot, f.targetRelPath);
      writeAtomicSync(targetAbs, f.content);
    }

    return {
      ok: true,
      backupId,
      previewDigestSha256: livePreview.previewDigestSha256,
      idempotentNoOp: false,
      writtenFiles: filesToWrite.map((f) => f.targetRelPath),
      skippedFiles,
      excludedSecretsCount: livePreview.excludedSecrets.length,
      unsupportedCount: livePreview.unsupportedItems.length,
      autoExecuted: false,
      entitlementsTransferred: false,
      entitlementNotices: livePreview.entitlementNotices,
    };
  } catch (err) {
    // Best-effort transactional rollback on write error
    for (const rel of createdFiles) {
      try {
        const abs = assertSafeTarget(absRoot, rel);
        if (existsSync(abs)) unlinkSync(abs);
      } catch {
        // ignore
      }
    }
    for (const ov of overwrittenFiles) {
      try {
        const bAbs = assertSafeTarget(backupDir, ov.backupRelPath);
        const tAbs = assertSafeTarget(absRoot, ov.targetRelPath);
        if (existsSync(bAbs)) writeAtomicSync(tAbs, readFileSync(bAbs, 'utf8'));
      } catch {
        // ignore
      }
    }
    throw err;
  }
}

/**
 * Lists durable migration backups for a workspace.
 */
export function listHarnessMigrationBackups(sourceDir: string): HarnessMigrationBackupRecord[] {
  const absRoot = resolve(sourceDir);
  const rootBak = join(absRoot, BACKUP_SUBDIR);
  if (!existsSync(rootBak)) return [];
  const out: HarnessMigrationBackupRecord[] = [];
  for (const ent of readdirSync(rootBak, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const manifestPath = join(rootBak, ent.name, 'backup.json');
    if (!existsSync(manifestPath)) continue;
    try {
      const rec = JSON.parse(readFileSync(manifestPath, 'utf8')) as HarnessMigrationBackupRecord;
      if (rec && rec.schema === 'agent-os-harness-migration-backup/v1') out.push(rec);
    } catch {
      // skip corrupt backup entry
    }
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Transactionally rolls back a previously applied harness migration:
 * restores overwritten files byte-for-byte from backup and deletes newly created migrated files.
 */
export function rollbackHarnessMigration(input: {
  sourceDir: string;
  backupId: string;
  actor: string;
  nowMs?: () => number;
}): HarnessMigrationRollbackResult {
  const absRoot = resolve(input.sourceDir);
  const backupId = String(input.backupId ?? '').trim();
  if (!/^migbak_[a-z0-9_]+$/i.test(backupId)) {
    throw new HarnessMigrationError('MIGRATE_INVALID_INPUT', `Invalid backupId "${backupId}".`, 400);
  }
  const actor = String(input.actor ?? '').trim();
  if (!actor) {
    throw new HarnessMigrationError('MIGRATE_INVALID_INPUT', 'actor identity is required to roll back migration.', 400);
  }
  const backupDir = assertSafeTarget(absRoot, `${BACKUP_SUBDIR}/${backupId}`);
  const manifestPath = join(backupDir, 'backup.json');
  if (!existsSync(manifestPath)) {
    throw new HarnessMigrationError('MIGRATE_BACKUP_NOT_FOUND', `Migration backup "${backupId}" not found.`, 404);
  }
  const rec = JSON.parse(readFileSync(manifestPath, 'utf8')) as HarnessMigrationBackupRecord;
  if (rec.rolledBackAt) {
    throw new HarnessMigrationError(
      'MIGRATE_ALREADY_ROLLED_BACK',
      `Migration backup "${backupId}" was already rolled back at ${rec.rolledBackAt}.`,
      409,
    );
  }

  const restoredFiles: string[] = [];
  const removedFiles: string[] = [];

  for (const ov of rec.overwrittenFiles) {
    const backupAbs = assertSafeTarget(backupDir, ov.backupRelPath);
    const targetAbs = assertSafeTarget(absRoot, ov.targetRelPath);
    writeAtomicSync(targetAbs, readFileSync(backupAbs, 'utf8'));
    restoredFiles.push(ov.targetRelPath);
  }

  for (const created of rec.createdFiles) {
    const targetAbs = assertSafeTarget(absRoot, created);
    if (existsSync(targetAbs)) {
      unlinkSync(targetAbs);
      removedFiles.push(created);
    }
  }

  const rolledBackAt = new Date((input.nowMs ?? (() => Date.now()))()).toISOString();
  rec.rolledBackAt = rolledBackAt;
  rec.rolledBackBy = actor;
  writeAtomicSync(manifestPath, `${JSON.stringify(rec, null, 2)}\n`);

  // Clean up empty migrated dir cleanly if nothing remains
  const migratedAbs = join(absRoot, MIGRATED_SUBDIR);
  try {
    if (existsSync(migratedAbs) && readdirSync(migratedAbs).length === 0) {
      rmSync(migratedAbs, { recursive: true, force: true });
    }
  } catch {
    // ignore
  }

  return {
    ok: true,
    backupId,
    restoredFiles: restoredFiles.sort(),
    removedFiles: removedFiles.sort(),
    rolledBackAt,
  };
}
