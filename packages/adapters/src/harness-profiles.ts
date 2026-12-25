// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Adaptive Harness Profiles & Model-Editable Working Context (`@agent-os/adapters`).
 *
 * - `structured`: Full typed workspace tool schemas (`read_file`, `write_file`, `edit_file`,
 *   `list_files`, `search_files`, `git_status`, `git_diff`, `run_shell`, `poll_shell_job`,
 *   `context_manage`, plus MCP / lobby tools) — default for local open-weights models.
 * - `minimal-shell`: Concise environment-only prompt + sandboxed shell (`run_shell`,
 *   `poll_shell_job`) + `context_manage` + room/MCP coordination tools — default for
 *   frontier cloud models.
 * - `auto`: Automatically selects `structured` for local open-weights providers
 *   (`unsloth-local`, `ollama-local`, `lmstudio-local`) and `minimal-shell` for frontier
 *   cloud providers (`anthropic-compatible`, `openai-compatible`, `gemini-compatible`).
 */

import type { CompletionMessage } from '@agent-os-protocol/protocol-core';
import type { LocalToolDefinition } from './local-tools.js';
import { LOCAL_OFFLINE_PROVIDER_IDS } from './resource-meter.js';

export type HarnessProfile = 'structured' | 'minimal-shell' | 'auto';
export type ResolvedHarnessProfile = 'structured' | 'minimal-shell';
export type ModelCapabilityTier = 'frontier' | 'mid-tier' | 'compact-local';

export interface AdaptiveExecutionPolicy {
  profile: ResolvedHarnessProfile;
  capabilityTier: ModelCapabilityTier;
  enablePerStepLlmReviewer: boolean;
  forceSubAgentSplitForSingleScope: boolean;
  trimPromptRitualBoosters: boolean;
  /** Non-negotiable governance boundaries — ALWAYS true regardless of model tier. */
  immutableGovernanceEnabled: true;
  deterministicVerifierGateEnabled: true;
}

const COMPACT_MODEL_RE = /(?:[:/-](?:1|2|3|4|7|8|9|12|14)b\b|\b(?:mini|nano|haiku|flash-lite|small|tiny)\b)/i;
const FRONTIER_MODEL_RE = /\b(?:claude-(?:opus|sonnet)-(?:4|5)|opus-(?:4|5)|sonnet-(?:4|5)|gpt-(?:4\.1|5|o3|o4)|o3(?:-pro)?|o4|gemini-(?:2\.5|3)(?:\.\d+)?-pro|gemini-4(?:\.\d+)?-(?:carbon|neon|pro))\b/i;

export function classifyModelCapabilityTier(
  providerId: string,
  modelId?: string,
): ModelCapabilityTier {
  const normProvider = (providerId ?? '').trim().toLowerCase();
  const normModel = (modelId ?? '').trim();

  if (LOCAL_OFFLINE_PROVIDER_IDS.has(normProvider) || COMPACT_MODEL_RE.test(normModel)) {
    return 'compact-local';
  }
  if (FRONTIER_MODEL_RE.test(normModel)) {
    return 'frontier';
  }
  if (
    normProvider === 'anthropic-compatible' ||
    normProvider === 'openai-compatible' ||
    normProvider === 'gemini-compatible' ||
    normProvider === 'xai-compatible' ||
    normProvider === 'meta-muse-compatible'
  ) {
    return normModel ? 'mid-tier' : 'frontier';
  }
  return 'mid-tier';
}

export function resolveAdaptiveExecutionPolicy(input: {
  requestedProfile?: HarnessProfile | string;
  providerId: string;
  modelId?: string;
}): AdaptiveExecutionPolicy {
  const capabilityTier = classifyModelCapabilityTier(input.providerId, input.modelId);
  const parsed = parseHarnessProfile(input.requestedProfile);
  const profile: ResolvedHarnessProfile =
    parsed === 'structured' || parsed === 'minimal-shell'
      ? parsed
      : capabilityTier === 'compact-local'
        ? 'structured'
        : 'minimal-shell';

  return {
    profile,
    capabilityTier,
    // Prefer deterministic TaskVerifierContract gates over expensive per-step LLM reviewers.
    enablePerStepLlmReviewer: false,
    forceSubAgentSplitForSingleScope: false,
    trimPromptRitualBoosters: capabilityTier === 'frontier',
    immutableGovernanceEnabled: true,
    deterministicVerifierGateEnabled: true,
  };
}

export function parseHarnessProfile(value?: string | null): HarnessProfile {
  const norm = (value ?? '').trim().toLowerCase();
  if (norm === 'structured') return 'structured';
  if (norm === 'minimal-shell') return 'minimal-shell';
  return 'auto';
}

export function resolveHarnessProfile(
  requested: HarnessProfile | string | undefined,
  providerId: string,
): ResolvedHarnessProfile {
  const parsed = parseHarnessProfile(requested);
  if (parsed === 'structured' || parsed === 'minimal-shell') return parsed;
  return LOCAL_OFFLINE_PROVIDER_IDS.has(providerId) ? 'structured' : 'minimal-shell';
}

export interface MinimalShellPromptInput {
  os: string;
  shellLabel: string;
  workspaceDir?: string;
  mode: 'local' | 'hosted';
  hasShell: boolean;
  extraNotes?: string;
}

/**
 * Compact (~150-word) environment-only prompt for `minimal-shell` mode so frontier models
 * reason directly against real shell/sandbox tools without redundant scaffolding prose.
 */
export function buildMinimalShellPrompt(input: MinimalShellPromptInput): string {
  const lines = [
    `[ADAPTIVE HARNESS: minimal-shell | mode=${input.mode}]`,
    `Environment: OS=${input.os}; Shell=${input.shellLabel}${input.workspaceDir ? `; Workspace=${input.workspaceDir}` : ''}.`,
    input.hasShell
      ? 'Use `run_shell` directly for file inspection, editing, searching, git, and tests. Choose `timeout_ms` appropriate to the command or set `background=true` and inspect with `poll_shell_job`.'
      : 'No shell is attached in this sandbox; use the provided repository and coordination tools.',
    'Monitor the per-turn `[meter: ...]` line. When context usage grows high, call `context_manage` (`list_turns`, `prune_tool_output`, or `compact_range`) to trim verbose old tool outputs while keeping recent turns intact.',
    'Report only verified tool outputs, file paths, exit codes, and commit SHAs. Never fabricate test runs or command results.',
  ];
  if (input.extraNotes) lines.push(input.extraNotes);
  return lines.join('\n');
}

export class WorkingContextManager {
  private readonly minProtectedTail: number;

  constructor(opts: { minProtectedTail?: number } = {}) {
    this.minProtectedTail = Math.max(1, opts.minProtectedTail ?? 2);
  }

  getToolDefinition(): LocalToolDefinition {
    return {
      name: 'context_manage',
      description:
        'Inspect or prune verbose historical tool outputs in your active working context to stay within context window and cost budgets without corrupting recent turns.',
      properties: {
        action: {
          type: 'string',
          description: 'Action: list_turns | prune_tool_output | compact_range',
        },
        index: {
          type: 'number',
          description: '0-based message index for prune_tool_output (must target a historical tool message)',
        },
        start_index: {
          type: 'number',
          description: 'Inclusive 0-based start index for compact_range',
        },
        end_index: {
          type: 'number',
          description: 'Inclusive 0-based end index for compact_range',
        },
        summary: {
          type: 'string',
          description: 'Short replacement summary to preserve key facts from pruned output',
        },
      },
      required: ['action'],
    };
  }

  execute(messages: CompletionMessage[], args: Record<string, unknown> = {}): string {
    const action = String(args.action ?? '').trim().toLowerCase();
    const maxMutableIndex = Math.max(-1, messages.length - 1 - this.minProtectedTail);

    if (action === 'list_turns') {
      const rows = messages.map((m, idx) => {
        const len = m.content?.length ?? 0;
        const estTokens = Math.ceil(len / 4);
        const preview = (m.content ?? '').replace(/\s+/g, ' ').slice(0, 72);
        const tag = m.role === 'tool' ? `tool:${m.name ?? 'unknown'}` : m.role;
        const lock = idx > maxMutableIndex ? ' [recent-protected]' : '';
        return `[${idx}] ${tag} (${len} chars, ~${estTokens} tok)${lock}: ${preview}`;
      });
      return rows.length > 0 ? rows.join('\n') : '(empty context)';
    }

    if (action === 'prune_tool_output') {
      const idx = Number(args.index);
      if (!Number.isInteger(idx) || idx < 0 || idx >= messages.length) {
        return `Error: invalid message index (${String(args.index)}).`;
      }
      if (idx > maxMutableIndex) {
        return `Error: message [${idx}] is inside the protected recent tail (last ${this.minProtectedTail} messages).`;
      }
      const msg = messages[idx];
      if (msg.role !== 'tool') {
        return `Error: message [${idx}] has role "${msg.role}"; only historical tool outputs can be pruned.`;
      }
      const beforeChars = msg.content.length;
      const summary = String(args.summary ?? '').trim() || `pruned ${msg.name ?? 'tool'} output`;
      msg.content = `[context_manage pruned ${beforeChars} chars from ${msg.name ?? 'tool'}: ${summary.slice(0, 240)}]`;
      const savedChars = Math.max(0, beforeChars - msg.content.length);
      return `Pruned message [${idx}] (${msg.name ?? 'tool'}): freed ${savedChars} chars (~${Math.ceil(savedChars / 4)} tokens).`;
    }

    if (action === 'compact_range') {
      const start = Number(args.start_index);
      const end = Number(args.end_index);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end >= messages.length) {
        return `Error: invalid range [${String(args.start_index)}..${String(args.end_index)}].`;
      }
      const summary = String(args.summary ?? '').trim() || 'compacted historical tool output';
      let prunedCount = 0;
      let savedChars = 0;
      const cappedEnd = Math.min(end, maxMutableIndex);
      for (let i = start; i <= cappedEnd; i++) {
        const msg = messages[i];
        if (msg.role !== 'tool') continue;
        const beforeChars = msg.content.length;
        if (beforeChars <= 160 && msg.content.startsWith('[context_manage')) continue;
        msg.content = `[context_manage compacted ${beforeChars} chars from ${msg.name ?? 'tool'}: ${summary.slice(0, 200)}]`;
        savedChars += Math.max(0, beforeChars - msg.content.length);
        prunedCount++;
      }
      return `Compacted ${prunedCount} historical tool output(s) in [${start}..${cappedEnd}]: freed ${savedChars} chars (~${Math.ceil(savedChars / 4)} tokens).`;
    }

    return `Error: unknown context_manage action "${action}". Expected list_turns | prune_tool_output | compact_range.`;
  }
}
