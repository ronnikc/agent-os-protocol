// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hybrid Frontier + Local "Agent Feast" Lobby Router (Phase 37 / Sprint 37.4.0 / AO-37D).
 *
 * Coordinates remote/cloud frontier teacher agents (Anthropic, OpenAI, Gemini, xAI Grok)
 * alongside local workstation student agents (Ollama, LM Studio, Unsloth, llama.cpp) under an
 * owner-defined routing policy.
 *
 * Security & Governance Invariants:
 * - Every frontier request (including automatic stall escalations after `N` retries) checks
 *   workspace binding, destination allowlist, permitted input classes, and remaining cost budget
 *   BEFORE invoking any provider.
 * - When permission or budget is absent, the router returns `local` or `paused` with
 *   `frontierCalled: false` and makes ZERO provider calls.
 * - Operational review permission, training reuse permission, and export permission are stored
 *   and resolved independently.
 */

export const FEAST_DESTINATION_DENIED_CODE = 'FEAST_DESTINATION_DENIED' as const;
export const FEAST_WORKSPACE_MISMATCH_CODE = 'FEAST_WORKSPACE_MISMATCH' as const;
export const FEAST_INPUT_CLASS_DENIED_CODE = 'FEAST_INPUT_CLASS_DENIED' as const;
export const FEAST_BUDGET_EXHAUSTED_CODE = 'FEAST_BUDGET_EXHAUSTED' as const;
export const FEAST_FRONTIER_DISABLED_CODE = 'FEAST_FRONTIER_DISABLED' as const;

export interface FeastMachineNode {
  machineId: string;
  label: string;
  kind: 'local' | 'frontier';
  providerId: string;
  model: string;
  roles: string[];
  online: boolean;
}

export interface FeastRoutingPolicy {
  workspaceId: string;
  localPrimaryRoles: string[];
  frontierTeacherRoles: string[];
  escalateAfterRetries: number;
  permittedDestinations: string[];
  permittedInputClasses?: string[];
  dataPolicyId: string;
  costPolicyId: string;
  remainingBudgetUsd: number;
  /** Operational frontier review allowed (separate from training/export!). */
  allowFrontierReview: boolean;
  /** Training reuse permission for frontier teacher outputs (independent!). */
  allowFrontierTrainingReuse: boolean;
  /** Export permission for frontier teacher outputs (independent!). */
  allowFrontierExport: boolean;
}

export interface FeastRouteTaskInput {
  workspaceId: string;
  role: string;
  retriesSoFar: number;
  inputClass: string;
  estimatedCostUsd: number;
  preferredFrontierProvider?: string;
}

export interface FeastRouteDecision {
  action: 'local' | 'frontier' | 'paused';
  frontierCalled: boolean;
  selectedMachineId?: string;
  providerId?: string;
  model?: string;
  code?: string;
  reason: string;
  /** Resolved independently from operational review. */
  trainingReusePermitted: boolean;
  /** Resolved independently from operational review and training reuse. */
  exportPermitted: boolean;
}

export class HybridFeastRouter {
  private readonly machines = new Map<string, FeastMachineNode>();
  private readonly policies = new Map<string, FeastRoutingPolicy>();
  private distillationPairsCaptured = 0;

  registerMachine(node: FeastMachineNode): void {
    this.machines.set(node.machineId, { ...node, roles: [...node.roles] });
  }

  removeMachine(machineId: string): boolean {
    return this.machines.delete(machineId);
  }

  setRoutingPolicy(policy: FeastRoutingPolicy): FeastRoutingPolicy {
    if (!policy.workspaceId?.trim()) throw new Error('workspaceId is required.');
    if (!Number.isInteger(policy.escalateAfterRetries) || policy.escalateAfterRetries < 0) {
      throw new Error('escalateAfterRetries must be a non-negative integer.');
    }
    if (!Number.isFinite(policy.remainingBudgetUsd) || policy.remainingBudgetUsd < 0) {
      throw new Error('remainingBudgetUsd must be a non-negative finite number.');
    }
    const stored: FeastRoutingPolicy = {
      ...policy,
      localPrimaryRoles: [...policy.localPrimaryRoles],
      frontierTeacherRoles: [...policy.frontierTeacherRoles],
      permittedDestinations: policy.permittedDestinations.map((d) => d.trim().toLowerCase()).filter(Boolean),
      ...(policy.permittedInputClasses ? { permittedInputClasses: [...policy.permittedInputClasses] } : {}),
    };
    this.policies.set(stored.workspaceId, stored);
    return stored;
  }

  getRoutingPolicy(workspaceId: string): FeastRoutingPolicy | undefined {
    const p = this.policies.get(workspaceId);
    return p ? { ...p } : undefined;
  }

  recordDistillationPair(): void {
    this.distillationPairsCaptured += 1;
  }

  getTopology(): {
    machines: FeastMachineNode[];
    frontierAgents: FeastMachineNode[];
    localAgents: FeastMachineNode[];
    distillationPairsCaptured: number;
  } {
    const all = [...this.machines.values()].map((m) => ({ ...m, roles: [...m.roles] }));
    return {
      machines: all,
      frontierAgents: all.filter((m) => m.kind === 'frontier'),
      localAgents: all.filter((m) => m.kind === 'local'),
      distillationPairsCaptured: this.distillationPairsCaptured,
    };
  }

  private pickLocal(role: string): FeastMachineNode | undefined {
    const locals = [...this.machines.values()].filter((m) => m.kind === 'local' && m.online);
    return locals.find((m) => m.roles.includes(role)) ?? locals[0];
  }

  private pickFrontier(role: string, preferredProvider?: string): FeastMachineNode | undefined {
    const frontiers = [...this.machines.values()].filter((m) => m.kind === 'frontier' && m.online);
    if (preferredProvider) {
      const pref = frontiers.find((m) => m.providerId === preferredProvider);
      if (pref) return pref;
    }
    return frontiers.find((m) => m.roles.includes(role)) ?? frontiers[0];
  }

  /**
   * Decides where to route a task without calling any provider. Every frontier check fails closed
   * before dispatch (returning `local` or `paused` with `frontierCalled: false`).
   */
  routeTask(input: FeastRouteTaskInput): FeastRouteDecision {
    const policy = this.policies.get(input.workspaceId);
    const local = this.pickLocal(input.role);
    if (!policy) {
      return local
        ? {
            action: 'local',
            frontierCalled: false,
            selectedMachineId: local.machineId,
            providerId: local.providerId,
            model: local.model,
            code: FEAST_WORKSPACE_MISMATCH_CODE,
            reason: 'No routing policy configured for workspace; staying local.',
            trainingReusePermitted: false,
            exportPermitted: false,
          }
        : {
            action: 'paused',
            frontierCalled: false,
            code: FEAST_WORKSPACE_MISMATCH_CODE,
            reason: 'No routing policy configured for workspace and no local agent online.',
            trainingReusePermitted: false,
            exportPermitted: false,
          };
    }

    const trainingReusePermitted = policy.allowFrontierTrainingReuse === true;
    const exportPermitted = policy.allowFrontierExport === true;

    const needsFrontier =
      policy.frontierTeacherRoles.includes(input.role) ||
      (input.retriesSoFar >= policy.escalateAfterRetries && !policy.localPrimaryRoles.includes(input.role)) ||
      input.retriesSoFar >= policy.escalateAfterRetries;

    if (!needsFrontier && local) {
      return {
        action: 'local',
        frontierCalled: false,
        selectedMachineId: local.machineId,
        providerId: local.providerId,
        model: local.model,
        reason: 'Routed to local student agent.',
        trainingReusePermitted: false,
        exportPermitted: false,
      };
    }

    // Fail-closed pre-dispatch gates for EVERY frontier request (including retry escalations).
    const refuse = (code: string, reason: string): FeastRouteDecision =>
      local
        ? {
            action: 'local',
            frontierCalled: false,
            selectedMachineId: local.machineId,
            providerId: local.providerId,
            model: local.model,
            code,
            reason,
            trainingReusePermitted: false,
            exportPermitted: false,
          }
        : {
            action: 'paused',
            frontierCalled: false,
            code,
            reason,
            trainingReusePermitted: false,
            exportPermitted: false,
          };

    if (!policy.allowFrontierReview) {
      return refuse(FEAST_FRONTIER_DISABLED_CODE, 'Frontier review disabled by workspace policy.');
    }

    if (
      policy.permittedInputClasses &&
      policy.permittedInputClasses.length > 0 &&
      !policy.permittedInputClasses.includes(input.inputClass)
    ) {
      return refuse(FEAST_INPUT_CLASS_DENIED_CODE, `Input class '${input.inputClass}' is not permitted for frontier dispatch.`);
    }

    if (input.estimatedCostUsd > policy.remainingBudgetUsd || policy.remainingBudgetUsd <= 0) {
      return refuse(FEAST_BUDGET_EXHAUSTED_CODE, 'Remaining frontier cost budget is insufficient.');
    }

    const frontier = this.pickFrontier(input.role, input.preferredFrontierProvider);
    if (!frontier) {
      return refuse(FEAST_DESTINATION_DENIED_CODE, 'No online frontier teacher agent available.');
    }

    if (!policy.permittedDestinations.includes(frontier.providerId.toLowerCase())) {
      return refuse(
        FEAST_DESTINATION_DENIED_CODE,
        `Frontier destination '${frontier.providerId}' is not in permittedDestinations.`,
      );
    }

    return {
      action: 'frontier',
      frontierCalled: false, // caller flips true only after actually invoking the provider
      selectedMachineId: frontier.machineId,
      providerId: frontier.providerId,
      model: frontier.model,
      reason:
        input.retriesSoFar >= policy.escalateAfterRetries
          ? `Escalated to frontier teacher after ${input.retriesSoFar} local stalls.`
          : 'Routed to frontier teacher role.',
      trainingReusePermitted,
      exportPermitted,
    };
  }

  /**
   * Executes a task through the fail-closed gate: `invokeFrontier` is NEVER called when the gate
   * refuses, stays local, or pauses.
   */
  async dispatchWithGate<T>(
    input: FeastRouteTaskInput,
    handlers: {
      invokeFrontier: (decision: FeastRouteDecision) => Promise<T>;
      invokeLocal?: (decision: FeastRouteDecision) => Promise<T>;
    },
  ): Promise<{ decision: FeastRouteDecision; result?: T }> {
    const decision = this.routeTask(input);
    if (decision.action === 'frontier') {
      const policy = this.policies.get(input.workspaceId)!;
      policy.remainingBudgetUsd = Math.max(0, Number((policy.remainingBudgetUsd - input.estimatedCostUsd).toFixed(6)));
      const result = await handlers.invokeFrontier({ ...decision, frontierCalled: true });
      return { decision: { ...decision, frontierCalled: true }, result };
    }
    if (decision.action === 'local' && handlers.invokeLocal) {
      const result = await handlers.invokeLocal(decision);
      return { decision, result };
    }
    return { decision };
  }
}
