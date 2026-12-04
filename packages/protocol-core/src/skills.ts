// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Canonical Skill Lifecycle Schema, Cross-Format Parser, Deterministic Linter, Diff & Recall Scorer.
 *
 * Unifies bundled skills (`agent-os/sub-agents/skills/`), user-local reusable skills
 * (`agent-os/training/skills/`), legacy trained packs, and hosted lobby skills behind one
 * portable schema and security contract.
 */

import { createHash } from 'node:crypto';
import { redactSensitiveText } from './guardrails.js';

export const MAX_SKILL_BYTES = 16_384;
export const MAX_SKILL_REFERENCE_BYTES = 16_384;
export const MAX_SKILL_REFERENCES = 8;
export const WARN_SKILL_TOKENS = 1500;
export const SKILL_SLUG_RE = /^[a-z][a-z0-9-]{1,63}$/;

export type SkillOrigin = 'bundled' | 'created' | 'imported' | 'trained';
export type SkillStatus = 'draft' | 'active' | 'retired';

export interface SkillReferenceFile {
  name: string;
  content: string;
  sha256: string;
}

export interface SkillRevision {
  version: number;
  at: string;
  actor?: string;
  note?: string;
  content: string;
  sha256: string;
}

export interface SkillLintIssue {
  severity: 'error' | 'warning' | 'info';
  code: string;
  message: string;
}

export interface SkillLintReport {
  ok: boolean;
  score: number;
  estimatedTokens: number;
  bytes: number;
  issues: SkillLintIssue[];
}

export interface SkillRecord {
  id: string;
  slug: string;
  title: string;
  version: number;
  keywords: string[];
  whenToUse: string;
  scope: string;
  body: string;
  /** Bound agent role slugs (e.g. ['backend', 'code-review']). Empty + rooms empty = unassigned. */
  agents: string[];
  /** Bound LobbyRoom IDs (e.g. ['sec-ops']). */
  rooms: string[];
  /** When true, always prioritized in recall for bound agents/rooms. */
  pinned?: boolean;
  origin: SkillOrigin;
  /** Optional provenance (e.g. commit-pinned GitHub URL, local filename, or 'bundled:<slug>'). */
  source?: string;
  status: SkillStatus;
  references?: SkillReferenceFile[];
  revisions: SkillRevision[];
  review?: string;
  createdAt: string;
  updatedAt: string;
  activatedAt?: string;
}

export interface ParsedSkillMarkdown {
  slug: string;
  title: string;
  keywords: string[];
  whenToUse: string;
  scope: string;
  agents: string[];
  body: string;
  format: 'agent-os' | 'yaml-frontmatter' | 'plain';
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function slugifySkillName(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function splitListField(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .replace(/^\[|\]$/g, '')
    .split(/[,;]/)
    .map((s) => s.trim().replace(/^['"`]|['"`]$/g, ''))
    .filter(Boolean);
}

/**
 * Parse either:
 * 1) YAML frontmatter (`---\nname: ...\ndescription: ...\n---`),
 * 2) Native Agent OS `Key: value` header block (`Title:`, `Keywords:`, `Agents:`, `When to use:`, `Slug:`, `Scope:`), or
 * 3) Plain Markdown (falls back to first `# Heading`).
 */
export function parseSkillMarkdown(raw: string, fallbackSlug = ''): ParsedSkillMarkdown {
  const normalized = String(raw ?? '').replace(/\r\n/g, '\n');

  // 1. YAML frontmatter
  const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (fmMatch) {
    const fmBlock = fmMatch[1];
    const body = fmMatch[2].trim();
    const fields = new Map<string, string>();
    let currentKey = '';
    for (const line of fmBlock.split('\n')) {
      const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (kv) {
        currentKey = kv[1].toLowerCase();
        fields.set(currentKey, kv[2].trim().replace(/^['"]|['"]$/g, ''));
      } else if (currentKey && /^\s*-\s+(.+)$/.test(line)) {
        const item = line.replace(/^\s*-\s+/, '').trim().replace(/^['"]|['"]$/g, '');
        const prev = fields.get(currentKey) || '';
        fields.set(currentKey, prev ? `${prev}, ${item}` : item);
      }
    }
    const rawName = fields.get('title') || fields.get('name') || '';
    const slug = slugifySkillName(fields.get('slug') || fields.get('name') || fallbackSlug || rawName);
    const title = rawName || slug || 'Untitled Skill';
    const whenToUse = fields.get('when_to_use') || fields.get('when-to-use') || fields.get('description') || '';
    const scope = fields.get('scope') || fields.get('description') || '';
    const keywords = splitListField(fields.get('keywords') || fields.get('tags'));
    const agents = splitListField(fields.get('agents') || fields.get('roles')).map(slugifySkillName).filter(Boolean);
    return { slug, title, keywords, whenToUse, scope, agents, body, format: 'yaml-frontmatter' };
  }

  // 2. Native Agent OS header block (consecutive Key: value lines at top of file)
  const lines = normalized.split('\n');
  const headerFields = new Map<string, string>();
  let headerEnd = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      headerEnd = i + 1;
      break;
    }
    const kv = line.match(/^([A-Za-z][A-Za-z0-9 _-]{1,30}):\s*(.+)$/);
    if (!kv) {
      headerEnd = 0;
      headerFields.clear();
      break;
    }
    headerFields.set(kv[1].trim().toLowerCase(), kv[2].trim());
    headerEnd = i + 1;
  }

  if (headerFields.has('title') || headerFields.has('when to use') || headerFields.has('keywords')) {
    const body = lines.slice(headerEnd).join('\n').trim();
    const title = headerFields.get('title') || fallbackSlug || 'Untitled Skill';
    const chainSlug = body.match(/Slug:\s*([a-z0-9][a-z0-9-]{1,63})/i)?.[1];
    const slug = slugifySkillName(headerFields.get('slug') || chainSlug || fallbackSlug || title);
    const keywords = splitListField(headerFields.get('keywords'));
    const agents = splitListField(headerFields.get('agents')).map(slugifySkillName).filter(Boolean);
    const whenToUse = headerFields.get('when to use') || headerFields.get('description') || '';
    const scope = headerFields.get('scope') || whenToUse;
    return { slug, title, keywords, whenToUse, scope, agents, body, format: 'agent-os' };
  }

  // 3. Plain markdown fallback
  const heading = normalized.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const title = heading || fallbackSlug || 'Untitled Skill';
  const slug = slugifySkillName(fallbackSlug || title);
  return {
    slug,
    title,
    keywords: [],
    whenToUse: '',
    scope: '',
    agents: [],
    body: normalized.trim(),
    format: 'plain',
  };
}

/** Render a SkillRecord back into canonical Agent OS SKILL.md format. */
export function renderSkillMarkdown(skill: Pick<SkillRecord, 'title' | 'slug' | 'version' | 'keywords' | 'agents' | 'whenToUse' | 'scope' | 'body' | 'updatedAt'>): string {
  const cleanLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();
  const lines = [`Title: ${cleanLine(skill.title)}`, `Slug: ${cleanLine(skill.slug)}`];
  if (skill.keywords.length) lines.push(`Keywords: ${skill.keywords.map(cleanLine).join(', ')}`);
  if (skill.agents.length) lines.push(`Agents: ${skill.agents.map(cleanLine).join(', ')}`);
  if (skill.whenToUse.trim()) lines.push(`When to use: ${cleanLine(skill.whenToUse)}`);
  if (skill.scope.trim() && skill.scope.trim() !== skill.whenToUse.trim()) {
    lines.push(`Scope: ${cleanLine(skill.scope)}`);
  }
  lines.push(`Version: ${skill.version}.0.0`);
  lines.push(`Last updated: ${(skill.updatedAt || new Date().toISOString()).slice(0, 10)}`);
  lines.push('', skill.body.trim(), '');
  return lines.join('\n');
}

const UNSAFE_COMMAND_PATTERNS: Array<{ code: string; re: RegExp; message: string }> = [
  { code: 'unsafe_pipe_shell', re: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba)?sh\b/i, message: 'Contains a remote pipe-to-shell command (curl/wget | sh). Review carefully before activating.' },
  { code: 'unsafe_destructive_rm', re: /\brm\s+-[a-z]*r[a-z]*f\s+\/(?:\s|$|\*)/i, message: 'Contains a destructive root delete pattern (rm -rf /).' },
  { code: 'unsafe_privilege_escalation', re: /(?:^|\n)\s*sudo\s+/i, message: 'References sudo privilege escalation; hosted and sandboxed runtimes disallow elevated commands.' },
];

/** Deterministic skill validator — secret hygiene, size/token budget, structure & safety checks. */
export function validateSkillRecord(input: {
  slug?: string;
  title?: string;
  keywords?: string[];
  whenToUse?: string;
  body?: string;
  references?: Array<{ name: string; content: string }>;
}): SkillLintReport {
  const issues: SkillLintIssue[] = [];
  const slug = String(input.slug ?? '').trim();
  const title = String(input.title ?? '').trim();
  const whenToUse = String(input.whenToUse ?? '').trim();
  const body = String(input.body ?? '').trim();
  const keywords = Array.isArray(input.keywords) ? input.keywords.filter(Boolean) : [];

  if (!SKILL_SLUG_RE.test(slug)) {
    issues.push({ severity: 'error', code: 'invalid_slug', message: 'Slug must be 2–64 lowercase chars (letters, numbers, hyphens) starting with a letter.' });
  }
  if (!title || title.length > 120) {
    issues.push({ severity: 'error', code: 'invalid_title', message: 'Title is required and must be at most 120 characters.' });
  }
  if (!body) {
    issues.push({ severity: 'error', code: 'empty_body', message: 'Skill instructions body cannot be empty.' });
  }

  const combined = [title, whenToUse, keywords.join(' '), body].join('\n');
  const bytes = Buffer.byteLength(body, 'utf8');
  const estimatedTokens = Math.ceil(combined.length / 4);

  if (bytes > MAX_SKILL_BYTES) {
    issues.push({ severity: 'error', code: 'too_large', message: `Skill body (${bytes} bytes) exceeds the ${MAX_SKILL_BYTES}-byte limit.` });
  } else if (estimatedTokens > WARN_SKILL_TOKENS) {
    issues.push({ severity: 'warning', code: 'large_token_footprint', message: `Estimated ~${estimatedTokens} tokens (recommended ≤ ${WARN_SKILL_TOKENS}). Consider refining or moving detail to references/.` });
  }

  const scan = redactSensitiveText(combined);
  if (scan.redacted) {
    issues.push({ severity: 'error', code: 'secret_detected', message: `Credential-like content detected (${scan.categories.join(', ')}). Remove secrets before saving.` });
  }

  if (Array.isArray(input.references)) {
    if (input.references.length > MAX_SKILL_REFERENCES) {
      issues.push({ severity: 'error', code: 'too_many_references', message: `At most ${MAX_SKILL_REFERENCES} reference files are allowed per skill.` });
    }
    for (const ref of input.references) {
      const refBytes = Buffer.byteLength(ref.content || '', 'utf8');
      if (refBytes > MAX_SKILL_REFERENCE_BYTES) {
        issues.push({ severity: 'error', code: 'reference_too_large', message: `Reference '${ref.name}' exceeds ${MAX_SKILL_REFERENCE_BYTES} bytes.` });
      }
      const refScan = redactSensitiveText(ref.content || '');
      if (refScan.redacted) {
        issues.push({ severity: 'error', code: 'reference_secret_detected', message: `Reference '${ref.name}' contains credential-like content (${refScan.categories.join(', ')}).` });
      }
    }
  }

  for (const pat of UNSAFE_COMMAND_PATTERNS) {
    if (pat.re.test(body)) {
      issues.push({ severity: 'warning', code: pat.code, message: pat.message });
    }
  }

  // Structural readiness signals
  if (!whenToUse) {
    issues.push({ severity: 'warning', code: 'missing_trigger', message: 'Add a "When to use" trigger so relevance-scored recall activates this skill on matching tasks.' });
  }
  const hasWorkflow = /^##\s+(?:workflow|steps|rules|checklist|procedure|instructions)/im.test(body) || /^\s*(?:1\.|[-*]\s)/m.test(body);
  if (!hasWorkflow) {
    issues.push({ severity: 'warning', code: 'missing_workflow', message: 'Add numbered steps or a ## Workflow / checklist section for clearer agent execution.' });
  }
  const hasQualityGate = /^##\s+(?:quality gate|verification|checks|acceptance|exit criteria)/im.test(body);
  if (!hasQualityGate) {
    issues.push({ severity: 'info', code: 'missing_quality_gate', message: 'Consider adding a ## Quality Gate section with concrete verification checks.' });
  }
  if (keywords.length === 0) {
    issues.push({ severity: 'info', code: 'missing_keywords', message: 'Adding 3–6 keywords improves relevance-scored task matching.' });
  }

  const hasError = issues.some((i) => i.severity === 'error');
  let score = 100;
  for (const issue of issues) {
    if (issue.severity === 'error') score -= 40;
    else if (issue.severity === 'warning') score -= 12;
    else score -= 5;
  }
  score = Math.max(0, Math.min(100, score));

  return { ok: !hasError, score, estimatedTokens, bytes, issues };
}

/** Compact line-based unified diff for revision comparison and AI refinement previews. */
export function computeSimpleDiff(before: string, after: string): {
  diff: string;
  added: number;
  removed: number;
  unchanged: number;
} {
  const a = before.replace(/\r\n/g, '\n').split('\n');
  const b = after.replace(/\r\n/g, '\n').split('\n');
  const n = a.length;
  const m = b.length;

  // Bounded DP LCS (fallback to block diff on very large files)
  if (n * m > 250_000) {
    const out = [...a.map((l) => `- ${l}`), ...b.map((l) => `+ ${l}`)];
    return { diff: out.join('\n'), added: m, removed: n, unchanged: 0 };
  }

  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const lines: string[] = [];
  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  let unchanged = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      lines.push(`  ${a[i]}`);
      unchanged++;
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push(`- ${a[i]}`);
      removed++;
      i++;
    } else {
      lines.push(`+ ${b[j]}`);
      added++;
      j++;
    }
  }
  while (i < n) { lines.push(`- ${a[i++]}`); removed++; }
  while (j < m) { lines.push(`+ ${b[j++]}`); added++; }

  return { diff: lines.join('\n'), added, removed, unchanged };
}

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3),
  );
}

export interface SkillRecallMatch {
  skill: SkillRecord;
  score: number;
  reasons: string[];
}

/**
 * Deterministic relevance scorer for selecting which active skills to inject for a task/turn.
 * - Filters to active skills bound to `agentRole` or `roomId` (or matching both).
 * - Prioritizes `pinned: true` skills first, then lexical overlap across keywords, title, and whenToUse.
 */
export function selectSkillsForContext(
  skills: SkillRecord[],
  ctx: { agentRole?: string; roomId?: string; taskText?: string; maxChars?: number; maxSkills?: number },
): { selected: SkillRecallMatch[]; totalChars: number; skippedCount: number } {
  const role = ctx.agentRole?.trim().toLowerCase() || '';
  const room = ctx.roomId?.trim().toLowerCase() || '';
  const queryTokens = tokenize(ctx.taskText || '');
  const maxChars = Math.max(500, ctx.maxChars ?? 6000);
  const maxSkills = Math.max(1, ctx.maxSkills ?? 6);

  const candidates: SkillRecallMatch[] = [];
  for (const skill of skills) {
    if (skill.status !== 'active') continue;
    const roleMatch = Boolean(role && skill.agents.some((a) => a.toLowerCase() === role || a === '*'));
    const roomMatch = Boolean(room && skill.rooms.some((r) => r.toLowerCase() === room));
    if (!roleMatch && !roomMatch) continue;

    let score = 0;
    const reasons: string[] = [];
    if (skill.pinned) { score += 100; reasons.push('pinned'); }
    if (roleMatch) { score += 10; reasons.push(`role:${role}`); }
    if (roomMatch) { score += 15; reasons.push(`room:${room}`); }

    if (queryTokens.size > 0) {
      const kwMatches: string[] = [];
      for (const kw of skill.keywords) {
        const kwTokens = tokenize(kw);
        for (const t of kwTokens) {
          if (queryTokens.has(t)) {
            score += 8;
            kwMatches.push(kw);
            break;
          }
        }
      }
      if (kwMatches.length) reasons.push(`keywords:${kwMatches.slice(0, 3).join(',')}`);

      let triggerHits = 0;
      for (const t of tokenize(`${skill.title} ${skill.whenToUse}`)) {
        if (queryTokens.has(t)) triggerHits++;
      }
      if (triggerHits > 0) {
        score += Math.min(24, triggerHits * 4);
        reasons.push(`trigger_hits:${triggerHits}`);
      }
    }

    candidates.push({ skill, score, reasons });
  }

  candidates.sort((a, b) => b.score - a.score || a.skill.slug.localeCompare(b.skill.slug));

  const selected: SkillRecallMatch[] = [];
  let totalChars = 0;
  let skippedCount = 0;
  for (const match of candidates) {
    if (selected.length >= maxSkills) { skippedCount++; continue; }
    const cost = Math.min(match.skill.body.length, 3000) + match.skill.title.length + 120;
    if (selected.length > 0 && totalChars + cost > maxChars) {
      skippedCount++;
      continue;
    }
    selected.push(match);
    totalChars += cost;
  }

  return { selected, totalChars, skippedCount };
}
