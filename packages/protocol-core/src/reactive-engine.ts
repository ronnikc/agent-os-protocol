// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Zero-Token Reactive Behavior Tree & Priority Rule Engine
 * (`@agent-os-protocol/protocol-core` — Phase 21 Sprint 21.0.0 / AO-21A).
 *
 * Evaluates incoming workspace, webhook, Lobby, and FinOps events locally at **0 LLM tokens**
 * strictly inside `ExecutionGovernancePipeline` (after Stage 1 Mandate/Policy/OPA/Delegation
 * safety gates and Stage 2 Prompt Firewall, and before waking any language model).
 */

import { createHash } from 'node:crypto';
import type { UnifiedFinOpsCostLedger } from './cost-ledger.js';
import { canonicalDecisionJson, type DecisionReceipt } from './decision-receipts.js';
import type { DelegationChain } from './delegation-chains.js';
import type { ExecutionGovernancePipeline } from './execution-pipeline.js';
import type { ExecutionTier, ExecutionTraceDebugger } from './trace-debugger.js';

export const REACTIVE_RULESET_SCHEMA = 'agent-os-reactive-ruleset/v1' as const;
export const REACTIVE_TICK_LIMIT_EXCEEDED_CODE = 'REACTIVE_TICK_LIMIT_EXCEEDED' as const;
export const DEFAULT_MAX_TICKS_PER_EVENT = 64;

export type ReactiveConditionOp =
  | 'eq'
  | 'neq'
  | 'in'
  | 'prefix'
  | 'glob'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'exists';

export interface BehaviorSequenceNode {
  kind: 'sequence';
  id: string;
  children: BehaviorNode[];
}

export interface BehaviorSelectorNode {
  kind: 'selector';
  id: string;
  children: BehaviorNode[];
}

export interface BehaviorConditionNode {
  kind: 'condition';
  id: string;
  field: string;
  op: ReactiveConditionOp;
  value?: unknown;
}

export interface BehaviorActionNode {
  kind: 'action';
  id: string;
  action: string;
  resource?: string;
  mutating?: boolean;
  handlerId: string;
  estimatedSavedUsd?: number;
}

export interface BehaviorEscalateNode {
  kind: 'escalate_to_llm';
  id: string;
  reason: string;
  targetAgent?: string;
}

export type BehaviorNode =
  | BehaviorSequenceNode
  | BehaviorSelectorNode
  | BehaviorConditionNode
  | BehaviorActionNode
  | BehaviorEscalateNode;

export interface ReactiveRule {
  id: string;
  name: string;
  priority: number;
  enabled?: boolean;
  eventTypes: string[];
  tree: BehaviorNode;
}

export interface ReactiveRuleSet {
  schema: typeof REACTIVE_RULESET_SCHEMA;
  version: number;
  name: string;
  maxTicksPerEvent?: number;
  rules: ReactiveRule[];
}

export interface ReactiveEvent {
  eventId: string;
  eventType: string;
  source: string;
  resource: string;
  payload: Record<string, unknown>;
  actorId?: string;
  taskId?: string;
  sessionId?: string;
  decisionReceipt?: DecisionReceipt;
  delegationChain?: DelegationChain;
}

export type ReactiveActionHandler = (
  event: ReactiveEvent,
  node: BehaviorActionNode,
) => Promise<unknown> | unknown;

export interface ReactiveEngineOptions {
  ruleSet: ReactiveRuleSet;
  pipeline: ExecutionGovernancePipeline;
  handlers: Record<string, ReactiveActionHandler>;
  organizationId: string;
  lobbyId: string;
  agentId: string;
  costLedger?: UnifiedFinOpsCostLedger;
  traceDebugger?: ExecutionTraceDebugger;
  defaultEstimatedSavedUsd?: number;
}

export interface ReactiveEvaluationResult {
  eventId: string;
  outcome: 'handled_zero_token' | 'escalated_to_llm' | 'denied_by_safety' | 'tick_limit_exceeded' | 'no_match';
  executionTier: ExecutionTier;
  llmTokensUsed: 0;
  ruleSetDigest: string;
  matchedRuleId?: string;
  matchedNodeId?: string;
  ticks: number;
  durationMs: number;
  actionResult?: unknown;
  termsDigest?: string;
  refusalCode?: string;
  error?: string;
  escalationReason?: string;
  targetAgent?: string;
}

export function computeReactiveRuleSetDigest(ruleSet: ReactiveRuleSet): string {
  return createHash('sha256')
    .update(`agent-os-reactive-ruleset-v1:${canonicalDecisionJson(ruleSet)}`, 'utf8')
    .digest('hex');
}

function getFieldPath(event: ReactiveEvent, field: string): unknown {
  if (field === 'eventType') return event.eventType;
  if (field === 'source') return event.source;
  if (field === 'resource') return event.resource;
  const parts = field.startsWith('payload.') ? field.slice('payload.'.length).split('.') : field.split('.');
  let cur: unknown = event.payload;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function matchGlob(pattern: string, target: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/::DOUBLE_STAR::/g, '.*');
  return new RegExp(`^${escaped}$`).test(target);
}

function evaluateCondition(event: ReactiveEvent, node: BehaviorConditionNode): boolean {
  const actual = getFieldPath(event, node.field);
  switch (node.op) {
    case 'exists':
      return actual !== undefined && actual !== null;
    case 'eq':
      return actual === node.value;
    case 'neq':
      return actual !== node.value;
    case 'in':
      return Array.isArray(node.value) && node.value.includes(actual);
    case 'prefix':
      return typeof actual === 'string' && typeof node.value === 'string' && actual.startsWith(node.value);
    case 'glob':
      return typeof actual === 'string' && typeof node.value === 'string' && matchGlob(node.value, actual);
    case 'gt':
      return typeof actual === 'number' && typeof node.value === 'number' && actual > node.value;
    case 'gte':
      return typeof actual === 'number' && typeof node.value === 'number' && actual >= node.value;
    case 'lt':
      return typeof actual === 'number' && typeof node.value === 'number' && actual < node.value;
    case 'lte':
      return typeof actual === 'number' && typeof node.value === 'number' && actual <= node.value;
    default:
      return false;
  }
}

type NodeEvalStatus =
  | { status: 'success'; nodeId: string; actionResult?: unknown }
  | { status: 'failure' }
  | { status: 'escalate'; nodeId: string; reason: string; targetAgent?: string }
  | { status: 'denied'; nodeId: string; refusalCode: string; error: string; termsDigest?: string }
  | { status: 'tick_limit' };

export class ReactiveBehaviorEngine {
  private readonly ruleSet: ReactiveRuleSet;
  private readonly sortedRules: ReactiveRule[];
  private readonly ruleSetDigest: string;
  private readonly maxTicks: number;
  private readonly pipeline: ExecutionGovernancePipeline;
  private readonly handlers: Record<string, ReactiveActionHandler>;
  private readonly organizationId: string;
  private readonly lobbyId: string;
  private readonly agentId: string;
  private readonly costLedger?: UnifiedFinOpsCostLedger;
  private readonly traceDebugger?: ExecutionTraceDebugger;
  private readonly defaultEstimatedSavedUsd: number;

  constructor(options: ReactiveEngineOptions) {
    this.ruleSet = options.ruleSet;
    this.sortedRules = [...options.ruleSet.rules]
      .filter((r) => r.enabled !== false)
      .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
    this.ruleSetDigest = computeReactiveRuleSetDigest(options.ruleSet);
    this.maxTicks = Math.max(1, Math.min(options.ruleSet.maxTicksPerEvent ?? DEFAULT_MAX_TICKS_PER_EVENT, 512));
    this.pipeline = options.pipeline;
    this.handlers = options.handlers;
    this.organizationId = options.organizationId;
    this.lobbyId = options.lobbyId;
    this.agentId = options.agentId;
    this.costLedger = options.costLedger;
    this.traceDebugger = options.traceDebugger;
    this.defaultEstimatedSavedUsd = options.defaultEstimatedSavedUsd ?? 0.015;
  }

  getRuleSetDigest(): string {
    return this.ruleSetDigest;
  }

  listRules(): ReactiveRule[] {
    return this.sortedRules.map((r) => structuredClone(r));
  }

  async evaluate(event: ReactiveEvent): Promise<ReactiveEvaluationResult> {
    const startMs = performance.now();
    const state = { ticks: 0 };
    const sessionId = event.sessionId ?? `reactive_${event.eventId}`;

    const matchingRules = this.sortedRules.filter(
      (r) => r.eventTypes.includes('*') || r.eventTypes.includes(event.eventType),
    );

    for (const rule of matchingRules) {
      const outcome = await this.evalNode(rule.tree, event, state);
      const durationMs = Math.max(0, Number((performance.now() - startMs).toFixed(4)));

      if (outcome.status === 'tick_limit') {
        this.traceDebugger?.recordFrame({
          sessionId,
          organizationId: this.organizationId,
          lobbyId: this.lobbyId,
          agentId: this.agentId,
          taskId: event.taskId,
          stage: 'preflight_mandate_policy',
          callerKind: 'custom',
          executionTier: 'reactive-zero-token',
          action: `reactive:${rule.id}`,
          resource: event.resource,
          status: 'denied',
          durationMs,
          outputSummary: REACTIVE_TICK_LIMIT_EXCEEDED_CODE,
        });
        return {
          eventId: event.eventId,
          outcome: 'tick_limit_exceeded',
          executionTier: 'reactive-zero-token',
          llmTokensUsed: 0,
          ruleSetDigest: this.ruleSetDigest,
          matchedRuleId: rule.id,
          ticks: state.ticks,
          durationMs,
          refusalCode: REACTIVE_TICK_LIMIT_EXCEEDED_CODE,
          error: `Reactive evaluation exceeded maxTicksPerEvent (${this.maxTicks}).`,
        };
      }

      if (outcome.status === 'denied') {
        this.traceDebugger?.recordFrame({
          sessionId,
          organizationId: this.organizationId,
          lobbyId: this.lobbyId,
          agentId: this.agentId,
          taskId: event.taskId,
          stage: 'preflight_mandate_policy',
          callerKind: 'custom',
          executionTier: 'reactive-zero-token',
          action: `reactive:${rule.id}`,
          resource: event.resource,
          status: 'denied',
          durationMs,
          outputSummary: `${outcome.refusalCode}: ${outcome.error}`,
        });
        return {
          eventId: event.eventId,
          outcome: 'denied_by_safety',
          executionTier: 'reactive-zero-token',
          llmTokensUsed: 0,
          ruleSetDigest: this.ruleSetDigest,
          matchedRuleId: rule.id,
          matchedNodeId: outcome.nodeId,
          ticks: state.ticks,
          durationMs,
          termsDigest: outcome.termsDigest,
          refusalCode: outcome.refusalCode,
          error: outcome.error,
        };
      }

      if (outcome.status === 'escalate') {
        this.traceDebugger?.recordFrame({
          sessionId,
          organizationId: this.organizationId,
          lobbyId: this.lobbyId,
          agentId: this.agentId,
          taskId: event.taskId,
          stage: 'preflight_mandate_policy',
          callerKind: 'custom',
          executionTier: 'llm-decision',
          action: `reactive:escalate:${rule.id}`,
          resource: event.resource,
          status: 'allowed',
          durationMs,
          outputSummary: outcome.reason,
        });
        return {
          eventId: event.eventId,
          outcome: 'escalated_to_llm',
          executionTier: 'llm-decision',
          llmTokensUsed: 0,
          ruleSetDigest: this.ruleSetDigest,
          matchedRuleId: rule.id,
          matchedNodeId: outcome.nodeId,
          ticks: state.ticks,
          durationMs,
          escalationReason: outcome.reason,
          targetAgent: outcome.targetAgent,
        };
      }

      if (outcome.status === 'success') {
        this.traceDebugger?.recordFrame({
          sessionId,
          organizationId: this.organizationId,
          lobbyId: this.lobbyId,
          agentId: this.agentId,
          taskId: event.taskId,
          stage: 'confined_execution',
          callerKind: 'custom',
          executionTier: 'reactive-zero-token',
          action: `reactive:${rule.id}`,
          resource: event.resource,
          status: 'allowed',
          durationMs,
          tokenUsage: { inputTokens: 0, outputTokens: 0 },
          usdCost: 0,
          outputSummary: `Handled locally at 0 tokens by rule ${rule.id}`,
        });
        return {
          eventId: event.eventId,
          outcome: 'handled_zero_token',
          executionTier: 'reactive-zero-token',
          llmTokensUsed: 0,
          ruleSetDigest: this.ruleSetDigest,
          matchedRuleId: rule.id,
          matchedNodeId: outcome.nodeId,
          ticks: state.ticks,
          durationMs,
          actionResult: outcome.actionResult,
        };
      }
    }

    return {
      eventId: event.eventId,
      outcome: 'no_match',
      executionTier: 'llm-decision',
      llmTokensUsed: 0,
      ruleSetDigest: this.ruleSetDigest,
      ticks: state.ticks,
      durationMs: Math.max(0, Number((performance.now() - startMs).toFixed(4))),
    };
  }

  private async evalNode(
    node: BehaviorNode,
    event: ReactiveEvent,
    state: { ticks: number },
  ): Promise<NodeEvalStatus> {
    state.ticks += 1;
    if (state.ticks > this.maxTicks) {
      return { status: 'tick_limit' };
    }

    switch (node.kind) {
      case 'condition':
        return evaluateCondition(event, node) ? { status: 'success', nodeId: node.id } : { status: 'failure' };

      case 'escalate_to_llm':
        return {
          status: 'escalate',
          nodeId: node.id,
          reason: node.reason,
          targetAgent: node.targetAgent,
        };

      case 'sequence': {
        let lastResult: unknown;
        let lastNodeId = node.id;
        for (const child of node.children) {
          const res = await this.evalNode(child, event, state);
          if (res.status !== 'success') return res;
          lastResult = res.actionResult ?? lastResult;
          lastNodeId = res.nodeId;
        }
        return { status: 'success', nodeId: lastNodeId, actionResult: lastResult };
      }

      case 'selector': {
        for (const child of node.children) {
          const res = await this.evalNode(child, event, state);
          if (res.status !== 'failure') return res;
        }
        return { status: 'failure' };
      }

      case 'action': {
        const handler = this.handlers[node.handlerId];
        if (!handler) {
          return {
            status: 'denied',
            nodeId: node.id,
            refusalCode: 'REACTIVE_HANDLER_NOT_FOUND',
            error: `Reactive handler "${node.handlerId}" is not registered.`,
          };
        }

        const targetResource = node.resource ?? event.resource;
        const execResult = await this.pipeline.execute({
          callerKind: 'custom',
          action: node.action,
          resource: targetResource,
          terms: {
            reactiveNodeId: node.id,
            eventId: event.eventId,
            eventType: event.eventType,
            handlerId: node.handlerId,
            mutating: Boolean(node.mutating),
          },
          requireApproval: Boolean(node.mutating),
          decisionReceipt: event.decisionReceipt,
          execute: () => handler(event, node),
        });

        if (!execResult.ok) {
          return {
            status: 'denied',
            nodeId: node.id,
            refusalCode: execResult.code,
            error: execResult.error,
            termsDigest: execResult.termsDigest,
          };
        }

        const savedUsd = node.estimatedSavedUsd ?? this.defaultEstimatedSavedUsd;
        this.costLedger?.record({
          organizationId: this.organizationId,
          lobbyId: this.lobbyId,
          agentId: this.agentId,
          taskId: event.taskId,
          category: 'reactive_zero_token',
          modelOrAsset: `reactive:${node.handlerId}`,
          inputTokens: 0,
          outputTokens: 0,
          usdCost: 0,
          sponsoredSavingsUsd: savedUsd,
        });

        return { status: 'success', nodeId: node.id, actionResult: execResult.result };
      }
    }
  }
}
