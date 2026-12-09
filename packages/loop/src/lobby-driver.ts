// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Lobby loop driver (review finding #3).
 *
 * The `LoopOrchestrator` gives Boss orchestration its safety rails — hard iteration cap, budget,
 * stall detection, regression guard, human checkpoints, kill switch. But until now nothing drove
 * that controller through the *lobby*: the Panel's loop delegated to a single LOCAL agent, and the
 * Boss's lobby delegation (TASK_CREATE blocks) was a separate ad-hoc path with none of those rails.
 *
 * This module bridges the two. It produces the orchestrator's injected `evaluate`/`delegate` seams
 * from a `LobbyLoopHost`, so the Boss can run Assess → **Delegate-to-the-swarm** → Verify → Reflect
 * → Decide: each iteration dispatches a real lobby task per failing exit criterion to a chosen
 * specialist, awaits its settlement, and lets the orchestrator re-verify and apply every safety
 * rule unchanged. The host is a thin seam (three methods) so the whole path stays verifiable in
 * Node with a fake lobby — no LLM, agents, or network — exactly like the rest of the loop engine.
 */

import type { ExitCriterion } from '@agent-os-protocol/protocol-core';
import type { LoopContext, LoopSeams, IterationWork, CriterionResult, CheckpointAction, ReflectInfo } from './orchestrator.js';
import { createSelfLearningReflect } from './orchestrator.js';

/** A task the Boss dispatches to a lobby specialist to close one failing exit criterion. */
export interface DispatchedTask {
  assignedTo: string;
  title: string;
  description: string;
  priority: 'critical' | 'high' | 'normal' | 'low';
  category: string;
  /** The exit criterion this task is meant to satisfy (for correlation/telemetry). */
  criterion: ExitCriterion;
}

/** Terminal outcome of a dispatched task, reported back by the lobby. */
export interface TaskSettlement {
  status: 'completed' | 'failed';
  result?: string;
  tokensUsed?: number;
  costUSD?: number;
  /** Irreversible actions the agent's work wants to take — gated by the loop's approvalCheckpoints. */
  requestedActions?: CheckpointAction[];
}

/**
 * The lobby-facing seam the driver needs. A real implementation wraps the relay bridge / lobby
 * client; a test implementation is a plain object — both satisfy the same three methods.
 */
export interface LobbyLoopHost {
  /** Choose the connected agent best suited to a failing criterion, or null if none is available. */
  assigneeFor(criterion: ExitCriterion): string | null;
  /** Dispatch a task to the lobby board and resolve when it settles (completed/failed). */
  dispatch(task: DispatchedTask): Promise<TaskSettlement>;
  /** Evaluate one exit criterion against the current work-item state (gate skill / tests / review). */
  evaluateCriterion(criterion: ExitCriterion): Promise<CriterionResult> | CriterionResult;
  /** Optional write-scope paths per criterion so disjoint criteria can run in parallel waves. */
  scopeFor?(criterion: ExitCriterion): string[];
}

export interface LobbyDriverOptions {
  /** Priority assigned to dispatched tasks. Default 'high'. */
  priority?: DispatchedTask['priority'];
  /** Dispatch disjoint-scope criteria in parallel waves via Promise.all (default false for strict backwards compat; true when enabled). */
  parallel?: boolean;
  /**
   * Self-learning runner invoked at the Reflect phase of each iteration — wire it to spawn
   * agent-os/scripts/self-learning-review.mjs so the Boss loop feeds its work back into memories,
   * the dependency graph, and the skills review. Injected (not imported) to keep this package
   * runtime-free. When omitted, no reflect seam is produced and the loop behaves as before.
   */
  selfLearn?: (info: ReflectInfo & { goal: string }) => Promise<void> | void;
  /** Reflect on every iteration, not just progressing ones (default: only on progress). */
  reflectEveryIteration?: boolean;
}

/** Human-readable title/description/category for the task that closes a given criterion. */
export function taskForCriterion(
  criterion: ExitCriterion,
  assignedTo: string,
  goal: string,
  priority: DispatchedTask['priority'],
): DispatchedTask {
  let title: string;
  let category: string;
  switch (criterion.type) {
    case 'gate':
      title = `Fix "${criterion.skill}" gate failures`;
      category = 'general';
      break;
    case 'tests':
      title = 'Make the test suite pass';
      category = 'testing';
      break;
    case 'assertion':
      title = `Satisfy assertion: ${criterion.expr.slice(0, 60)}`;
      category = 'general';
      break;
    case 'review':
      title = `Address review from ${criterion.approver}`;
      category = 'code_review';
      break;
  }
  const description =
    `Loop goal: ${goal}\n\n` +
    `Close this exit criterion so it passes on the next verification:\n` +
    `${JSON.stringify(criterion)}\n\n` +
    `Do the work in the repository directly and report your result. Do not send chat status updates.`;
  return { assignedTo, title, description, priority, category, criterion };
}

/**
 * Partition criteria into waves such that no two criteria in the same wave share an overlapping
 * write scope (empty scope = exclusive/serial wave for safety).
 */
export function partitionDisjointWaves(
  criteria: ExitCriterion[],
  scopeFor?: (criterion: ExitCriterion) => string[],
): ExitCriterion[][] {
  const waves: Array<{ items: ExitCriterion[]; scopes: Set<string>; exclusive: boolean }> = [];
  for (const c of criteria) {
    const rawScopes = (scopeFor?.(c) ?? []).map((s) => s.replace(/\\/g, '/').trim()).filter(Boolean);
    const isExclusive = rawScopes.length === 0;
    let placed = false;
    if (!isExclusive) {
      for (const wave of waves) {
        if (wave.exclusive) continue;
        const overlaps = rawScopes.some((s) =>
          [...wave.scopes].some((w) => w === s || w.startsWith(s + '/') || s.startsWith(w + '/')),
        );
        if (!overlaps) {
          wave.items.push(c);
          for (const s of rawScopes) wave.scopes.add(s);
          placed = true;
          break;
        }
      }
    }
    if (!placed) {
      waves.push({ items: [c], scopes: new Set(rawScopes), exclusive: isExclusive });
    }
  }
  return waves.map((w) => w.items);
}

/**
 * Build the orchestrator's `evaluate` + `delegate` seams from a lobby host. Pass the result into a
 * `LoopOrchestrator` (spreading in `emit`/`now`/`approveCheckpoint`/`isKilled` as usual) and the
 * Boss loop runs over the swarm with all safety rails intact.
 */
export function createLobbyLoopSeams(
  host: LobbyLoopHost,
  options: LobbyDriverOptions = {},
): Pick<LoopSeams, 'evaluate' | 'delegate' | 'reflect'> {
  const priority = options.priority ?? 'high';
  const parallel = options.parallel === true;

  const reflect = options.selfLearn
    ? createSelfLearningReflect({ run: options.selfLearn, onlyOnProgress: !options.reflectEveryIteration })
    : undefined;

  return {
    ...(reflect ? { reflect } : {}),
    evaluate: async (ctx: LoopContext): Promise<CriterionResult[]> => {
      // Verify every criterion against the real work-item state — the swarm's tasks are the
      // MECHANISM of change; the gates are the source of truth for convergence.
      const results: CriterionResult[] = [];
      for (const criterion of ctx.spec.exitCriteria) {
        results.push(await host.evaluateCriterion(criterion));
      }
      return results;
    },

    delegate: async (ctx: LoopContext, gap: ExitCriterion[]): Promise<IterationWork> => {
      const parts: string[] = [];
      const requestedActions = new Set<CheckpointAction>();
      let tokensUsed = 0;
      let costUSD = 0;

      const dispatchOne = async (criterion: ExitCriterion): Promise<void> => {
        const assignee = host.assigneeFor(criterion);
        if (!assignee) {
          parts.push(`${criterion.type}: no eligible agent`);
          return;
        }
        const task = taskForCriterion(criterion, assignee, ctx.spec.goal, priority);
        const settlement = await host.dispatch(task);
        tokensUsed += settlement.tokensUsed ?? 0;
        costUSD += settlement.costUSD ?? 0;
        for (const a of settlement.requestedActions ?? []) requestedActions.add(a);
        parts.push(`${criterion.type}→${assignee}: ${settlement.status}`);
      };

      if (parallel) {
        const waves = partitionDisjointWaves(gap, host.scopeFor?.bind(host));
        for (const wave of waves) {
          await Promise.all(wave.map((c) => dispatchOne(c)));
        }
      } else {
        for (const criterion of gap) {
          await dispatchOne(criterion);
        }
      }

      return {
        tokensUsed,
        costUSD,
        summary: parts.join('; ') || 'no gap to delegate',
        requestedActions: [...requestedActions],
      };
    },
  };
}
