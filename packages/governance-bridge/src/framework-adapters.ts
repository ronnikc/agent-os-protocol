// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Drop-In Framework Middleware Adapters (`@agent-os-protocol/governance-bridge` — Phase 27 / AO-27B).
 *
 * Zero extra runtime dependencies: uses structural TypeScript interfaces compatible with:
 *  - Vercel AI SDK (`wrapVercelAiTools`)
 *  - OpenAI Agents SDK (`createOpenAiAgentGuardrail`)
 *  - Anthropic Claude Agent SDK / Claude Code (`createClaudePreToolHook`)
 *  - LangGraph.js (`createLangGraphToolGuard`)
 */

import type { HybridDecisionReceipt } from '@agent-os-protocol/protocol-core';
import type { AgentOsGovernanceBridge } from './index.js';

export interface FrameworkAdapterCommonOptions {
  /** Tool names explicitly permitted without human DecisionReceipt (strictly read-only tools). */
  readOnlyTools?: readonly string[];
  /** Optional receipt resolver (e.g. pulling from request metadata or async human approval). */
  resolveReceipt?: (ctx: {
    toolName: string;
    args: Record<string, unknown>;
  }) => Promise<HybridDecisionReceipt | undefined> | HybridDecisionReceipt | undefined;
  /** Optional category mapper (defaults to `'tool_execution'`). */
  category?: string;
}

export interface VercelAiToolLike<TArgs = Record<string, unknown>, TResult = unknown> {
  description?: string;
  parameters?: unknown;
  execute: (args: TArgs, context?: Record<string, unknown>) => Promise<TResult> | TResult;
}

/**
 * Wraps a Vercel AI SDK tool map (`{ deployProd: tool({ ... }), readLogs: tool({ ... }) }`)
 * so every non-read-only tool fails closed unless a verified Agent OS `DecisionReceipt` is supplied.
 */
export function wrapVercelAiTools<
  TTools extends Record<string, VercelAiToolLike<any, any>>,
>(
  bridge: AgentOsGovernanceBridge,
  tools: TTools,
  options: FrameworkAdapterCommonOptions = {},
): TTools {
  const readOnly = new Set((options.readOnlyTools ?? []).map((t) => t.trim()));
  const wrapped: Record<string, VercelAiToolLike<any, any>> = {};

  for (const [toolName, toolDef] of Object.entries(tools)) {
    wrapped[toolName] = {
      ...toolDef,
      async execute(args: Record<string, unknown>, context?: Record<string, unknown>) {
        if (readOnly.has(toolName)) {
          return toolDef.execute(args, context);
        }
        const metaReceipt =
          (context?.decisionReceipt as HybridDecisionReceipt | undefined) ??
          (await options.resolveReceipt?.({ toolName, args }));
        const approval = await bridge.requireApproval({
          title: `Vercel AI tool: ${toolName}`,
          category: options.category ?? 'tool_execution',
          terms: { framework: 'vercel-ai', tool: toolName, args },
          decisionReceipt: metaReceipt,
        });
        if (!approval.ok) {
          throw new Error(`${approval.code}: ${approval.error}`);
        }
        return toolDef.execute(args, context);
      },
    };
  }

  return wrapped as TTools;
}

export interface OpenAiGuardrailOutput {
  tripwireTriggered: boolean;
  outputInfo: {
    ok: boolean;
    toolName: string;
    termsDigest?: string;
    code?: string;
    reason?: string;
  };
}

/**
 * Creates an OpenAI Agents SDK compatible tool guardrail (`tripwireTriggered: true` on any
 * unapproved mutating tool invocation, active kill-switch, or tripped circuit breaker).
 */
export function createOpenAiAgentGuardrail(
  bridge: AgentOsGovernanceBridge,
  options: FrameworkAdapterCommonOptions = {},
): {
  name: string;
  execute: (input: {
    toolName: string;
    args: Record<string, unknown>;
    decisionReceipt?: HybridDecisionReceipt;
  }) => Promise<OpenAiGuardrailOutput>;
} {
  const readOnly = new Set((options.readOnlyTools ?? []).map((t) => t.trim()));
  return {
    name: 'agent-os-governance-guardrail',
    async execute(input) {
      if (readOnly.has(input.toolName)) {
        return {
          tripwireTriggered: false,
          outputInfo: { ok: true, toolName: input.toolName },
        };
      }
      const receipt =
        input.decisionReceipt ??
        (await options.resolveReceipt?.({ toolName: input.toolName, args: input.args }));
      const approval = await bridge.requireApproval({
        title: `OpenAI Agents tool: ${input.toolName}`,
        category: options.category ?? 'tool_execution',
        terms: { framework: 'openai-agents', tool: input.toolName, args: input.args },
        decisionReceipt: receipt,
      });
      if (!approval.ok) {
        return {
          tripwireTriggered: true,
          outputInfo: {
            ok: false,
            toolName: input.toolName,
            termsDigest: approval.termsDigest,
            code: approval.code,
            reason: approval.error,
          },
        };
      }
      return {
        tripwireTriggered: false,
        outputInfo: {
          ok: true,
          toolName: input.toolName,
          termsDigest: approval.termsDigest,
        },
      };
    },
  };
}

export interface ClaudePreToolHookInput {
  tool_name: string;
  tool_input: Record<string, unknown>;
  decision_receipt?: HybridDecisionReceipt;
}

export interface ClaudePreToolHookDecision {
  decision: 'allow' | 'block';
  reason: string;
  termsDigest?: string;
  code?: string;
}

/**
 * Creates an Anthropic Claude Code / Claude Agent SDK `PreToolUse` hook evaluator returning
 * deterministic `{ decision: 'allow' | 'block', reason, termsDigest, code }`.
 */
export function createClaudePreToolHook(
  bridge: AgentOsGovernanceBridge,
  options: FrameworkAdapterCommonOptions = {},
): (event: ClaudePreToolHookInput) => Promise<ClaudePreToolHookDecision> {
  const readOnly = new Set((options.readOnlyTools ?? []).map((t) => t.trim()));
  return async (event: ClaudePreToolHookInput) => {
    if (readOnly.has(event.tool_name)) {
      return { decision: 'allow', reason: `Tool "${event.tool_name}" is in readOnlyTools allowlist.` };
    }
    const receipt =
      event.decision_receipt ??
      (await options.resolveReceipt?.({ toolName: event.tool_name, args: event.tool_input }));
    const approval = await bridge.requireApproval({
      title: `Claude PreToolUse: ${event.tool_name}`,
      category: options.category ?? 'tool_execution',
      terms: { framework: 'claude-sdk', tool: event.tool_name, args: event.tool_input },
      decisionReceipt: receipt,
    });
    if (!approval.ok) {
      return {
        decision: 'block',
        code: approval.code,
        termsDigest: approval.termsDigest,
        reason: approval.error,
      };
    }
    return {
      decision: 'allow',
      termsDigest: approval.termsDigest,
      reason: `Verified DecisionReceipt (${approval.receipt.payload_digest.slice(0, 16)}...).`,
    };
  };
}

export interface LangGraphToolCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
  decisionReceipt?: HybridDecisionReceipt;
}

/**
 * Wraps a LangGraph.js tool executor function so every tool-node call is fail-closed governed.
 */
export function createLangGraphToolGuard<TResult = unknown>(
  bridge: AgentOsGovernanceBridge,
  executor: (call: LangGraphToolCall) => Promise<TResult> | TResult,
  options: FrameworkAdapterCommonOptions = {},
): (
  call: LangGraphToolCall,
) => Promise<
  | { ok: true; toolCallId?: string; result: TResult; termsDigest?: string }
  | { ok: false; toolCallId?: string; code: string; error: string; termsDigest: string }
> {
  const readOnly = new Set((options.readOnlyTools ?? []).map((t) => t.trim()));
  return async (call: LangGraphToolCall) => {
    if (readOnly.has(call.name)) {
      const result = await executor(call);
      return { ok: true, toolCallId: call.id, result };
    }
    const receipt =
      call.decisionReceipt ??
      (await options.resolveReceipt?.({ toolName: call.name, args: call.args }));
    const approval = await bridge.requireApproval({
      title: `LangGraph tool: ${call.name}`,
      category: options.category ?? 'tool_execution',
      terms: { framework: 'langgraph', tool: call.name, args: call.args },
      decisionReceipt: receipt,
    });
    if (!approval.ok) {
      return {
        ok: false,
        toolCallId: call.id,
        code: approval.code,
        error: approval.error,
        termsDigest: approval.termsDigest,
      };
    }
    const result = await executor(call);
    return { ok: true, toolCallId: call.id, result, termsDigest: approval.termsDigest };
  };
}
