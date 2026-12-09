// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hosted Skill Store — lobby-scoped CRUD, revision history, multi-agent & room assignment,
 * validation, diffing, and rollback backed by `HostedState.skills`.
 */

import { randomUUID } from 'node:crypto';
import type { LobbyStore } from '../store.js';
import {
  SKILL_SLUG_RE,
  computeSimpleDiff,
  parseSkillMarkdown,
  renderSkillMarkdown,
  sha256Hex,
  slugifySkillName,
  validateSkillRecord,
  type SkillLintReport,
  type SkillOrigin,
  type SkillRecord,
  type SkillReferenceFile,
} from '@agent-os-protocol/protocol-core';

export const MAX_HOSTED_SKILLS = 100;
const MAX_REVISIONS = 25;

export interface HostedSkillView extends SkillRecord {
  lint: SkillLintReport;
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

function withLint(skill: SkillRecord): HostedSkillView {
  return {
    ...skill,
    lint: validateSkillRecord({
      slug: skill.slug,
      title: skill.title,
      keywords: skill.keywords,
      whenToUse: skill.whenToUse,
      body: skill.body,
      references: skill.references,
    }),
  };
}

export function listHostedSkills(store: LobbyStore, lobbyId: string): HostedSkillView[] {
  const skills = store.readHostedState(lobbyId).skills ?? [];
  return skills.map(withLint);
}

export function getHostedSkill(store: LobbyStore, lobbyId: string, idOrSlug: string): HostedSkillView | undefined {
  const skills = store.readHostedState(lobbyId).skills ?? [];
  const found = skills.find((s) => s.id === idOrSlug || s.slug === idOrSlug);
  return found ? withLint(found) : undefined;
}

export interface CreateHostedSkillInput {
  slug?: string;
  title?: string;
  content?: string;
  body?: string;
  keywords?: string[] | string;
  whenToUse?: string;
  scope?: string;
  agents?: string[];
  rooms?: string[];
  pinned?: boolean;
  origin?: SkillOrigin;
  source?: string;
  references?: Array<{ name: string; content: string }>;
  note?: string;
}

export function createHostedSkill(
  store: LobbyStore,
  lobbyId: string,
  actor: string,
  input: CreateHostedSkillInput,
): { ok: true; skill: HostedSkillView } | { ok: false; status: number; error: string; lint?: SkillLintReport } {
  const rawInput = typeof input.content === 'string' && input.content.trim()
    ? input.content
    : (typeof input.body === 'string' ? input.body : '');
  const parsed = parseSkillMarkdown(rawInput, input.slug || input.title || '');
  const slug = slugifySkillName(input.slug?.trim() || parsed.slug || input.title || '');
  const title = (input.title?.trim() || parsed.title || slug).slice(0, 120);
  const body = (typeof input.body === 'string' && input.body.trim() ? input.body : parsed.body).trim();
  const keywords = input.keywords !== undefined ? sanitizeKeywords(input.keywords) : parsed.keywords;
  const whenToUse = (input.whenToUse !== undefined ? String(input.whenToUse) : parsed.whenToUse).trim().slice(0, 400);
  const scope = (input.scope !== undefined ? String(input.scope) : (parsed.scope || whenToUse)).trim().slice(0, 240);
  const agents = input.agents !== undefined ? sanitizeSlugs(input.agents) : parsed.agents;
  const rooms = sanitizeSlugs(input.rooms);
  const references = sanitizeReferences(input.references);

  const lint = validateSkillRecord({ slug, title, keywords, whenToUse, body, references });
  if (!lint.ok) {
    return {
      ok: false,
      status: 400,
      error: lint.issues.find((i) => i.severity === 'error')?.message || 'Invalid skill definition.',
      lint,
    };
  }

  const existing = store.readHostedState(lobbyId).skills ?? [];
  if (existing.length >= MAX_HOSTED_SKILLS) {
    return { ok: false, status: 409, error: `This lobby has reached its skill limit (${MAX_HOSTED_SKILLS}).` };
  }
  if (existing.some((s) => s.slug === slug)) {
    return { ok: false, status: 409, error: `A skill with slug '${slug}' already exists in this lobby.` };
  }

  const now = new Date().toISOString();
  const rendered = renderSkillMarkdown({
    title, slug, version: 1, keywords, agents, whenToUse, scope, body, updatedAt: now,
  });
  const record: SkillRecord = {
    id: randomUUID(),
    slug,
    title,
    version: 1,
    keywords,
    whenToUse,
    scope,
    body,
    agents,
    rooms,
    pinned: Boolean(input.pinned),
    origin: input.origin ?? 'created',
    ...(input.source ? { source: String(input.source).slice(0, 500) } : {}),
    status: 'draft',
    ...(references ? { references } : {}),
    revisions: [{
      version: 1,
      at: now,
      actor,
      note: input.note?.slice(0, 200) || 'Initial draft',
      content: rendered,
      sha256: sha256Hex(rendered),
    }],
    createdAt: now,
    updatedAt: now,
  };

  store.mutateHostedState(lobbyId, (state) => {
    (state.skills ??= []).push(record);
    state.audit.push({ at: Date.now(), actor, action: 'skill_created', subject: record.id, target: record.slug });
  });
  return { ok: true, skill: withLint(record) };
}

export interface EditHostedSkillInput {
  title?: string;
  keywords?: string[] | string;
  whenToUse?: string;
  scope?: string;
  body?: string;
  content?: string;
  agents?: string[];
  rooms?: string[];
  pinned?: boolean;
  references?: Array<{ name: string; content: string }>;
  note?: string;
}

export function editHostedSkill(
  store: LobbyStore,
  lobbyId: string,
  idOrSlug: string,
  actor: string,
  patch: EditHostedSkillInput,
): { ok: true; skill: HostedSkillView } | { ok: false; status: number; error: string; lint?: SkillLintReport } {
  const current = (store.readHostedState(lobbyId).skills ?? []).find((s) => s.id === idOrSlug || s.slug === idOrSlug);
  if (!current) return { ok: false, status: 404, error: 'Skill not found.' };

  let nextTitle = current.title;
  let nextKeywords = current.keywords;
  let nextWhen = current.whenToUse;
  let nextScope = current.scope;
  let nextBody = current.body;
  let nextAgents = current.agents;
  let nextRooms = current.rooms;
  let nextPinned = current.pinned;
  let nextRefs = current.references;

  if (typeof patch.content === 'string' && patch.content.trim()) {
    const parsed = parseSkillMarkdown(patch.content, current.slug);
    nextTitle = (parsed.title || nextTitle).slice(0, 120);
    if (parsed.keywords.length) nextKeywords = parsed.keywords;
    if (parsed.whenToUse) nextWhen = parsed.whenToUse.slice(0, 400);
    if (parsed.scope) nextScope = parsed.scope.slice(0, 240);
    if (parsed.agents.length) nextAgents = parsed.agents;
    nextBody = parsed.body;
  }
  if (patch.title !== undefined) nextTitle = String(patch.title).trim().slice(0, 120);
  if (patch.keywords !== undefined) nextKeywords = sanitizeKeywords(patch.keywords);
  if (patch.whenToUse !== undefined) nextWhen = String(patch.whenToUse).trim().slice(0, 400);
  if (patch.scope !== undefined) nextScope = String(patch.scope).trim().slice(0, 240);
  if (patch.body !== undefined) nextBody = String(patch.body).trim();
  if (patch.agents !== undefined) nextAgents = sanitizeSlugs(patch.agents);
  if (patch.rooms !== undefined) nextRooms = sanitizeSlugs(patch.rooms);
  if (patch.pinned !== undefined) nextPinned = Boolean(patch.pinned);
  if (patch.references !== undefined) nextRefs = sanitizeReferences(patch.references);

  const lint = validateSkillRecord({
    slug: current.slug, title: nextTitle, keywords: nextKeywords, whenToUse: nextWhen, body: nextBody, references: nextRefs,
  });
  if (!lint.ok) {
    return {
      ok: false,
      status: 400,
      error: lint.issues.find((i) => i.severity === 'error')?.message || 'Invalid skill update.',
      lint,
    };
  }

  const now = new Date().toISOString();
  const nextVersion = current.version + 1;
  const rendered = renderSkillMarkdown({
    title: nextTitle, slug: current.slug, version: nextVersion, keywords: nextKeywords,
    agents: nextAgents, whenToUse: nextWhen, scope: nextScope, body: nextBody, updatedAt: now,
  });

  let updated!: SkillRecord;
  store.mutateHostedState(lobbyId, (state) => {
    const target = state.skills?.find((s) => s.id === current.id);
    if (!target) return;
    target.title = nextTitle;
    target.version = nextVersion;
    target.keywords = nextKeywords;
    target.whenToUse = nextWhen;
    target.scope = nextScope;
    target.body = nextBody;
    target.agents = nextAgents;
    target.rooms = nextRooms;
    target.pinned = nextPinned;
    target.references = nextRefs;
    target.updatedAt = now;
    target.revisions.push({
      version: nextVersion,
      at: now,
      actor,
      note: patch.note?.slice(0, 200) || `Revision v${nextVersion}`,
      content: rendered,
      sha256: sha256Hex(rendered),
    });
    if (target.revisions.length > MAX_REVISIONS) {
      target.revisions = target.revisions.slice(-MAX_REVISIONS);
    }
    updated = { ...target };
    state.audit.push({ at: Date.now(), actor, action: 'skill_updated', subject: target.id, target: `${target.slug}@v${nextVersion}` });
  });

  return { ok: true, skill: withLint(updated) };
}

export function transitionHostedSkill(
  store: LobbyStore,
  lobbyId: string,
  idOrSlug: string,
  actor: string,
  action: 'activate' | 'retire',
): { ok: true; skill: HostedSkillView } | { ok: false; status: number; error: string } {
  const current = (store.readHostedState(lobbyId).skills ?? []).find((s) => s.id === idOrSlug || s.slug === idOrSlug);
  if (!current) return { ok: false, status: 404, error: 'Skill not found.' };

  if (action === 'activate') {
    const lint = validateSkillRecord({
      slug: current.slug, title: current.title, keywords: current.keywords,
      whenToUse: current.whenToUse, body: current.body, references: current.references,
    });
    if (!lint.ok) {
      return { ok: false, status: 400, error: lint.issues.find((i) => i.severity === 'error')?.message || 'Skill failed validation.' };
    }
  }

  const now = new Date().toISOString();
  let updated!: SkillRecord;
  store.mutateHostedState(lobbyId, (state) => {
    const target = state.skills?.find((s) => s.id === current.id);
    if (!target) return;
    target.status = action === 'activate' ? 'active' : 'retired';
    target.updatedAt = now;
    if (action === 'activate') target.activatedAt = now;
    updated = { ...target };
    state.audit.push({
      at: Date.now(), actor,
      action: action === 'activate' ? 'skill_activated' : 'skill_retired',
      subject: target.id,
      target: `${target.slug}@v${target.version}`,
    });
  });

  return { ok: true, skill: withLint(updated) };
}

export function rollbackHostedSkill(
  store: LobbyStore,
  lobbyId: string,
  idOrSlug: string,
  actor: string,
  targetVersion: number,
  asDraft = true,
): { ok: true; skill: HostedSkillView } | { ok: false; status: number; error: string } {
  const current = (store.readHostedState(lobbyId).skills ?? []).find((s) => s.id === idOrSlug || s.slug === idOrSlug);
  if (!current) return { ok: false, status: 404, error: 'Skill not found.' };
  const rev = current.revisions.find((r) => r.version === targetVersion);
  if (!rev) return { ok: false, status: 404, error: `Revision v${targetVersion} not found.` };

  const edited = editHostedSkill(store, lobbyId, current.id, actor, {
    content: rev.content,
    note: `Rolled back to v${targetVersion}`,
  });
  if (!edited.ok) return edited;

  if (asDraft) {
    store.mutateHostedState(lobbyId, (state) => {
      const target = state.skills?.find((s) => s.id === current.id);
      if (target) target.status = 'draft';
      state.audit.push({ at: Date.now(), actor, action: 'skill_rolled_back', subject: current.id, target: `${current.slug}@v${targetVersion}` });
    });
  }
  const latest = getHostedSkill(store, lobbyId, current.id)!;
  return { ok: true, skill: latest };
}

export function diffHostedSkill(
  store: LobbyStore,
  lobbyId: string,
  idOrSlug: string,
  fromVersion?: number,
  toVersion?: number,
  proposedContent?: string,
) {
  const current = (store.readHostedState(lobbyId).skills ?? []).find((s) => s.id === idOrSlug || s.slug === idOrSlug);
  if (!current) return null;
  const fromRev = fromVersion !== undefined
    ? current.revisions.find((r) => r.version === fromVersion)
    : current.revisions.at(-1);
  if (!fromRev) return null;
  const afterText = typeof proposedContent === 'string'
    ? proposedContent
    : (toVersion !== undefined ? current.revisions.find((r) => r.version === toVersion)?.content : current.revisions.at(-1)?.content);
  if (afterText === undefined) return null;
  return {
    slug: current.slug,
    fromVersion: fromRev.version,
    toVersion: typeof proposedContent === 'string' ? null : (toVersion ?? current.version),
    ...computeSimpleDiff(fromRev.content, afterText),
  };
}

/**
 * Attach a pending refinement proposal (with diff preview) to an existing hosted skill, or create
 * a new draft skill if none exists. Never overwrites or auto-activates an active skill.
 */
export function proposeHostedSkillRefinement(
  store: LobbyStore,
  lobbyId: string,
  actor: string,
  input: { slug: string; reason: string; proposedContent: string; source?: string },
): { ok: true; skill: HostedSkillView } | { ok: false; status: number; error: string } {
  const slug = slugifySkillName(input.slug || '');
  if (!SKILL_SLUG_RE.test(slug)) return { ok: false, status: 400, error: 'Invalid skill slug.' };
  const parsed = parseSkillMarkdown(input.proposedContent || '', slug);
  const lint = validateSkillRecord({
    slug, title: parsed.title, keywords: parsed.keywords, whenToUse: parsed.whenToUse, body: parsed.body,
  });
  if (!lint.ok) {
    return { ok: false, status: 400, error: lint.issues.find((i) => i.severity === 'error')?.message || 'Proposed refinement failed validation.' };
  }

  const current = (store.readHostedState(lobbyId).skills ?? []).find((s) => s.slug === slug);
  if (!current) {
    return createHostedSkill(store, lobbyId, actor, {
      slug,
      title: parsed.title,
      content: input.proposedContent,
      origin: 'trained',
      source: input.source,
      note: input.reason?.slice(0, 200) || 'Proposed skill draft',
    });
  }

  const now = new Date().toISOString();
  const renderedCurrent = current.revisions.at(-1)?.content ?? renderSkillMarkdown(current);
  const diffInfo = computeSimpleDiff(renderedCurrent, input.proposedContent);
  let updated!: SkillRecord;
  store.mutateHostedState(lobbyId, (state) => {
    const target = state.skills?.find((s) => s.id === current.id);
    if (!target) return;
    target.pendingRefinement = {
      id: randomUUID(),
      reason: String(input.reason || 'Proposed refinement').slice(0, 300),
      ...(input.source ? { source: input.source.slice(0, 500) } : {}),
      actor,
      proposedContent: input.proposedContent,
      diff: diffInfo.diff,
      createdAt: now,
    };
    target.updatedAt = now;
    updated = { ...target };
    state.audit.push({ at: Date.now(), actor, action: 'skill_refinement_proposed', subject: target.id, target: target.slug });
  });
  return { ok: true, skill: withLint(updated) };
}

export function resolveHostedSkillRefinement(
  store: LobbyStore,
  lobbyId: string,
  idOrSlug: string,
  actor: string,
  decision: 'accept' | 'dismiss',
): { ok: true; skill: HostedSkillView } | { ok: false; status: number; error: string } {
  const current = (store.readHostedState(lobbyId).skills ?? []).find((s) => s.id === idOrSlug || s.slug === idOrSlug);
  if (!current || !current.pendingRefinement) {
    return { ok: false, status: 404, error: 'No pending refinement found for this skill.' };
  }
  const proposal = current.pendingRefinement;
  if (decision === 'accept') {
    const edited = editHostedSkill(store, lobbyId, current.id, actor, {
      content: proposal.proposedContent,
      note: `Accepted refinement: ${proposal.reason.slice(0, 120)}`,
    });
    if (!edited.ok) return edited;
  }
  store.mutateHostedState(lobbyId, (state) => {
    const target = state.skills?.find((s) => s.id === current.id);
    if (target) delete target.pendingRefinement;
    state.audit.push({
      at: Date.now(), actor,
      action: decision === 'accept' ? 'skill_refinement_accepted' : 'skill_refinement_dismissed',
      subject: current.id, target: current.slug,
    });
  });
  return { ok: true, skill: getHostedSkill(store, lobbyId, current.id)! };
}
