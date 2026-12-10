// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Deterministic Roster Quality Auditor & IDF-Weighted Specialist Router
 * (`@agent-os-protocol/protocol-core` — Phase 24 / AO-24B & AO-24E).
 *
 * Enforces zero-bloat roster governance across the 100-agent x 100-skill catalog:
 *   - Required agent metadata (`Title`, `Keywords`, `Scope`)
 *   - Zero dangling skill references (`ROSTER_DANGLING_SKILL_REF`)
 *   - Zero orphan bundled skills (`ROSTER_ORPHAN_SKILL`)
 *   - Valid Team Preset agent slugs (`ROSTER_UNKNOWN_PRESET_AGENT`)
 *   - Pairwise Jaccard scope/keyword overlap ceiling (`ROSTER_EXCESSIVE_OVERLAP`)
 *   - Canonical SHA-256 `rosterAuditSha256`
 *   - Deterministic IDF-weighted `routeTaskAcrossRoster()` for SmartDispatcher-100
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalDecisionJson } from './decision-receipts.js';

export const ROSTER_DANGLING_SKILL_REF_CODE = 'ROSTER_DANGLING_SKILL_REF' as const;
export const ROSTER_ORPHAN_SKILL_CODE = 'ROSTER_ORPHAN_SKILL' as const;
export const ROSTER_EXCESSIVE_OVERLAP_CODE = 'ROSTER_EXCESSIVE_OVERLAP' as const;
export const ROSTER_UNKNOWN_PRESET_AGENT_CODE = 'ROSTER_UNKNOWN_PRESET_AGENT' as const;
export const ROSTER_SCHEMA_INVALID_CODE = 'ROSTER_SCHEMA_INVALID' as const;
export const SMART_DISPATCH_PRECISION_BELOW_THRESHOLD_CODE = 'SMART_DISPATCH_PRECISION_BELOW_THRESHOLD' as const;

export type RosterViolationCode =
  | typeof ROSTER_DANGLING_SKILL_REF_CODE
  | typeof ROSTER_ORPHAN_SKILL_CODE
  | typeof ROSTER_EXCESSIVE_OVERLAP_CODE
  | typeof ROSTER_UNKNOWN_PRESET_AGENT_CODE
  | typeof ROSTER_SCHEMA_INVALID_CODE;

export interface ParsedRosterAgent {
  slug: string;
  title: string;
  scope: string;
  keywords: string[];
  skills: string[];
  tokens: string[];
}

export interface ParsedRosterSkill {
  slug: string;
  title: string;
  keywords: string[];
  declaredAgents: string[];
  boundAgents: string[];
}

export interface RosterAuditViolation {
  code: RosterViolationCode;
  subject: string;
  detail: string;
}

export interface RosterOverlapPair {
  agentA: string;
  agentB: string;
  jaccard: number;
}

export interface RosterAuditReport {
  schemaVersion: 'agent-os-roster-audit/v1';
  ok: boolean;
  agentCount: number;
  skillCount: number;
  presetCount: number;
  maxJaccardOverlapAllowed: number;
  maxObservedOverlap: RosterOverlapPair | null;
  violations: RosterAuditViolation[];
  agents: ParsedRosterAgent[];
  skills: ParsedRosterSkill[];
  rosterAuditSha256: string;
}

export interface RosterRouteCandidate {
  slug: string;
  title: string;
  score: number;
  matchedTokens: string[];
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'across', 'all', 'per', 'via', 'using', 'based', 'only',
]);

function parseMetaLine(text: string, key: string): string {
  const rx = new RegExp(`^${key}:\\s*(.+)$`, 'mi');
  const m = rx.exec(text);
  return m ? m[1]!.trim() : '';
}

function tokenizeText(input: string): string[] {
  const raw = input
    .toLowerCase()
    .split(/[^a-z0-9-]+/)
    .map((t) => t.replace(/^-+|-+$/g, ''))
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
  const out = new Set<string>();
  for (const tok of raw) {
    out.add(tok);
    if (tok.includes('-')) {
      for (const part of tok.split('-')) {
        if (part.length >= 2 && !STOP_WORDS.has(part)) out.add(part);
      }
    }
  }
  return [...out].sort();
}

function parseAvailableSkills(text: string): string[] {
  const secMatch = /##\s+Available Skills([\s\S]*?)(?:\n##\s+|$)/.exec(text);
  if (!secMatch) return [];
  const skills = new Set<string>();
  for (const line of secMatch[1]!.split(/\r?\n/)) {
    const rowMatch = /^\|\s*`([a-z0-9-]+)`\s*\|/.exec(line.trim());
    if (rowMatch) skills.add(rowMatch[1]!);
  }
  return [...skills].sort();
}

export function auditAgentRoster(input: {
  rootDir: string;
  maxJaccardOverlap?: number;
}): RosterAuditReport {
  const maxJaccardOverlap = input.maxJaccardOverlap ?? 0.55;
  const agentsDir = join(input.rootDir, 'agent-os', 'sub-agents', 'agents');
  const skillsDir = join(input.rootDir, 'agent-os', 'sub-agents', 'skills');
  const presetsPath = join(input.rootDir, 'agent-os-panel', 'presets.json');

  const violations: RosterAuditViolation[] = [];

  const skillSlugs = existsSync(skillsDir)
    ? readdirSync(skillsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && existsSync(join(skillsDir, e.name, 'SKILL.md')))
        .map((e) => e.name)
        .sort()
    : [];
  const skillSet = new Set(skillSlugs);

  const agentFiles = existsSync(agentsDir)
    ? readdirSync(agentsDir)
        .filter((f) => f.endsWith('.md'))
        .sort()
    : [];

  const agents: ParsedRosterAgent[] = [];
  const skillUsedByAgents = new Map<string, Set<string>>();

  for (const file of agentFiles) {
    const slug = file.replace(/\.md$/, '');
    const raw = readFileSync(join(agentsDir, file), 'utf8');
    const title = parseMetaLine(raw, 'Title');
    const scope = parseMetaLine(raw, 'Scope');
    const keywordsRaw = parseMetaLine(raw, 'Keywords');
    const keywords = keywordsRaw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const skills = parseAvailableSkills(raw);

    if (!title) {
      violations.push({
        code: ROSTER_SCHEMA_INVALID_CODE,
        subject: slug,
        detail: `Agent '${slug}' is missing a 'Title:' metadata line.`,
      });
    }
    if (!scope) {
      violations.push({
        code: ROSTER_SCHEMA_INVALID_CODE,
        subject: slug,
        detail: `Agent '${slug}' is missing a 'Scope:' metadata line.`,
      });
    }
    if (keywords.length === 0) {
      violations.push({
        code: ROSTER_SCHEMA_INVALID_CODE,
        subject: slug,
        detail: `Agent '${slug}' has no 'Keywords:' entries.`,
      });
    }

    for (const ref of skills) {
      if (!skillSet.has(ref)) {
        violations.push({
          code: ROSTER_DANGLING_SKILL_REF_CODE,
          subject: slug,
          detail: `Agent '${slug}' references missing skill '${ref}'.`,
        });
      } else {
        if (!skillUsedByAgents.has(ref)) skillUsedByAgents.set(ref, new Set());
        skillUsedByAgents.get(ref)!.add(slug);
      }
    }

    const tokens = tokenizeText(`${slug} ${title} ${keywords.join(' ')} ${scope}`);
    agents.push({
      slug,
      title: title || slug,
      scope: scope || title || slug,
      keywords,
      skills,
      tokens,
    });
  }

  const agentSlugSet = new Set(agents.map((a) => a.slug));

  const skills: ParsedRosterSkill[] = [];
  for (const slug of skillSlugs) {
    const raw = readFileSync(join(skillsDir, slug, 'SKILL.md'), 'utf8');
    const title = parseMetaLine(raw, 'Title');
    const keywords = parseMetaLine(raw, 'Keywords')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const declaredAgents = parseMetaLine(raw, 'Agents')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const bound = new Set<string>([...(skillUsedByAgents.get(slug) ?? []), ...declaredAgents]);

    if (!title) {
      violations.push({
        code: ROSTER_SCHEMA_INVALID_CODE,
        subject: slug,
        detail: `Skill '${slug}' is missing a 'Title:' metadata line.`,
      });
    }
    if (bound.size === 0) {
      violations.push({
        code: ROSTER_ORPHAN_SKILL_CODE,
        subject: slug,
        detail: `Bundled skill '${slug}' is not bound to any specialist agent.`,
      });
    }

    skills.push({
      slug,
      title: title || slug,
      keywords,
      declaredAgents,
      boundAgents: [...bound].sort(),
    });
  }

  // Validate presets.json
  let presetCount = 0;
  const presetKeys: string[] = [];
  if (existsSync(presetsPath)) {
    const presets = JSON.parse(readFileSync(presetsPath, 'utf8')) as Record<
      string,
      { name?: string; agents?: string[] }
    >;
    const entries = Object.entries(presets);
    presetCount = entries.length;
    for (const [key, preset] of entries) {
      presetKeys.push(key);
      for (const aSlug of preset.agents ?? []) {
        if (!agentSlugSet.has(aSlug)) {
          violations.push({
            code: ROSTER_UNKNOWN_PRESET_AGENT_CODE,
            subject: key,
            detail: `Preset '${key}' references unknown agent slug '${aSlug}'.`,
          });
        }
      }
    }
  }

  // Pairwise Jaccard overlap across normalized (Keywords U Scope) sets (excluding slug name itself)
  const overlapSets = agents.map((a) => new Set(tokenizeText(`${a.keywords.join(' ')} ${a.scope}`)));
  let maxObservedOverlap: RosterOverlapPair | null = null;

  for (let i = 0; i < agents.length; i += 1) {
    const setA = overlapSets[i]!;
    for (let j = i + 1; j < agents.length; j += 1) {
      const setB = overlapSets[j]!;
      let intersection = 0;
      for (const t of setA) {
        if (setB.has(t)) intersection += 1;
      }
      const union = setA.size + setB.size - intersection;
      const jaccard = union > 0 ? Number((intersection / union).toFixed(4)) : 0;
      if (!maxObservedOverlap || jaccard > maxObservedOverlap.jaccard) {
        maxObservedOverlap = {
          agentA: agents[i]!.slug,
          agentB: agents[j]!.slug,
          jaccard,
        };
      }
      if (jaccard > maxJaccardOverlap) {
        violations.push({
          code: ROSTER_EXCESSIVE_OVERLAP_CODE,
          subject: `${agents[i]!.slug}::${agents[j]!.slug}`,
          detail: `Agents '${agents[i]!.slug}' and '${agents[j]!.slug}' exceed max Jaccard overlap (${jaccard} > ${maxJaccardOverlap}).`,
        });
      }
    }
  }

  const ok = violations.length === 0;
  const rosterAuditSha256 = createHash('sha256')
    .update(
      canonicalDecisionJson({
        schemaVersion: 'agent-os-roster-audit/v1',
        ok,
        agentSlugs: agents.map((a) => a.slug),
        skillSlugs: skills.map((s) => s.slug),
        presetKeys: presetKeys.sort(),
        violationCodes: violations.map((v) => `${v.code}:${v.subject}`).sort(),
      }),
    )
    .digest('hex');

  return {
    schemaVersion: 'agent-os-roster-audit/v1',
    ok,
    agentCount: agents.length,
    skillCount: skills.length,
    presetCount,
    maxJaccardOverlapAllowed: maxJaccardOverlap,
    maxObservedOverlap,
    violations,
    agents,
    skills,
    rosterAuditSha256,
  };
}

interface CompiledRosterIndex {
  df: Map<string, number>;
  entries: Array<{
    agent: ParsedRosterAgent;
    tokenSet: Set<string>;
    slugTokens: Set<string>;
    kwSet: Set<string>;
    skillSet: Set<string>;
  }>;
}

const ROSTER_INDEX_CACHE = new WeakMap<readonly ParsedRosterAgent[], CompiledRosterIndex>();

function getCompiledRosterIndex(agents: readonly ParsedRosterAgent[]): CompiledRosterIndex {
  const cached = ROSTER_INDEX_CACHE.get(agents);
  if (cached) return cached;

  const df = new Map<string, number>();
  const entries = agents.map((agent) => {
    const slugTokens = new Set(tokenizeText(`${agent.slug} ${agent.title}`));
    const kwSet = new Set(agent.keywords.flatMap((k) => tokenizeText(k)));
    const skillSet = new Set(agent.skills.flatMap((sk) => tokenizeText(sk)));
    const tokenSet = new Set<string>([
      ...slugTokens,
      ...kwSet,
      ...skillSet,
      ...tokenizeText(agent.scope),
    ]);
    for (const tok of tokenSet) {
      df.set(tok, (df.get(tok) ?? 0) + 1);
    }
    return { agent, tokenSet, slugTokens, kwSet, skillSet };
  });

  const compiled: CompiledRosterIndex = { df, entries };
  ROSTER_INDEX_CACHE.set(agents, compiled);
  return compiled;
}

/**
 * Deterministic IDF-weighted specialist task router for scaling SmartDispatcher across 100+ agents.
 * Caches the compiled IDF index per roster array via WeakMap so dispatches run in < 0.5 ms p95.
 */
export function routeTaskAcrossRoster(
  taskPrompt: string,
  agents: readonly ParsedRosterAgent[],
  topK = 5,
): RosterRouteCandidate[] {
  const queryLower = taskPrompt.toLowerCase();
  const queryTokens = tokenizeText(taskPrompt);
  if (queryTokens.length === 0 || agents.length === 0) return [];

  const { df, entries } = getCompiledRosterIndex(agents);
  const N = agents.length;
  const scored: RosterRouteCandidate[] = entries.map(({ agent, tokenSet, slugTokens, kwSet, skillSet }) => {
    let score = 0;
    const matchedTokens: string[] = [];

    // Direct exact slug or exact multi-word keyword phrase boost
    if (queryLower.includes(agent.slug)) {
      score += 12;
      matchedTokens.push(`slug:${agent.slug}`);
    }
    for (const kw of agent.keywords) {
      if (kw.length >= 4 && queryLower.includes(kw)) {
        score += 6;
        matchedTokens.push(`kw:${kw}`);
      }
    }

    for (const qt of queryTokens) {
      if (!tokenSet.has(qt)) continue;
      const freq = df.get(qt) ?? 1;
      const idf = Math.log((N + 1) / (freq + 0.5)) + 1;
      let weight = idf;
      if (slugTokens.has(qt)) weight *= 2.4;
      else if (kwSet.has(qt)) weight *= 2.0;
      else if (skillSet.has(qt)) weight *= 1.3;
      score += weight;
      matchedTokens.push(qt);
    }

    return {
      slug: agent.slug,
      title: agent.title,
      score: Number(score.toFixed(4)),
      matchedTokens: [...new Set(matchedTokens)].slice(0, 10),
    };
  });

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.slug.localeCompare(b.slug)));
  return scored.slice(0, Math.max(1, topK));
}
