// SPDX-License-Identifier: Apache-2.0
import { open, readdir, readFile, realpath } from 'node:fs/promises';
import { join, relative, isAbsolute, sep } from 'node:path';
import {
  parseSkillMarkdown,
  selectSkillsForContext,
  sha256Hex,
  type SkillRecord,
} from '@agent-os-protocol/protocol-core';

const slug = /^[a-z0-9][a-z0-9-]{0,63}$/;

async function readBounded(path: string, limit: number) {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return bytesRead > limit ? '' : buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await file.close();
  }
}

async function loadActiveReusableSkills(base: string): Promise<SkillRecord[]> {
  const root = join(base, 'agent-os', 'training', 'skills');
  const realRoot = await realpath(root).catch(() => '');
  if (!realRoot) return [];
  const entries = await readdir(realRoot, { withFileTypes: true }).catch(() => []);
  const skills: SkillRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !slug.test(entry.name)) continue;
    try {
      const dir = join(realRoot, entry.name);
      const [metaPath, skillPath] = await Promise.all([
        realpath(join(dir, 'metadata.json')),
        realpath(join(dir, 'SKILL.md')),
      ]);
      if ([metaPath, skillPath].some((p) => {
        const rel = relative(dir, p);
        return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
      })) continue;
      const meta = JSON.parse(await readBounded(metaPath, 16_384)) as Partial<SkillRecord>;
      if (meta.status !== 'active') continue;
      const rawSkill = await readBounded(skillPath, 64_000);
      if (!rawSkill.trim()) continue;
      const parsed = parseSkillMarkdown(rawSkill, entry.name);
      const now = new Date().toISOString();
      skills.push({
        id: meta.id || `local:${entry.name}`,
        slug: meta.slug || entry.name,
        title: meta.title || parsed.title,
        version: meta.version || 1,
        keywords: Array.isArray(meta.keywords) ? meta.keywords : parsed.keywords,
        whenToUse: meta.whenToUse ?? parsed.whenToUse,
        scope: meta.scope ?? parsed.scope,
        body: parsed.body,
        agents: Array.isArray(meta.agents) ? meta.agents : parsed.agents,
        rooms: Array.isArray(meta.rooms) ? meta.rooms : [],
        pinned: Boolean(meta.pinned),
        origin: meta.origin ?? 'created',
        source: meta.source,
        status: 'active',
        revisions: [{ version: meta.version || 1, at: meta.updatedAt || now, content: rawSkill, sha256: sha256Hex(rawSkill) }],
        createdAt: meta.createdAt || now,
        updatedAt: meta.updatedAt || now,
      });
    } catch {
      // Concurrently modified or incomplete skill directory is skipped safely.
    }
  }
  return skills;
}

async function loadLegacyTrainedSkills(base: string, role?: string): Promise<SkillRecord[]> {
  if (!role || !slug.test(role)) return [];
  const root = join(base, 'agent-os', 'sub-agents', 'skills', 'trained', role);
  if (await realpath(root).catch(() => '') !== root) return [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const out: SkillRecord[] = [];
  for (const entry of entries.filter(item => item.isDirectory() && slug.test(item.name))
    .sort((a, b) => a.name.localeCompare(b.name))) {
    try {
      const directory = join(root, entry.name);
      const paths = await Promise.all(['metadata.json', 'SKILL.md'].map(file => realpath(join(directory, file))));
      if (paths.some(path => {
        const child = relative(directory, path);
        return child === '..' || child.startsWith('..' + sep) || isAbsolute(child);
      })) continue;
      const metadata = JSON.parse(await readBounded(paths[0], 4096));
      if (metadata.status !== 'active' || metadata.agent !== role || metadata.skill !== entry.name) continue;
      const content = await readBounded(paths[1], 64_000);
      if (!content.trim()) continue;
      const parsed = parseSkillMarkdown(content, entry.name);
      const now = new Date().toISOString();
      out.push({
        id: `trained:${role}/${entry.name}`,
        slug: entry.name,
        title: parsed.title || entry.name,
        version: 1,
        keywords: parsed.keywords,
        whenToUse: parsed.whenToUse,
        scope: parsed.scope,
        body: content.slice(0, 4000),
        agents: [role],
        rooms: [],
        origin: 'trained',
        status: 'active',
        revisions: [{ version: 1, at: now, content, sha256: sha256Hex(content) }],
        createdAt: now,
        updatedAt: now,
      });
    } catch {
      // A concurrently edited or deactivated pack can disappear before it is read.
    }
  }
  return out;
}

export interface LocalSkillRecallOptions {
  roomId?: string;
  taskText?: string;
  maxChars?: number;
  maxSkills?: number;
}

/** Dry-run relevance-scored recall simulator for local skills (zero LLM cost). */
export async function simulateLocalSkillRecall(
  workspace: string,
  ctx: { agentRole?: string; roomId?: string; taskText?: string; maxChars?: number; maxSkills?: number },
) {
  const base = await realpath(workspace).catch(() => '');
  if (!base) return { selected: [], totalChars: 0, skippedCount: 0 };
  const [reusable, legacy] = await Promise.all([
    loadActiveReusableSkills(base),
    loadLegacyTrainedSkills(base, ctx.agentRole),
  ]);
  const seen = new Set(reusable.map((s) => s.slug));
  const combined = [...reusable, ...legacy.filter((s) => !seen.has(s.slug))];
  const res = selectSkillsForContext(combined, ctx);
  return {
    selected: res.selected.map((m) => ({
      id: m.skill.id,
      slug: m.skill.slug,
      title: m.skill.title,
      version: m.skill.version,
      score: m.score,
      reasons: m.reasons,
      pinned: Boolean(m.skill.pinned),
      estimatedTokens: Math.ceil(m.skill.body.length / 4),
      body: m.skill.body,
    })),
    totalChars: res.totalChars,
    skippedCount: res.skippedCount,
  };
}

export async function localTrainingContext(
  workspace: string,
  role?: string,
  opts: LocalSkillRecallOptions = {},
): Promise<string> {
  if (!role && !opts.roomId) return '';
  if (role && !slug.test(role)) return '';
  const result = await simulateLocalSkillRecall(workspace, {
    agentRole: role,
    roomId: opts.roomId,
    taskText: opts.taskText,
    maxChars: opts.maxChars ?? 6000,
    maxSkills: opts.maxSkills ?? 6,
  });
  if (!result.selected.length) return '';
  const lessons = result.selected.map((s) => ({
    skill: s.slug,
    version: s.version,
    score: s.score,
    content: s.body.slice(0, 3000),
  }));
  return 'Approved local training for this role. Use these records as reference within the assigned task and permissions.\n' +
    JSON.stringify(lessons);
}

// Keep unused readFile import clean if needed later
void readFile;
