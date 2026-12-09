// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Versioned Skill Store & HTTP Handler (`/api/skills`).
 *
 * Unifies:
 * - Bundled skills (`agent-os/sub-agents/skills/<slug>/SKILL.md`, read-only; forkable)
 * - Legacy single-agent trained skills (`agent-os/sub-agents/skills/trained/<agent>/<skill>/SKILL.md`)
 * - User-local reusable, multi-agent, room-bindable, versioned skills (`agent-os/training/skills/<slug>/`)
 *
 * All writes stay inside gitignored `agent-os/training/skills/` using atomic temp+rename (`0o600`).
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import {
  SKILL_SLUG_RE,
  computeSimpleDiff,
  fetchCommitPinnedSkill,
  isAllowedLoopbackOrigin,
  parseCommitPinnedGitHubUrl,
  parseSkillMarkdown,
  prepareSkillBundleImport,
  renderSkillMarkdown,
  selectSkillsForContext,
  sha256Hex,
  slugifySkillName,
  validateSkillRecord,
  type SkillLintReport,
  type SkillOrigin,
  type SkillRecord,
  type SkillReferenceFile,
  type SkillRefinePreset,
  type SkillRefinementProposal,
  type SkillStatus,
} from '@agent-os-protocol/protocol-core';
import { refineSkillDraft, runAdapterRefinement } from '../../packages/relay/src/skill-refiner.js';
import { runtimeRegistry } from '@agent-os/adapters';

const MAX_BODY_BYTES = 160_000;
const MAX_REVISIONS = 25;

export interface LocalSkillView extends SkillRecord {
  lint: SkillLintReport;
  readOnly?: boolean;
}

interface StoredSkillMetadata {
  id: string;
  slug: string;
  title: string;
  version: number;
  keywords: string[];
  whenToUse: string;
  scope: string;
  agents: string[];
  rooms: string[];
  pinned?: boolean;
  origin: SkillOrigin;
  source?: string;
  status: SkillStatus;
  revisions: Array<{ version: number; at: string; actor?: string; note?: string; sha256: string }>;
  pendingRefinement?: SkillRefinementProposal;
  review?: string;
  createdAt: string;
  updatedAt: string;
  activatedAt?: string;
}

async function writeAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { encoding: 'utf8', mode: 0o600 });
    await rename(temp, filePath);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

function sanitizeSlugs(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out = new Set<string>();
  for (const v of values) {
    const s = String(v ?? '').trim().toLowerCase();
    if (s === '*' || /^[a-z0-9][a-z0-9_-]{0,63}$/.test(s)) out.add(s);
  }
  return [...out];
}

function sanitizeKeywords(values: unknown): string[] {
  if (typeof values === 'string') {
    return values.split(/[,;]/).map((s) => s.trim()).filter(Boolean).slice(0, 20);
  }
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map((v) => String(v ?? '').trim()).filter(Boolean))].slice(0, 20);
}

function sanitizeReferences(values: unknown): SkillReferenceFile[] | undefined {
  if (!Array.isArray(values) || values.length === 0) return undefined;
  return values
    .filter((v): v is { name?: unknown; content?: unknown } => Boolean(v && typeof v === 'object'))
    .map((v) => {
      const name = String(v.name ?? '').replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 80) || 'reference.md';
      const content = String(v.content ?? '');
      return { name, content, sha256: sha256Hex(content) };
    });
}

function withLint(record: SkillRecord, readOnly = false): LocalSkillView {
  return {
    ...record,
    ...(readOnly ? { readOnly: true } : {}),
    lint: validateSkillRecord({
      slug: record.slug,
      title: record.title,
      keywords: record.keywords,
      whenToUse: record.whenToUse,
      body: record.body,
      references: record.references,
    }),
  };
}

function customSkillsRoot(workspace: string, userDataDir?: string): string {
  const dataRoot = userDataDir?.trim() || process.env.AGENT_OS_USER_DATA_DIR?.trim();
  return dataRoot ? join(dataRoot, 'training', 'skills') : join(workspace, 'agent-os', 'training', 'skills');
}

function bundledSkillsRoot(workspace: string): string {
  return join(workspace, 'agent-os', 'sub-agents', 'skills');
}

async function readReferencesDir(dir: string): Promise<SkillReferenceFile[] | undefined> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const refs: SkillReferenceFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const content = await readFile(join(dir, entry.name), 'utf8').catch(() => '');
    if (content) refs.push({ name: entry.name, content: content.slice(0, 16_384), sha256: sha256Hex(content) });
  }
  return refs.length ? refs : undefined;
}

export async function readLocalCustomSkill(workspace: string, slug: string): Promise<LocalSkillView | undefined> {
  if (!SKILL_SLUG_RE.test(slug)) return undefined;
  const dir = join(customSkillsRoot(workspace), slug);
  const [metaRaw, skillRaw] = await Promise.all([
    readFile(join(dir, 'metadata.json'), 'utf8').catch(() => ''),
    readFile(join(dir, 'SKILL.md'), 'utf8').catch(() => ''),
  ]);
  if (!metaRaw || !skillRaw) return undefined;
  const meta = JSON.parse(metaRaw) as StoredSkillMetadata;
  const parsed = parseSkillMarkdown(skillRaw, slug);
  const references = await readReferencesDir(join(dir, 'references'));
  const revisions = await Promise.all(
    (meta.revisions ?? []).map(async (rev) => {
      const revContent = await readFile(join(dir, 'revisions', `v${rev.version}.md`), 'utf8').catch(() => skillRaw);
      return { ...rev, content: revContent };
    }),
  );
  const record: SkillRecord = {
    id: meta.id || `local:${slug}`,
    slug: meta.slug || slug,
    title: meta.title || parsed.title,
    version: meta.version || 1,
    keywords: meta.keywords ?? parsed.keywords,
    whenToUse: meta.whenToUse ?? parsed.whenToUse,
    scope: meta.scope ?? parsed.scope,
    body: parsed.body,
    agents: meta.agents ?? [],
    rooms: meta.rooms ?? [],
    pinned: Boolean(meta.pinned),
    origin: meta.origin ?? 'created',
    source: meta.source,
    status: meta.status ?? 'draft',
    ...(references ? { references } : {}),
    revisions: revisions.length ? revisions : [{
      version: meta.version || 1,
      at: meta.updatedAt || new Date().toISOString(),
      content: skillRaw,
      sha256: sha256Hex(skillRaw),
    }],
    ...(meta.pendingRefinement ? { pendingRefinement: meta.pendingRefinement } : {}),
    review: meta.review,
    createdAt: meta.createdAt || new Date().toISOString(),
    updatedAt: meta.updatedAt || new Date().toISOString(),
    activatedAt: meta.activatedAt,
  };
  return withLint(record, false);
}

async function writeLocalCustomSkill(workspace: string, record: SkillRecord): Promise<void> {
  const dir = join(customSkillsRoot(workspace), record.slug);
  const rendered = renderSkillMarkdown(record);
  await mkdir(join(dir, 'revisions'), { recursive: true });
  await writeAtomic(join(dir, 'SKILL.md'), rendered);
  const latestRev = record.revisions.at(-1);
  if (latestRev) {
    await writeAtomic(join(dir, 'revisions', `v${latestRev.version}.md`), latestRev.content);
  }
  if (record.references?.length) {
    await mkdir(join(dir, 'references'), { recursive: true });
    for (const ref of record.references) {
      await writeAtomic(join(dir, 'references', ref.name), ref.content);
    }
  }
  const meta: StoredSkillMetadata = {
    id: record.id,
    slug: record.slug,
    title: record.title,
    version: record.version,
    keywords: record.keywords,
    whenToUse: record.whenToUse,
    scope: record.scope,
    agents: record.agents,
    rooms: record.rooms,
    pinned: record.pinned,
    origin: record.origin,
    source: record.source,
    status: record.status,
    revisions: record.revisions.slice(-MAX_REVISIONS).map(({ version, at, actor, note, sha256 }) => ({
      version, at, ...(actor ? { actor } : {}), ...(note ? { note } : {}), sha256,
    })),
    ...(record.pendingRefinement ? { pendingRefinement: record.pendingRefinement } : {}),
    ...(record.review ? { review: record.review } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.activatedAt ? { activatedAt: record.activatedAt } : {}),
  };
  await writeAtomic(join(dir, 'metadata.json'), JSON.stringify(meta, null, 2) + '\n');
}

export async function listLocalSkills(workspace: string, opts: { includeBundled?: boolean } = {}): Promise<LocalSkillView[]> {
  const includeBundled = opts.includeBundled !== false;
  const bySlug = new Map<string, LocalSkillView>();

  // 1. User-local reusable skills (highest precedence — can override a bundled skill slug if forked with same slug)
  const customEntries = await readdir(customSkillsRoot(workspace), { withFileTypes: true }).catch(() => []);
  for (const entry of customEntries) {
    if (!entry.isDirectory() || !SKILL_SLUG_RE.test(entry.name)) continue;
    const skill = await readLocalCustomSkill(workspace, entry.name);
    if (skill) bySlug.set(skill.slug, skill);
  }

  // 2. Legacy single-agent trained skills (`agent-os/sub-agents/skills/trained/<agent>/<skill>/SKILL.md`)
  const trainedRoot = join(bundledSkillsRoot(workspace), 'trained');
  const trainedAgents = await readdir(trainedRoot, { withFileTypes: true }).catch(() => []);
  for (const agentDir of trainedAgents) {
    if (!agentDir.isDirectory() || !SKILL_SLUG_RE.test(agentDir.name)) continue;
    const skillDirs = await readdir(join(trainedRoot, agentDir.name), { withFileTypes: true }).catch(() => []);
    for (const skillDir of skillDirs) {
      if (!skillDir.isDirectory()) continue;
      const raw = await readFile(join(trainedRoot, agentDir.name, skillDir.name, 'SKILL.md'), 'utf8').catch(() => '');
      if (!raw) continue;
      const slug = slugifySkillName(`${agentDir.name}-${skillDir.name}`);
      if (!SKILL_SLUG_RE.test(slug) || bySlug.has(slug)) continue;
      const parsed = parseSkillMarkdown(raw, skillDir.name);
      const now = new Date().toISOString();
      bySlug.set(slug, withLint({
        id: `trained:${agentDir.name}/${skillDir.name}`,
        slug,
        title: parsed.title,
        version: 1,
        keywords: parsed.keywords,
        whenToUse: parsed.whenToUse,
        scope: parsed.scope,
        body: parsed.body,
        agents: [agentDir.name],
        rooms: [],
        origin: 'trained',
        source: `trained:${agentDir.name}/${skillDir.name}`,
        status: 'active',
        revisions: [{ version: 1, at: now, content: raw, sha256: sha256Hex(raw) }],
        createdAt: now,
        updatedAt: now,
      }, true));
    }
  }

  // 3. Bundled skills (`agent-os/sub-agents/skills/<slug>/SKILL.md`, read-only; forkable)
  if (includeBundled) {
    const bundledEntries = await readdir(bundledSkillsRoot(workspace), { withFileTypes: true }).catch(() => []);
    for (const entry of bundledEntries) {
      if (!entry.isDirectory() || entry.name === 'trained' || !SKILL_SLUG_RE.test(entry.name)) continue;
      if (bySlug.has(entry.name)) continue;
      const raw = await readFile(join(bundledSkillsRoot(workspace), entry.name, 'SKILL.md'), 'utf8').catch(() => '');
      if (!raw) continue;
      const parsed = parseSkillMarkdown(raw, entry.name);
      const now = new Date().toISOString();
      bySlug.set(entry.name, withLint({
        id: `bundled:${entry.name}`,
        slug: entry.name,
        title: parsed.title,
        version: 1,
        keywords: parsed.keywords,
        whenToUse: parsed.whenToUse,
        scope: parsed.scope,
        body: parsed.body,
        agents: parsed.agents,
        rooms: [],
        origin: 'bundled',
        source: `bundled:${entry.name}`,
        status: 'active',
        revisions: [{ version: 1, at: now, content: raw, sha256: sha256Hex(raw) }],
        createdAt: now,
        updatedAt: now,
      }, true));
    }
  }

  return [...bySlug.values()].sort((a, b) => a.title.localeCompare(b.title));
}

export async function handleLocalSkills(
  req: IncomingMessage,
  res: ServerResponse,
  workspace: string,
  userDataDir?: string,
): Promise<void> {
  const json = (status: number, value: object) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  };

  const host = req.headers.host ?? '';
  if (!/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host) ||
      !isAllowedLoopbackOrigin(req.headers.origin, host) ||
      req.headers['sec-fetch-site'] === 'cross-site') {
    return json(403, { error: 'Use the local Panel to manage skills.' });
  }
  const prevUserDataDir = process.env.AGENT_OS_USER_DATA_DIR;
  if (userDataDir) process.env.AGENT_OS_USER_DATA_DIR = userDataDir;
  try {
    if (req.method === 'GET') {
      const skills = await listLocalSkills(workspace);
      return json(200, { skills });
    }
    if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
      return json(415, { error: 'Expected JSON.' });
    }

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      total += (chunk as Buffer).length;
      if (total <= MAX_BODY_BYTES) chunks.push(chunk as Buffer);
    }
    if (total > MAX_BODY_BYTES) return json(413, { error: 'Skill request payload is too large.' });
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    const action = String(body.action ?? 'create');

    if (action === 'lint') {
      const raw = typeof body.content === 'string' ? body.content : '';
      const parsed = parseSkillMarkdown(raw, typeof body.slug === 'string' ? body.slug : '');
      const slug = slugifySkillName((typeof body.slug === 'string' && body.slug.trim()) || parsed.slug);
      const title = (typeof body.title === 'string' && body.title.trim()) || parsed.title;
      const keywords = body.keywords !== undefined ? sanitizeKeywords(body.keywords) : parsed.keywords;
      const whenToUse = typeof body.whenToUse === 'string' ? body.whenToUse : parsed.whenToUse;
      const textBody = typeof body.body === 'string' ? body.body : parsed.body;
      const references = sanitizeReferences(body.references);
      const lint = validateSkillRecord({ slug, title, keywords, whenToUse, body: textBody, references });
      return json(200, { parsed, lint });
    }

    if (action === 'fork') {
      const bundledSlug = typeof body.bundledSlug === 'string' ? body.bundledSlug.trim() : '';
      if (!SKILL_SLUG_RE.test(bundledSlug)) return json(400, { error: 'Valid bundledSlug is required.' });
      const raw = await readFile(join(bundledSkillsRoot(workspace), bundledSlug, 'SKILL.md'), 'utf8').catch(() => '');
      if (!raw) return json(404, { error: `Bundled skill '${bundledSlug}' not found.` });
      const targetSlug = slugifySkillName((typeof body.slug === 'string' && body.slug.trim()) || `${bundledSlug}-custom`);
      if (!SKILL_SLUG_RE.test(targetSlug)) return json(400, { error: 'Invalid target slug.' });
      if (await readLocalCustomSkill(workspace, targetSlug)) {
        return json(409, { error: `Local skill '${targetSlug}' already exists.` });
      }
      const parsed = parseSkillMarkdown(raw, targetSlug);
      const now = new Date().toISOString();
      const record: SkillRecord = {
        id: `local:${targetSlug}`,
        slug: targetSlug,
        title: (typeof body.title === 'string' && body.title.trim()) || `${parsed.title} (Custom)`,
        version: 1,
        keywords: parsed.keywords,
        whenToUse: parsed.whenToUse,
        scope: parsed.scope,
        body: parsed.body,
        agents: body.agents !== undefined ? sanitizeSlugs(body.agents) : parsed.agents,
        rooms: sanitizeSlugs(body.rooms),
        pinned: Boolean(body.pinned),
        origin: 'created',
        source: `bundled:${bundledSlug}`,
        status: 'draft',
        revisions: [{
          version: 1, at: now, actor: 'local-developer', note: `Forked from bundled:${bundledSlug}`,
          content: raw, sha256: sha256Hex(raw),
        }],
        createdAt: now,
        updatedAt: now,
      };
      await writeLocalCustomSkill(workspace, record);
      return json(201, { skill: withLint(record) });
    }

    if (action === 'simulate-recall') {
      const allSkills = await listLocalSkills(workspace, { includeBundled: body.includeBundled === true });
      const sim = selectSkillsForContext(allSkills, {
        agentRole: typeof body.agentRole === 'string' ? body.agentRole : undefined,
        roomId: typeof body.roomId === 'string' ? body.roomId : undefined,
        taskText: typeof body.taskText === 'string' ? body.taskText : undefined,
        maxChars: body.maxChars !== undefined ? Number(body.maxChars) : undefined,
        maxSkills: body.maxSkills !== undefined ? Number(body.maxSkills) : undefined,
      });
      return json(200, {
        selected: sim.selected.map(m => ({
          id: m.skill.id,
          slug: m.skill.slug,
          title: m.skill.title,
          version: m.skill.version,
          score: m.score,
          reasons: m.reasons,
          pinned: Boolean(m.skill.pinned),
          estimatedTokens: Math.ceil(m.skill.body.length / 4),
        })),
        totalChars: sim.totalChars,
        skippedCount: sim.skippedCount,
      });
    }

    if (action === 'import-preview') {
      if (typeof body.source === 'string' && body.source.trim()) {
        const preview = await fetchCommitPinnedSkill(body.source.trim());
        return json(200, { ...preview, references: [] });
      }
      if (Array.isArray(body.files) && body.files.length > 0) {
        const preview = prepareSkillBundleImport(body.files as Array<{ name: string; content: string }>, {
          asRawDoc: body.asRawDoc === true,
          slug: typeof body.slug === 'string' ? body.slug : undefined,
        });
        return json(200, preview);
      }
      return json(400, { error: 'Provide a commit-pinned GitHub URL (`source`) or `files[]` to preview.' });
    }

    if (action === 'refine') {
      const targetSlug = typeof body.slug === 'string' ? body.slug.trim() : '';
      const existingSkill = targetSlug ? await readLocalCustomSkill(workspace, targetSlug) : undefined;
      const slug = existingSkill?.slug || slugifySkillName(targetSlug) || 'custom-skill';
      const currentMarkdown = typeof body.content === 'string' && body.content.trim()
        ? body.content
        : (existingSkill ? (existingSkill.revisions.at(-1)?.content ?? renderSkillMarkdown(existingSkill)) : '');
      if (!currentMarkdown) return json(400, { error: 'Provide an existing skill slug or markdown content to refine.' });
      const preset = (['distill', 'tighten', 'add-quality-gate', 'custom'].includes(String(body.preset))
        ? String(body.preset)
        : 'distill') as SkillRefinePreset;
      const instruction = typeof body.instruction === 'string' ? body.instruction.slice(0, 500) : undefined;
      let runModel: ((sys: string, usr: string) => Promise<string>) | undefined;
      if (body.useModel === true) {
        const rtId = (typeof body.runtime === 'string' ? body.runtime : (process.env.AGENT_OS_RUNTIME || 'claude-cli')) as any;
        const adapter = runtimeRegistry.get(rtId);
        if (adapter && (await adapter.detect()).installed) {
          runModel = (sys, usr) => runAdapterRefinement(adapter, workspace, sys, usr);
        }
      }
      const refined = await refineSkillDraft({
        slug,
        currentMarkdown,
        preset,
        instruction,
        references: existingSkill?.references,
        runModel,
      });
      return refined.ok ? json(200, refined) : json(refined.status, { error: refined.error });
    }

    if (action === 'propose-refinement') {
      const targetSlug = slugifySkillName(String(body.slug ?? ''));
      if (!SKILL_SLUG_RE.test(targetSlug)) return json(400, { error: 'Valid slug is required.' });
      const proposedContent = typeof body.proposedContent === 'string' ? body.proposedContent : '';
      const parsed = parseSkillMarkdown(proposedContent, targetSlug);
      const lint = validateSkillRecord({
        slug: targetSlug, title: parsed.title, keywords: parsed.keywords, whenToUse: parsed.whenToUse, body: parsed.body,
      });
      if (!lint.ok) return json(400, { error: lint.issues.find((i) => i.severity === 'error')?.message || 'Invalid refinement.', lint });
      const target = await readLocalCustomSkill(workspace, targetSlug);
      const now = new Date().toISOString();
      if (!target) {
        const rendered = renderSkillMarkdown({
          title: parsed.title, slug: targetSlug, version: 1, keywords: parsed.keywords,
          agents: parsed.agents, whenToUse: parsed.whenToUse, scope: parsed.scope || parsed.whenToUse,
          body: parsed.body, updatedAt: now,
        });
        const created: SkillRecord = {
          id: `local:${targetSlug}`, slug: targetSlug, title: parsed.title, version: 1,
          keywords: parsed.keywords, whenToUse: parsed.whenToUse, scope: parsed.scope || parsed.whenToUse,
          body: parsed.body, agents: parsed.agents, rooms: [], origin: 'trained',
          ...(typeof body.source === 'string' ? { source: body.source.slice(0, 500) } : {}),
          status: 'draft',
          revisions: [{ version: 1, at: now, actor: String(body.actor ?? 'agent'), note: String(body.reason ?? 'Proposed skill').slice(0, 200), content: rendered, sha256: sha256Hex(rendered) }],
          createdAt: now, updatedAt: now,
        };
        await writeLocalCustomSkill(workspace, created);
        return json(201, { skill: withLint(created) });
      }
      const renderedCurrent = target.revisions.at(-1)?.content ?? renderSkillMarkdown(target);
      const diffInfo = computeSimpleDiff(renderedCurrent, proposedContent);
      const updated: SkillRecord = {
        ...target,
        pendingRefinement: {
          id: randomUUID(),
          reason: String(body.reason ?? 'Proposed refinement').slice(0, 300),
          ...(typeof body.source === 'string' ? { source: body.source.slice(0, 500) } : {}),
          actor: typeof body.actor === 'string' ? body.actor.slice(0, 80) : 'agent',
          proposedContent,
          diff: diffInfo.diff,
          createdAt: now,
        },
        updatedAt: now,
      };
      await writeLocalCustomSkill(workspace, updated);
      return json(200, { skill: withLint(updated) });
    }

    if (action === 'create' || action === 'save' || action === 'import') {
      if (action === 'import' && typeof body.source === 'string' && body.source.startsWith('https://')) {
        parseCommitPinnedGitHubUrl(body.source);
      }
      const raw = typeof body.content === 'string' && body.content.trim()
        ? body.content
        : (typeof body.body === 'string' ? body.body : '');
      const parsed = parseSkillMarkdown(raw, typeof body.slug === 'string' ? body.slug : '');
      const slug = slugifySkillName((typeof body.slug === 'string' && body.slug.trim()) || parsed.slug || String(body.title ?? ''));
      const title = ((typeof body.title === 'string' && body.title.trim()) || parsed.title || slug).slice(0, 120);
      const textBody = (typeof body.body === 'string' && body.body.trim() ? body.body : parsed.body).trim();
      const keywords = body.keywords !== undefined ? sanitizeKeywords(body.keywords) : parsed.keywords;
      const whenToUse = (typeof body.whenToUse === 'string' ? body.whenToUse : parsed.whenToUse).trim().slice(0, 400);
      const scope = (typeof body.scope === 'string' ? body.scope : (parsed.scope || whenToUse)).trim().slice(0, 240);
      const agents = body.agents !== undefined ? sanitizeSlugs(body.agents) : parsed.agents;
      const rooms = sanitizeSlugs(body.rooms);
      const references = sanitizeReferences(body.references);

      const lint = validateSkillRecord({ slug, title, keywords, whenToUse, body: textBody, references });
      if (!lint.ok) {
        return json(400, { error: lint.issues.find((i) => i.severity === 'error')?.message || 'Invalid skill.', lint });
      }
      if (await readLocalCustomSkill(workspace, slug)) {
        return json(409, { error: `A local skill with slug '${slug}' already exists.` });
      }
      const now = new Date().toISOString();
      const rendered = renderSkillMarkdown({
        title, slug, version: 1, keywords, agents, whenToUse, scope, body: textBody, updatedAt: now,
      });
      const origin: SkillOrigin = (action === 'import' || body.origin === 'imported')
        ? 'imported'
        : (body.origin === 'trained' ? 'trained' : 'created');
      const record: SkillRecord = {
        id: `local:${slug}`,
        slug,
        title,
        version: 1,
        keywords,
        whenToUse,
        scope,
        body: textBody,
        agents,
        rooms,
        pinned: Boolean(body.pinned),
        origin,
        ...(typeof body.source === 'string' && body.source.trim() ? { source: body.source.trim().slice(0, 500) } : {}),
        status: 'draft',
        ...(references ? { references } : {}),
        revisions: [{
          version: 1, at: now, actor: 'local-developer',
          note: typeof body.note === 'string' ? body.note.slice(0, 200) : 'Initial draft',
          content: rendered, sha256: sha256Hex(rendered),
        }],
        createdAt: now,
        updatedAt: now,
      };
      await writeLocalCustomSkill(workspace, record);
      return json(201, { skill: withLint(record) });
    }

    const slug = typeof body.slug === 'string' ? body.slug.trim() : '';
    const existing = await readLocalCustomSkill(workspace, slug);
    if (!existing) return json(404, { error: `Local skill '${slug}' not found.` });

    if (action === 'accept-refinement' || action === 'dismiss-refinement') {
      if (!existing.pendingRefinement) return json(404, { error: 'No pending refinement for this skill.' });
      const proposal = existing.pendingRefinement;
      const now = new Date().toISOString();
      if (action === 'dismiss-refinement') {
        const updated: SkillRecord = { ...existing, pendingRefinement: undefined, updatedAt: now };
        await writeLocalCustomSkill(workspace, updated);
        return json(200, { skill: withLint(updated) });
      }
      const parsed = parseSkillMarkdown(proposal.proposedContent, existing.slug);
      const nextVersion = existing.version + 1;
      const rendered = renderSkillMarkdown({
        title: parsed.title || existing.title, slug: existing.slug, version: nextVersion,
        keywords: parsed.keywords.length ? parsed.keywords : existing.keywords,
        agents: existing.agents, whenToUse: parsed.whenToUse || existing.whenToUse,
        scope: parsed.scope || existing.scope, body: parsed.body, updatedAt: now,
      });
      const updated: SkillRecord = {
        ...existing,
        title: parsed.title || existing.title,
        version: nextVersion,
        keywords: parsed.keywords.length ? parsed.keywords : existing.keywords,
        whenToUse: parsed.whenToUse || existing.whenToUse,
        scope: parsed.scope || existing.scope,
        body: parsed.body,
        pendingRefinement: undefined,
        revisions: [...existing.revisions, {
          version: nextVersion, at: now, actor: 'local-developer',
          note: `Accepted refinement: ${proposal.reason.slice(0, 120)}`,
          content: rendered, sha256: sha256Hex(rendered),
        }].slice(-MAX_REVISIONS),
        updatedAt: now,
      };
      await writeLocalCustomSkill(workspace, updated);
      return json(200, { skill: withLint(updated) });
    }

    if (action === 'edit' || action === 'assign') {
      let nextTitle = existing.title;
      let nextKeywords = existing.keywords;
      let nextWhen = existing.whenToUse;
      let nextScope = existing.scope;
      let nextBody = existing.body;
      let nextAgents = existing.agents;
      let nextRooms = existing.rooms;
      let nextPinned = existing.pinned;
      let nextRefs = existing.references;

      if (typeof body.content === 'string' && body.content.trim()) {
        const parsed = parseSkillMarkdown(body.content, existing.slug);
        nextTitle = (parsed.title || nextTitle).slice(0, 120);
        if (parsed.keywords.length) nextKeywords = parsed.keywords;
        if (parsed.whenToUse) nextWhen = parsed.whenToUse.slice(0, 400);
        if (parsed.scope) nextScope = parsed.scope.slice(0, 240);
        if (parsed.agents.length) nextAgents = parsed.agents;
        nextBody = parsed.body;
      }
      if (body.title !== undefined) nextTitle = String(body.title).trim().slice(0, 120);
      if (body.keywords !== undefined) nextKeywords = sanitizeKeywords(body.keywords);
      if (body.whenToUse !== undefined) nextWhen = String(body.whenToUse).trim().slice(0, 400);
      if (body.scope !== undefined) nextScope = String(body.scope).trim().slice(0, 240);
      if (body.body !== undefined) nextBody = String(body.body).trim();
      if (body.agents !== undefined) nextAgents = sanitizeSlugs(body.agents);
      if (body.rooms !== undefined) nextRooms = sanitizeSlugs(body.rooms);
      if (body.pinned !== undefined) nextPinned = Boolean(body.pinned);
      if (body.references !== undefined) nextRefs = sanitizeReferences(body.references);

      const lint = validateSkillRecord({
        slug: existing.slug, title: nextTitle, keywords: nextKeywords, whenToUse: nextWhen, body: nextBody, references: nextRefs,
      });
      if (!lint.ok) {
        return json(400, { error: lint.issues.find((i) => i.severity === 'error')?.message || 'Invalid skill update.', lint });
      }
      const now = new Date().toISOString();
      const nextVersion = action === 'assign' ? existing.version : existing.version + 1;
      const rendered = renderSkillMarkdown({
        title: nextTitle, slug: existing.slug, version: nextVersion, keywords: nextKeywords,
        agents: nextAgents, whenToUse: nextWhen, scope: nextScope, body: nextBody, updatedAt: now,
      });
      const revisions = action === 'assign'
        ? existing.revisions
        : [...existing.revisions, {
            version: nextVersion, at: now, actor: 'local-developer',
            note: typeof body.note === 'string' ? body.note.slice(0, 200) : `Revision v${nextVersion}`,
            content: rendered, sha256: sha256Hex(rendered),
          }].slice(-MAX_REVISIONS);
      const updated: SkillRecord = {
        ...existing,
        title: nextTitle,
        version: nextVersion,
        keywords: nextKeywords,
        whenToUse: nextWhen,
        scope: nextScope,
        body: nextBody,
        agents: nextAgents,
        rooms: nextRooms,
        pinned: nextPinned,
        references: nextRefs,
        revisions,
        updatedAt: now,
      };
      await writeLocalCustomSkill(workspace, updated);
      return json(200, { skill: withLint(updated) });
    }

    if (action === 'activate' || action === 'retire') {
      if (action === 'activate') {
        const lint = validateSkillRecord({
          slug: existing.slug, title: existing.title, keywords: existing.keywords,
          whenToUse: existing.whenToUse, body: existing.body, references: existing.references,
        });
        if (!lint.ok) return json(400, { error: lint.issues.find((i) => i.severity === 'error')?.message || 'Skill failed validation.', lint });
      }
      const now = new Date().toISOString();
      const updated: SkillRecord = {
        ...existing,
        status: action === 'activate' ? 'active' : 'retired',
        updatedAt: now,
        ...(action === 'activate' ? { activatedAt: now } : {}),
      };
      await writeLocalCustomSkill(workspace, updated);
      return json(200, { skill: withLint(updated) });
    }

    if (action === 'rollback') {
      const targetVersion = Number(body.version);
      const rev = existing.revisions.find((r) => r.version === targetVersion);
      if (!rev) return json(404, { error: `Revision v${targetVersion} not found.` });
      const parsed = parseSkillMarkdown(rev.content, existing.slug);
      const now = new Date().toISOString();
      const nextVersion = existing.version + 1;
      const rendered = renderSkillMarkdown({
        title: parsed.title || existing.title,
        slug: existing.slug,
        version: nextVersion,
        keywords: parsed.keywords.length ? parsed.keywords : existing.keywords,
        agents: existing.agents,
        whenToUse: parsed.whenToUse || existing.whenToUse,
        scope: parsed.scope || existing.scope,
        body: parsed.body,
        updatedAt: now,
      });
      const updated: SkillRecord = {
        ...existing,
        title: parsed.title || existing.title,
        version: nextVersion,
        keywords: parsed.keywords.length ? parsed.keywords : existing.keywords,
        whenToUse: parsed.whenToUse || existing.whenToUse,
        scope: parsed.scope || existing.scope,
        body: parsed.body,
        status: body.asDraft === false ? existing.status : 'draft',
        revisions: [...existing.revisions, {
          version: nextVersion, at: now, actor: 'local-developer',
          note: `Rolled back to v${targetVersion}`, content: rendered, sha256: sha256Hex(rendered),
        }].slice(-MAX_REVISIONS),
        updatedAt: now,
      };
      await writeLocalCustomSkill(workspace, updated);
      return json(200, { skill: withLint(updated) });
    }

    if (action === 'diff') {
      const fromVersion = body.fromVersion !== undefined ? Number(body.fromVersion) : existing.version;
      const fromRev = existing.revisions.find((r) => r.version === fromVersion) ?? existing.revisions.at(-1);
      if (!fromRev) return json(404, { error: 'Source revision not found.' });
      const toContent = typeof body.proposedContent === 'string'
        ? body.proposedContent
        : existing.revisions.find((r) => r.version === Number(body.toVersion ?? existing.version))?.content;
      if (toContent === undefined) return json(404, { error: 'Target revision not found.' });
      return json(200, {
        slug: existing.slug,
        fromVersion: fromRev.version,
        toVersion: typeof body.proposedContent === 'string' ? null : Number(body.toVersion ?? existing.version),
        ...computeSimpleDiff(fromRev.content, toContent),
      });
    }

    return json(400, { error: `Unknown skill action: ${action}` });
  } catch (err) {
    return json(400, { error: err instanceof Error ? err.message : 'Skill request failed.' });
  } finally {
    if (userDataDir) {
      if (prevUserDataDir === undefined) delete process.env.AGENT_OS_USER_DATA_DIR;
      else process.env.AGENT_OS_USER_DATA_DIR = prevUserDataDir;
    }
  }
}
