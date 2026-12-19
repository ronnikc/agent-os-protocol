// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Exact-Tree Worktree Review, Hunk Selection, Receipt-Bound Publication &
 * Crash-Recoverable PR Coordinator (Sprint 37.1.0 / PR 2 of 3).
 *
 * Security & correctness invariants:
 * - Zero shell interpolation: invokes `git` strictly via `execFile` / `spawn`.
 * - Display diffs are secret-redacted and bounded; exact Git tree computation uses
 *   raw unredacted diffs inside an isolated temporary `GIT_INDEX_FILE`.
 * - Selecting hunks NEVER mutates `.git/index`, working tree files, unrelated
 *   staged edits, unselected hunks, or unselected untracked files.
 * - Publication requires a cryptographically verified `DecisionReceipt` (`ed25519`
 *   or `es256`) bound to the exact immutable `termsDigest` (covering repo/destination,
 *   branch, base branch/SHA, source HEAD SHA, `treeOid`, commit message, and PR title).
 * - Checkpoints (`committed` -> `pushed` -> `completed`) persist atomically across
 *   restarts and reconcile remote branch & PR state before retrying uncertain steps.
 */

import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  computeRequestTermsDigest,
  redactSensitiveText,
  validateDecisionReceiptBinding,
  verifyDecisionReceipt,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';

const execFileAsync = promisify(execFile);

export const WORKBENCH_PUBLISH_ERROR_CODES = {
  HEAD_MISMATCH: 'HEAD_MISMATCH',
  EMPTY_SELECTION: 'EMPTY_SELECTION',
  UNKNOWN_HUNK: 'UNKNOWN_HUNK',
  DESTRUCTIVE_DISCARD_CONFIRMATION_REQUIRED: 'DESTRUCTIVE_DISCARD_CONFIRMATION_REQUIRED',
  PLAN_NOT_FOUND: 'PLAN_NOT_FOUND',
  THREAD_MISMATCH: 'THREAD_MISMATCH',
  SELECTION_DRIFT_DETECTED: 'SELECTION_DRIFT_DETECTED',
  TREE_OID_MISMATCH: 'TREE_OID_MISMATCH',
  GOVERNANCE_RECEIPT_NON_REMOVABLE: 'GOVERNANCE_RECEIPT_NON_REMOVABLE',
  INVALID_DECISION_RECEIPT: 'INVALID_DECISION_RECEIPT',
  OPERATION_ID_CONFLICT: 'OPERATION_ID_CONFLICT',
  PATH_TRAVERSAL_BLOCKED: 'PATH_TRAVERSAL_BLOCKED',
} as const;

export class WorkbenchPublishError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'WorkbenchPublishError';
    this.status = status;
    this.code = code;
  }
}

export interface WorktreeHunkReview {
  hunkId: string;
  filePath: string;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  additions: number;
  deletions: number;
  displayPatch: string;
  truncated: boolean;
  redacted: boolean;
}

export interface WorktreeFileReview {
  path: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed';
  staged: boolean;
  hunks: WorktreeHunkReview[];
}

export interface WorktreeUntrackedReview {
  path: string;
  bytes: number;
  displayPreview: string;
  truncated: boolean;
  redacted: boolean;
}

export interface WorktreeReviewSnapshot {
  worktreePath: string;
  branch: string;
  headSha: string;
  baseRef: string;
  baseSha: string;
  remoteUrl: string | null;
  files: WorktreeFileReview[];
  untrackedFiles: WorktreeUntrackedReview[];
  stagedPaths: string[];
  inspectedAt: string;
}

export interface SelectionPlan {
  planId: string;
  threadId: string;
  worktreePath: string;
  branch: string;
  expectedHead: string;
  hunkIds: string[];
  untrackedPaths: string[];
  treeOid: string;
  filesAffected: string[];
  createdAt: string;
  lastPreview?: {
    destination: string;
    baseBranch: string;
    baseSha: string;
    commitMessage: string;
    prTitle: string;
    termsDigest: string;
    previewedAt: string;
  };
}

export interface PrPublishTerms {
  planId: string;
  threadId: string;
  sourceBranch: string;
  sourceHeadSha: string;
  baseBranch: string;
  baseSha: string;
  treeOid: string;
  commitMessage: string;
  prTitle: string;
  destination: string;
}

export interface PrPreviewResult {
  ok: true;
  planId: string;
  treeOid: string;
  publishTerms: PrPublishTerms;
  termsDigest: string;
}

export interface WorkbenchPrRecord {
  prUrl: string;
  prNumber: number;
}

export interface WorkbenchPrProvider {
  findExistingPr(input: {
    destination: string;
    headBranch: string;
    headSha: string;
    baseBranch: string;
  }): Promise<WorkbenchPrRecord | null>;
  createPr(input: {
    destination: string;
    headBranch: string;
    headSha: string;
    baseBranch: string;
    title: string;
    body: string;
    treeOid: string;
    receiptDigest: string;
  }): Promise<WorkbenchPrRecord>;
}

export type PublishOperationStage = 'pending' | 'committed' | 'pushed' | 'completed';

export interface PublishOperationRecord {
  operationId: string;
  threadId: string;
  planId: string;
  treeOid: string;
  termsDigest: string;
  publishBranch: string;
  destination: string;
  baseBranch: string;
  commitMessage: string;
  prTitle: string;
  stage: PublishOperationStage;
  commitSha: string | null;
  prUrl: string | null;
  prNumber: number | null;
  receiptDigest: string;
  reconciliationStatus: 'none' | 'reconciled_existing_push' | 'reconciled_existing_pr';
  createdAt: string;
  updatedAt: string;
}

interface ParsedHunkInternal extends WorktreeHunkReview {
  rawLines: string[];
}

interface ParsedFileInternal {
  path: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed';
  headerLines: string[];
  hunks: ParsedHunkInternal[];
}

interface PersistedState {
  plans: Record<string, SelectionPlan>;
  operations: Record<string, PublishOperationRecord>;
}

const DEFAULT_MAX_DISPLAY_HUNK_CHARS = 8_000;
const DEFAULT_MAX_UNTRACKED_PREVIEW_BYTES = 8_192;

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function assertInsideRoot(rootDir: string, relPath: string): string {
  const absRoot = resolve(rootDir);
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath)) {
    throw new WorkbenchPublishError(400, WORKBENCH_PUBLISH_ERROR_CODES.PATH_TRAVERSAL_BLOCKED, `Invalid path: ${relPath}`);
  }
  const absTarget = resolve(absRoot, relPath);
  const rel = relative(absRoot, absTarget);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new WorkbenchPublishError(400, WORKBENCH_PUBLISH_ERROR_CODES.PATH_TRAVERSAL_BLOCKED, `Path escapes worktree: ${relPath}`);
  }
  return absTarget;
}

async function runGit(
  cwd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; input?: string; maxBuffer?: number } = {},
): Promise<string> {
  const fullEnv = opts.env ? { ...process.env, ...opts.env } : process.env;
  if (opts.input !== undefined) {
    return new Promise((resolveOut, rejectOut) => {
      const child = spawn('git', args, {
        cwd,
        env: fullEnv,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => outChunks.push(c));
      child.stderr.on('data', (c: Buffer) => errChunks.push(c));
      child.on('error', rejectOut);
      child.on('close', (code) => {
        if (code === 0) {
          resolveOut(Buffer.concat(outChunks).toString('utf8'));
        } else {
          rejectOut(new Error(`git ${args.join(' ')} failed (exit ${code}): ${Buffer.concat(errChunks).toString('utf8').trim()}`));
        }
      });
      child.stdin.write(opts.input, 'utf8');
      child.stdin.end();
    });
  }

  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: fullEnv,
    maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

async function runGitOptional(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await runGit(cwd, args);
  } catch {
    return null;
  }
}

function makeHunkId(filePath: string, header: string, rawLines: string[]): string {
  return createHash('sha256')
    .update(`${filePath}\0${header}\0${rawLines.join('\n')}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

function parseUnifiedDiff(rawDiff: string, maxDisplayChars = DEFAULT_MAX_DISPLAY_HUNK_CHARS): ParsedFileInternal[] {
  if (!rawDiff.trim()) return [];
  const normalized = rawDiff.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const files: ParsedFileInternal[] = [];

  let currentFile: ParsedFileInternal | null = null;
  let currentHunk: ParsedHunkInternal | null = null;

  const flushHunk = () => {
    if (!currentFile || !currentHunk) return;
    currentHunk.hunkId = makeHunkId(currentFile.path, currentHunk.header, currentHunk.rawLines);
    const fullText = [currentHunk.header, ...currentHunk.rawLines].join('\n');
    const truncated = fullText.length > maxDisplayChars;
    const clipped = truncated ? `${fullText.slice(0, maxDisplayChars)}\n... [truncated]` : fullText;
    const redacted = redactSensitiveText(clipped);
    currentHunk.displayPatch = redacted.text;
    currentHunk.truncated = truncated;
    currentHunk.redacted = redacted.redacted;
    currentFile.hunks.push(currentHunk);
    currentHunk = null;
  };

  const flushFile = () => {
    flushHunk();
    if (currentFile) {
      files.push(currentFile);
      currentFile = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      flushFile();
      const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      const filePath = match ? match[2] : line.slice('diff --git '.length);
      currentFile = {
        path: filePath,
        status: 'modified',
        headerLines: [line],
        hunks: [],
      };
      continue;
    }

    if (!currentFile) continue;

    if (line.startsWith('@@ ')) {
      flushHunk();
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      currentHunk = {
        hunkId: '',
        filePath: currentFile.path,
        header: line,
        oldStart: m ? Number(m[1]) : 0,
        oldLines: m ? (m[2] !== undefined ? Number(m[2]) : 1) : 0,
        newStart: m ? Number(m[3]) : 0,
        newLines: m ? (m[4] !== undefined ? Number(m[4]) : 1) : 0,
        additions: 0,
        deletions: 0,
        displayPatch: '',
        truncated: false,
        redacted: false,
        rawLines: [],
      };
      continue;
    }

    if (!currentHunk) {
      if (line.startsWith('new file mode ')) currentFile.status = 'added';
      else if (line.startsWith('deleted file mode ')) currentFile.status = 'deleted';
      else if (line.startsWith('rename to ')) {
        currentFile.status = 'renamed';
        currentFile.path = line.slice('rename to '.length).trim();
      }
      currentFile.headerLines.push(line);
      continue;
    }

    // Avoid turning the trailing empty string after final '\n' into a fake line inside the hunk.
    if (i === lines.length - 1 && line === '') continue;

    currentHunk.rawLines.push(line);
    if (line.startsWith('+') && !line.startsWith('+++')) currentHunk.additions += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) currentHunk.deletions += 1;
  }

  flushFile();
  return files;
}

function buildPatchFromSelectedHunks(files: ParsedFileInternal[], selectedIds: Set<string>): string {
  const chunks: string[] = [];
  for (const file of files) {
    const picked = file.hunks.filter((h) => selectedIds.has(h.hunkId));
    if (picked.length === 0) continue;
    chunks.push(file.headerLines.join('\n'));
    for (const hunk of picked) {
      chunks.push([hunk.header, ...hunk.rawLines].join('\n'));
    }
  }
  return chunks.length > 0 ? `${chunks.join('\n')}\n` : '';
}

async function computeExactSelectionTree(opts: {
  worktreePath: string;
  expectedHead: string;
  parsedFiles: ParsedFileInternal[];
  hunkIds: string[];
  untrackedPaths: string[];
}): Promise<{ treeOid: string; filesAffected: string[] }> {
  const allKnownHunks = new Set<string>();
  for (const f of opts.parsedFiles) {
    for (const h of f.hunks) allKnownHunks.add(h.hunkId);
  }
  for (const id of opts.hunkIds) {
    if (!allKnownHunks.has(id)) {
      throw new WorkbenchPublishError(
        409,
        WORKBENCH_PUBLISH_ERROR_CODES.UNKNOWN_HUNK,
        `Selected hunk "${id}" no longer exists in the current worktree diff.`,
      );
    }
  }

  const tmpIndex = join(tmpdir(), `agent-os-idx-${randomUUID()}.index`);
  const idxEnv = { GIT_INDEX_FILE: tmpIndex };
  const affected = new Set<string>();

  try {
    await runGit(opts.worktreePath, ['read-tree', opts.expectedHead], { env: idxEnv });

    if (opts.hunkIds.length > 0) {
      const selectedSet = new Set(opts.hunkIds);
      const patch = buildPatchFromSelectedHunks(opts.parsedFiles, selectedSet);
      if (patch) {
        await runGit(
          opts.worktreePath,
          ['apply', '--cached', '--recount', '--whitespace=nowarn'],
          { env: idxEnv, input: patch },
        );
      }
      for (const f of opts.parsedFiles) {
        if (f.hunks.some((h) => selectedSet.has(h.hunkId))) {
          affected.add(f.path);
        }
      }
    }

    for (const rel of opts.untrackedPaths) {
      const posixRel = toPosix(rel.trim());
      const absPath = assertInsideRoot(opts.worktreePath, posixRel);
      if (!existsSync(absPath) || !statSync(absPath).isFile()) {
        throw new WorkbenchPublishError(
          409,
          WORKBENCH_PUBLISH_ERROR_CODES.SELECTION_DRIFT_DETECTED,
          `Selected untracked file "${posixRel}" no longer exists.`,
        );
      }
      const blobOid = (await runGit(opts.worktreePath, ['hash-object', '-w', '--', absPath])).trim();
      await runGit(
        opts.worktreePath,
        ['update-index', '--add', '--cacheinfo', `100644,${blobOid},${posixRel}`],
        { env: idxEnv },
      );
      affected.add(posixRel);
    }

    const treeOid = (await runGit(opts.worktreePath, ['write-tree'], { env: idxEnv })).trim();
    return { treeOid, filesAffected: Array.from(affected).sort() };
  } finally {
    try {
      if (existsSync(tmpIndex)) rmSync(tmpIndex, { force: true });
    } catch {
      // Best-effort temp index cleanup
    }
  }
}

/**
 * Inspect a worktree read-only and return structured file/hunk review metadata
 * with deterministic `hunkId`s and redacted display patches.
 */
export async function inspectWorktreeForSelection(opts: {
  worktreePath: string;
  baseRef?: string;
}): Promise<WorktreeReviewSnapshot> {
  const wt = resolve(opts.worktreePath);
  const headSha = (await runGit(wt, ['rev-parse', 'HEAD'])).trim();
  const branch = (await runGit(wt, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  const requestedBase = opts.baseRef?.trim() || 'main';
  const resolvedBaseSha = (await runGitOptional(wt, ['rev-parse', '--verify', requestedBase]))?.trim();
  const baseRef = resolvedBaseSha ? requestedBase : branch;
  const baseSha = resolvedBaseSha ?? headSha;
  const remoteUrl = (await runGitOptional(wt, ['remote', 'get-url', 'origin']))?.trim() || null;

  const stagedOut = (await runGitOptional(wt, ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only'])) ?? '';
  const stagedPaths = stagedOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const stagedSet = new Set(stagedPaths);

  const rawDiff = await runGit(wt, ['-c', 'core.quotepath=false', 'diff', '-U3', '--no-color', '--no-ext-diff', 'HEAD']);
  const parsedFiles = parseUnifiedDiff(rawDiff);
  const files: WorktreeFileReview[] = parsedFiles.map((f) => ({
    path: f.path,
    status: f.status,
    staged: stagedSet.has(f.path),
    hunks: f.hunks.map(({ rawLines: _omit, ...pub }) => pub),
  }));

  const untrackedOut = (await runGitOptional(wt, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard'])) ?? '';
  const untrackedPaths = untrackedOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const untrackedFiles: WorktreeUntrackedReview[] = [];
  for (const rel of untrackedPaths) {
    const abs = join(wt, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    const size = statSync(abs).size;
    const rawBuf = readFileSync(abs);
    const truncated = rawBuf.byteLength > DEFAULT_MAX_UNTRACKED_PREVIEW_BYTES;
    const previewRaw = rawBuf.subarray(0, DEFAULT_MAX_UNTRACKED_PREVIEW_BYTES).toString('utf8');
    const redacted = redactSensitiveText(previewRaw);
    untrackedFiles.push({
      path: toPosix(rel),
      bytes: size,
      displayPreview: redacted.text,
      truncated,
      redacted: redacted.redacted,
    });
  }

  return {
    worktreePath: wt,
    branch,
    headSha,
    baseRef,
    baseSha,
    remoteUrl,
    files,
    untrackedFiles,
    stagedPaths,
    inspectedAt: new Date().toISOString(),
  };
}

export class WorkbenchPublicationCoordinator {
  private readonly stateFile: string;
  private state: PersistedState;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true });
    this.stateFile = join(resolve(stateDir), 'workbench-publications.json');
    this.state = this.loadState();
  }

  private loadState(): PersistedState {
    if (!existsSync(this.stateFile)) {
      return { plans: {}, operations: {} };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<PersistedState>;
      return {
        plans: parsed.plans && typeof parsed.plans === 'object' ? parsed.plans : {},
        operations: parsed.operations && typeof parsed.operations === 'object' ? parsed.operations : {},
      };
    } catch {
      return { plans: {}, operations: {} };
    }
  }

  private persist(): void {
    const dir = dirname(this.stateFile);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.stateFile}.${randomUUID()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.stateFile);
  }

  async createSelectionPlan(input: {
    threadId: string;
    worktreePath: string;
    expectedHead: string;
    hunkIds: string[];
    untrackedPaths?: string[];
    action: 'stage-for-pr' | 'discard';
    confirmDestructiveDiscard?: boolean;
  }): Promise<
    | ({ ok: true; action: 'stage-for-pr' } & SelectionPlan)
    | { ok: true; action: 'discard'; discardedHunks: string[]; headSha: string }
  > {
    const wt = resolve(input.worktreePath);
    const hunkIds = Array.from(new Set(input.hunkIds ?? []));
    const untrackedPaths = Array.from(new Set((input.untrackedPaths ?? []).map((p) => toPosix(p.trim())).filter(Boolean)));

    if (hunkIds.length === 0 && untrackedPaths.length === 0) {
      throw new WorkbenchPublishError(400, WORKBENCH_PUBLISH_ERROR_CODES.EMPTY_SELECTION, 'Select at least one hunk or untracked file.');
    }

    const currentHead = (await runGit(wt, ['rev-parse', 'HEAD'])).trim();
    if (currentHead !== input.expectedHead) {
      throw new WorkbenchPublishError(
        409,
        WORKBENCH_PUBLISH_ERROR_CODES.HEAD_MISMATCH,
        `Worktree HEAD changed (${input.expectedHead.slice(0, 8)} -> ${currentHead.slice(0, 8)}). Refresh review and re-select.`,
      );
    }

    const rawDiff = await runGit(wt, ['-c', 'core.quotepath=false', 'diff', '-U3', '--no-color', '--no-ext-diff', 'HEAD']);
    const parsedFiles = parseUnifiedDiff(rawDiff);

    if (input.action === 'discard') {
      if (!input.confirmDestructiveDiscard) {
        throw new WorkbenchPublishError(
          400,
          WORKBENCH_PUBLISH_ERROR_CODES.DESTRUCTIVE_DISCARD_CONFIRMATION_REQUIRED,
          'Destructive hunk discard requires explicit confirmDestructiveDiscard=true.',
        );
      }
      const patch = buildPatchFromSelectedHunks(parsedFiles, new Set(hunkIds));
      if (!patch) {
        throw new WorkbenchPublishError(409, WORKBENCH_PUBLISH_ERROR_CODES.UNKNOWN_HUNK, 'Selected hunks not found for discard.');
      }
      await runGit(wt, ['apply', '-R', '--recount', '--whitespace=nowarn'], { input: patch });
      return { ok: true, action: 'discard', discardedHunks: hunkIds, headSha: currentHead };
    }

    const { treeOid, filesAffected } = await computeExactSelectionTree({
      worktreePath: wt,
      expectedHead: input.expectedHead,
      parsedFiles,
      hunkIds,
      untrackedPaths,
    });
    const branch = (await runGit(wt, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();

    const plan: SelectionPlan = {
      planId: `plan_${randomUUID().slice(0, 12)}`,
      threadId: input.threadId,
      worktreePath: wt,
      branch,
      expectedHead: input.expectedHead,
      hunkIds,
      untrackedPaths,
      treeOid,
      filesAffected,
      createdAt: new Date().toISOString(),
    };
    this.state.plans[plan.planId] = plan;
    this.persist();
    return { ok: true, action: 'stage-for-pr', ...plan };
  }

  private requirePlan(threadId: string, planId: string): SelectionPlan {
    const plan = this.state.plans[planId];
    if (!plan) {
      throw new WorkbenchPublishError(404, WORKBENCH_PUBLISH_ERROR_CODES.PLAN_NOT_FOUND, `Selection plan "${planId}" not found.`);
    }
    if (plan.threadId !== threadId) {
      throw new WorkbenchPublishError(403, WORKBENCH_PUBLISH_ERROR_CODES.THREAD_MISMATCH, `Selection plan "${planId}" belongs to a different thread.`);
    }
    return plan;
  }

  private async assertPlanMatchesLiveWorktree(plan: SelectionPlan): Promise<void> {
    const currentHead = (await runGit(plan.worktreePath, ['rev-parse', 'HEAD'])).trim();
    if (currentHead !== plan.expectedHead) {
      throw new WorkbenchPublishError(
        409,
        WORKBENCH_PUBLISH_ERROR_CODES.SELECTION_DRIFT_DETECTED,
        `Worktree HEAD drifted since selection (${plan.expectedHead.slice(0, 8)} -> ${currentHead.slice(0, 8)}). Re-stage and reapprove.`,
      );
    }
    const rawDiff = await runGit(plan.worktreePath, ['-c', 'core.quotepath=false', 'diff', '-U3', '--no-color', '--no-ext-diff', 'HEAD']);
    const parsedFiles = parseUnifiedDiff(rawDiff);
    let recomputed: { treeOid: string; filesAffected: string[] };
    try {
      recomputed = await computeExactSelectionTree({
        worktreePath: plan.worktreePath,
        expectedHead: plan.expectedHead,
        parsedFiles,
        hunkIds: plan.hunkIds,
        untrackedPaths: plan.untrackedPaths,
      });
    } catch (err) {
      if (err instanceof WorkbenchPublishError && err.code === WORKBENCH_PUBLISH_ERROR_CODES.UNKNOWN_HUNK) {
        throw new WorkbenchPublishError(
          409,
          WORKBENCH_PUBLISH_ERROR_CODES.SELECTION_DRIFT_DETECTED,
          `Selected hunk changed or disappeared since staging. Approval invalidated before publication.`,
        );
      }
      throw err;
    }
    if (recomputed.treeOid !== plan.treeOid) {
      throw new WorkbenchPublishError(
        409,
        WORKBENCH_PUBLISH_ERROR_CODES.SELECTION_DRIFT_DETECTED,
        `Selected tree drifted (${plan.treeOid.slice(0, 10)} -> ${recomputed.treeOid.slice(0, 10)}). Approval invalidated before publication.`,
      );
    }
  }

  async previewPrPublication(input: {
    threadId: string;
    planId: string;
    destination: string;
    baseBranch: string;
    commitMessage: string;
    prTitle?: string;
  }): Promise<PrPreviewResult> {
    const plan = this.requirePlan(input.threadId, input.planId);
    await this.assertPlanMatchesLiveWorktree(plan);

    const baseBranch = input.baseBranch.trim() || 'main';
    const baseSha = (await runGitOptional(plan.worktreePath, ['rev-parse', '--verify', baseBranch]))?.trim() || plan.expectedHead;
    const commitMessage = input.commitMessage.trim();
    const prTitle = (input.prTitle?.trim() || commitMessage).slice(0, 160);
    const destination = input.destination.trim();

    const publishTerms: PrPublishTerms = {
      planId: plan.planId,
      threadId: plan.threadId,
      sourceBranch: plan.branch,
      sourceHeadSha: plan.expectedHead,
      baseBranch,
      baseSha,
      treeOid: plan.treeOid,
      commitMessage,
      prTitle,
      destination,
    };

    const termsDigest = computeRequestTermsDigest({
      title: prTitle,
      category: 'workbench_git_pr',
      terms: publishTerms as unknown as Record<string, unknown>,
    });

    plan.lastPreview = {
      destination,
      baseBranch,
      baseSha,
      commitMessage,
      prTitle,
      termsDigest,
      previewedAt: new Date().toISOString(),
    };
    this.persist();

    return {
      ok: true,
      planId: plan.planId,
      treeOid: plan.treeOid,
      publishTerms,
      termsDigest,
    };
  }

  async publishSelectedTreeAsPr(input: {
    operationId: string;
    threadId: string;
    planId: string;
    treeOid: string;
    baseBranch: string;
    commitMessage: string;
    prTitle?: string;
    destination: string;
    decisionReceipt: DecisionReceipt | undefined | null;
    prProvider?: WorkbenchPrProvider;
  }): Promise<PublishOperationRecord> {
    const plan = this.requirePlan(input.threadId, input.planId);
    if (plan.treeOid !== input.treeOid) {
      throw new WorkbenchPublishError(
        409,
        WORKBENCH_PUBLISH_ERROR_CODES.TREE_OID_MISMATCH,
        `Requested treeOid ${input.treeOid} does not match immutable plan treeOid ${plan.treeOid}.`,
      );
    }

    const baseBranch = input.baseBranch.trim() || 'main';
    const baseSha = plan.lastPreview && plan.lastPreview.baseBranch === baseBranch
      ? plan.lastPreview.baseSha
      : ((await runGitOptional(plan.worktreePath, ['rev-parse', '--verify', baseBranch]))?.trim() || plan.expectedHead);
    const commitMessage = input.commitMessage.trim();
    const prTitle = (input.prTitle?.trim() || commitMessage).slice(0, 160);
    const destination = input.destination.trim();

    const publishTerms: PrPublishTerms = {
      planId: plan.planId,
      threadId: plan.threadId,
      sourceBranch: plan.branch,
      sourceHeadSha: plan.expectedHead,
      baseBranch,
      baseSha,
      treeOid: plan.treeOid,
      commitMessage,
      prTitle,
      destination,
    };
    const termsDigest = computeRequestTermsDigest({
      title: prTitle,
      category: 'workbench_git_pr',
      terms: publishTerms as unknown as Record<string, unknown>,
    });

    // 1. Fail-closed cryptographic receipt verification (never trust a boolean flag).
    const receipt = input.decisionReceipt;
    if (!receipt) {
      throw new WorkbenchPublishError(
        403,
        WORKBENCH_PUBLISH_ERROR_CODES.GOVERNANCE_RECEIPT_NON_REMOVABLE,
        'PR publication requires a signed DecisionReceipt bound to the exact termsDigest.',
      );
    }
    const binding = validateDecisionReceiptBinding(
      receipt,
      {
        version: 1,
        request_id: plan.planId,
        lobby_id: 'local',
        decision: 'approved',
        agent_id: plan.threadId,
        terms_digest: termsDigest,
        decided_by: receipt.payload?.decided_by ?? '',
        decided_at: receipt.payload?.decided_at ?? '',
      },
      { requireExactDecidedBy: false },
    );
    if (!binding.valid) {
      throw new WorkbenchPublishError(
        403,
        WORKBENCH_PUBLISH_ERROR_CODES.INVALID_DECISION_RECEIPT,
        `Receipt binding invalid: ${binding.reason ?? 'unknown'}`,
      );
    }
    const sigCheck = verifyDecisionReceipt(receipt, { expectedTermsDigest: termsDigest });
    if (!sigCheck.valid) {
      throw new WorkbenchPublishError(
        403,
        WORKBENCH_PUBLISH_ERROR_CODES.INVALID_DECISION_RECEIPT,
        `Receipt signature invalid: ${sigCheck.reason ?? 'unknown'}`,
      );
    }

    // 2. Check existing operation checkpoint for idempotency & conflict detection.
    const existing = this.state.operations[input.operationId];
    if (existing) {
      if (
        existing.termsDigest !== termsDigest
        || existing.treeOid !== input.treeOid
        || existing.planId !== input.planId
        || existing.threadId !== input.threadId
      ) {
        throw new WorkbenchPublishError(
          409,
          WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_ID_CONFLICT,
          `operationId "${input.operationId}" is already bound to different publication terms.`,
        );
      }
      if (existing.stage === 'completed') {
        return existing;
      }
    }

    const publishBranch = `agent-os/publish/${plan.planId}`;
    const now = new Date().toISOString();
    const op: PublishOperationRecord = existing ?? {
      operationId: input.operationId,
      threadId: plan.threadId,
      planId: plan.planId,
      treeOid: plan.treeOid,
      termsDigest,
      publishBranch,
      destination,
      baseBranch,
      commitMessage,
      prTitle,
      stage: 'pending',
      commitSha: null,
      prUrl: null,
      prNumber: null,
      receiptDigest: receipt.payload_digest,
      reconciliationStatus: 'none',
      createdAt: now,
      updatedAt: now,
    };
    this.state.operations[op.operationId] = op;
    this.persist();

    // 3. Stage: commit exact tree via Git plumbing (leaves worktree HEAD/index untouched).
    if (!op.commitSha) {
      await this.assertPlanMatchesLiveWorktree(plan);
      const commitSha = (
        await runGit(plan.worktreePath, ['commit-tree', plan.treeOid, '-p', plan.expectedHead, '-m', commitMessage])
      ).trim();
      await runGit(plan.worktreePath, ['update-ref', `refs/heads/${publishBranch}`, commitSha]);
      op.commitSha = commitSha;
      op.stage = 'committed';
      op.updatedAt = new Date().toISOString();
      this.persist();
    }

    // 4. Stage: reconcile remote branch, then push only if absent.
    if (op.stage === 'committed') {
      const lsOut = (await runGitOptional(plan.worktreePath, ['ls-remote', destination, `refs/heads/${publishBranch}`])) ?? '';
      const remoteSha = lsOut.trim().split(/\s+/)[0] || '';
      if (remoteSha === op.commitSha) {
        op.reconciliationStatus = 'reconciled_existing_push';
      } else {
        await runGit(plan.worktreePath, ['push', destination, `refs/heads/${publishBranch}:refs/heads/${publishBranch}`]);
      }
      op.stage = 'pushed';
      op.updatedAt = new Date().toISOString();
      this.persist();
    }

    // 5. Stage: reconcile existing PR before creating a new one.
    if (op.stage === 'pushed') {
      if (input.prProvider) {
        const found = await input.prProvider.findExistingPr({
          destination,
          headBranch: publishBranch,
          headSha: op.commitSha!,
          baseBranch,
        });
        if (found) {
          op.prUrl = found.prUrl;
          op.prNumber = found.prNumber;
          op.reconciliationStatus = 'reconciled_existing_pr';
        } else {
          const created = await input.prProvider.createPr({
            destination,
            headBranch: publishBranch,
            headSha: op.commitSha!,
            baseBranch,
            title: prTitle,
            body: `Exact-tree PR published from Agent OS Workbench (${plan.planId}).\ntreeOid: ${plan.treeOid}\ntermsDigest: ${termsDigest}\nreceiptDigest: ${receipt.payload_digest}`,
            treeOid: plan.treeOid,
            receiptDigest: receipt.payload_digest,
          });
          op.prUrl = created.prUrl;
          op.prNumber = created.prNumber;
        }
      }
      op.stage = 'completed';
      op.updatedAt = new Date().toISOString();
      this.persist();
    }

    return op;
  }

  getOperation(threadId: string, operationId: string): PublishOperationRecord | null {
    const op = this.state.operations[operationId];
    if (!op || op.threadId !== threadId) return null;
    return op;
  }
}
