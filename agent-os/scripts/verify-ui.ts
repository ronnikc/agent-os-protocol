#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * verify-ui — automated design, layout, catalog parity, and post-DEL-08 modern UI regression suite.
 */

import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const R = (p: string) => join(REPO_ROOT, p);

let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`  ✗ ${name}\n    ${(err as Error).message.split('\n').join('\n    ')}`);
  }
}

const read = (p: string) => readFileSync(R(p), 'utf8');

async function main(): Promise<void> {
  console.log('verify-ui — UI layout, design tokens, modern shells, and website regressions\n');

  await check('Public Lobby & Hosted Panel expose labelled controls, status regions and zero classic agent-os-panel/ directory', () => {
    assert.equal(existsSync(R('agent-os-panel')), false, 'DEL-08: retired classic agent-os-panel/ must not exist');
    const lobby = read('apps/lobby-web/index.html');
    const marketplace = read('apps/lobby-web/app.js');
    assert.match(lobby, /id="marketplace-beta"[^>]+aria-labelledby="marketplace-beta-title"/);
    assert.match(lobby, /role="status" data-market-status/);
    assert.match(lobby, /<label>Lobby agent <select/);
    assert.match(marketplace, /delivery\.history\.data/);
    assert.match(marketplace, /button\.isConnected \? button : status/);
    assert.match(marketplace, /Retry loading marketplace/);
    assert.match(marketplace, /button\.disabled = true/);
    const hostedPanelHtml = read('apps/lobby-web/panel/index.html');
    const hostedPanelCss = read('apps/lobby-web/panel/styles.css');
    const hostedShellJs = read('apps/lobby-web/panel/hosted-role-shell.js');
    assert.ok(hostedPanelHtml.includes('src="/panel/main.js"'), 'Hosted Panel index.html missing /panel/main.js');
    assert.ok(hostedPanelCss.includes('.p39-hosted-shell'), 'Hosted Panel styles.css missing .p39-hosted-shell');
    assert.ok(hostedShellJs.includes('legacyRetired: true'), 'Hosted Panel must declare legacyRetired=true');
  });

  await check('Canonical agents-list.json & presets.json live in agent-os/sub-agents/ and match website roster', () => {
    const directory = 'agent-os/sub-agents/agents';
    const slugs = readdirSync(R(directory)).filter((file) => file.endsWith('.md')).map((file) =>
      read(`${directory}/${file}`).match(/^Slug:[^\S\r\n]*(.+)$/m)?.[1].trim() ?? file.slice(0, -3));
    const fallback = JSON.parse(read('agent-os/sub-agents/agents-list.json')).agents as { slug: string; name: string }[];
    assert.deepEqual(fallback.map((agent) => agent.slug).sort(), slugs.sort());
    const presets = JSON.parse(read('agent-os/sub-agents/presets.json')) as Record<string, unknown>;
    assert.ok(presets['starter-solo'] && presets['starter-squad'], 'presets.json missing Day-1 starter presets');
    const roster = read('apps/website/index.html').match(/<section id="swarm-roster"[\s\S]*?<\/section>/)?.[0];
    assert.ok(roster);
    const headings = Array.from(roster.matchAll(/<h4>(.*?)<\/h4>/g), (match) => match[1]);
    const names = fallback.map((agent) =>
      agent.name.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
    assert.deepEqual(headings.sort(), names.sort());
    assert.match(roster, new RegExp(`The ${names.length}-Role Agent Catalog`));
    const cohorts = Array.from(roster.matchAll(/class="roster-card" data-cohort="([^"]+)"/g), (match) => match[1]);
    const filters = [...roster.matchAll(/class="roster-filter-btn(?: active)?" data-cohort="([^"]+)" aria-pressed="(true|false)">[^<]+?\((\d+)(?: Agents)?\)<\/button>/g)];
    assert.deepEqual(filters.map((match) => match[1]).sort(), ['all', ...new Set(cohorts)].sort());
    for (const [, cohort, pressed, count] of filters) {
      assert.equal(pressed, String(cohort === 'all'));
      assert.equal(Number(count), cohort === 'all' ? cohorts.length : cohorts.filter((group) => group === cohort).length);
    }
  });

  await check('Unified Desktop Workbench sources & views exist with zero legacy links', () => {
    assert.ok(existsSync(R('apps/workbench-ui/index.html')), 'apps/workbench-ui/index.html missing');
    assert.ok(existsSync(R('apps/workbench-ui/src/main.tsx')), 'apps/workbench-ui/src/main.tsx missing');
    const appTsx = read('apps/workbench-ui/src/App.tsx');
    assert.equal(appTsx.includes('legacy=1'), false, 'Workbench App.tsx must contain zero legacy=1 links');
    const jobTrialsTsx = read('apps/workbench-ui/src/views/JobTrials.tsx');
    assert.equal(jobTrialsTsx.includes('legacy=1'), false, 'JobTrials.tsx must contain zero legacy=1 links');
    for (const view of [
      'HomeView.tsx',
      'MyAgentsView.tsx',
      'TeamsLobbyView.tsx',
      'ThreadWorkspaceView.tsx',
      'DeviceAndModelView.tsx',
      'LearningStudioView.tsx',
      'MyServicesView.tsx',
      'WalletAndApprovalsView.tsx',
      'WorkOperationsViews.tsx',
      'KnowledgeAndAppsViews.tsx',
      'SystemParityViews.tsx',
      'SettingsView.tsx',
    ]) {
      assert.ok(existsSync(R(`apps/workbench-ui/src/views/${view}`)), `Missing modern Workbench view: ${view}`);
    }
  });

  await check('website index.html exists and contains sections for problem, solution, modes, workflows, showcase, and docs-detail', () => {
    assert.ok(existsSync(R('apps/website/index.html')), 'website index.html is missing');
    const html = read('apps/website/index.html');
    assert.ok(html.includes('id="problem"'), 'website index.html is missing the problem section');
    assert.ok(html.includes('id="solution"'), 'website index.html is missing the solution section');
    assert.ok(html.includes('id="modes"'), 'website index.html is missing the modes section');
    assert.ok(html.includes('id="workflows"'), 'website index.html is missing the workflows section');
    assert.ok(html.includes('id="showcase"'), 'website index.html is missing the showcase gallery section');
    assert.ok(html.includes('id="docs-detail"'), 'website index.html is missing the docs-detail section');
    assert.ok(html.includes('https://concordium.com'), 'website index.html is missing the link to Concordium');
    assert.ok(html.includes('stroke-width: 2.5'), 'website index.html is missing the Concordium logo SVG path definition');
    assert.ok(html.includes('styles.css'), 'website index.html does not link styles.css');
  });

  await check('the website tour covers all 30 documented surfaces in order (incl. Home & Decision Surface, Proof Pack v3, Fleet Convergence, Local Compositor, Swarm Protocols, Elastic Hibernation, Unified Workspace, Live Process Flow, Projects, Local LLMs, Forge Training, Delivery Verifier, Inline Markup & Proof Pack v2) and serves every screenshot', () => {
    const website = read('apps/website/index.html');
    const expectedTabs = [
      'home', 'proof-pack-v3', 'fleet-convergence', 'local-compositor', 'swarm-protocols', 'fleet-handoff', 'unified-workspace', 'process-flow', 'projects', 'agents', 'local-llm', 'forge-training', 'delivery-verifier', 'daily-driver-markup', 'proof-pack-v2', 'lobby', 'apps', 'messages', 'tasks', 'requests', 'sprint', 'scheduled',
      'files', 'gantt', 'kb', 'memory', 'loop', 'identity', 'uiassist', 'marketplace',
    ];
    const tour = [...website.matchAll(/id="tour-tab-([^"]+)"[^>]*data-img="([^"]+)"/g)];
    assert.deepEqual(tour.map((match) => match[1]), expectedTabs);
    assert.ok(website.includes('src="images/phase55-comparison.svg"'), 'Supplier proof card must accompany the visual tour');
    assert.ok(existsSync(R('apps/website/images/phase55-comparison.svg')));
    for (const page of [website, read('apps/website/catalog/index.html')]) {
      assert.ok(page.includes('href="/proof-pack/#v8-examples"'), 'Public examples must be reachable from the tour and catalog');
    }
    assert.ok(read('apps/website/proof-pack/index.html').includes('id="v8-examples"'));
    for (const [, , image] of tour) {
      const cleanPath = image.split('?')[0]!;
      assert.ok(existsSync(R(join('apps/website', cleanPath))), `Missing tour screenshot: ${image}`);
    }
  });

  await check('website styles.css exists and contains design tokens', () => {
    assert.ok(existsSync(R('apps/website/styles.css')), 'website styles.css is missing');
    const css = read('apps/website/styles.css');
    assert.ok(css.includes('--color-bg'), 'website styles.css is missing --color-bg');
    assert.ok(css.includes('--color-cyan'), 'website styles.css is missing --color-cyan');
    assert.ok(css.includes('--color-violet'), 'website styles.css is missing --color-violet');
    assert.ok(css.includes('backdrop-filter'), 'website styles.css does not implement glassmorphism blur');
  });

  await check('website News blog index, RSS feed, sitemap, /try tour, /launch, /llms.txt, and all v1.0.0..v9.0.0 release posts exist', () => {
    const mainHtml = read('apps/website/index.html');
    assert.ok(mainHtml.includes('href="/news/"'), 'website index.html missing News menu link');
    assert.ok(mainHtml.includes('href="/launch/"'), 'website index.html missing Launch Agent menu link');
    assert.ok(mainHtml.includes('href="/try/"'), 'website index.html missing Try Live menu link');
    assert.ok(existsSync(R('apps/website/launch/index.html')), 'apps/website/launch/index.html missing');
    assert.ok(existsSync(R('apps/website/try/index.html')), 'apps/website/try/index.html missing');
    assert.ok(existsSync(R('apps/website/llms.txt')), 'apps/website/llms.txt missing');
    assert.ok(existsSync(R('apps/website/images/og-card.jpg')), 'apps/website/images/og-card.jpg missing');
    assert.ok(existsSync(R('apps/website/news/index.html')), 'apps/website/news/index.html missing');
    assert.ok(existsSync(R('apps/website/news/rss.xml')), 'apps/website/news/rss.xml missing');
    const newsIndex = read('apps/website/news/index.html');
    const latestPost = read('apps/website/news/v9.0.0.html');
    for (const tag of ['og:site_name', 'og:image:width', 'og:image:height', 'twitter:title', 'twitter:description', 'twitter:image']) {
      assert.ok(newsIndex.includes(tag), `apps/website/news/index.html missing ${tag}`);
      assert.ok(latestPost.includes(tag), `apps/website/news/v9.0.0.html missing ${tag}`);
    }
    assert.ok(latestPost.includes('og-card.jpg'), 'news posts must reference 1200x630 og-card.jpg');
    assert.ok(latestPost.includes('T12:00:00Z'), 'article:published_time must include full ISO-8601 timestamp');
    const rss = read('apps/website/news/rss.xml');
    const sitemap = read('apps/website/sitemap.xml');
    assert.ok(rss.includes('<rss version="2.0"'), 'rss.xml must be valid RSS 2.0');
    assert.ok(sitemap.includes('/launch/'), 'sitemap.xml missing /launch/');
    assert.ok(sitemap.includes('/try/'), 'sitemap.xml missing /try/');
    assert.ok(sitemap.includes('/llms.txt'), 'sitemap.xml missing /llms.txt');
    for (const ver of ['v1.0.0', 'v1.5.0', 'v2.0.0', 'v2.5.0', 'v2.6.0', 'v2.7.0', 'v3.0.0', 'v3.1.0', 'v3.2.0', 'v3.3.0', 'v3.4.0', 'v3.5.0', 'v3.5.1', 'v3.5.2', 'v3.6.0', 'v3.7.0', 'v3.8.0', 'v3.9.0', 'v4.0.0', 'v4.0.1', 'v4.1.0', 'v4.2.0', 'v4.3.0', 'v4.4.1', 'v4.5.0', 'v4.6.0', 'v5.0.1', 'v5.1.0', 'v5.2.0', 'v5.3.0', 'v5.4.0', 'v5.5.0', 'v5.6.0', 'v5.7.0', 'v5.8.0', 'v5.9.0', 'v6.0.0', 'v6.1.0', 'v6.2.0', 'v6.3.0', 'v6.4.0', 'v6.5.0', 'v6.6.0', 'v6.7.0', 'v6.8.0', 'v6.9.0', 'v7.0.0', 'v7.1.0', 'v7.2.0', 'v7.3.0', 'v7.4.0', 'v7.5.0', 'v7.6.0', 'v7.7.0', 'v8.0.0', 'v8.1.0', 'v8.2.0', 'v8.3.0', 'v8.4.0', 'v8.5.0', 'v8.6.0', 'v9.0.0']) {
      assert.ok(existsSync(R(`apps/website/news/${ver}.html`)), `Missing release post ${ver}.html`);
      assert.ok(newsIndex.includes(`/news/${ver}.html`), `News index missing link to ${ver}`);
      assert.ok(sitemap.includes(`/news/${ver}.html`), `sitemap.xml missing ${ver}`);
    }
  });

  await check('website skill and roster cards have uniform plain-text descriptions with zero internal phase references', () => {
    const html = read('apps/website/index.html');
    const skillPs = [...html.matchAll(/<div class="skill-card"[\s\S]*?<p>([\s\S]*?)<\/p>/g)].map((m) => m[1]);
    assert.ok(skillPs.length >= 100, `Expected >= 100 skill cards, found ${skillPs.length}`);
    for (const p of skillPs) {
      assert.ok(!/\bphase\s*\d+/i.test(p), `Skill card contains internal phase reference: ${p}`);
      assert.ok(!/[`]|\*\*/.test(p), `Skill card contains unrendered markdown syntax: ${p}`);
      assert.ok(
        p.length >= 90 && p.length <= 190,
        `Skill card description length (${p.length}) outside uniform 90..190 range: ${p}`,
      );
    }
    const rosterPs = [...html.matchAll(/<div class="roster-card"[\s\S]*?<p>([\s\S]*?)<\/p>/g)].map((m) => m[1]);
    assert.ok(rosterPs.length >= 100, `Expected >= 100 roster cards, found ${rosterPs.length}`);
    for (const p of rosterPs) {
      assert.ok(!/\bphase\s*\d+/i.test(p), `Roster card contains internal phase reference: ${p}`);
      assert.ok(!/[`]|\*\*/.test(p), `Roster card contains unrendered markdown syntax: ${p}`);
    }
    assert.ok(html.includes('id="roster-expand-btn"'), 'website index.html missing roster expand/fold button');
    assert.ok(html.includes('id="skills-expand-btn"'), 'website index.html missing skills expand/fold button');
    assert.ok(html.includes('id="roster-catalog-search"'), 'website index.html missing roster live search input');
    const appJs = read('apps/website/app.js');
    assert.ok(appJs.includes('CATALOG_FOLD_LIMIT = 20'), 'apps/website/app.js missing default-20 catalog fold limit');
    const css = read('apps/website/styles.css');
    assert.ok(css.includes('.catalog-expand-btn') && css.includes('.catalog-grid-wrap.is-folded'), 'apps/website/styles.css missing catalog fold/expand styles');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-ui: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
