// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Expanded Bring-Your-Own-Agent (BYOA) Framework Harnesses (Phase 31 / AO-31B):
 * Drop-in fail-closed `DecisionReceipt` wrappers for Mastra, LlamaIndex.TS,
 * Microsoft Agent Framework, and AWS Strands alongside our existing Vercel AI,
 * OpenAI Agents, Claude SDK, and LangGraph adapters.
 */

import type { DecisionReceipt } from '@agent-os-protocol/protocol-core';
import { wrapGovernedTool, type AgentOsGovernanceBridge } from './index.js';

export type ByoaFrameworkId =
  | 'mastra'
  | 'llamaindex'
  | 'microsoft-agent'
  | 'aws-strands';

export interface ByoaToolDescriptor<TArgs extends Record<string, unknown>, TResult> {
  id: string;
  description: string;
  execute: (args: TArgs) => Promise<TResult> | TResult;
}

export function wrapByoaFrameworkTool<TArgs extends Record<string, unknown>, TResult>(
  framework: ByoaFrameworkId,
  bridge: AgentOsGovernanceBridge,
  tool: ByoaToolDescriptor<TArgs, TResult>,
) {
  const governed = wrapGovernedTool<TArgs, TResult>({
    bridge,
    toolName: `${framework}:${tool.id}`,
    category: `byoa_${framework}`,
    execute: tool.execute,
  });
  return {
    id: tool.id,
    framework,
    description: tool.description,
    execute: (args: TArgs, meta?: { decisionReceipt?: DecisionReceipt }) => governed(args, meta),
  };
}

export const wrapMastraTool = <TArgs extends Record<string, unknown>, TResult>(
  bridge: AgentOsGovernanceBridge,
  tool: ByoaToolDescriptor<TArgs, TResult>,
) => wrapByoaFrameworkTool('mastra', bridge, tool);

export const wrapLlamaIndexTool = <TArgs extends Record<string, unknown>, TResult>(
  bridge: AgentOsGovernanceBridge,
  tool: ByoaToolDescriptor<TArgs, TResult>,
) => wrapByoaFrameworkTool('llamaindex', bridge, tool);

export const wrapMicrosoftAgentTool = <TArgs extends Record<string, unknown>, TResult>(
  bridge: AgentOsGovernanceBridge,
  tool: ByoaToolDescriptor<TArgs, TResult>,
) => wrapByoaFrameworkTool('microsoft-agent', bridge, tool);

export const wrapStrandsTool = <TArgs extends Record<string, unknown>, TResult>(
  bridge: AgentOsGovernanceBridge,
  tool: ByoaToolDescriptor<TArgs, TResult>,
) => wrapByoaFrameworkTool('aws-strands', bridge, tool);
