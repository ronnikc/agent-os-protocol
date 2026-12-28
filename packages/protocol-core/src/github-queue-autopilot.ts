// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 50 / Sprint 50.0.1 — Single-Repository GitHub Queue Observation Mode,
 * Bounded Single-Issue Execution (`maxConcurrentIssues: 1`), Webhook/Poll Idempotency,
 * Revision-Pinned Staleness Invalidation, Untrusted Fork Read-Only Isolation, and
 * Single Reconciled Marker-Backed PR/Issue Comments (`P05` + `P09`).
 *
 * Security & Authority Invariants (fail-closed):
 * 1. Observation Mode is ALWAYS the default (`mode: 'observation'`). Enabling execution
 *    requires an explicit operator-owned policy loaded from outside the repo checkout.
 * 2. Bounded execution handles at most ONE active eligible issue (`maxConcurrentIssues = 1`)
 *    and stops strictly at an authorized draft PR (`readiness !== merge authority`).
 *    Auto-merge, auto-close, auto-release, and auto-deploy are structurally refused.
 * 3. Duplicate webhook deliveries or polling restarts produce at most ONE outbox assignment
 *    and at most ONE draft PR for a given `(repo, issueNumber, revisionDigest)`.
 * 4. Any edit to issue scope/body, PR body, PR head SHA, target branch, or required check list
 *    immediately marks dependent readiness `stale` (`READINESS_STALE_REVISION_CHANGED`) and
 *    halts further progression until re-verified.
 * 5. A failing current Windows required check blocks progress (`BLOCKED_REQUIRED_CHECK_FAILED`),
 *    and an older green check from a prior commit can never clear it (delegates to shared
 *    revision-pinned `reconcileEventHistory`).
 * 6. Untrusted fork PRs stay strictly `read_only` (`FORK_PR_READ_ONLY`): zero write grants,
 *    zero draft PR mutations, and zero repository secret access.
 * 7. PR/issue status updates emit ONE reconciled marker-backed comment per subject, updating
 *    in place (zero spam) and surfacing close/merge strictly as human proposals.
 */

import { existsSync, linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import {
  reconcileEventHistory,
  type CheckObservationRecord,
  type ReconciledSubjectSummary,
} from './pr-event-reconciler.js';

export type QueueAutopilotMode = 'observation' | 'single_issue_execution';

export interface OperatorGitHubQueuePolicy {
  /** Exact `owner/repo` authorized by the operator (single repo per queue instance). */
  repository: string;
  /** Default `'observation'`; `'single_issue_execution'` requires explicit operator opt-in. */
  mode: QueueAutopilotMode;
  /** Strictly bounded to 1 in Phase 50 (`P05`). Values > 1 fail closed to 1. */
  maxConcurrentIssues: 1;
  /** Operator-owned policy provenance (must NOT come from an untrusted repo checkout). */
  policySource: 'operator_config' | 'repo_checkout';
  /** Required labels an open issue must carry to qualify for bounded execution. */
  requiredLabels: readonly string[];
  /** Labels that immediately disqualify an issue (e.g. `wontfix`, `security-embargo`, `manual-only`). */
  excludedLabels: readonly string[];
  /** Allowed issue author associations (e.g. `OWNER`, `MEMBER`, `COLLABORATOR`). */
  allowedAuthorAssociations: readonly string[];
  /** Target branches permitted for draft PR base (e.g. `['main']`). */
  allowedBaseBranches: readonly string[];
  /** Required CI check names (e.g. `['verify (ubuntu-latest)', 'verify (windows-latest)']`). */
  requiredCheckNames: readonly string[];
  /** Maximum estimated USD cost ceiling per issue attempt (0 for local-only). */
  maxBudgetUsd: number;
  /** Stop boundary — always `'draft_pr'` in Phase 50 (never merge/close/release/deploy). */
  stopBoundary: 'draft_pr';
}

export interface GitHubQueueIssueSnapshot {
  repository: string;
  issueNumber: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  labels: readonly string[];
  authorLogin: string;
  authorAssociation: string;
  /** Declared target branch (defaults to `'main'`). */
  targetBranch?: string;
  /** Declared path scope hints (informational until operator policy verifies). */
  declaredPaths?: readonly string[];
  updatedAt: string;
}

export interface GitHubQueuePullRequestSnapshot {
  repository: string;
  prNumber: number;
  title: string;
  body: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  headSha: string;
  headRepoFullName: string;
  baseRepoFullName: string;
  baseBranch: string;
  /** Explicit GitHub fork flag — also double-checked against headRepoFullName !== baseRepoFullName. */
  isFork: boolean;
  authorLogin: string;
  authorAssociation: string;
  updatedAt: string;
}

export interface IssueEligibilityDecision {
  repository: string;
  issueNumber: number;
  revisionDigest: string;
  eligible: boolean;
  exclusionReasons: string[];
  executionAllowed: boolean;
  mode: QueueAutopilotMode;
}

export type QueueAssignmentState =
  | 'observed_only'
  | 'assigned'
  | 'draft_pr_opened'
  | 'stale_reverification_required'
  | 'blocked_required_check_failed'
  | 'completed_draft_pr_awaiting_human';

export interface QueueAssignmentRecord {
  assignmentId: string;
  dedupKey: string;
  repository: string;
  issueNumber: number;
  issueRevisionDigest: string;
  prNumber: number | null;
  prHeadSha: string | null;
  prBodyDigest: string | null;
  baseBranch: string;
  requiredCheckSetDigest: string;
  state: QueueAssignmentState;
  staleReason: string | null;
  deliveryRecordDigest: string | null;
  createdAt: string;
  updatedAt: string;
  duplicateEventsSuppressed: number;
}

export interface ReconciledCommentPlan {
  marker: string;
  subjectKind: 'issue' | 'pr';
  repository: string;
  number: number;
  action: 'create' | 'update' | 'noop';
  existingCommentId: number | null;
  body: string;
  bodyDigest: string;
  humanProposals: readonly string[];
  autoMergeOrClosePermitted: false;
}

export interface ExistingGitHubComment {
  id: number;
  body: string;
  authorLogin?: string;
}

export interface QueueAutopilotRefusal {
  ok: false;
  code:
    | 'POLICY_UNTRUSTED_REPO_SOURCE'
    | 'REPOSITORY_MISMATCH'
    | 'OBSERVATION_MODE_ONLY'
    | 'ISSUE_NOT_ELIGIBLE'
    | 'CONCURRENCY_LIMIT_REACHED'
    | 'FORK_PR_READ_ONLY'
    | 'AUTOMATED_MERGE_OR_CLOSE_FORBIDDEN'
    | 'READINESS_STALE_REVISION_CHANGED'
    | 'BLOCKED_REQUIRED_CHECK_FAILED'
    | 'INVALID_HEAD_SHA';
  reason: string;
}

const VALID_SHA_RE = /^[0-9a-f]{40}$/i;

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function computeIssueRevisionDigest(issue: GitHubQueueIssueSnapshot): string {
  return sha256Hex(
    JSON.stringify({
      repository: issue.repository.toLowerCase(),
      issueNumber: issue.issueNumber,
      authorLogin: issue.authorLogin,
      authorAssociation: issue.authorAssociation,
      title: issue.title,
      body: issue.body,
      state: issue.state,
      labels: [...issue.labels].map((l) => l.toLowerCase()).sort(),
      targetBranch: issue.targetBranch ?? 'main',
      declaredPaths: [...(issue.declaredPaths ?? [])].sort(),
    }),
  );
}

export function computeRequiredCheckSetDigest(requiredCheckNames: readonly string[]): string {
  return sha256Hex(JSON.stringify([...new Set(requiredCheckNames.map((c) => c.trim()))].sort()));
}

export function computePrBodyDigest(title: string, body: string): string {
  return sha256Hex(JSON.stringify({ title, body }));
}

export function isUntrustedForkPullRequest(
  pr: Pick<GitHubQueuePullRequestSnapshot, 'isFork' | 'headRepoFullName' | 'baseRepoFullName'>,
): boolean {
  if (pr.isFork !== false) return true;
  const head = String(pr.headRepoFullName ?? '').trim().toLowerCase();
  const base = String(pr.baseRepoFullName ?? '').trim().toLowerCase();
  if (!head || !base) return true;
  return head !== base;
}

export function buildStewardCommentMarker(
  repository: string,
  subjectKind: 'issue' | 'pr',
  number: number,
): string {
  return `<!-- agent-os:pr-steward:v1 repo=${repository.toLowerCase()} kind=${subjectKind} number=${number} -->`;
}

/**
 * Computes a deterministic single-comment upsert plan (`create` once, `update` in place thereafter,
 * `noop` when rendered body digest is unchanged). Close and merge are NEVER executed automatically
 * and are explicitly emitted only as human proposals.
 */
export function planReconciledMarkerComment(params: {
  repository: string;
  subjectKind: 'issue' | 'pr';
  number: number;
  headSha: string | null;
  readinessStatus: string;
  summaryLines: readonly string[];
  humanProposals?: readonly string[];
  existingComments: readonly ExistingGitHubComment[];
  isFork?: boolean;
}): ReconciledCommentPlan {
  const marker = buildStewardCommentMarker(params.repository, params.subjectKind, params.number);
  const proposals = params.humanProposals?.length
    ? [...params.humanProposals]
    : ['Human review required before any merge, close, release, or deployment action.'];

  const lines: string[] = [
    marker,
    `### Agent OS PR Steward — ${params.repository}#${params.number}`,
    '',
    `- **Status:** \`${params.readinessStatus}\``,
    ...(params.headSha ? [`- **Pinned Revision:** \`${params.headSha.slice(0, 12)}\``] : []),
    ...(params.isFork ? ['- **Fork Posture:** `read_only` (untrusted fork — zero write grants or secret access)'] : []),
    '',
    ...params.summaryLines.map((l) => `- ${l}`),
    '',
    '#### Human Proposals (Never Executed Automatically)',
    ...proposals.map((p) => `- [ ] ${p}`),
  ];

  const body = lines.join('\n');
  const bodyDigest = sha256Hex(body);
  const matching = params.existingComments.find((c) => c.body.split('\n', 1)[0] === marker) ?? null;
  if (!matching) {
    return {
      marker,
      subjectKind: params.subjectKind,
      repository: params.repository,
      number: params.number,
      action: 'create',
      existingCommentId: null,
      body,
      bodyDigest,
      humanProposals: proposals,
      autoMergeOrClosePermitted: false,
    };
  }
  const existingDigest = sha256Hex(matching.body);
  return {
    marker,
    subjectKind: params.subjectKind,
    repository: params.repository,
    number: params.number,
    action: existingDigest === bodyDigest ? 'noop' : 'update',
    existingCommentId: matching.id,
    body,
    bodyDigest,
    humanProposals: proposals,
    autoMergeOrClosePermitted: false,
  };
}

/**
 * Single-Repository GitHub Queue Autopilot Engine (`P05`).
 *
 * Manages observation, bounded 1-issue execution, idempotent webhook/poll deduplication,
 * revision-pinned staleness invalidation, and fork read-only enforcement.
 */
export class GitHubQueueAutopilotEngine {
  private readonly policy: OperatorGitHubQueuePolicy;
  private readonly assignmentsByDedupKey = new Map<string, QueueAssignmentRecord>();
  private readonly assignmentsByIssue = new Map<number, QueueAssignmentRecord>();
  private readonly draftPrsByIssue = new Map<number, { prNumber: number; headSha: string; dedupKey: string }>();

  private generation = 0;
  private readonly stateDir?: string;
  private conflicted = false;

  constructor(policy: OperatorGitHubQueuePolicy, privateStateDir?: string) {
    if (policy.policySource !== 'operator_config') {
      throw new Error(
        'POLICY_UNTRUSTED_REPO_SOURCE: Queue autopilot policy must be loaded from operator-owned config outside the repo checkout.',
      );
    }
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(policy.repository)) {
      throw new Error(`Invalid repository identifier: "${policy.repository}"`);
    }
    this.policy = {
      ...structuredClone(policy),
      repository: policy.repository.trim(),
      maxConcurrentIssues: 1,
      stopBoundary: 'draft_pr',
    };
    this.stateDir = privateStateDir;
    // Immutable, numbered snapshots. linkSync atomically claims the next generation,
    // including on Windows. A losing process cannot dispatch a second assignment.
    if (privateStateDir) {
      while (existsSync(join(privateStateDir, `queue-${this.generation + 1}.json`))) this.generation++;
      if (this.generation > 0) {
        const saved = JSON.parse(readFileSync(join(privateStateDir, `queue-${this.generation}.json`), 'utf8')) as {
          repository: string; assignments: QueueAssignmentRecord[];
        };
        if (saved.repository !== policy.repository) throw new Error('REPOSITORY_MISMATCH');
        for (const a of saved.assignments) {
          this.assignmentsByIssue.set(a.issueNumber, a);
          this.assignmentsByDedupKey.set(a.dedupKey, a);
          if (a.prNumber && a.prHeadSha) this.draftPrsByIssue.set(a.issueNumber, {
            prNumber: a.prNumber, headSha: a.prHeadSha, dedupKey: a.dedupKey,
          });
          if (computeRequiredCheckSetDigest(policy.requiredCheckNames) !== a.requiredCheckSetDigest ||
              !policy.allowedBaseBranches.includes(a.baseBranch)) {
            a.state = 'stale_reverification_required';
            a.staleReason = 'Operator policy changed';
          }
        }
      }
    }
  }

  private checkpoint(): void {
    if (!this.stateDir) return;
    if (this.conflicted) throw new Error('QUEUE_RELOAD_REQUIRED');
    const temp = join(this.stateDir, `.queue-${randomUUID()}`);
    this.conflicted = true;
    writeFileSync(temp, JSON.stringify({ repository: this.policy.repository, assignments: this.listAssignments() }),
      { mode: 0o600, flag: 'wx', flush: true });
    try {
      linkSync(temp, join(this.stateDir, `queue-${this.generation + 1}.json`));
      this.generation++;
      this.conflicted = false;
    } finally { unlinkSync(temp); }
  }

  getPolicy(): OperatorGitHubQueuePolicy {
    return structuredClone(this.policy);
  }

  /**
   * Classifies an open issue in Observation Mode (always safe, zero side effects) and explains
   * every exclusion reason clearly.
   */
  observeIssue(issue: GitHubQueueIssueSnapshot): IssueEligibilityDecision {
    const revisionDigest = computeIssueRevisionDigest(issue);
    const exclusionReasons: string[] = [];

    if (issue.repository.toLowerCase() !== this.policy.repository.toLowerCase()) {
      exclusionReasons.push(`Repository "${issue.repository}" does not match configured single repository "${this.policy.repository}".`);
    }
    if (!Number.isSafeInteger(issue.issueNumber) || issue.issueNumber < 1) exclusionReasons.push('Invalid issue number.');
    if (!this.policy.requiredCheckNames.length || !this.policy.allowedAuthorAssociations.length ||
        !Number.isFinite(this.policy.maxBudgetUsd) || this.policy.maxBudgetUsd < 0) {
      exclusionReasons.push('Incomplete operator policy.');
    }
    if (issue.state !== 'open') {
      exclusionReasons.push(`Issue state is "${issue.state}" (only open issues qualify).`);
    }
    const lowerLabels = new Set(issue.labels.map((l) => l.toLowerCase()));
    for (const req of this.policy.requiredLabels) {
      if (!lowerLabels.has(req.toLowerCase())) {
        exclusionReasons.push(`Missing required label "${req}".`);
      }
    }
    for (const excl of this.policy.excludedLabels) {
      if (lowerLabels.has(excl.toLowerCase())) {
        exclusionReasons.push(`Excluded by label "${excl}".`);
      }
    }
    const assoc = issue.authorAssociation.toUpperCase();
    const allowedAssocs = this.policy.allowedAuthorAssociations.map((a) => a.toUpperCase());
    if (allowedAssocs.length > 0 && !allowedAssocs.includes(assoc)) {
      exclusionReasons.push(`Author association "${assoc}" is outside operator allowlist [${allowedAssocs.join(', ')}].`);
    }
    const targetBranch = issue.targetBranch ?? 'main';
    if (!this.policy.allowedBaseBranches.includes(targetBranch)) {
      exclusionReasons.push(`Target branch "${targetBranch}" is outside allowed base branches [${this.policy.allowedBaseBranches.join(', ')}].`);
    }

    const eligible = exclusionReasons.length === 0;
    return {
      repository: issue.repository,
      issueNumber: issue.issueNumber,
      revisionDigest,
      eligible,
      exclusionReasons,
      executionAllowed: eligible && this.policy.mode === 'single_issue_execution',
      mode: this.policy.mode,
    };
  }

  /**
   * Evaluates PR check freshness & readiness using the shared revision-pinned reconciler (`pr-event-reconciler.ts`)
   * plus fork read-only enforcement. A failing current Windows required check ALWAYS blocks readiness
   * (`BLOCKED_REQUIRED_CHECK_FAILED`), and an older green check from a prior commit can never clear it.
   */
  observePullRequest(params: {
    pr: GitHubQueuePullRequestSnapshot;
    observations: readonly CheckObservationRecord[];
    nowMs?: number;
  }): {
    readOnlyFork: boolean;
    reconciled: ReconciledSubjectSummary;
    missingRequiredChecks: string[];
    readyForHumanReview: boolean;
    blockingCode: string | null;
    blockingReasons: string[];
  } {
    const readOnlyFork = isUntrustedForkPullRequest(params.pr);
    const subjectId = `${params.pr.repository}#${params.pr.prNumber}`;
    const reconciled = reconcileEventHistory({
      subject_kind: 'pr',
      subject_id: subjectId,
      observations: params.observations,
      current_head_sha: params.pr.headSha,
      now_ms: params.nowMs,
      connectivity: 'online',
    });

    const observedPassedNames = new Set(
      reconciled.required_checks
        .filter((c) => c.verdict === 'passed' && c.commit_sha.toLowerCase() === params.pr.headSha.toLowerCase())
        .map((c) => c.check_name),
    );
    const missingRequiredChecks = this.policy.requiredCheckNames.filter((name) => !observedPassedNames.has(name));

    const blockingReasons = [...reconciled.blocking_reasons];
    let blockingCode = reconciled.blocking_code;
    if (!blockingCode && missingRequiredChecks.length > 0) {
      blockingCode = 'REQUIRED_CHECK_MISSING_ON_HEAD';
      blockingReasons.push(
        `Required checks not yet passing on current head ${params.pr.headSha.slice(0, 8)}: ${missingRequiredChecks.join(', ')}.`,
      );
    }

    const now = params.nowMs ?? Date.now();
    const staleCheck = this.policy.requiredCheckNames.some((name) => {
      const records = params.observations.filter((r) => r.source_kind === 'github_api' && r.required && r.subject_kind === 'pr' && r.subject_id === subjectId &&
        r.commit_sha === params.pr.headSha && r.check_name === name && r.revision_role === 'current_head');
      const newest = Math.max(...records.map((r) => Date.parse(r.observed_at)));
      return !Number.isFinite(newest) || newest > now + 30_000 || now - newest > 900_000 ||
        records.some((r) => Date.parse(r.observed_at) === newest && r.verdict !== 'passed');
    });
    if (!blockingCode && (readOnlyFork || params.pr.state !== 'open' || !VALID_SHA_RE.test(params.pr.headSha) ||
          params.pr.repository !== this.policy.repository || params.pr.baseRepoFullName !== this.policy.repository ||
          !this.policy.allowedBaseBranches.includes(params.pr.baseBranch) || !this.policy.requiredCheckNames.length ||
          reconciled.freshness !== 'live' || staleCheck)) {
      blockingCode = readOnlyFork ? 'FORK_PR_READ_ONLY' : 'READINESS_STALE_REVISION_CHANGED';
      blockingReasons.push('Readiness requires fresh checks and an open, in-scope pull request.');
    }
    const readyForHumanReview =
      reconciled.status === 'ready' &&
      missingRequiredChecks.length === 0 &&
      blockingCode === null;

    return {
      readOnlyFork,
      reconciled,
      missingRequiredChecks,
      readyForHumanReview,
      blockingCode,
      blockingReasons,
    };
  }

  /**
   * Handles a webhook or poll event for an issue.
   * - In `observation` mode: refuses execution cleanly (`OBSERVATION_MODE_ONLY`).
   * - Duplicate webhook deliveries or poll restarts with the same `(repo, issueNumber, revisionDigest)`
   *   deduplicate idempotently and return the exact existing `QueueAssignmentRecord`!
   * - If an existing active assignment sees an edited issue scope/body (`revisionDigest` changed),
   *   it marks the assignment `stale_reverification_required` and halts progression until re-verified.
   * - Enforces `maxConcurrentIssues: 1` strictly across distinct issues.
   */
  ingestIssueEvent(
    issue: GitHubQueueIssueSnapshot,
    nowIso = new Date().toISOString(),
  ): { ok: true; deduplicated: boolean; invalidatedStale: boolean; assignment: QueueAssignmentRecord } | QueueAutopilotRefusal {
    if (issue.repository.toLowerCase() !== this.policy.repository.toLowerCase()) {
      return {
        ok: false,
        code: 'REPOSITORY_MISMATCH',
        reason: `Queue autopilot is bound strictly to "${this.policy.repository}", refusing "${issue.repository}".`,
      };
    }
    const eligibility = this.observeIssue(issue);
    if (this.policy.mode !== 'single_issue_execution') {
      return {
        ok: false,
        code: 'OBSERVATION_MODE_ONLY',
        reason: 'Repository is in read-only Observation Mode. Operator opt-in is required before assigning issues.',
      };
    }
    if (!eligibility.eligible) {
      const active = this.assignmentsByIssue.get(issue.issueNumber);
      if (active && active.state !== 'stale_reverification_required') {
        active.state = 'stale_reverification_required';
        active.staleReason = 'Issue no longer eligible';
        this.checkpoint();
      }
      return {
        ok: false,
        code: 'ISSUE_NOT_ELIGIBLE',
        reason: `Issue #${issue.issueNumber} excluded: ${eligibility.exclusionReasons.join(' ')}`,
      };
    }

    const reqChecksDigest = computeRequiredCheckSetDigest(this.policy.requiredCheckNames);
    const dedupKey = sha256Hex(`${issue.repository.toLowerCase()}#${issue.issueNumber}@${eligibility.revisionDigest}`);

    // Idempotent dedup for repeated webhook deliveries or poll restarts on exact same revision
    const existingExact = this.assignmentsByDedupKey.get(dedupKey);
    if (existingExact) {
      existingExact.duplicateEventsSuppressed += 1;
      existingExact.updatedAt = nowIso;
      return { ok: true, deduplicated: true, invalidatedStale: false, assignment: { ...existingExact } };
    }

    // Check if this issue already has an assignment on a prior revision -> mark STALE!
    const existingForIssue = this.assignmentsByIssue.get(issue.issueNumber);
    if (existingForIssue) {
      existingForIssue.state = 'stale_reverification_required';
      existingForIssue.staleReason = `Issue #${issue.issueNumber} scope/body changed (${existingForIssue.issueRevisionDigest.slice(0, 8)} -> ${eligibility.revisionDigest.slice(0, 8)}); dependent readiness invalidated until re-verified.`;
      // Keep the digest and dedup key of the admitted scope. A new event cannot re-authorize it.
      existingForIssue.updatedAt = nowIso;
      this.checkpoint();
      return { ok: true, deduplicated: false, invalidatedStale: true, assignment: { ...existingForIssue } };
    }

    // Enforce bounded single-issue concurrency (`maxConcurrentIssues = 1`)
    const activeOther = [...this.assignmentsByIssue.values()].find(
      (a) => a.issueNumber !== issue.issueNumber && a.state !== 'completed_draft_pr_awaiting_human',
    );
    if (activeOther) {
      return {
        ok: false,
        code: 'CONCURRENCY_LIMIT_REACHED',
        reason: `Single-issue concurrency cap (1) active on issue #${activeOther.issueNumber}; finish or close it before assigning #${issue.issueNumber}.`,
      };
    }

    const assignment: QueueAssignmentRecord = {
      assignmentId: `ghq-${issue.issueNumber}-${dedupKey.slice(0, 10)}`,
      dedupKey,
      repository: this.policy.repository,
      issueNumber: issue.issueNumber,
      issueRevisionDigest: eligibility.revisionDigest,
      prNumber: null,
      prHeadSha: null,
      prBodyDigest: null,
      baseBranch: issue.targetBranch ?? 'main',
      requiredCheckSetDigest: reqChecksDigest,
      state: 'assigned',
      staleReason: null,
      deliveryRecordDigest: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      duplicateEventsSuppressed: 0,
    };
    this.assignmentsByDedupKey.set(dedupKey, assignment);
    this.assignmentsByIssue.set(issue.issueNumber, assignment);
    this.checkpoint();
    return { ok: true, deduplicated: false, invalidatedStale: false, assignment: { ...assignment } };
  }

  /**
   * Opens or returns the single authorized draft PR for an assigned issue.
   * Refuses stale assignments, untrusted forks, invalid head SHAs, or non-draft / merge requests.
   */
  recordDraftPrPublication(params: {
    issueNumber: number;
    prNumber: number;
    headSha: string;
    prTitle: string;
    prBody: string;
    baseBranch: string;
    isFork: boolean;
    headRepoFullName: string;
    baseRepoFullName: string;
    deliveryRecordDigest: string;
    nowIso?: string;
  }): { ok: true; created: boolean; assignment: QueueAssignmentRecord } | QueueAutopilotRefusal {
    const nowIso = params.nowIso ?? new Date().toISOString();
    if (isUntrustedForkPullRequest(params)) {
      return {
        ok: false,
        code: 'FORK_PR_READ_ONLY',
        reason: 'Untrusted fork PRs are strictly read-only and cannot receive draft PR write grants.',
      };
    }
    if (this.policy.mode !== 'single_issue_execution' || params.baseRepoFullName !== this.policy.repository ||
        !Number.isSafeInteger(params.prNumber) || params.prNumber < 1 || !/^[a-f0-9]{64}$/.test(params.deliveryRecordDigest)) {
      return { ok: false, code: 'ISSUE_NOT_ELIGIBLE', reason: 'Draft scope or Delivery Record is invalid.' };
    }
    if (!VALID_SHA_RE.test(params.headSha)) {
      return { ok: false, code: 'INVALID_HEAD_SHA', reason: `Invalid 40-hex commit SHA: "${params.headSha}".` };
    }
    const assignment = this.assignmentsByIssue.get(params.issueNumber);
    if (!assignment) {
      return { ok: false, code: 'ISSUE_NOT_ELIGIBLE', reason: `No active assignment found for issue #${params.issueNumber}.` };
    }
    if (assignment.baseBranch !== params.baseBranch || assignment.state === 'stale_reverification_required') {
      return {
        ok: false,
        code: 'READINESS_STALE_REVISION_CHANGED',
        reason: assignment.staleReason ?? 'Assignment is stale and requires re-verification before publication.',
      };
    }
    const existingPr = this.draftPrsByIssue.get(params.issueNumber);
    if (existingPr) {
      if (existingPr.prNumber !== params.prNumber || existingPr.headSha !== params.headSha.toLowerCase() ||
          assignment.prBodyDigest !== computePrBodyDigest(params.prTitle, params.prBody) ||
          assignment.deliveryRecordDigest !== params.deliveryRecordDigest) {
        return { ok: false, code: 'READINESS_STALE_REVISION_CHANGED', reason: 'Conflicting draft publication.' };
      }
      // Idempotency guarantee: never open a second draft PR for the same issue!
      assignment.duplicateEventsSuppressed += 1;
      assignment.updatedAt = nowIso;
      return { ok: true, created: false, assignment: { ...assignment } };
    }

    this.draftPrsByIssue.set(params.issueNumber, {
      prNumber: params.prNumber,
      headSha: params.headSha.toLowerCase(),
      dedupKey: assignment.dedupKey,
    });
    assignment.prNumber = params.prNumber;
    assignment.prHeadSha = params.headSha.toLowerCase();
    assignment.prBodyDigest = computePrBodyDigest(params.prTitle, params.prBody);
    assignment.baseBranch = params.baseBranch;
    assignment.deliveryRecordDigest = params.deliveryRecordDigest;
    assignment.state = 'draft_pr_opened';
    assignment.updatedAt = nowIso;
    this.checkpoint();
    return { ok: true, created: true, assignment: { ...assignment } };
  }

  /**
   * Re-checks an existing assignment against updated PR metadata, required check list, or CI observations.
   * Any change to PR body, PR head SHA, target base branch, or required check list marks readiness `stale`
   * immediately; any failing current required check blocks progression (`BLOCKED_REQUIRED_CHECK_FAILED`).
   */
  reconcileAssignmentState(params: {
    issueNumber: number;
    pr: GitHubQueuePullRequestSnapshot;
    observations: readonly CheckObservationRecord[];
    requiredCheckNames?: readonly string[];
    nowIso?: string;
    nowMs?: number;
  }): { ok: true; stale: boolean; blocked: boolean; assignment: QueueAssignmentRecord; prObservation: ReturnType<GitHubQueueAutopilotEngine['observePullRequest']> } | QueueAutopilotRefusal {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const assignment = this.assignmentsByIssue.get(params.issueNumber);
    if (!assignment) {
      return { ok: false, code: 'ISSUE_NOT_ELIGIBLE', reason: `No assignment found for issue #${params.issueNumber}.` };
    }

    const prObs = this.observePullRequest({ pr: params.pr, observations: params.observations, nowMs: params.nowMs });
    const changes: string[] = [];
    if (assignment.prNumber !== params.pr.prNumber || params.pr.repository !== this.policy.repository ||
        params.pr.baseRepoFullName !== this.policy.repository || params.pr.state !== 'open' || prObs.readOnlyFork) {
      changes.push('PR identity or state changed');
    }

    if (assignment.prHeadSha && assignment.prHeadSha.toLowerCase() !== params.pr.headSha.toLowerCase()) {
      changes.push(`PR head SHA changed (${assignment.prHeadSha.slice(0, 8)} -> ${params.pr.headSha.slice(0, 8)})`);
    }
    const newBodyDigest = computePrBodyDigest(params.pr.title, params.pr.body);
    if (assignment.prBodyDigest && assignment.prBodyDigest !== newBodyDigest) {
      changes.push('PR title/body changed');
    }
    if (assignment.baseBranch !== params.pr.baseBranch) {
      changes.push(`Target base branch changed (${assignment.baseBranch} -> ${params.pr.baseBranch})`);
    }
    if (params.requiredCheckNames) {
      const nextReqDigest = computeRequiredCheckSetDigest(params.requiredCheckNames);
      if (nextReqDigest !== assignment.requiredCheckSetDigest) {
        changes.push('Required check list changed');
      }
    }

    if (assignment.state === 'stale_reverification_required') {
      return { ok: true, stale: true, blocked: true, assignment: { ...assignment }, prObservation: prObs };
    }
    if (changes.length > 0) {
      assignment.state = 'stale_reverification_required';
      assignment.staleReason = `Dependent readiness invalidated: ${changes.join('; ')}.`;
      assignment.updatedAt = nowIso;
      this.checkpoint();
      return { ok: true, stale: true, blocked: true, assignment: { ...assignment }, prObservation: prObs };
    }

    if (!prObs.readyForHumanReview) {
      const reason = prObs.blockingReasons.join(' ');
      if (assignment.state === 'blocked_required_check_failed' && assignment.staleReason === reason) {
        return { ok: true, stale: false, blocked: true, assignment: { ...assignment }, prObservation: prObs };
      }
      assignment.state = 'blocked_required_check_failed';
      assignment.staleReason = reason;
      assignment.updatedAt = nowIso;
      this.checkpoint();
      return { ok: true, stale: false, blocked: true, assignment: { ...assignment }, prObservation: prObs };
    }

    if (assignment.state !== 'completed_draft_pr_awaiting_human') {
      assignment.state = 'completed_draft_pr_awaiting_human';
      assignment.staleReason = null;
      assignment.updatedAt = nowIso;
      this.checkpoint();
    }

    return {
      ok: true,
      stale: false,
      blocked: false,
      assignment: { ...assignment },
      prObservation: prObs,
    };
  }

  /**
   * Structurally refuses any automated merge, close, release, or deploy request (`readiness !== merge authority`).
   */
  requestTerminalGitHubAction(
    action: 'merge_pr' | 'close_issue' | 'close_pr' | 'cut_release' | 'deploy',
  ): QueueAutopilotRefusal {
    return {
      ok: false,
      code: 'AUTOMATED_MERGE_OR_CLOSE_FORBIDDEN',
      reason: `Automated "${action}" is forbidden by Phase 50 queue policy (stopBoundary="draft_pr", readiness != merge authority). Emit a human proposal instead.`,
    };
  }

  listAssignments(): QueueAssignmentRecord[] {
    return [...this.assignmentsByIssue.values()].map((a) => ({ ...a }));
  }

  getDraftPrCountForIssue(issueNumber: number): number {
    return this.draftPrsByIssue.has(issueNumber) ? 1 : 0;
  }
}
