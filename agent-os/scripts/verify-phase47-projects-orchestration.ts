// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 WP-B (`E47-00B`) Verification Suite:
 * - Category 3 (Orchestration): Roster-driven specialist selection, DAG validation (cycle/self-review/
 *   off-roster/local-only/budget refusal), atomic child Thread + Task + worktree ONLY for `code_repo`
 *   (zero worktree for `docs_text`), independent reviewer verification, and all 5 Lobby MCP project tools
 *   (`create_project_child_thread`, `assign_project_task`, `inspect_project_board`, `ask_project_agent`,
 *   `triage_project_request`).
 * - Category 4 (Recovery & Contention): Pre-side-effect durable `project_dispatch_outbox`, idempotent
 *   re-dispatch, stale `(assignment_revision, lease_token)` fencing (`409 WORK_UNIT_FENCED`), `result_id`
 *   dedup, file-lease serialization vs. parallel non-overlapping execution, SQLite close/reopen restart
 *   reconciliation + external PR drift, quota exhaustion, silent billing-switch refusal, and strict
 *   Project Completion Gate (`409 PROJECT_COMPLETION_BLOCKED`).
 * - Category 5 (Requests & Single-Use DecisionReceipts): Boss coordination triage vs. human-only
 *   escalation (`403 HUMAN_AUTHORITY_REQUIRED`), bulk approve-all refusal (`400 BULK_APPROVAL_FORBIDDEN`),
 *   forged/untrusted/wrong-scope/expired/replayed Ed25519 receipt rejection with zero side effects, and
 *   exact single-use receipt approval & resumption.
 * - Real-Executing Disposable Two-Project Orchestration Exercise on BOTH Hosted (`startLobbyServer`)
 *   and Desktop (`handleWorkbenchRoutes` + real `git init` repo + real isolated git worktree).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DesktopProjectStore,
  ThreadWorkbenchManager,
  computeProjectApprovalTermsDigest,
  evaluateProjectCompletionReadiness,
  pathsOverlapPrefix,
  selectQualifiedRosterAgent,
  signDecisionReceiptEd25519,
  validateProjectPlanDag,
  type ProjectPlanNode,
  type ProjectRecord,
  type RosterAgentCandidate,
} from '@agent-os-protocol/protocol-core';
import { SqliteLobbyStore, startLobbyServer } from '@agent-os/lobby-server';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import {
  LobbyMcpServer,
  createHttpLobbyMcpBackend,
} from '../../packages/relay/src/lobby-mcp-server.js';
import { WorkbenchPublicationCoordinator } from '../../packages/relay/src/workbench-publisher.js';
import { handleWorkbenchRoutes } from './panel-routes/workbench-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';
import type { OperatorRequestCheck } from './panel-routes/operator-auth.js';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}:`, err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

async function httpJson(
  baseUrl: string,
  path: string,
  opts: { method?: string; token?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, any> }> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let parsed: Record<string, any> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, any>) : {};
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed };
}

function initDisposableGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@agent-os-protocol.local'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Agent OS Test'], { cwd: dir, stdio: 'pipe' });
  writeFileSync(join(dir, 'README.md'), '# Disposable Project Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'chore: initial commit'], { cwd: dir, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, stdio: 'pipe' }).toString('utf8').trim();
}

function makeFakeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  const now = new Date().toISOString();
  return {
    schemaVersion: 'phase47.project.v1',
    project_id: 'proj_unit_test',
    lobby_id: 'lobby_unit',
    name: 'Unit Project',
    goal: 'Validate DAG & selection',
    owner_id: 'did:ccd:testnet:owner',
    members: [],
    governing_policy_ref: 'default',
    visibility: 'private',
    status: 'active',
    revision: 1,
    boss_agent_id: 'boss-alpha',
    selected_roster_ids: ['boss-alpha', 'backend-eng', 'docs-writer', 'sec-reviewer'],
    root_thread_id: 'proj-root-unit',
    context_index_ref: 'project:proj_unit_test',
    credential_profile_refs: [],
    limits: {
      maxActiveWorkers: 4,
      maxChildThreads: 20,
      maxChildThreadDepth: 2,
      maxConcurrentWorktrees: 3,
    },
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

async function main(): Promise<void> {
  console.log('\n=== Phase 47 WP-B Verification (Orchestration, Outbox, DAG, MCP & Two-Project Exercise) ===\n');

  // ── 1. Unit & DAG Validation (Category 3) ──
  await test('1. Roster-driven specialist selection & DAG validation (cycles, self-review, off-roster, local-only, budget)', () => {
    const project = makeFakeProject();
    const candidates: RosterAgentCandidate[] = [
      {
        agent_id: 'docs-writer',
        provider_profile: 'ollama/local',
        skills: ['markdown'],
        available: true,
        active_workers: 0,
        max_workers: 2,
        billing_mode: 'free_local',
        local_only_capable: true,
        quota_status: 'ok',
        repo_permitted: true,
      },
      {
        agent_id: 'boss-alpha',
        provider_profile: 'ollama/local',
        skills: ['typescript', 'sql'],
        available: true,
        active_workers: 2,
        max_workers: 3,
        billing_mode: 'free_local',
        local_only_capable: true,
        quota_status: 'ok',
        repo_permitted: true,
      },
      {
        agent_id: 'backend-eng',
        provider_profile: 'ollama/local',
        skills: ['typescript', 'sql'],
        available: true,
        active_workers: 0,
        max_workers: 3,
        billing_mode: 'free_local',
        local_only_capable: true,
        quota_status: 'ok',
        repo_permitted: true,
      },
    ];
    const selected = selectQualifiedRosterAgent(project, candidates, {
      requiredSkills: ['typescript', 'sql'],
      requiresRepoAccess: true,
      localOnly: true,
    });
    assert.equal(selected.ok, true);
    if (selected.ok) {
      assert.equal(selected.agent.agent_id, 'backend-eng', 'Must pick highest-headroom qualified roster agent deterministically');
    }

    const validNodes: ProjectPlanNode[] = [
      {
        work_unit_id: 'u1',
        title: 'Build API',
        description: 'Implement endpoint',
        deliverable_kind: 'code_repo',
        assignee_agent_id: 'backend-eng',
        reviewer_agent_id: 'sec-reviewer',
        depends_on: [],
        acceptance_checks: ['npm test'],
        billing_mode: 'free_local',
        local_only: true,
        estimated_cost_usd: 0,
      },
      {
        work_unit_id: 'u2',
        title: 'Write Docs',
        description: 'Document endpoint',
        deliverable_kind: 'docs_text',
        assignee_agent_id: 'docs-writer',
        reviewer_agent_id: 'sec-reviewer',
        depends_on: ['u1'],
        acceptance_checks: ['markdown lint'],
        billing_mode: 'free_local',
        local_only: true,
        estimated_cost_usd: 0,
      },
    ];
    const okDag = validateProjectPlanDag(project, validNodes, { projectLocalOnly: true, maxBudgetUsd: 0 });
    assert.equal(okDag.ok, true);
    assert.deepEqual(okDag.topological_order, ['u1', 'u2']);

    // Cycle refusal
    const cyclic = validateProjectPlanDag(project, [
      { ...validNodes[0]!, depends_on: ['u2'] },
      { ...validNodes[1]!, depends_on: ['u1'] },
    ]);
    assert.equal(cyclic.ok, false);
    assert.equal(cyclic.code, 'TASK_DAG_CYCLE');

    // Self-review refusal
    const selfRev = validateProjectPlanDag(project, [{ ...validNodes[0]!, reviewer_agent_id: 'backend-eng' }]);
    assert.equal(selfRev.ok, false);
    assert.equal(selfRev.code, 'SELF_REVIEW_FORBIDDEN');

    // Off-roster refusal
    const offRoster = validateProjectPlanDag(project, [{ ...validNodes[0]!, assignee_agent_id: 'rogue-agent' }]);
    assert.equal(offRoster.ok, false);
    assert.equal(offRoster.code, 'AGENT_NOT_IN_PROJECT_ROSTER');

    // Local-only violation refusal
    const localOnlyViolation = validateProjectPlanDag(
      project,
      [{ ...validNodes[0]!, billing_mode: 'metered_api' }],
      { projectLocalOnly: true },
    );
    assert.equal(localOnlyViolation.ok, false);
    assert.equal(localOnlyViolation.code, 'LOCAL_ONLY_VIOLATION');

    // Budget cap refusal
    const overBudget = validateProjectPlanDag(
      project,
      [{ ...validNodes[0]!, billing_mode: 'metered_api', local_only: false, estimated_cost_usd: 5.5 }],
      { maxBudgetUsd: 1.0 },
    );
    assert.equal(overBudget.ok, false);
    assert.equal(overBudget.code, 'BUDGET_CAP_EXCEEDED');
    assert.equal(pathsOverlapPrefix(['./src//draft.ts'], ['src']), true);
    assert.equal(pathsOverlapPrefix(['docs/../src'], ['src/file.ts']), true);
    assert.equal(pathsOverlapPrefix(['.'], ['src/file.ts']), true);
    assert.equal(pathsOverlapPrefix(['src-old'], ['src']), false);
    assert.equal(evaluateProjectCompletionReadiness({
      outboxRecords: [], pendingRequestIds: [], planNodes: validNodes,
    }).ready, false, 'A plan with undispatched required work cannot complete');
  });

  // ── 2–6. Live Hosted Server + SQLite Restart + 5 MCP Tools + Receipts + Two-Project Exercise ──
  const tmpBase = mkdtempSync(join(tmpdir(), 'aos-p47-wpb-'));
  const sqlitePath = join(tmpBase, 'hosted.sqlite');
  const trustedKeys = generateKeyPairSync('ed25519');
  const untrustedKeys = generateKeyPairSync('ed25519');
  const trustedPubPem = trustedKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const prevTrustedEnv = process.env.AGENT_OS_LOBBY_TRUSTED_SIGNERS;
  process.env.AGENT_OS_LOBBY_TRUSTED_SIGNERS = trustedPubPem;

  const ownerDid = 'did:ccd:testnet:owner_wpb';
  const lobbyId = 'lobby_wpb_live';

  let store = new SqliteLobbyStore(sqlitePath);
  let handle = await startLobbyServer({ port: 0, store });
  let baseUrl = `http://127.0.0.1:${handle.port}`;

  try {
    const now = new Date().toISOString();
    await store.createLobby({
      lobby_id: lobbyId,
      org_id: 'org_wpb',
      name: 'WP-B Orchestration Lobby',
      status: 'active',
      visibility: 'public',
      join_policy: 'allowlisted',
      allowlist: [ownerDid],
      connected_agent_ids: [],
      message_seq: 0,
      created_by: ownerDid,
      created_at: now,
      updated_at: now,
    });
    await store.addMember({
      id: 'mem_owner',
      lobby_id: lobbyId,
      identity_ref: ownerDid,
      role: 'owner',
      status: 'active',
    });
    for (const id of ['boss-alpha', 'backend-eng', 'docs-writer', 'sec-reviewer']) {
      await store.addAgent(lobbyId, {
        agent_id: id, display_name: id, role: id === 'boss-alpha' ? 'boss_agent' : 'agent',
        participant_type: 'cli_agent', status: 'idle', current_work: '', agent_role: id,
        is_boss: id === 'boss-alpha', registered_at: now, last_seen: now,
      });
    }
    const ownerToken = issueSessionToken(ownerDid, lobbyId);

    let projectAId = '';
    let projectARootThreadId = '';
    let projectBId = '';
    let opCodeId = '';
    let opCodeRev = 1;
    let opCodeLease = '';
    let opDocsId = '';
    let opDocsLease = '';
    let opDependentId = '';
    let opDependentRev = 1;

    await test('2. Hosted: Create Two Concurrent Projects (overlapping roster), save DAG, dispatch with file-lease serialization & worktree separation', async () => {
      const createA = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects`, {
        method: 'POST',
        token: ownerToken,
        body: {
          name: 'Project Alpha — Core API',
          goal: 'Ship hardened API endpoint and matching docs',
          visibility: 'private',
          selected_roster_ids: ['boss-alpha', 'backend-eng', 'docs-writer', 'sec-reviewer'],
          boss_agent_id: 'boss-alpha',
          idempotency_key: 'proj-alpha-create-1',
        },
      });
      assert.equal(createA.status, 201);
      projectAId = createA.body.project.project_id;
      projectARootThreadId = createA.body.project.root_thread_id;

      const createB = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects`, {
        method: 'POST',
        token: ownerToken,
        body: {
          name: 'Project Beta — Compliance Note',
          goal: 'Draft compliance summary cleanly',
          visibility: 'private',
          selected_roster_ids: ['docs-writer', 'sec-reviewer'],
          boss_agent_id: null,
          idempotency_key: 'proj-beta-create-1',
        },
      });
      assert.equal(createB.status, 201);
      projectBId = createB.body.project.project_id;
      assert.notEqual(projectAId, projectBId);

      const savePlan = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/plan`, {
        method: 'POST',
        token: ownerToken,
        body: {
          goal: 'Hardened API + Docs',
          nodes: [
            {
              work_unit_id: 'unit-code-1',
              title: 'Implement auth guard',
              description: 'Add strict scope check in src/auth.ts',
              deliverable_kind: 'code_repo',
              assignee_agent_id: 'backend-eng',
              reviewer_agent_id: 'sec-reviewer',
              depends_on: [],
              target_paths: ['src/auth.ts'],
              acceptance_checks: ['npm run typecheck'],
              billing_mode: 'free_local',
              local_only: false,
            },
            {
              work_unit_id: 'unit-docs-1',
              title: 'Write API operator guide',
              description: 'Document auth guard without creating a git worktree',
              deliverable_kind: 'docs_text',
              assignee_agent_id: 'docs-writer',
              reviewer_agent_id: null,
              depends_on: [],
              target_paths: ['docs/guide.md'],
              acceptance_checks: ['Spelling & accuracy checked'],
              billing_mode: 'free_local',
              local_only: false,
            },
            {
              work_unit_id: 'unit-code-2',
              title: 'Extend auth guard tests',
              description: 'Depends on unit-code-1 AND shares src/auth.ts lease',
              deliverable_kind: 'code_repo',
              assignee_agent_id: 'backend-eng',
              reviewer_agent_id: 'sec-reviewer',
              depends_on: ['unit-code-1'],
              target_paths: ['src/auth.ts'],
              acceptance_checks: ['npm test'],
              billing_mode: 'free_local',
              local_only: false,
            },
          ],
        },
      });
      assert.equal(savePlan.status, 201);
      assert.deepEqual(savePlan.body.topological_order, ['unit-code-1', 'unit-docs-1', 'unit-code-2']);

      // Dispatch unit-code-1 (code_repo -> requires_worktree=true)
      const d1 = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/dispatch`, {
        method: 'POST',
        token: ownerToken,
        body: {
          idempotency_key: 'disp-code-1',
          node: savePlan.body.plan.nodes[0],
        },
      });
      assert.equal(d1.status, 201);
      assert.equal(d1.body.replayed, false);
      assert.equal(d1.body.outbox.status, 'active');
      assert.equal(d1.body.outbox.requires_worktree, true);
      assert.equal(d1.body.task.output_mode, 'repository');
      opCodeId = d1.body.outbox.operation_id;
      opCodeRev = d1.body.outbox.assignment_revision;
      opCodeLease = d1.body.outbox.lease_token;

      // Idempotent duplicate dispatch returns 200 replayed:true with same operation_id/task_id
      const d1Dup = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/dispatch`, {
        method: 'POST',
        token: ownerToken,
        body: {
          idempotency_key: 'disp-code-1',
          node: savePlan.body.plan.nodes[0],
        },
      });
      assert.equal(d1Dup.status, 200);
      assert.equal(d1Dup.body.replayed, true);
      assert.equal(d1Dup.body.outbox.operation_id, opCodeId);
      assert.equal(d1Dup.body.task.task_id, d1.body.task.task_id);

      // Dispatch unit-docs-1 (docs_text -> runs in parallel AND requires_worktree=false!)
      const dDocs = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/dispatch`, {
        method: 'POST',
        token: ownerToken,
        body: {
          idempotency_key: 'disp-docs-1',
          node: savePlan.body.plan.nodes[1],
        },
      });
      assert.equal(dDocs.status, 201);
      assert.equal(dDocs.body.outbox.status, 'active', 'Non-overlapping independent docs unit runs in parallel');
      assert.equal(dDocs.body.outbox.requires_worktree, false, 'docs_text must NOT require a git worktree');
      assert.equal(dDocs.body.task.output_mode, 'text');
      opDocsId = dDocs.body.outbox.operation_id;
      opDocsLease = dDocs.body.outbox.lease_token;

      // Dispatch unit-code-2 (depends on unit-code-1 + overlapping src/auth.ts lease -> stays queued!)
      const d2 = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/dispatch`, {
        method: 'POST',
        token: ownerToken,
        body: {
          idempotency_key: 'disp-code-2',
          node: savePlan.body.plan.nodes[2],
        },
      });
      assert.equal(d2.status, 201);
      assert.equal(d2.body.outbox.status, 'queued', 'Dependent & overlapping-file-lease unit must serialize as queued');
      opDependentId = d2.body.outbox.operation_id;
      opDependentRev = d2.body.outbox.assignment_revision;

      // Verify GET /board redacts lease_token (C1)
      const boardACheck = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/board`, {
        token: ownerToken,
      });
      assert.equal(boardACheck.status, 200);
      assert.equal(boardACheck.body.outbox[0].lease_token, undefined, 'GET /board MUST redact lease_token');

      // Verify H3: local_only rejects included_plan remote billing as well as metered_api
      const localIncludedRes = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/dispatch`, {
        method: 'POST',
        token: ownerToken,
        body: {
          idempotency_key: 'disp-local-included-bad',
          node: {
            work_unit_id: 'unit-local-inc-bad',
            title: 'Remote included_plan on localOnly',
            description: 'Must fail',
            deliverable_kind: 'docs_text',
            assignee_agent_id: 'docs-writer',
            depends_on: [],
            acceptance_checks: ['ok'],
            billing_mode: 'included_plan',
            local_only: true,
          },
        },
      });
      assert.equal(localIncludedRes.status, 403);
      assert.equal(localIncludedRes.body.code, 'LOCAL_ONLY_VIOLATION');

      // Verify H4.4: Direct PATCH /tasks/:taskId { status: 'completed' } cannot bypass outbox verification
      const directTaskPatch = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/tasks/${d1.body.task.task_id}`,
        { method: 'PATCH', token: ownerToken, body: { status: 'completed' } },
      );
      assert.equal(directTaskPatch.status, 409);
      assert.equal(directTaskPatch.body.code, 'USE_PROJECT_OUTBOX_REPORT');

      // Verify Project Beta board stays 100% isolated from Project Alpha's tasks & threads
      const boardB = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectBId}/board`, {
        token: ownerToken,
      });
      assert.equal(boardB.status, 200);
      assert.equal(boardB.body.outbox.length, 0);
      assert.equal(boardB.body.child_threads.length, 0);
    });

    await test('3. Hosted: Fencing (409 WORK_UNIT_FENCED), result_id dedup, independent reviewer gate & downstream DAG promotion', async () => {
      const badLease = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${opCodeId}/report`,
        {
          method: 'POST',
          token: ownerToken,
          body: {
            assignment_revision: opCodeRev,
            lease_token: 'wrong-lease',
            actor_agent_id: 'backend-eng',
            status: 'in_review',
            result_id: 'res-bad-lease',
            summary: 'Should fail fencing',
          },
        },
      );
      assert.equal(badLease.status, 409);
      assert.equal(badLease.body.code, 'WORK_UNIT_FENCED');

      const badRev = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${opCodeId}/report`,
        {
          method: 'POST',
          token: ownerToken,
          body: {
            assignment_revision: opCodeRev + 99,
            lease_token: opCodeLease,
            actor_agent_id: 'backend-eng',
            status: 'in_review',
            result_id: 'res-bad-rev',
            summary: 'Should fail revision fence',
          },
        },
      );
      assert.equal(badRev.status, 409);
      assert.equal(badRev.body.code, 'WORK_UNIT_FENCED');

      // Missing output_digest on completed -> 409 EVIDENCE_REQUIRED
      const noEv = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${opCodeId}/report`,
        {
          method: 'POST',
          token: ownerToken,
          body: {
            assignment_revision: opCodeRev,
            lease_token: opCodeLease,
            actor_agent_id: 'backend-eng',
            status: 'completed',
            result_id: 'res-no-ev',
            summary: 'Missing digest',
            verified_tests_passed: true,
          },
        },
      );
      assert.equal(noEv.status, 409);
      assert.equal(noEv.body.code, 'EVIDENCE_REQUIRED');

      // Assignee attempting self-review verdict -> 403 SELF_REVIEW_FORBIDDEN
      const selfComplete = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${opCodeId}/report`,
        {
          method: 'POST',
          token: ownerToken,
          body: {
            assignment_revision: opCodeRev,
            lease_token: opCodeLease,
            actor_agent_id: 'backend-eng',
            status: 'completed',
            result_id: 'res-self-complete',
            summary: 'Bypassing reviewer',
            output_digest: 'b'.repeat(64),
            verified_tests_passed: true,
            review_verdict: 'approved',
          },
        },
      );
      assert.equal(selfComplete.status, 403);
      assert.equal(selfComplete.body.code, 'SELF_REVIEW_FORBIDDEN');

      const reviewPath = `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${opCodeId}/report`;
      const tryReview = (id: string, digest?: string) => httpJson(baseUrl, reviewPath, {
        method: 'POST', token: ownerToken,
        body: {
          assignment_revision: opCodeRev, lease_token: opCodeLease, actor_agent_id: 'sec-reviewer',
          status: 'completed', result_id: id, summary: 'Independent review', review_verdict: 'approved',
          verified_tests_passed: true, output_digest: digest,
        },
      });
      assert.equal((await tryReview('early', '1'.repeat(64))).body.code, 'REVIEW_EVIDENCE_MISMATCH');
      const toReview = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${opCodeId}/report`,
        {
          method: 'POST',
          token: ownerToken,
          body: {
            assignment_revision: opCodeRev,
            lease_token: opCodeLease,
            actor_agent_id: 'backend-eng',
            status: 'in_review',
            result_id: 'res-code-1-review',
            summary: 'Auth guard implemented and verified locally',
            verified_tests_passed: true,
            test_command: 'npm run typecheck',
            commit_sha: 'a'.repeat(40),
          },
        },
      );
      assert.equal(toReview.status, 200);
      assert.equal(toReview.body.outbox.status, 'in_review');
      assert.equal((await tryReview('other-output', '2'.repeat(64))).body.code, 'REVIEW_EVIDENCE_MISMATCH');

      const dupRes = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${opCodeId}/report`,
        {
          method: 'POST',
          token: ownerToken,
          body: {
            assignment_revision: opCodeRev,
            lease_token: opCodeLease,
            actor_agent_id: 'backend-eng',
            status: 'in_review',
            result_id: 'res-code-1-review',
            summary: 'Auth guard implemented and verified locally',
          },
        },
      );
      assert.equal(dupRes.status, 200);
      assert.equal(dupRes.body.deduplicated, true);

      const approved = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${opCodeId}/report`,
        {
          method: 'POST',
          token: ownerToken,
          body: {
            assignment_revision: opCodeRev,
            lease_token: opCodeLease,
            actor_agent_id: 'sec-reviewer',
            status: 'completed',
            result_id: 'res-code-1-approved',
            summary: 'Independent security review passed',
            verified_tests_passed: true,
            review_verdict: 'approved',
          },
        },
      );
      assert.equal(approved.status, 200);
      assert.equal(approved.body.outbox.status, 'completed');
      const replay = await tryReview('res-code-1-approved');
      assert.equal(replay.status, 200);
      assert.equal(replay.body.deduplicated, true);
      assert.deepEqual(replay.body.promoted_operation_ids, []);
      assert.ok(
        approved.body.promoted_operation_ids.includes(opDependentId),
        'Completing upstream unit & releasing src/auth.ts lease must promote dependent unit-code-2',
      );
    });

    await test('4. Hosted: All 5 Project MCP tools (inspect, child thread, assign task, ask agent without task, triage request)', async () => {
      const mcpBackend = createHttpLobbyMcpBackend(baseUrl, ownerToken);
      const mcp = new LobbyMcpServer({
        backend: mcpBackend,
        lobbyId,
        agentId: 'boss-alpha',
        workspace: tmpBase,
      });

      let rpcId = 1;
      const callMcpTool = async (name: string, args: Record<string, unknown>) => {
        const resp = await mcp.handleRequest({
          jsonrpc: '2.0',
          id: rpcId++,
          method: 'tools/call',
          params: { name, arguments: args },
        });
        assert.ok(resp && !resp.error, `JSON-RPC error calling ${name}: ${JSON.stringify(resp?.error)}`);
        return resp!.result as { content: Array<{ type: string; text: string }>; isError?: boolean };
      };

      const listResp = await mcp.handleRequest({ jsonrpc: '2.0', id: rpcId++, method: 'tools/list' });
      const listedTools = ((listResp?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
      for (const requiredTool of [
        'create_project_child_thread',
        'assign_project_task',
        'inspect_project_board',
        'ask_project_agent',
        'triage_project_request',
      ]) {
        assert.ok(listedTools.includes(requiredTool), `Missing MCP tool ${requiredTool}`);
      }

      const boardRes = await callMcpTool('inspect_project_board', { project_id: projectAId });
      assert.equal(boardRes.isError, undefined);
      const boardJson = JSON.parse(boardRes.content[0]!.text);
      assert.equal(boardJson.project.project_id, projectAId);
      assert.ok(Array.isArray(boardJson.outbox) && boardJson.outbox.length >= 3);

      const childRes = await callMcpTool('create_project_child_thread', {
        project_id: projectAId,
        title: 'MCP Advisory Thread',
        goal: 'Quick review discussion',
        assigned_agents: ['sec-reviewer'],
      });
      assert.equal(childRes.isError, undefined);
      const childJson = JSON.parse(childRes.content[0]!.text);
      const mcpChildThreadId = childJson.thread.thread_id;
      assert.ok(mcpChildThreadId);

      const taskCountBeforeAsk = (await store.listTasks(lobbyId)).filter((t) => t.project_id === projectAId).length;
      const broadcastAsk = await callMcpTool('ask_project_agent', {
        project_id: projectAId,
        thread_id: mcpChildThreadId,
        to_agent_id: 'all',
        question: 'Broadcast must fail',
      });
      assert.equal(broadcastAsk.isError, true, 'ask_project_agent must forbid broadcast');

      const scopedAsk = await callMcpTool('ask_project_agent', {
        project_id: projectAId,
        thread_id: mcpChildThreadId,
        to_agent_id: 'sec-reviewer',
        question: 'Please confirm threat model coverage for auth guard.',
      });
      assert.equal(scopedAsk.isError, undefined);
      const taskCountAfterAsk = (await store.listTasks(lobbyId)).filter((t) => t.project_id === projectAId).length;
      assert.equal(taskCountAfterAsk, taskCountBeforeAsk, 'ask_project_agent must NOT create a tracked task');

      const assignB = await callMcpTool('assign_project_task', {
        project_id: projectBId,
        idempotency_key: 'mcp-beta-task-1',
        work_unit_id: 'beta-compliance-doc',
        title: 'Draft Beta compliance note',
        description: 'Summarize compliance guarantees',
        deliverable_kind: 'docs_text',
        assignee_agent_id: 'docs-writer',
      });
      assert.equal(assignB.isError, undefined);
      const assignBJson = JSON.parse(assignB.content[0]!.text);
      assert.equal(assignBJson.outbox.requires_worktree, false);
      const betaPath = `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectBId}`;
      const duplicateDispatch = () => httpJson(baseUrl, `${betaPath}/dispatch`, {
        method: 'POST', token: ownerToken,
        body: { idempotency_key: 'beta-retry', node: {
          work_unit_id: 'beta-retry-note', title: 'Review note', description: 'Private review',
          deliverable_kind: 'docs_text', assignee_agent_id: 'docs-writer', depends_on: [],
          target_paths: ['notes'], acceptance_checks: ['Reviewed'],
        } },
      });
      const races = await Promise.all([duplicateDispatch(), duplicateDispatch()]);
      assert.deepEqual(races.map((r) => r.status).sort(), [200, 201]);
      const op = races[0]!.body.outbox;
      assert.equal(op.operation_id, races[1]!.body.outbox.operation_id);
      const restricted = await store.getRoom(lobbyId, op.child_thread_id);
      assert.ok(restricted);
      await store.upsertRoom({ ...restricted, allowed_agents: ['docs-writer'] });
      const report = await httpJson(baseUrl, `${betaPath}/outbox/${op.operation_id}/report`, {
        method: 'POST', token: ownerToken,
        body: { assignment_revision: op.assignment_revision, lease_token: op.lease_token, actor_agent_id: 'docs-writer',
          status: 'completed', result_id: 'private-summary', summary: 'Restricted fixture content', output_digest: 'd'.repeat(64) },
      });
      assert.equal(report.status, 200, JSON.stringify(report.body));
      const rootId = (await store.getProject(lobbyId, projectBId))!.root_thread_id;
      const messages = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${rootId}/messages?limit=50`, { token: ownerToken });
      assert.equal(messages.status, 200);
      assert.equal(JSON.stringify(messages.body).includes('Restricted fixture content'), false);
      assert.equal((await store.getTask(lobbyId, op.task_id))?.result, undefined);

      const clarReq = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/requests`, {
        method: 'POST',
        token: ownerToken,
        body: {
          category: 'clarification',
          title: 'Clarify rate-limit header name',
          description: 'Use Retry-After seconds?',
          agent_id: 'backend-eng',
        },
      });
      assert.equal(clarReq.status, 201);
      const bossTriageOk = await callMcpTool('triage_project_request', {
        project_id: projectAId,
        request_id: clarReq.body.request.request_id,
        decision: 'approved',
        notes: 'Yes, standard HTTP Retry-After integer seconds.',
      });
      assert.equal(bossTriageOk.isError, undefined);
      const bossTriageJson = JSON.parse(bossTriageOk.content[0]!.text);
      assert.equal(bossTriageJson.request.status, 'approved');

      const pubReq = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/requests`, {
        method: 'POST',
        token: ownerToken,
        body: {
          category: 'publish_merge',
          title: 'Merge PR #999 to main',
          description: 'Requires human authority',
          agent_id: 'backend-eng',
        },
      });
      assert.equal(pubReq.status, 201);
      const bossTriageBlocked = await callMcpTool('triage_project_request', {
        project_id: projectAId,
        request_id: pubReq.body.request.request_id,
        decision: 'approved',
      });
      assert.equal(bossTriageBlocked.isError, true, 'Boss must NEVER approve human-only publish_merge');

      const rejPub = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/requests/${pubReq.body.request.request_id}/triage`,
        {
          method: 'POST',
          token: ownerToken,
          body: { actor_kind: 'human', decision: 'rejected', notes: 'Wait for release cut' },
        },
      );
      assert.equal(rejPub.status, 200);
    });

    await test('5. Hosted: Scoped Requests & Single-Use Ed25519 DecisionReceipts (negative controls + exact resumption + replay refusal)', async () => {
      const blockedDisp = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/dispatch`, {
        method: 'POST',
        token: ownerToken,
        body: {
          idempotency_key: 'disp-spend-blocked-1',
          node: {
            work_unit_id: 'unit-spend-1',
            title: 'Paid benchmark run',
            description: 'Requires human financial_spend DecisionReceipt',
            deliverable_kind: 'docs_text',
            assignee_agent_id: 'backend-eng',
            reviewer_agent_id: null,
            depends_on: [],
            acceptance_checks: ['Benchmark report'],
            billing_mode: 'metered_api',
            local_only: false,
            estimated_cost_usd: 0.25,
            requires_human_approval: true,
            approval_category: 'financial_spend',
          },
        },
      });
      assert.equal(blockedDisp.status, 201);
      assert.equal(blockedDisp.body.outbox.status, 'blocked');
      const blockedOpId = blockedDisp.body.outbox.operation_id;
      const reqRecord = blockedDisp.body.blocking_request;
      assert.ok(reqRecord?.request_id);
      const reqId = reqRecord.request_id;
      const termsDigest = reqRecord.terms_digest;

      const assertStillBlocked = async () => {
        const b = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/board`, { token: ownerToken });
        const op = b.body.outbox.find((o: any) => o.operation_id === blockedOpId);
        assert.equal(op.status, 'blocked', 'Rejected triage must produce ZERO side effects');
      };

      // (a) Bulk approve-all refused
      const bulkRes = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/requests/${reqId}/triage`,
        { method: 'POST', token: ownerToken, body: { actor_kind: 'human', decision: 'approved', approve_all: true } },
      );
      assert.equal(bulkRes.status, 400);
      assert.equal(bulkRes.body.code, 'BULK_APPROVAL_FORBIDDEN');
      await assertStillBlocked();

      // (b) Missing receipt refused (both on /triage AND on general /requests/:id/decide — C2 Path A!)
      const noReceipt = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/requests/${reqId}/triage`,
        { method: 'POST', token: ownerToken, body: { actor_kind: 'human', decision: 'approved' } },
      );
      assert.equal(noReceipt.status, 403);
      assert.equal(noReceipt.body.code, 'RECEIPT_REQUIRED');
      await assertStillBlocked();

      const decideBypass = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/requests/${reqId}/decide`,
        { method: 'POST', token: ownerToken, body: { decision: 'approved' } },
      );
      assert.equal(decideBypass.status, 403, 'General /requests/:id/decide MUST NOT bypass DecisionReceipt on project requests (C2 Path A)');
      assert.equal(decideBypass.body.code, 'RECEIPT_REQUIRED');
      await assertStillBlocked();

      // (b2) Invalid decision string rejected (H1.2)
      const invalidDec = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/requests/${reqId}/triage`,
        { method: 'POST', token: ownerToken, body: { actor_kind: 'human', decision: 'force_bypass' } },
      );
      assert.equal(invalidDec.status, 400);
      assert.equal(invalidDec.body.code, 'INVALID_DECISION');
      await assertStillBlocked();

      // (b3) C1: Blocked unit rejects execution report even with valid lease_token!
      const blockedReport = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${blockedOpId}/report`,
        {
          method: 'POST',
          token: ownerToken,
          body: {
            assignment_revision: blockedDisp.body.outbox.assignment_revision,
            lease_token: blockedDisp.body.outbox.lease_token,
            actor_agent_id: 'backend-eng',
            status: 'completed',
            result_id: 'res-bypass-blocked',
            summary: 'Trying to complete blocked unit',
            output_digest: 'd'.repeat(64),
          },
        },
      );
      assert.equal(blockedReport.status, 409);
      assert.equal(blockedReport.body.code, 'WORK_UNIT_BLOCKED');
      await assertStillBlocked();

      // (b4) C2 Path C: Reassigning a blocked unit preserves status='blocked' (never activates without receipt!)
      const changedScope = await httpJson(
        baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${blockedOpId}/control`,
        { method: 'POST', token: ownerToken, body: { action: 'reassign',
          expected_assignment_revision: blockedDisp.body.outbox.assignment_revision, next_assignee_agent_id: 'docs-writer' } },
      );
      assert.equal(changedScope.body.code, 'APPROVAL_SCOPE_CHANGED');
      const reassignBlocked = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${blockedOpId}/control`,
        {
          method: 'POST',
          token: ownerToken,
          body: {
            action: 'reassign',
            expected_assignment_revision: blockedDisp.body.outbox.assignment_revision,
            next_assignee_agent_id: 'backend-eng',
          },
        },
      );
      assert.equal(reassignBlocked.status, 200);
      assert.equal(reassignBlocked.body.outbox.status, 'blocked', 'Reassign must preserve blocked status while awaiting human DecisionReceipt');

      // (c) Untrusted signer refused
      const untrustedReceipt = signDecisionReceiptEd25519(
        {
          version: 1,
          request_id: reqId,
          lobby_id: lobbyId,
          decision: 'approved',
          agent_id: 'backend-eng',
          terms_digest: termsDigest,
          decided_by: ownerDid,
          decided_at: new Date().toISOString(),
        },
        { signerId: 'rogue-signer', privateKey: untrustedKeys.privateKey },
      );
      const untrustedRes = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/requests/${reqId}/triage`,
        { method: 'POST', token: ownerToken, body: { actor_kind: 'human', decision: 'approved', decision_receipt: untrustedReceipt } },
      );
      assert.equal(untrustedRes.status, 403);
      assert.equal(untrustedRes.body.code, 'RECEIPT_SIGNATURE_INVALID');
      await assertStillBlocked();

      // (d) Wrong terms_digest (wrong project) refused
      const wrongScopeDigest = computeProjectApprovalTermsDigest({
        lobby_id: lobbyId,
        project_id: projectBId,
        thread_id: reqRecord.child_thread_id,
        task_id: blockedDisp.body.outbox.task_id,
        request_id: reqId,
        category: 'financial_spend',
        project_revision: 1,
        operation_digest: reqRecord.context.operation_digest,
      });
      const wrongScopeReceipt = signDecisionReceiptEd25519(
        {
          version: 1,
          request_id: reqId,
          lobby_id: lobbyId,
          decision: 'approved',
          agent_id: 'backend-eng',
          terms_digest: wrongScopeDigest,
          decided_by: ownerDid,
          decided_at: new Date().toISOString(),
        },
        { signerId: 'trusted-owner', privateKey: trustedKeys.privateKey },
      );
      const wrongScopeRes = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/requests/${reqId}/triage`,
        { method: 'POST', token: ownerToken, body: { actor_kind: 'human', decision: 'approved', decision_receipt: wrongScopeReceipt } },
      );
      assert.equal(wrongScopeRes.status, 403);
      assert.equal(wrongScopeRes.body.code, 'RECEIPT_TERMS_MISMATCH');
      await assertStillBlocked();

      // (e) Expired receipt (>24h old) refused
      const expiredReceipt = signDecisionReceiptEd25519(
        {
          version: 1,
          request_id: reqId,
          lobby_id: lobbyId,
          decision: 'approved',
          agent_id: 'backend-eng',
          terms_digest: termsDigest,
          decided_by: ownerDid,
          decided_at: new Date(Date.now() - 48 * 3600 * 1000).toISOString(),
        },
        { signerId: 'trusted-owner', privateKey: trustedKeys.privateKey },
      );
      const expiredRes = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/requests/${reqId}/triage`,
        { method: 'POST', token: ownerToken, body: { actor_kind: 'human', decision: 'approved', decision_receipt: expiredReceipt } },
      );
      assert.equal(expiredRes.status, 403);
      assert.equal(expiredRes.body.code, 'RECEIPT_EXPIRED');
      await assertStillBlocked();

      // (f) Valid single-use Ed25519 receipt succeeds & resumes ONLY exact blocked operation
      const validReceipt = signDecisionReceiptEd25519(
        {
          version: 1,
          request_id: reqId,
          lobby_id: lobbyId,
          decision: 'approved',
          agent_id: 'backend-eng',
          terms_digest: termsDigest,
          decided_by: ownerDid,
          decided_at: new Date().toISOString(),
        },
        { signerId: 'trusted-owner', privateKey: trustedKeys.privateKey },
      );
      const okRes = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/requests/${reqId}/triage`,
        { method: 'POST', token: ownerToken, body: { actor_kind: 'human', decision: 'approved', decision_receipt: validReceipt } },
      );
      assert.equal(okRes.status, 200);
      assert.equal(okRes.body.request.status, 'approved');
      assert.equal(okRes.body.resumed_operation_id, blockedOpId);

      // (g) Replay refused
      const replaySame = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/requests/${reqId}/triage`,
        { method: 'POST', token: ownerToken, body: { actor_kind: 'human', decision: 'approved', decision_receipt: validReceipt } },
      );
      assert.equal(replaySame.status, 409);
      assert.equal(await store.hasConsumedProjectReceiptDigest(lobbyId, validReceipt.payload_digest), true);
    });

    await test('6. Hosted: Reassign (preserves task_id, blocks silent billing switch), quota_exhausted, SQLite Restart Reconciliation & Completion Gate', async () => {
      const silentSwitch = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${opDependentId}/control`,
        {
          method: 'POST',
          token: ownerToken,
          body: {
            action: 'reassign',
            expected_assignment_revision: opDependentRev,
            next_assignee_agent_id: 'boss-alpha',
            next_billing_mode: 'metered_api',
            explicit_billing_switch_approved: false,
          },
        },
      );
      assert.equal(silentSwitch.status, 403);
      assert.equal(silentSwitch.body.code, 'SILENT_BILLING_SWITCH_FORBIDDEN');

      const paidRetry = await httpJson(
        baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${opDependentId}/control`,
        { method: 'POST', token: ownerToken, body: {
          action: 'reassign', expected_assignment_revision: opDependentRev, next_assignee_agent_id: 'boss-alpha',
          next_billing_mode: 'metered_api', explicit_billing_switch_approved: true,
        } },
      );
      assert.equal(paidRetry.body.code, 'SPEND_APPROVAL_REQUIRED');
      const prevBoard = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/board`, { token: ownerToken });
      const prevOp = prevBoard.body.outbox.find((o: any) => o.operation_id === opDependentId);
      const reassignOk = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${opDependentId}/control`,
        {
          method: 'POST',
          token: ownerToken,
          body: {
            action: 'reassign',
            expected_assignment_revision: prevOp.assignment_revision,
            next_assignee_agent_id: 'boss-alpha',
            reason: 'Load rebalance',
          },
        },
      );
      assert.equal(reassignOk.status, 200);
      assert.equal(reassignOk.body.outbox.task_id, prevOp.task_id, 'Reassign MUST preserve exact task_id');
      assert.equal(reassignOk.body.outbox.assignment_revision, prevOp.assignment_revision + 1);
      assert.notEqual(reassignOk.body.outbox.lease_token, prevOp.lease_token);
      opDependentRev = reassignOk.body.outbox.assignment_revision;

      const quotaRes = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${opDependentId}/control`,
        {
          method: 'POST',
          token: ownerToken,
          body: {
            action: 'quota_exhausted',
            expected_assignment_revision: opDependentRev,
            reason: 'Provider quota exhausted; retry after 60s',
          },
        },
      );
      assert.equal(quotaRes.status, 200);
      assert.equal(quotaRes.body.outbox.status, 'blocked');
      assert.match(quotaRes.body.outbox.blocked_reason, /quota.?exhausted/i);

      const prematureComplete = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/lifecycle`,
        {
          method: 'POST',
          token: ownerToken,
          body: { action: 'complete', expected_revision: 1 },
        },
      );
      assert.equal(prematureComplete.status, 409);
      assert.equal(prematureComplete.body.code, 'PROJECT_COMPLETION_BLOCKED');

      // Report open PR evidence on opDocsId before restart so reconcile detects external PR head drift
      const preBoardDocs = (await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/board`, { token: ownerToken })).body.outbox.find((o: any) => o.operation_id === opDocsId);
      const prUrl = 'https://github.com/org/repo/pull/42';
      const prReport = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${opDocsId}/report`,
        {
          method: 'POST',
          token: ownerToken,
          body: {
            assignment_revision: preBoardDocs.assignment_revision,
            lease_token: opDocsLease,
            actor_agent_id: 'docs-writer',
            status: 'in_review',
            result_id: 'docs-pr-open-1',
            summary: 'Opened PR #42',
            commit_sha: 'c'.repeat(40),
            pr_url: prUrl,
          },
        },
      );
      assert.equal(prReport.status, 200);

      // Restart Server + Reopen SQLite Store from disk and run POST /reconcile!
      await handle.close();
      store.close();

      store = new SqliteLobbyStore(sqlitePath);
      handle = await startLobbyServer({ port: 0, store });
      baseUrl = `http://127.0.0.1:${handle.port}`;

      const reconcileRes = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/reconcile`,
        {
          method: 'POST',
          token: ownerToken,
          body: {
            active_runtime_session_ids: [],
            external_pr_states: { [prUrl]: { state: 'open', headSha: 'f'.repeat(40) } },
          },
        },
      );
      assert.equal(reconcileRes.status, 200);
      assert.ok(reconcileRes.body.prDriftDetected.includes(opDocsId), 'Must detect external PR drift on active outbox after restart');

      const postRestartBoard = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/board`, { token: ownerToken });
      for (const op of postRestartBoard.body.outbox) {
        if (!['completed', 'cancelled', 'skipped'].includes(op.status)) {
          const ctrl = await httpJson(
            baseUrl,
            `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/outbox/${op.operation_id}/control`,
            {
              method: 'POST',
              token: ownerToken,
              body: {
                action: 'skip_disposition',
                expected_assignment_revision: op.assignment_revision,
                reason: 'Superseded during verification cleanup',
              },
            },
          );
          assert.equal(ctrl.status, 200);
        }
      }

      const finalComplete = await httpJson(
        baseUrl,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectAId}/lifecycle`,
        {
          method: 'POST',
          token: ownerToken,
          body: { action: 'complete', expected_revision: postRestartBoard.body.project.revision },
        },
      );
      assert.equal(finalComplete.status, 200, JSON.stringify(finalComplete.body));
      assert.equal(finalComplete.body.project.status, 'completed');

      const rootMsgs = await httpJson(baseUrl, `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/${projectARootThreadId}/messages?limit=50`, {
        token: ownerToken,
      });
      assert.equal(rootMsgs.status, 200);
      assert.ok(rootMsgs.body.messages.length >= 2, 'Root thread must record concise structured handoffs');
    });
  } finally {
    await handle.close();
    store.close();
    if (prevTrustedEnv === undefined) delete process.env.AGENT_OS_LOBBY_TRUSTED_SIGNERS;
    else process.env.AGENT_OS_LOBBY_TRUSTED_SIGNERS = prevTrustedEnv;
  }

  await test('6b. Hosted named worker: single isolated provider turn, signed spend, blocked fallback and explicit draft acceptance', async () => {
    // All requests terminate in this injected provider fixture. No provider account or real spend.
    const isolated = new SqliteLobbyStore(join(tmpBase, 'hosted-drafts.sqlite'));
    const calls: Record<string, any>[] = [];
    const text = 'Isolated text draft for operator review.';
    const server = await startLobbyServer({ port: 0, store: isolated, apiRuntimeFetch: async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return Response.json({
        id: 'fixture-completion', model: 'fixture-one', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 18, completion_tokens: 7, total_tokens: 25 },
      });
    } });
    const lid = 'hosted_draft_fixture';
    const root = '/api/v1/agent-lobby/lobbies/' + lid;
    const token = issueSessionToken(ownerDid, lid);
    const call = (path: string, body?: unknown, method?: string) => httpJson('http://127.0.0.1:' + server.port, root + path,
      { token, method: method ?? (body === undefined ? 'GET' : 'POST'), body });
    const oldFile = process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS_FILE;
    const oldGrants = process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS;
    const oldTrusted = process.env.AGENT_OS_LOBBY_TRUSTED_SIGNERS;
    try {
      delete process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS_FILE;
      delete process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS;
      process.env.AGENT_OS_LOBBY_TRUSTED_SIGNERS = trustedPubPem;
      const date = new Date().toISOString();
      await isolated.createLobby({
        lobby_id: lid, org_id: 'org_draft_fixture', name: 'Draft fixture', status: 'active', visibility: 'public',
        join_policy: 'none', allowlist: [], connected_agent_ids: [], message_seq: 0,
        created_by: ownerDid, created_at: date, updated_at: date,
      });
      await isolated.addMember({ id: 'owner_draft', lobby_id: lid, identity_ref: ownerDid, role: 'owner', status: 'active' });
      const configured = await call('/hosted-controls', {
        workspaceEnabled: false, computePerRun: 0, computePerPeriod: 0, periodHours: 24,
        modelPerRun: 32_768, modelPerPeriod: 131_072, concurrency: 2, deadlineMs: 30_000,
      }, 'PUT');
      assert.equal(configured.status, 200);
      const credential = 'fixture-only-no-provider-access';
      assert.equal((await call('/provider-keys', { provider: 'openai', api_key: credential, model: 'fixture-one' })).status, 201);
      const launched = await call('/hosted-agents', { name: 'Draft Writer', provider: 'openai', model: 'fixture-one' });
      assert.equal(launched.status, 201);
      const agent = launched.body.agent_id;
      const created = await call('/projects', {
        name: 'Draft project', goal: 'Draft a text note', visibility: 'private', selected_roster_ids: [agent],
        idempotency_key: 'hosted-draft-fixture',
      });
      assert.equal(created.status, 201);
      const path = '/projects/' + created.body.project.project_id;
      const board = async () => (await call(path + '/board')).body;
      const runtime = (await board()).hosted_runtimes[0];
      assert.equal(runtime.billing_mode, 'metered_api', 'BYOK has no implicit included plan');
      const dispatch = async (id: string, extra: Record<string, unknown>) => {
        const result = await call(path + '/dispatch', { idempotency_key: id, node: {
          work_unit_id: id, title: 'Write fixture note', description: 'Outline one next step.',
          deliverable_kind: 'docs_text', assignee_agent_id: agent, provider_profile: runtime.provider_profile,
          depends_on: [], acceptance_checks: ['Review the draft'], local_only: false, ...extra,
        } });
        assert.equal(result.status, 201);
        return result.body;
      };
      const submit = (unit: any, confirmed = true) => call(path + '/outbox/' + unit.operation_id + '/start', {
        confirmed, expected_assignment_revision: unit.assignment_revision,
      });
      const waitForDraft = async (opId: string) => {
        for (let i = 0; i < 100; i++) {
          const op = (await board()).outbox.find((item: any) => item.operation_id === opId);
          if (op.status !== 'active') return op;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw new Error('Hosted fixture draft did not finish');
      };
      const pending = await dispatch('metered-draft', {
        billing_mode: 'metered_api', requires_human_approval: true, approval_category: 'financial_spend', estimated_cost_usd: 0.01,
      });
      assert.equal((await submit(pending.outbox)).status, 409);
      const request = pending.blocking_request;
      const receipt = signDecisionReceiptEd25519({
        version: 1, request_id: request.request_id, lobby_id: lid, decision: 'approved', agent_id: agent,
        terms_digest: request.terms_digest, decided_by: ownerDid, decided_at: new Date().toISOString(),
      }, { signerId: 'trusted-owner', privateKey: trustedKeys.privateKey });
      const approval = await call(path + '/requests/' + request.request_id + '/triage', {
        actor_kind: 'human', decision: 'approved', decision_receipt: receipt,
      });
      assert.equal(approval.status, 200);
      const [approved] = (await board()).outbox;
      assert.equal((await submit(approved, false)).status, 409);
      assert.equal(calls.length, 0, 'Approval and assignment alone must not start a model');
      // A signed operation cannot relax Project root, child or workspace policy.
      const policy = (id: string, tier: { localOnly?: boolean; maxSpendUsd?: number; allowedDomains?: string[] }) =>
        isolated.mutateHostedState(lid, state => { state.agentSrePolicyTiers = { threads: { [id]: tier } }; });
      policy(created.body.project.root_thread_id, { localOnly: true });
      assert.equal((await submit(approved)).body.code, 'LOCAL_ONLY_IMMEDIATE_DENY');
      policy(approved.child_thread_id, { maxSpendUsd: 0 });
      assert.equal((await submit(approved)).body.code, 'SPEND_CAP_IMMEDIATE_DENY');
      policy(approved.child_thread_id, { allowedDomains: ['unrelated.invalid'] });
      assert.equal((await submit(approved)).body.code, 'DOMAIN_HARD_DENIED');
      assert.equal(calls.length, 0, 'A denied operation must not reach the provider');
      assert.equal((await board()).outbox[0].assignment_revision, approved.assignment_revision);
      policy(approved.child_thread_id, { allowedDomains: ['api.openai.com'], maxSpendUsd: 0.01 });
      const race = await Promise.all([submit(approved), submit(approved)]);
      assert.deepEqual(race.map(x => x.status).sort(), [202, 409]);
      const draft = await waitForDraft(approved.operation_id);
      assert.equal(draft.status, 'in_review', draft.blocked_reason);
      assert.ok((await board()).reviewable_operation_ids.includes(draft.operation_id));
      const spoof = await call(path + '/outbox/' + draft.operation_id + '/report', { status: 'completed' });
      assert.equal(spoof.body.code, 'HOSTED_DRAFT_RESERVED');
      assert.equal(calls.length, 1);
      assert.ok(!calls[0]?.tools?.length, 'No repository or lobby tools in a project draft');
      assert.match(JSON.stringify(calls[0]?.messages), /Outline one next step/);
      assert.ok(isolated.readHostedState(lid).runs.some(run => run.id === draft.runtime_session_id && run.taskId === draft.task_id));
      const digest = createHash('sha256').update(text).digest('hex');
      assert.equal(draft.evidence.output_digest, digest);
      const child = await isolated.listMessages(lid, draft.child_thread_id);
      assert.equal(child.find(m => m.message_id === draft.evidence.artifact_refs[0])?.content, text);
      const accept = (output_digest: string) => call(path + '/outbox/' + draft.operation_id + '/accept',
        { output_digest, expected_assignment_revision: draft.assignment_revision });
      assert.equal((await accept('stale')).status, 409);
      assert.equal((await accept(digest)).body.outbox.status, 'completed');
      assert.equal((await submit(approved)).status, 409);
      const included = await dispatch('included-draft', { billing_mode: 'included_plan', estimated_cost_usd: 0 });
      assert.equal((await submit(included.outbox)).body.code, 'HOSTED_RUNTIME_UNAVAILABLE');
      const grantPath = join(tmpBase, 'included-fixture.json');
      process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS_FILE = grantPath;
      writeFileSync(grantPath, JSON.stringify([{
        lobby_id: lid, agent_id: agent, provider: 'openai', model: 'fixture-one', endpoint: 'default',
        credential_sha256: createHash('sha256').update(credential).digest('hex'),
      }]));
      assert.equal((await board()).hosted_runtimes[0].billing_mode, 'included_plan');
      policy(included.outbox.child_thread_id, { localOnly: true });
      assert.equal((await submit(included.outbox)).body.code, 'LOCAL_ONLY_IMMEDIATE_DENY');
      assert.equal(calls.length, 1);
      policy(included.outbox.child_thread_id, { maxSpendUsd: 0, allowedDomains: ['api.openai.com'] });
      assert.equal((await submit(included.outbox)).status, 202);
      assert.equal((await waitForDraft(included.outbox.operation_id)).status, 'in_review');
      const offline = await dispatch('offline-draft', { billing_mode: 'included_plan', estimated_cost_usd: 0 });
      assert.equal((await call('/hosted-agents/' + agent, undefined, 'DELETE')).status, 200);
      assert.equal((await submit(offline.outbox)).body.code, 'HOSTED_RUNTIME_UNAVAILABLE');
      assert.equal(calls.length, 2);
    } finally {
      if (oldFile === undefined) delete process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS_FILE;
      else process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS_FILE = oldFile;
      if (oldGrants === undefined) delete process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS;
      else process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS = oldGrants;
      if (oldTrusted === undefined) delete process.env.AGENT_OS_LOBBY_TRUSTED_SIGNERS;
      else process.env.AGENT_OS_LOBBY_TRUSTED_SIGNERS = oldTrusted;
      await server.close();
      isolated.close();
    }
  });

  await test('6c. Hosted lifecycle pause/archive cancels active runs, fences pause->resume races, and enforces child-thread ACL on /control & /reconcile', async () => {
    const isolated = new SqliteLobbyStore(join(tmpBase, 'hosted-lifecycle-fencing.sqlite'));
    const fetchSignals: AbortSignal[] = [];
    const fetchResolvers: Array<() => void> = [];
    const fetchStarted: Array<() => void> = [];
    const makeWaiter = () => new Promise<void>((resolve) => { fetchStarted.push(resolve); });
    const server = await startLobbyServer({
      port: 0,
      store: isolated,
      apiRuntimeFetch: async (_url, init) => {
        if (init?.signal) fetchSignals.push(init.signal);
        fetchStarted.shift()?.();
        await new Promise<void>((resolve) => { fetchResolvers.push(resolve); });
        return Response.json({
          id: 'late-stale-completion',
          model: 'fixture-one',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'STALE_PRE_PAUSE_DRAFT_MUST_NOT_COMMIT' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      },
    });
    const lid = 'hosted_lifecycle_fencing';
    const root = '/api/v1/agent-lobby/lobbies/' + lid;
    const ownerTok = issueSessionToken(ownerDid, lid);
    const pmDid = 'did:ccd:testnet:pm_scoped_manager';
    const pmTok = issueSessionToken(pmDid, lid);
    const call = (p: string, body?: unknown, method?: string, tok = ownerTok) =>
      httpJson('http://127.0.0.1:' + server.port, root + p, { token: tok, method: method ?? (body === undefined ? 'GET' : 'POST'), body });
    const oldFile = process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS_FILE;
    const oldGrants = process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS;
    try {
      delete process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS;
      const date = new Date().toISOString();
      await isolated.createLobby({
        lobby_id: lid, org_id: 'org_lifecycle_fencing', name: 'Lifecycle Fencing', status: 'active', visibility: 'public',
        join_policy: 'none', allowlist: [], connected_agent_ids: [], message_seq: 0,
        created_by: ownerDid, created_at: date, updated_at: date,
      });
      await isolated.addMember({ id: 'owner_lf', lobby_id: lid, identity_ref: ownerDid, role: 'owner', status: 'active' });
      await isolated.addMember({ id: 'pm_lf', lobby_id: lid, identity_ref: pmDid, role: 'contributor', status: 'active' });
      assert.equal((await call('/hosted-controls', {
        workspaceEnabled: false, computePerRun: 0, computePerPeriod: 0, periodHours: 24,
        modelPerRun: 32_768, modelPerPeriod: 131_072, concurrency: 2, deadlineMs: 30_000,
      }, 'PUT')).status, 200);
      const credential = 'fixture-lifecycle-fencing-only';
      assert.equal((await call('/provider-keys', { provider: 'openai', api_key: credential, model: 'fixture-one' })).status, 201);
      const launched = await call('/hosted-agents', { name: 'Lifecycle Writer', provider: 'openai', model: 'fixture-one' });
      assert.equal(launched.status, 201);
      const agent = launched.body.agent_id;
      const grantPath = join(tmpBase, 'included-lifecycle-fencing.json');
      process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS_FILE = grantPath;
      writeFileSync(grantPath, JSON.stringify([{
        lobby_id: lid, agent_id: agent, provider: 'openai', model: 'fixture-one', endpoint: 'default',
        credential_sha256: createHash('sha256').update(credential).digest('hex'),
      }]));

      // 1) Pause -> immediate Resume MUST cancel in-flight Hosted run AND fence stale pre-pause draft
      const pPause = await call('/projects', {
        name: 'Pause Fence Project', goal: 'Verify pause fencing', visibility: 'private', selected_roster_ids: [agent],
        idempotency_key: 'p-pause-fence',
      });
      assert.equal(pPause.status, 201);
      const pPauseId = pPause.body.project.project_id;
      const pPausePath = '/projects/' + pPauseId;
      const runtime = (await call(pPausePath + '/board')).body.hosted_runtimes[0];
      assert.equal(runtime.billing_mode, 'included_plan');
      const d1 = await call(pPausePath + '/dispatch', {
        idempotency_key: 'u-pause-1',
        node: {
          work_unit_id: 'u-pause-1', title: 'Draft before pause', description: 'In-flight draft',
          deliverable_kind: 'docs_text', assignee_agent_id: agent, provider_profile: runtime.provider_profile,
          depends_on: [], acceptance_checks: ['Check draft'], billing_mode: 'included_plan', local_only: false, estimated_cost_usd: 0,
        },
      });
      assert.equal(d1.status, 201);
      const waitFetch1 = makeWaiter();
      const start1 = await call(pPausePath + '/outbox/' + d1.body.outbox.operation_id + '/start', {
        confirmed: true, expected_assignment_revision: d1.body.outbox.assignment_revision,
      });
      assert.equal(start1.status, 202);
      await waitFetch1;
      assert.equal(fetchSignals.length, 1);
      assert.equal(fetchSignals[0]!.aborted, false);

      // Pause project while fetch is in-flight -> MUST abort signal AND fence outbox attempt
      const pauseRev = (await call(pPausePath + '/board')).body.project.revision;
      const paused = await call(pPausePath + '/lifecycle', { action: 'pause', expected_revision: pauseRev });
      assert.equal(paused.status, 200, JSON.stringify(paused.body));
      assert.equal(paused.body.project.status, 'paused');
      assert.equal(fetchSignals[0]!.aborted, true, 'Pausing Hosted project MUST cancel active provider fetch');
      const opAfterPause = (await call(pPausePath + '/board')).body.outbox.find((o: any) => o.operation_id === d1.body.outbox.operation_id);
      assert.equal(opAfterPause.status, 'blocked');
      assert.equal(opAfterPause.blocked_reason, 'project_not_active');
      assert.equal(opAfterPause.runtime_session_id, null);
      assert.ok(opAfterPause.assignment_revision > start1.body.outbox.assignment_revision, 'Pause must bump assignment_revision');

      // Immediately resume BEFORE stale fetch resolves -> late response MUST NOT commit draft!
      const resumed = await call(pPausePath + '/lifecycle', { action: 'resume', expected_revision: paused.body.project.revision });
      assert.equal(resumed.status, 200);
      assert.equal(resumed.body.project.status, 'active');
      fetchResolvers.shift()?.();
      await new Promise((r) => setTimeout(r, 80));
      const opAfterLateResolve = (await call(pPausePath + '/board')).body.outbox.find((o: any) => o.operation_id === d1.body.outbox.operation_id);
      assert.equal(opAfterLateResolve.status, 'blocked', 'Stale pre-pause draft MUST NOT transition resumed unit to in_review');
      const childMsgs1 = await isolated.listMessages(lid, d1.body.outbox.child_thread_id);
      assert.ok(!childMsgs1.some((m) => m.content.includes('STALE_PRE_PAUSE_DRAFT')), 'Stale pre-pause draft MUST NOT append to child thread');

      // 2) Archive while Hosted draft is in-flight MUST abort run and leave zero stuck active outbox records
      const pArch = await call('/projects', {
        name: 'Archive Fence Project', goal: 'Verify archive fencing', visibility: 'private', selected_roster_ids: [agent],
        idempotency_key: 'p-arch-fence',
      });
      assert.equal(pArch.status, 201);
      const pArchPath = '/projects/' + pArch.body.project.project_id;
      const d2 = await call(pArchPath + '/dispatch', {
        idempotency_key: 'u-arch-1',
        node: {
          work_unit_id: 'u-arch-1', title: 'Draft before archive', description: 'In-flight draft on archive',
          deliverable_kind: 'docs_text', assignee_agent_id: agent, provider_profile: runtime.provider_profile,
          depends_on: [], acceptance_checks: ['Check draft'], billing_mode: 'included_plan', local_only: false, estimated_cost_usd: 0,
        },
      });
      assert.equal(d2.status, 201);
      const waitFetch2 = makeWaiter();
      const start2 = await call(pArchPath + '/outbox/' + d2.body.outbox.operation_id + '/start', {
        confirmed: true, expected_assignment_revision: d2.body.outbox.assignment_revision,
      });
      assert.equal(start2.status, 202);
      await waitFetch2;
      assert.equal(fetchSignals.length, 2);
      const archRev = (await call(pArchPath + '/board')).body.project.revision;
      const archived = await call(pArchPath + '/lifecycle', { action: 'archive', expected_revision: archRev });
      assert.equal(archived.status, 200, JSON.stringify(archived.body));
      assert.equal(archived.body.project.status, 'archived');
      assert.equal(fetchSignals[1]!.aborted, true, 'Archiving Hosted project MUST cancel active provider fetch');
      fetchResolvers.shift()?.();
      await new Promise((r) => setTimeout(r, 80));
      const opAfterArch = await isolated.getProjectOutbox(lid, pArch.body.project.project_id, d2.body.outbox.operation_id);
      assert.equal(opAfterArch?.status, 'blocked', 'Archived project must never leave stuck active outbox entry');
      assert.equal(opAfterArch?.blocked_reason, 'project_archived');
      assert.equal(opAfterArch?.runtime_session_id, null);

      // 3) Non-Lobby-Manager project_manager excluded from private child thread cannot /control or leak via /reconcile
      const addPm = await call(pPausePath + '/members', { principal_id: pmDid, role: 'project_manager' });
      assert.equal(addPm.status, 201);
      const secretChild = await call(pPausePath + '/dispatch', {
        idempotency_key: 'u-secret-child',
        node: {
          work_unit_id: 'u-secret-child', title: 'Owner-only private unit', description: 'Restricted child thread',
          deliverable_kind: 'docs_text', assignee_agent_id: agent, provider_profile: runtime.provider_profile,
          depends_on: [], acceptance_checks: ['Private check'], billing_mode: 'included_plan', local_only: false, estimated_cost_usd: 0,
        },
      });
      assert.equal(secretChild.status, 201);
      const secretOpId = secretChild.body.outbox.operation_id;
      const secretRoom = await isolated.getRoom(lid, secretChild.body.outbox.child_thread_id);
      assert.ok(secretRoom);
      await isolated.upsertRoom({ ...secretRoom, visibility: 'workspace', allowed_agents: [ownerDid] });
      const pmControl = await call(
        pPausePath + '/outbox/' + secretOpId + '/control',
        { action: 'cancel', expected_assignment_revision: secretChild.body.outbox.assignment_revision, reason: 'unauthorized' },
        'POST',
        pmTok,
      );
      assert.equal(pmControl.status, 403, 'Excluded non-Lobby-Manager project_manager MUST be denied /control on hidden child thread');
      assert.equal(pmControl.body.code, 'THREAD_ACL_DENIED');
      const afterDenied = await isolated.getProjectOutbox(lid, pPauseId, secretOpId);
      assert.notEqual(afterDenied?.status, 'cancelled', 'Denied /control MUST NOT mutate outbox');

      // Reconcile as excluded project_manager MUST NOT leak hidden operation IDs
      const pmReconcile = await call(pPausePath + '/reconcile', { active_runtime_session_ids: [] }, 'POST', pmTok);
      assert.equal(pmReconcile.status, 200);
      assert.ok(!pmReconcile.body.reconciledOrphans.includes(secretOpId));
      assert.ok(!pmReconcile.body.prDriftDetected.includes(secretOpId));
      assert.ok(!pmReconcile.body.promotedOperationIds.includes(secretOpId));
    } finally {
      while (fetchResolvers.length) fetchResolvers.shift()?.();
      if (oldFile === undefined) delete process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS_FILE;
      else process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS_FILE = oldFile;
      if (oldGrants === undefined) delete process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS;
      else process.env.AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS = oldGrants;
      await server.close();
      isolated.close();
    }
  });

  // ── 7. Real-Executing Disposable Two-Project Orchestration Exercise on Desktop (REAL git repo + REAL isolated worktree!) ──
  await test('7. Desktop Real-Executing Two-Project Exercise: REAL isolated git worktree for code_repo, ZERO worktree for docs_text, signed DecisionReceipt & completion gate', async () => {
    const repoDir = join(tmpBase, 'desktop-repo');
    const stateDir = join(tmpBase, 'desktop-state');
    const headSha = initDisposableGitRepo(repoDir);
    mkdirSync(stateDir, { recursive: true });

    const manager = new ThreadWorkbenchManager({ stateFile: join(stateDir, 'threads.json') });
    const projectStore = new DesktopProjectStore({ stateFile: join(stateDir, 'projects.json') });
    const publisher = new WorkbenchPublicationCoordinator(join(stateDir, 'pub'));
    const desktopKeys = generateKeyPairSync('ed25519');
    const desktopPubPem = desktopKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

    const operatorCheck: OperatorRequestCheck = {
      isOperatorBrowserRequest: () => true,
    };

    // Exercise the production Desktop draft path with a deterministic local runner, no network or model downloads.
    let releaseDraft!: () => void;
    const draftGate = new Promise<void>((resolve) => { releaseDraft = resolve; });
    let draftRuns = 0;
    let reviewRuns = 0;
    let responseMode: 'malformed' | 'approve' | 'changes' = 'malformed';
    let reviewerRevision = 'fixture-reviewer';
    let waitForReview: Promise<void> = Promise.resolve();
    const draftContent = 'Synthetic local draft for independent review.';
    writeFileSync(join(stateDir, 'desktop-agents.json'), JSON.stringify([
      { id: 'docs-writer', modelBinding: 'fixture', purpose: 'Write the assigned text.' },
      { id: 'sec-reviewer', modelBinding: 'fixture-review', purpose: 'Independently assess the draft.' },
    ]));
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const ctx: PanelRouteContext = {
        req,
        res,
        url,
        path: url.pathname,
        method: req.method ?? 'GET',
        isAllowedLocalMutation: () => true,
        sendJson: (r, data, status = 200) => {
          r.writeHead(status, { 'Content-Type': 'application/json' });
          r.end(JSON.stringify(data));
        },
        broadcastWs: () => {},
        parseBody: async (r) => {
          const chunks: Buffer[] = [];
          for await (const c of r) chunks.push(Buffer.from(c));
          const raw = Buffer.concat(chunks).toString('utf8');
          return raw ? JSON.parse(raw) : {};
        },
        matchRoute: () => null,
      };
      const handled = await handleWorkbenchRoutes(ctx, {
        manager,
        publisher,
        projectStore,
        projectDraftRuntime: {
          stateDir,
          execution: {
            boundGeneration: (id) => id === 'docs-writer' ? 'fixture-runner' : id === 'sec-reviewer' ? reviewerRevision : undefined,
            resolveRunner: async (id) => ({
              candidate: { candidateRevision: id === 'sec-reviewer' ? reviewerRevision : 'fixture-runner', model: 'fixture' },
              execute: async (prompt) => {
                assert.match(prompt, /No tools, files, network actions or spending/);
                if (id === 'sec-reviewer') {
                  reviewRuns++;
                  assert.ok(prompt.includes(draftContent));
                  assert.match(prompt, /Independently assess the draft/);
                  const challenge = prompt.match(/^APPROVE ([a-f0-9]{64})$/m)?.[1];
                  assert.ok(challenge);
                  await waitForReview;
                  return { content: responseMode === 'malformed' ? 'APPROVE unrelated' :
                    (responseMode === 'approve' ? 'APPROVE ' : 'REQUEST_CHANGES ') + challenge };
                }
                draftRuns += 1;
                await draftGate;
                return { content: draftContent };
              },
            }),
          },
        },
        mcpGatewayStateDir: stateDir,
        getSurface: () => 'local',
        getActiveWorkspaceDir: () => repoDir,
        getTrustedSignerKeys: () => [desktopPubPem],
        getOperatorIdentity: () => 'owner-desktop',
        operator: operatorCheck,
      });
      if (!handled) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'not found' }));
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const deskUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const p1Res = await httpJson(deskUrl, '/api/workbench/projects', {
        method: 'POST',
        body: {
          name: 'Desktop Project One',
          goal: 'Real code change in isolated git worktree + docs without worktree',
          visibility: 'private',
          selected_roster_ids: ['backend-eng', 'docs-writer', 'sec-reviewer'],
          boss_agent_id: 'backend-eng',
          idempotency_key: 'desk-p1',
        },
      });
      assert.equal(p1Res.status, 201);
      const p1Id = p1Res.body.project.project_id;

      const p2Res = await httpJson(deskUrl, '/api/workbench/projects', {
        method: 'POST',
        body: {
          name: 'Desktop Project Two',
          goal: 'Independent text-only review sharing sec-reviewer',
          visibility: 'private',
          selected_roster_ids: ['docs-writer', 'sec-reviewer'],
          boss_agent_id: null,
          idempotency_key: 'desk-p2',
        },
      });
      assert.equal(p2Res.status, 201);
      const p2Id = p2Res.body.project.project_id;

      // Dispatch code_repo unit in Project One -> MUST create a REAL isolated git worktree on disk!
      const codeDisp = await httpJson(deskUrl, `/api/workbench/projects/${p1Id}/dispatch`, {
        method: 'POST',
        body: {
          idempotency_key: 'desk-p1-code',
          repo_sha: headSha,
          node: {
            work_unit_id: 'desk-code-1',
            title: 'Add feature file in isolated worktree',
            description: 'Create real file inside isolated worktree branch',
            deliverable_kind: 'code_repo',
            assignee_agent_id: 'backend-eng',
            reviewer_agent_id: 'sec-reviewer',
            depends_on: [],
            acceptance_checks: ['file exists in isolated worktree'],
            billing_mode: 'free_local',
            local_only: true,
          },
        },
      });
      assert.equal(codeDisp.status, 201);
      assert.equal(codeDisp.body.outbox.requires_worktree, true);
      assert.equal(codeDisp.body.outbox.continuation_boundary, 'desktop_local_stops_on_sleep');
      const wtPath = codeDisp.body.childThread.worktreePath;
      assert.ok(wtPath && wtPath !== repoDir, 'code_repo unit MUST get a distinct isolated worktree directory');
      assert.equal(existsSync(wtPath), true, `Real isolated git worktree must exist on disk at ${wtPath}`);

      // Execute REAL file write & git commit inside the isolated worktree (proving main checkout stays clean!)
      writeFileSync(join(wtPath, 'feature.txt'), 'Verified real isolated worktree output\n', 'utf8');
      assert.equal(existsSync(join(repoDir, 'feature.txt')), false, 'Main repo directory must remain untouched by isolated worktree');
      execFileSync('git', ['add', 'feature.txt'], { cwd: wtPath, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'feat: isolated project unit output'], { cwd: wtPath, stdio: 'pipe' });
      const wtCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wtPath, stdio: 'pipe' }).toString('utf8').trim();
      assert.notEqual(wtCommit, headSha);

      // Dispatch docs_text unit in Project One -> ZERO worktree created!
      const docsDisp = await httpJson(deskUrl, `/api/workbench/projects/${p1Id}/dispatch`, {
        method: 'POST',
        body: {
          idempotency_key: 'desk-p1-docs',
          node: {
            work_unit_id: 'desk-docs-1',
            title: 'Write release summary',
            description: 'Plain text deliverable — zero git worktree',
            deliverable_kind: 'docs_text',
            assignee_agent_id: 'docs-writer',
            reviewer_agent_id: null,
            depends_on: [],
            acceptance_checks: ['summary complete'],
            billing_mode: 'free_local',
            local_only: true,
          },
        },
      });
      assert.equal(docsDisp.status, 201);
      assert.equal(docsDisp.body.outbox.requires_worktree, false);
      assert.equal(docsDisp.body.childThread.workspaceMode, 'shared', 'docs_text must stay shared with ZERO worktree');

      // Report code_repo deliverable -> independent reviewer approval
      const opCode = codeDisp.body.outbox;
      const submitCode = await httpJson(deskUrl, `/api/workbench/projects/${p1Id}/outbox/${opCode.operation_id}/report`, {
        method: 'POST',
        body: {
          assignment_revision: opCode.assignment_revision,
          lease_token: opCode.lease_token,
          actor_agent_id: 'backend-eng',
          status: 'in_review',
          result_id: 'desk-res-1',
          summary: 'Committed feature.txt in isolated worktree',
          commit_sha: wtCommit,
          verified_tests_passed: true,
        },
      });
      assert.equal(submitCode.status, 200);
      assert.equal(submitCode.body.outbox.status, 'in_review');

      const reviewCode = await httpJson(deskUrl, `/api/workbench/projects/${p1Id}/outbox/${opCode.operation_id}/report`, {
        method: 'POST',
        body: {
          assignment_revision: opCode.assignment_revision,
          lease_token: opCode.lease_token,
          actor_agent_id: 'sec-reviewer',
          status: 'completed',
          result_id: 'desk-res-2',
          summary: 'Independent review approved isolated worktree commit',
          review_verdict: 'approved',
          verified_tests_passed: true,
        },
      });
      assert.equal(reviewCode.status, 200);
      assert.equal(reviewCode.body.outbox.status, 'completed');

      const opDocs = docsDisp.body.outbox;
      assert.equal(opDocs.runtime_session_id, null, 'Manual assignment is not a local run');
      const doneDocs = await httpJson(deskUrl, `/api/workbench/projects/${p1Id}/outbox/${opDocs.operation_id}/report`, {
        method: 'POST',
        body: {
          assignment_revision: opDocs.assignment_revision,
          lease_token: opDocs.lease_token,
          actor_agent_id: 'docs-writer',
          status: 'completed',
          result_id: 'desk-docs-done',
          summary: 'Summary written',
          output_digest: createHash('sha256').update('Summary written').digest('hex'),
        },
      });
      assert.equal(doneDocs.status, 200);

      const replay = await httpJson(deskUrl, `/api/workbench/projects/${p1Id}/outbox/${opDocs.operation_id}/report`, {
        method: 'POST', body: {
          assignment_revision: opDocs.assignment_revision, lease_token: opDocs.lease_token,
          actor_agent_id: 'docs-writer', status: 'completed', result_id: 'desk-docs-done', summary: 'Summary written',
        },
      });
      assert.equal(replay.body.deduplicated, true);

      const compP1 = await httpJson(deskUrl, `/api/workbench/projects/${p1Id}/lifecycle`, {
        method: 'POST',
        body: { action: 'complete', expected_revision: 1 },
      });
      assert.equal(compP1.status, 200);
      assert.equal(compP1.body.project.status, 'completed');

      const b2 = await httpJson(deskUrl, `/api/workbench/projects/${p2Id}/board`);
      assert.equal(b2.status, 200);
      assert.equal(b2.body.outbox.length, 0);
      assert.equal(b2.body.continuationBoundary, 'desktop_local_stops_on_sleep');

      const p2Blocked = await httpJson(deskUrl, `/api/workbench/projects/${p2Id}/dispatch`, {
        method: 'POST',
        body: {
          idempotency_key: 'desk-p2-blocked',
          node: {
            work_unit_id: 'desk-p2-scope',
            title: 'Approve scope change',
            description: 'Requires signed Desktop DecisionReceipt',
            deliverable_kind: 'docs_text',
            assignee_agent_id: 'docs-writer',
            depends_on: [],
            acceptance_checks: ['approved'],
            billing_mode: 'free_local',
            local_only: true,
            requires_human_approval: true,
            approval_category: 'scope_change',
          },
        },
      });
      assert.equal(p2Blocked.status, 201);
      assert.equal(p2Blocked.body.outbox.status, 'blocked');
      const dReq = p2Blocked.body.blockingRequest;
      assert.ok(dReq?.request_id);

      const bossBlocked = await httpJson(deskUrl, `/api/workbench/projects/${p2Id}/requests/${dReq.request_id}/triage`, {
        method: 'POST',
        body: { actor_kind: 'boss', decision: 'approved' },
      });
      assert.equal(bossBlocked.status, 403);

      const deferred = await httpJson(deskUrl, `/api/workbench/projects/${p2Id}/requests/${dReq.request_id}/triage`, {
        method: 'POST', body: { actor_kind: 'human', decision: 'deferred' },
      });
      assert.equal(deferred.body.request.status, 'deferred');
      assert.deepEqual((await httpJson(deskUrl, `/api/workbench/projects/${p2Id}/board`)).body.completionReadiness.blocking_requests,
        [dReq.request_id]);

      const deskReceipt = signDecisionReceiptEd25519(
        {
          version: 1,
          request_id: dReq.request_id,
          lobby_id: p2Res.body.project.lobby_id,
          decision: 'approved',
          agent_id: 'docs-writer',
          terms_digest: dReq.terms_digest,
          decided_by: 'owner-desktop',
          decided_at: new Date().toISOString(),
        },
        { signerId: 'owner-desktop', privateKey: desktopKeys.privateKey },
      );
      const deskApproved = await httpJson(deskUrl, `/api/workbench/projects/${p2Id}/requests/${dReq.request_id}/triage`, {
        method: 'POST',
        body: { actor_kind: 'human', decision: 'approved', decision_receipt: deskReceipt },
      });
      assert.equal(deskApproved.status, 200);
      assert.equal(deskApproved.body.resumedOperationId, p2Blocked.body.outbox.operation_id);

      const projectPath = `/api/workbench/projects/${p2Id}`;
      const startPath = `${projectPath}/outbox/${deskApproved.body.resumedOperationId}`;
      const pending = (await httpJson(deskUrl, `${projectPath}/board`)).body.outbox[0];
      const startBody = { confirmed: true, expected_assignment_revision: pending.assignment_revision };
      assert.equal((await httpJson(deskUrl, `${startPath}/start`, { method: 'POST', body: {} })).status, 400);
      const started = await httpJson(deskUrl, `${startPath}/start`, { method: 'POST', body: startBody });
      assert.equal(started.status, 202, JSON.stringify(started.body));
      assert.ok(started.body.outbox.runtime_session_id);
      assert.equal('lease_token' in started.body.outbox, false);
      assert.equal((await httpJson(deskUrl, `${startPath}/start`, { method: 'POST', body: startBody })).status, 409);
      releaseDraft();
      for (let i = 0; i < 100 && !manager.getThread(pending.child_thread_id)?.messages.length; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(draftRuns, 1);
      assert.equal(manager.getThread(pending.child_thread_id)?.messages.at(-1)?.content, draftContent);
      const draft = (await httpJson(deskUrl, `${projectPath}/board`)).body.outbox[0];
      assert.equal(draft.status, 'in_review');
      assert.equal(draft.evidence.output_digest, createHash('sha256').update(draftContent).digest('hex'));
      const accept = (digest: string) => httpJson(deskUrl, `${startPath}/accept`, {
        method: 'POST', body: { confirmed: true, expected_assignment_revision: draft.assignment_revision, output_digest: digest },
      });
      assert.equal((await accept('wrong-output')).status, 409);
      const beforeAccept = manager.getThread(pending.child_thread_id)!.messages.at(-1)!;
      beforeAccept.content = 'Replaced after rendering';
      assert.equal((await accept(draft.evidence.output_digest)).status, 409);
      beforeAccept.content = draftContent;
      assert.equal((await accept(draft.evidence.output_digest)).body.outbox.status, 'completed');

      // The second profile reviews the exact child artifact. A paired operator
      // cannot submit the reviewer's verdict, even with the current lease.
      const reviewDispatch = () => httpJson(deskUrl, projectPath + '/dispatch', {
        method: 'POST', body: { idempotency_key: 'second-agent', node: {
          title: 'Review guide', description: 'Write a short guide.', work_unit_id: 'independent-text',
          deliverable_kind: 'docs_text', local_only: true, billing_mode: 'free_local', depends_on: [],
          assignee_agent_id: 'docs-writer', reviewer_agent_id: 'sec-reviewer', acceptance_checks: ['Clear and concise'],
        } },
      });
      const assignment = (await reviewDispatch()).body.outbox;
      const reviewPath = projectPath + '/outbox/' + assignment.operation_id;
      const readUnit = async () => (await httpJson(deskUrl, projectPath + '/board')).body.outbox
        .find((row: any) => row.operation_id === assignment.operation_id);
      const awaitSettled = async () => {
        for (let i = 0; i < 100; i++) {
          const row = await readUnit();
          if (row.status !== 'active') return row;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw new Error('Local draft or review failed to settle');
      };
      const command = (unit: any, action: string, extra: Record<string, unknown> = {}) =>
        httpJson(deskUrl, reviewPath + '/' + action, {
          method: 'POST', body: { confirmed: true, expected_assignment_revision: unit.assignment_revision,
            output_digest: unit.evidence?.output_digest, ...extra },
        });
      assert.equal((await command(assignment, 'start')).status, 202);
      let candidate = await awaitSettled();
      assert.equal(candidate.status, 'in_review');
      assert.equal((await command(candidate, 'accept')).status, 409);
      assert.equal((await command(candidate, 'review', { output_digest: 'wrong' })).status, 409);
      assert.equal((await command(candidate, 'review', { review_verdict: 'approved' })).status, 400);
      const originalRefs = candidate.evidence.artifact_refs;
      const forged = await command(candidate, 'report', {
        actor_agent_id: 'sec-reviewer', result_id: 'forged-review', review_verdict: 'approved', status: 'completed',
        assignment_revision: candidate.assignment_revision, lease_token: (await reviewDispatch()).body.outbox.lease_token,
        summary: 'Untrusted caller verdict',
      });
      assert.equal(forged.body.code, 'LOCAL_DRAFT_RESERVED');
      const message = manager.getThread(candidate.child_thread_id)!.messages.at(-1)!;
      message.content = 'Modified after initial submission';
      assert.equal((await command(candidate, 'review')).status, 409);
      message.content = draftContent;
      const reviewChild = manager.getThread(candidate.child_thread_id)!;
      const previousTitle = reviewChild.title;
      reviewChild.title = 'Another task';
      assert.equal((await command(candidate, 'review')).status, 409);
      reviewChild.title = previousTitle;
      writeFileSync(join(stateDir, 'pause.json'), JSON.stringify({ paused: true }));
      assert.equal((await command(candidate, 'review')).body.code, 'DESKTOP_PAUSED');
      writeFileSync(join(stateDir, 'pause.json'), JSON.stringify({ paused: false }));
      assert.equal(reviewRuns, 0);
      assert.equal((await command(candidate, 'review')).status, 202);
      assert.equal((await command(candidate, 'review')).status, 409, 'A stale request cannot start a second attempt.');
      candidate = await awaitSettled();
      assert.equal(candidate.status, 'in_review');
      assert.ok(candidate.last_error);
      assert.equal(candidate.evidence.review_verdict, undefined);
      assert.deepEqual(candidate.evidence.artifact_refs, originalRefs);
      responseMode = 'changes';
      assert.equal((await command(candidate, 'review')).status, 202);
      candidate = await awaitSettled();
      assert.equal(candidate.status, 'in_review');
      assert.equal(candidate.evidence.review_verdict, 'changes_requested');
      assert.deepEqual(candidate.evidence.artifact_refs, originalRefs);
      const rerun = (await command(candidate, 'control', { action: 'resume' })).body.outbox;
      assert.equal(rerun.evidence, null);
      assert.equal((await command(candidate, 'control', { action: 'resume' })).status, 409);
      assert.equal((await command(rerun, 'start')).status, 202);
      candidate = await awaitSettled();
      assert.notDeepEqual(candidate.evidence.artifact_refs, originalRefs);
      responseMode = 'approve';
      // A bound reviewer changing during a run invalidates its verdict.
      let releaseReview!: () => void;
      waitForReview = new Promise<void>(resolve => { releaseReview = resolve; });
      assert.equal((await command(candidate, 'review')).status, 202);
      reviewerRevision = 'fixture-replaced';
      releaseReview();
      candidate = await awaitSettled();
      assert.equal(candidate.status, 'in_review');
      assert.equal(candidate.evidence.review_verdict, undefined);
      reviewerRevision = 'fixture-reviewer';
      // An edited message or a removed thread assignment invalidates late approval.
      const actualMessage = reviewChild.messages.at(-1)!;
      waitForReview = new Promise<void>(resolve => { releaseReview = resolve; });
      assert.equal((await command(candidate, 'review')).status, 202);
      actualMessage.content = 'Draft changed while awaiting approval';
      releaseReview();
      candidate = await awaitSettled();
      assert.equal(candidate.status, 'in_review');
      assert.equal(candidate.evidence.review_verdict, undefined);
      actualMessage.content = draftContent;
      waitForReview = new Promise<void>(resolve => { releaseReview = resolve; });
      assert.equal((await command(candidate, 'review')).status, 202);
      reviewChild.assignedAgents = ['docs-writer'];
      releaseReview();
      candidate = await awaitSettled();
      assert.equal(candidate.status, 'in_review');
      assert.equal(candidate.evidence.review_verdict, undefined);
      reviewChild.assignedAgents = ['docs-writer', 'sec-reviewer'];
      // A delayed answer must not resurrect a paused assignment.
      waitForReview = new Promise<void>(resolve => { releaseReview = resolve; });
      const activeReview = (await command(candidate, 'review')).body.outbox;
      assert.match(activeReview.runtime_session_id, /^project-review-/);
      const pausedReview = (await command(activeReview, 'control', { action: 'pause' })).body.outbox;
      releaseReview();
      assert.equal((await awaitSettled()).status, 'blocked');
      const restarting = (await command(pausedReview, 'control', { action: 'resume' })).body.outbox;
      assert.equal((await command(restarting, 'start')).status, 202);
      candidate = await awaitSettled();
      assert.equal((await command(candidate, 'review')).status, 202);
      const acceptedReview = await awaitSettled();
      assert.equal(acceptedReview.status, 'completed');
      assert.equal(acceptedReview.evidence.review_verdict, 'approved');
      assert.equal(acceptedReview.evidence.reviewer_agent_id, 'sec-reviewer');
      assert.equal(acceptedReview.evidence.output_digest, candidate.evidence.output_digest);
      assert.deepEqual(acceptedReview.evidence.artifact_refs, candidate.evidence.artifact_refs);
      assert.equal(reviewRuns, 7);



      const isolated = (name: string, paths: string[], flags: Record<string, any> = {}) =>
        httpJson(deskUrl, `${projectPath}/dispatch`, {
          method: 'POST', body: { idempotency_key: name, node: {
            title: name, work_unit_id: name, description: name, deliverable_kind: 'code_repo',
            assignee_agent_id: 'docs-writer', depends_on: [], acceptance_checks: ['test'],
            target_paths: paths, local_only: true, ...flags,
          } },
        });
      const one = await isolated('leased-folder', ['src']);
      const two = await isolated('queued-file', ['./src/mod.ts']);
      assert.equal(one.status, 201);
      assert.equal(two.body.outbox.status, 'queued');
      assert.equal(two.body.outbox.worktree_path, null);
      const resume = await httpJson(deskUrl, `${projectPath}/outbox/${two.body.outbox.operation_id}/control`, {
        method: 'POST', body: { action: 'resume', expected_assignment_revision: two.body.outbox.assignment_revision },
      });
      assert.equal(resume.body.outbox.status, 'queued', 'Explicit resume must respect an overlapping file lease');
      const closeFirst = await httpJson(deskUrl, `${projectPath}/outbox/${one.body.outbox.operation_id}/report`, {
        method: 'POST', body: {
          assignment_revision: one.body.outbox.assignment_revision, lease_token: one.body.outbox.lease_token,
          actor_agent_id: 'docs-writer', status: 'failed', result_id: 'worker-failed', summary: 'Fixture failed',
        },
      });
      assert.equal(closeFirst.status, 200);
      const promoted = manager.getThread(two.body.outbox.child_thread_id)!;
      assert.equal(promoted.workspaceMode, 'dedicated');
      assert.notEqual(promoted.worktreePath, repoDir);
      assert.ok(existsSync(promoted.worktreePath));

      const gated = await isolated('cancelled-gate', ['tool'], { requires_human_approval: true, approval_category: 'scope_change' });
      const cancelled = await httpJson(deskUrl, `${projectPath}/outbox/${gated.body.outbox.operation_id}/control`, {
        method: 'POST', body: { action: 'cancel', expected_assignment_revision: gated.body.outbox.assignment_revision },
      });
      assert.equal(cancelled.body.outbox.blocked_by_request_id, null);
      const cancelledDecision = await httpJson(deskUrl, `${projectPath}/requests/${gated.body.blockingRequest.request_id}/triage`, {
        method: 'POST', body: { actor_kind: 'human', decision: 'approved' },
      });
      assert.equal(cancelledDecision.body.code, 'REQUEST_ALREADY_DECIDED');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  rmSync(tmpBase, { recursive: true, force: true });

  console.log(`\n=== Phase 47 WP-B Results: ${passed} passed, ${failed} failed ===\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
