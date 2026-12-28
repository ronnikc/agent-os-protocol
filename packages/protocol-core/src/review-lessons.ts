// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 50 / Sprint 50.0.3 — Human-Reviewed Executable Review Lessons (`P17`).
 *
 * Converts accepted human review lessons into scoped, expiring executable regression checks
 * rather than bloating permanent system prompts.
 *
 * Invariants (fail-closed):
 * 1. Human-Reviewed Adoption Only: every proposed lesson starts with `status: 'proposed'`
 *    and `verifierContract.approved = false`. Unapproved lessons refuse execution
 *    (`REVIEW_LESSON_APPROVAL_REQUIRED`).
 * 2. Distinct Human Reviewer: approving a lesson requires an explicit human reviewer ID
 *    distinct from the proposing agent/author (`SELF_APPROVAL_FORBIDDEN`).
 * 3. Mandatory Owner, Provenance & Bounded Expiry: rejects lessons without an owner,
 *    commit/review provenance, confined relative targetPaths, or bounded TTL (1..180 days).
 * 4. Automatic Pruning of Expired & Redundant Checks: expired checks transition to `expired`,
 *    and duplicate checks covering identical `(targetPaths, verifierFingerprint)` prune older
 *    redundancies (`pruned_redundant`).
 * 5. Zero Permanent Prompt Bloat: explicitly certifies `mutatesSystemPrompt: false` and verifies
 *    system-prompt SHA-256 remains unchanged before and after lesson adoption.
 */

import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, readFileSync, lstatSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import {
  runTaskVerifier,
  validateSkillVerifierDescriptor,
  type TaskVerifierContract,
  type VerificationVerdict,
} from './task-verifiers.js';

export type ReviewLessonStatus = 'proposed' | 'approved' | 'rejected' | 'expired' | 'pruned_redundant';

export type ReviewLessonRefusalCode =
  | 'REVIEW_LESSON_INVALID'
  | 'REVIEW_LESSON_APPROVAL_REQUIRED'
  | 'SELF_APPROVAL_FORBIDDEN'
  | 'REVIEW_LESSON_EXPIRED'
  | 'REVIEW_LESSON_NOT_FOUND'
  | 'SYSTEM_PROMPT_MUTATION_FORBIDDEN';

export class ReviewLessonError extends Error {
  constructor(
    public readonly code: ReviewLessonRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'ReviewLessonError';
  }
}

export interface ReviewLessonProvenance {
  prNumber: number;
  reviewId: string;
  commitSha: string;
  proposerId: string;
  lessonSummary: string;
}

export interface ExecutableReviewLesson {
  lessonId: string;
  title: string;
  owner: string;
  provenance: ReviewLessonProvenance;
  targetPaths: string[];
  verifierContract: TaskVerifierContract;
  verifierFingerprint: string;
  scriptSha256: string;
  status: ReviewLessonStatus;
  mutatesSystemPrompt: false;
  createdAt: string;
  expiresAt: string;
  approvedBy: string | null;
  approvedAt: string | null;
  prunedReason: string | null;
}

export interface ProposeReviewLessonInput {
  title: string;
  owner: string;
  provenance: ReviewLessonProvenance;
  targetPaths: readonly string[];
  verifierDescriptor: Partial<TaskVerifierContract>;
  scriptSha256: string;
  expiresAt: string;
  nowIso?: string;
}

export interface PruneReviewLessonsResult {
  expiredIds: string[];
  redundantIds: string[];
  activeApprovedCount: number;
}

const MAX_LESSON_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const VALID_SHA_RE = /^[0-9a-f]{40}$/i;

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function normalizeTargetPaths(paths: readonly string[]): string[] {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new ReviewLessonError('REVIEW_LESSON_INVALID', 'Review lesson requires at least one relative targetPath.');
  }
  const normalized: string[] = [];
  for (const raw of paths) {
    const p = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!p || /^[\\/]/.test(raw) || p.includes(':') || p.split('/').some((v) => !v || v === '.') || isAbsolute(raw) || p.includes('..') || p.includes('\0') || p.toLowerCase().split('/').includes('.git')) {
      throw new ReviewLessonError('REVIEW_LESSON_INVALID', `Unsafe or non-relative targetPath "${raw}".`);
    }
    normalized.push(p);
  }
  return [...new Set(normalized)].sort();
}

function computeVerifierFingerprint(contract: TaskVerifierContract): string {
  return sha256Hex(
    JSON.stringify({
      kind: contract.kind, required: contract.required, timeoutMs: contract.timeoutMs,
      command: contract.command ?? '',
      args: contract.args ?? [],
      targetPath: contract.targetPath ?? '',
      requiredKeys: [...(contract.requiredKeys ?? [])].sort(),
    }),
  );
}

/**
 * Verifies that adopting review lessons never mutated or bloated any system prompt.
 */
export function assertZeroSystemPromptBloat(beforePromptSha256: string, afterPromptSha256: string): void {
  if (!beforePromptSha256 || beforePromptSha256 !== afterPromptSha256) {
    throw new ReviewLessonError(
      'SYSTEM_PROMPT_MUTATION_FORBIDDEN',
      'Executable review lessons must never mutate or append to permanent system prompts.',
    );
  }
}

export class ReviewLessonRegistry {
  private readonly lessons = new Map<string, ExecutableReviewLesson>();

  proposeLesson(input: ProposeReviewLessonInput): ExecutableReviewLesson {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const title = String(input.title ?? '').trim();
    const owner = String(input.owner ?? '').trim();
    if (!title || !owner) {
      throw new ReviewLessonError('REVIEW_LESSON_INVALID', 'Review lesson requires non-empty title and owner.');
    }
    const prov = input.provenance;
    if (
      !prov ||
      !Number.isSafeInteger(prov.prNumber) ||
      prov.prNumber <= 0 ||
      !String(prov.reviewId ?? '').trim() ||
      !VALID_SHA_RE.test(String(prov.commitSha ?? '')) ||
      !String(prov.proposerId ?? '').trim() ||
      !String(prov.lessonSummary ?? '').trim()
    ) {
      throw new ReviewLessonError(
        'REVIEW_LESSON_INVALID',
        'Review lesson requires complete provenance (prNumber, reviewId, 40-hex commitSha, proposerId, lessonSummary).',
      );
    }

    const expiresMs = Date.parse(input.expiresAt);
    if (!Number.isFinite(nowMs) || !Number.isFinite(expiresMs) || expiresMs <= nowMs || expiresMs - nowMs > MAX_LESSON_TTL_MS) {
      throw new ReviewLessonError(
        'REVIEW_LESSON_INVALID',
        'Review lesson expiresAt must be in the future and bounded to <= 180 days.',
      );
    }

    const targetPaths = normalizeTargetPaths(input.targetPaths);
    const linted = validateSkillVerifierDescriptor({
      ...input.verifierDescriptor,
      // Always force unapproved on proposal regardless of caller input!
      approved: false,
    });
    if (!linted.valid || !linted.normalized) {
      throw new ReviewLessonError(
        'REVIEW_LESSON_INVALID',
        `Verifier descriptor failed lint: ${linted.errors.join('; ')}`,
      );
    }

    const verifierContract: TaskVerifierContract = {
      ...structuredClone(linted.normalized),
      approved: false,
    };
    const args = verifierContract.args;
    if (!/^[a-f0-9]{64}$/.test(input.scriptSha256) || !verifierContract.required ||
        ![process.execPath, 'node'].includes(verifierContract.command ?? '') ||
        args?.length !== 1 || !args[0] || args[0].startsWith('-') || !/\.[cm]?js$/.test(args[0]) ||
        normalizeTargetPaths(args)[0] !== args[0]) {
      throw new ReviewLessonError('REVIEW_LESSON_INVALID', 'Review requires a pinned Node regression file.');
    }
    const verifierFingerprint = computeVerifierFingerprint(verifierContract);
    const lessonId = `rl-${randomUUID()}`;

    const lesson: ExecutableReviewLesson = {
      lessonId,
      title,
      owner,
      provenance: {
        prNumber: prov.prNumber,
        reviewId: prov.reviewId.trim(),
        commitSha: prov.commitSha.toLowerCase(),
        proposerId: prov.proposerId.trim(),
        lessonSummary: prov.lessonSummary.trim(),
      },
      targetPaths,
      verifierContract,
      verifierFingerprint,
      scriptSha256: input.scriptSha256,
      status: 'proposed',
      mutatesSystemPrompt: false,
      createdAt: nowIso,
      expiresAt: new Date(expiresMs).toISOString(),
      approvedBy: null,
      approvedAt: null,
      prunedReason: null,
    };

    this.lessons.set(lessonId, lesson);
    return structuredClone(lesson);
  }

  /**
   * Human-reviewed adoption gate: flips `status` to `'approved'` and `verifierContract.approved = true`
   * ONLY for a non-expired lesson reviewed by a distinct human reviewer.
   */
  approveLesson(params: {
    lessonId: string;
    reviewerId: string;
    nowIso?: string;
  }): ExecutableReviewLesson {
    const lesson = this.lessons.get(params.lessonId);
    if (!lesson) {
      throw new ReviewLessonError('REVIEW_LESSON_NOT_FOUND', `Review lesson "${params.lessonId}" not found.`);
    }
    if (lesson.status !== 'proposed') {
      throw new ReviewLessonError('REVIEW_LESSON_INVALID', 'Only a pending lesson may be approved.');
    }
    const reviewer = String(params.reviewerId ?? '').trim();
    if (!reviewer || reviewer.toLowerCase() === lesson.provenance.proposerId.toLowerCase()) {
      throw new ReviewLessonError(
        'SELF_APPROVAL_FORBIDDEN',
        `Human reviewer "${reviewer}" must be non-empty and distinct from proposer "${lesson.provenance.proposerId}".`,
      );
    }
    const nowIso = params.nowIso ?? new Date().toISOString();
    if (!Number.isFinite(Date.parse(nowIso)) || Date.parse(lesson.expiresAt) <= Date.parse(nowIso)) {
      lesson.status = 'expired';
      lesson.prunedReason = 'Lesson expired before human approval.';
      throw new ReviewLessonError('REVIEW_LESSON_EXPIRED', `Review lesson "${lesson.lessonId}" has expired.`);
    }

    lesson.status = 'approved';
    lesson.approvedBy = reviewer;
    lesson.approvedAt = nowIso;
    lesson.verifierContract = { ...lesson.verifierContract, approved: true };
    return structuredClone(lesson);
  }

  /**
   * Runs a single review lesson ONLY if explicitly human-approved and unexpired.
   */
  executeApprovedLesson(params: {
    lessonId: string;
    taskId: string;
    workspaceDir: string;
    changedPaths?: readonly string[];
    nowIso?: string;
  }): VerificationVerdict {
    const lesson = this.lessons.get(params.lessonId);
    if (!lesson) {
      throw new ReviewLessonError('REVIEW_LESSON_NOT_FOUND', `Review lesson "${params.lessonId}" not found.`);
    }
    if (lesson.status !== 'approved' || lesson.verifierContract.approved !== true) {
      throw new ReviewLessonError(
        'REVIEW_LESSON_APPROVAL_REQUIRED',
        `Review lesson "${lesson.lessonId}" is "${lesson.status}" and requires explicit human approval before execution.`,
      );
    }
    const nowMs = Date.parse(params.nowIso ?? new Date().toISOString());
    if (!Number.isFinite(nowMs) || Date.parse(lesson.expiresAt) <= nowMs) {
      lesson.status = 'expired';
      lesson.verifierContract = { ...lesson.verifierContract, approved: false };
      lesson.prunedReason = 'Expired prior to execution.';
      throw new ReviewLessonError('REVIEW_LESSON_EXPIRED', `Review lesson "${lesson.lessonId}" expired at ${lesson.expiresAt}.`);
    }
    const contract = lesson.verifierContract;
    const [script] = contract.args ?? [];
    if (!params.changedPaths?.some((p) => lesson.targetPaths.includes(p)) ||
        computeVerifierFingerprint(contract) !== lesson.verifierFingerprint ||
        (contract.command !== process.execPath && contract.command !== 'node') ||
        !script || script.startsWith('-') || contract.args?.length !== 1 || !/\.[cm]?js$/.test(script)) {
      throw new ReviewLessonError('REVIEW_LESSON_INVALID', 'Expected a scoped, reviewed Node regression script.');
    }
    const root = realpathSync(params.workspaceDir);
    const name = normalizeTargetPaths([script])[0]!;
    const file = join(root, name);
    if (relative(root, realpathSync(file)).replace(/\\/g, '/') !== name ||
        !lstatSync(file).isFile() || createHash('sha256').update(readFileSync(file)).digest('hex') !== lesson.scriptSha256) {
      throw new ReviewLessonError('REVIEW_LESSON_INVALID', 'Regression script does not match the operator pin.');
    }
    return runTaskVerifier({ ...contract, command: process.execPath, args: [file] }, {
      env: { SYSTEMROOT: process.env.SYSTEMROOT, PATH: process.env.PATH },
      taskId: params.taskId,
      workspaceDir: params.workspaceDir,
    });
  }

  /**
   * Prunes expired lessons and deduplicates redundant checks covering identical
   * `(targetPaths, verifierFingerprint)` (keeping only the newest active check).
   */
  pruneLessons(nowIso = new Date().toISOString()): PruneReviewLessonsResult {
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) throw new ReviewLessonError('REVIEW_LESSON_INVALID', 'Invalid prune clock.');
    const expiredIds: string[] = [];
    const redundantIds: string[] = [];

    for (const lesson of this.lessons.values()) {
      if ((lesson.status === 'proposed' || lesson.status === 'approved') && Date.parse(lesson.expiresAt) <= nowMs) {
        lesson.status = 'expired';
        lesson.verifierContract = { ...lesson.verifierContract, approved: false };
        lesson.prunedReason = `Expired at ${lesson.expiresAt}.`;
        expiredIds.push(lesson.lessonId);
      }
    }

    // Deduplicate redundant checks by exact (targetPaths + verifierFingerprint), preferring newest approved
    const groups = new Map<string, ExecutableReviewLesson[]>();
    for (const lesson of this.lessons.values()) {
      if (lesson.status !== 'approved' && lesson.status !== 'proposed') continue;
      const key = `${JSON.stringify(lesson.targetPaths)}::${lesson.verifierFingerprint}::${lesson.scriptSha256}`;
      const list = groups.get(key) ?? [];
      list.push(lesson);
      groups.set(key, list);
    }
    for (const list of groups.values()) {
      if (list.length <= 1) continue;
      list.sort((a, b) => {
        const aApp = a.status === 'approved' ? 1 : 0;
        const bApp = b.status === 'approved' ? 1 : 0;
        if (bApp !== aApp) return bApp - aApp;
        return Date.parse(b.createdAt) - Date.parse(a.createdAt);
      });
      const keeper = list[0]!;
      for (const dup of list.slice(1)) {
        dup.status = 'pruned_redundant';
        dup.verifierContract = { ...dup.verifierContract, approved: false };
        dup.prunedReason = `Redundant with newer check ${keeper.lessonId} on identical targetPaths & verifierFingerprint.`;
        redundantIds.push(dup.lessonId);
      }
    }

    const activeApprovedCount = [...this.lessons.values()].filter((l) => l.status === 'approved').length;
    return { expiredIds, redundantIds, activeApprovedCount };
  }

  listLessons(): ExecutableReviewLesson[] {
    return structuredClone([...this.lessons.values()]);
  }
}
