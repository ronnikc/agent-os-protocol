// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 49 / Sprint 49.0.3 (`P02`) — Reversible, Idempotent AOS-Managed `AGENTS.md`
 * & Repo Skill Sync with Precedence/Conflict Preview and Intervening-Edit-Protected Rollback.
 *
 * Guarantees:
 * 1. **Handwritten Instructions Byte-Preserved:** Only content inside explicit
 *    `<!-- agent-os:managed:start block="<id>" -->` ... `<!-- agent-os:managed:end -->`
 *    markers is ever written or updated. Everything outside those markers remains
 *    byte-identical across preview, apply, re-apply, and rollback.
 * 2. **Precedence & Conflict Preview First:** Discovers existing repo instruction files
 *    (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, `.github/copilot-instructions.md`)
 *    and discloses exact precedence, conflicts, secret refusals, and a SHA-256 `previewDigest`.
 * 3. **Idempotent Digest-Pinned Apply:** Re-applying identical managed entries is a clean
 *    no-op (`idempotentNoOp: true`, 0 file writes). Stale preview digests fail closed
 *    (`409 SYNC_PREVIEW_DRIFT`).
 * 4. **Intervening-Edit-Protected Rollback:** Rollback verifies every managed file's current
 *    SHA-256 against the recorded post-apply digest; if a user or tool edited the file in the
 *    meantime, rollback fails closed (`409 SYNC_ROLLBACK_INTERVENING_EDIT`) instead of
 *    clobbering handwritten changes.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { redactSensitiveText } from '@agent-os-protocol/protocol-core';

export const MANAGED_SYNC_SCHEMA = 'agent-os/managed-skill-sync/v1' as const;

export type ManagedSyncErrorCode =
  | 'SYNC_INVALID_INPUT'
  | 'SYNC_PATH_TRAVERSAL'
  | 'SYNC_SECRET_FORBIDDEN'
  | 'SYNC_MALFORMED_MARKERS'
  | 'SYNC_APPROVAL_REQUIRED'
  | 'SYNC_PREVIEW_DRIFT'
  | 'SYNC_BACKUP_NOT_FOUND'
  | 'SYNC_ALREADY_ROLLED_BACK'
  | 'SYNC_ROLLBACK_INTERVENING_EDIT';

export class ManagedSkillSyncError extends Error {
  public readonly status: number;
  public readonly code: ManagedSyncErrorCode;

  constructor(status: number, code: ManagedSyncErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ManagedSkillSyncError';
    this.status = status;
    this.code = code;
  }
}

export interface ManagedSkillSyncEntry {
  /** Stable slug (alphanumeric, hyphens, underscores). */
  slug: string;
  title: string;
  summary: string;
  /** Markdown instructions synced into `.agent-os/synced-skills/<slug>/SKILL.md`. */
  markdownBody: string;
}

export interface ManagedSyncInput {
  workspaceDir: string;
  /** Optional state dir for backups (defaults to `<workspaceDir>/.agent-os/sync-backups`). */
  backupRootDir?: string;
  /** Managed governance/workflow guidelines inserted inside the AOS block of `AGENTS.md`. */
  managedGuidelines: readonly string[];
  /** Optional managed repo skill entries synced under `.agent-os/synced-skills/<slug>/SKILL.md`. */
  skills?: readonly ManagedSkillSyncEntry[];
  /** Target instruction file relative to workspaceDir (defaults to `AGENTS.md`). */
  agentsRelPath?: string;
}

export interface PrecedenceNotice {
  rank: number;
  relativePath: string;
  exists: boolean;
  role: 'aos_managed_target' | 'vendor_instruction_file';
  note: string;
}

export interface SyncConflictNotice {
  relativePath: string;
  severity: 'warning' | 'blocking';
  code: string;
  message: string;
}

export interface ManagedSyncPlannedFile {
  relativePath: string;
  kind: 'added' | 'modified' | 'unchanged';
  existedBefore: boolean;
  existingSha256: string | null;
  plannedSha256: string;
  handwrittenPreservedBytes: number;
  managedBlockBytes: number;
  plannedContent: string;
}

export interface ManagedSyncPreview {
  schema: typeof MANAGED_SYNC_SCHEMA;
  workspaceDir: string;
  agentsRelPath: string;
  precedence: PrecedenceNotice[];
  conflicts: SyncConflictNotice[];
  plannedFiles: ManagedSyncPlannedFile[];
  changesCount: number;
  idempotentNoOp: boolean;
  handwrittenPreservedBytes: number;
  previewDigest: string;
}

export interface ManagedSyncApplyResult {
  ok: true;
  schema: typeof MANAGED_SYNC_SCHEMA;
  workspaceDir: string;
  previewDigest: string;
  idempotentNoOp: boolean;
  backupId: string | null;
  writtenFiles: string[];
  unchangedFiles: string[];
  handwrittenPreservedBytes: number;
}

export interface ManagedSyncRollbackResult {
  ok: true;
  backupId: string;
  restoredFiles: string[];
  removedFiles: string[];
  rolledBackAt: string;
}

interface SyncBackupManifest {
  schema: typeof MANAGED_SYNC_SCHEMA;
  backupId: string;
  workspaceDir: string;
  previewDigest: string;
  createdAt: string;
  actor: string;
  rolledBackAt: string | null;
  entries: Array<{
    relativePath: string;
    existedBefore: boolean;
    beforeSha256: string | null;
    beforeContent: string | null;
    writtenSha256: string;
  }>;
}

const START_MARKER = '<!-- agent-os:managed:start block="instructions" -->';
const END_MARKER = '<!-- agent-os:managed:end -->';

const PRECEDENCE_FILES: Array<{ rel: string; note: string }> = [
  { rel: 'AGENTS.md', note: 'Primary cross-agent instructions (AOS updates only the bounded managed block).' },
  { rel: 'CLAUDE.md', note: 'Claude Code workspace instructions (read-only; never modified by AOS sync).' },
  { rel: 'GEMINI.md', note: 'Gemini CLI workspace instructions (read-only; never modified by AOS sync).' },
  { rel: '.cursorrules', note: 'Cursor workspace rules (read-only; never modified by AOS sync).' },
  { rel: '.github/copilot-instructions.md', note: 'GitHub Copilot workspace instructions (read-only; never modified by AOS sync).' },
];

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function unsafePath(): never {
  throw new ManagedSkillSyncError(403, 'SYNC_PATH_TRAVERSAL', 'Expected a regular managed file in a trusted directory.');
}

const invalidSlug = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i;

function checkComponents(root: string, parts: string[]): string {
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    // lstat also catches dangling links and directory junctions.
    const st = lstatSync(current, { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || (index === parts.length - 1
      ? !st.isFile() || st.nlink !== 1
      : !st.isDirectory()))) unsafePath();
  }
  return current;
}

function assertSafeRelativePath(workspaceDir: string, relPath: string): string {
  const skill = /^\.agent-os\/synced-skills\/([a-z0-9][a-z0-9_-]{0,63})\/SKILL\.md$/.exec(relPath);
  if (relPath !== 'AGENTS.md' && (!skill || invalidSlug.test(skill[1]!))) unsafePath();
  return checkComponents(workspaceDir, relPath.split('/'));
}

function readManaged(path: string): string {
  const bytes = readFileSync(path);
  const content = bytes.toString('utf8');
  if (!Buffer.from(content).equals(bytes) || content.includes('\0')) {
    throw new ManagedSkillSyncError(400, 'SYNC_INVALID_INPUT', 'Managed files must be UTF-8 text.');
  }
  return content;
}

function atomicWriteFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.aos-tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  const fd = openSync(tmpPath, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* keep original error */ }
    throw err;
  }
}

function assertNoSecretsInManagedInput(label: string, text: string): void {
  if (typeof text !== 'string' || /agent-os:managed:|\x00/i.test(text)) {
    throw new ManagedSkillSyncError(400, 'SYNC_INVALID_INPUT', 'Invalid managed content or embedded marker.');
  }
  const check = redactSensitiveText(text);
  if (check.redacted) {
    throw new ManagedSkillSyncError(
      400,
      'SYNC_SECRET_FORBIDDEN',
      `Refusing to sync secret material (${check.categories.join(', ')}) in ${label}.`,
    );
  }
}

function renderManagedBlock(guidelines: readonly string[], skills: readonly ManagedSkillSyncEntry[]): string {
  const lines: string[] = [
    START_MARKER,
    '## Agent OS Protocol — Managed Governance & Skills',
    '',
    '> This bounded section is managed by Agent OS Protocol (`agent-os migrate --sync-preview`).',
    '> Handwritten instructions outside these markers are never altered.',
    '',
  ];
  if (guidelines.length > 0) {
    lines.push('### Managed Guidelines');
    for (const g of guidelines) {
      lines.push(`- ${g.trim()}`);
    }
    lines.push('');
  }
  if (skills.length > 0) {
    lines.push('### Synced Skills');
    for (const s of skills) {
      lines.push(`- \`${s.slug}\` — ${s.title.trim()}: ${s.summary.trim()} (\`.agent-os/synced-skills/${s.slug}/SKILL.md\`)`);
    }
    lines.push('');
  }
  lines.push(END_MARKER);
  return lines.join('\n');
}

function mergeManagedBlockIntoAgentsFile(
  existingContent: string | null,
  managedBlock: string,
): { merged: string; handwrittenPreservedBytes: number } {
  if (existingContent === null) {
    return {
      merged: `${managedBlock}\n`,
      handwrittenPreservedBytes: 0,
    };
  }

  const startIdx = existingContent.indexOf(START_MARKER);
  const endIdx = existingContent.indexOf(END_MARKER);

  const markerCount = existingContent.match(/<!--\s*agent-os:managed:/gi)?.length ?? 0;
  if (markerCount !== (startIdx < 0 ? 0 : 2) || (startIdx >= 0 && (
    !/(?:^|\n)$/.test(existingContent.slice(0, startIdx)) ||
    !/^(?:\r?\n|$)/.test(existingContent.slice(endIdx + END_MARKER.length))
  ))) {
    throw new ManagedSkillSyncError(409, 'SYNC_MALFORMED_MARKERS', 'Ambiguous managed markers.');
  }
  if ((startIdx !== -1 && endIdx === -1) || (startIdx === -1 && endIdx !== -1) || (startIdx !== -1 && endIdx < startIdx)) {
    throw new ManagedSkillSyncError(
      409,
      'SYNC_MALFORMED_MARKERS',
      'Existing AGENTS.md contains unbalanced or malformed Agent OS managed markers. Repair markers before syncing.',
    );
  }
  if (startIdx !== -1 && existingContent.indexOf(START_MARKER, startIdx + START_MARKER.length) !== -1) {
    throw new ManagedSkillSyncError(
      409,
      'SYNC_MALFORMED_MARKERS',
      'Existing AGENTS.md contains duplicate Agent OS managed start markers.',
    );
  }

  if (startIdx !== -1 && endIdx !== -1) {
    const before = existingContent.slice(0, startIdx);
    const after = existingContent.slice(endIdx + END_MARKER.length);
    if (existingContent.includes('\r\n')) managedBlock = managedBlock.replace(/\r?\n/g, '\r\n');
    const merged = `${before}${managedBlock}${after}`;
    return {
      merged,
      handwrittenPreservedBytes: Buffer.byteLength(before, 'utf8') + Buffer.byteLength(after, 'utf8'),
    };
  }

  // No existing managed block: preserve 100% of existing handwritten bytes verbatim at top, append managed block cleanly
  const nl = existingContent.includes('\r\n') ? '\r\n' : '\n';
  const sepPrefix = existingContent.length === 0 ? '' : existingContent.endsWith(nl) ? nl : `${nl}${nl}`;
  const blockWithNl = nl === '\r\n' ? managedBlock.replace(/\n/g, '\r\n') : managedBlock;
  const merged = `${existingContent}${sepPrefix}${blockWithNl}${nl}`;
  return {
    merged,
    handwrittenPreservedBytes: Buffer.byteLength(existingContent, 'utf8'),
  };
}

/**
 * Generates a read-only preview of AOS-managed `AGENTS.md` and repo skill sync,
 * disclosing instruction precedence, conflicts, exact handwritten bytes preserved,
 * and SHA-256 `previewDigest`. Makes zero filesystem mutations.
 */
export function previewManagedSkillSync(input: ManagedSyncInput): ManagedSyncPreview {
  const wsDir = existsSync(input.workspaceDir) ? realpathSync(input.workspaceDir) : '';
  if (!wsDir || !lstatSync(wsDir).isDirectory()) {
    throw new ManagedSkillSyncError(400, 'SYNC_INVALID_INPUT', `Workspace directory does not exist: "${wsDir}".`);
  }
  const agentsRelPath = (input.agentsRelPath ?? 'AGENTS.md').trim().replace(/\\/g, '/');
  const agentsAbsPath = assertSafeRelativePath(wsDir, agentsRelPath);

  const guidelines = (input.managedGuidelines ?? []).map((g) => String(g).trim()).filter(Boolean);
  for (const g of guidelines) assertNoSecretsInManagedInput('managedGuidelines', g);

  const slugs = new Set<string>();
  const skills = (input.skills ?? []).map((s) => {
    const slug = String(s.slug || '').trim().toLowerCase();
    if (slugs.has(slug) || invalidSlug.test(slug) || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug)) {
      throw new ManagedSkillSyncError(400, 'SYNC_INVALID_INPUT', `Invalid managed skill slug "${s.slug}".`);
    }
    slugs.add(slug);
    assertNoSecretsInManagedInput(`skill:${slug}:title`, s.title);
    assertNoSecretsInManagedInput(`skill:${slug}:summary`, s.summary);
    assertNoSecretsInManagedInput(`skill:${slug}:body`, s.markdownBody);
    return {
      slug,
      title: s.title.trim(),
      summary: s.summary.trim(),
      markdownBody: s.markdownBody.trim(),
    };
  });

  // 1. Inspect precedence & detect potential vendor instruction conflicts
  const precedence: PrecedenceNotice[] = [];
  const conflicts: SyncConflictNotice[] = [];
  let rank = 1;
  for (const item of PRECEDENCE_FILES) {
    const rel = item.rel === 'AGENTS.md' ? agentsRelPath : item.rel;
    const abs = resolve(wsDir, rel);
    const exists = existsSync(abs);
    precedence.push({
      rank: rank++,
      relativePath: rel,
      exists,
      role: rel === agentsRelPath ? 'aos_managed_target' : 'vendor_instruction_file',
      note: item.note,
    });
    if (exists && rel !== agentsRelPath) {
      conflicts.push({
        relativePath: rel,
        severity: 'warning',
        code: 'VENDOR_INSTRUCTION_PRECEDENCE',
        message: `Workspace also contains "${rel}". AOS sync updates only the bounded managed block in "${agentsRelPath}" and leaves "${rel}" untouched.`,
      });
    }
  }

  // 2. Plan AGENTS.md managed block merge
  const plannedFiles: ManagedSyncPlannedFile[] = [];
  const existingAgents = existsSync(agentsAbsPath) ? readManaged(agentsAbsPath) : null;
  const managedBlock = renderManagedBlock(guidelines, skills);
  const { merged: plannedAgentsContent, handwrittenPreservedBytes } = mergeManagedBlockIntoAgentsFile(existingAgents, managedBlock);
  const existingAgentsSha = existingAgents !== null ? sha256(existingAgents) : null;
  const plannedAgentsSha = sha256(plannedAgentsContent);

  plannedFiles.push({
    relativePath: agentsRelPath,
    kind: existingAgents === null ? 'added' : existingAgentsSha === plannedAgentsSha ? 'unchanged' : 'modified',
    existedBefore: existingAgents !== null,
    existingSha256: existingAgentsSha,
    plannedSha256: plannedAgentsSha,
    handwrittenPreservedBytes,
    managedBlockBytes: Buffer.byteLength(managedBlock, 'utf8'),
    plannedContent: plannedAgentsContent,
  });

  // 3. Plan AOS-managed skill files under `.agent-os/synced-skills/<slug>/SKILL.md`
  for (const skill of skills) {
    const rel = `.agent-os/synced-skills/${skill.slug}/SKILL.md`;
    const abs = assertSafeRelativePath(wsDir, rel);
    const existingSkill = existsSync(abs) ? readManaged(abs) : null;
    const skillBody = [
      `<!-- agent-os:managed:skill slug="${skill.slug}" -->`,
      `# ${skill.title}`,
      '',
      skill.summary,
      '',
      skill.markdownBody,
      '',
    ].join('\n');
    const existSha = existingSkill !== null ? sha256(existingSkill) : null;
    const planSha = sha256(skillBody);

    if (existingSkill !== null && existingSkill.split(/\r?\n/, 1)[0] !== `<!-- agent-os:managed:skill slug="${skill.slug}" -->`) {
      conflicts.push({
        relativePath: rel,
        severity: 'blocking',
        code: 'UNMANAGED_SKILL_COLLISION',
        message: `File "${rel}" exists without an Agent OS managed header; refusing silent overwrite.`,
      });
    }

    plannedFiles.push({
      relativePath: rel,
      kind: existingSkill === null ? 'added' : existSha === planSha ? 'unchanged' : 'modified',
      existedBefore: existingSkill !== null,
      existingSha256: existSha,
      plannedSha256: planSha,
      handwrittenPreservedBytes: 0,
      managedBlockBytes: Buffer.byteLength(skillBody, 'utf8'),
      plannedContent: skillBody,
    });
  }

  const changesCount = plannedFiles.filter((f) => f.kind !== 'unchanged').length;
  const previewDigest = createHash('sha256')
    .update(
      JSON.stringify({
        schema: MANAGED_SYNC_SCHEMA,
        workspaceDir: wsDir,
        precedence,
        conflicts,
        agentsRelPath,
        files: plannedFiles.map((f) => ({
          relativePath: f.relativePath,
          existingSha256: f.existingSha256,
          plannedSha256: f.plannedSha256,
        })),
      }),
    )
    .digest('hex');

  return {
    schema: MANAGED_SYNC_SCHEMA,
    workspaceDir: wsDir,
    agentsRelPath,
    precedence,
    conflicts,
    plannedFiles,
    changesCount,
    idempotentNoOp: changesCount === 0,
    handwrittenPreservedBytes,
    previewDigest,
  };
}

function backupManifestPath(wsDir: string, backupId: string, backupRootDir?: string): string {
  // A checkout can contain a forged manifest. Keep rollback authority in
  // private operator storage, isolated per canonical workspace.
  const parent = realpathSync(backupRootDir ?? homedir());
  const path = checkComponents(parent, ['.agent-os-sync', sha256(wsDir), backupId, 'manifest.json']);
  const rel = relative(wsDir, path);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) unsafePath();
  return path;
}

/**
 * Applies a digest-pinned AOS-managed `AGENTS.md` & skill sync atomically, recording a
 * confidential backup manifest for intervening-edit-protected rollback. Re-applying with
 * identical desired state is a clean idempotent no-op.
 */
export function applyManagedSkillSync(
  input: ManagedSyncInput & {
    explicitApproval: boolean;
    approvedPreviewDigest: string;
    actor?: string;
  },
): ManagedSyncApplyResult {
  if (input.explicitApproval !== true) {
    throw new ManagedSkillSyncError(403, 'SYNC_APPROVAL_REQUIRED', 'Explicit operator approval is required to apply managed sync.');
  }
  const preview = previewManagedSkillSync(input);
  const blockingConflict = preview.conflicts.find((c) => c.severity === 'blocking');
  if (blockingConflict) {
    throw new ManagedSkillSyncError(409, 'SYNC_MALFORMED_MARKERS', blockingConflict.message);
  }
  if (preview.previewDigest !== input.approvedPreviewDigest) {
    throw new ManagedSkillSyncError(
      409,
      'SYNC_PREVIEW_DRIFT',
      'Workspace files or desired sync content changed since preview. Re-run preview before applying.',
    );
  }

  if (preview.idempotentNoOp) {
    return {
      ok: true,
      schema: MANAGED_SYNC_SCHEMA,
      workspaceDir: preview.workspaceDir,
      previewDigest: preview.previewDigest,
      idempotentNoOp: true,
      backupId: null,
      writtenFiles: [],
      unchangedFiles: preview.plannedFiles.map((f) => f.relativePath),
      handwrittenPreservedBytes: preview.handwrittenPreservedBytes,
    };
  }

  const backupId = `syncbk_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
  const manifestEntries: SyncBackupManifest['entries'] = [];
  const writtenFiles: string[] = [];
  const unchangedFiles: string[] = [];

  for (const pf of preview.plannedFiles) {
    if (pf.kind === 'unchanged') {
      unchangedFiles.push(pf.relativePath);
      continue;
    }
    const abs = assertSafeRelativePath(preview.workspaceDir, pf.relativePath);
    const beforeContent = pf.existedBefore ? readManaged(abs) : null;
    manifestEntries.push({
      relativePath: pf.relativePath,
      existedBefore: pf.existedBefore,
      beforeSha256: pf.existingSha256,
      beforeContent,
      writtenSha256: pf.plannedSha256,
    });
  }

  const manifest: SyncBackupManifest = {
    schema: MANAGED_SYNC_SCHEMA,
    backupId,
    workspaceDir: preview.workspaceDir,
    previewDigest: preview.previewDigest,
    createdAt: new Date().toISOString(),
    actor: String(input.actor || 'operator').trim() || 'operator',
    rolledBackAt: null,
    entries: manifestEntries,
  };

  // Persist backup manifest BEFORE writing any target file
  const mPath = backupManifestPath(preview.workspaceDir, backupId, input.backupRootDir);
  atomicWriteFile(mPath, JSON.stringify(manifest, null, 2));

  // Atomically write each changed file
  try {
    for (const pf of preview.plannedFiles) {
      if (pf.kind === 'unchanged') continue;
      const abs = assertSafeRelativePath(preview.workspaceDir, pf.relativePath);
      if ((existsSync(abs) ? sha256(readManaged(abs)) : null) !== pf.existingSha256) {
        throw new ManagedSkillSyncError(409, 'SYNC_PREVIEW_DRIFT', 'File changed during apply.');
      }
      atomicWriteFile(abs, pf.plannedContent);
      writtenFiles.push(pf.relativePath);
    }
  } catch (error) {
    for (const entry of manifestEntries.slice(0, writtenFiles.length).reverse()) {
      const path = assertSafeRelativePath(preview.workspaceDir, entry.relativePath);
      if (!existsSync(path) || sha256(readManaged(path)) !== entry.writtenSha256) continue;
      if (entry.beforeContent === null) unlinkSync(path);
      else atomicWriteFile(path, entry.beforeContent);
    }
    throw error;
  }

  return {
    ok: true,
    schema: MANAGED_SYNC_SCHEMA,
    workspaceDir: preview.workspaceDir,
    previewDigest: preview.previewDigest,
    idempotentNoOp: false,
    backupId,
    writtenFiles,
    unchangedFiles,
    handwrittenPreservedBytes: preview.handwrittenPreservedBytes,
  };
}

/**
 * Reversibly rolls back a prior AOS-managed sync ONLY if no intervening edits occurred
 * on any managed file since apply (`409 SYNC_ROLLBACK_INTERVENING_EDIT` fail-closed).
 */
export function rollbackManagedSkillSync(params: {
  workspaceDir: string;
  backupId: string;
  backupRootDir?: string;
}): ManagedSyncRollbackResult {
  const wsDir = realpathSync(params.workspaceDir);
  const backupId = String(params.backupId || '').trim();
  if (!/^[a-zA-Z0-9_-]{4,80}$/.test(backupId)) {
    throw new ManagedSkillSyncError(400, 'SYNC_INVALID_INPUT', `Invalid backupId "${backupId}".`);
  }
  const mPath = backupManifestPath(wsDir, backupId, params.backupRootDir);
  if (!existsSync(mPath)) {
    throw new ManagedSkillSyncError(404, 'SYNC_BACKUP_NOT_FOUND', `Sync backup "${backupId}" not found.`);
  }
  const manifest = JSON.parse(readFileSync(mPath, 'utf8')) as SyncBackupManifest;
  if (manifest.schema !== MANAGED_SYNC_SCHEMA || manifest.backupId !== backupId ||
      manifest.workspaceDir !== wsDir || !Array.isArray(manifest.entries) || !manifest.entries.length ||
      new Set(manifest.entries.map(e => e.relativePath)).size !== manifest.entries.length ||
      manifest.entries.some(e => e.existedBefore === true
        ? typeof e.beforeContent !== 'string' || sha256(e.beforeContent) !== e.beforeSha256
        : e.existedBefore !== false || e.beforeContent !== null || e.beforeSha256 !== null)) unsafePath();
  if (manifest.rolledBackAt) {
    throw new ManagedSkillSyncError(409, 'SYNC_ALREADY_ROLLED_BACK', `Sync backup "${backupId}" was already rolled back at ${manifest.rolledBackAt}.`);
  }

  // First pass: verify ZERO intervening edits on ANY managed file before mutating anything
  for (const entry of manifest.entries) {
    const abs = assertSafeRelativePath(wsDir, entry.relativePath);
    if (!existsSync(abs)) {
      throw new ManagedSkillSyncError(
        409,
        'SYNC_ROLLBACK_INTERVENING_EDIT',
        `Managed file "${entry.relativePath}" was deleted or moved since apply; refusing rollback.`,
      );
    }
    const curSha = sha256(readManaged(abs));
    if (curSha !== entry.writtenSha256) {
      throw new ManagedSkillSyncError(
        409,
        'SYNC_ROLLBACK_INTERVENING_EDIT',
        `Intervening edit detected on "${entry.relativePath}" (current SHA ${curSha.slice(0, 12)} !== applied SHA ${entry.writtenSha256.slice(0, 12)}). Refusing rollback to preserve handwritten edits.`,
      );
    }
  }

  // Second pass: restore exact pre-apply bytes or remove newly created managed files
  const restoredFiles: string[] = [];
  const removedFiles: string[] = [];
  for (const entry of manifest.entries) {
    const abs = assertSafeRelativePath(wsDir, entry.relativePath);
    if (entry.existedBefore && entry.beforeContent !== null) {
      atomicWriteFile(abs, entry.beforeContent);
      restoredFiles.push(entry.relativePath);
    } else {
      unlinkSync(abs);
      removedFiles.push(entry.relativePath);
      // Best-effort cleanup of empty parent skill dir under `.agent-os/synced-skills/`
      const relNorm = relative(wsDir, dirname(abs)).replace(/\\/g, '/');
      if (relNorm.startsWith('.agent-os/synced-skills/')) {
        try { rmdirSync(dirname(abs)); } catch { /* non-empty */ }
      }
    }
  }

  const rolledBackAt = new Date().toISOString();
  manifest.rolledBackAt = rolledBackAt;
  atomicWriteFile(mPath, JSON.stringify(manifest, null, 2));

  return {
    ok: true,
    backupId,
    restoredFiles,
    removedFiles,
    rolledBackAt,
  };
}
