// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 32 (AO-32B) — Prompt-Cache Stability, Per-Model Automatic Compaction,
 * Attachment-Syntax Sanitization, Deleted-File Hygiene & Session History Integrity.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { CompletionMessage } from '@agent-os-protocol/protocol-core';

export interface CacheStablePromptResult {
  /** Immutable static system prefix (never contains per-turn memory/task timestamps). */
  staticSystemPrompt: string;
  /** SHA-256 of staticSystemPrompt + canonical tool definitions for cache-hit verification. */
  prefixCacheKey: string;
  /** Dynamic per-turn context & memory deltas appended outside the static prefix. */
  trailingContextMessage?: CompletionMessage;
}

/**
 * Builds a prompt-cache-safe layout:
 * - Static system instructions + canonical sorted tool names stay byte-identical across turns
 *   (including when optional features like web search activate).
 * - Dynamic task context and memory updates are placed in a trailing delta block so
 *   provider prefix caches (Anthropic, Gemini, OpenAI) are never invalidated.
 */
export function buildCacheStablePrompt(input: {
  baseSystemPrompt: string;
  minimalShellPrompt?: string;
  toolNames?: readonly string[];
  dynamicTaskContext?: string;
  memoryUpdates?: Array<{ key: string; version: number; content: string }>;
}): CacheStablePromptResult {
  const staticSystemPrompt = [input.baseSystemPrompt.trim(), input.minimalShellPrompt?.trim()]
    .filter(Boolean)
    .join('\n\n');

  const stableTools = [...(input.toolNames ?? [])].sort().join(',');
  const prefixCacheKey = createHash('sha256')
    .update(`prefix-v1\0${staticSystemPrompt}\0${stableTools}`)
    .digest('hex');

  const dynamicParts: string[] = [];
  if (input.dynamicTaskContext?.trim()) {
    dynamicParts.push(`[DYNAMIC_TASK_CONTEXT]\n${input.dynamicTaskContext.trim()}`);
  }
  if (input.memoryUpdates && input.memoryUpdates.length > 0) {
    const latestOnly = deduplicateMemoryUpdates(input.memoryUpdates);
    dynamicParts.push(
      `[MEMORY_DELTA]\n${latestOnly.map((m) => `- ${m.key}@v${m.version}: ${m.content}`).join('\n')}`,
    );
  }

  return {
    staticSystemPrompt,
    prefixCacheKey,
    ...(dynamicParts.length > 0
      ? {
          trailingContextMessage: {
            role: 'user' as const,
            content: dynamicParts.join('\n\n'),
          },
        }
      : {}),
  };
}

/** Keeps only the highest-version record for each memory key (prevents stale memory bloat after compaction). */
export function deduplicateMemoryUpdates<T extends { key: string; version: number }>(entries: T[]): T[] {
  const latest = new Map<string, T>();
  for (const entry of entries) {
    const prev = latest.get(entry.key);
    if (!prev || entry.version >= prev.version) {
      latest.set(entry.key, entry);
    }
  }
  return [...latest.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Escapes tool outputs that quote internal harness attachment/control tags
 * (e.g. `<ATTACHMENT_BLOCK>`, `<SYSTEM_MESSAGE>`, `[ATTACH:...]`) so untrusted tool stdout
 * can never spoof attachments or break session parsing.
 */
export function sanitizeToolOutputAttachmentSyntax(rawOutput: string): string {
  return rawOutput
    .replace(/<(\/?(?:ATTACHMENT|ATTACHMENT_BLOCK|SYSTEM_MESSAGE|TOOL_ATTACHMENT)\b[^>]*)>/gi, '&lt;$1&gt;')
    .replace(/\[ATTACH:([^\]]+)\]/gi, '[QUOTED_ATTACH:$1]');
}

export interface ModelCompactionProfile {
  contextWindowTokens: number;
  autoCompactRatio: number;
  targetPostCompactRatio: number;
}

const DEFAULT_MODEL_COMPACTION_PROFILES: Array<{ match: RegExp; profile: ModelCompactionProfile }> = [
  { match: /gemini-4|gemini-2\.5|gemini-3/i, profile: { contextWindowTokens: 1_000_000, autoCompactRatio: 0.72, targetPostCompactRatio: 0.45 } },
  { match: /claude-(?:opus|sonnet|haiku)-4/i, profile: { contextWindowTokens: 200_000, autoCompactRatio: 0.75, targetPostCompactRatio: 0.45 } },
  { match: /gpt-5|gpt-4\.1|o3|o4/i, profile: { contextWindowTokens: 200_000, autoCompactRatio: 0.75, targetPostCompactRatio: 0.45 } },
  { match: /llama|qwen|mistral|gemma|deepseek|local/i, profile: { contextWindowTokens: 32_768, autoCompactRatio: 0.65, targetPostCompactRatio: 0.40 } },
];

export function resolveModelCompactionProfile(modelId: string, overrideWindow?: number): ModelCompactionProfile {
  for (const entry of DEFAULT_MODEL_COMPACTION_PROFILES) {
    if (entry.match.test(modelId)) {
      return {
        ...entry.profile,
        ...(overrideWindow ? { contextWindowTokens: overrideWindow } : {}),
      };
    }
  }
  return {
    contextWindowTokens: overrideWindow ?? 128_000,
    autoCompactRatio: 0.75,
    targetPostCompactRatio: 0.45,
  };
}

export function estimateHistoryTokens(messages: readonly CompletionMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += (m.content?.length ?? 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0) + 16;
  }
  return Math.ceil(chars / 4);
}

export interface CompactionRunResult {
  mode: 'automatic' | 'manual';
  compacted: boolean;
  beforeTokens: number;
  afterTokens: number;
  thresholdTokens: number;
  droppedMessages: number;
  deletedFilesNoted: string[];
  messages: CompletionMessage[];
}

/**
 * Measures context usage BEFORE trimming history, keeps automatic vs. manual compaction
 * cleanly separated, deduplicates superseded memory blocks, preserves screenshot-free history
 * stability (replaces inline oversized base64 screenshots with compact placeholders instead of
 * invalidating the session), and annotates references to deleted files cleanly.
 */
export function compactConversationHistory(input: {
  messages: CompletionMessage[];
  modelId: string;
  mode: 'automatic' | 'manual';
  contextWindowOverride?: number;
  keepRecentMessages?: number;
  referencedFilePaths?: string[];
  fileExistsFn?: (path: string) => boolean;
}): CompactionRunResult {
  const profile = resolveModelCompactionProfile(input.modelId, input.contextWindowOverride);
  const thresholdTokens = Math.floor(profile.contextWindowTokens * profile.autoCompactRatio);
  const beforeTokens = estimateHistoryTokens(input.messages);

  if (input.mode === 'automatic' && beforeTokens < thresholdTokens) {
    return {
      mode: 'automatic',
      compacted: false,
      beforeTokens,
      afterTokens: beforeTokens,
      thresholdTokens,
      droppedMessages: 0,
      deletedFilesNoted: [],
      messages: [...input.messages],
    };
  }

  const keepRecent = Math.max(2, input.keepRecentMessages ?? 6);
  const existsCheck = input.fileExistsFn ?? ((p: string) => existsSync(p));
  const deletedFilesNoted = (input.referencedFilePaths ?? []).filter((p) => {
    try {
      return !existsCheck(p);
    } catch {
      return true;
    }
  });

  // Replace huge inline base64 screenshot payloads so a single screenshot never invalidates the session
  const cleaned = input.messages.map((m) => {
    if (typeof m.content === 'string' && m.content.includes('data:image/') && m.content.length > 4096) {
      return {
        ...m,
        content: m.content.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{512,}/gi, '[SCREENSHOT_COMPACTED_PLACEHOLDER]'),
      };
    }
    return m;
  });

  // Keep only the latest [MEMORY_DELTA] message in older history
  let latestMemoryIdx = -1;
  for (let i = cleaned.length - 1; i >= 0; i -= 1) {
    if (cleaned[i]?.content?.includes('[MEMORY_DELTA]')) {
      latestMemoryIdx = i;
      break;
    }
  }

  const deduped = cleaned.filter((m, idx) => {
    if (m.content?.includes('[MEMORY_DELTA]') && idx !== latestMemoryIdx) return false;
    return true;
  });

  if (deduped.length <= keepRecent) {
    const afterTokens = estimateHistoryTokens(deduped);
    return {
      mode: input.mode,
      compacted: afterTokens < beforeTokens || deletedFilesNoted.length > 0,
      beforeTokens,
      afterTokens,
      thresholdTokens,
      droppedMessages: input.messages.length - deduped.length,
      deletedFilesNoted,
      messages: deduped,
    };
  }

  const older = deduped.slice(0, deduped.length - keepRecent);
  const recent = deduped.slice(deduped.length - keepRecent);

  const summaryLines = [
    `[COMPACTED_HISTORY mode=${input.mode} dropped=${older.length} prior_tokens=${beforeTokens}]`,
    ...older
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .slice(-6)
      .map((m) => `- ${m.role}: ${(m.content ?? '').replace(/\s+/g, ' ').slice(0, 140)}`),
  ];
  if (deletedFilesNoted.length > 0) {
    summaryLines.push(
      `[FILES_DELETED_SINCE_MENTION]: ${deletedFilesNoted.join(', ')} (do not assume prior contents still exist on disk)`,
    );
  }

  const compactedMessages: CompletionMessage[] = [
    { role: 'user', content: summaryLines.join('\n') },
    ...recent,
  ];
  const afterTokens = estimateHistoryTokens(compactedMessages);

  return {
    mode: input.mode,
    compacted: true,
    beforeTokens,
    afterTokens,
    thresholdTokens,
    droppedMessages: older.length,
    deletedFilesNoted,
    messages: compactedMessages,
  };
}

/**
 * Fail-closed session resume validator: refuses to resume when expected history is missing/corrupted
 * instead of silently continuing with an amnesiac blank session.
 */
export function assertSessionHistoryIntact(input: {
  sessionId: string;
  expectedTurnCount: number;
  loadedMessages: CompletionMessage[] | null | undefined;
}): void {
  if (!Array.isArray(input.loadedMessages)) {
    throw new Error(`SESSION_HISTORY_MISSING: Session "${input.sessionId}" has no persisted history.`);
  }
  if (input.expectedTurnCount > 0 && input.loadedMessages.length === 0) {
    throw new Error(
      `SESSION_HISTORY_MISSING: Session "${input.sessionId}" expected ${input.expectedTurnCount} turns but loaded 0 messages.`,
    );
  }
}
