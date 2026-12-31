#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 56 / Sprint 56.0.1 Verification — Authoritative Process Flow Graph Projection,
 * Fan-Out Clustering, Personal `Mark seen` Persistence & 6-Role / Private-Thread ACL Isolation.
 *
 * Evidence Class: `[CI-FIXTURE]` (`E56-02`, `V9-01`, `V9-02`, `V9-04`, `V9-05`, `V9-07`).
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildCanonicalDecisionSummary,
  buildProcessFlowSnapshot,
  DesktopProjectStore,
  PROCESS_FLOW_SCHEMA_VERSION,
  ProcessFlowError,
  processFlowCoordinatorId,
  processFlowNodeId,
  ProcessFlowSeenStorageError,
  ProcessFlowSeenStore,
  reconcileProcessFlowWithDecisionSummary,
  scanProcessFlowForForbiddenFields,
  signDecisionReceiptEd25519,
  ThreadWorkbenchManager,
  validateProcessFlowSnapshot,
  type DecisionReceipt,
  type ProcessFlowSnapshot,
  type ProjectOutboxRecord,
  type ProjectRecord,
  type ProviderQuotaInput,
} from '@agent-os-protocol/protocol-core';
import { WorkbenchPublicationCoordinator } from '../../packages/relay/src/workbench-publisher.js';
import { SqliteLobbyStore } from '../../packages/lobby-server/src/sqlite-store.js';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import {
  dispatchProjectWorkUnit,
  reportProjectOutboxResult,
} from '../../packages/lobby-server/src/hosted/project-orchestrator.js';
import { OperatorAuthority, OPERATOR_SESSION_HEADER } from './panel-routes/operator-auth.js';
import { handleWorkbenchRoutes } from './panel-routes/workbench-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const SCHEMA_PATH = join(REPO_ROOT, 'docs', 'phase-56', 'process-flow-v1.schema.json');

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err instanceof Error ? err.stack || err.message : String(err)}`);
    failed++;
  }
}

function makeEd25519Receipt(input: {
  privateKeyPem: string;
  publicKeyPem: string;
  signerId: string;
  decidedBy: string;
  lobbyId: string;
  requestId: string;
  agentId: string;
  termsDigest: string;
  decidedAt: string;
}): DecisionReceipt {
  return signDecisionReceiptEd25519(
    {
      version: 1,
      request_id: input.requestId,
      lobby_id: input.lobbyId,
      agent_id: input.agentId,
      decision: 'approved',
      decided_by: input.decidedBy,
      terms_digest: input.termsDigest,
      decided_at: input.decidedAt,
    },
    {
      privateKey: input.privateKeyPem,
      publicKey: input.publicKeyPem,
      signerId: input.signerId,
    },
  );
}

function sendJson(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function parseBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        res(raw ? JSON.parse(raw) : {});
      } catch {
        res({ __invalid_json: true });
      }
    });
  });
}

function matchRoute(pattern: string, path: string): Record<string, string> | null {
  const pParts = pattern.split('/');
  const uParts = path.split('/');
  if (pParts.length !== uParts.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < pParts.length; i++) {
    if (pParts[i]!.startsWith(':')) out[pParts[i]!.slice(1)] = decodeURIComponent(uParts[i]!);
    else if (pParts[i] !== uParts[i]) return null;
  }
  return out;
}

const FIXED_NOW_MS = Math.floor(Date.now() / 1000) * 1000 + 30_000;
const FIXED_NOW_ISO = new Date(FIXED_NOW_MS).toISOString();
const TWO_MIN_AGO = new Date(FIXED_NOW_MS - 2 * 60_000).toISOString();
const TEN_MIN_AGO = new Date(FIXED_NOW_MS - 10 * 60_000).toISOString();
const ONE_HOUR_FROM_NOW = new Date(FIXED_NOW_MS + 60 * 60_000).toISOString();
const WEEK_FROM_NOW = new Date(FIXED_NOW_MS + 7 * 24 * 60 * 60_000).toISOString();

async function seedHostedAnchorA(
  store: SqliteLobbyStore,
  lobbyId: string,
  ownerDid: string,
  memberDid: string,
  opts: {
    includeHiddenSubtree?: boolean;
    hiddenCanary?: string;
    c1PendingQuestion?: boolean;
    viewerDid?: string;
  } = {},
) {
  const now = TWO_MIN_AGO;
  const lobby = await store.createLobby({
    lobby_id: lobbyId,
    name: 'Phase 56 Anchor Lobby',
    visibility: 'private',
    status: 'active',
    org_id: 'org-p56',
    created_at: now,
    updated_at: now,
    boss_agent_id: 'boss-a',
  } as any);

  await store.addMember({
    id: `mem_owner_${lobbyId}`,
    lobby_id: lobbyId,
    identity_ref: ownerDid,
    role: 'owner',
    status: 'active',
  });

  await store.addMember({
    id: `mem_member_${lobbyId}`,
    lobby_id: lobbyId,
    identity_ref: memberDid,
    role: 'contributor',
    status: 'active',
  });

  const createProj = async (id: string, name: string, bossId: string, extraMembers: any[] = []) => {
    const rootId = `root_${id}`;
    const project: ProjectRecord = {
      schemaVersion: 'phase47.project.v1',
      project_id: id,
      lobby_id: lobbyId,
      name,
      goal: `Goal for ${name}`,
      visibility: 'private',
      status: 'active',
      revision: 1,
      owner_id: ownerDid,
      root_thread_id: rootId,
      context_index_ref: `project:${id}`,
      governing_policy_ref: 'policy:default',
      repository_scope: {
        repository: `ronnikc/${id}`,
        allowedBranches: ['main'],
        protectedBranchesBlocked: true,
        authorizationRef: 'auth:p56',
      },
      selected_roster_ids: [bossId, 'worker-1', 'worker-2', 'reviewer-1'],
      boss_agent_id: bossId,
      limits: {
        maxActiveWorkers: 12,
        maxConcurrentWorktrees: 4,
        maxChildThreads: 24,
        maxChildThreadDepth: 2,
      },
      members: [
        { principalId: ownerDid, role: 'project_manager', lobbyRoleSnapshot: 'owner', status: 'active', addedAt: now, addedBy: ownerDid },
        ...extraMembers,
      ],
      credential_profile_refs: [],
      created_at: now,
      updated_at: now,
    };
    const rootThread = {
      room_id: rootId,
      thread_id: rootId,
      lobby_id: lobbyId,
      name,
      title: name,
      visibility: 'workspace' as const,
      assigned_agents: [bossId, 'worker-1', 'worker-2', 'reviewer-1'],
      boss_mode: 'inherit' as const,
      boss_agent_id: bossId,
      status: 'active' as const,
      revision: 1,
      created_at: now,
      updated_at: now,
      created_by: ownerDid,
      project_id: id,
      parent_thread_id: null,
      thread_role: 'project_root' as const,
      thread_depth: 0,
    };
    const res = await store.createProjectAtomic(project, rootThread as any);
    return res.project;
  };

  const projA = await createProj('proj_a', 'Project Alpha', 'boss-a', [
    { principalId: memberDid, role: 'project_manager', lobbyRoleSnapshot: 'member', status: 'active', addedAt: now, addedBy: ownerDid },
    ...(opts.viewerDid ? [{ principalId: opts.viewerDid, role: 'viewer', lobbyRoleSnapshot: 'member', status: 'active', addedAt: now, addedBy: ownerDid }] : []),
  ]);
  const projB = await createProj('proj_b', 'Project Beta', 'boss-b', [
    { principalId: memberDid, role: 'contributor', lobbyRoleSnapshot: 'member', status: 'active', addedAt: now, addedBy: ownerDid },
  ]);

  // Direct children of A: A2 (done_to_review), A3 (active parent), A4 (active), then C1..C3, then A1 (scoped permission at latest revision)
  const a2 = await dispatchProjectWorkUnit(store, projA, {
    actorId: ownerDid,
    idempotencyKey: 'idem-a2',
    node: {
      work_unit_id: 'a2',
      title: 'A2 Completed deliverable',
      description: 'Completed output ready for review',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-1',
      reviewer_agent_id: 'reviewer-1',
      depends_on: [],
      acceptance_checks: ['review'],
      local_only: true,
      billing_mode: 'free_local',
    },
  });
  await reportProjectOutboxResult(store, projA, {
    operationId: a2.outbox.operation_id,
    expectedAssignmentRevision: a2.outbox.assignment_revision,
    leaseToken: a2.outbox.lease_token,
    actorAgentId: 'worker-1',
    status: 'in_review',
    resultId: 'res-a2-1',
    summary: 'Draft complete and ready for review',
    outputDigest: 'sha256:a2-digest-v1',
  });

  const a3 = await dispatchProjectWorkUnit(store, projA, {
    actorId: ownerDid,
    idempotencyKey: 'idem-a3',
    node: {
      work_unit_id: 'a3',
      title: 'A3 Active parent fan-out',
      description: 'Coordinates 3 nested sub-tasks',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-2',
      reviewer_agent_id: 'reviewer-1',
      depends_on: [],
      acceptance_checks: ['unit'],
      local_only: true,
      billing_mode: 'free_local',
    },
  });

  const a4 = await dispatchProjectWorkUnit(store, projA, {
    actorId: ownerDid,
    idempotencyKey: 'idem-a4',
    node: {
      work_unit_id: 'a4',
      title: 'A4 Active sibling work',
      description: 'Active work under coordinator A',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-2',
      depends_on: [],
      acceptance_checks: ['unit'],
      local_only: true,
      billing_mode: 'free_local',
    },
  });

  // Children of A3: C1 queued, C2 queued, C3 completed independent review with recorded verdict
  const c1 = await dispatchProjectWorkUnit(store, projA, {
    actorId: ownerDid,
    idempotencyKey: 'idem-c1',
    node: {
      work_unit_id: 'c1',
      parent_work_unit_id: 'a3',
      title: 'C1 Queued child 1',
      description: 'Queued child waiting on A3',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-1',
      depends_on: ['a3'],
      acceptance_checks: ['unit'],
      local_only: true,
      billing_mode: 'free_local',
    },
  });

  const c2 = await dispatchProjectWorkUnit(store, projA, {
    actorId: ownerDid,
    idempotencyKey: 'idem-c2',
    node: {
      work_unit_id: 'c2',
      parent_work_unit_id: 'a3',
      title: 'C2 Queued child 2',
      description: 'Queued child waiting on A3',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-2',
      depends_on: ['a3'],
      acceptance_checks: ['unit'],
      local_only: true,
      billing_mode: 'free_local',
    },
  });

  const c3 = await dispatchProjectWorkUnit(store, projA, {
    actorId: ownerDid,
    idempotencyKey: 'idem-c3',
    node: {
      work_unit_id: 'c3',
      parent_work_unit_id: 'a3',
      title: 'C3 Completed independent review',
      description: 'Independent review completed with approved verdict',
      deliverable_kind: 'review',
      assignee_agent_id: 'worker-1',
      reviewer_agent_id: 'reviewer-1',
      depends_on: [],
      acceptance_checks: ['review'],
      local_only: true,
      billing_mode: 'free_local',
    },
  });
  await reportProjectOutboxResult(store, projA, {
    operationId: c3.outbox.operation_id,
    expectedAssignmentRevision: c3.outbox.assignment_revision,
    leaseToken: c3.outbox.lease_token,
    actorAgentId: 'worker-1',
    status: 'in_review',
    resultId: 'res-c3-draft',
    summary: 'Independent review draft submitted',
    outputDigest: 'sha256:c3-v1',
  });
  const c3Cur = (await store.getProjectOutbox(lobbyId, projA.project_id, c3.outbox.operation_id))!;
  await reportProjectOutboxResult(store, projA, {
    operationId: c3Cur.operation_id,
    expectedAssignmentRevision: c3Cur.assignment_revision,
    leaseToken: c3Cur.lease_token,
    actorAgentId: 'reviewer-1',
    status: 'completed',
    resultId: 'res-c3-approved',
    summary: 'Independent review verified and approved',
    outputDigest: 'sha256:c3-v1',
    reviewVerdict: 'approved',
  });

  // Dispatch A1 last on projA so its blocking permission request is bound to projA's live revision.
  const projALatest = (await store.getProject(lobbyId, projA.project_id))!;
  const a1 = await dispatchProjectWorkUnit(store, projALatest, {
    actorId: ownerDid,
    idempotencyKey: 'idem-a1',
    node: {
      work_unit_id: 'a1',
      title: 'A1 Scoped permission task',
      description: 'Needs explicit human permission',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-1',
      reviewer_agent_id: 'reviewer-1',
      depends_on: [],
      acceptance_checks: ['lint'],
      requires_human_approval: true,
      approval_category: 'scope_change',
      local_only: true,
      billing_mode: 'free_local',
    },
  });

  if (opts.c1PendingQuestion) {
    const qId = 'preq_c1_clarification';
    await store.createLobbyRequest({
      request_id: qId,
      agent_id: 'worker-1',
      agent_display_name: 'worker-1',
      category: 'clarification',
      title: 'Clarify C1 target format',
      description: 'Should C1 emit JSON or YAML?',
      status: 'pending',
      project_id: projA.project_id,
      root_thread_id: projA.root_thread_id,
      child_thread_id: c1.childThread.thread_id,
      task_id: c1.task.task_id,
      terms_digest: createHash('sha256').update(qId).digest('hex'),
      context: {
        lobby_id: lobbyId,
        project_id: projA.project_id,
        room_id: c1.childThread.thread_id,
        task_id: c1.task.task_id,
        operation_id: c1.outbox.operation_id,
      },
      created_at: now,
      updated_at: now,
    } as any);
  }

  // Direct children of B: B1 (clarification), B2 (done_to_review), B3 (active)
  const b1 = await dispatchProjectWorkUnit(store, projB, {
    actorId: ownerDid,
    idempotencyKey: 'idem-b1',
    node: {
      work_unit_id: 'b1',
      title: 'B1 Clarification task',
      description: 'Needs operator answer',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-1',
      depends_on: [],
      acceptance_checks: ['review'],
      local_only: true,
      billing_mode: 'free_local',
    },
  });
  const b1ReqId = 'preq_b1_clarification';
  await store.createLobbyRequest({
    request_id: b1ReqId,
    agent_id: 'worker-1',
    agent_display_name: 'worker-1',
    category: 'clarification',
    title: 'Which API version should B1 target?',
    description: 'Clarify API version before continuing.',
    status: 'pending',
    project_id: projB.project_id,
    root_thread_id: projB.root_thread_id,
    child_thread_id: b1.childThread.thread_id,
    task_id: b1.task.task_id,
    terms_digest: createHash('sha256').update(b1ReqId).digest('hex'),
    context: {
      lobby_id: lobbyId,
      project_id: projB.project_id,
      room_id: b1.childThread.thread_id,
      task_id: b1.task.task_id,
      operation_id: b1.outbox.operation_id,
    },
    created_at: now,
    updated_at: now,
  } as any);

  const b2 = await dispatchProjectWorkUnit(store, projB, {
    actorId: ownerDid,
    idempotencyKey: 'idem-b2',
    node: {
      work_unit_id: 'b2',
      title: 'B2 Completed result',
      description: 'Completed report awaiting review',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-1',
      reviewer_agent_id: 'reviewer-1',
      depends_on: [],
      acceptance_checks: ['review'],
      local_only: true,
      billing_mode: 'free_local',
    },
  });
  await reportProjectOutboxResult(store, projB, {
    operationId: b2.outbox.operation_id,
    expectedAssignmentRevision: b2.outbox.assignment_revision,
    leaseToken: b2.outbox.lease_token,
    actorAgentId: 'worker-1',
    status: 'in_review',
    resultId: 'res-b2-1',
    summary: 'B2 deliverable ready for review',
    outputDigest: 'sha256:b2-digest-v1',
  });

  const b3 = await dispatchProjectWorkUnit(store, projB, {
    actorId: ownerDid,
    idempotencyKey: 'idem-b3',
    node: {
      work_unit_id: 'b3',
      title: 'B3 Active work',
      description: 'Active work under coordinator B',
      deliverable_kind: 'docs_text',
      assignee_agent_id: 'worker-2',
      depends_on: [],
      acceptance_checks: ['unit'],
      local_only: true,
      billing_mode: 'free_local',
    },
  });

  // Normalize all outbox updated_at/created_at timestamps to FIXED TWO_MIN_AGO so both stores are deterministic.
  for (const pid of [projA.project_id, projB.project_id]) {
    const ops = await store.listProjectOutbox(lobbyId, pid);
    for (const op of ops) {
      await store.updateProjectOutboxCas(lobbyId, pid, op.operation_id, op.assignment_revision, (cur) => ({
        ...cur,
        created_at: now,
        updated_at: now,
        completed_at: cur.completed_at ? now : null,
        evidence: cur.evidence ? { ...cur.evidence, reported_at: now } : null,
      }));
    }
  }

  let hiddenChildOpId: string | null = null;
  let hiddenGrandchildOpId: string | null = null;
  if (opts.includeHiddenSubtree) {
    const canary = opts.hiddenCanary ?? 'CANARY_HIDDEN_5601';
    // Restricted child under A3 (memberDid is project_manager on projA, but has NO room override!)
    const restrictedChild = await dispatchProjectWorkUnit(store, projA, {
      actorId: ownerDid,
      idempotencyKey: 'idem-hidden-child',
      node: {
        work_unit_id: 'hidden_child',
        parent_work_unit_id: 'a3',
        title: `Secret ${canary} child`,
        description: `Restricted child ${canary}`,
        deliverable_kind: 'docs_text',
        assignee_agent_id: 'worker-1',
        depends_on: [],
        acceptance_checks: ['review'],
        local_only: true,
        billing_mode: 'free_local',
      },
    });
    hiddenChildOpId = restrictedChild.outbox.operation_id;
    // Narrow the child thread ACL to owner-only role & allowed_agents excluding memberDid.
    const rRoom = (await store.getRoom(lobbyId, restrictedChild.childThread.thread_id))!;
    await store.upsertRoom({
      ...rRoom,
      visibility: 'workspace',
      allowed_roles: ['owner'],
      allowed_agents: [ownerDid],
    });
    // Hidden grandchild under the restricted child (thread itself is 'workspace', inheriting parent denial!).
    const hiddenGrandchild = await dispatchProjectWorkUnit(store, projA, {
      actorId: ownerDid,
      idempotencyKey: 'idem-hidden-grandchild',
      node: {
        work_unit_id: 'hidden_grandchild',
        title: `Hidden grandchild ${canary}`,
        description: `Should inherit parent denial ${canary}`,
        deliverable_kind: 'docs_text',
        assignee_agent_id: 'worker-2',
        depends_on: [],
        acceptance_checks: ['review'],
        local_only: true,
        billing_mode: 'free_local',
      },
    });
    hiddenGrandchildOpId = hiddenGrandchild.outbox.operation_id;
    const gcRoom = (await store.getRoom(lobbyId, hiddenGrandchild.childThread.thread_id))!;
    await store.upsertRoom({
      ...gcRoom,
      parent_thread_id: restrictedChild.childThread.thread_id,
      thread_depth: 2,
    });
    // Reverse-only task link: restricted thread links a task that does NOT carry child_thread_id on itself.
    const reverseTaskId = 'task_reverse_only_hidden';
    await store.upsertTask({
      task_id: reverseTaskId,
      lobby_id: lobbyId,
      org_id: 'org-p56',
      room_id: projA.root_thread_id,
      project_id: projA.project_id,
      root_thread_id: projA.root_thread_id,
      assigned_by: ownerDid,
      assigned_to: 'worker-1',
      assigned_at: now,
      title: `Reverse linked ${canary}`,
      description: `Reverse-only task ${canary}`,
      priority: 'normal',
      category: 'documentation',
      output_mode: 'text',
      status: 'in_progress',
      seq: await store.nextSeq(lobbyId),
      context: { project_id: projA.project_id },
    } as any);
    await store.upsertRoom({
      ...(await store.getRoom(lobbyId, restrictedChild.childThread.thread_id))!,
      linked_task_id: reverseTaskId,
    });

    // Also seed a separate private project invisible to memberDid!
    await createProj('proj_secret_only', `Private Secret ${canary}`, 'boss-secret', []);
  }

  return {
    lobby,
    projA,
    projB,
    a1,
    a2,
    a3,
    a4,
    b1,
    b2,
    b3,
    c1,
    c2,
    c3,
    hiddenChildOpId,
    hiddenGrandchildOpId,
  };
}

async function main() {
  console.log('\n=== Phase 56 / Sprint 56.0.1 Verification: Projection Engine, Fan-Out, Mark Seen & ACLs ===\n');

  // ── 1. Schema file alignment & closed contract validation ──
  await check('process-flow-v1.schema.json alignment & negative schema rejection cases', () => {
    assert.ok(existsSync(SCHEMA_PATH), 'docs/phase-56/process-flow-v1.schema.json must exist');
    const schemaJson = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
    assert.equal(schemaJson.properties.schemaVersion.const, PROCESS_FLOW_SCHEMA_VERSION);
    assert.equal(schemaJson.additionalProperties, false);

    const emptySnap = buildProcessFlowSnapshot({
      nowMs: FIXED_NOW_MS,
      scopeId: 'test:empty',
      projects: [],
    });
    assert.equal(validateProcessFlowSnapshot(emptySnap).valid, true);

    // Extra root property rejected
    assert.equal(validateProcessFlowSnapshot({ ...emptySnap, extraField: 1 }).valid, false);
    // Invalid calendar date rejected (2026-02-30 overflows in Date.parse!)
    assert.equal(validateProcessFlowSnapshot({ ...emptySnap, generatedAt: '2026-02-30T00:00:00.000Z' }).valid, false);
    // Unavailable metric with non-null value rejected
    assert.equal(
      validateProcessFlowSnapshot({
        ...emptySnap,
        spend: {
          ...emptySnap.spend,
          confirmedUsd: { ...emptySnap.spend.confirmedUsd, value: 0 },
        },
      }).valid,
      false,
    );
    // Reported metric with missing observedAt rejected
    assert.equal(
      validateProcessFlowSnapshot({
        ...emptySnap,
        spend: {
          ...emptySnap.spend,
          confirmedUsd: {
            value: 5,
            freshness: 'reported',
            source: 'ledger',
            observedAt: null,
            ageMs: 0,
            staleAfterMs: 60000,
          },
        },
      }).valid,
      false,
    );
    // Secret key & raw secret canary detection
    const findings = scanProcessFlowForForbiddenFields({
      ok: true,
      nested: { leaseToken: 'dlease_0123456789abcdef', note: 'sk-1234567890abcdefghijklmnop' },
    });
    assert.ok(findings.length >= 2, `Expected forbidden field findings, got ${JSON.stringify(findings)}`);
  });

  // ── 2. Invalid topology, cycles, dependency != delegation, active children != active coordinator ──
  await check('invalid topology, cycles, dependency != delegation & anti-fake-liveness invariants', () => {
    const baseProj: ProjectRecord = {
      schemaVersion: 'phase47.project.v1',
      project_id: 'proj_topo',
      lobby_id: 'scope:topo',
      name: 'Topology Project',
      goal: 'Test topology rules',
      visibility: 'private',
      status: 'active',
      revision: 1,
      owner_id: 'op-1',
      root_thread_id: 'th_root',
      context_index_ref: 'project:proj_topo',
      governing_policy_ref: 'policy:default',
      selected_roster_ids: ['boss-1', 'w1', 'w2'],
      boss_agent_id: 'boss-1',
      limits: { maxActiveWorkers: 4, maxConcurrentWorktrees: 2, maxChildThreads: 12, maxChildThreadDepth: 2 },
      members: [{ principalId: 'op-1', role: 'project_manager', lobbyRoleSnapshot: 'owner', status: 'active', addedAt: TWO_MIN_AGO, addedBy: 'op-1' }],
      credential_profile_refs: [],
      created_at: TWO_MIN_AGO,
      updated_at: TWO_MIN_AGO,
    };

    const mkOp = (id: string, wid: string, tid: string, extra: Partial<ProjectOutboxRecord> = {}) =>
      ({
        operation_id: id,
        idempotency_key: `k-${id}`,
        project_id: 'proj_topo',
        lobby_id: 'scope:topo',
        task_id: `t-${id}`,
        work_unit_id: wid,
        child_thread_id: tid,
        attempt_id: `att-${id}`,
        assignment_revision: 1,
        runtime_session_id: null,
        repo_sha: null,
        dependency_digests: {},
        deliverable_kind: 'docs_text',
        assignee_agent_id: 'w1',
        reviewer_agent_id: null,
        depends_on: [],
        target_paths: [],
        acceptance_checks: ['lint'],
        requires_worktree: false,
        worktree_branch: null,
        worktree_path: null,
        status: 'active',
        continuation_boundary: 'desktop_local_stops_on_sleep',
        provider_profile: 'local',
        billing_mode: 'free_local',
        local_only: true,
        estimated_cost_usd: 0,
        blocked_by_request_id: null,
        blocked_reason: null,
        required: true,
        disposition: 'active',
        context_snapshot_digest: null,
        context_revision: null,
        evidence: null,
        seen_result_ids: [],
        last_error: null,
        created_at: TWO_MIN_AGO,
        updated_at: TWO_MIN_AGO,
        completed_at: null,
        ...extra,
      }) as Omit<ProjectOutboxRecord, 'lease_token' | 'runtime_started_by'>;

    // 2a. Dependency is NOT delegation + active child alone NEVER makes coordinator `working`
    const snap = buildProcessFlowSnapshot({
      nowMs: FIXED_NOW_MS,
      scopeId: 'scope:topo',
      projects: [
        {
          project: baseProj,
          workspaceTag: 'repo',
          privateScope: true,
          coordinatorActive: false, // NO confirmed coordinator run even though children are active!
          coordinatorObservedAt: TWO_MIN_AGO,
          canWrite: true,
          canApprove: true,
          threads: [
            { threadId: 'th_root', parentThreadId: null, title: 'Root' },
            { threadId: 'th_u1', parentThreadId: 'th_root', title: 'Unit 1' },
            { threadId: 'th_u2', parentThreadId: 'th_root', title: 'Unit 2 depends on Unit 1' },
          ],
          outbox: [
            mkOp('op1', 'u1', 'th_u1', { status: 'active' }),
            mkOp('op2', 'u2', 'th_u2', { status: 'queued', depends_on: ['u1'], blocked_reason: 'waiting_on_dependencies' }),
          ],
          requests: [],
        },
      ],
    });
    assert.equal(snap.coordinators[0]!.state, 'idle', 'Active child alone must NOT mark coordinator working');
    const u2Node = snap.nodes.find((n) => n.operationId === 'op2')!;
    assert.equal(u2Node.column, 1, 'depends_on must NEVER invent column-2 delegation parentage');
    assert.equal(u2Node.parentId, processFlowCoordinatorId('proj_topo'));

    // 2b. Thread cycle must be rejected
    assert.throws(
      () =>
        buildProcessFlowSnapshot({
          nowMs: FIXED_NOW_MS,
          scopeId: 'scope:topo',
          projects: [
            {
              project: baseProj,
              workspaceTag: 'repo',
              privateScope: true,
              canWrite: true,
              canApprove: true,
              threads: [
                { threadId: 'th_a', parentThreadId: 'th_b', title: 'Cycle A' },
                { threadId: 'th_b', parentThreadId: 'th_a', title: 'Cycle B' },
              ],
              outbox: [],
              requests: [],
            },
          ],
        }),
      (err: unknown) => err instanceof ProcessFlowError && err.code === 'TOPOLOGY_CYCLE_DETECTED',
    );

    // 2c. Conflicting parent_work_unit_id vs thread parent must be rejected
    assert.throws(
      () =>
        buildProcessFlowSnapshot({
          nowMs: FIXED_NOW_MS,
          scopeId: 'scope:topo',
          projects: [
            {
              project: baseProj,
              workspaceTag: 'repo',
              privateScope: true,
              canWrite: true,
              canApprove: true,
              threads: [
                { threadId: 'th_root', parentThreadId: null, title: 'Root' },
                { threadId: 'th_u1', parentThreadId: 'th_root', title: 'U1' },
                { threadId: 'th_u2', parentThreadId: 'th_root', title: 'U2' },
                { threadId: 'th_u3', parentThreadId: 'th_u1', title: 'U3 under U1 thread' },
              ],
              outbox: [
                mkOp('op1', 'u1', 'th_u1'),
                mkOp('op2', 'u2', 'th_u2'),
                mkOp('op3', 'u3', 'th_u3', { parent_work_unit_id: 'u2' }),
              ],
              requests: [],
            },
          ],
        }),
      (err: unknown) => err instanceof ProcessFlowError && err.code === 'PARENT_ANCESTRY_CONFLICT',
    );

    // 2d. Missing timestamp never establishes liveness (active -> fenced_or_stale) + exact expiry boundary (<, ===, >)
    const staleThreshold = 300_000;
    const atMissing = buildProcessFlowSnapshot({
      nowMs: FIXED_NOW_MS,
      scopeId: 'scope:topo',
      staleThresholdMs: staleThreshold,
      projects: [
        {
          project: baseProj,
          workspaceTag: 'repo',
          privateScope: true,
          coordinatorActive: true,
          coordinatorObservedAt: null, // missing timestamp!
          canWrite: true,
          canApprove: true,
          threads: [
            { threadId: 'th_root', parentThreadId: null, title: 'Root' },
            { threadId: 'th_u1', parentThreadId: 'th_root', title: 'U1' },
          ],
          outbox: [mkOp('op1', 'u1', 'th_u1', { updated_at: 'not-a-timestamp', created_at: 'not-a-timestamp' })],
          requests: [],
        },
      ],
    });
    assert.equal(atMissing.coordinators[0]!.state, 'fenced_or_stale');
    assert.equal(atMissing.nodes[0]!.state, 'fenced_or_stale');

    const checkBoundary = (ageMs: number) => {
      const obsIso = new Date(FIXED_NOW_MS - ageMs).toISOString();
      return buildProcessFlowSnapshot({
        nowMs: FIXED_NOW_MS,
        scopeId: 'scope:topo',
        staleThresholdMs: staleThreshold,
        projects: [
          {
            project: baseProj,
            workspaceTag: 'repo',
            privateScope: true,
            coordinatorActive: true,
            coordinatorObservedAt: obsIso,
            canWrite: true,
            canApprove: true,
            threads: [
              { threadId: 'th_root', parentThreadId: null, title: 'Root' },
              { threadId: 'th_u1', parentThreadId: 'th_root', title: 'U1' },
            ],
            outbox: [mkOp('op1', 'u1', 'th_u1', { updated_at: obsIso, created_at: obsIso })],
            requests: [],
          },
        ],
      });
    };
    assert.equal(checkBoundary(-60_000).nodes[0]!.state, 'fenced_or_stale', 'Future work cannot establish liveness');
    assert.equal(checkBoundary(-60_000).coordinators[0]!.state, 'fenced_or_stale');
    assert.equal(checkBoundary(-60_000).observedAt, null);
    assert.equal(checkBoundary(staleThreshold - 1).nodes[0]!.state, 'working', 'age < threshold must stay working');
    assert.equal(checkBoundary(staleThreshold).nodes[0]!.state, 'working', 'age === threshold must stay working');
    assert.equal(checkBoundary(staleThreshold + 1).nodes[0]!.state, 'fenced_or_stale', 'age > threshold must degrade to fenced_or_stale');
    assert.equal(checkBoundary(staleThreshold + 1).coordinators[0]!.state, 'fenced_or_stale');
  });

  // ── 3. Per-value quota freshness, legacy single-window vs multi-window, unit mismatch, decision reconciliation ──
  await check('per-value quota freshness, legacy & multi-window quotas, and decision-summary reconciliation', () => {
    const quotas: ProviderQuotaInput[] = [
      {
        provider_id: 'legacy-prov',
        label: 'Legacy Provider',
        window_label: 'Hourly',
        remaining: { value: 40, freshness: 'reported', source: 'legacy:hdr', observed_at: TWO_MIN_AGO, stale_after_ms: 600_000 },
        limit: { value: 100, freshness: 'reported', source: 'legacy:hdr', observed_at: TWO_MIN_AGO, stale_after_ms: 600_000 },
        remaining_unit: 'requests',
        limit_unit: 'requests',
        // Missing reset must NOT erase valid remaining!
        reset_at: { value: null, freshness: 'unavailable', source: 'legacy:reset', observed_at: null },
      },
      {
        provider_id: 'multi-prov',
        label: 'Multi-Window Provider',
        windows: [
          {
            window_label: '5 hours',
            remaining: { value: 25, freshness: 'reported', source: 'multi:5h', observed_at: TWO_MIN_AGO, stale_after_ms: 600_000 },
            limit: { value: 100, freshness: 'reported', source: 'multi:5h', observed_at: TWO_MIN_AGO, stale_after_ms: 600_000 },
            remaining_unit: 'tokens',
            limit_unit: 'tokens',
            reset_at: { value: ONE_HOUR_FROM_NOW, freshness: 'reported', source: 'multi:5h', observed_at: TWO_MIN_AGO, stale_after_ms: 600_000 },
          },
          {
            window_label: 'week',
            // Mismatched units (tokens vs requests) -> usedPct MUST stay unavailable!
            remaining: { value: 800, freshness: 'reported', source: 'multi:wk', observed_at: TWO_MIN_AGO, stale_after_ms: 600_000 },
            limit: { value: 1000, freshness: 'reported', source: 'multi:wk', observed_at: TWO_MIN_AGO, stale_after_ms: 600_000 },
            remaining_unit: 'tokens',
            limit_unit: 'requests',
            // Stale reset (10m old > 5m stale_after_ms) -> degrades to stale while keeping timestamp
            reset_at: { value: WEEK_FROM_NOW, freshness: 'reported', source: 'multi:wk', observed_at: TEN_MIN_AGO, stale_after_ms: 300_000 },
          },
        ],
      },
      {
        provider_id: 'bad-date-prov',
        label: 'Invalid Date Provider',
        remaining: { value: 10, freshness: 'reported', source: 'bad:hdr', observed_at: '2026-02-30T00:00:00.000Z', stale_after_ms: 600_000 },
        reset_at: { value: '2026-02-30T01:00:00.000Z', freshness: 'reported', source: 'bad:reset', observed_at: TWO_MIN_AGO },
      },
    ];

    const summary = buildCanonicalDecisionSummary({
      surface: 'desktop',
      nowMs: FIXED_NOW_MS,
      providerQuotas: quotas,
      pendingDecisions: [
        {
          decision_id: 'req-1',
          kind: 'approval',
          title: 'Perm 1',
          summary: 'First decision on op1',
          project_id: 'proj_rec',
          operation_id: 'op1',
          request_id: 'req-1',
          target_view: 'projects',
          action_label: 'Review',
          action_path: '/projects',
          requested_at: TWO_MIN_AGO,
        },
        {
          decision_id: 'req-2',
          kind: 'scope',
          title: 'Clarification 2',
          summary: 'Second decision on same op1',
          project_id: 'proj_rec',
          operation_id: 'op1',
          request_id: 'req-2',
          target_view: 'projects',
          action_label: 'Review',
          action_path: '/projects',
          requested_at: TWO_MIN_AGO,
        },
        {
          decision_id: 'req-unlinked',
          kind: 'spend',
          title: 'Standalone wallet decision',
          summary: 'Not linked to any project',
          project_id: null,
          target_view: 'approvals',
          action_label: 'Review',
          action_path: '/approvals',
          requested_at: TWO_MIN_AGO,
        },
      ],
    });

    const projRec: ProjectRecord = {
      schemaVersion: 'phase47.project.v1',
      project_id: 'proj_rec',
      lobby_id: 'scope:rec',
      name: 'Reconcile Project',
      goal: 'Reconcile overlapping decisions',
      visibility: 'private',
      status: 'active',
      revision: 1,
      owner_id: 'op-1',
      root_thread_id: 'th_root',
      context_index_ref: 'project:proj_rec',
      governing_policy_ref: 'policy:default',
      selected_roster_ids: ['boss-1', 'w1'],
      boss_agent_id: 'boss-1',
      limits: { maxActiveWorkers: 4, maxConcurrentWorktrees: 2, maxChildThreads: 12, maxChildThreadDepth: 2 },
      members: [{ principalId: 'op-1', role: 'project_manager', lobbyRoleSnapshot: 'owner', status: 'active', addedAt: TWO_MIN_AGO, addedBy: 'op-1' }],
      credential_profile_refs: [],
      created_at: TWO_MIN_AGO,
      updated_at: TWO_MIN_AGO,
    };

    const flow = buildProcessFlowSnapshot({
      nowMs: FIXED_NOW_MS,
      scopeId: 'scope:rec',
      decisionSummary: summary,
      projects: [
        {
          project: projRec,
          workspaceTag: 'rec',
          privateScope: true,
          coordinatorActive: true,
          coordinatorObservedAt: TWO_MIN_AGO,
          canWrite: true,
          canApprove: true,
          threads: [
            { threadId: 'th_root', parentThreadId: null, title: 'Root' },
            { threadId: 'th_1', parentThreadId: 'th_root', title: 'Dual blocked task' },
          ],
          outbox: [
            {
              operation_id: 'op1',
              idempotency_key: 'k1',
              project_id: 'proj_rec',
              lobby_id: 'scope:rec',
              task_id: 't1',
              work_unit_id: 'w1',
              child_thread_id: 'th_1',
              attempt_id: 'att1',
              assignment_revision: 1,
              runtime_session_id: null,
              repo_sha: null,
              dependency_digests: {},
              deliverable_kind: 'docs_text',
              assignee_agent_id: 'w1',
              reviewer_agent_id: null,
              depends_on: [],
              target_paths: [],
              acceptance_checks: ['lint'],
              requires_worktree: false,
              worktree_branch: null,
              worktree_path: null,
              status: 'blocked',
              continuation_boundary: 'desktop_local_stops_on_sleep',
              provider_profile: 'local',
              billing_mode: 'free_local',
              local_only: true,
              estimated_cost_usd: 0,
              blocked_by_request_id: 'req-1',
              blocked_reason: 'awaiting_human_approval:scope_change',
              required: true,
              disposition: 'active',
              context_snapshot_digest: null,
              context_revision: null,
              evidence: null,
              seen_result_ids: [],
              last_error: null,
              created_at: TWO_MIN_AGO,
              updated_at: TWO_MIN_AGO,
              completed_at: null,
            },
          ],
          requests: [
            { requestId: 'req-1', projectId: 'proj_rec', threadId: 'th_1', operationId: 'op1', category: 'scope_change', title: 'Perm 1', status: 'pending', createdAt: TWO_MIN_AGO },
            { requestId: 'req-2', projectId: 'proj_rec', threadId: 'th_1', operationId: 'op1', category: 'clarification', title: 'Clarification 2', status: 'pending', createdAt: TWO_MIN_AGO },
          ],
        },
      ],
    });

    assert.equal(validateProcessFlowSnapshot(flow).valid, true);
    // Legacy single-window stays 1 window, missing reset keeps valid remaining=40 & derived usedPct=60
    const legacyQ = flow.quotaBar.find((q) => q.providerId === 'legacy-prov')!;
    assert.equal(legacyQ.windows.length, 1);
    assert.equal(legacyQ.windows[0]!.remaining.value, 40);
    assert.equal(legacyQ.windows[0]!.remaining.freshness, 'reported');
    assert.equal(legacyQ.windows[0]!.usedPct.value, 60);
    assert.equal(legacyQ.windows[0]!.resetsAt.freshness, 'unavailable');
    assert.equal(legacyQ.windows[0]!.resetsAt.value, null);

    // Multi-window keeps 2 distinct windows; mismatched units keep usedPct unavailable; stale reset degrades cleanly
    const multiQ = flow.quotaBar.find((q) => q.providerId === 'multi-prov')!;
    assert.equal(multiQ.windows.length, 2);
    assert.equal(multiQ.windows[0]!.usedPct.value, 75);
    assert.equal(multiQ.windows[0]!.resetsAt.freshness, 'reported');
    assert.equal(multiQ.windows[1]!.usedPct.freshness, 'unavailable');
    assert.equal(multiQ.windows[1]!.usedPct.value, null);
    assert.equal(multiQ.windows[1]!.resetsAt.freshness, 'stale');
    assert.equal(multiQ.windows[1]!.resetsAt.value, WEEK_FROM_NOW);

    const expired = buildProcessFlowSnapshot({
      nowMs: FIXED_NOW_MS, scopeId: 'expired-quota', projects: [], operatorCanViewMetrics: true,
      providerQuotas: [{ provider_id: 'expired', label: 'Expired',
        remaining: { value: 1, freshness: 'reported', observed_at: ONE_HOUR_FROM_NOW, source: 'clock' },
        reset_at: { value: TWO_MIN_AGO, freshness: 'reported', observed_at: TWO_MIN_AGO, source: 'clock' },
      }],
    }).quotaBar[0]!.windows[0]!;
    assert.equal(expired.remaining.freshness, 'unavailable');
    assert.equal(expired.resetsAt.freshness, 'stale');

    // Invalid calendar date degrades to unavailable
    const badQ = flow.quotaBar.find((q) => q.providerId === 'bad-date-prov')!;
    assert.equal(badQ.windows[0]!.remaining.freshness, 'unavailable');
    assert.equal(badQ.windows[0]!.resetsAt.freshness, 'unavailable');

    // Decision reconciliation: 1 waiting node, 2 matched decision items on that node, 1 unlinked decision preserved!
    const rec = reconcileProcessFlowWithDecisionSummary(flow, summary);
    assert.equal(rec.reconciled, true);
    assert.equal(rec.waitingNodeCount, 1);
    assert.equal(rec.scopedDecisionItemCount, 2);
    assert.deepEqual(rec.multiDecisionNodeIds, [processFlowNodeId('proj_rec', 'op1')]);
    assert.deepEqual(rec.unlinkedDecisionIds, ['req-unlinked']);
  });

  // ── 4. Desktop Real Route Stack: Anchor A, Security Gates, Receipt Approval, Mark Seen, Restart & Concurrency ──
  await check('Desktop real route stack: Anchor A (12/10, 2/2/5/3/0), C1 variant, A1 receipt approval, Mark seen & security gates', async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), 'aos-p56-desktop-'));
    const wsDir = join(tmpBase, 'workspace');
    const privateDataDir = join(tmpBase, 'private-user-data');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(privateDataDir, { recursive: true });

    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const storeFile = join(privateDataDir, 'desktop-projects.json');
    const threadsFile = join(privateDataDir, 'workbench-threads.json');
    const seenFile = join(privateDataDir, 'process-flow-seen.json');

    const projectStore = new DesktopProjectStore({ stateFile: storeFile });
    const threadManager = new ThreadWorkbenchManager({ stateFile: threadsFile });
    const publisher = new WorkbenchPublicationCoordinator(privateDataDir, { getTrustedSignerKeys: () => [pubPem] });
    const seenStore = new ProcessFlowSeenStore({
      stateFile: seenFile,
      forbiddenCheckoutDirs: [wsDir],
      nowMs: () => FIXED_NOW_MS,
    });
    const operator = new OperatorAuthority();
    const pairCode = operator.issuePairingCode().code;

    const desktopNowMs = () => Date.now();
    const desktopObsIso = () => new Date(Date.now() - 30_000).toISOString();
    let currentSurface: 'local' | 'hosted' = 'local';
    let currentOperatorId = 'desktop-owner';
    let streamDisconnected = false;

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/pair' && req.method === 'POST') {
        const secret = operator.pairWithCode(pairCode);
        sendJson(res, { secret }, 200);
        return;
      }
      const ctx: PanelRouteContext = {
        req,
        res,
        url,
        path: url.pathname,
        method: req.method ?? 'GET',
        parseBody,
        sendJson,
        broadcastWs: () => {},
        isAllowedLocalMutation: (r) => {
          const host = String(r.headers.host ?? '');
          const origin = String(r.headers.origin ?? '');
          if (!/^127\.0\.0\.1:\d+$/.test(host)) return false;
          if (origin && origin !== `http://${host}`) return false;
          return true;
        },
        matchRoute,
      };
      const handled = await handleWorkbenchRoutes(ctx, {
        manager: threadManager,
        publisher,
        projectStore,
        processFlowSeenStore: seenStore,
        getSurface: () => currentSurface,
        getActiveWorkspaceDir: () => wsDir,
        operator,
        getOperatorIdentity: () => currentOperatorId,
        getDecisionSpendAndQuotas: () => ({ providerQuotas: [{ provider_id: 'personal-only', label: 'Private quota' }] }),
        getTrustedSignerKeys: () => [pubPem],
        nowMs: desktopNowMs,
        getProcessFlowStreamState: () => ({
          freshness: streamDisconnected ? 'offline' : 'live',
          disconnected: streamDisconnected,
          observedAt: desktopObsIso(),
          staleThresholdMs: 300_000,
        }),
        getProcessFlowCoordinatorObservation: () => ({
          active: true,
          observedAt: desktopObsIso(),
          startedAt: desktopObsIso(),
          modelLabel: 'gemini-4-neon',
          effortLabel: 'high',
        }),
      });
      if (!handled) sendJson(res, { error: 'not found' }, 404);
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const pairRes = await fetch(`${baseUrl}/pair`, { method: 'POST' });
      const { secret: opSecret } = (await pairRes.json()) as { secret: string };
      const authHeaders = {
        [OPERATOR_SESSION_HEADER]: opSecret,
        origin: baseUrl,
        'content-type': 'application/json',
      };

      // Seed Anchor A on real DesktopProjectStore
      const pA = projectStore.createProject(
        {
          workspaceDir: wsDir,
          name: 'Desktop Alpha',
          goal: 'Anchor A project 1',
          ownerId: 'desktop-owner',
          visibility: 'private',
          selectedRosterIds: ['boss-a', 'w1', 'w2', 'rev-1'],
          bossAgentId: 'boss-a',
          limits: { maxActiveWorkers: 12, maxConcurrentWorktrees: 4, maxChildThreads: 24, maxChildThreadDepth: 2 },
        },
        threadManager,
      ).project;
      projectStore.upsertMember(wsDir, pA.project_id, { principalId: 'desktop-peer', role: 'viewer', actorId: 'desktop-owner', expectedRevision: pA.revision });

      const pB = projectStore.createProject(
        {
          workspaceDir: wsDir,
          name: 'Desktop Beta',
          goal: 'Anchor A project 2',
          ownerId: 'desktop-owner',
          visibility: 'private',
          selectedRosterIds: ['boss-b', 'w1', 'w2', 'rev-1'],
          bossAgentId: 'boss-b',
          limits: { maxActiveWorkers: 12, maxConcurrentWorktrees: 4, maxChildThreads: 24, maxChildThreadDepth: 2 },
        },
        threadManager,
      ).project;

      const a1 = projectStore.dispatchWorkUnit(wsDir, pA.project_id, threadManager, {
        actorId: 'desktop-owner',
        idempotencyKey: 'd-a1',
        node: { work_unit_id: 'a1', title: 'A1 Scoped Permission', description: 'Needs approval', deliverable_kind: 'docs_text', assignee_agent_id: 'w1', reviewer_agent_id: 'rev-1', depends_on: [], acceptance_checks: ['ok'], requires_human_approval: true, approval_category: 'scope_change', local_only: true, billing_mode: 'free_local' },
      });
      const a2 = projectStore.dispatchWorkUnit(wsDir, pA.project_id, threadManager, {
        actorId: 'desktop-owner',
        idempotencyKey: 'd-a2',
        node: { work_unit_id: 'a2', title: 'A2 Completed Result', description: 'Awaiting review', deliverable_kind: 'docs_text', assignee_agent_id: 'w1', reviewer_agent_id: 'rev-1', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      projectStore.reportOutboxResult(wsDir, pA.project_id, threadManager, {
        operationId: a2.outbox.operation_id,
        expectedAssignmentRevision: a2.outbox.assignment_revision,
        leaseToken: a2.outbox.lease_token,
        actorAgentId: 'w1',
        status: 'in_review',
        resultId: 'd-a2-r1',
        summary: 'A2 complete',
        outputDigest: 'sha256:da2-v1',
      });
      const a3 = projectStore.dispatchWorkUnit(wsDir, pA.project_id, threadManager, {
        actorId: 'desktop-owner',
        idempotencyKey: 'd-a3',
        node: { work_unit_id: 'a3', title: 'A3 Active Parent', description: 'Parent of C1..C3', deliverable_kind: 'docs_text', assignee_agent_id: 'w2', reviewer_agent_id: 'rev-1', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      projectStore.dispatchWorkUnit(wsDir, pA.project_id, threadManager, {
        actorId: 'desktop-owner',
        idempotencyKey: 'd-a4',
        node: { work_unit_id: 'a4', title: 'A4 Active Work', description: 'Active sibling', deliverable_kind: 'docs_text', assignee_agent_id: 'w2', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      const c1 = projectStore.dispatchWorkUnit(wsDir, pA.project_id, threadManager, {
        actorId: 'desktop-owner',
        idempotencyKey: 'd-c1',
        node: { work_unit_id: 'c1', parent_work_unit_id: 'a3', title: 'C1 Queued', description: 'Child 1', deliverable_kind: 'docs_text', assignee_agent_id: 'w1', depends_on: ['a3'], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      projectStore.dispatchWorkUnit(wsDir, pA.project_id, threadManager, {
        actorId: 'desktop-owner',
        idempotencyKey: 'd-c2',
        node: { work_unit_id: 'c2', parent_work_unit_id: 'a3', title: 'C2 Queued', description: 'Child 2', deliverable_kind: 'docs_text', assignee_agent_id: 'w2', depends_on: ['a3'], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      const c3 = projectStore.dispatchWorkUnit(wsDir, pA.project_id, threadManager, {
        actorId: 'desktop-owner',
        idempotencyKey: 'd-c3',
        node: { work_unit_id: 'c3', parent_work_unit_id: 'a3', title: 'C3 Reviewed', description: 'Independent review', deliverable_kind: 'review', assignee_agent_id: 'w1', reviewer_agent_id: 'rev-1', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      projectStore.reportOutboxResult(wsDir, pA.project_id, threadManager, {
        operationId: c3.outbox.operation_id,
        expectedAssignmentRevision: c3.outbox.assignment_revision,
        leaseToken: c3.outbox.lease_token,
        actorAgentId: 'w1',
        status: 'in_review',
        resultId: 'd-c3-r1',
        summary: 'Review submitted',
        outputDigest: 'sha256:dc3-v1',
      });
      const c3Board = (projectStore.getProjectBoard(wsDir, pA.project_id, threadManager).outbox as any[]).find((o) => o.operation_id === c3.outbox.operation_id);
      projectStore.reportOutboxResult(wsDir, pA.project_id, threadManager, {
        operationId: c3.outbox.operation_id,
        expectedAssignmentRevision: c3Board.assignment_revision,
        leaseToken: c3.outbox.lease_token,
        actorAgentId: 'rev-1',
        status: 'completed',
        resultId: 'd-c3-r2',
        summary: 'Approved verdict',
        outputDigest: 'sha256:dc3-v1',
        reviewVerdict: 'approved',
      });

      const b1 = projectStore.dispatchWorkUnit(wsDir, pB.project_id, threadManager, {
        actorId: 'desktop-owner',
        idempotencyKey: 'd-b1',
        node: { work_unit_id: 'b1', title: 'B1 Clarification', description: 'Needs answer', deliverable_kind: 'docs_text', assignee_agent_id: 'w1', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      projectStore.createRequest(wsDir, pB.project_id, threadManager, {
        agentId: 'w1',
        category: 'clarification',
        title: 'Need clarification on B1',
        description: 'Pick option A or B',
        threadId: b1.childThread.threadId,
        taskId: b1.outbox.task_id,
        operationId: b1.outbox.operation_id,
      });
      const b2 = projectStore.dispatchWorkUnit(wsDir, pB.project_id, threadManager, {
        actorId: 'desktop-owner',
        idempotencyKey: 'd-b2',
        node: { work_unit_id: 'b2', title: 'B2 Completed', description: 'Done to review', deliverable_kind: 'docs_text', assignee_agent_id: 'w1', reviewer_agent_id: 'rev-1', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });
      projectStore.reportOutboxResult(wsDir, pB.project_id, threadManager, {
        operationId: b2.outbox.operation_id,
        expectedAssignmentRevision: b2.outbox.assignment_revision,
        leaseToken: b2.outbox.lease_token,
        actorAgentId: 'w1',
        status: 'in_review',
        resultId: 'd-b2-r1',
        summary: 'B2 complete',
        outputDigest: 'sha256:db2-v1',
      });
      projectStore.dispatchWorkUnit(wsDir, pB.project_id, threadManager, {
        actorId: 'desktop-owner',
        idempotencyKey: 'd-b3',
        node: { work_unit_id: 'b3', title: 'B3 Active', description: 'Active B work', deliverable_kind: 'docs_text', assignee_agent_id: 'w2', depends_on: [], acceptance_checks: ['ok'], local_only: true, billing_mode: 'free_local' },
      });

      // Security gates: unpaired operator refused on GET & POST; cross-workspace refused; hosted denied; spoofed query refused
      const unauthGet = await fetch(`${baseUrl}/api/workbench/process-flow`);
      assert.equal(unauthGet.status, 403, 'Unpaired GET must be refused');
      assert.equal(unauthGet.headers.get('cache-control'), 'no-store');

      const badWs = await fetch(`${baseUrl}/api/workbench/process-flow?workspaceDir=${encodeURIComponent(join(tmpBase, 'other-ws'))}`, { headers: authHeaders });
      assert.equal(badWs.status, 403);

      const spoofedQuery = await fetch(`${baseUrl}/api/workbench/process-flow?operatorId=other`, { headers: authHeaders });
      assert.equal(spoofedQuery.status, 400);

      currentSurface = 'hosted';
      const hostedBlocked = await fetch(`${baseUrl}/api/workbench/process-flow`, { headers: authHeaders });
      assert.equal(hostedBlocked.status, 403);
      currentSurface = 'local';

      // Initial Anchor A GET
      const getRes = await fetch(`${baseUrl}/api/workbench/process-flow`, { headers: authHeaders });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get('cache-control'), 'no-store');
      const snap = (await getRes.json()) as ProcessFlowSnapshot;
      assert.equal(validateProcessFlowSnapshot(snap).valid, true, JSON.stringify(validateProcessFlowSnapshot(snap).errors));
      assert.equal(snap.coordinators.length, 2);
      assert.equal(snap.nodes.length, 10);
      assert.equal(snap.edges.length, 10);
      assert.deepEqual(snap.summary, { waitingForYou: 2, toReview: 2, working: 5, idle: 3, fencedOrStale: 0 });

      const a3Node = snap.nodes.find((n) => n.operationId === a3.outbox.operation_id)!;
      assert.equal(a3Node.childCluster?.count, 3);
      assert.equal(a3Node.childCluster?.state, 'idle');

      // Mark A2 seen (personal marker), verify idempotency, totals unchanged, second operator isolation, restart persistence
      const a2Node = snap.nodes.find((n) => n.operationId === a2.outbox.operation_id)!;
      assert.equal(a2Node.seenByOperator, false);

      // Extra/spoofed field rejected
      const extraFieldRes = await fetch(`${baseUrl}/api/workbench/process-flow/nodes/${encodeURIComponent(a2Node.id)}/seen`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ revisionDigest: a2Node.revisionDigest, operatorId: 'spoof' }),
      });
      assert.equal(extraFieldRes.status, 400);

      // Malformed JSON rejected
      const badJsonRes = await fetch(`${baseUrl}/api/workbench/process-flow/nodes/${encodeURIComponent(a2Node.id)}/seen`, {
        method: 'POST',
        headers: authHeaders,
        body: '{invalid-json',
      });
      assert.equal(badJsonRes.status, 400);

      // Stale revisionDigest rejected with 409 without mutating
      const staleRes = await fetch(`${baseUrl}/api/workbench/process-flow/nodes/${encodeURIComponent(a2Node.id)}/seen`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ revisionDigest: 'stale-digest-000' }),
      });
      assert.equal(staleRes.status, 409);

      // Non-approval invariant: waiting_for_user node A1 refuses Mark seen (400 MARK_SEEN_DONE_NODES_ONLY)
      const a1Node = snap.nodes.find((n) => n.operationId === a1.outbox.operation_id)!;
      const nonDoneRes = await fetch(`${baseUrl}/api/workbench/process-flow/nodes/${encodeURIComponent(a1Node.id)}/seen`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ revisionDigest: a1Node.revisionDigest }),
      });
      assert.equal(nonDoneRes.status, 400);
      assert.equal(((await nonDoneRes.json()) as any).code, 'MARK_SEEN_DONE_NODES_ONLY');

      // Valid Mark seen on A2
      const seenRes1 = await fetch(`${baseUrl}/api/workbench/process-flow/nodes/${encodeURIComponent(a2Node.id)}/seen`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ revisionDigest: a2Node.revisionDigest }),
      });
      assert.equal(seenRes1.status, 200);
      const seenBody1 = (await seenRes1.json()) as { nodeId: string; revisionDigest: string; seenAt: string };
      assert.equal(seenBody1.nodeId, a2Node.id);

      // Repeat returns identical marker idempotently
      const seenRes2 = await fetch(`${baseUrl}/api/workbench/process-flow/nodes/${encodeURIComponent(a2Node.id)}/seen`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ revisionDigest: a2Node.revisionDigest }),
      });
      assert.equal(seenRes2.status, 200);
      assert.deepEqual(await seenRes2.json(), seenBody1);

      // Re-fetch shows seenByOperator === true AND totals still 2/2/5/3/0
      const afterSeen = (await (await fetch(`${baseUrl}/api/workbench/process-flow`, { headers: authHeaders })).json()) as ProcessFlowSnapshot;
      assert.equal(afterSeen.nodes.find((n) => n.id === a2Node.id)!.seenByOperator, true);
      assert.deepEqual(afterSeen.summary, { waitingForYou: 2, toReview: 2, working: 5, idle: 3, fencedOrStale: 0 });

      // Second operator (desktop-peer, viewer on pA only) does NOT see desktop-owner's seen marker AND does NOT see pB!
      currentOperatorId = 'desktop-peer';
      const peerSnap = (await (await fetch(`${baseUrl}/api/workbench/process-flow`, { headers: authHeaders })).json()) as ProcessFlowSnapshot;
      assert.equal(peerSnap.quotaBar.length, 0, 'Workspace account quotas are not shared with project peers');
      const peerDecision = await fetch(`${baseUrl}/api/workbench/projects/${pA.project_id}/requests/${a1.blockingRequest!.request_id}/triage`, {
        method: 'POST', headers: authHeaders, body: JSON.stringify({ decision: 'deferred' }),
      });
      assert.equal(peerDecision.status, 403, 'Viewer cannot change a request via direct triage');
      assert.equal(peerSnap.coordinators.length, 1, 'Peer must only see authorized project pA');
      assert.equal(peerSnap.nodes.find((n) => n.id === a2Node.id)!.seenByOperator, false, 'Operator seen markers must be isolated');
      currentOperatorId = 'desktop-owner';

      // Restart persistence: fresh ProcessFlowSeenStore reads persisted marker from disk
      const reopenedSeenStore = new ProcessFlowSeenStore({ stateFile: seenFile, forbiddenCheckoutDirs: [wsDir] });
      const reopenedMarkers = reopenedSeenStore.listMarkers(pA.lobby_id, 'desktop-owner');
      assert.equal(reopenedMarkers.some((m) => m.nodeId === a2Node.id && m.revisionDigest === a2Node.revisionDigest), true);

      // Same nodeId in two different projects isolated in store
      reopenedSeenStore.upsertMarker({ scopeId: pA.lobby_id, projectId: pA.project_id, operatorId: 'desktop-owner', nodeId: 'shared_node_id', revisionDigest: 'revA' });
      reopenedSeenStore.upsertMarker({ scopeId: pA.lobby_id, projectId: pB.project_id, operatorId: 'desktop-owner', nodeId: 'shared_node_id', revisionDigest: 'revB' });
      assert.equal(reopenedSeenStore.listMarkers(pA.lobby_id, 'desktop-owner', pA.project_id).find((m) => m.nodeId === 'shared_node_id')?.revisionDigest, 'revA');
      assert.equal(reopenedSeenStore.listMarkers(pA.lobby_id, 'desktop-owner', pB.project_id).find((m) => m.nodeId === 'shared_node_id')?.revisionDigest, 'revB');

      // Concurrent writes serialize cleanly via lockfile
      await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          Promise.resolve().then(() =>
            reopenedSeenStore.upsertMarker({
              scopeId: 'concurrent-scope',
              projectId: 'proj-c',
              operatorId: 'op-c',
              nodeId: `n-${idx}`,
              revisionDigest: `rev-${idx}`,
            }),
          ),
        ),
      );
      assert.equal(reopenedSeenStore.listMarkers('concurrent-scope', 'op-c').length, 8);

      // Auto-invalidation: changing A2's output_digest resets seenByOperator -> false!
      const a2Fresh = (projectStore.getProjectBoard(wsDir, pA.project_id, threadManager).outbox as any[]).find((o) => o.operation_id === a2.outbox.operation_id);
      projectStore.reportOutboxResult(wsDir, pA.project_id, threadManager, {
        operationId: a2.outbox.operation_id,
        expectedAssignmentRevision: a2Fresh.assignment_revision,
        leaseToken: a2.outbox.lease_token,
        actorAgentId: 'w1',
        status: 'in_review',
        resultId: 'd-a2-r2',
        summary: 'A2 updated deliverable v2',
        outputDigest: 'sha256:da2-v2',
      });
      const afterDigestBump = (await (await fetch(`${baseUrl}/api/workbench/process-flow`, { headers: authHeaders })).json()) as ProcessFlowSnapshot;
      const a2AfterBump = afterDigestBump.nodes.find((n) => n.id === a2Node.id)!;
      assert.notEqual(a2AfterBump.revisionDigest, a2Node.revisionDigest);
      assert.equal(a2AfterBump.seenByOperator, false, 'seenByOperator must reset automatically when output_digest changes');

      // Stream disconnect degrades active nodes/coordinators to fenced_or_stale, preserves observedAt, disables mutations
      streamDisconnected = true;
      const offlineSnap = (await (await fetch(`${baseUrl}/api/workbench/process-flow`, { headers: authHeaders })).json()) as ProcessFlowSnapshot;
      assert.equal(offlineSnap.streamFreshness, 'offline');
      assert.ok(offlineSnap.observedAt !== null, 'observedAt must be preserved on stream disconnect');
      assert.ok(offlineSnap.summary.fencedOrStale >= 5);
      for (const n of offlineSnap.nodes) {
        assert.equal(n.quickActions.includes('mark_seen'), false);
        assert.equal(n.quickActions.includes('review_and_approve'), false);
        assert.equal(n.quickActions.includes('answer'), false);
      }
      const offlineMark = await fetch(`${baseUrl}/api/workbench/process-flow/nodes/${encodeURIComponent(a2AfterBump.id)}/seen`, {
        method: 'POST', headers: authHeaders, body: JSON.stringify({ revisionDigest: a2AfterBump.revisionDigest }),
      });
      assert.equal(offlineMark.status, 409, 'No personal marker can be written while disconnected');
      streamDisconnected = false;

      // Approve A1 with valid signed Ed25519 DecisionReceipt through real Desktop route -> 1/2/6/3/0!
      const a1Req = a1.blockingRequest!;
      const receipt = makeEd25519Receipt({
        privateKeyPem: privPem,
        publicKeyPem: pubPem,
        signerId: 'desktop-signer-1',
        decidedBy: 'desktop-owner',
        lobbyId: pA.lobby_id,
        requestId: a1Req.request_id,
        agentId: a1Req.agent_id,
        termsDigest: a1Req.terms_digest,
        decidedAt: new Date().toISOString(),
      });
      const triageRes = await fetch(
        `${baseUrl}/api/workbench/projects/${encodeURIComponent(pA.project_id)}/requests/${encodeURIComponent(a1Req.request_id)}/triage`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ decision: 'approved', decision_receipt: receipt }),
        },
      );
      assert.equal(triageRes.status, 200, `A1 triage failed: ${await triageRes.clone().text()}`);
      const afterApprove = (await (await fetch(`${baseUrl}/api/workbench/process-flow`, { headers: authHeaders })).json()) as ProcessFlowSnapshot;
      assert.deepEqual(afterApprove.summary, { waitingForYou: 1, toReview: 2, working: 6, idle: 3, fencedOrStale: 0 });

      // Variant: add pending clarification on collapsed C1 -> waitingForYou increments to 2 (or 3 from baseline) & A3 cluster state becomes waiting_for_user!
      const c1ReqRes = await fetch(`${baseUrl}/api/workbench/projects/${encodeURIComponent(pA.project_id)}/requests`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          agent_id: 'w1',
          category: 'clarification',
          title: 'Clarify C1 schema',
          thread_id: c1.childThread.threadId,
          task_id: c1.outbox.task_id,
          operation_id: c1.outbox.operation_id,
        }),
      });
      assert.equal(c1ReqRes.status, 201);
      const afterC1Q = (await (await fetch(`${baseUrl}/api/workbench/process-flow`, { headers: authHeaders })).json()) as ProcessFlowSnapshot;
      assert.deepEqual(afterC1Q.summary, { waitingForYou: 2, toReview: 2, working: 6, idle: 2, fencedOrStale: 0 });
      assert.equal(afterC1Q.nodes.find((n) => n.operationId === a3.outbox.operation_id)!.childCluster?.state, 'waiting_for_user');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  // ── 5. Hosted Real Route Stack: Anchor A, Anchor B (6-Role × Private-Thread ACL Matrix & Exact Data Invariance), SQLite v3 & v4 Restart ──
  await check('Hosted real route stack (SQLite WAL v3 & v4): Anchor A, Anchor B 6-role ACL matrix, hidden-subtree invariance & restart', async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), 'aos-p56-hosted-'));
    const cleanDbPath = join(tmpBase, 'clean.sqlite');
    const extendedDbPath = join(tmpBase, 'extended.sqlite');

    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const prevTrusted = process.env.AGENT_OS_LOBBY_TRUSTED_SIGNERS;
    process.env.AGENT_OS_LOBBY_TRUSTED_SIGNERS = pubPem;

    const ownerDid = 'did:ccd:p56:owner';
    const memberDid = 'did:ccd:p56:member';
    const nonProjMemberDid = 'did:ccd:p56:nonproj';
    const viewerDid = 'did:ccd:p56:viewer';
    const guestDid = 'did:ccd:p56:guest';
    const invitedDid = 'did:ccd:p56:invited';
    const revokedDid = 'did:ccd:p56:revoked';
    const expiredDid = 'did:ccd:p56:expired';
    const lobbyId = 'lobby_p56_anchor';
    const publicLobbyId = 'lobby_p56_public';
    const canary = 'CANARY_PRIVATE_5601';

    const cleanStore = new SqliteLobbyStore(cleanDbPath);
    const extendedStore = new SqliteLobbyStore(extendedDbPath);
    assert.equal(cleanStore.getStoredSchemaVersion(), 3, 'Native Hosted SQLite must initialize at v3');

    // Upgrade extendedStore schema_version to v4 to verify compatibility with BOTH native v3 and upgraded v4 stores!
    (extendedStore as any).db
      .prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)')
      .run('schema_version', '4', TWO_MIN_AGO);
    extendedStore.close();
    const extendedStoreV4 = new SqliteLobbyStore(extendedDbPath);
    assert.equal(extendedStoreV4.getStoredSchemaVersion(), 4, 'Upgraded v4 SQLite store must reopen cleanly');

    const seededClean = await seedHostedAnchorA(cleanStore, lobbyId, ownerDid, memberDid, {
      includeHiddenSubtree: false,
      viewerDid,
    });
    const seededExt = await seedHostedAnchorA(extendedStoreV4, lobbyId, ownerDid, memberDid, {
      includeHiddenSubtree: true,
      hiddenCanary: canary,
      viewerDid,
    });

    // Seed additional roles in extendedStoreV4
    await extendedStoreV4.addMember({ id: 'm_nonproj', lobby_id: lobbyId, identity_ref: nonProjMemberDid, role: 'contributor', status: 'active' });
    await extendedStoreV4.addMember({ id: 'm_viewer', lobby_id: lobbyId, identity_ref: viewerDid, role: 'contributor', status: 'active' });
    await extendedStoreV4.addMember({ id: 'm_guest', lobby_id: lobbyId, identity_ref: guestDid, role: 'viewer', status: 'active' });
    await extendedStoreV4.addMember({ id: 'm_invited', lobby_id: lobbyId, identity_ref: invitedDid, role: 'contributor', status: 'invited' });
    await extendedStoreV4.addMember({ id: 'm_revoked', lobby_id: lobbyId, identity_ref: revokedDid, role: 'contributor', status: 'revoked' });
    await extendedStoreV4.addMember({ id: 'm_expired', lobby_id: lobbyId, identity_ref: expiredDid, role: 'contributor', status: 'active', expires_at: new Date(Date.now() - 600_000).toISOString() });

    // Seed public lobby in extendedStoreV4 to test Visitor / Guest / Invited in public lobby
    await extendedStoreV4.createLobby({
      lobby_id: publicLobbyId,
      name: 'Public Lobby',
      visibility: 'public',
      status: 'active',
      org_id: 'org-p56',
      created_at: TWO_MIN_AGO,
      updated_at: TWO_MIN_AGO,
    } as any);
    await extendedStoreV4.addMember({ id: 'm_pub_inv', lobby_id: publicLobbyId, identity_ref: invitedDid, role: 'contributor', status: 'invited' });

    const sharedOpts = (includePrivateQuota: boolean) => ({
      port: 0,
      processFlowNowMs: () => FIXED_NOW_MS,
      processFlowStaleThresholdMs: 300_000,
      getProcessFlowCoordinatorObservation: () => ({
        active: true,
        observedAt: TWO_MIN_AGO,
        startedAt: TWO_MIN_AGO,
        modelLabel: 'claude-sonnet-4-6',
        effortLabel: 'medium',
      }),
      getProcessFlowProviderQuotas: () => {
        const list = [
          {
            provider_id: 'shared-anthropic',
            label: 'Anthropic Shared',
            window_label: '5 hours',
            remaining: { value: 60, freshness: 'reported' as const, source: 'anthropic:5h', observed_at: TWO_MIN_AGO, stale_after_ms: 600_000 },
            limit: { value: 100, freshness: 'reported' as const, source: 'anthropic:5h', observed_at: TWO_MIN_AGO, stale_after_ms: 600_000 },
            reset_at: { value: ONE_HOUR_FROM_NOW, freshness: 'reported' as const, source: 'anthropic:5h', observed_at: TWO_MIN_AGO, stale_after_ms: 600_000 },
          },
        ];
        if (includePrivateQuota) {
          list.push({
            provider_id: 'private-owner-key',
            label: `Owner Private ${canary}`,
            ownerPrincipalId: ownerDid,
            window_label: '5 hours',
            remaining: { value: 99, freshness: 'reported' as const, source: 'private:5h', observed_at: TWO_MIN_AGO, stale_after_ms: 600_000 },
            limit: { value: 100, freshness: 'reported' as const, source: 'private:5h', observed_at: TWO_MIN_AGO, stale_after_ms: 600_000 },
            reset_at: { value: ONE_HOUR_FROM_NOW, freshness: 'reported' as const, source: 'private:5h', observed_at: TWO_MIN_AGO, stale_after_ms: 600_000 },
          } as any);
        }
        return list;
      },
    });

    const cleanSrv = await startLobbyServer({ store: cleanStore, ...sharedOpts(false) });
    const extSrv = await startLobbyServer({ store: extendedStoreV4, ...sharedOpts(true) });

    try {
      const cleanUrl = `http://127.0.0.1:${cleanSrv.port}`;
      const extUrl = `http://127.0.0.1:${extSrv.port}`;

      const tok = (did: string, lid = lobbyId) => ({
        authorization: `Bearer ${issueSessionToken(did, lid)}`,
        'content-type': 'application/json',
      });

      // 5a. Anchor B Exact Hidden-Subtree Data Invariance: memberDid (even as project_manager on proj_a!)
      // sees IDENTICAL visible graph, totals, hints, freshness, and quotas between extended store and clean store!
      const cleanMemberRes = await fetch(`${cleanUrl}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow`, { headers: tok(memberDid) });
      const extMemberRes = await fetch(`${extUrl}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow`, { headers: tok(memberDid) });
      assert.equal(cleanMemberRes.status, 200);
      assert.equal(extMemberRes.status, 200);
      assert.equal(extMemberRes.headers.get('cache-control'), 'no-store');
      const cleanSnap = (await cleanMemberRes.json()) as ProcessFlowSnapshot;
      const extSnap = (await extMemberRes.json()) as ProcessFlowSnapshot;

      assert.equal(validateProcessFlowSnapshot(cleanSnap).valid, true);
      assert.equal(validateProcessFlowSnapshot(extSnap).valid, true);
      // Compare exact totals, coordinators, quotaBar, spend, freshness, and structure!
      assert.deepEqual(extSnap.summary, { waitingForYou: 2, toReview: 2, working: 5, idle: 3, fencedOrStale: 0 });
      assert.deepEqual(extSnap.summary, cleanSnap.summary);
      assert.equal(extSnap.coordinators.length, 2);
      assert.equal(extSnap.nodes.length, 10);
      assert.equal(extSnap.edges.length, 10);
      assert.deepEqual(extSnap.quotaBar, cleanSnap.quotaBar, 'Private owner quota must NEVER appear for member');
      assert.equal(extSnap.spend.confirmedUsd.value, cleanSnap.spend.confirmedUsd.value, 'Hidden subtree must NEVER alter confirmed spend');
      assert.equal(extSnap.spend.reservedUsd.value, cleanSnap.spend.reservedUsd.value, 'Hidden subtree must NEVER alter reserved spend');
      assert.equal(extSnap.streamFreshness, cleanSnap.streamFreshness);
      assert.equal(JSON.stringify(extSnap).includes(canary), false, 'Zero canary leakage allowed anywhere in payload');

      // 5b. Full 6-role matrix on private & public lobbies
      assert.equal((await fetch(`${extUrl}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow`)).status, 401, 'Visitor denied in private lobby');
      assert.equal((await fetch(`${extUrl}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow`, { headers: tok(guestDid) })).status, 403, 'Guest denied in private lobby');
      assert.equal((await fetch(`${extUrl}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow`, { headers: tok(invitedDid) })).status, 403, 'Invited denied in private lobby');
      assert.equal((await fetch(`${extUrl}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow`, { headers: tok(revokedDid) })).status, 403, 'Revoked denied');
      assert.equal((await fetch(`${extUrl}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow`, { headers: tok(expiredDid) })).status, 403, 'Expired denied');

      // Public lobby: Visitor & Invited get valid empty operational snapshot (zero metrics, zero work, zero actions)
      const pubVisRes = await fetch(`${extUrl}/api/v1/agent-lobby/lobbies/${publicLobbyId}/process-flow`);
      assert.equal(pubVisRes.status, 200);
      const pubVisSnap = (await pubVisRes.json()) as ProcessFlowSnapshot;
      assert.equal(validateProcessFlowSnapshot(pubVisSnap).valid, true);
      assert.deepEqual(pubVisSnap.summary, { waitingForYou: 0, toReview: 0, working: 0, idle: 0, fencedOrStale: 0 });
      assert.equal(pubVisSnap.quotaBar.length, 0);
      assert.equal(pubVisSnap.spend.confirmedUsd.freshness, 'unavailable');

      const pubInvRes = await fetch(`${extUrl}/api/v1/agent-lobby/lobbies/${publicLobbyId}/process-flow`, { headers: tok(invitedDid, publicLobbyId) });
      assert.equal(pubInvRes.status, 200);
      assert.equal(((await pubInvRes.json()) as ProcessFlowSnapshot).nodes.length, 0);

      // Non-project member sees 0 private projects/nodes/metrics
      const nonProjSnap = (await (await fetch(`${extUrl}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow`, { headers: tok(nonProjMemberDid) })).json()) as ProcessFlowSnapshot;
      assert.deepEqual(nonProjSnap.summary, { waitingForYou: 0, toReview: 0, working: 0, idle: 0, fencedOrStale: 0 });
      assert.equal(nonProjSnap.quotaBar.length, 0);
      assert.equal(nonProjSnap.spend.confirmedUsd.freshness, 'unavailable');

      // Viewer on proj_a sees proj_a only, no restricted approve/answer quickActions on A1 (idle 'waiting on permission'), can mark personal seen on A2
      const viewerSnap = (await (await fetch(`${extUrl}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow`, { headers: tok(viewerDid) })).json()) as ProcessFlowSnapshot;
      assert.equal(viewerSnap.coordinators.length, 1);
      const viewerA1 = viewerSnap.nodes.find((n) => n.operationId === seededExt.a1.outbox.operation_id)!;
      assert.equal(viewerA1.quickActions.includes('review_and_approve'), false);
      assert.equal(viewerA1.quickActions.includes('answer'), false);

      // Uniform 404 existence oracle check: hidden node vs nonexistent node return identical status & code!
      const hiddenNodeId = processFlowNodeId('proj_a', seededExt.hiddenChildOpId!);
      const probeHidden = await fetch(`${extUrl}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow/nodes/${encodeURIComponent(hiddenNodeId)}/seen`, {
        method: 'POST',
        headers: tok(memberDid),
        body: JSON.stringify({ revisionDigest: 'any-digest' }),
      });
      const probeMissing = await fetch(`${extUrl}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow/nodes/does-not-exist/seen`, {
        method: 'POST',
        headers: tok(memberDid),
        body: JSON.stringify({ revisionDigest: 'any-digest' }),
      });
      assert.equal(probeHidden.status, 404);
      assert.equal(probeMissing.status, 404);
      assert.deepEqual(await probeHidden.json(), await probeMissing.json());

      // Hosted Mark seen persistence on A2 (v4 SQLite) + non-approval refusal on A1 + restart survival
      const extA2 = extSnap.nodes.find((n) => n.operationId === seededExt.a2.outbox.operation_id)!;
      const extA1 = extSnap.nodes.find((n) => n.operationId === seededExt.a1.outbox.operation_id)!;
      const hNonDone = await fetch(`${extUrl}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow/nodes/${encodeURIComponent(extA1.id)}/seen`, {
        method: 'POST',
        headers: tok(memberDid),
        body: JSON.stringify({ revisionDigest: extA1.revisionDigest }),
      });
      assert.equal(hNonDone.status, 400);
      assert.equal(((await hNonDone.json()) as any).code, 'MARK_SEEN_DONE_NODES_ONLY');

      const hSeen = await fetch(`${extUrl}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow/nodes/${encodeURIComponent(extA2.id)}/seen`, {
        method: 'POST',
        headers: tok(memberDid),
        body: JSON.stringify({ revisionDigest: extA2.revisionDigest }),
      });
      assert.equal(hSeen.status, 200);

      // Approve A1 via real Hosted triage route with Ed25519 receipt -> 1/2/6/3/0 on cleanSrv!
      const cleanA1Req = seededClean.a1.blockingRequest!;
      const hostedReceipt = makeEd25519Receipt({
        privateKeyPem: privPem,
        publicKeyPem: pubPem,
        signerId: 'hosted-signer-1',
        decidedBy: ownerDid,
        lobbyId,
        requestId: cleanA1Req.request_id,
        agentId: cleanA1Req.agent_id,
        termsDigest: cleanA1Req.terms_digest!,
        decidedAt: FIXED_NOW_ISO,
      });
      const hostedTriageRes = await fetch(
        `${cleanUrl}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/proj_a/requests/${encodeURIComponent(cleanA1Req.request_id)}/triage`,
        {
          method: 'POST',
          headers: tok(ownerDid),
          body: JSON.stringify({ decision: 'approved', decision_receipt: hostedReceipt }),
        },
      );
      assert.equal(hostedTriageRes.status, 200, `Hosted triage failed: ${await hostedTriageRes.clone().text()}`);
      const afterHostedApprove = (await (await fetch(`${cleanUrl}/api/v1/agent-lobby/lobbies/${lobbyId}/process-flow`, { headers: tok(memberDid) })).json()) as ProcessFlowSnapshot;
      assert.deepEqual(afterHostedApprove.summary, { waitingForYou: 1, toReview: 2, working: 6, idle: 3, fencedOrStale: 0 });

      // Restart SQLite v4 store and confirm Hosted seen marker survived cleanly!
      await extSrv.close();
      extendedStoreV4.close();
      const reopenedExtV4 = new SqliteLobbyStore(extendedDbPath);
      const persistedMarkers = await reopenedExtV4.listProcessFlowSeenMarkers(lobbyId, memberDid);
      assert.equal(persistedMarkers.some((m) => m.node_id === extA2.id && m.revision_digest === extA2.revisionDigest), true);
      reopenedExtV4.close();
    } finally {
      await cleanSrv.close().catch(() => {});
      await extSrv.close().catch(() => {});
      try { cleanStore.close(); } catch {}
      try { extendedStoreV4.close(); } catch {}
      if (prevTrusted === undefined) delete process.env.AGENT_OS_LOBBY_TRUSTED_SIGNERS;
      else process.env.AGENT_OS_LOBBY_TRUSTED_SIGNERS = prevTrusted;
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  // ── 6. Storage path hardening: in-checkout, .git ancestor, hardlink, symlink & POSIX permissions ──
  await check('ProcessFlowSeenStore storage path hardening (in-checkout, .git, hardlink, symlink & permissions)', () => {
    const tmpBase = mkdtempSync(join(tmpdir(), 'aos-p56-storage-'));
    try {
      const wsDir = join(tmpBase, 'ws-checkout');
      mkdirSync(wsDir, { recursive: true });
      // 6a. Refuses path inside forbiddenCheckoutDirs
      assert.throws(
        () =>
          new ProcessFlowSeenStore({
            stateFile: join(wsDir, 'seen.json'),
            forbiddenCheckoutDirs: [wsDir],
          }),
        (err: unknown) => err instanceof ProcessFlowSeenStorageError && err.code === 'IN_CHECKOUT_STORAGE_FORBIDDEN',
      );

      // 6b. Refuses path inside any directory containing `.git`
      const gitRepoDir = join(tmpBase, 'fake-git-repo');
      mkdirSync(join(gitRepoDir, '.git'), { recursive: true });
      assert.throws(
        () =>
          new ProcessFlowSeenStore({
            stateFile: join(gitRepoDir, 'nested', 'seen.json'),
          }),
        (err: unknown) => err instanceof ProcessFlowSeenStorageError && err.code === 'IN_CHECKOUT_STORAGE_FORBIDDEN',
      );

      // 6c. Refuses hardlinked file (`nlink > 1`) fail-closed on BOTH Windows and POSIX
      const safeDir = join(tmpBase, 'safe-private');
      mkdirSync(safeDir, { recursive: true });
      const realFile = join(safeDir, 'real-seen.json');
      const hardlinkFile = join(safeDir, 'hardlink-seen.json');
      writeFileSync(realFile, '{"schemaVersion":1,"markers":[]}\n', 'utf8');
      linkSync(realFile, hardlinkFile);
      assert.throws(
        () => new ProcessFlowSeenStore({ stateFile: hardlinkFile }),
        (err: unknown) => err instanceof ProcessFlowSeenStorageError && err.code === 'HARDLINK_FORBIDDEN',
      );

      // 6d. Refuses symlink file/dir fail-closed (on POSIX or when Windows allows symlink creation)
      const symlinkTarget = join(safeDir, 'sym-target.json');
      const symlinkFile = join(safeDir, 'sym-seen.json');
      writeFileSync(symlinkTarget, '{"schemaVersion":1,"markers":[]}\n', 'utf8');
      let symlinkCreated = false;
      try {
        symlinkSync(symlinkTarget, symlinkFile);
        symlinkCreated = true;
      } catch {
        // Unprivileged Windows may disallow file symlinks without Developer Mode; hardlink already proven above.
      }
      if (symlinkCreated) {
        assert.throws(
          () => new ProcessFlowSeenStore({ stateFile: symlinkFile }),
          (err: unknown) => err instanceof ProcessFlowSeenStorageError && err.code === 'SYMLINK_FORBIDDEN',
        );
      }

      // 6e. Clean out-of-checkout write succeeds & enforces POSIX 0700 / 0600 on non-Windows
      const cleanDir = join(tmpBase, 'clean-private-dir');
      const cleanFile = join(cleanDir, 'seen.json');
      const store = new ProcessFlowSeenStore({ stateFile: cleanFile, forbiddenCheckoutDirs: [wsDir] });
      store.upsertMarker({
        scopeId: 'desktop:1',
        projectId: 'p1',
        operatorId: 'op1',
        nodeId: 'n1',
        revisionDigest: 'rev1',
      });
      assert.ok(existsSync(cleanFile));
      if (process.platform !== 'win32') {
        assert.equal(statSync(cleanDir).mode & 0o777, 0o700, 'Private dir must be 0700');
        assert.equal(statSync(cleanFile).mode & 0o777, 0o600, 'Private file must be 0600');
      }
    } finally {
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
