// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.4 (T18) + Sprint 46.0.5 Hardened —
 * One-Click Harness Migration (`agent-os migrate` & Onboarding Importer).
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
 * Wired directly into REAL Agent OS workflows (not an orphaned archive):
 * - Skills -> `agent-os/training/skills/<slug>/SKILL.md` + `metadata.json` (`status: 'draft'`, visible in `/api/skills` for ordinary review & activation)
 * - Agents -> `agent-os/training/agents/<slug>.md` (`status: draft`)
 * - Instructions & rules -> `.agent-os/instructions/imported-instructions.md` & `.agent-os/instructions/rules/<slug>.md`
 * - Commands -> `.agent-os/commands/imported-<slug>.md` (`reviewRequired: true, autoExecuted: false`)
 * - MCP servers -> `.agent-os/mcp-servers.pending.json` (`enabled: false, autoStart: false, reviewRequired: true`)
 * - Settings -> `.agent-os/settings.pending-review.json` (sanitized, hooks/commands disabled & review-only)
 *
 * Non-negotiable safety invariants:
 * 1. Airtight secret scrubbing: strips env/header fields, inline flags, separated credential arguments
 *    (`--token val`, `-k val`, `-H ...`), URL userinfo (`https://user:pass@host`), URL query credential
 *    params (`?api_key=...`), cookies, and raw secret files — failing closed / omitting unsafe args or URLs.
 * 2. NEVER auto-executes imported shell commands, hooks, or MCP servers (`autoExecuted: false`).
 * 3. NEVER transfers third-party subscriptions as entitlements (`entitlementsTransferred: false`).
 * 4. Confidential backups (`0o700`/`0o600`), digest-pinned approval, intervening-edit-protected
 *    rollback (`409 MIGRATE_ROLLBACK_INTERVENING_EDIT`), and atomic partial-failure recovery.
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
  realpathSync,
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
  | 'MIGRATE_ROLLBACK_INTERVENING_EDIT'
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
  /** Optional workflow slug (for skills, agents, and commands). */
  slug?: string;
  /** Scrubbed markdown/text body for direct workflow registration (Hosted skills/drafts/memories). */
  scrubbedBody?: string;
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
  /** Exact SHA-256 of every file written by this migration — verified before rollback to protect intervening edits! */
  appliedDigests: Record<string, string>;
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
  /(api[_-]?key|token|secret|password|passwd|cookie|authorization|bearer|session[_-]?id|private[_-]?key|credential|auth[_-]?header|x-api-key|access[_-]?key|client[_-]?secret)/i;

const SEPARATED_CREDENTIAL_FLAG_RE =
  /^(?:--[a-z0-9_-]*(?:token|key|secret|pass|pwd|auth|bearer|cookie|session|cred|header|jwt|pat|user)[a-z0-9_-]*|-k|-t|-p|-u|-b|-H)$/i;

const ATTACHED_SHORT_CREDENTIAL_FLAG_RE = /^-(?:H|u|p|k|t|b).+/;

const INLINE_CREDENTIAL_FLAG_RE =
  /^--?(?:[a-z0-9_-]*(?:token|key|secret|pass|pwd|auth|bearer|cookie|session|cred|header|jwt|pat|user)[a-z0-9_-]*)=/i;

const URL_CREDENTIAL_QUERY_RE =
  /(token|key|api[_-]?key|apikey|secret|auth|pass|passwd|pwd|cookie|session|sig|signature|credential|bearer|jwt|access_token)/i;

const SENSITIVE_RAW_BASENAME_RE =
  /^(?:\.env(?:\..+)?|credentials|secrets|token|tokens|auth-token|session-token|wallet-vault(?:\..+)?|\.npmrc|\.pypirc|\.netrc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?)(?:\.(?:json|yaml|yml|txt|env))?$/i;

const SENSITIVE_RAW_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore)$/i;

const MULTILINE_PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const INLINE_COOKIE_OR_KEY_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: 'cookie-header', re: /\b(?:Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi },
  { name: 'session-cookie-value', re: /\b(?:session_id|sessionid|connect\.sid|__Secure-[\w-]+)\s*=\s*[^\s;,'"]+/gi },
  { name: 'authorization-header', re: /\bAuthorization\s*:\s*(?:Bearer|Token|ApiKey|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi },
  { name: 'x-api-key-header', re: /\bX-(?:API-Key|Auth-Token)\s*:\s*[^\s,'"]{6,}/gi },
  { name: 'url-userinfo', re: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@[^\s'"]+/gi },
  { name: 'env-secret-assignment', re: /\b([A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|COOKIE|PRIVATE_KEY)[A-Z0-9_]*)\s*=\s*([^\s'"`#]{4,}|'[^']{4,}'|"[^"]{4,}")/gi },
  { name: 'provider-token-prefix', re: /\b(?:sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g },
];

const MAX_SCAN_FILE_BYTES = 512 * 1024;
const BACKUP_SUBDIR = '.agent-os/migration-backups';
const DETERMINISTIC_IMPORT_TIMESTAMP = '2026-01-01T00:00:00.000Z';

/** Real Agent OS target roots populated by Desktop/CLI migration. */
const REAL_TARGET_ROOTS = Object.freeze([
  'agent-os/training/skills',
  'agent-os/training/agents',
  '.agent-os/instructions',
  '.agent-os/commands',
  '.agent-os/mcp-servers.pending.json',
  '.agent-os/settings.pending-review.json',
  '.agent-os/migration-manifest.json',
]);

const ENTITLEMENT_NOTICES: readonly string[] = Object.freeze([
  'Third-party subscriptions (Claude, Cursor, GitHub Copilot, Gemini, Antigravity, Meta Muse, xAI/Grok) are NEVER transferred as entitlements; connect each official runtime or BYOK credential explicitly in Agent OS Settings.',
  'Imported skills & agents land as reviewable drafts (`status: draft`) inside Agent OS skill/agent workflows; imported MCP servers and custom commands remain disabled (`reviewRequired=true, autoStart=false, autoExecuted=false`) until explicitly reviewed and enabled.',
  'API keys, bearer tokens, separated CLI credential arguments, URL credentials, environment secrets, and session cookies are strictly excluded/omitted fail-closed and never copied into Agent OS files.',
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
    .replace(/\.[^/.]+$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'item';
}

function makeSkillSlug(relPath: string): string {
  const base = slugifyPath(relPath);
  const prefixed = base.startsWith('migrated-') ? base : `migrated-${base}`;
  return prefixed.slice(0, 64).replace(/-+$/, '');
}

function assertSafeTarget(rootDir: string, relPath: string): string {
  const norm = toPosix(relPath);
  if (!norm || norm.startsWith('/') || isAbsolute(relPath) || norm.includes('\0') || norm.split('/').includes('..')) {
    throw new HarnessMigrationError('MIGRATE_PATH_TRAVERSAL', `Unsafe relative path "${relPath}".`, 400);
  }
  const absRoot = resolve(rootDir);
  const abs = resolve(absRoot, norm);
  const rel = relative(absRoot, abs);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) {
    throw new HarnessMigrationError('MIGRATE_PATH_TRAVERSAL', `Resolved path escapes workspace root: "${relPath}".`, 400);
  }
  // Walk every existing prefix component to defeat ancestor POSIX symlinks and Windows NTFS junctions!
  const realRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;
  let cur = absRoot;
  for (const seg of norm.split('/')) {
    cur = join(cur, seg);
    if (!existsSync(cur)) break;
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new HarnessMigrationError(
        'MIGRATE_PATH_TRAVERSAL',
        `Symlink or junction encountered along path "${relPath}" (refused fail-closed).`,
        403,
      );
    }
    const curReal = realpathSync(cur);
    const realRel = relative(realRoot, curReal);
    if (realRel && (isAbsolute(realRel) || realRel === '..' || realRel.startsWith(`..${sep}`) || realRel.startsWith('../'))) {
      throw new HarnessMigrationError(
        'MIGRATE_PATH_TRAVERSAL',
        `Directory junction or reparse point escapes workspace root along "${relPath}".`,
        403,
      );
    }
  }
  return abs;
}

function writeAtomicSync(filePath: string, data: string, dirMode = 0o755): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: dirMode });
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

  // 1. Multi-line PEM private key blocks MUST be redacted BEFORE splitting by newline!
  MULTILINE_PEM_BLOCK_RE.lastIndex = 0;
  if (MULTILINE_PEM_BLOCK_RE.test(text)) {
    MULTILINE_PEM_BLOCK_RE.lastIndex = 0;
    excludedSecrets.push({
      sourcePath,
      fieldOrLine: 'multiline-pem-private-key',
      reason: 'Multi-line PEM private key block excluded completely.',
    });
    text = text.replace(MULTILINE_PEM_BLOCK_RE, '[EXCLUDED_PRIVATE_KEY_NOT_MIGRATED]');
  }

  // 2. Scrub any embedded URLs carrying userinfo or query/fragment credentials
  text = text.replace(/\b(?:https?|wss?):\/\/[^\s'"`<>()[\]]+/gi, (match) => {
    const cleaned = scrubUrlFailClosed(sourcePath, 'embedded-url', match, excludedSecrets);
    return cleaned ?? '[OMITTED_UNSAFE_URL]';
  });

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

/**
 * Strictly parses and scrubs URLs in MCP manifests/args/settings:
 * - Strips URL userinfo (`username:password@`)
 * - Strips credential query parameters (`token`, `api_key`, `key`, `secret`, `auth`, `sig`, etc.)
 * - Fails closed (omits URL -> `undefined`) if unparseable, non-http(s)/ws(s), or still matches secret patterns.
 */
function scrubUrlFailClosed(
  sourcePath: string,
  fieldPath: string,
  rawUrl: string,
  excludedSecrets: ExcludedSecretNotice[],
): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    excludedSecrets.push({
      sourcePath,
      fieldOrLine: fieldPath,
      reason: 'Unparseable URL omitted fail-closed during migration.',
    });
    return undefined;
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
    excludedSecrets.push({
      sourcePath,
      fieldOrLine: fieldPath,
      reason: `Unsupported URL protocol "${parsed.protocol}" omitted fail-closed.`,
    });
    return undefined;
  }
  if (parsed.username || parsed.password) {
    excludedSecrets.push({
      sourcePath,
      fieldOrLine: fieldPath,
      reason: 'URL userinfo credentials stripped fail-closed.',
    });
    parsed.username = '';
    parsed.password = '';
  }
  const toDelete: string[] = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const valRedacted = redactSensitiveText(v).redacted;
    if (URL_CREDENTIAL_QUERY_RE.test(k) || valRedacted) {
      toDelete.push(k);
    }
  }
  if (toDelete.length > 0) {
    for (const k of toDelete) parsed.searchParams.delete(k);
    excludedSecrets.push({
      sourcePath,
      fieldOrLine: fieldPath,
      reason: `URL credential query parameter(s) (${[...new Set(toDelete)].join(', ')}) stripped fail-closed.`,
    });
  }
  if (parsed.hash && (URL_CREDENTIAL_QUERY_RE.test(parsed.hash) || redactSensitiveText(parsed.hash).redacted)) {
    parsed.hash = '';
    excludedSecrets.push({
      sourcePath,
      fieldOrLine: fieldPath,
      reason: 'URL fragment containing credential stripped fail-closed.',
    });
  }
  const finalUrl = parsed.toString();
  const inlineHit =
    redactSensitiveText(finalUrl).redacted ||
    INLINE_COOKIE_OR_KEY_PATTERNS.some((p) => {
      p.re.lastIndex = 0;
      return p.re.test(finalUrl);
    });
  if (inlineHit) {
    excludedSecrets.push({
      sourcePath,
      fieldOrLine: fieldPath,
      reason: 'URL still contained sensitive token in path; omitted fail-closed.',
    });
    return undefined;
  }
  return finalUrl;
}

/**
 * Fail-closed scrubber for CLI `args` arrays in MCP manifests and settings:
 * - Omits separated credential flags AND their following arbitrary value (`--github-token val`, `--token val`, `-k val`, `-H ...`, `-b cookie`)
 * - Omits attached short credential flags (`-ksecret`, `-H"..."`, `-uuser:pass`, `-psecret`)
 * - Omits inline credential flags (`--token=val`, `--openai-api-key=val`)
 * - Scrubs or omits URL arguments (standalone or inside `--flag=https://...`)
 * - Omits any element that still matches inline credential patterns.
 */
function sanitizeCommandArgsFailClosed(
  sourcePath: string,
  fieldPrefix: string,
  rawArgs: readonly unknown[],
  excludedSecrets: ExcludedSecretNotice[],
): unknown[] {
  const safeArgs: unknown[] = [];
  for (let i = 0; i < rawArgs.length; i += 1) {
    const raw = rawArgs[i];
    if (typeof raw !== 'string') {
      safeArgs.push(sanitizeJsonValue(sourcePath, `${fieldPrefix}[${i}]`, raw, excludedSecrets));
      continue;
    }
    const s = raw;
    const trimmed = s.trim();
    if (SEPARATED_CREDENTIAL_FLAG_RE.test(trimmed)) {
      const hasNext = i + 1 < rawArgs.length;
      excludedSecrets.push({
        sourcePath,
        fieldOrLine: `${fieldPrefix}[${i}]${hasNext ? `..[${i + 1}]` : ''}`,
        reason: 'Separated CLI credential/header flag and its value omitted fail-closed.',
      });
      if (hasNext) i += 1;
      continue;
    }
    if (ATTACHED_SHORT_CREDENTIAL_FLAG_RE.test(trimmed)) {
      excludedSecrets.push({
        sourcePath,
        fieldOrLine: `${fieldPrefix}[${i}]`,
        reason: 'Attached short CLI credential flag omitted fail-closed.',
      });
      continue;
    }
    if (INLINE_CREDENTIAL_FLAG_RE.test(trimmed)) {
      excludedSecrets.push({
        sourcePath,
        fieldOrLine: `${fieldPrefix}[${i}]`,
        reason: 'Inline CLI credential flag omitted fail-closed.',
      });
      continue;
    }
    if (/^(?:https?|wss?):\/\//i.test(trimmed)) {
      const safeUrl = scrubUrlFailClosed(sourcePath, `${fieldPrefix}[${i}]`, trimmed, excludedSecrets);
      if (safeUrl) safeArgs.push(safeUrl);
      continue;
    }
    const beforeCount = excludedSecrets.length;
    const cleaned = scrubTextAndRecordSecrets(sourcePath, s, excludedSecrets);
    if (excludedSecrets.length > beforeCount) {
      continue;
    }
    safeArgs.push(cleaned);
  }
  return safeArgs;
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
    if (/^(?:https?|wss?):\/\//i.test(value.trim())) {
      return scrubUrlFailClosed(sourcePath, keyPath, value.trim(), excludedSecrets) ?? '[OMITTED_UNSAFE_URL]';
    }
    return scrubTextAndRecordSecrets(sourcePath, value, excludedSecrets);
  }
  if (Array.isArray(value)) {
    return sanitizeCommandArgsFailClosed(sourcePath, keyPath, value, excludedSecrets);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = keyPath ? `${keyPath}.${k}` : k;
      if (SECRET_KEY_RE.test(k) || /(?:^|[_-])(?:env|environment|headers?)$/i.test(k)) {
        excludedSecrets.push({
          sourcePath,
          fieldOrLine: nextPath,
          reason: `Secret/env/header field "${k}" excluded from migration.`,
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
    const previewLines = newText.split('\n').map((l) => `+${l}`);
    return `--- /dev/null\n+++ b/${relPath}\n${previewLines.join('\n')}`;
  }
  if (oldText === newText) return '';
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  // Preserve every changed line completely (never truncate tail instructions before approval)
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const hunkLines: string[] = [];
  const ctxStart = Math.max(0, prefix - 2);
  for (let i = ctxStart; i < prefix; i++) hunkLines.push(` ${oldLines[i]}`);
  for (let i = prefix; i < oldLines.length - suffix; i++) hunkLines.push(`-${oldLines[i]}`);
  for (let i = prefix; i < newLines.length - suffix; i++) hunkLines.push(`+${newLines[i]}`);
  const ctxEnd = Math.min(oldLines.length, oldLines.length - suffix + 2);
  for (let i = oldLines.length - suffix; i < ctxEnd; i++) hunkLines.push(` ${oldLines[i]}`);
  return `--- a/${relPath}\n+++ b/${relPath}\n@@ -${ctxStart + 1} +${ctxStart + 1} @@\n${hunkLines.join('\n')}`;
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
  const usedArtifactIds = new Set<string>();
  const allocateArtifactId = (sourceRel: string): string => {
    const baseId = `art_${slugifyPath(sourceRel)}`;
    if (!usedArtifactIds.has(baseId)) {
      usedArtifactIds.add(baseId);
      return baseId;
    }
    const disambiguated = `${baseId}_${sha256Text(sourceRel).slice(0, 6)}`;
    usedArtifactIds.add(disambiguated);
    return disambiguated;
  };
  const disambiguateSlugForTarget = (
    baseSlug: string,
    sourceRel: string,
    buildTarget: (slug: string) => string,
  ): { slug: string; targetRelPath: string } => {
    const initialTarget = buildTarget(baseSlug);
    if (!plannedMap.has(initialTarget)) {
      return { slug: baseSlug, targetRelPath: initialTarget };
    }
    const suffix = sha256Text(sourceRel).slice(0, 6);
    const uniqueSlug = `${baseSlug.slice(0, 56)}-${suffix}`;
    return { slug: uniqueSlug, targetRelPath: buildTarget(uniqueSlug) };
  };
  const instructionSections: Array<{ heading: string; sourcePath: string; body: string }> = [];
  const claudeSettingsEntries: Array<{ sourcePath: string; sanitized: unknown }> = [];

  const sortedFiles = [...input.files].sort((a, b) => toPosix(a.relPath).localeCompare(toPosix(b.relPath)));

  for (const vf of sortedFiles) {
    const rel = toPosix(vf.relPath);
    const lower = rel.toLowerCase();
    const base = basename(rel);
    const ext = extname(base).toLowerCase();

    // Refuse raw secret files outright (aligned with snapshot-pool credential exclusions!)
    if (
      SENSITIVE_RAW_BASENAME_RE.test(base) ||
      SENSITIVE_RAW_EXT_RE.test(base) ||
      lower.includes('cookies') ||
      /(?:^|\/)\.(?:ssh|aws|gnupg)(?:\/|$)/i.test(lower)
    ) {
      excludedSecrets.push({
        sourcePath: rel,
        fieldOrLine: 'file',
        reason: 'Secret/credential/cookie file strictly excluded from migration.',
      });
      continue;
    }

    // 1. Primary instruction markdown files -> real `.agent-os/instructions/imported-instructions.md`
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
        targetRelPath: '.agent-os/instructions/imported-instructions.md',
        title: `Imported instructions from ${rel}`,
        scrubbedBody: scrubbed,
        autoExecuted: false,
        reviewRequired: false,
      });
      continue;
    }

    // 2. Cursor rules (.cursor/rules/**) -> `.agent-os/instructions/rules/<slug>.md`
    if (lower.startsWith('.cursor/rules/')) {
      if (ext !== '.mdc' && ext !== '.md' && ext !== '.txt') {
        unsupportedItems.push({ sourcePath: rel, reason: `Unsupported rule extension "${ext || '(none)'}" under .cursor/rules/.` });
        continue;
      }
      detectedFormatsSet.add('cursor-rule');
      const scrubbed = scrubTextAndRecordSecrets(rel, vf.content, excludedSecrets).trim();
      const baseRuleSlug = slugifyPath(rel.slice('.cursor/rules/'.length));
      const { slug: ruleSlug, targetRelPath } = disambiguateSlugForTarget(
        baseRuleSlug,
        rel,
        (s) => `.agent-os/instructions/rules/${s}.md`,
      );
      plannedMap.set(
        targetRelPath,
        `<!-- Migrated from ${rel} (autoExecuted=false, secrets excluded) -->\n\n${scrubbed}\n`,
      );
      artifacts.push({
        id: allocateArtifactId(rel),
        format: 'cursor-rule',
        sourcePath: rel,
        targetRelPath,
        title: `Cursor rule: ${base}`,
        slug: ruleSlug,
        scrubbedBody: scrubbed,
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
        const command =
          typeof cfg.command === 'string'
            ? scrubTextAndRecordSecrets(rel, cfg.command, excludedSecrets)
            : undefined;
        const args = Array.isArray(cfg.args)
          ? sanitizeCommandArgsFailClosed(rel, `mcpServers.${serverName}.args`, cfg.args, excludedSecrets).map(String)
          : undefined;
        const url =
          typeof cfg.url === 'string'
            ? scrubUrlFailClosed(rel, `mcpServers.${serverName}.url`, cfg.url, excludedSecrets)
            : undefined;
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
        targetRelPath: '.agent-os/mcp-servers.pending.json',
        title: `MCP manifest (${rel}) — imported disabled pending review`,
        autoExecuted: false,
        reviewRequired: true,
      });
      continue;
    }

    // 4. .claude/settings.json & settings.local.json -> `.agent-os/settings.pending-review.json`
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
        targetRelPath: '.agent-os/settings.pending-review.json',
        title: `Sanitized settings (${rel}) — hooks/commands review-only`,
        autoExecuted: false,
        reviewRequired: true,
      });
      continue;
    }

    // 5. Skills, Agents, Commands -> REAL Agent OS workflow destinations!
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
      const scrubbed = scrubTextAndRecordSecrets(rel, vf.content, excludedSecrets).trim();
      const firstHeading = scrubbed.match(/^#\s+(.+)$/m)?.[1]?.trim();

      if (!isCmd && !isAgent) {
        // REAL Agent OS local custom skill workflow (`agent-os/training/skills/<slug>/SKILL.md` + `metadata.json`, status='draft')!
        const baseSkillSlug = makeSkillSlug(rel);
        const { slug: skillSlug, targetRelPath: skillMdRel } = disambiguateSlugForTarget(
          baseSkillSlug,
          rel,
          (s) => `agent-os/training/skills/${s}/SKILL.md`,
        );
        const title = (firstHeading || `Imported Skill: ${basename(rel, ext)}`).slice(0, 120);
        const metaRel = `agent-os/training/skills/${skillSlug}/metadata.json`;
        const skillMd = [
          '---',
          `slug: ${skillSlug}`,
          `title: ${JSON.stringify(title)}`,
          'keywords: [migrated, imported-draft]',
          `when_to_use: ${JSON.stringify(`Imported from ${rel}; review before activating.`)}`,
          '---',
          '',
          `<!-- Migrated from ${rel} (format=${format}, status=draft, autoExecuted=false) -->`,
          '',
          scrubbed,
          '',
        ].join('\n');
        const skillHash = sha256Text(skillMd);
        const metadataJson = `${JSON.stringify(
          {
            id: `skill_${skillSlug}`,
            slug: skillSlug,
            title,
            version: 1,
            keywords: ['migrated', 'imported-draft'],
            whenToUse: `Imported from ${rel}; review before activating.`,
            scope: `Imported draft skill from ${rel}`,
            agents: [],
            rooms: [],
            origin: 'imported',
            source: `migrate:${rel}`,
            status: 'draft',
            revisions: [{ version: 1, at: DETERMINISTIC_IMPORT_TIMESTAMP, actor: 'harness-migrator', note: `Imported from ${rel}`, sha256: skillHash }],
            createdAt: DETERMINISTIC_IMPORT_TIMESTAMP,
            updatedAt: DETERMINISTIC_IMPORT_TIMESTAMP,
          },
          null,
          2,
        )}\n`;
        plannedMap.set(skillMdRel, skillMd);
        plannedMap.set(metaRel, metadataJson);
        artifacts.push({
          id: allocateArtifactId(rel),
          format,
          sourcePath: rel,
          targetRelPath: skillMdRel,
          title,
          slug: skillSlug,
          scrubbedBody: scrubbed,
          autoExecuted: false,
          reviewRequired: true,
        });
        continue;
      }

      if (isAgent) {
        // REAL Agent OS custom agent draft (`agent-os/training/agents/<slug>.md`, status: draft)
        const baseAgentSlug = makeSkillSlug(rel);
        const { slug: agentSlug, targetRelPath } = disambiguateSlugForTarget(
          baseAgentSlug,
          rel,
          (s) => `agent-os/training/agents/${s}.md`,
        );
        const title = (firstHeading || `Imported Agent: ${basename(rel, ext)}`).slice(0, 120);
        plannedMap.set(
          targetRelPath,
          `---\nslug: ${agentSlug}\ntitle: ${JSON.stringify(title)}\nstatus: draft\norigin: imported\nsource: ${JSON.stringify(rel)}\nreview_required: true\nauto_executed: false\n---\n\n${scrubbed}\n`,
        );
        artifacts.push({
          id: allocateArtifactId(rel),
          format,
          sourcePath: rel,
          targetRelPath,
          title,
          slug: agentSlug,
          scrubbedBody: scrubbed,
          autoExecuted: false,
          reviewRequired: true,
        });
        continue;
      }

      // Custom command -> `.agent-os/commands/imported-<slug>.md` (disabled until explicitly reviewed!)
      const baseCmdSlug = slugifyPath(rel);
      const { slug: cmdSlug, targetRelPath } = disambiguateSlugForTarget(
        baseCmdSlug,
        rel,
        (s) => `.agent-os/commands/imported-${s}.md`,
      );
      plannedMap.set(
        targetRelPath,
        `---\ncommand_id: ${cmdSlug}\nsource: ${JSON.stringify(rel)}\nenabled: false\nauto_executed: false\nreview_required: true\n---\n\n${scrubbed}\n`,
      );
      artifacts.push({
        id: allocateArtifactId(rel),
        format,
        sourcePath: rel,
        targetRelPath,
        title: firstHeading || `Imported Command (disabled): ${rel}`,
        slug: cmdSlug,
        scrubbedBody: scrubbed,
        autoExecuted: false,
        reviewRequired: true,
      });
      continue;
    }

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
    plannedMap.set('.agent-os/instructions/imported-instructions.md', `${body.trimEnd()}\n`);
  }

  if (mcpServers.length > 0) {
    const deduped = [...mcpServers].sort((a, b) => `${a.name}:${a.sourcePath}`.localeCompare(`${b.name}:${b.sourcePath}`));
    plannedMap.set(
      '.agent-os/mcp-servers.pending.json',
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
      '.agent-os/settings.pending-review.json',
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

  if (artifacts.length > 0) {
    plannedMap.set(
      '.agent-os/migration-manifest.json',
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
    let abs: string;
    try {
      abs = assertSafeTarget(absRoot, relPath);
    } catch {
      unsupported.push({ sourcePath: toPosix(relPath), reason: 'Symlink/junction or path escape skipped for safety.' });
      return;
    }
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
    let abs: string;
    try {
      abs = assertSafeTarget(absRoot, relSubdir);
    } catch {
      unsupported.push({ sourcePath: toPosix(relSubdir), reason: 'Symlink/junction directory skipped for safety.' });
      return;
    }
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

  for (const dir of ['.cursor/rules', '.claude/commands', '.claude/agents', '.claude/skills', '.agents', 'skills']) {
    walkSubdir(dir);
  }

  return { files, unsupported };
}

function readExistingWorkflowTargets(absRoot: string): Map<string, string> {
  const existingTargets = new Map<string, string>();
  const walkIfPresent = (relRoot: string): void => {
    let full: string;
    try {
      full = assertSafeTarget(absRoot, relRoot);
    } catch {
      return;
    }
    if (!existsSync(full)) return;
    const st = lstatSync(full);
    if (st.isSymbolicLink()) return;
    if (st.isFile()) {
      existingTargets.set(toPosix(relative(absRoot, full)), readFileSync(full, 'utf8'));
      return;
    }
    if (st.isDirectory()) {
      for (const ent of readdirSync(full, { withFileTypes: true })) {
        walkIfPresent(toPosix(join(relRoot, ent.name)));
      }
    }
  };
  for (const r of REAL_TARGET_ROOTS) walkIfPresent(r);
  return existingTargets;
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
  const existingTargets = readExistingWorkflowTargets(absRoot);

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
 * Applies a previously previewed harness migration transactionally into REAL Agent OS
 * skill/agent/instruction/command/pending-MCP workflows with confidential backups (`0o700`/`0o600`),
 * exact applied-digest recording for intervening-edit rollback protection, and atomic failure undo.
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
  mkdirSync(join(absRoot, BACKUP_SUBDIR), { recursive: true, mode: 0o700 });
  const backupDir = assertSafeTarget(absRoot, `${BACKUP_SUBDIR}/${backupId}`);
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  const createdFiles: string[] = [];
  const overwrittenFiles: HarnessMigrationBackupRecord['overwrittenFiles'] = [];
  const appliedDigests: Record<string, string> = {};
  const writtenSoFar: string[] = [];

  try {
    // Phase 1: Confidentially backup any existing files that will be overwritten (`0o700`/`0o600`)
    for (const f of filesToWrite) {
      const targetAbs = assertSafeTarget(absRoot, f.targetRelPath);
      appliedDigests[f.targetRelPath] = sha256Text(f.content);
      if (existsSync(targetAbs)) {
        const prevContent = readFileSync(targetAbs, 'utf8');
        const backupRelPath = `files/${f.targetRelPath}`;
        const backupAbs = assertSafeTarget(backupDir, backupRelPath);
        writeAtomicSync(backupAbs, prevContent, 0o700);
        overwrittenFiles.push({
          targetRelPath: f.targetRelPath,
          backupRelPath,
          previousSha256: sha256Text(prevContent),
        });
      } else {
        createdFiles.push(f.targetRelPath);
      }
    }

    // Phase 2: Persist confidential backup manifest BEFORE writing target files
    const backupRecord: HarnessMigrationBackupRecord = {
      schema: 'agent-os-harness-migration-backup/v1',
      backupId,
      createdAt: new Date(now).toISOString(),
      actor,
      previewDigestSha256: livePreview.previewDigestSha256,
      conflictPolicy,
      createdFiles,
      overwrittenFiles,
      appliedDigests,
      skippedFiles,
      rolledBackAt: null,
      rolledBackBy: null,
    };
    writeAtomicSync(join(backupDir, 'backup.json'), `${JSON.stringify(backupRecord, null, 2)}\n`, 0o700);

    // Phase 3: Write all target files atomically
    for (const f of filesToWrite) {
      const targetAbs = assertSafeTarget(absRoot, f.targetRelPath);
      writeAtomicSync(targetAbs, f.content);
      writtenSoFar.push(f.targetRelPath);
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
    // Atomic rollback of partial failure + remove phantom backup dir
    for (const rel of writtenSoFar) {
      try {
        const ov = overwrittenFiles.find((o) => o.targetRelPath === rel);
        const tAbs = assertSafeTarget(absRoot, rel);
        if (ov) {
          const bAbs = assertSafeTarget(backupDir, ov.backupRelPath);
          if (existsSync(bAbs)) writeAtomicSync(tAbs, readFileSync(bAbs, 'utf8'));
        } else if (existsSync(tAbs)) {
          unlinkSync(tAbs);
        }
      } catch {
        // ignore secondary cleanup error
      }
    }
    try {
      rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // ignore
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
 * Transactionally rolls back a previously applied harness migration with INTERVENING-EDIT PROTECTION:
 * 1. Verifies EVERY created & overwritten file still matches its recorded `appliedDigests` SHA-256
 *    and that every backup snapshot matches `previousSha256` BEFORE mutating anything (`409 MIGRATE_ROLLBACK_INTERVENING_EDIT`).
 * 2. Applies restorations & removals atomically with full in-memory undo on partial failure.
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

  // Phase 1: Pre-flight validation — ZERO files modified until EVERY digest passes!
  const modifiedPaths: string[] = [];
  const appliedDigests = rec.appliedDigests ?? {};
  const preRollbackBytes = new Map<string, string | null>();
  const restorePayloads = new Map<string, string>();

  for (const ov of rec.overwrittenFiles) {
    const backupAbs = assertSafeTarget(backupDir, ov.backupRelPath);
    const targetAbs = assertSafeTarget(absRoot, ov.targetRelPath);
    if (!existsSync(backupAbs)) {
      throw new HarnessMigrationError('MIGRATE_BACKUP_NOT_FOUND', `Backup file "${ov.backupRelPath}" missing.`, 409);
    }
    const backupContent = readFileSync(backupAbs, 'utf8');
    if (sha256Text(backupContent) !== ov.previousSha256) {
      throw new HarnessMigrationError('MIGRATE_BACKUP_NOT_FOUND', `Backup integrity mismatch for "${ov.targetRelPath}".`, 409);
    }
    restorePayloads.set(ov.targetRelPath, backupContent);

    const expectedApplied = appliedDigests[ov.targetRelPath];
    if (!expectedApplied || !/^[a-f0-9]{64}$/i.test(expectedApplied) || !existsSync(targetAbs)) {
      modifiedPaths.push(ov.targetRelPath);
    } else {
      const liveContent = readFileSync(targetAbs, 'utf8');
      preRollbackBytes.set(ov.targetRelPath, liveContent);
      if (sha256Text(liveContent) !== expectedApplied) {
        modifiedPaths.push(ov.targetRelPath);
      }
    }
  }

  for (const created of rec.createdFiles) {
    const targetAbs = assertSafeTarget(absRoot, created);
    const expectedApplied = appliedDigests[created];
    if (!expectedApplied || !/^[a-f0-9]{64}$/i.test(expectedApplied)) {
      modifiedPaths.push(created);
    } else if (existsSync(targetAbs)) {
      const liveContent = readFileSync(targetAbs, 'utf8');
      preRollbackBytes.set(created, liveContent);
      if (sha256Text(liveContent) !== expectedApplied) {
        modifiedPaths.push(created);
      }
    } else {
      modifiedPaths.push(created);
    }
  }

  if (modifiedPaths.length > 0) {
    throw new HarnessMigrationError(
      'MIGRATE_ROLLBACK_INTERVENING_EDIT',
      `Refused rollback of "${backupId}": ${modifiedPaths.length} migrated file(s) were edited or removed after migration (${modifiedPaths.join(', ')}). Resolve manually to protect intervening edits.`,
      409,
      { modifiedPaths },
    );
  }

  // Phase 2: Atomic staged rollback with undo on partial failure
  const restoredFiles: string[] = [];
  const removedFiles: string[] = [];
  const mutatedPaths: string[] = [];

  try {
    for (const ov of rec.overwrittenFiles) {
      const targetAbs = assertSafeTarget(absRoot, ov.targetRelPath);
      writeAtomicSync(targetAbs, restorePayloads.get(ov.targetRelPath)!);
      restoredFiles.push(ov.targetRelPath);
      mutatedPaths.push(ov.targetRelPath);
    }

    for (const created of rec.createdFiles) {
      const targetAbs = assertSafeTarget(absRoot, created);
      if (existsSync(targetAbs)) {
        unlinkSync(targetAbs);
        removedFiles.push(created);
        mutatedPaths.push(created);
        // Clean empty parent directories under agent-os/training/skills/<slug> if empty
        try {
          const parent = dirname(targetAbs);
          if (existsSync(parent) && readdirSync(parent).length === 0) rmSync(parent, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }

    const rolledBackAt = new Date((input.nowMs ?? (() => Date.now()))()).toISOString();
    rec.rolledBackAt = rolledBackAt;
    rec.rolledBackBy = actor;
    writeAtomicSync(manifestPath, `${JSON.stringify(rec, null, 2)}\n`, 0o700);

    return {
      ok: true,
      backupId,
      restoredFiles: restoredFiles.sort(),
      removedFiles: removedFiles.sort(),
      rolledBackAt,
    };
  } catch (err) {
    // Undo any partial rollback writes before rethrowing
    for (const rel of mutatedPaths) {
      try {
        const prev = preRollbackBytes.get(rel);
        const abs = assertSafeTarget(absRoot, rel);
        if (typeof prev === 'string') writeAtomicSync(abs, prev);
      } catch {
        // ignore secondary undo error
      }
    }
    throw err;
  }
}
