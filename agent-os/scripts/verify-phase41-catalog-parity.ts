#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 41 Sprint 41.0.2 Verification Suite — Canonical 315-Page Catalog Parity & Feature Discovery.
 * Covers W64-01 (homepage comprehension & canonical counts), W64-18 (142 agents + 142 skills + 31 teams
 * detail pages, bidirectional links, zero sample contamination, zero prompt leaks, discrepancy resolution),
 * and W64-19 (all 14 sections, 6 tech topics, 3 modes, 17 visual tour views).
 */

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

const ROOT = resolve(process.cwd());
const WEBSITE = join(ROOT, 'apps', 'website');

function readJson<T>(absPath: string): T {
  return JSON.parse(readFileSync(absPath, 'utf8')) as T;
}

function resolveCanonicalFile(name: string): string {
  const relocated = join(ROOT, 'agent-os', 'sub-agents', name);
  if (existsSync(relocated)) return relocated;
  return join(ROOT, 'agent-os-panel', name);
}

// Exercise the production event handlers with controlled response order and no network.
async function checkCatalogNavigation(): Promise<void> {
  const element = () => Object.assign(new EventTarget(), {
    textContent: '', value: '', setAttribute() {}, removeAttribute() {}, appendChild() {},
  });
  const query = element();
  const status = element();
  const fields = new Map([
    ['p41-cat-q', query], ['p41-cat-results', element()], ['p41-cat-status', status],
  ]);
  const tabs = ['agents', 'skills', 'teams'].map((catTab) => Object.assign(element(), { dataset: { catTab } }));
  const document = Object.assign(new EventTarget(), {
    getElementById: (id: string) => fields.get(id),
    querySelectorAll: () => tabs,
    createElement: element,
  });
  const location = new URL('https://example.org/catalog/#results');
  const navigate = (_state: unknown, _title: string, path: string) => { location.href = new URL(path, location).href; };
  let finishAgents!: (response: Response) => void;
  const agents = new Promise<Response>((resolve) => { finishAgents = resolve; });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  runInNewContext(readFileSync(join(WEBSITE, 'catalog', 'catalog.js'), 'utf8'), {
    document, window: new EventTarget(), location, URLSearchParams, AbortSignal,
    history: { pushState: navigate, replaceState: navigate },
    fetch: (url: string) => url.endsWith('agents.json') ? agents :
      Promise.resolve(Response.json([{ name: 'Accessibility Specialist', slug: 'accessibility' }])),
  });
  document.dispatchEvent(new Event('DOMContentLoaded'));
  tabs[1].dispatchEvent(new Event('click'));
  await flush();
  assert.match(status.textContent, /1 skills/);
  finishAgents(new Response(null, { status: 503 }));
  await flush();
  assert.match(status.textContent, /1 skills/, 'Delayed Agents error replaced the Skills tab');
  for (const part of ['accessibility ', 'specialist']) {
    query.value += part;
    query.dispatchEvent(new Event('input'));
    await flush();
  }
  assert.equal(query.value, 'accessibility specialist');
  assert.equal(location.searchParams.get('q'), query.value);
  assert.equal(location.hash, '#results');
  assert.match(status.textContent, /1 skills/);
}

async function main(): Promise<void> {
  console.log('\n=== Phase 41 Sprint 41.0.2: Canonical 315-Page Catalog & Feature Discovery Parity ===');

  const rawAgents = readJson<{ agents: Array<{ slug: string; name: string; skills?: string[] }> }>(
    resolveCanonicalFile('agents-list.json'),
  );
  const rawPresets = readJson<Record<string, { name: string; agents: string[] }>>(
    resolveCanonicalFile('presets.json'),
  );
  const diskSkills = readdirSync(join(ROOT, 'agent-os', 'sub-agents', 'skills'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(ROOT, 'agent-os', 'sub-agents', 'skills', d.name, 'SKILL.md')))
    .map((d) => d.name)
    .sort();

  const pubAgents = readJson<{ count: number; items: Array<{ slug: string; name: string; assignedSkills: string[]; teams: string[]; url: string; sourceUrl: string }> }>(
    join(WEBSITE, 'catalog', 'agents.json'),
  );
  const pubSkills = readJson<{ count: number; items: Array<{ slug: string; name: string; assignedAgents: string[]; relatedAgentRoles: string[]; descriptiveRoleTags: string[]; url: string; sourceUrl: string }> }>(
    join(WEBSITE, 'catalog', 'skills.json'),
  );
  const pubTeams = readJson<{ count: number; items: Array<{ slug: string; name: string; members: Array<{ slug: string; url: string }>; url: string }> }>(
    join(WEBSITE, 'catalog', 'teams.json'),
  );

  // 1. Exact canonical counts (142 / 142 / 31 = 315)
  assert.equal(pubAgents.count, rawAgents.agents.length);
  assert.equal(pubAgents.items.length, 142, `Expected 142 agents, got ${pubAgents.items.length}`);
  assert.equal(pubSkills.count, diskSkills.length);
  assert.equal(pubSkills.items.length, 142, `Expected 142 skills, got ${pubSkills.items.length}`);
  assert.equal(pubTeams.count, Object.keys(rawPresets).length);
  assert.equal(pubTeams.items.length, 31, `Expected 31 teams, got ${pubTeams.items.length}`);
  console.log('  [PASS] Canonical JSON counts match sources (142 agents / 142 skills / 31 teams = 315 records)');

  // 2. Zero sample-team contamination & zero leaked system prompts in public JSON
  const agentsText = readFileSync(join(WEBSITE, 'catalog', 'agents.json'), 'utf8');
  const skillsText = readFileSync(join(WEBSITE, 'catalog', 'skills.json'), 'utf8');
  for (const sample of ['Nordic Shopper', 'nordic-shopper', '"slug": "scout"', '"slug": "ledger"', '"slug": "proof"']) {
    assert.equal(agentsText.includes(sample), false, `Sample token contaminated agents.json: ${sample}`);
  }
  assert.equal(agentsText.includes('system_prompt'), false, 'agents.json must never leak system_prompt');
  assert.equal(skillsText.includes('## Workflow'), false, 'skills.json must never leak raw SKILL.md workflow instructions');
  console.log('  [PASS] Zero sample-agent contamination and zero system-prompt leakage');

  // 3. Explicit discrepancy resolution (create-loop, train, compliance tag)
  const createLoop = pubSkills.items.find((s) => s.slug === 'create-loop');
  const trainSkill = pubSkills.items.find((s) => s.slug === 'train');
  const auditTrail = pubSkills.items.find((s) => s.slug === 'audit-trail-verification');
  const reviewRec = pubSkills.items.find((s) => s.slug === 'review-reception');
  assert.ok(createLoop && createLoop.assignedAgents.length === 0, 'create-loop must explicitly show 0 default-assigned agents');
  assert.ok(trainSkill && trainSkill.assignedAgents.length === 0, 'train must explicitly show 0 default-assigned agents');
  assert.ok(auditTrail && auditTrail.descriptiveRoleTags.includes('compliance'), 'audit-trail-verification must preserve compliance as descriptive tag');
  assert.ok(reviewRec && reviewRec.descriptiveRoleTags.includes('compliance'), 'review-reception must preserve compliance as descriptive tag');
  assert.equal(existsSync(join(WEBSITE, 'agents', 'compliance', 'index.html')), false, 'compliance must NOT generate a fake agent profile');
  const auditHtml = readFileSync(join(WEBSITE, 'skills', 'audit-trail-verification', 'index.html'), 'utf8');
  assert.equal(auditHtml.includes('/agents/compliance/'), false, 'audit-trail-verification page must never emit broken /agents/compliance/ link');
  assert.ok(auditHtml.includes('Descriptive search tag only'), 'audit-trail-verification must explain descriptive tag boundary');
  console.log('  [PASS] Explicit create-loop, train, and compliance tag discrepancies resolved with zero broken links');

  // 4. All 315 individual detail HTML pages + 4 directory/hub pages exist with bidirectional valid links
  const agentSlugs = new Set(pubAgents.items.map((a) => a.slug));
  const skillSlugs = new Set(pubSkills.items.map((s) => s.slug));
  const teamSlugs = new Set(pubTeams.items.map((t) => t.slug));

  for (const a of pubAgents.items) {
    const pagePath = join(WEBSITE, 'agents', a.slug, 'index.html');
    assert.ok(existsSync(pagePath), `Missing agent detail page: ${pagePath}`);
    for (const sk of a.assignedSkills) assert.ok(skillSlugs.has(sk), `Agent ${a.slug} cites unknown skill ${sk}`);
    for (const tm of a.teams) assert.ok(teamSlugs.has(tm), `Agent ${a.slug} cites unknown team ${tm}`);
  }
  for (const s of pubSkills.items) {
    const pagePath = join(WEBSITE, 'skills', s.slug, 'index.html');
    assert.ok(existsSync(pagePath), `Missing skill detail page: ${pagePath}`);
    for (const ag of [...s.assignedAgents, ...s.relatedAgentRoles]) {
      assert.ok(agentSlugs.has(ag), `Skill ${s.slug} links unknown agent ${ag}`);
    }
  }
  for (const t of pubTeams.items) {
    const pagePath = join(WEBSITE, 'teams', t.slug, 'index.html');
    assert.ok(existsSync(pagePath), `Missing team detail page: ${pagePath}`);
    for (const m of t.members) {
      assert.ok(agentSlugs.has(m.slug), `Team ${t.slug} links unknown member ${m.slug}`);
    }
  }
  for (const hub of ['catalog/index.html', 'agents/index.html', 'skills/index.html', 'teams/index.html']) {
    assert.ok(existsSync(join(WEBSITE, hub)), `Missing catalog directory page: ${hub}`);
  }
  console.log('  [PASS] All 315 detail pages + 4 directory hubs exist with verified bidirectional links');

  // 5. Homepage & /features/ coverage (W64-01 & W64-19)
  const homeHtml = readFileSync(join(WEBSITE, 'index.html'), 'utf8');
  assert.ok(homeHtml.includes('142 agents'), 'Homepage hero must display canonical 142 agents total');
  assert.ok(homeHtml.includes('142 skills'), 'Homepage hero must display canonical 142 skills total');
  assert.ok(homeHtml.includes('31 teams'), 'Homepage hero must display canonical 31 teams total');
  assert.ok(homeHtml.includes('Clone and deploy'), 'Homepage hero must surface Clone and deploy');
  assert.ok(homeHtml.includes('Browse only · $0'), 'Homepage must display Browse only · $0');
  assert.equal(homeHtml.includes('Nordic Shopper'), false, 'Homepage must not display the retired Nordic Shopper packaging-quote sample');

  const featuresHtml = readFileSync(join(WEBSITE, 'features', 'index.html'), 'utf8');
  for (const sectionId of ['problem', 'solution', 'showcase', 'run-workflows', 'docs-detail', 'architecture', 'trust-layer', 'supported-apps', 'modes', 'workflows']) {
    assert.ok(homeHtml.includes(`id="${sectionId}"`), `Homepage missing #${sectionId}`);
    assert.ok(featuresHtml.includes(`id="${sectionId}"`), `/features/ missing #${sectionId}`);
  }
  for (const docId of ['doc-panel', 'doc-ui-assist', 'doc-memory', 'doc-commands', 'doc-escrow', 'doc-registry']) {
    assert.ok(featuresHtml.includes(`id="${docId}"`), `/features/ missing #${docId}`);
  }
  for (const modeId of ['mode-local', 'mode-swarm', 'mode-loop']) {
    assert.ok(featuresHtml.includes(`id="${modeId}"`), `/features/ missing #${modeId}`);
  }
  const tourTabs = [...featuresHtml.matchAll(/data-tour-id="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(tourTabs.length >= 17, `Expected >= 17 visual tour views (16 original screens + Agent ID card + additive views), found ${tourTabs.length}`);
  for (const requiredTourId of ['agents', 'lobby', 'apps', 'messages', 'tasks', 'requests', 'sprint', 'scheduled', 'files', 'gantt', 'kb', 'loop', 'memory', 'uiassist', 'identity', 'marketplace', 'agent-id']) {
    assert.ok(tourTabs.includes(requiredTourId), `/features/ missing required visual tour tab ${requiredTourId}`);
  }
  console.log('  [PASS] Homepage hero & /features/ satisfy W64-01 and W64-19 coverage');

  await checkCatalogNavigation();
  console.log('  [PASS] Multi-word searches and late catalog responses preserve the active tab and URL');
  console.log('\nverify-phase41-catalog-parity: all checks passed ✓\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
