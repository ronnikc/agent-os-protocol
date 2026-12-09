// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * AI-Assisted Skill Refinement & Distillation Engine.
 *
 * Transforms raw documentation, notes, or verbose drafts into crisp, high-signal SKILL.md
 * definitions with a side-by-side diff preview, token delta, and deterministic linter score.
 * Never auto-activates — callers explicitly accept the proposed revision via `edit`.
 */

import {
  buildSkillRefinementPrompt,
  computeSimpleDiff,
  deterministicRefineSkill,
  parseSkillMarkdown,
  redactSensitiveText,
  renderSkillMarkdown,
  validateSkillRecord,
  type AgentRuntimeAdapter,
  type ParsedSkillMarkdown,
  type SkillLintReport,
  type SkillRefinePreset,
} from '@agent-os-protocol/protocol-core';

export interface RefineSkillInput {
  slug: string;
  currentMarkdown: string;
  preset: SkillRefinePreset;
  instruction?: string;
  references?: Array<{ name: string; content: string }>;
  /** Optional model runner (hosted provider or local runtime adapter). When omitted, uses deterministic structural refiner. */
  runModel?: (systemPrompt: string, userPrompt: string) => Promise<string>;
}

export interface RefineSkillResult {
  ok: true;
  preset: SkillRefinePreset;
  usedModel: boolean;
  proposedMarkdown: string;
  parsed: ParsedSkillMarkdown;
  lint: SkillLintReport;
  diff: string;
  added: number;
  removed: number;
  beforeTokens: number;
  afterTokens: number;
  tokenDelta: number;
}

export interface RefineSkillError {
  ok: false;
  status: number;
  error: string;
}

function stripOuterFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:markdown|md)?\n([\s\S]*?)\n```$/i);
  return match ? match[1].trim() : trimmed;
}

/** Run one skill refinement pass and return a diff + lint preview without modifying state. */
export async function refineSkillDraft(input: RefineSkillInput): Promise<RefineSkillResult | RefineSkillError> {
  const current = String(input.currentMarkdown || '').trim();
  if (!current) return { ok: false, status: 400, error: 'Current skill markdown is required to refine.' };

  const beforeTokens = Math.ceil(current.length / 4);
  let rawProposed: string;
  let usedModel = false;

  if (input.runModel) {
    const { systemPrompt, userPrompt } = buildSkillRefinementPrompt(input);
    const modelReply = stripOuterFence(await input.runModel(systemPrompt, userPrompt));
    if (!modelReply || modelReply.startsWith('⚠')) {
      return { ok: false, status: 503, error: 'Skill refinement model did not return a valid draft.' };
    }
    if (redactSensitiveText(modelReply).redacted) {
      return { ok: false, status: 422, error: 'Refined output contained credential-like material and was discarded.' };
    }
    rawProposed = modelReply;
    usedModel = true;
  } else {
    rawProposed = deterministicRefineSkill(input);
  }

  const parsed = parseSkillMarkdown(rawProposed, input.slug);
  const canonical = renderSkillMarkdown({
    title: parsed.title || input.slug,
    slug: input.slug,
    version: 1,
    keywords: parsed.keywords,
    agents: parsed.agents,
    whenToUse: parsed.whenToUse,
    scope: parsed.scope || parsed.whenToUse,
    body: parsed.body,
    updatedAt: new Date().toISOString(),
  });

  const lint = validateSkillRecord({
    slug: input.slug,
    title: parsed.title,
    keywords: parsed.keywords,
    whenToUse: parsed.whenToUse,
    body: parsed.body,
    references: input.references,
  });

  const diffInfo = computeSimpleDiff(current, canonical);
  const afterTokens = Math.ceil(canonical.length / 4);

  return {
    ok: true,
    preset: input.preset,
    usedModel,
    proposedMarkdown: canonical,
    parsed,
    lint,
    diff: diffInfo.diff,
    added: diffInfo.added,
    removed: diffInfo.removed,
    beforeTokens,
    afterTokens,
    tokenDelta: afterTokens - beforeTokens,
  };
}

/** Helper to run a single refinement turn on a local AgentRuntimeAdapter (Claude CLI / Codex CLI / API). */
export async function runAdapterRefinement(
  adapter: AgentRuntimeAdapter,
  cwd: string,
  systemPrompt: string,
  userPrompt: string,
): Promise<string> {
  const handle = await adapter.startAgent({ cwd, systemPrompt, headless: true });
  let output = '';
  try {
    await adapter.sendInput(handle, { type: 'user', content: userPrompt });
    for await (const evt of adapter.readOutput(handle)) {
      if (evt.type === 'output' && evt.content) output += evt.content;
      if (evt.type === 'error' && evt.content) throw new Error(evt.content);
    }
  } finally {
    await adapter.stopAgent(handle).catch(() => {});
  }
  return output.trim();
}
