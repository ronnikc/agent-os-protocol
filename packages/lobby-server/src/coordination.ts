// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Precision Multi-Agent Coordination Primitives (Phase 6 Sprint 6.4.0):
 *  1. `GoalBlackboardStore` — versioned shared goal state with optimistic concurrency (409 on stale revision)
 *  2. `FileScopeLeaseManager` — TTL-bounded advisory write-scope leases + merge conflict arbitrator
 *  3. `HandoffRegistry` — typed handoff contracts with strict Maker-Checker independent review guard
 *  4. `SmartDispatcher` — capability, ownership, telemetry, load & quota-aware routing with runtime failover
 */

import { randomBytes } from 'node:crypto';
import { redactSensitiveText } from '@agent-os-protocol/protocol-core';

function clean(s: string | undefined): string {
  return redactSensitiveText(String(s ?? '')).text.trim();
}

function cleanList(items: string[] | undefined): string[] {
  return (items ?? []).map((x) => clean(x)).filter(Boolean);
}

function normScope(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').trim();
}

function scopesOverlap(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a === '*' || b === '*') return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

// ── 1. Shared Goal Blackboard ────────────────────────────────────────────────

export interface GoalContractItem {
  name: string;
  spec: string;
  owner: string;
}

export interface GoalBlackboard {
  goalId: string;
  title: string;
  revision: number;
  planSteps: string[];
  contracts: GoalContractItem[];
  constraints: string[];
  openQuestions: string[];
  decisions: string[];
  updatedBy: string;
  updatedAt: string;
}

export interface BlackboardUpdatePatch {
  title?: string;
  planSteps?: string[];
  contracts?: GoalContractItem[];
  constraints?: string[];
  openQuestions?: string[];
  decisions?: string[];
}

export type BlackboardUpdateResult =
  | { ok: true; blackboard: GoalBlackboard }
  | { ok: false; status: 404 | 409; error: string; currentRevision?: number };

export class GoalBlackboardStore {
  private readonly boards = new Map<string, GoalBlackboard>();

  public create(input: {
    goalId?: string;
    title: string;
    actor: string;
    planSteps?: string[];
    contracts?: GoalContractItem[];
    constraints?: string[];
    openQuestions?: string[];
    decisions?: string[];
  }): GoalBlackboard {
    const goalId = (input.goalId || `goal_${randomBytes(5).toString('hex')}`).trim();
    const board: GoalBlackboard = {
      goalId,
      title: clean(input.title),
      revision: 1,
      planSteps: cleanList(input.planSteps),
      contracts: (input.contracts ?? []).map((c) => ({
        name: clean(c.name),
        spec: clean(c.spec),
        owner: clean(c.owner),
      })),
      constraints: cleanList(input.constraints),
      openQuestions: cleanList(input.openQuestions),
      decisions: cleanList(input.decisions),
      updatedBy: clean(input.actor),
      updatedAt: new Date().toISOString(),
    };
    this.boards.set(goalId, board);
    return structuredClone(board);
  }

  public get(goalId: string): GoalBlackboard | null {
    const b = this.boards.get(goalId);
    return b ? structuredClone(b) : null;
  }

  public list(): GoalBlackboard[] {
    return [...this.boards.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((b) => structuredClone(b));
  }

  public update(
    goalId: string,
    opts: { expectedRevision: number; actor: string; patch: BlackboardUpdatePatch },
  ): BlackboardUpdateResult {
    const cur = this.boards.get(goalId);
    if (!cur) return { ok: false, status: 404, error: `Blackboard "${goalId}" not found.` };
    if (cur.revision !== opts.expectedRevision) {
      return {
        ok: false,
        status: 409,
        error: `Revision conflict: expected ${opts.expectedRevision}, current is ${cur.revision}. Re-read before writing.`,
        currentRevision: cur.revision,
      };
    }

    const next: GoalBlackboard = {
      ...cur,
      revision: cur.revision + 1,
      title: opts.patch.title !== undefined ? clean(opts.patch.title) : cur.title,
      planSteps: opts.patch.planSteps !== undefined ? cleanList(opts.patch.planSteps) : cur.planSteps,
      contracts:
        opts.patch.contracts !== undefined
          ? opts.patch.contracts.map((c) => ({ name: clean(c.name), spec: clean(c.spec), owner: clean(c.owner) }))
          : cur.contracts,
      constraints: opts.patch.constraints !== undefined ? cleanList(opts.patch.constraints) : cur.constraints,
      openQuestions: opts.patch.openQuestions !== undefined ? cleanList(opts.patch.openQuestions) : cur.openQuestions,
      decisions: opts.patch.decisions !== undefined ? cleanList(opts.patch.decisions) : cur.decisions,
      updatedBy: clean(opts.actor),
      updatedAt: new Date().toISOString(),
    };
    this.boards.set(goalId, next);
    return { ok: true, blackboard: structuredClone(next) };
  }
}

// ── 2. Advisory File/Scope Leases & Merge Arbitrator ─────────────────────────

export interface FileScopeLease {
  leaseId: string;
  agentId: string;
  taskId: string;
  scopes: string[];
  acquiredAt: number;
  expiresAt: number;
}

export interface LeaseConflict {
  requestedScope: string;
  heldScope: string;
  heldBy: string;
  taskId: string;
  expiresAt: number;
}

export type AcquireLeaseResult =
  | { ok: true; lease: FileScopeLease }
  | { ok: false; conflicts: LeaseConflict[] };

export interface PatchSetDescriptor {
  agentId: string;
  taskId: string;
  changedPaths: string[];
}

export interface MergeArbitrationResult {
  autoMergeable: PatchSetDescriptor[];
  conflictingClusters: Array<{
    path: string;
    tasks: Array<{ agentId: string; taskId: string }>;
  }>;
}

export class FileScopeLeaseManager {
  private readonly leases = new Map<string, FileScopeLease>();

  public pruneExpired(nowMs = Date.now()): number {
    let removed = 0;
    for (const [id, lease] of this.leases.entries()) {
      if (lease.expiresAt <= nowMs) {
        this.leases.delete(id);
        removed++;
      }
    }
    return removed;
  }

  public acquire(
    agentId: string,
    taskId: string,
    rawScopes: string[],
    ttlMs = 300_000,
    nowMs = Date.now(),
  ): AcquireLeaseResult {
    this.pruneExpired(nowMs);
    const scopes = [...new Set(rawScopes.map(normScope).filter(Boolean))];
    if (scopes.length === 0) {
      return { ok: false, conflicts: [] };
    }

    const conflicts: LeaseConflict[] = [];
    for (const existing of this.leases.values()) {
      if (existing.agentId === agentId && existing.taskId === taskId) continue;
      for (const reqScope of scopes) {
        for (const heldScope of existing.scopes) {
          if (scopesOverlap(reqScope, heldScope)) {
            conflicts.push({
              requestedScope: reqScope,
              heldScope,
              heldBy: existing.agentId,
              taskId: existing.taskId,
              expiresAt: existing.expiresAt,
            });
          }
        }
      }
    }

    if (conflicts.length > 0) {
      return { ok: false, conflicts };
    }

    const lease: FileScopeLease = {
      leaseId: `lease_${randomBytes(5).toString('hex')}`,
      agentId,
      taskId,
      scopes,
      acquiredAt: nowMs,
      expiresAt: nowMs + Math.max(1000, ttlMs),
    };
    this.leases.set(lease.leaseId, lease);
    return { ok: true, lease: structuredClone(lease) };
  }

  public release(leaseId: string): boolean {
    return this.leases.delete(leaseId);
  }

  public releaseByAgent(agentId: string): number {
    let removed = 0;
    for (const [id, lease] of this.leases.entries()) {
      if (lease.agentId === agentId) {
        this.leases.delete(id);
        removed++;
      }
    }
    return removed;
  }

  public listActive(nowMs = Date.now()): FileScopeLease[] {
    this.pruneExpired(nowMs);
    return [...this.leases.values()].map((l) => structuredClone(l));
  }

  public static arbitrateMerges(patchSets: PatchSetDescriptor[]): MergeArbitrationResult {
    const pathOwners = new Map<string, Array<{ agentId: string; taskId: string }>>();
    for (const ps of patchSets) {
      for (const raw of ps.changedPaths) {
        const p = normScope(raw);
        if (!p) continue;
        const list = pathOwners.get(p) ?? [];
        list.push({ agentId: ps.agentId, taskId: ps.taskId });
        pathOwners.set(p, list);
      }
    }

    const conflictingClusters: MergeArbitrationResult['conflictingClusters'] = [];
    const conflictedTaskIds = new Set<string>();
    for (const [path, tasks] of pathOwners.entries()) {
      if (tasks.length > 1) {
        conflictingClusters.push({ path, tasks });
        for (const t of tasks) conflictedTaskIds.add(t.taskId);
      }
    }

    const autoMergeable = patchSets.filter((ps) => !conflictedTaskIds.has(ps.taskId));
    return { autoMergeable, conflictingClusters };
  }
}

// ── 3. Typed Handoff Contracts & Maker-Checker Critique ──────────────────────

export type HandoffStatus = 'submitted' | 'awaiting_review' | 'approved' | 'changes_requested';

export interface HandoffContract {
  id: string;
  taskId: string;
  fromAgent: string;
  toAgent: string;
  summary: string;
  filesChanged: string[];
  verificationEvidence: string[];
  assumptions: string[];
  openRisks: string[];
  requireIndependentReview: boolean;
  status: HandoffStatus;
  reviewer?: string;
  reviewNotes?: string;
  createdAt: string;
  reviewedAt?: string;
}

export interface SubmitHandoffInput {
  taskId: string;
  fromAgent: string;
  toAgent: string;
  summary: string;
  filesChanged?: string[];
  verificationEvidence?: string[];
  assumptions?: string[];
  openRisks?: string[];
  requireIndependentReview?: boolean;
}

export type ReviewVerdictResult =
  | { ok: true; handoff: HandoffContract }
  | { ok: false; status: 403 | 404; error: string };

export class HandoffRegistry {
  private readonly handoffs = new Map<string, HandoffContract>();

  public submit(input: SubmitHandoffInput): HandoffContract {
    if (!input.taskId?.trim() || !input.fromAgent?.trim() || !input.summary?.trim()) {
      throw new Error('HandoffContract requires taskId, fromAgent, and summary.');
    }
    const id = `ho_${randomBytes(5).toString('hex')}`;
    const requireIndependentReview = input.requireIndependentReview !== false;
    const contract: HandoffContract = {
      id,
      taskId: input.taskId.trim(),
      fromAgent: input.fromAgent.trim(),
      toAgent: (input.toAgent || 'reviewer').trim(),
      summary: clean(input.summary),
      filesChanged: cleanList(input.filesChanged).map(normScope),
      verificationEvidence: cleanList(input.verificationEvidence),
      assumptions: cleanList(input.assumptions),
      openRisks: cleanList(input.openRisks),
      requireIndependentReview,
      status: requireIndependentReview ? 'awaiting_review' : 'submitted',
      createdAt: new Date().toISOString(),
    };
    this.handoffs.set(id, contract);
    return structuredClone(contract);
  }

  public recordReview(
    handoffId: string,
    verdict: { reviewer: string; approved: boolean; notes?: string },
  ): ReviewVerdictResult {
    const cur = this.handoffs.get(handoffId);
    if (!cur) return { ok: false, status: 404, error: `Handoff "${handoffId}" not found.` };
    if (cur.requireIndependentReview && verdict.reviewer.trim().toLowerCase() === cur.fromAgent.trim().toLowerCase()) {
      return {
        ok: false,
        status: 403,
        error: `Maker-Checker violation: author "${cur.fromAgent}" cannot self-approve handoff "${handoffId}".`,
      };
    }
    cur.reviewer = verdict.reviewer.trim();
    cur.reviewNotes = clean(verdict.notes);
    cur.status = verdict.approved ? 'approved' : 'changes_requested';
    cur.reviewedAt = new Date().toISOString();
    return { ok: true, handoff: structuredClone(cur) };
  }

  public list(taskId?: string): HandoffContract[] {
    return [...this.handoffs.values()]
      .filter((h) => !taskId || h.taskId === taskId)
      .map((h) => structuredClone(h));
  }
}

// ── 4. Smart Capability, Telemetry & Quota-Aware Dispatcher ──────────────────

export interface CandidateAgentProfile {
  agentId: string;
  role: string;
  ownedPaths?: string[];
  skills?: string[];
  runtime: string;
  model?: string;
  activeTaskCount: number;
  /** Historical 0..100 first-pass rate from OutcomeTelemetryStore. */
  firstPassRate?: number;
  /** Historical USD cost per successful completion. */
  costPerSuccess?: number;
  healthy?: boolean;
  quotaExhausted?: boolean;
}

export interface DispatchRequest {
  targetRole?: string;
  touchedFiles?: string[];
  requiredSkills?: string[];
}

export interface RankedDispatchCandidate {
  agentId: string;
  role: string;
  runtime: string;
  model?: string;
  score: number;
  reasons: string[];
  eligible: boolean;
}

export interface SmartDispatchDecision {
  selected: RankedDispatchCandidate | null;
  fallbackChain: RankedDispatchCandidate[];
  excludedCount: number;
}

export class SmartDispatcher {
  public static selectAgent(
    candidates: CandidateAgentProfile[],
    req: DispatchRequest,
  ): SmartDispatchDecision {
    const touched = (req.touchedFiles ?? []).map(normScope).filter(Boolean);
    const wantedSkills = new Set((req.requiredSkills ?? []).map((s) => s.toLowerCase()));

    let excludedCount = 0;
    const ranked: RankedDispatchCandidate[] = [];

    for (const c of candidates) {
      if (c.healthy === false || c.quotaExhausted === true) {
        excludedCount++;
        continue;
      }

      let fitScore = 0;
      const reasons: string[] = [];

      // 1. Role & path-ownership fit (up to 40 pts)
      if (req.targetRole && c.role.toLowerCase() === req.targetRole.toLowerCase()) {
        fitScore += 25;
        reasons.push('role-match');
      }
      const owned = (c.ownedPaths ?? []).map(normScope);
      if (touched.length > 0 && owned.some((o) => touched.some((t) => scopesOverlap(o, t)))) {
        fitScore += 15;
        reasons.push('path-owner');
      }
      if (wantedSkills.size > 0 && (c.skills ?? []).some((s) => wantedSkills.has(s.toLowerCase()))) {
        fitScore += 10;
        reasons.push('skill-match');
      }

      // 2. Telemetry reliability (up to 30 pts)
      const fpr = Math.max(0, Math.min(100, c.firstPassRate ?? 75));
      const telemScore = (fpr / 100) * 30;
      if (c.firstPassRate != null) reasons.push(`fpr:${fpr}%`);

      // 3. Load balancing (up to 15 pts)
      const loadScore = 15 / (1 + Math.max(0, c.activeTaskCount));
      if (c.activeTaskCount === 0) reasons.push('idle');

      // 4. Cost efficiency (up to 15 pts)
      const cost = Math.max(0, c.costPerSuccess ?? 0.02);
      const costScore = 15 / (1 + cost * 25);

      const total = Math.round((fitScore + telemScore + loadScore + costScore) * 100) / 100;
      ranked.push({
        agentId: c.agentId,
        role: c.role,
        runtime: c.runtime,
        model: c.model,
        score: total,
        reasons,
        eligible: true,
      });
    }

    ranked.sort((a, b) => b.score - a.score || a.agentId.localeCompare(b.agentId));
    return {
      selected: ranked[0] ?? null,
      fallbackChain: ranked.slice(1),
      excludedCount,
    };
  }
}
