// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  SwarmBlackboardError,
  assertFileLeaseFencingOnRecord,
  doLeasePathsOverlap,
  normalizeBlackboardLeasePath,
  pruneExpiredBlackboardState,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import { enforceHostedSreExecutionGate } from '../routes/agent-sre-routes.js';
import type { GitHubRepoClient } from './github-repo-client.js';

export interface TaskRepositoryWriteAuthInput {
  path: string;
  branch: string;
  taskId?: string;
  threadId?: string;
  agentId?: string;
  actorIdentity?: string;
  leaseId?: string;
  expectedFencingToken?: number;
}

export type TaskRepositoryWriteAuthorizer = (
  input: TaskRepositoryWriteAuthInput,
) =>
  | Promise<{ allowed: true } | { allowed: false; code?: string; reason: string }>
  | { allowed: true }
  | { allowed: false; code?: string; reason: string };

export interface WriteScope {
  branch: string;
  commits: string[];
  taskId?: string;
  threadId?: string;
  agentId?: string;
  actorIdentity?: string;
  leaseId?: string;
  expectedFencingToken?: number;
}

/**
 * Resolves any active Swarm Blackboard file lease bound to `(threadId, taskId, agentId)`
 * so a repository write turn carries its authoritative `leaseId` + `expectedFencingToken`
 * for per-write fencing verification.
 */
export function resolveActiveBlackboardWriteLease(
  store: LobbyStore,
  lobbyId: string,
  threadId: string | undefined,
  taskId: string,
  agentId: string,
  nowMs = Date.now(),
): { leaseId?: string; expectedFencingToken?: number } {
  if (!threadId) return {};
  const hs = store.readHostedState(lobbyId);
  const board = hs.swarmBlackboards?.[threadId];
  if (!board) return {};
  const working = structuredClone(board);
  pruneExpiredBlackboardState(working, nowMs);
  const matchingClaim = working.claims.find(
    (c) => c.status === 'active' && c.linkedTaskId === taskId && c.ownerAgentId.toLowerCase() === agentId.toLowerCase(),
  );
  const matchingLease = matchingClaim
    ? working.leases.find((l) => l.status === 'active' && l.claimId === matchingClaim.claimId)
    : working.leases.find((l) => l.status === 'active' && l.agentId.toLowerCase() === agentId.toLowerCase());
  if (!matchingLease) return {};
  return { leaseId: matchingLease.leaseId, expectedFencingToken: matchingLease.fencingToken };
}

/**
 * Creates an authoritative per-write authorizer enforcing BOTH live Agent SRE + 3-tier
 * monotonic policy (`Org ∩ Workspace ∩ Thread`, including mid-run read-only ratchets and
 * deniedPaths/deniedTools) AND live Swarm Blackboard file-lease fencing on EVERY write call.
 */
export function createHostedTaskRepositoryAuthorizer(
  store: LobbyStore,
  lobbyId: string,
  options: { nowMs?: () => number } = {},
): TaskRepositoryWriteAuthorizer {
  return (input) => {
    const nowMs = options.nowMs?.() ?? Date.now();

    // 1. Live Agent SRE + 3-tier monotonic policy check on EVERY write call (catches mid-run
    //    narrowing to read-only / supervised, deniedPaths, deniedTools, and thread policy updates!).
    const gate = enforceHostedSreExecutionGate(store, lobbyId, {
      action: `hosted.repo.write_file:${input.taskId ?? input.branch}`,
      actionKind: 'tool_write',
      toolName: 'repo.write_file',
      targetPath: input.path,
      threadId: input.threadId,
      phase: 'in_flight',
      executionRef: `hosted-repo-write:${input.taskId ?? input.branch}:${input.path}`,
      nowMs,
    });
    if (!gate.allowed) {
      return {
        allowed: false,
        code: gate.code ?? 'SRE_CAPABILITY_BLOCKED',
        reason: gate.reason,
      };
    }

    // 2. Live Swarm Blackboard file-lease fencing check when this thread has a blackboard
    if (input.threadId) {
      const hs = store.readHostedState(lobbyId);
      const board = hs.swarmBlackboards?.[input.threadId];
      if (board) {
        const working = structuredClone(board);
        pruneExpiredBlackboardState(working, nowMs);

        let normalizedTargetPath: string;
        try {
          normalizedTargetPath = normalizeBlackboardLeasePath(input.path);
        } catch (err) {
          return {
            allowed: false,
            code: err instanceof SwarmBlackboardError ? err.code : 'BLACKBOARD_INVALID_INPUT',
            reason: err instanceof Error ? err.message : `Invalid repository write path "${input.path}".`,
          };
        }

        if (input.leaseId) {
          if (!input.agentId || typeof input.expectedFencingToken !== 'number' || !Number.isInteger(input.expectedFencingToken)) {
            return {
              allowed: false,
              code: 'STALE_LEASE_FENCING_TOKEN',
              reason: `Write bound to lease "${input.leaseId}" requires agentId and integer expectedFencingToken.`,
            };
          }
          try {
            assertFileLeaseFencingOnRecord(working, {
              leaseId: input.leaseId,
              actorAgentId: input.agentId,
              actorIdentity: input.actorIdentity ?? input.agentId,
              expectedFencingToken: input.expectedFencingToken,
              path: normalizedTargetPath,
              nowMs,
            });
          } catch (err) {
            return {
              allowed: false,
              code: err instanceof SwarmBlackboardError ? err.code : 'STALE_LEASE_FENCING_TOKEN',
              reason: err instanceof Error ? err.message : 'Swarm blackboard lease fencing check failed.',
            };
          }
        } else {
          // Even without an explicit leaseId on scope, refuse writes to paths actively leased by
          // another agent, or writes for a task whose blackboard claim/lease expired mid-run!
          const selfKey = (input.agentId ?? '').trim().toLowerCase();
          const conflictingLease = working.leases.find(
            (lease) =>
              lease.status === 'active' &&
              lease.agentId.trim().toLowerCase() !== selfKey &&
              lease.paths.some((held) => doLeasePathsOverlap(normalizedTargetPath, held)),
          );
          if (conflictingLease) {
            return {
              allowed: false,
              code: 'FILE_LEASE_CONFLICT',
              reason: `Path "${normalizedTargetPath}" is actively leased by "${conflictingLease.agentId}" (lease ${conflictingLease.leaseId}, token ${conflictingLease.fencingToken}).`,
            };
          }
          if (input.taskId) {
            const linkedClaim = working.claims.find((c) => c.linkedTaskId === input.taskId);
            if (linkedClaim && linkedClaim.status !== 'active') {
              return {
                allowed: false,
                code: 'STALE_LEASE_FENCING_TOKEN',
                reason: `Linked blackboard claim "${linkedClaim.claimId}" for task "${input.taskId}" is "${linkedClaim.status}" and no longer authorizes repository writes.`,
              };
            }
          }
        }
      }
    }

    return { allowed: true };
  };
}

/** Repository tools exposed to an agent. Only the server can authorize a write turn. */
export class TaskRepository {
  private readonly scope = new AsyncLocalStorage<WriteScope>();

  constructor(
    private readonly client: GitHubRepoClient,
    private readonly authorizeWrite?: TaskRepositoryWriteAuthorizer,
  ) {}

  run<T>(scope: WriteScope, turn: () => Promise<T>): Promise<T> {
    return this.scope.run(scope, turn);
  }

  readFile(path: string): Promise<string> {
    return this.client.readFile(path, this.scope.getStore()?.branch);
  }

  listFiles(path: string): Promise<string[]> {
    return this.client.listFiles(path, this.scope.getStore()?.branch);
  }

  async readCiEvidence(): Promise<string> {
    const scope = this.scope.getStore();
    if (!scope) return 'CI evidence requires an assigned repository task.';
    const ref = scope.commits.at(-1) ?? scope.branch;
    const result = await this.client.getCheckRunsForRef(ref);
    return JSON.stringify({
      ref, status: result.status, conclusion: result.conclusion, returnedChecks: result.total,
      checks: result.runs.slice(0, 20).map(run => ({
        name: String(run.name).slice(0, 120), status: run.status, conclusion: run.conclusion,
      })),
    });
  }

  async writeFile(path: string, content: string, message: string): Promise<string> {
    const scope = this.scope.getStore();
    if (!scope) throw new Error('Repository writes require an assigned repository task.');
    if (this.authorizeWrite) {
      const auth = await this.authorizeWrite({
        path,
        branch: scope.branch,
        taskId: scope.taskId,
        threadId: scope.threadId,
        agentId: scope.agentId,
        actorIdentity: scope.actorIdentity,
        leaseId: scope.leaseId,
        expectedFencingToken: scope.expectedFencingToken,
      });
      if (!auth.allowed) {
        throw new Error(`${auth.code ?? 'SRE_CAPABILITY_BLOCKED'}: ${auth.reason}`);
      }
    }
    const commit = await this.client.writeFile(path, content, message, scope.branch);
    scope.commits.push(commit);
    return commit;
  }

  createPullRequest(): never {
    throw new Error('The lobby manages pull requests for repository tasks.');
  }
}
