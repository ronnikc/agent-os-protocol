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
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { KeyObject } from 'node:crypto';
import {
  computeDraftPrApprovalTermsDigest,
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
  NO_TRUSTED_SIGNERS_CONFIGURED: 'NO_TRUSTED_SIGNERS_CONFIGURED',
  INVALID_DESTINATION: 'INVALID_DESTINATION',
  INVALID_BASE_BRANCH: 'INVALID_BASE_BRANCH',
  UNTRACKED_PATH_NOT_ELIGIBLE: 'UNTRACKED_PATH_NOT_ELIGIBLE',
  OPERATION_IN_PROGRESS: 'OPERATION_IN_PROGRESS',
  OPERATION_NOT_FOUND: 'OPERATION_NOT_FOUND',
  /** The operation's plan is gone (pruned or unreadable state); it cannot be resumed. */
  PUBLICATION_PLAN_MISSING: 'PUBLICATION_PLAN_MISSING',
  /** The stored approved terms no longer describe this operation/plan: fresh approval is needed. */
  PUBLICATION_TERMS_DRIFT: 'PUBLICATION_TERMS_DRIFT',
  /** The stored approval no longer verifies (or none is on file): sign the same terms again. */
  PUBLICATION_APPROVAL_REQUIRED: 'PUBLICATION_APPROVAL_REQUIRED',
  /** Something already reached the remote; the operation can only be resumed, not abandoned. */
  PUBLICATION_NOT_ABANDONABLE: 'PUBLICATION_NOT_ABANDONABLE',
  /**
   * The destination could not be queried, so it is unknown whether the publication branch reached
   * it. Nothing was discarded; retry once the remote is reachable.
   */
  PUBLICATION_REMOTE_UNVERIFIED: 'PUBLICATION_REMOTE_UNVERIFIED',
  /** Only a pushed publication can be handed off to the operator for a manual PR. */
  PUBLICATION_NOT_ACKNOWLEDGEABLE: 'PUBLICATION_NOT_ACKNOWLEDGEABLE',
} as const;

export class WorkbenchPublishError extends Error {
  public readonly status: number;
  public readonly code: string;
  /** Extra JSON-safe fields for the HTTP error body (e.g. the operation to resume). */
  public readonly details: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(`${code}: ${message}`);
    this.name = 'WorkbenchPublishError';
    this.status = status;
    this.code = code;
    this.details = details;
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
  /** Configured git remote names; the only accepted publish destinations. */
  remotes: string[];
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

export interface WorkbenchPrTarget {
  draft?: boolean;
  /** Validated git remote name the branch was pushed to. */
  destination: string;
  /** `git remote get-url <destination>` at publish time. */
  remoteUrl: string;
  headBranch: string;
  headSha: string;
  baseBranch: string;
}

export interface ProjectPublicationBinding {
  projectId: string;
  operationId: string;
  assignmentRevision: number;
  reviewedSelectionDigest: string;
  targetRepo: string;
  targetBaseBranch: string;
  lobbyId: string;
  workerId: string;
}

export interface WorkbenchPrProvider {
  /** Derive the web repository from the configured Git transport. */
  repositoryUrl?(remoteUrl: string): string | null;
  /** Whether this provider can open PRs for the remote (e.g. a github.com URL with a token). */
  supports(target: { remoteUrl: string }): boolean | Promise<boolean>;
  findExistingPr(input: WorkbenchPrTarget): Promise<WorkbenchPrRecord | null>;
  createPr(input: WorkbenchPrTarget & {
    title: string;
    body: string;
    treeOid: string;
    receiptDigest: string;
    draft?: boolean;
  }): Promise<WorkbenchPrRecord>;
  /** Optional web URL a human can use to open the PR manually. */
  compareUrl?(target: WorkbenchPrTarget): string | null;
}

/**
 * `completed` is reached only once a PR exists (created or reconciled). When no PR
 * provider can serve the remote, the operation stays at `pushed` with
 * `prStatus: 'manual_required'` and a `compareUrl` when one can be derived. That is a
 * terminal outcome (see `isSettledOperation`): the branch is on the remote and the operator
 * opens the PR; it is never listed as recoverable and never blocks a new publication.
 */
export type PublishOperationStage = 'pending' | 'committed' | 'pushed' | 'completed';

export type PublishPrStatus = 'not_started' | 'manual_required' | 'created' | 'reconciled';

export interface PublishOperationRecord {
  project?: ProjectPublicationBinding;
  draft?: boolean;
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
  prStatus?: PublishPrStatus;
  compareUrl?: string | null;
  /** The exact terms the receipt approved (persisted so a restart can resume without the client). */
  publishTerms?: PrPublishTerms;
  /** The verified approval on file for `termsDigest` (a signed, non-secret artifact). */
  decisionReceipt?: DecisionReceipt;
  /** Set when the operator discarded an operation that never reached the remote. */
  abandonedAt?: string;
  /** Set when the operator dismissed the "open the PR manually" notice of a pushed operation. */
  manualPrAcknowledgedAt?: string;
  /** Worktree the operation publishes from (lets abandon check the remote even without its plan). */
  worktreePath?: string;
  createdAt: string;
  updatedAt: string;
}

/** Operation as served over HTTP: the stored receipt is summarised, never echoed. */
export type PublicPublishOperation = Omit<PublishOperationRecord, 'decisionReceipt'> & { approvalOnFile: boolean };

export function toPublicOperation(op: PublishOperationRecord): PublicPublishOperation {
  const { decisionReceipt, ...rest } = op;
  return { ...rest, approvalOnFile: Boolean(decisionReceipt) };
}

/** An interrupted or unfinished publication, with everything the UI needs to restore it. */
export interface RecoverablePublication {
  operation: PublicPublishOperation;
  /** The original staged selection, or null when the plan is no longer on file. */
  plan: Pick<SelectionPlan, 'planId' | 'threadId' | 'branch' | 'expectedHead' | 'hunkIds' | 'untrackedPaths' | 'treeOid' | 'filesAffected' | 'createdAt'> | null;
  publishTerms: PrPublishTerms | null;
  termsDigest: string;
  /** True when the coordinator can try to resume it now with the approval on file. */
  resumable: boolean;
  /**
   * What stands in the way: `none`; `approval` (none on file, or it no longer verifies: sign the SAME
   * terms again); `drift` (stored terms no longer describe the plan) or `plan-missing` (re-stage).
   */
  blocker: 'none' | 'approval' | 'drift' | 'plan-missing';
  /** True when nothing reached the remote yet, so the operator may discard it instead. */
  abandonable: boolean;
  blockedReason: string | null;
}
export interface WorkbenchPublicationOptions {
  /**
   * Trusted DecisionReceipt signer public keys (Ed25519 / ES256 as SPKI PEM, JWK or hex).
   * Publication fails closed with `NO_TRUSTED_SIGNERS_CONFIGURED` when this is empty:
   * a receipt is never trusted merely because it verifies against its own embedded key.
   */
  getTrustedSignerKeys?: () => ReadonlyArray<KeyObject | string>;
  /** Default PR provider used when a publish call does not pass one. */
  prProvider?: WorkbenchPrProvider;
  /** Plans older than this with no open operation are pruned on load (default 7 days). */
  planRetentionMs?: number;
  /** Called after every persisted checkpoint of an operation (e.g. to bind it to its thread). */
  onOperationCheckpoint?: (op: PublishOperationRecord) => void;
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

const GIT_LOCAL_TIMEOUT_MS = 60_000;
const GIT_NETWORK_TIMEOUT_MS = 120_000;

/**
 * Porcelain `git diff` pinned against user configuration that would change the patch
 * format (noprefix/mnemonicPrefix/relative, textconv and external drivers, colour).
 * The output is applied byte-for-byte to an isolated index, so it must stay canonical.
 */
const RAW_DIFF_ARGS = [
  '-c', 'core.quotepath=false',
  '-c', 'diff.noprefix=false',
  '-c', 'diff.mnemonicPrefix=false',
  '-c', 'diff.relative=false',
  'diff', '-U3', '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative',
  '--src-prefix=a/', '--dst-prefix=b/', 'HEAD', '--',
];

/** Strip userinfo from URLs and secret-looking material before echoing git errors. */
export function redactGitText(text: string): string {
  const noUserinfo = text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1***@');
  return redactSensitiveText(noUserinfo).text;
}

function gitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Never let an inherited repository/index override the worktree we were asked to use.
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR']) {
    delete env[key];
  }
  // Fail instead of blocking on an interactive credential prompt.
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';
  return { ...env, ...(extra ?? {}) };
}

async function runGit(
  cwd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; input?: string; maxBuffer?: number; timeoutMs?: number } = {},
): Promise<string> {
  const fullEnv = gitEnv(opts.env);
  const timeoutMs = opts.timeoutMs ?? GIT_LOCAL_TIMEOUT_MS;
  const subcommand = args.find((a) => !a.startsWith('-') && !a.includes('=')) ?? 'git';
  const fail = (detail: string): Error => new Error(`git ${subcommand} failed: ${redactGitText(detail).slice(0, 2_000)}`);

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
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectOut(fail(`timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      child.stdout.on('data', (c: Buffer) => outChunks.push(c));
      child.stderr.on('data', (c: Buffer) => errChunks.push(c));
      child.on('error', (err) => {
        clearTimeout(timer);
        rejectOut(fail(err.message));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) {
          resolveOut(Buffer.concat(outChunks).toString('utf8'));
        } else {
          rejectOut(fail(`exit ${code}: ${Buffer.concat(errChunks).toString('utf8').trim()}`));
        }
      });
      child.stdin.on('error', () => {
        // Surfaced through the close handler.
      });
      child.stdin.write(opts.input, 'utf8');
      child.stdin.end();
    });
  }

  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      env: fullEnv,
      maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
      windowsHide: true,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; code?: unknown; killed?: boolean; message?: string };
    const detail = e.killed
      ? `timed out after ${timeoutMs} ms`
      : `exit ${String(e.code ?? '?')}: ${(e.stderr ?? e.message ?? '').trim()}`;
    throw fail(detail);
  }
}

async function runGitOptional(cwd: string, args: string[], opts: { timeoutMs?: number } = {}): Promise<string | null> {
  try {
    return await runGit(cwd, args, opts);
  } catch {
    return null;
  }
}

/**
 * A destination must be the name of a remote already configured in the worktree.
 * Arbitrary URLs/paths are refused (no pushing to attacker-chosen remotes) and nothing
 * starting with `-` can reach git's argument parser.
 */
export async function resolveDestinationRemote(worktreePath: string, destination: string): Promise<{ name: string; url: string }> {
  const name = destination.trim();
  if (!name || name.startsWith('-') || !/^[A-Za-z0-9._][A-Za-z0-9._/-]{0,99}$/.test(name)) {
    throw new WorkbenchPublishError(
      400,
      WORKBENCH_PUBLISH_ERROR_CODES.INVALID_DESTINATION,
      'destination must be the name of a git remote configured in the worktree (for example "origin").',
    );
  }
  const remotes = ((await runGitOptional(worktreePath, ['remote'])) ?? '')
    .split(/\r?\n/)
    .map((r) => r.trim())
    .filter(Boolean);
  if (!remotes.includes(name)) {
    throw new WorkbenchPublishError(
      400,
      WORKBENCH_PUBLISH_ERROR_CODES.INVALID_DESTINATION,
      `destination "${name}" is not a configured git remote (known: ${remotes.join(', ') || 'none'}).`,
    );
  }
  const url = ((await runGitOptional(worktreePath, ['remote', 'get-url', name])) ?? '').trim();
  return { name, url };
}

export async function assertValidBaseBranch(worktreePath: string, baseBranch: string): Promise<string> {
  const name = baseBranch.trim() || 'main';
  if (name.startsWith('-') || /[\s\0]/.test(name)) {
    throw new WorkbenchPublishError(400, WORKBENCH_PUBLISH_ERROR_CODES.INVALID_BASE_BRANCH, `Invalid base branch "${name}".`);
  }
  const ok = await runGitOptional(worktreePath, ['check-ref-format', '--branch', name]);
  if (ok === null) {
    throw new WorkbenchPublishError(400, WORKBENCH_PUBLISH_ERROR_CODES.INVALID_BASE_BRANCH, `Invalid base branch "${name}".`);
  }
  return name;
}

function isInsideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/**
 * Untracked selections must be regular files that git itself reports as untracked and
 * not ignored, with no symlink anywhere on the path. Returns the git file mode.
 */
function assertEligibleUntrackedFile(worktreePath: string, posixRel: string, eligible: Set<string>): { absPath: string; mode: '100644' | '100755' } {
  const absPath = assertInsideRoot(worktreePath, posixRel);
  if (!eligible.has(posixRel)) {
    throw new WorkbenchPublishError(
      400,
      WORKBENCH_PUBLISH_ERROR_CODES.UNTRACKED_PATH_NOT_ELIGIBLE,
      `"${posixRel}" is not an untracked, non-ignored file in this worktree.`,
    );
  }
  let st;
  try {
    st = lstatSync(absPath);
  } catch {
    throw new WorkbenchPublishError(
      409,
      WORKBENCH_PUBLISH_ERROR_CODES.SELECTION_DRIFT_DETECTED,
      `Selected untracked file "${posixRel}" no longer exists.`,
    );
  }
  if (!st.isFile()) {
    throw new WorkbenchPublishError(
      400,
      WORKBENCH_PUBLISH_ERROR_CODES.UNTRACKED_PATH_NOT_ELIGIBLE,
      `"${posixRel}" is not a regular file (symlinks and special files cannot be published).`,
    );
  }
  const realRoot = realpathSync(worktreePath);
  if (!isInsideDir(realRoot, realpathSync(absPath))) {
    throw new WorkbenchPublishError(
      400,
      WORKBENCH_PUBLISH_ERROR_CODES.PATH_TRAVERSAL_BLOCKED,
      `"${posixRel}" resolves outside the worktree through a symlinked directory.`,
    );
  }
  const executable = process.platform !== 'win32' && (st.mode & 0o111) !== 0;
  return { absPath, mode: executable ? '100755' : '100644' };
}

async function listEligibleUntracked(worktreePath: string): Promise<Set<string>> {
  const out = (await runGitOptional(worktreePath, ['-c', 'core.quotepath=false', 'ls-files', '-z', '--others', '--exclude-standard'])) ?? '';
  return new Set(out.split('\0').map((s) => toPosix(s)).filter(Boolean));
}

function makeHunkId(filePath: string, header: string, rawLines: string[]): string {
  return createHash('sha256')
    .update(`${filePath}\0${header}\0${rawLines.join('\n')}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

function parseUnifiedDiff(rawDiff: string, maxDisplayChars = DEFAULT_MAX_DISPLAY_HUNK_CHARS): ParsedFileInternal[] {
  if (!rawDiff.trim()) return [];
  // Split on LF only: content lines of CRLF files keep their trailing CR so the raw patch
  // still applies to the exact blobs. CRs are stripped only for display and header parsing.
  const lines = rawDiff.split('\n');
  const files: ParsedFileInternal[] = [];

  let currentFile: ParsedFileInternal | null = null;
  let currentHunk: ParsedHunkInternal | null = null;

  const flushHunk = () => {
    if (!currentFile || !currentHunk) return;
    currentHunk.hunkId = makeHunkId(currentFile.path, currentHunk.header, currentHunk.rawLines);
    const fullText = [currentHunk.header, ...currentHunk.rawLines].join('\n').replace(/\r$/gm, '');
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
      // Prefer the unambiguous ---/+++ headers over the `diff --git a/x b/y` line, which
      // cannot be split reliably when a path itself contains " b/".
      if (line.startsWith('+++ b/')) currentFile.path = line.slice('+++ b/'.length);
      else if (line.startsWith('--- a/') && currentFile.status === 'deleted') currentFile.path = line.slice('--- a/'.length);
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

    const eligibleUntracked = opts.untrackedPaths.length > 0 ? await listEligibleUntracked(opts.worktreePath) : new Set<string>();
    for (const rel of opts.untrackedPaths) {
      const posixRel = toPosix(rel.trim());
      const { absPath, mode } = assertEligibleUntrackedFile(opts.worktreePath, posixRel, eligibleUntracked);
      const blobOid = (await runGit(opts.worktreePath, ['hash-object', '-w', '--', absPath])).trim();
      await runGit(
        opts.worktreePath,
        ['update-index', '--add', '--cacheinfo', `${mode},${blobOid},${posixRel}`],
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
  const remotes = ((await runGitOptional(wt, ['remote'])) ?? '').split(/\r?\n/).map((r) => r.trim()).filter(Boolean);

  const stagedOut = (await runGitOptional(wt, ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only'])) ?? '';
  const stagedPaths = stagedOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const stagedSet = new Set(stagedPaths);

  const rawDiff = await runGit(wt, RAW_DIFF_ARGS);
  const parsedFiles = parseUnifiedDiff(rawDiff);
  const files: WorktreeFileReview[] = parsedFiles.map((f) => ({
    path: f.path,
    status: f.status,
    staged: stagedSet.has(f.path),
    hunks: f.hunks.map(({ rawLines: _omit, ...pub }) => pub),
  }));

  const untrackedPaths = Array.from(await listEligibleUntracked(wt));
  const untrackedFiles: WorktreeUntrackedReview[] = [];
  for (const rel of untrackedPaths) {
    const abs = join(wt, rel);
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      continue;
    }
    // Never follow symlinks or read special files into the review preview.
    if (!st.isFile()) continue;
    const rawBuf = readFileSync(abs);
    const truncated = rawBuf.byteLength > DEFAULT_MAX_UNTRACKED_PREVIEW_BYTES;
    const previewRaw = rawBuf.subarray(0, DEFAULT_MAX_UNTRACKED_PREVIEW_BYTES).toString('utf8');
    const redacted = redactSensitiveText(previewRaw);
    untrackedFiles.push({
      path: toPosix(rel),
      bytes: st.size,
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
    remoteUrl: remoteUrl ? redactGitText(remoteUrl) : null,
    remotes,
    files,
    untrackedFiles,
    stagedPaths,
    inspectedAt: new Date().toISOString(),
  };
}

/**
 * Parse trusted signer keys from configuration text: one or more SPKI PEM blocks, a JSON
 * array of PEM/hex/JWK entries, or whitespace/comma separated hex keys.
 */
export function parseTrustedSignerKeys(raw: string | undefined | null): string[] {
  const text = (raw ?? '').replace(/\\n/g, '\n').trim();
  if (!text) return [];
  const pemBlocks = text.match(/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/g);
  if (pemBlocks && pemBlocks.length > 0) return pemBlocks.map((b) => b.trim());
  if (text.startsWith('[')) {
    try {
      const arr = JSON.parse(text) as unknown[];
      return arr
        .map((v) => (typeof v === 'string' ? v.trim() : v && typeof v === 'object' ? JSON.stringify(v) : ''))
        .filter(Boolean);
    } catch {
      return [];
    }
  }
  if (text.startsWith('{')) return [text];
  return text.split(/[\s,]+/).map((k) => k.trim()).filter((k) => /^[0-9a-fA-F]{64,}$/.test(k));
}

const DEFAULT_PLAN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * True when an operation needs nothing more from the coordinator: it completed, was discarded, or
 * rests at `pushed` with the PR left to the operator (`manual_required`). Settled operations are not
 * recoverable, keep no plan alive, and never block a new publication.
 */
export function isSettledOperation(op: Pick<PublishOperationRecord, 'stage' | 'abandonedAt' | 'prStatus'>): boolean {
  return op.stage === 'completed' || Boolean(op.abandonedAt) || (op.stage === 'pushed' && op.prStatus === 'manual_required');
}

/**
 * SHA of `refs/heads/<branch>` on the destination's PUSH url (where publication pushes; it can
 * differ from the fetch url), or null when the branch is absent there. Throws when the remote cannot
 * be queried, so a caller never mistakes "unreachable" for "absent".
 */
async function remoteBranchSha(worktreePath: string, destination: string, branch: string): Promise<string | null> {
  const pushUrl = (await runGit(worktreePath, ['remote', 'get-url', '--push', destination])).trim();
  if (!pushUrl) throw new Error(`remote "${destination}" has no URL`);
  const ref = `refs/heads/${branch}`;
  const out = await runGit(worktreePath, ['ls-remote', '--', pushUrl, ref], { timeoutMs: GIT_NETWORK_TIMEOUT_MS });
  for (const line of out.split(/\r?\n/)) {
    const [sha, name] = line.trim().split(/\s+/);
    if (name === ref && sha) return sha;
  }
  return null;
}

export class WorkbenchPublicationCoordinator {
  private readonly stateFile: string;
  private state: PersistedState;
  private readonly options: WorkbenchPublicationOptions;
  /** Single-flight guard: one publish pipeline per operationId at a time. */
  private readonly inflight = new Map<string, Promise<PublishOperationRecord>>();
  /** Operations whose abandon is checking the remote right now (no resume/publish may start). */
  private readonly abandoning = new Set<string>();

  constructor(stateDir: string, options: WorkbenchPublicationOptions = {}) {
    mkdirSync(stateDir, { recursive: true });
    this.stateFile = join(resolve(stateDir), 'workbench-publications.json');
    this.options = options;
    this.state = this.loadState();
    if (this.prunePlans()) this.persist();
  }

  /** True when at least one trusted DecisionReceipt signer key is configured. */
  hasTrustedSigners(): boolean {
    return (this.options.getTrustedSignerKeys?.() ?? []).length > 0;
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
    } catch (err) {
      // Never silently drop checkpoints: keep the unreadable file for recovery and say so.
      const quarantined = `${this.stateFile}.corrupt-${Date.now()}`;
      try {
        renameSync(this.stateFile, quarantined);
      } catch {
        // Best effort; continue with empty state.
      }
      console.warn(
        `[workbench-publisher] State file was unreadable (${err instanceof Error ? err.message : String(err)}); `
          + `moved to ${quarantined}. Publication checkpoints in it are not loaded.`,
      );
      return { plans: {}, operations: {} };
    }
  }

  private prunePlans(nowMs = Date.now()): boolean {
    const retention = this.options.planRetentionMs ?? DEFAULT_PLAN_RETENTION_MS;
    const referenced = new Set(
      Object.values(this.state.operations)
        .filter((op) => !isSettledOperation(op))
        .map((op) => op.planId),
    );
    let changed = false;
    for (const [planId, plan] of Object.entries(this.state.plans)) {
      const created = Date.parse(plan.createdAt);
      if (!referenced.has(planId) && Number.isFinite(created) && nowMs - created > retention) {
        delete this.state.plans[planId];
        changed = true;
      }
    }
    return changed;
  }

  private persist(): void {
    const dir = dirname(this.stateFile);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.stateFile}.${randomUUID()}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(this.state, null, 2)}\n`, null, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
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

    const rawDiff = await runGit(wt, RAW_DIFF_ARGS);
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

  /** Only the coordinator can supply the immutable selection behind a project review. */
  async projectSelection(threadId: string, planId: string, worktreePath: string): Promise<SelectionPlan> {
    const plan = this.requirePlan(threadId, planId);
    if (realpathSync(plan.worktreePath) !== realpathSync(worktreePath)) {
      throw new WorkbenchPublishError(409, WORKBENCH_PUBLISH_ERROR_CODES.TREE_OID_MISMATCH, 'Selection belongs to another worktree.');
    }
    await this.assertPlanMatchesLiveWorktree(plan);
    return structuredClone(plan);
  }

  /** Reject different push/fetch targets, fan-out and unsupported providers before a Project write. */
  async projectDestination(plan: SelectionPlan, destination: string, base: string, requireReady = false) {
    const { name, url } = await resolveDestinationRemote(plan.worktreePath, destination);
    const push = (await runGit(plan.worktreePath, ['remote', 'get-url', '--push', '--all', name])).trim();
    const provider = this.options.prProvider;
    const repo = provider?.repositoryUrl?.(url);
    if (!provider || !repo || push !== url || /[\r\n]/.test(push)) {
      throw new WorkbenchPublishError(409, 'PROJECT_DESTINATION_MISMATCH', 'Choose one supported Git remote with identical fetch and push URLs.');
    }
    if (requireReady && (!(await provider.supports({ remoteUrl: url }))
        || await remoteBranchSha(plan.worktreePath, name, base) !== plan.expectedHead)) {
      throw new WorkbenchPublishError(409, 'PROJECT_BASE_CHANGED', 'Check provider credentials and refresh the assignment against the current remote base.');
    }
    return repo;
  }

  /** Reconcile a persisted project operation without running the push/create pipeline. */
  async recoverProjectDraft(threadId: string, operationId: string, planId: string,
    approvedTerms?: string | null, receiptDigest?: string | null) {
    const op = this.getOperation(threadId, operationId);
    if (!op?.project || !op.draft || !op.commitSha || !op.publishTerms || !op.decisionReceipt
        || !['pushed', 'completed'].includes(op.stage) || op.abandonedAt || this.inflight.has(operationId)
        || op.planId !== planId || op.termsDigest !== approvedTerms || op.receiptDigest !== receiptDigest
        || op.decisionReceipt.payload_digest !== receiptDigest) return null;
    const plan = this.requirePlan(threadId, planId);
    if (plan.treeOid !== op.treeOid || plan.expectedHead !== op.publishTerms.sourceHeadSha
        || op.destination !== op.publishTerms.destination || op.baseBranch !== op.publishTerms.baseBranch
        || op.publishTerms.planId !== planId || op.publishTerms.treeOid !== op.treeOid) return null;
    const workbenchTermsDigest = computeRequestTermsDigest({ title: op.publishTerms.prTitle,
      category: 'workbench_git_pr', terms: op.publishTerms as unknown as Record<string, unknown> });
    if (computeDraftPrApprovalTermsDigest({ ...op.project, workbenchTermsDigest }) !== approvedTerms) return null;
    this.verifyReceipt(op.decisionReceipt, plan, approvedTerms, op.project);
    if (await this.projectDestination(plan, op.destination, op.baseBranch) !== op.project.targetRepo) return null;
    const remote = await resolveDestinationRemote(plan.worktreePath, op.destination);
    const provider = this.options.prProvider;
    if (!provider || !(await provider.supports({ remoteUrl: remote.url }))) return null;
    const found = await provider.findExistingPr({ destination: op.destination, remoteUrl: remote.url,
      headBranch: op.publishBranch, headSha: op.commitSha, baseBranch: op.baseBranch, draft: true });
    if (!found || this.inflight.has(operationId) || (op.prNumber && op.prNumber !== found.prNumber)) return null;
    op.prUrl = found.prUrl;
    op.prNumber = found.prNumber;
    op.stage = 'completed';
    op.prStatus = 'reconciled';
    op.reconciliationStatus = 'reconciled_existing_pr';
    op.updatedAt = new Date().toISOString();
    this.checkpoint(op);
    return { operation: op, files: plan.filesAffected };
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
    const rawDiff = await runGit(plan.worktreePath, RAW_DIFF_ARGS);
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

  private async buildPublishTerms(plan: SelectionPlan, input: {
    destination: string;
    baseBranch: string;
    commitMessage: string;
    prTitle?: string;
  }, opts: { reusePreviewBaseSha: boolean }): Promise<{ publishTerms: PrPublishTerms; termsDigest: string; remoteUrl: string }> {
    const remote = await resolveDestinationRemote(plan.worktreePath, input.destination);
    const baseBranch = await assertValidBaseBranch(plan.worktreePath, input.baseBranch);
    const resolveBaseSha = async () =>
      (await runGitOptional(plan.worktreePath, ['rev-parse', '--verify', '--end-of-options', baseBranch]))?.trim() || plan.expectedHead;
    const baseSha = opts.reusePreviewBaseSha && plan.lastPreview && plan.lastPreview.baseBranch === baseBranch
      ? plan.lastPreview.baseSha
      : await resolveBaseSha();
    const commitMessage = input.commitMessage.trim();
    if (!commitMessage) {
      throw new WorkbenchPublishError(400, WORKBENCH_PUBLISH_ERROR_CODES.EMPTY_SELECTION, 'commitMessage is required.');
    }
    const prTitle = (input.prTitle?.trim() || commitMessage.split('\n')[0]).slice(0, 160);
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
      destination: remote.name,
    };
    const termsDigest = computeRequestTermsDigest({
      title: prTitle,
      category: 'workbench_git_pr',
      terms: publishTerms as unknown as Record<string, unknown>,
    });
    return { publishTerms, termsDigest, remoteUrl: remote.url };
  }

  async previewPrPublication(input: {
    threadId: string;
    planId: string;
    destination: string;
    baseBranch: string;
    commitMessage: string;
    prTitle?: string;
  }): Promise<PrPreviewResult & { trustedSignerConfigured: boolean }> {
    const plan = this.requirePlan(input.threadId, input.planId);
    await this.assertPlanMatchesLiveWorktree(plan);
    const { publishTerms, termsDigest } = await this.buildPublishTerms(plan, input, { reusePreviewBaseSha: false });

    plan.lastPreview = {
      destination: publishTerms.destination,
      baseBranch: publishTerms.baseBranch,
      baseSha: publishTerms.baseSha,
      commitMessage: publishTerms.commitMessage,
      prTitle: publishTerms.prTitle,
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
      trustedSignerConfigured: this.hasTrustedSigners(),
    };
  }

  /** Fail-closed receipt verification against the configured trusted signer set. */
  private verifyReceipt(receipt: DecisionReceipt | undefined | null, plan: SelectionPlan, termsDigest: string, project?: ProjectPublicationBinding): DecisionReceipt {
    if (!receipt || typeof receipt !== 'object' || !receipt.signer || !receipt.signature) {
      throw new WorkbenchPublishError(
        403,
        WORKBENCH_PUBLISH_ERROR_CODES.GOVERNANCE_RECEIPT_NON_REMOVABLE,
        'PR publication requires a signed DecisionReceipt bound to the exact termsDigest.',
      );
    }
    const trustedPublicKeys = this.options.getTrustedSignerKeys?.() ?? [];
    if (trustedPublicKeys.length === 0) {
      throw new WorkbenchPublishError(
        403,
        WORKBENCH_PUBLISH_ERROR_CODES.NO_TRUSTED_SIGNERS_CONFIGURED,
        'No trusted DecisionReceipt signer is configured. Set AGENT_OS_WORKBENCH_TRUSTED_SIGNERS (or AGENT_OS_APPROVER_PUBKEY_PEM) to the approver public key(s).',
      );
    }
    // Binding: the receipt must approve exactly this plan, thread and terms. decided_by /
    // decided_at are attested by the trusted signature below, not compared to themselves.
    const binding = validateDecisionReceiptBinding(
      receipt,
      {
        version: 1,
        request_id: project ? 'draft_pr_' + project.operationId : plan.planId,
        lobby_id: project?.lobbyId ?? 'local',
        decision: 'approved',
        agent_id: project?.workerId ?? plan.threadId,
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
    const sigCheck = verifyDecisionReceipt(receipt, {
      expectedTermsDigest: termsDigest,
      trustedPublicKeys,
      requireTrustedSigner: true,
    });
    if (!sigCheck.valid) {
      throw new WorkbenchPublishError(
        403,
        WORKBENCH_PUBLISH_ERROR_CODES.INVALID_DECISION_RECEIPT,
        `Receipt signature invalid: ${sigCheck.reason ?? 'unknown'}`,
      );
    }
    return receipt;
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
    draft?: boolean;
    project?: ProjectPublicationBinding;
    assertCurrent?: () => void;
  }): Promise<PublishOperationRecord> {
    const operationId = input.operationId.trim();
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) {
      throw new WorkbenchPublishError(400, WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_ID_CONFLICT, 'operationId must be 1-128 characters of [A-Za-z0-9._:-].');
    }
    const plan = this.requirePlan(input.threadId, input.planId);
    if (plan.treeOid !== input.treeOid) {
      throw new WorkbenchPublishError(
        409,
        WORKBENCH_PUBLISH_ERROR_CODES.TREE_OID_MISMATCH,
        `Requested treeOid ${input.treeOid} does not match immutable plan treeOid ${plan.treeOid}.`,
      );
    }

    const { publishTerms, termsDigest: workbenchTermsDigest, remoteUrl } = await this.buildPublishTerms(plan, input, { reusePreviewBaseSha: true });
    const project = input.project;
    if (project && (input.draft !== true || input.prProvider || !input.assertCurrent
        || project.targetBaseBranch !== publishTerms.baseBranch || publishTerms.baseSha !== plan.expectedHead
        || await this.projectDestination(plan, input.destination, input.baseBranch) !== project.targetRepo)) {
      throw new WorkbenchPublishError(409, 'PROJECT_DESTINATION_MISMATCH', 'Refresh this Project selection and its destination.');
    }
    const termsDigest = project ? computeDraftPrApprovalTermsDigest({ ...project, workbenchTermsDigest }) : workbenchTermsDigest;

    // 1. Fail-closed cryptographic receipt verification against trusted signers only.
    const receipt = this.verifyReceipt(input.decisionReceipt, plan, termsDigest, project);

    // 2. Idempotency & conflict detection on the persisted checkpoint.
    const existing = this.state.operations[operationId];
    if (existing) {
      if (
        existing.termsDigest !== termsDigest
        || Boolean(existing.draft) !== Boolean(input.draft)
        || existing.treeOid !== input.treeOid
        || existing.planId !== input.planId
        || existing.threadId !== input.threadId
      ) {
        throw new WorkbenchPublishError(
          409,
          WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_ID_CONFLICT,
          `operationId "${operationId}" is already bound to different publication terms.`,
        );
      }
      if (existing.stage === 'completed') {
        return { ...existing };
      }
      if (existing.abandonedAt) {
        throw new WorkbenchPublishError(
          409,
          WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_ID_CONFLICT,
          `operationId "${operationId}" was discarded; stage the selection again.`,
        );
      }
    } else {
      // An interrupted operation on the same plan must be resumed, not replaced: a new
      // operationId would publish to a different branch and could open a second PR.
      const open = this.findUnfinishedOperationForPlan(plan.planId);
      if (open) {
        throw new WorkbenchPublishError(
          409,
          WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_IN_PROGRESS,
          `Selection plan "${plan.planId}" already has an unfinished publication (${open.operationId}, stage "${open.stage}"). Resume or reconcile it instead of starting another.`,
          { operationId: open.operationId, stage: open.stage },
        );
      }
      // Re-staging gives a new plan (and a new branch), so the same check per thread keeps a
      // re-staged selection from publishing a second branch/PR next to an unfinished one.
      const openInThread = this.findUnfinishedOperationForThread(plan.threadId);
      if (openInThread) {
        throw new WorkbenchPublishError(
          409,
          WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_IN_PROGRESS,
          `Thread "${plan.threadId}" already has an unfinished publication (${openInThread.operationId}, stage "${openInThread.stage}"). Resume, reconcile or discard it before publishing another selection.`,
          { operationId: openInThread.operationId, stage: openInThread.stage },
        );
      }
    }
    if (this.abandoning.has(operationId)) {
      throw new WorkbenchPublishError(409, WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_IN_PROGRESS, `Operation "${operationId}" is being discarded.`);
    }

    // 3. Single flight: a concurrent retry of the same operation joins the running pipeline.
    const running = this.inflight.get(operationId);
    if (running) {
      return { ...(await running) };
    }
    const pipeline = this.runPublishPipeline({
      operationId,
      plan,
      publishTerms,
      termsDigest,
      remoteUrl,
      receipt,
      existing,
      prProvider: input.prProvider ?? this.options.prProvider,
      draft: input.draft, project, assertCurrent: input.assertCurrent,
    });
    this.inflight.set(operationId, pipeline);
    try {
      return { ...(await pipeline) };
    } finally {
      this.inflight.delete(operationId);
    }
  }

  /**
   * An operation on `planId` that started but neither completed nor rests at `pushed` with a
   * manual PR (where no PR was opened), and was not discarded.
   */
  private findUnfinishedOperationForPlan(planId: string): PublishOperationRecord | null {
    for (const op of Object.values(this.state.operations)) {
      if (op.planId !== planId || isSettledOperation(op)) continue;
      return op;
    }
    return null;
  }

  /** Same as above, across every plan of a thread. */
  private findUnfinishedOperationForThread(threadId: string): PublishOperationRecord | null {
    for (const op of Object.values(this.state.operations)) {
      if (op.threadId !== threadId || isSettledOperation(op)) continue;
      return op;
    }
    return null;
  }

  /** Terms for an operation: the persisted ones, or (older records) rebuilt from the op and plan. */
  private storedTermsFor(op: PublishOperationRecord, plan: SelectionPlan): PrPublishTerms | null {
    if (op.publishTerms) return op.publishTerms;
    if (!plan.lastPreview || plan.lastPreview.baseBranch !== op.baseBranch) return null;
    return {
      planId: plan.planId,
      threadId: plan.threadId,
      sourceBranch: plan.branch,
      sourceHeadSha: plan.expectedHead,
      baseBranch: op.baseBranch,
      baseSha: plan.lastPreview.baseSha,
      treeOid: plan.treeOid,
      commitMessage: op.commitMessage,
      prTitle: op.prTitle,
      destination: op.destination,
    };
  }

  /** Why stored terms cannot be resumed as-is, or null when they still describe the operation. */
  private termsDriftReason(op: PublishOperationRecord, plan: SelectionPlan, terms: PrPublishTerms | null): string | null {
    if (!terms) return 'The approved terms for this operation are not on file.';
    const mismatch = (
      terms.planId !== plan.planId
      || terms.threadId !== op.threadId
      || plan.threadId !== op.threadId
      || terms.treeOid !== plan.treeOid
      || terms.treeOid !== op.treeOid
      || terms.sourceHeadSha !== plan.expectedHead
      || terms.sourceBranch !== plan.branch
      || terms.destination !== op.destination
      || terms.baseBranch !== op.baseBranch
      || terms.commitMessage !== op.commitMessage
      || terms.prTitle !== op.prTitle
    );
    if (mismatch) return 'The stored terms no longer match the operation and its staged plan.';
    const digest = computeRequestTermsDigest({
      title: terms.prTitle,
      category: 'workbench_git_pr',
      terms: terms as unknown as Record<string, unknown>,
    });
    if (digest !== op.termsDigest) return 'The stored terms no longer hash to the approved termsDigest.';
    return null;
  }

  /**
   * Terms a fresh approval would cover when the stored ones drifted: rebuilt from the operation
   * itself (same plan, tree, destination, base branch, message and title), so the operation keeps
   * its id and publication branch. Null when they cannot be rebuilt (e.g. the remote is gone).
   */
  private async rebuildTermsFor(op: PublishOperationRecord, plan: SelectionPlan): Promise<{ publishTerms: PrPublishTerms; termsDigest: string; remoteUrl: string } | null> {
    if (plan.treeOid !== op.treeOid || plan.threadId !== op.threadId) return null;
    try {
      return await this.buildPublishTerms(
        plan,
        { destination: op.destination, baseBranch: op.baseBranch, commitMessage: op.commitMessage, prTitle: op.prTitle },
        { reusePreviewBaseSha: true },
      );
    } catch {
      return null;
    }
  }

  /**
   * Pushed publications whose PR the operator must open by hand (no PR provider served the remote),
   * newest first, until the operator dismisses the notice. These are settled, not recoverable.
   */
  listManualPrOperations(threadId: string): PublicPublishOperation[] {
    return Object.values(this.state.operations)
      .filter((op) => op.threadId === threadId && !op.abandonedAt && op.stage === 'pushed' && op.prStatus === 'manual_required' && !op.manualPrAcknowledgedAt)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(toPublicOperation);
  }

  /**
   * The operator takes over the PR of a pushed operation: it becomes (or stays) `manual_required`,
   * which is terminal, and the notice is dismissed. Only `pushed` operations qualify: one that never
   * reached the remote is discarded with `abandonOperation`, a completed one has its PR already.
   */
  acknowledgeManualPr(threadId: string, operationId: string): PublishOperationRecord {
    const op = this.state.operations[operationId];
    if (!op || op.threadId !== threadId) {
      throw new WorkbenchPublishError(404, WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_NOT_FOUND, `Operation "${operationId}" not found for thread "${threadId}".`);
    }
    if (this.inflight.has(operationId) || this.abandoning.has(operationId)) {
      throw new WorkbenchPublishError(409, WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_IN_PROGRESS, `Operation "${operationId}" is running.`);
    }
    if (op.stage !== 'pushed' || op.abandonedAt) {
      throw new WorkbenchPublishError(
        409,
        WORKBENCH_PUBLISH_ERROR_CODES.PUBLICATION_NOT_ACKNOWLEDGEABLE,
        op.stage === 'completed'
          ? `Operation "${operationId}" already has its PR; nothing to hand off.`
          : `Operation "${operationId}" has not pushed its branch (stage "${op.stage}"); resume or discard it instead.`,
        { operationId, stage: op.stage },
      );
    }
    if (op.manualPrAcknowledgedAt) return { ...op };
    op.prStatus = 'manual_required';
    op.manualPrAcknowledgedAt = new Date().toISOString();
    op.updatedAt = op.manualPrAcknowledgedAt;
    this.checkpoint(op);
    return { ...op };
  }

  /** Unsettled operations of a thread (newest first) with their plan and approved terms. */
  async listRecoverableOperations(threadId: string): Promise<RecoverablePublication[]> {
    const ops = Object.values(this.state.operations)
      .filter((op) => op.threadId === threadId && !isSettledOperation(op))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const out: RecoverablePublication[] = [];
    for (const op of ops) {
      const plan = this.state.plans[op.planId];
      let terms = plan ? this.storedTermsFor(op, plan) : op.publishTerms ?? null;
      let termsDigest = op.termsDigest;
      let blocker: RecoverablePublication['blocker'] = 'none';
      let blockedReason: string | null = null;
      if (!plan) {
        blocker = 'plan-missing';
        blockedReason = 'The staged plan for this operation is no longer on file; stage the selection again.';
      } else {
        const drift = this.termsDriftReason(op, plan, terms);
        if (drift) {
          // Offer the terms a fresh approval would cover for this same operation.
          const rebuilt = await this.rebuildTermsFor(op, plan);
          if (rebuilt && rebuilt.termsDigest === op.termsDigest && op.decisionReceipt) {
            terms = rebuilt.publishTerms; // stored copy was stale, the approved digest still holds
          } else {
            blocker = rebuilt ? 'drift' : 'plan-missing';
            blockedReason = rebuilt
              ? `${drift} Approve the current terms for this same operation to resume it.`
              : `${drift} The terms cannot be rebuilt (destination or base branch no longer valid); stage the selection again.`;
            terms = rebuilt?.publishTerms ?? terms;
            termsDigest = rebuilt?.termsDigest ?? termsDigest;
          }
        }
        if (blocker === 'none') {
          if (!op.decisionReceipt) {
            blocker = 'approval';
            blockedReason = 'No approval is on file for these terms; sign them again to resume.';
          } else {
            try {
              this.verifyReceipt(op.decisionReceipt, plan, op.termsDigest);
            } catch (err) {
              blocker = 'approval';
              blockedReason = `The approval on file no longer verifies (${err instanceof WorkbenchPublishError ? err.code : 'invalid'}); sign the same terms again to resume.`;
            }
          }
        }
      }
      out.push({
        operation: toPublicOperation(op),
        plan: plan
          ? {
              planId: plan.planId,
              threadId: plan.threadId,
              branch: plan.branch,
              expectedHead: plan.expectedHead,
              hunkIds: [...plan.hunkIds],
              untrackedPaths: [...plan.untrackedPaths],
              treeOid: plan.treeOid,
              filesAffected: [...plan.filesAffected],
              createdAt: plan.createdAt,
            }
          : null,
        publishTerms: terms,
        termsDigest,
        resumable: blocker === 'none',
        blocker,
        abandonable: op.stage === 'pending' || op.stage === 'committed',
        blockedReason,
      });
    }
    return out;
  }

  /**
   * Resume an interrupted publication from its persisted checkpoint, using the approved terms and
   * receipt on file, or a fresh receipt. A fresh receipt must cover the operation's own terms (the
   * stored ones, or, after drift, the ones rebuilt from the operation itself). It never re-stages and
   * never picks a new operation id, so it can only ever target the operation's original branch.
   */
  async resumeOperation(input: {
    threadId: string;
    operationId: string;
    decisionReceipt?: DecisionReceipt | null;
    prProvider?: WorkbenchPrProvider;
  }): Promise<PublishOperationRecord> {
    const op = this.state.operations[input.operationId];
    if (!op || op.threadId !== input.threadId) {
      throw new WorkbenchPublishError(404, WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_NOT_FOUND, `Operation "${input.operationId}" not found for thread "${input.threadId}".`);
    }
    if (op.project) throw new WorkbenchPublishError(409, 'PROJECT_REVIEW_REQUIRED', 'Resume through Projects.');
    if (op.stage === 'completed') return { ...op };
    if (op.abandonedAt) {
      throw new WorkbenchPublishError(409, WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_ID_CONFLICT, `Operation "${op.operationId}" was discarded.`);
    }
    const plan = this.state.plans[op.planId];
    if (!plan) {
      throw new WorkbenchPublishError(
        409,
        WORKBENCH_PUBLISH_ERROR_CODES.PUBLICATION_PLAN_MISSING,
        `The staged plan "${op.planId}" for operation "${op.operationId}" is no longer on file; it cannot be resumed.`,
        { operationId: op.operationId, stage: op.stage, publishBranch: op.publishBranch },
      );
    }
    const fresh = input.decisionReceipt ?? null;
    let terms = this.storedTermsFor(op, plan);
    let termsDigest = op.termsDigest;
    let remoteUrl: string | null = null;
    const drift = this.termsDriftReason(op, plan, terms);
    if (drift) {
      const rebuilt = await this.rebuildTermsFor(op, plan);
      if (!rebuilt) {
        throw new WorkbenchPublishError(
          409,
          WORKBENCH_PUBLISH_ERROR_CODES.PUBLICATION_PLAN_MISSING,
          `${drift} The terms cannot be rebuilt (destination or base branch no longer valid); stage the selection again.`,
          { operationId: op.operationId, stage: op.stage, publishBranch: op.publishBranch },
        );
      }
      const sameDigest = rebuilt.termsDigest === op.termsDigest;
      if (!sameDigest && (!fresh || fresh.payload?.terms_digest !== rebuilt.termsDigest)) {
        throw new WorkbenchPublishError(
          409,
          WORKBENCH_PUBLISH_ERROR_CODES.PUBLICATION_TERMS_DRIFT,
          `${drift} Approve the current terms for this same operation (termsDigest ${rebuilt.termsDigest.slice(0, 12)}…) to resume it.`,
          {
            operationId: op.operationId,
            stage: op.stage,
            publishBranch: op.publishBranch,
            approvalRequired: true,
            termsDigest: rebuilt.termsDigest,
            publishTerms: rebuilt.publishTerms,
          },
        );
      }
      terms = rebuilt.publishTerms;
      termsDigest = rebuilt.termsDigest;
      remoteUrl = rebuilt.remoteUrl;
    }
    if (!terms) throw new WorkbenchPublishError(409, WORKBENCH_PUBLISH_ERROR_CODES.PUBLICATION_TERMS_DRIFT, 'Terms unavailable.');
    if (remoteUrl === null) {
      try {
        remoteUrl = (await resolveDestinationRemote(plan.worktreePath, terms.destination)).url;
      } catch (err) {
        throw new WorkbenchPublishError(
          409,
          WORKBENCH_PUBLISH_ERROR_CODES.PUBLICATION_PLAN_MISSING,
          `The approved destination "${terms.destination}" is no longer usable (${err instanceof Error ? err.message : String(err)}).`,
          { operationId: op.operationId, stage: op.stage, publishBranch: op.publishBranch },
        );
      }
    }
    const candidate = fresh ?? (termsDigest === op.termsDigest ? op.decisionReceipt ?? null : null);
    if (!candidate) {
      throw new WorkbenchPublishError(
        409,
        WORKBENCH_PUBLISH_ERROR_CODES.PUBLICATION_APPROVAL_REQUIRED,
        'No approval is on file for this operation. Sign the same terms again to resume it.',
        { operationId: op.operationId, stage: op.stage, termsDigest, publishTerms: terms },
      );
    }
    let receipt: DecisionReceipt;
    try {
      receipt = this.verifyReceipt(candidate, plan, termsDigest);
    } catch (err) {
      if (fresh || !(err instanceof WorkbenchPublishError)) throw err;
      // The approval on file no longer verifies (e.g. the trusted signer was rotated).
      throw new WorkbenchPublishError(
        409,
        WORKBENCH_PUBLISH_ERROR_CODES.PUBLICATION_APPROVAL_REQUIRED,
        `The approval on file no longer verifies (${err.code}). Sign the same terms again to resume.`,
        { operationId: op.operationId, stage: op.stage, termsDigest, publishTerms: terms },
      );
    }

    const running = this.inflight.get(op.operationId);
    if (running) return { ...(await running) };
    // State may have changed while the checks above awaited git.
    if (this.abandoning.has(op.operationId)) {
      throw new WorkbenchPublishError(409, WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_IN_PROGRESS, `Operation "${op.operationId}" is being discarded.`);
    }
    if (op.abandonedAt) {
      throw new WorkbenchPublishError(409, WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_ID_CONFLICT, `Operation "${op.operationId}" was discarded.`);
    }
    const pipeline = this.runPublishPipeline({
      operationId: op.operationId,
      plan,
      publishTerms: terms,
      termsDigest,
      remoteUrl,
      receipt,
      existing: op,
      draft: op.draft,
      prProvider: input.prProvider ?? this.options.prProvider,
    });
    this.inflight.set(op.operationId, pipeline);
    try {
      return { ...(await pipeline) };
    } finally {
      this.inflight.delete(op.operationId);
    }
  }

  /**
   * Discard an operation that never reached the remote (stage `pending` or `committed`).
   *
   * A `committed` operation may have pushed right before a crash (the `pushed` checkpoint is
   * written after `git push` returns), so its branch is looked up on the destination first:
   * - present at this operation's commit: the operation is reconciled to `pushed` (resume it to
   *   open the PR) and the discard is refused with `PUBLICATION_NOT_ABANDONABLE`, `reconciled: true`;
   * - present at another commit: refused, nothing changes;
   * - the remote cannot be queried: refused with `PUBLICATION_REMOTE_UNVERIFIED` (retry later).
   */
  async abandonOperation(threadId: string, operationId: string): Promise<PublishOperationRecord> {
    const op = this.state.operations[operationId];
    if (!op || op.threadId !== threadId) {
      throw new WorkbenchPublishError(404, WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_NOT_FOUND, `Operation "${operationId}" not found for thread "${threadId}".`);
    }
    if (op.abandonedAt) return { ...op };
    if (this.inflight.has(operationId) || this.abandoning.has(operationId)) {
      throw new WorkbenchPublishError(409, WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_IN_PROGRESS, `Operation "${operationId}" is running.`);
    }
    const notAbandonable = (stage: string) => new WorkbenchPublishError(
      409,
      WORKBENCH_PUBLISH_ERROR_CODES.PUBLICATION_NOT_ABANDONABLE,
      `Operation "${operationId}" already pushed ${op.publishBranch}; resume or reconcile it instead.`,
      { operationId, stage },
    );
    if (op.stage !== 'pending' && op.stage !== 'committed') throw notAbandonable(op.stage);
    if (op.stage === 'committed') {
      this.abandoning.add(operationId);
      try {
        const worktreePath = this.state.plans[op.planId]?.worktreePath ?? op.worktreePath;
        let remoteSha: string | null;
        try {
          if (!worktreePath) throw new Error('the worktree this operation published from is not on file');
          await resolveDestinationRemote(worktreePath, op.destination);
          remoteSha = await remoteBranchSha(worktreePath, op.destination, op.publishBranch);
        } catch (err) {
          throw new WorkbenchPublishError(
            503,
            WORKBENCH_PUBLISH_ERROR_CODES.PUBLICATION_REMOTE_UNVERIFIED,
            `Could not check whether ${op.publishBranch} reached "${op.destination}" (${redactGitText(err instanceof Error ? err.message : String(err)).slice(0, 300)}). `
              + (worktreePath
                ? 'Nothing was discarded. Make sure the remote is reachable and try again.'
                : `Nothing was discarded. Check "${op.destination}" for that branch yourself.`),
            { operationId, stage: op.stage, publishBranch: op.publishBranch, retryable: Boolean(worktreePath) },
          );
        }
        // Re-read: a resume may have run while the remote was queried.
        if (op.abandonedAt) return { ...op };
        if (this.inflight.has(operationId) || op.stage !== 'committed') {
          throw new WorkbenchPublishError(409, WORKBENCH_PUBLISH_ERROR_CODES.OPERATION_IN_PROGRESS, `Operation "${operationId}" changed while it was being discarded (stage "${op.stage}").`);
        }
        if (remoteSha !== null && remoteSha === op.commitSha) {
          op.stage = 'pushed';
          op.reconciliationStatus = 'reconciled_existing_push';
          op.updatedAt = new Date().toISOString();
          this.checkpoint(op);
          throw new WorkbenchPublishError(
            409,
            WORKBENCH_PUBLISH_ERROR_CODES.PUBLICATION_NOT_ABANDONABLE,
            `${op.publishBranch} is already on "${op.destination}" (the push finished before it was recorded). The operation was moved to "pushed"; resume it to open the PR, nothing was discarded.`,
            { operationId, stage: op.stage, publishBranch: op.publishBranch, reconciled: true },
          );
        }
        if (remoteSha !== null) {
          throw new WorkbenchPublishError(
            409,
            WORKBENCH_PUBLISH_ERROR_CODES.PUBLICATION_NOT_ABANDONABLE,
            `${op.publishBranch} exists on "${op.destination}" at ${remoteSha.slice(0, 12)}, which is not this operation's commit. Nothing was discarded; inspect or delete that remote branch, then try again.`,
            { operationId, stage: op.stage, publishBranch: op.publishBranch, remoteSha },
          );
        }
      } finally {
        this.abandoning.delete(operationId);
      }
    }
    op.abandonedAt = new Date().toISOString();
    op.updatedAt = op.abandonedAt;
    this.checkpoint(op);
    return { ...op };
  }

  private checkpoint(op: PublishOperationRecord): void {
    this.persist();
    try {
      this.options.onOperationCheckpoint?.(op);
    } catch (err) {
      console.warn(`[workbench-publisher] checkpoint hook failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async runPublishPipeline(ctx: {
    operationId: string;
    plan: SelectionPlan;
    publishTerms: PrPublishTerms;
    termsDigest: string;
    remoteUrl: string;
    receipt: DecisionReceipt;
    existing: PublishOperationRecord | undefined;
    prProvider: WorkbenchPrProvider | undefined;
    draft?: boolean;
    project?: ProjectPublicationBinding;
    assertCurrent?: () => void;
  }): Promise<PublishOperationRecord> {
    const { plan, publishTerms, termsDigest, receipt } = ctx;
    const destination = publishTerms.destination;
    const baseBranch = publishTerms.baseBranch;
    // One branch per operation, so a second approved operation on the same plan never
    // force-pushes over (or is rejected by) the first one's branch.
    const opSuffix = createHash('sha256').update(ctx.operationId, 'utf8').digest('hex').slice(0, 12);
    const now = new Date().toISOString();
    const op: PublishOperationRecord = ctx.existing ?? {
      draft: ctx.draft,
      project: ctx.project,
      operationId: ctx.operationId,
      threadId: plan.threadId,
      planId: plan.planId,
      treeOid: plan.treeOid,
      termsDigest,
      publishBranch: `agent-os/publish/${plan.planId}-${opSuffix}`,
      destination,
      baseBranch,
      commitMessage: publishTerms.commitMessage,
      prTitle: publishTerms.prTitle,
      stage: 'pending',
      commitSha: null,
      prUrl: null,
      prNumber: null,
      receiptDigest: receipt.payload_digest,
      reconciliationStatus: 'none',
      prStatus: 'not_started',
      compareUrl: null,
      publishTerms,
      decisionReceipt: receipt,
      worktreePath: plan.worktreePath,
      createdAt: now,
      updatedAt: now,
    };
    if (ctx.existing) {
      // The caller verified `receipt` against `termsDigest` for this operation: record the terms and
      // approval it now runs under (unchanged, or re-approved after drift).
      op.publishTerms = publishTerms;
      op.termsDigest = termsDigest;
      op.decisionReceipt = receipt;
      op.receiptDigest = receipt.payload_digest;
    }
    // Persist the signed intent before the first network operation. A transient
    // remote error must still leave the operation resumable after restart.
    ctx.assertCurrent?.();
    const publishBranch = op.publishBranch;
    this.state.operations[op.operationId] = op;
    this.checkpoint(op);

    if (ctx.project) {
      ctx.assertCurrent!();
      if (await this.projectDestination(plan, destination, baseBranch, true) !== ctx.project.targetRepo) {
        throw new WorkbenchPublishError(409, 'PROJECT_DESTINATION_MISMATCH', 'The approved remote changed.');
      }
      ctx.assertCurrent!();
    }
    // 4. Commit the exact tree via plumbing (worktree HEAD/index untouched).
    if (!op.commitSha) {
      await this.assertPlanMatchesLiveWorktree(plan);
      const commitSha = (
        await runGit(plan.worktreePath, ['commit-tree', plan.treeOid, '-p', plan.expectedHead, '-m', publishTerms.commitMessage])
      ).trim();
      if (!ctx.project) await runGit(plan.worktreePath, ['update-ref', `refs/heads/${publishBranch}`, commitSha]);
      op.commitSha = commitSha;
      op.stage = 'committed';
      op.updatedAt = new Date().toISOString();
      this.checkpoint(op);
    }

    // 5. Reconcile the remote branch, then push only if it is absent.
    if (op.stage === 'committed') {
      // Unreachable is treated as absent here: the push below then fails loudly or succeeds.
      const remoteSha = ctx.project ? await remoteBranchSha(plan.worktreePath, destination, publishBranch)
        : await remoteBranchSha(plan.worktreePath, destination, publishBranch).catch(() => null);
      if (ctx.project && remoteSha && remoteSha !== op.commitSha) {
        throw new WorkbenchPublishError(409, 'PROJECT_BRANCH_CHANGED', 'The remote branch has a different head.');
      }
      if (remoteSha === op.commitSha) {
        op.reconciliationStatus = 'reconciled_existing_push';
      } else {
        if (ctx.project) {
          ctx.assertCurrent!();
          // Require the remote ref to be absent, even if it changed since ls-remote.
          await runGit(plan.worktreePath,
            ['push', '--force-with-lease=refs/heads/' + publishBranch + ':', '--', ctx.remoteUrl,
              op.commitSha + ':refs/heads/' + publishBranch], { timeoutMs: GIT_NETWORK_TIMEOUT_MS });
        } else await runGit(
          plan.worktreePath,
          ['push', '--', destination, `refs/heads/${publishBranch}:refs/heads/${publishBranch}`],
          { timeoutMs: GIT_NETWORK_TIMEOUT_MS },
        );
      }
      op.stage = 'pushed';
      op.updatedAt = new Date().toISOString();
      this.checkpoint(op);
    }

    // 6. Reconcile an existing PR before creating one. Without a provider that serves
    //    this remote the operation stays `pushed` and reports a manual compare link.
    if (op.stage === 'pushed') {
      if (ctx.project) {
        if (await this.projectDestination(plan, destination, baseBranch, true) !== ctx.project.targetRepo
            || await remoteBranchSha(plan.worktreePath, destination, publishBranch) !== op.commitSha) {
          throw new WorkbenchPublishError(409, 'PROJECT_BRANCH_CHANGED', 'The pushed branch no longer matches the approved commit.');
        }
        ctx.assertCurrent!();
      }
      const target: WorkbenchPrTarget = {
        destination,
        remoteUrl: ctx.remoteUrl,
        headBranch: publishBranch,
        headSha: op.commitSha!,
        baseBranch,
      };
      const provider = ctx.prProvider;
      op.compareUrl = provider?.compareUrl?.(target) ?? null;
      if (!provider || !(await provider.supports({ remoteUrl: ctx.remoteUrl }))) {
        op.prStatus = 'manual_required';
        op.updatedAt = new Date().toISOString();
        this.checkpoint(op);
        return op;
      }
      const found = await provider.findExistingPr({ ...target, draft: ctx.draft });
      if (found) {
        op.prUrl = found.prUrl;
        op.prNumber = found.prNumber;
        op.reconciliationStatus = 'reconciled_existing_pr';
        op.prStatus = 'reconciled';
      } else {
        ctx.assertCurrent?.();
        const created = await provider.createPr({
          ...target,
          title: publishTerms.prTitle,
          body: [
            `Exact-tree PR published from Agent OS Workbench (${plan.planId}).`,
            '',
            `- treeOid: \`${plan.treeOid}\``,
            `- termsDigest: \`${termsDigest}\``,
            `- receiptDigest: \`${receipt.payload_digest}\``,
          ].join('\n'),
          treeOid: plan.treeOid,
          receiptDigest: receipt.payload_digest,
          ...(ctx.draft !== undefined ? { draft: ctx.draft } : {}),
        });
        if (ctx.project) {
          const confirmed = await provider.findExistingPr({ ...target, draft: true });
          if (!confirmed || confirmed.prNumber !== created.prNumber || confirmed.prUrl !== created.prUrl) {
            throw new WorkbenchPublishError(409, 'PROJECT_PR_UNCONFIRMED', 'Check the existing draft before retrying.');
          }
        }
        op.prUrl = created.prUrl;
        op.prNumber = created.prNumber;
        op.prStatus = 'created';
      }
      op.stage = 'completed';
      op.updatedAt = new Date().toISOString();
      this.checkpoint(op);
    }

    return op;
  }

  getOperation(threadId: string, operationId: string): PublishOperationRecord | null {
    const op = this.state.operations[operationId];
    if (!op || op.threadId !== threadId) return null;
    return op;
  }
}

/**
 * Phase 48 / Sprint 48.0.3 — Materializes an exact Git `treeOid` (e.g. a reviewer's trimmed hunk
 * selection) into an isolated disposable directory using a temporary `GIT_INDEX_FILE` without ever
 * mutating `.git/index` or the live worktree files, so independent AOS verifiers can retest the
 * exact selected tree.
 */
export async function materializeGitTreeToDirectory(
  worktreePath: string,
  treeOid: string,
  destDir: string,
): Promise<void> {
  if (!/^[0-9a-f]{40}$/i.test(treeOid.trim())) {
    throw new WorkbenchPublishError(400, WORKBENCH_PUBLISH_ERROR_CODES.TREE_OID_MISMATCH, `Invalid treeOid "${treeOid}".`);
  }
  mkdirSync(destDir, { recursive: true });
  const tempIndex = join(tmpdir(), `aos-materialize-idx-${randomUUID()}`);
  try {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_INDEX_FILE: tempIndex };
    await execFileAsync('git', ['read-tree', treeOid.trim()], {
      cwd: worktreePath,
      env,
      windowsHide: true,
      timeout: 15_000,
    });
    const destPrefix = destDir.endsWith(sep) ? destDir : `${destDir}${sep}`;
    await execFileAsync('git', ['checkout-index', '-a', '-f', `--prefix=${destPrefix}`], {
      cwd: worktreePath,
      env,
      windowsHide: true,
      timeout: 30_000,
    });
  } finally {
    try {
      rmSync(tempIndex, { force: true });
    } catch {
      // ignore temp index cleanup
    }
  }
}
