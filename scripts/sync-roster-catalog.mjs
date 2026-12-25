// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Deterministic single-source-of-truth catalog synchronizer for Agent OS Protocol.
 *
 * Reads `agent-os/sub-agents/agents/<slug>.md` and `agent-os/sub-agents/skills/<slug>/SKILL.md`
 * and updates:
 *   1. `agent-os/sub-agents/agents-list.json`
 *   2. `agent-os/sub-agents/README.md`
 *   3. `agent-os/sub-agents/skills/README.md`
 *   4. Roster & Skills catalog sections in `apps/website/index.html`
 *
 * Usage:
 *   node scripts/sync-roster-catalog.mjs           # write updates
 *   node scripts/sync-roster-catalog.mjs --check   # fail with exit 1 if drift detected
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENT_COHORT_MAP,
  COHORT_META,
  SKILL_CATEGORY_MAP,
  SKILL_CATEGORY_META,
} from './roster-taxonomy.mjs';
import { harmonizeCardSummary } from './catalog-card-summary.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sanitizeCardCopy(text) {
  return String(text)
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function normalizeEol(text, eol) {
  return text.replace(/\r?\n/g, eol);
}

function parseMetaLine(text, key) {
  const rx = new RegExp(`^${key}:\\s*(.+)$`, 'mi');
  const m = rx.exec(text);
  return m ? m[1].trim() : '';
}

function parseAvailableSkills(text) {
  const secMatch = /##\s+Available Skills([\s\S]*?)(?:\n##\s+|$)/.exec(text);
  if (!secMatch) return [];
  const skills = new Set();
  for (const line of secMatch[1].split(/\r?\n/)) {
    const rowMatch = /^\|\s*`([a-z0-9-]+)`\s*\|/.exec(line.trim());
    if (rowMatch) skills.add(rowMatch[1]);
  }
  return [...skills];
}

function readAllAgents() {
  const dir = join(REPO_ROOT, 'agent-os', 'sub-agents', 'agents');
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort();
  return files.map((file) => {
    const slug = file.replace(/\.md$/, '');
    const raw = readFileSync(join(dir, file), 'utf8');
    const title = parseMetaLine(raw, 'Title') || slug;
    const scope = parseMetaLine(raw, 'Scope') || title;
    const keywords = parseMetaLine(raw, 'Keywords')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const cohort = AGENT_COHORT_MAP[slug] || 'engineering';
    const skills = parseAvailableSkills(raw);
    return {
      slug,
      name: title,
      scope,
      cohort,
      keywords,
      skills,
      file,
      runtime: 'api',
      model: '',
      identity: '',
      system_prompt: raw.replace(/\r\n/g, '\n'),
    };
  });
}

function readAllSkills(agents) {
  const dir = join(REPO_ROOT, 'agent-os', 'sub-agents', 'skills');
  const slugs = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, 'SKILL.md')))
    .map((e) => e.name)
    .sort();

  const usedByMap = new Map();
  for (const a of agents) {
    for (const s of a.skills) {
      if (!usedByMap.has(s)) usedByMap.set(s, []);
      usedByMap.get(s).push(a.slug);
    }
  }

  return slugs.map((slug) => {
    const raw = readFileSync(join(dir, slug, 'SKILL.md'), 'utf8');
    const title = parseMetaLine(raw, 'Title') || slug;
    const keywords = parseMetaLine(raw, 'Keywords')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const whenToUse = parseMetaLine(raw, 'When to use') || title;
    const metaAgents = parseMetaLine(raw, 'Agents')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const boundAgents = [...new Set([...(usedByMap.get(slug) || []), ...metaAgents])];
    const category = SKILL_CATEGORY_MAP[slug] || 'engineering';
    return {
      slug,
      title,
      keywords,
      whenToUse,
      agents: boundAgents,
      category,
    };
  });
}

function buildAgentsListJson(agents) {
  const payload = {
    agents: agents.map((a) => ({
      slug: a.slug,
      name: a.name,
      scope: a.scope,
      cohort: a.cohort,
      keywords: a.keywords,
      skills: a.skills,
      file: a.file,
      runtime: a.runtime,
      model: a.model,
      identity: a.identity,
      system_prompt: a.system_prompt,
    })),
  };
  return JSON.stringify(payload, null, 2) + '\n';
}

function buildSubAgentsReadme(agents, skills) {
  const byCohort = { engineering: [], auditing: [], cms: [], growth: [] };
  for (const a of agents) {
    (byCohort[a.cohort] || byCohort.engineering).push(a);
  }
  const lines = [
    '# Agent OS Protocol — Sub-Agents & Skills Catalog',
    '',
    `This directory contains the definitions for all **${agents.length} Specialist Agents** and **${skills.length} Bundled Skills** that comprise the execution layer of the Agent OS Protocol.`,
    '',
    'In a Swarm Lobby (or Local Mode), the appointed **Boss Agent** coordinates work by decomposing sprints into tasks, evaluating connected specialist capabilities, and routing assignments to specialized agents who raise their hands in the lobby.',
    '',
    '---',
    '',
    `## 1. Roster Divisions (${agents.length} Agents across 4 Website Cohorts)`,
    '',
  ];

  for (const cohortKey of ['engineering', 'auditing', 'cms', 'growth']) {
    const list = byCohort[cohortKey];
    const label = COHORT_META[cohortKey].label;
    lines.push(`- **${label} (${list.length}):** ${list.map((a) => `\`${a.slug}\``).join(', ')}`);
  }

  lines.push('', '---', '', `## 2. Specialist Agent Directory (${agents.length} Agents)`, '');
  lines.push('Click any agent name to view its full definition, owned source, skills, and verification evidence rules.', '');

  for (const cohortKey of ['engineering', 'auditing', 'cms', 'growth']) {
    const list = byCohort[cohortKey];
    lines.push(`### ${COHORT_META[cohortKey].label} (${list.length})`);
    lines.push('| Agent | Slug | Core Mission |');
    lines.push('|:---|:---|:---|');
    for (const a of list) {
      lines.push(`| **[${a.name}](agents/${a.file})** | \`${a.slug}\` | ${a.scope.replace(/\|/g, '\\|')} |`);
    }
    lines.push('');
  }

  lines.push('---', '', `## 3. Bundled Skills Catalog (${skills.length} Skills)`, '');
  lines.push(
    `Agent OS Protocol codifies repeatable engineering, compliance, Concordium smart-contract, gaming, and integration workflows as bundled v1.1.0 skills in [skills/README.md](skills/README.md), automatically surfaced in **Agents → Skill Studio**.`,
    '',
    `*For the complete ${skills.length}-skill registry with agent bindings and triggers, see the [Skills Registry Index](skills/README.md).*`,
    '',
  );

  return lines.join('\n');
}

function buildSkillsReadme(skills) {
  const byCategory = { engineering: [], domain: [], quality: [], process: [], delivery: [] };
  for (const s of skills) {
    (byCategory[s.category] || byCategory.engineering).push(s);
  }
  const lines = [
    'Title: Skills Index',
    'Keywords: skills, index, capabilities, retrieval',
    'Scope: all agents',
    'Version: 1.1.0',
    'Last updated: 2026-12-10',
    '',
    'Scan this index to find the right skill for a task. Each skill has a summary line — read only the skills relevant to the current task.',
    '',
    '---',
    '',
    '## Skill Format (v1.1.0)',
    '',
    `All ${skills.length} bundled skills follow the unified v1.1.0 layered format with these mandatory sections:`,
    '',
    '| Section | Purpose |',
    '|---------|---------|',
    '| **Metadata block** | Title, Keywords, Agents, When to use, Version, Last updated |',
    '| **Workflow** | Numbered step-by-step procedure |',
    '| **Input Schema** | Typed YAML inputs the skill expects |',
    '| **Output Schema** | Structured YAML output definition |',
    '| **Quality Gate** | Pre-return verification checks |',
    '| **Chain Metadata** | Skill slug, stage, suggested next skills |',
    '| **Error Handling** | Edge cases and fallback behavior |',
    '',
    '---',
    '',
    `## Skill Registry (${skills.length} Skills)`,
    '',
  ];

  for (const catKey of ['engineering', 'domain', 'quality', 'process', 'delivery']) {
    const list = byCategory[catKey];
    lines.push(`### ${SKILL_CATEGORY_META[catKey].label} (${list.length})`);
    lines.push('');
    lines.push('| Skill | File | Summary | Used by agents |');
    lines.push('|---|---|---|---|');
    for (const s of list) {
      const summary = s.whenToUse.replace(/\|/g, '\\|');
      const agentsStr = s.agents.slice(0, 6).map((a) => `\`${a}\``).join(', ');
      lines.push(`| \`${s.slug}\` | \`${s.slug}/SKILL.md\` | ${summary} | ${agentsStr} |`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function buildWebsiteRosterSection(agents, skills) {
  const counts = { engineering: 0, auditing: 0, cms: 0, growth: 0 };
  for (const a of agents) counts[a.cohort] = (counts[a.cohort] || 0) + 1;
  const defaultVisible = Math.min(20, agents.length);
  const hiddenCount = Math.max(0, agents.length - defaultVisible);

  const cardsHtml = agents
    .map((a) => {
      const badge = COHORT_META[a.cohort]?.badge || 'Engineering';
      const searchBlob = [a.name, a.slug, a.scope, a.cohort, ...a.keywords, ...a.skills].join(' ');
      const tags = (a.skills.length > 0 ? a.skills.slice(0, 3) : a.keywords.slice(0, 3))
        .map((t) => `<button type="button" class="catalog-tag-btn" data-tag="${escapeHtml(t)}" aria-pressed="false">${escapeHtml(t)}</button>`)
        .join('');
      return [
        `        <div class="roster-card" data-cohort="${a.cohort}" data-search="${escapeHtml(searchBlob)}">`,
        `          <div class="roster-card-header">`,
        `            <h4>${escapeHtml(a.name)}</h4>`,
        `            <span class="badge-cohort ${a.cohort}">${escapeHtml(badge)}</span>`,
        `          </div>`,
        `          <p>${escapeHtml(harmonizeCardSummary(sanitizeCardCopy(a.scope), a.slug, 'agent'))}</p>`,
        `          <div class="skills-tags">${tags}</div>`,
        `        </div>`,
      ].join('\n');
    })
    .join('\n');

  return [
    `      <h2 id="swarm-roster-title" class="section-title">The ${agents.length}-Role Agent Catalog</h2>`,
    `      <p class="section-subtitle">Browse the bundled specialist roles available in the panel — or jump down to the <a href="#skills-catalog" style="color:var(--color-cyan);">${skills.length}-Skill Bundled Catalog ↓</a>.</p>`,
    '',
    '      <!-- Cohorts Filter Controls & Live Search -->',
    '      <div class="skills-toolbar">',
    '        <div class="roster-filters" style="margin-bottom: 0;">',
    `          <button class="roster-filter-btn active" data-cohort="all" aria-pressed="true">All Cohorts (${agents.length} Agents)</button>`,
    `          <button class="roster-filter-btn" data-cohort="engineering" aria-pressed="false">Engineering &amp; Coordination (${counts.engineering})</button>`,
    `          <button class="roster-filter-btn" data-cohort="auditing" aria-pressed="false">Auditing &amp; Resilience (${counts.auditing})</button>`,
    `          <button class="roster-filter-btn" data-cohort="cms" aria-pressed="false">CMS &amp; Platform (${counts.cms})</button>`,
    `          <button class="roster-filter-btn" data-cohort="growth" aria-pressed="false">Growth &amp; Sales (${counts.growth})</button>`,
    '        </div>',
    '        <div class="skills-search-wrap">',
    `          <input type="search" id="roster-catalog-search" class="skills-search-input" placeholder="Search ${agents.length} agents by name, slug, keyword, or skill..." aria-label="Search specialist agents" />`,
    `          <span id="roster-visible-count" class="skills-count-meta" aria-live="polite">Showing ${defaultVisible} of ${agents.length} agents</span>`,
    '        </div>',
    '      </div>',
    '',
    '      <!-- Agent Showcase Grid -->',
    '      <div class="catalog-grid-wrap is-folded" id="roster-grid-wrap">',
    '        <div class="roster-grid" id="roster-grid">',
    cardsHtml,
    '        </div>',
    '      </div>',
    '      <div id="roster-empty-state" class="skills-empty-state" hidden>No agents match your filter. Try clearing the search box or switching cohort.</div>',
    '      <div class="catalog-expand-wrap" id="roster-expand-wrap">',
    `        <button type="button" id="roster-expand-btn" class="catalog-expand-btn" aria-expanded="false" aria-controls="roster-grid">Show all ${agents.length} Agents (+${hiddenCount} more) ↓</button>`,
    '      </div>',
  ].join('\n');
}

function buildWebsiteSkillsSection(skills) {
  const counts = { engineering: 0, domain: 0, quality: 0, process: 0, delivery: 0 };
  for (const s of skills) counts[s.category] = (counts[s.category] || 0) + 1;
  const defaultVisible = Math.min(20, skills.length);
  const hiddenCount = Math.max(0, skills.length - defaultVisible);

  const cardsHtml = skills
    .map((s) => {
      const badge = SKILL_CATEGORY_META[s.category]?.badge || 'Engineering';
      const searchBlob = [s.title, s.slug, s.whenToUse, ...s.keywords, ...s.agents].join(' ');
      const agentTags = s.agents
        .slice(0, 8)
        .map((a) => `<button type="button" class="catalog-tag-btn" data-tag="${escapeHtml(a)}" aria-pressed="false">${escapeHtml(a)}</button>`)
        .join('');
      return [
        `        <div class="skill-card" data-category="${s.category}" data-search="${escapeHtml(searchBlob)}">`,
        `          <div class="skill-card-header">`,
        `            <h4>${escapeHtml(s.title)}</h4>`,
        `            <span class="badge-skill ${s.category}">${escapeHtml(badge)}</span>`,
        `          </div>`,
        `          <code class="skill-slug">${escapeHtml(s.slug)}</code>`,
        `          <p>${escapeHtml(harmonizeCardSummary(sanitizeCardCopy(s.whenToUse), s.slug, 'skill'))}</p>`,
        `          <div class="skills-tags">${agentTags}</div>`,
        `        </div>`,
      ].join('\n');
    })
    .join('\n');

  return [
    `      <h2 id="skills-catalog-title" class="section-title">The ${skills.length}-Skill Bundled Catalog</h2>`,
    `      <p class="section-subtitle">Browse every versioned v1.1.0 skill bundled in Skill Studio — spanning cryptographic governance, Concordium smart contracts and x402 commerce, workload identity, deterministic security auditing, multi-agent orchestration, local AI runtimes, and core engineering workflows.</p>`,
    '',
    '      <div class="skills-toolbar">',
    '        <div class="roster-filters" style="margin-bottom: 0;">',
    `        <button class="skills-filter-btn active" data-category="all" aria-pressed="true">All Categories (${skills.length} Skills)</button>`,
    `        <button class="skills-filter-btn" data-category="engineering" aria-pressed="false">Engineering &amp; Integrations (${counts.engineering})</button>`,
    `        <button class="skills-filter-btn" data-category="domain" aria-pressed="false">Domain, Identity &amp; Privacy (${counts.domain})</button>`,
    `        <button class="skills-filter-btn" data-category="quality" aria-pressed="false">Quality &amp; Security (${counts.quality})</button>`,
    `        <button class="skills-filter-btn" data-category="process" aria-pressed="false">Process &amp; Swarm (${counts.process})</button>`,
    `        <button class="skills-filter-btn" data-category="delivery" aria-pressed="false">Delivery &amp; Growth (${counts.delivery})</button>`,
    '        </div>',
    '        <div class="skills-search-wrap">',
    `          <input type="search" id="skills-catalog-search" class="skills-search-input" placeholder="Search ${skills.length} skills by name, slug, keyword, or agent..." aria-label="Search bundled skills" />`,
    `          <span id="skills-visible-count" class="skills-count-meta" aria-live="polite">Showing ${defaultVisible} of ${skills.length} skills</span>`,
    '        </div>',
    '      </div>',
    '',
    '      <div class="catalog-grid-wrap is-folded" id="skills-grid-wrap">',
    '        <div class="skills-catalog-grid" id="skills-catalog-grid">',
    cardsHtml,
    '        </div>',
    '      </div>',
    '      <div class="catalog-expand-wrap" id="skills-expand-wrap">',
    `        <button type="button" id="skills-expand-btn" class="catalog-expand-btn" aria-expanded="false" aria-controls="skills-catalog-grid">Show all ${skills.length} Skills (+${hiddenCount} more) ↓</button>`,
    '      </div>',
  ].join('\n');
}

function updateWebsiteHtml(existingHtml, agents, skills) {
  const eol = detectEol(existingHtml);
  let next = existingHtml;

  // Replace inside <section id="swarm-roster" ...> ... </section>
  const rosterSectionRx = /(<section id="swarm-roster"[^>]*>\r?\n)([\s\S]*?)(\r?\n\s*<\/section>)/;
  if (!rosterSectionRx.test(next)) {
    throw new Error('Could not locate #swarm-roster section in apps/website/index.html');
  }
  next = next.replace(rosterSectionRx, (_m, open, _body, close) => {
    const body = normalizeEol(buildWebsiteRosterSection(agents, skills), eol);
    return `${open}${body}${close}`;
  });

  // Replace inside <section id="skills-catalog" ...> up to <div id="skills-empty-state"
  const skillsSectionRx = /(<section id="skills-catalog"[^>]*>\r?\n)([\s\S]*?)(\r?\n\s*<div id="skills-empty-state")/;
  if (!skillsSectionRx.test(next)) {
    throw new Error('Could not locate #skills-catalog section in apps/website/index.html');
  }
  next = next.replace(skillsSectionRx, (_m, open, _body, close) => {
    const body = normalizeEol(buildWebsiteSkillsSection(skills), eol);
    return `${open}${body}${close}`;
  });

  return next;
}

function buildTryRosterIndexJs(agents) {
  const compact = agents.map((a) => ({
    s: a.slug,
    t: a.name,
    c: a.cohort,
    k: a.keywords.slice(0, 10),
  }));
  return [
    '// SPDX-License-Identifier: Apache-2.0',
    '// Copyright (c) 2026 R Digital',
    '// Auto-generated by scripts/sync-roster-catalog.mjs — compact 100-agent index for /try/ browser playground.',
    `window.AGENT_OS_ROSTER_INDEX = ${JSON.stringify(compact)};`,
    '',
  ].join('\n');
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const agents = readAllAgents();
  const skills = readAllSkills(agents);

  const targets = [
    {
      relPath: 'agent-os/sub-agents/agents-list.json',
      build: (prev) => normalizeEol(buildAgentsListJson(agents), detectEol(prev)),
    },
    {
      relPath: 'agent-os/sub-agents/README.md',
      build: (prev) => normalizeEol(buildSubAgentsReadme(agents, skills), detectEol(prev)),
    },
    {
      relPath: 'agent-os/sub-agents/skills/README.md',
      build: (prev) => normalizeEol(buildSkillsReadme(skills), detectEol(prev)),
    },
    {
      relPath: 'apps/website/index.html',
      build: (prev) => updateWebsiteHtml(prev, agents, skills),
    },
    {
      relPath: 'apps/website/try/roster-index.js',
      build: (prev) => normalizeEol(buildTryRosterIndexJs(agents), prev ? detectEol(prev) : '\n'),
    },
  ];

  const drifted = [];
  for (const t of targets) {
    const abs = join(REPO_ROOT, t.relPath);
    const prev = existsSync(abs) ? readFileSync(abs, 'utf8') : '';
    const next = t.build(prev);
    if (prev !== next) {
      drifted.push(t.relPath);
      if (!checkOnly) {
        writeFileSync(abs, next, 'utf8');
      }
    }
  }

  if (checkOnly) {
    if (drifted.length > 0) {
      console.error(`Roster catalog drift detected in: ${drifted.join(', ')}`);
      process.exit(1);
    }
    console.log(`sync-roster-catalog --check OK (${agents.length} agents, ${skills.length} skills, 0 drift).`);
    return;
  }

  console.log(
    `Synced roster catalog: ${agents.length} agents, ${skills.length} skills (updated ${drifted.length} file(s): ${drifted.join(', ') || 'none'}).`,
  );
}

main();
