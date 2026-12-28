// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 50 / Sprint 50.0.1 Verification Gate (`verify-phase50-github-queue-oidc`):
 *  1. [CI-FIXTURE] Observation Mode eligibility classification, exclusion reasons, default read-only
 *     refusal, and untrusted repo-checkout policy source refusal.
 *  2. [CI-FIXTURE] Bounded single-issue execution (`maxConcurrentIssues = 1`), duplicate webhook/poll
 *     idempotency (1 assignment, <= 1 draft PR), and structural refusal of automated merge/close/deploy.
 *  3. [CI-FIXTURE] Revision-pinned invalidation on issue scope, PR body, head SHA, target branch,
 *     and required-check-list mutations + failing current Windows required check blocking readiness
 *     even when an older green check from a prior commit arrives late.
 *  4. [CI-FIXTURE] Untrusted fork strictly read-only (`FORK_PR_READ_ONLY`), OIDC identity strictly
 *     separate from write grants (`OIDC_WRITE_GRANT_SEPARATE`), and single reconciled marker comment.
 *  5. [NATIVE-CANDIDATE] Loopback HTTP OIDC JWKS issuer + mock GitHub REST API end-to-end execution
 *     through `bin/agent-os.mjs github-action` and `actions/agent-os-action/action.yml` validation.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import {
  GitHubQueueAutopilotEngine,
  planReconciledMarkerComment,
  type GitHubQueueIssueSnapshot,
  type GitHubQueuePullRequestSnapshot,
  type OperatorGitHubQueuePolicy,
} from '../../packages/protocol-core/src/github-queue-autopilot.js';
import {
  evaluateActionWriteGrant,
  verifyGitHubOidcToken,
  type JwksDocument,
} from '../../packages/protocol-core/src/oidc-github-action.js';
import type { CheckObservationRecord } from '../../packages/protocol-core/src/pr-event-reconciler.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');

const SHA_OLD = '1111111111111111111111111111111111111111';
const SHA_CURR = '2222222222222222222222222222222222222222';
const SHA_NEXT = '3333333333333333333333333333333333333333';

function b64url(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function signTestJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  alg: 'RS256' | 'EdDSA',
): string {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const signingInput = Buffer.from(`${h}.${p}`, 'ascii');
  const sig = alg === 'EdDSA' ? cryptoSign(null, signingInput, privateKey) : cryptoSign('sha256', signingInput, privateKey);
  return `${h}.${p}.${b64url(sig)}`;
}

function makePolicy(mode: 'observation' | 'single_issue_execution' = 'observation'): OperatorGitHubQueuePolicy {
  return {
    repository: 'ronnikc/disposable-demo',
    mode,
    maxConcurrentIssues: 1,
    policySource: 'operator_config',
    requiredLabels: ['agent-os-ready'],
    excludedLabels: ['manual-only', 'security-embargo'],
    allowedAuthorAssociations: ['OWNER', 'MEMBER', 'COLLABORATOR'],
    allowedBaseBranches: ['main'],
    requiredCheckNames: ['verify (ubuntu-latest)', 'verify (windows-latest)'],
    maxBudgetUsd: 0,
    stopBoundary: 'draft_pr',
  };
}

function makeIssue(overrides: Partial<GitHubQueueIssueSnapshot> = {}): GitHubQueueIssueSnapshot {
  return {
    repository: 'ronnikc/disposable-demo',
    issueNumber: 42,
    title: 'Fix flaky pagination boundary',
    body: 'Reproduce off-by-one bug in src/pagination.ts and add unit test.',
    state: 'open',
    labels: ['agent-os-ready', 'bug'],
    authorLogin: 'ronnikc',
    authorAssociation: 'OWNER',
    targetBranch: 'main',
    declaredPaths: ['src/pagination.ts', 'test/pagination.test.ts'],
    updatedAt: '2026-12-28T06:00:00Z',
    ...overrides,
  };
}

function makePr(overrides: Partial<GitHubQueuePullRequestSnapshot> = {}): GitHubQueuePullRequestSnapshot {
  return {
    repository: 'ronnikc/disposable-demo',
    prNumber: 101,
    title: 'fix: pagination boundary (#42)',
    body: 'Addresses #42 with isolated unit test.',
    state: 'open',
    draft: true,
    headSha: SHA_CURR,
    headRepoFullName: 'ronnikc/disposable-demo',
    baseRepoFullName: 'ronnikc/disposable-demo',
    baseBranch: 'main',
    isFork: false,
    authorLogin: 'ronnikc',
    authorAssociation: 'OWNER',
    updatedAt: '2026-12-28T06:05:00Z',
    ...overrides,
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<void> {
  console.log('\n=== Phase 50 (Sprint 50.0.1) — GitHub Queue Autopilot & OIDC Action Gate ===');

  // 1. Observation Mode & Untrusted Repo Policy Refusal
  assert.throws(
    () =>
      new GitHubQueueAutopilotEngine({
        ...makePolicy('single_issue_execution'),
        policySource: 'repo_checkout',
      }),
    /POLICY_UNTRUSTED_REPO_SOURCE/,
    'Policy loaded from untrusted repo checkout must fail closed',
  );

  const obsEngine = new GitHubQueueAutopilotEngine(makePolicy('observation'));
  const eligibleDecision = obsEngine.observeIssue(makeIssue());
  assert.equal(eligibleDecision.eligible, true);
  assert.equal(eligibleDecision.executionAllowed, false, 'Observation Mode must classify eligible without authorizing execution');

  const excludedDecision = obsEngine.observeIssue(
    makeIssue({
      issueNumber: 43,
      labels: ['manual-only'],
      authorAssociation: 'FIRST_TIME_CONTRIBUTOR',
      targetBranch: 'release/v9',
    }),
  );
  assert.equal(excludedDecision.eligible, false);
  assert.ok(excludedDecision.exclusionReasons.length >= 4, 'Must disclose all explicit exclusion reasons');

  const obsRefusal = obsEngine.ingestIssueEvent(makeIssue());
  assert.equal(obsRefusal.ok, false);
  assert.equal(obsRefusal.code, 'OBSERVATION_MODE_ONLY');
  console.log('  PASS 1 [CI-FIXTURE] Observation Mode eligibility, exclusion reasons & untrusted-repo policy refusal');

  // 2. Bounded Single-Issue Execution, Webhook/Poll Deduplication & Terminal Action Refusal
  const execEngine = new GitHubQueueAutopilotEngine(makePolicy('single_issue_execution'));
  const state = mkdtempSync(join(tmpdir(), 'operator-queue-'));
  try {
    const policy = makePolicy('single_issue_execution');
    const a = new GitHubQueueAutopilotEngine(policy, state);
    const b = new GitHubQueueAutopilotEngine(policy, state);
    assert.equal(a.ingestIssueEvent(makeIssue()).ok, true);
    assert.throws(() => b.ingestIssueEvent(makeIssue({ issueNumber: 44 })), /EEXIST/);
    const restored = new GitHubQueueAutopilotEngine(policy, state);
    const replay = restored.ingestIssueEvent(makeIssue());
    assert.ok(replay.ok && replay.deduplicated);
    assert.equal(restored.ingestIssueEvent(makeIssue({ issueNumber: 44 })).ok, false);
  } finally { rmSync(state, { recursive: true, force: true }); }
  const firstIngest = execEngine.ingestIssueEvent(makeIssue());
  assert.equal(firstIngest.ok, true);
  assert.equal(firstIngest.deduplicated, false);

  // Duplicate webhook + polling restart for the exact same revision -> exact same assignment, zero duplication!
  const dupWebhook = execEngine.ingestIssueEvent(makeIssue());
  const dupPoll = execEngine.ingestIssueEvent(makeIssue());
  assert.equal(dupWebhook.ok, true);
  assert.equal(dupWebhook.deduplicated, true);
  assert.equal(dupWebhook.assignment.assignmentId, firstIngest.assignment.assignmentId);
  assert.equal(dupPoll.ok, true);
  assert.equal(dupPoll.assignment.duplicateEventsSuppressed, 2);
  assert.equal(execEngine.listAssignments().length, 1);

  // Second distinct issue blocked by maxConcurrentIssues = 1
  const secondIssueBlocked = execEngine.ingestIssueEvent(makeIssue({ issueNumber: 44, title: 'Second issue' }));
  assert.equal(secondIssueBlocked.ok, false);
  assert.equal(secondIssueBlocked.code, 'CONCURRENCY_LIMIT_REACHED');

  // Draft PR publication idempotency: repeated publish calls produce <= 1 draft PR!
  const prPub1 = execEngine.recordDraftPrPublication({
    issueNumber: 42,
    prNumber: 101,
    headSha: SHA_CURR,
    prTitle: 'fix: pagination boundary (#42)',
    prBody: 'Addresses #42 with isolated unit test.',
    baseBranch: 'main',
    isFork: false,
    headRepoFullName: 'ronnikc/disposable-demo',
    baseRepoFullName: 'ronnikc/disposable-demo',
    deliveryRecordDigest: 'a'.repeat(64),
  });
  const prPub2 = execEngine.recordDraftPrPublication({
    issueNumber: 42,
    prNumber: 101,
    headSha: SHA_CURR,
    prTitle: 'fix: pagination boundary (#42)',
    prBody: 'Addresses #42 with isolated unit test.',
    baseBranch: 'main',
    isFork: false,
    headRepoFullName: 'ronnikc/disposable-demo',
    baseRepoFullName: 'ronnikc/disposable-demo',
    deliveryRecordDigest: 'a'.repeat(64),
  });
  assert.equal(execEngine.recordDraftPrPublication({
    issueNumber: 42, prNumber: 102, headSha: SHA_CURR, prTitle: makePr().title, prBody: makePr().body,
    baseBranch: 'main', isFork: false, headRepoFullName: makePr().repository,
    baseRepoFullName: makePr().repository, deliveryRecordDigest: 'a'.repeat(64),
  }).ok, false);
  assert.equal(prPub1.ok, true);
  assert.equal(prPub1.created, true);
  assert.equal(prPub2.ok, true);
  assert.equal(prPub2.created, false);
  assert.equal(prPub2.assignment.prNumber, 101, 'Duplicate publish must return original draft PR #101');
  assert.equal(execEngine.getDraftPrCountForIssue(42), 1);

  // Automated merge / close / release / deploy structurally refused
  for (const act of ['merge_pr', 'close_issue', 'close_pr', 'cut_release', 'deploy'] as const) {
    const refusal = execEngine.requestTerminalGitHubAction(act);
    assert.equal(refusal.ok, false);
    assert.equal(refusal.code, 'AUTOMATED_MERGE_OR_CLOSE_FORBIDDEN');
  }
  console.log('  PASS 2 [CI-FIXTURE] Single-issue concurrency cap, webhook/poll dedup (1 assignment, 1 draft PR) & merge/close refusal');

  // 3. Revision-Pinned Invalidation + Failing Current Windows Check Cannot Be Cleared By Older Green
  const subjectId = 'ronnikc/disposable-demo#101';
  const winFailWithOlderGreen: CheckObservationRecord[] = [
    {
      observation_id: 'obs-ubuntu-pass',
      subject_kind: 'pr',
      subject_id: subjectId,
      commit_sha: SHA_CURR,
      revision_role: 'current_head',
      check_name: 'verify (ubuntu-latest)',
      required: true,
      verdict: 'passed',
      completed_at: '2026-12-28T06:06:00Z',
      observed_at: '2026-12-28T06:06:00Z',
      source_kind: 'github_api',
    },
    {
      observation_id: 'obs-win-fail-current',
      subject_kind: 'pr',
      subject_id: subjectId,
      commit_sha: SHA_CURR,
      revision_role: 'current_head',
      check_name: 'verify (windows-latest)',
      required: true,
      verdict: 'failed',
      completed_at: '2026-12-28T06:07:00Z',
      observed_at: '2026-12-28T06:07:00Z',
      source_kind: 'github_api',
    },
    {
      // Older green arriving LATER from prior commit SHA_OLD must NEVER clear failing SHA_CURR!
      observation_id: 'obs-win-green-earlier-late',
      subject_kind: 'pr',
      subject_id: subjectId,
      commit_sha: SHA_OLD,
      revision_role: 'earlier',
      check_name: 'verify (windows-latest)',
      required: true,
      verdict: 'passed',
      completed_at: '2026-12-28T06:08:30Z',
      observed_at: '2026-12-28T06:08:30Z',
      source_kind: 'github_api',
    },
  ];
  const winBlocked = execEngine.reconcileAssignmentState({
    issueNumber: 42,
    pr: makePr(),
    observations: winFailWithOlderGreen,
    nowMs: Date.parse('2026-12-28T06:09:00Z'),
  });
  assert.equal(winBlocked.ok, true);
  assert.equal(winBlocked.blocked, true);
  assert.equal(winBlocked.assignment.state, 'blocked_required_check_failed');
  assert.equal(winBlocked.prObservation.blockingCode, 'BLOCKED_REQUIRED_CHECK_FAILED');

  // Verify every scope/revision mutation invalidates readiness -> stale!
  const allGreen: CheckObservationRecord[] = [
    winFailWithOlderGreen[0]!,
    {
      ...winFailWithOlderGreen[1]!,
      observation_id: 'obs-win-pass-current',
      verdict: 'passed',
    },
  ];
  assert.equal(execEngine.ingestIssueEvent(makeIssue({ issueNumber: 44 })).ok, false);
  const reconcile = (stamp: string, observations = allGreen) =>
    execEngine.reconcileAssignmentState({ issueNumber: 42, pr: makePr(), observations, nowMs: Date.parse(stamp) });
  const recovered = reconcile('2026-12-28T06:10:00Z');
  assert.ok(recovered.ok && !recovered.blocked && recovered.assignment.state === 'completed_draft_pr_awaiting_human');
  const expired = reconcile('2026-12-28T07:10:00Z');
  assert.ok(expired.ok && expired.blocked && !expired.prObservation.readyForHumanReview);
  // (a) PR head SHA changed
  const headStale = execEngine.reconcileAssignmentState({
    issueNumber: 42,
    pr: makePr({ headSha: SHA_NEXT }),
    observations: allGreen,
    nowMs: Date.parse('2026-12-28T06:10:00Z'),
  });
  assert.equal(headStale.ok, true);
  assert.equal(headStale.stale, true);
  assert.equal(headStale.assignment.state, 'stale_reverification_required');
  assert.match(headStale.assignment.staleReason ?? '', /PR head SHA changed/);

  const replayGreen = reconcile('2026-12-28T06:10:00Z');
  assert.ok(replayGreen.ok && replayGreen.stale && replayGreen.blocked);
  // (b) PR body changed, (c) target base branch changed, (d) required check list changed, (e) issue scope changed
  const engB = new GitHubQueueAutopilotEngine(makePolicy('single_issue_execution'));
  engB.ingestIssueEvent(makeIssue());
  engB.recordDraftPrPublication({
    issueNumber: 42,
    prNumber: 101,
    headSha: SHA_CURR,
    prTitle: 'fix: pagination boundary (#42)',
    prBody: 'Addresses #42 with isolated unit test.',
    baseBranch: 'main',
    isFork: false,
    headRepoFullName: 'ronnikc/disposable-demo',
    baseRepoFullName: 'ronnikc/disposable-demo',
    deliveryRecordDigest: 'b'.repeat(64),
  });
  const bodyAndReqStale = engB.reconcileAssignmentState({
    issueNumber: 42,
    pr: makePr({ body: 'Scope expanded to alter auth middleware too', baseBranch: 'develop' }),
    observations: allGreen,
    requiredCheckNames: ['verify (ubuntu-latest)', 'verify (windows-latest)', 'rust-check'],
    nowMs: Date.parse('2026-12-28T06:10:00Z'),
  });
  assert.equal(bodyAndReqStale.ok, true);
  assert.equal(bodyAndReqStale.stale, true);
  assert.match(bodyAndReqStale.assignment.staleReason ?? '', /PR title\/body changed/);
  assert.match(bodyAndReqStale.assignment.staleReason ?? '', /Target base branch changed/);
  assert.match(bodyAndReqStale.assignment.staleReason ?? '', /Required check list changed/);

  const issueScopeChanged = engB.ingestIssueEvent(makeIssue({ body: 'Updated scope: also touch billing' }));
  assert.equal(issueScopeChanged.ok, true);
  assert.equal(issueScopeChanged.invalidatedStale, true);
  assert.equal(issueScopeChanged.assignment.state, 'stale_reverification_required');
  console.log('  PASS 3 [CI-FIXTURE] Revision-pinned staleness (issue/PR/head/base/checks) & failing Windows check blocking');

  // 4. Untrusted Fork Read-Only Isolation, Separate OIDC Identity vs Write Grants & Single Marker Comment
  const forkPubRefusal = execEngine.recordDraftPrPublication({
    issueNumber: 42,
    prNumber: 105,
    headSha: SHA_CURR,
    prTitle: 'fork pr',
    prBody: 'from fork',
    baseBranch: 'main',
    isFork: true,
    headRepoFullName: 'external-user/disposable-demo',
    baseRepoFullName: 'ronnikc/disposable-demo',
    deliveryRecordDigest: 'c'.repeat(64),
  });
  assert.equal(forkPubRefusal.ok, false);
  assert.equal(forkPubRefusal.code, 'FORK_PR_READ_ONLY');

  const edKeys = generateKeyPairSync('ed25519');
  const edPubJwk = { ...edKeys.publicKey.export({ format: 'jwk' }), kid: 'ed-k1', alg: 'EdDSA', use: 'sig' };
  const jwksEd: JwksDocument = { keys: [edPubJwk] };
  const nowSec = Math.floor(Date.now() / 1000);
  const workflowRef = 'ronnikc/disposable-demo/.github/workflows/steward.yml@refs/pull/101/merge';
  const validJwt = signTestJwt(
    { alg: 'EdDSA', kid: 'ed-k1', typ: 'JWT' },
    {
      iss: 'https://token.actions.githubusercontent.com',
      aud: 'agent-os-protocol',
      sub: 'repo:ronnikc/disposable-demo:pull_request',
      repository: 'ronnikc/disposable-demo',
      sha: SHA_CURR,
      event_name: 'pull_request',
      iat: nowSec, workflow_ref: workflowRef,
      exp: nowSec + 300,
      nbf: nowSec - 10,
    },
    edKeys.privateKey,
    'EdDSA',
  );
  const oidcOk = await verifyGitHubOidcToken({
    token: validJwt,
    expectedAudience: 'agent-os-protocol',
    expectedRepository: 'ronnikc/disposable-demo',
    jwks: jwksEd,
    nowSec,
  });
  assert.equal(oidcOk.ok, true);
  assert.equal(oidcOk.identityVerified, true);
  assert.equal(oidcOk.writeGrantImplied, false, 'OIDC identity alone must NEVER imply write authority');

  // Separate write grant check: missing grant refuses write, untrusted fork refuses write even WITH grant!
  const noGrant = evaluateActionWriteGrant({
    oidc: oidcOk,
    requestedOperation: 'upsert_reconciled_comment',
    isFork: false,
    operatorWriteGrant: null,
  });
  assert.equal(noGrant.allowed, false);
  assert.equal(noGrant.code, 'OIDC_WRITE_GRANT_SEPARATE');

  const forkWithGrant = evaluateActionWriteGrant({
    oidc: oidcOk,
    requestedOperation: 'upsert_reconciled_comment',
    isFork: true,
    operatorWriteGrant: {
      granted: true,
      grantId: 'grant-99',
      allowedRepository: 'ronnikc/disposable-demo',
      allowedOperations: ['upsert_reconciled_comment'],
    },
  });
  assert.equal(forkWithGrant.allowed, false);
  assert.equal(forkWithGrant.code, 'FORK_PR_READ_ONLY');

  // Reconciled marker comment plan: create -> update -> noop, autoMergeOrClosePermitted === false
  const plan1 = planReconciledMarkerComment({
    repository: 'ronnikc/disposable-demo',
    subjectKind: 'pr',
    number: 101,
    headSha: SHA_CURR,
    readinessStatus: 'blocked_required_check_failed',
    summaryLines: ['verify (windows-latest) failed on 22222222'],
    existingComments: [],
  });
  assert.equal(plan1.action, 'create');
  assert.equal(plan1.autoMergeOrClosePermitted, false);

  const plan2 = planReconciledMarkerComment({
    repository: 'ronnikc/disposable-demo',
    subjectKind: 'pr',
    number: 101,
    headSha: SHA_CURR,
    readinessStatus: 'ready',
    summaryLines: ['All required checks passed on 22222222'],
    existingComments: [{ id: 700, body: plan1.body }],
  });
  assert.equal(plan2.action, 'update');
  assert.equal(plan2.existingCommentId, 700);

  const plan3 = planReconciledMarkerComment({
    repository: 'ronnikc/disposable-demo',
    subjectKind: 'pr',
    number: 101,
    headSha: SHA_CURR,
    readinessStatus: 'ready',
    summaryLines: ['All required checks passed on 22222222'],
    existingComments: [{ id: 700, body: plan2.body }],
  });
  assert.equal(plan3.action, 'noop');
  console.log('  PASS 4 [CI-FIXTURE] Untrusted fork read-only, OIDC identity != write grant & single reconciled marker comment');

  // 5. [NATIVE-CANDIDATE] Loopback HTTP OIDC JWKS + Mock GitHub REST API via `bin/agent-os.mjs github-action`
  const rsaKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaPubJwk = { ...rsaKeys.publicKey.export({ format: 'jwk' }), kid: 'rsa-k1', alg: 'RS256', use: 'sig' };
  const comments: Array<{ id: number; body: string }> = [];
  let liveRepo = 'external/disposable-demo';
  let nextCommentId = 9001;
  let serverOrigin = '';

  const mockServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', serverOrigin);
    if (req.method === 'GET' && url.pathname === '/.well-known/jwks') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: [rsaPubJwk] }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/oidc/token') {
      const aud = url.searchParams.get('audience') ?? 'agent-os-protocol';
      const now = Math.floor(Date.now() / 1000);
      const token = signTestJwt(
        { alg: 'RS256', kid: 'rsa-k1', typ: 'JWT' },
        {
          iss: serverOrigin,
          aud,
          sub: 'repo:ronnikc/disposable-demo:pull_request',
          repository: 'ronnikc/disposable-demo',
          sha: SHA_CURR,
          event_name: 'pull_request',
          iat: now, ref: 'refs/pull/101/merge', workflow_ref: workflowRef,
          job_workflow_ref: 'ronnikc/disposable-demo/.github/workflows/steward.yml@refs/heads/main',
          exp: now + 300,
          nbf: now - 5,
        },
        rsaKeys.privateKey,
        'RS256',
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ value: token }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/repos/ronnikc/disposable-demo/pulls/101') {
      res.end(JSON.stringify({ number: 101, state: 'open', head: { sha: SHA_CURR, repo: { full_name: liveRepo } },
        base: { repo: { full_name: 'ronnikc/disposable-demo' } } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/repos/ronnikc/disposable-demo/issues/101/comments') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const page = Number(url.searchParams.get('page'));
      const other = Array.from({ length: 100 }, (_, i) => ({
        id: i + 1, body: plan1.body, user: { login: 'unrelated' },
      }));
      res.end(JSON.stringify(page === 1 ? other : comments.map((c) => ({ ...c, user: { login: 'steward[bot]' } }))));

      return;
    }
    if (req.method === 'POST' && url.pathname === '/repos/ronnikc/disposable-demo/issues/101/comments') {
      const payload = JSON.parse(await readBody(req)) as { body: string };
      const item = { id: nextCommentId++, body: payload.body };
      comments.push(item);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(item));
      return;
    }
    const patchMatch = url.pathname.match(/^\/repos\/ronnikc\/disposable-demo\/issues\/comments\/(\d+)$/);
    if (req.method === 'PATCH' && patchMatch) {
      const id = Number.parseInt(patchMatch[1]!, 10);
      const payload = JSON.parse(await readBody(req)) as { body: string };
      const existing = comments.find((c) => c.id === id);
      if (!existing) {
        res.writeHead(404);
        res.end('{}');
        return;
      }
      existing.body = payload.body;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(existing));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  await new Promise<void>((resolveListen) => mockServer.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = mockServer.address() as AddressInfo;
  serverOrigin = `http://127.0.0.1:${addr.port}`;

  try {
    const binPath = join(REPO_ROOT, 'bin/agent-os.mjs');
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ACTIONS_ID_TOKEN_REQUEST_URL: `${serverOrigin}/oidc/token`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'mock-request-bearer',
      GITHUB_WORKFLOW_REF: workflowRef, GITHUB_SHA: SHA_CURR, GITHUB_OUTPUT: '',
      AGENT_OS_COMMENT_GRANT: JSON.stringify({
        grantId: 'grant-phase50-ok', allowedRepository: 'ronnikc/disposable-demo',
        workflowRef, jobSha: SHA_CURR, prNumber: 101, headSha: SHA_CURR,
        expiresAtIso: new Date(Date.now() + 300_000).toISOString(), commentAuthor: 'steward[bot]',
      }),
      AGENT_OS_GITHUB_WRITE_TOKEN: 'mock-write-token',
    };

    // (a) Untrusted fork must be refused write (exit non-zero, 0 comments posted)
    let forkFailed = false;
    try {
      await execFileAsync(
        process.execPath,
        [
          binPath,
          'github-action',
          '--repo',
          'ronnikc/disposable-demo',
          '--pr',
          '101',
          '--sha',
          SHA_CURR,
          '--mode',
          'upsert_reconciled_comment',
          '--is-fork',
          'true',
          '--write-grant-id',
          'grant-phase50-ok',
          '--issuer',
          serverOrigin,
          '--api-base-url',
          serverOrigin,
          '--allow-loopback-issuer',
        ],
        { env: baseEnv, encoding: 'utf8', windowsHide: true, timeout: 15_000 },
      );
    } catch (err) {
      const stdout = String((err as { stdout?: string }).stdout ?? '');
      assert.ok(stdout.includes('FORK_PR_READ_ONLY'), `Expected FORK_PR_READ_ONLY, got: ${stdout}`);
      forkFailed = true;
    }
    assert.equal(forkFailed, true);
    assert.equal(comments.length, 0);

    // (b) Authorized non-fork creates exactly ONE reconciled marker comment, then updates in place!
    // A false fork assertion cannot override GitHub's PR metadata. Exercise the pinned Action entrypoint directly.
    const direct = ['--experimental-transform-types', '--import', './actions/agent-os-action/resolve-source.mjs',
      './agent-os/scripts/oidc-action-cli.ts', '--repo', 'ronnikc/disposable-demo', '--pr', '101',
      '--sha', SHA_CURR, '--mode', 'upsert_reconciled_comment', '--is-fork', 'false',
      '--write-grant-id', 'grant-phase50-ok', '--issuer', serverOrigin, '--api-base-url', serverOrigin, '--allow-loopback-issuer'];
    await assert.rejects(execFileAsync(process.execPath, direct, { env: baseEnv, cwd: REPO_ROOT }),
      (e: { stdout?: string }) => String(e.stdout).includes('FORK_OR_STALE_PR_READ_ONLY'));
    assert.equal(comments.length, 0);
    liveRepo = 'ronnikc/disposable-demo';
    const { stdout: run1Out } = await execFileAsync(
      process.execPath,
      [
        binPath,
        'github-action',
        '--repo',
        'ronnikc/disposable-demo',
        '--pr',
        '101',
        '--sha',
        SHA_CURR,
        '--mode',
        'upsert_reconciled_comment',
        '--is-fork',
        'false',
        '--write-grant-id',
        'grant-phase50-ok',
        '--readiness-status',
        'running',
        '--summary',
        'Initial CI observation in progress.',
        '--issuer',
        serverOrigin,
        '--api-base-url',
        serverOrigin,
        '--allow-loopback-issuer',
      ],
      { env: baseEnv, encoding: 'utf8', windowsHide: true, timeout: 15_000 },
    );
    const run1 = JSON.parse(run1Out) as { ok: boolean; upsert: { plan: { action: string } } };
    assert.equal(run1.ok, true);
    assert.equal(run1.upsert.plan.action, 'create');
    assert.equal(comments.length, 1);

    const { stdout: run2Out } = await execFileAsync(
      process.execPath,
      [
        binPath,
        'github-action',
        '--repo',
        'ronnikc/disposable-demo',
        '--pr',
        '101',
        '--sha',
        SHA_CURR,
        '--mode',
        'upsert_reconciled_comment',
        '--is-fork',
        'false',
        '--write-grant-id',
        'grant-phase50-ok',
        '--readiness-status',
        'ready',
        '--summary',
        'All required checks passed on pinned SHA.',
        '--issuer',
        serverOrigin,
        '--api-base-url',
        serverOrigin,
        '--allow-loopback-issuer',
      ],
      { env: baseEnv, encoding: 'utf8', windowsHide: true, timeout: 15_000 },
    );
    const run2 = JSON.parse(run2Out) as { ok: boolean; upsert: { plan: { action: string } } };
    assert.equal(run2.ok, true);
    assert.equal(run2.upsert.plan.action, 'update');
    assert.equal(comments.length, 1, 'Second run must update the single marker comment in place (zero spam)');
    assert.ok(comments[0]!.body.includes('Human Proposals (Never Executed Automatically)'));

    // (c) Verify official composite GitHub Action manifest exists and stays fail-closed on fork default
    const actionYaml = readFileSync(join(REPO_ROOT, 'actions/agent-os-action/action.yml'), 'utf8');
    assert.ok(actionYaml.includes("default: 'read_only_observe'"));
    assert.ok(actionYaml.includes("default: 'true'"), 'is-fork must default to true (fail-closed)');
    assert.ok(actionYaml.includes('resolve-source.mjs'));
    assert.ok(!actionYaml.includes('./bin/agent-os.mjs'));
    assert.ok(actionYaml.includes('github.event.pull_request.head.repo.full_name == github.repository'));
  } finally {
    await new Promise<void>((r) => mockServer.close(() => r()));
  }
  console.log('  PASS 5 [NATIVE-CANDIDATE] Loopback HTTP OIDC JWKS + mock GitHub REST API action E2E (1 in-place comment, fork refused)');
  console.log('\nALL 5/5 PHASE 50 (SPRINT 50.0.1) GITHUB QUEUE & OIDC ACTION CHECKS PASSED.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
