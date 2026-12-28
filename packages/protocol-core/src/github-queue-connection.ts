// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import {
  GitHubQueueAutopilotEngine,
  type GitHubQueueIssueSnapshot, type GitHubQueuePullRequestSnapshot, type OperatorGitHubQueuePolicy,
} from './github-queue-autopilot.js';
import type { CheckObservationRecord } from './pr-event-reconciler.js';
import type { ProjectPlanNode } from './project-orchestration.js';

interface Connection extends OperatorGitHubQueuePolicy {
  projectId: string;
  workspace?: string;
  lobbyId?: string;
  stateDir?: string;
  worker?: string;
  reviewer?: string;
  paths?: string[];
  acceptanceChecks?: string[];
  checkAppId: number;
}

type Issue = {
  number: number; title: string; body: string | null; state: 'open' | 'closed'; pull_request?: unknown;
  user: { login: string }; author_association: string; labels: {name: string}[]; updated_at: string;
};
type Pull = Issue & {
  head: { sha: string; repo: { full_name: string } | null }; base: { ref: string; repo: { full_name: string } };
  draft: boolean;
};
type Check = {
  id: number; name: string; head_sha: string; completed_at: string | null;
  conclusion: string | null; status: string; app?: { id?: number };
};

// The operator supplies a single project binding to the service process. No
// checkout file, request field or GitHub issue text becomes a policy source.
export function connectOperatorQueue(scope: { projectId: string; workspace?: string; lobbyId?: string },
  transport: typeof fetch = globalThis.fetch) {
  const raw = process.env.AGENT_OS_GITHUB_QUEUE;
  if (!raw) return null;
  const token = process.env.AGENT_OS_GITHUB_READ_TOKEN;
  const cfg = JSON.parse(raw) as Connection;
  if (cfg.projectId !== scope.projectId || !scope.projectId) return null;
  const root = scope.workspace ? realpathSync(scope.workspace) : null;
  if (root ? cfg.workspace !== root || cfg.lobbyId :
      !scope.lobbyId || cfg.lobbyId !== scope.lobbyId || cfg.workspace) return null;
  const repository = cfg.repository;
  const branch = cfg.allowedBaseBranches?.[0];
  if (!/^[a-z0-9-]+\/[a-z0-9_-][\w.-]*$/i.test(repository) || !branch ||
      !Number.isSafeInteger(cfg.checkAppId) || cfg.checkAppId < 1 || !cfg.requiredCheckNames?.length ||
      !cfg.allowedAuthorAssociations?.length || !Array.isArray(cfg.requiredLabels) || !Array.isArray(cfg.excludedLabels)) {
    throw new Error('Invalid GitHub queue policy.');
  }
  const mode = root && cfg.mode === 'single_issue_execution' ? 'single_issue_execution' : 'observation';
  let directory: string | undefined;
  if (root && mode === 'single_issue_execution') {
    directory = cfg.stateDir;
    if (!directory || !isAbsolute(directory) || directory !== realpathSync(directory) ||
        !cfg.worker || !cfg.reviewer || cfg.worker === cfg.reviewer || !cfg.paths?.length ||
        !cfg.acceptanceChecks?.length || !cfg.requiredLabels.length || cfg.maxBudgetUsd !== 0) {
      throw new Error('Execution requires private state, explicit paths, a local worker, checks and independent review.');
    }
    const st = lstatSync(directory);
    const rel = relative(root, directory);
    if ((!isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel)) || !st.isDirectory() ||
        (process.platform !== 'win32' && (st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0))) {
      throw new Error('Use a private state directory outside the workspace.');
    }
  }
  const engine = new GitHubQueueAutopilotEngine({
    repository, mode, policySource: 'operator_config', stopBoundary: 'draft_pr', maxConcurrentIssues: 1,
    maxBudgetUsd: 0, requiredCheckNames: cfg.requiredCheckNames, allowedBaseBranches: cfg.allowedBaseBranches,
    requiredLabels: cfg.requiredLabels, excludedLabels: cfg.excludedLabels, allowedAuthorAssociations: cfg.allowedAuthorAssociations,
  }, directory);

  async function read<T>(path: string): Promise<T> {
    const response = await transport(`https://api.github.com/repos/${repository}/${path}`, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Accept: 'application/vnd.github+json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    });
    if (!response.ok) throw new Error('GitHub observation unavailable.');
    return await response.json() as T;
  }

  function snapshot(i: Issue): GitHubQueueIssueSnapshot {
    if (i.pull_request || !i.user.login || !Number.isSafeInteger(i.number)) throw new Error('Expected a GitHub issue.');
    return { repository, issueNumber: i.number, title: i.title, body: i.body ?? '', state: i.state,
      labels: i.labels.map((l) => l.name), authorLogin: i.user.login, authorAssociation: i.author_association,
      targetBranch: branch, updatedAt: i.updated_at };
  }
  async function pull(p: Pull) {
    if (!/^[a-f0-9]{40}$/.test(p.head.sha)) throw new Error('Unknown PR revision.');
    const pr: GitHubQueuePullRequestSnapshot = {
      repository, prNumber: p.number, title: p.title, body: p.body ?? '', state: p.state, draft: p.draft,
      authorLogin: p.user.login, authorAssociation: p.author_association, updatedAt: p.updated_at,
      headSha: p.head.sha, headRepoFullName: p.head.repo?.full_name ?? '', baseRepoFullName: p.base.repo.full_name,
      baseBranch: p.base.ref, isFork: p.head.repo?.full_name !== repository,
    };
    const checks = await read<{ check_runs: Check[]; total_count: number }>(
      `commits/${pr.headSha}/check-runs?filter=latest&per_page=100`);
    const observed = new Date().toISOString();
    const observations: CheckObservationRecord[] = checks.total_count === checks.check_runs.length
      ? checks.check_runs.filter((r) => r.app?.id === cfg.checkAppId && r.head_sha === pr.headSha &&
          cfg.requiredCheckNames.includes(r.name)).map(r => ({
          observation_id: String(r.id), subject_kind: 'pr', subject_id: repository + '#' + pr.prNumber,
          commit_sha: r.head_sha, revision_role: 'current_head', check_name: r.name, required: true,
          verdict: r.status !== 'completed' ? 'running' : r.conclusion === 'success' ? 'passed' : 'failed',
          completed_at: r.completed_at, observed_at: observed, source_kind: 'github_api',
        })) : [];
    const linked = engine.listAssignments().find(a => a.prNumber === pr.prNumber);
    const result = engine.observePullRequest({ pr, observations });
    const sync = linked ? engine.reconcileAssignmentState({ issueNumber: linked.issueNumber, pr, observations }) : null;
    return { number: p.number, sha: pr.headSha, fork: result.readOnlyFork,
      ready: result.readyForHumanReview && (!sync || (sync.ok && !sync.blocked)),
      reason: sync?.ok && sync.stale ? 'Revision changed' : result.blockingReasons.join(' '),
      freshness: result.reconciled.freshness, observed };
  }

  async function observe() {
    const [rawIssues, prs] = await Promise.all([
      read<Issue[]>('issues?state=open&per_page=100'), read<Pull[]>('pulls?state=open&per_page=20'),
    ]);
    const snapshots = rawIssues.filter(i => !i.pull_request).map(snapshot);
    for (const a of engine.listAssignments()) {
      if (a.state === 'stale_reverification_required') continue;
      const i = snapshots.find(row => row.issueNumber === a.issueNumber) ??
        snapshot(await read<Issue>(`issues/${a.issueNumber}`));
      if (i.issueNumber !== a.issueNumber) throw new Error('Issue identity changed.');
      const decision = engine.observeIssue(i);
      if (!decision.eligible || decision.revisionDigest !== a.issueRevisionDigest) engine.ingestIssueEvent(i);
    }
    const issues = snapshots.map(i => ({ ...engine.observeIssue(i), title: i.title }));
    const pulls = await Promise.all(prs.map(pull));
    return { repository, mode, issues, pulls, truncated: rawIssues.length === 100 || prs.length === 20,
      assignments: engine.listAssignments().map(({ issueNumber, state, prNumber }) => ({ issueNumber, state, prNumber })) };
  }

  async function refresh(number: number, revision: string) {
    if (mode !== 'single_issue_execution' || !Number.isSafeInteger(number) || number < 1) throw new Error('Read-only queue.');
    const issue = snapshot(await read<Issue>(`issues/${number}`));
    const observed = engine.observeIssue(issue);
    if (issue.issueNumber !== number || !observed.executionAllowed || revision !== observed.revisionDigest) {
      if (issue.issueNumber === number && engine.listAssignments().some(a => a.issueNumber === number)) {
        engine.ingestIssueEvent(issue);
      }
      throw new Error('Issue eligibility or scope changed.');
    }
    return issue;
  }

  async function admit(number: number, revision: string) {
    const issue = await refresh(number, revision);
    const admission = engine.ingestIssueEvent(issue);
    if (!admission.ok || admission.assignment.state !== 'assigned') throw new Error('Queue assignment unavailable.');
    const id = admission.assignment.assignmentId;
    const node: ProjectPlanNode = {
      work_unit_id: id, title: `${repository} #${number}`, description: issue.title.slice(0, 500),
      deliverable_kind: 'code_repo', assignee_agent_id: cfg.worker!, reviewer_agent_id: cfg.reviewer!,
      depends_on: [], target_paths: cfg.paths!, acceptance_checks: cfg.acceptanceChecks!,
      billing_mode: 'free_local', local_only: true, estimated_cost_usd: 0,
    };
    return { node, idempotency_key: 'queue-' + admission.assignment.dedupKey };
  }

  async function requireCurrent(id: string, target?: string, base?: string) {
    const a = engine.listAssignments().find(item => item.assignmentId === id);
    if (!a || a.state !== 'assigned' || (target && target !== 'https://github.com/' + repository) ||
        (base && base !== a.baseBranch)) throw new Error('Queue scope changed.');
    await refresh(a.issueNumber, a.issueRevisionDigest);
  }
  return { repository, mode, observe, admit, requireCurrent, engine };
}
