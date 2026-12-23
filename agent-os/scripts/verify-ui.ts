#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * verify-ui — automated design and layout regression test suite.
 */

import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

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
  await check('Sprint reports an undelivered first task and accepts a successful delivery', async () => {
    const handlers = new Map<string, () => Promise<void>>();
    const log = { innerHTML: '' };
    const requests: string[] = [];
    let delivered = false;
    const sandbox = {
      registerTab() {},
      escapeHtml: String,
      postJson: async (path: string) => {
        requests.push(path);
        return path === '/api/messages' ? { ok: true, sentToStaging: delivered } : { ok: true };
      },
      document: {
        getElementById(id: string) {
          if (id === 'sprint-exec-log') return log;
          return {
            querySelectorAll: () => [],
            addEventListener: (_event: string, callback: () => Promise<void>) => handlers.set(id, callback),
          };
        },
      },
    };
    runInNewContext(read('agent-os-panel/tabs/sprint.js').replace(/^import .+;$/m, '') +
      '\nsprintTasks = [{ title: "First task", priority: "normal" }]; render();', sandbox);
    const send = handlers.get('sprint-execute');
    assert.ok(send);
    await send();
    assert.deepEqual(requests, ['/api/tasks', '/api/messages']);
    assert.match(log.innerHTML, /did not reach the lobby/);
    delivered = true;
    await send();
    assert.match(log.innerHTML, /Sprint plan sent to lobby/);
  });
  console.log('verify-ui — UI layout, design tokens, and regressions\n');

  await check('Phase 2 panels expose labelled controls, status regions and paginated evidence', () => {
    const lobby = read('apps/lobby-web/index.html');
    const marketplace = read('apps/lobby-web/app.js');
    const apps = read('agent-os-panel/tabs/hosted-controls.js');
    assert.match(lobby, /id="marketplace-beta"[^>]+aria-labelledby="marketplace-beta-title"/);
    assert.match(lobby, /role="status" data-market-status/);
    assert.match(lobby, /<label>Lobby agent <select/);
    assert.match(marketplace, /delivery\.history\.data/);
    assert.match(marketplace, /button\.isConnected \? button : status/);
    assert.match(marketplace, /Retry loading marketplace/);
    assert.match(marketplace, /button\.disabled = true/);
    assert.match(apps, /role="status" data-history-status/);
    assert.match(apps, /Retry loading workspace controls/);
    assert.match(read('agent-os-panel/tabs/apps.js'), /aria-controls="apps-workspace-controls"/);
    assert.match(apps, /page\.data\.length/);
    for (const [name, prefix] of [['vercelTeam', 'team_'], ['vercelProject', 'prj_']]) {
      const pattern = apps.match(new RegExp('name="' + name + '" pattern="([^"]+)"'))?.[1];
      assert.ok(pattern);
      const browserPattern = new RegExp('^(?:' + pattern.replaceAll('\\\\', '\\') + ')$', 'v');
      assert.ok(browserPattern.test(prefix + 'example-01'));
      assert.ok(!browserPattern.test(prefix + 'bad/id'));
      assert.ok(!browserPattern.test(prefix));
    }
    assert.match(apps, /button\.textContent = 'Saving…'/);
  });

  await check('Static roster fallback includes every bundled role', () => {
    const directory = 'agent-os/sub-agents/agents';
    const slugs = readdirSync(R(directory)).filter(file => file.endsWith('.md')).map(file =>
      read(`${directory}/${file}`).match(/^Slug:[^\S\r\n]*(.+)$/m)?.[1].trim() ?? file.slice(0, -3));
    const fallback = JSON.parse(read('agent-os-panel/agents-list.json')).agents as { slug: string }[];
    assert.deepEqual(fallback.map(agent => agent.slug).sort(), slugs.sort());
    const roster = read('apps/website/index.html').match(/<section id="swarm-roster"[\s\S]*?<\/section>/)?.[0];
    assert.ok(roster);
    const headings = Array.from(roster.matchAll(/<h4>(.*?)<\/h4>/g), match => match[1]);
    const names = (fallback as { slug: string; name: string }[]).map(agent =>
      agent.name.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
    assert.deepEqual(headings.sort(), names.sort());
    assert.match(roster, new RegExp(`The ${names.length}-Role Agent Catalog`));
    const cohorts = Array.from(roster.matchAll(/class="roster-card" data-cohort="([^"]+)"/g), match => match[1]);
    const filters = [...roster.matchAll(/class="roster-filter-btn(?: active)?" data-cohort="([^"]+)" aria-pressed="(true|false)">[^<]+?\((\d+)(?: Agents)?\)<\/button>/g)];
    assert.deepEqual(filters.map(match => match[1]).sort(), ['all', ...new Set(cohorts)].sort());
    for (const [, cohort, pressed, count] of filters) {
      assert.equal(pressed, String(cohort === 'all'));
      assert.equal(Number(count), cohort === 'all' ? cohorts.length : cohorts.filter(group => group === cohort).length);
    }
  });

  // 1. Verify CSS design tokens
  await check('styles.css exists and has design tokens', () => {
    assert.ok(existsSync(R('agent-os-panel/styles.css')), 'styles.css is missing');
    const css = read('agent-os-panel/styles.css');
    
    const requiredTokens = [
      '--color-bg', '--color-bg-elevated', '--color-bg-soft', '--color-border',
      '--color-border-active', '--color-cyan', '--color-blue', '--color-violet',
      '--color-purple', '--color-green', '--color-yellow', '--color-red',
      '--color-text', '--color-text-muted', '--color-text-soft'
    ];
    
    for (const token of requiredTokens) {
      assert.ok(css.includes(token), `CSS token ${token} is missing in styles.css`);
    }
  });

  // 2. Verify index.html structure
  await check('index.html exists and contains the hex/cube SVG logo', () => {
    assert.ok(existsSync(R('agent-os-panel/index.html')), 'index.html is missing');
    const html = read('agent-os-panel/index.html');
    assert.ok(html.includes('<svg viewBox="0 0 24 24"'), 'index.html is missing the brand SVG logo mark');
    assert.ok(html.includes('grad-cyan-blue'), 'index.html is missing logo gradient definition');
  });

  await check('index.html contains all 11 tab buttons', () => {
    const html = read('agent-os-panel/index.html');
    const requiredTabs = [
      'agents', 'lobby', 'messages', 'tasks', 'requests', 'sprint', 'scheduled', 'files', 'gantt', 'memory', 'loop'
    ];
    for (const tab of requiredTabs) {
      assert.ok(html.includes(`data-tab="${tab}"`), `Tab button for "${tab}" is missing in index.html`);
    }
  });

  await check('index.html contains all 11 tab panes', () => {
    const html = read('agent-os-panel/index.html');
    const requiredPanes = [
      'tab-agents', 'tab-lobby', 'tab-messages', 'tab-tasks', 'tab-requests', 'tab-sprint', 'tab-scheduled', 'tab-files', 'tab-gantt', 'tab-memory', 'tab-loop'
    ];
    for (const pane of requiredPanes) {
      assert.ok(html.includes(`id="${pane}"`), `Tab pane "${pane}" is missing in index.html`);
    }
  });

  await check('index.html imports all 11 tab scripts (via the external main.js module entry)', () => {
    // Strict CSP (script-src 'self'): the module entry is the external main.js, never an inline script.
    assert.ok(read('agent-os-panel/index.html').includes('<script type="module" src="main.js"></script>'), 'index.html loads main.js');
    const html = read('agent-os-panel/main.js');
    const requiredImports = [
      './tabs/agents.js', './tabs/lobby.js', './tabs/messages.js', './tabs/tasks.js', './tabs/requests.js',
      './tabs/sprint.js', './tabs/scheduled.js', './tabs/files.js', './tabs/gantt.js', './tabs/memory.js', './tabs/loop.js'
    ];
    for (const imp of requiredImports) {
      assert.ok(html.includes(`import '${imp}'`), `Tab script import for "${imp}" is missing in main.js`);
    }
  });

  // 3. Verify loop.js has necessary interactive controls
  await check('loop.js implements pause, resume, and checkpoint controls', () => {
    assert.ok(existsSync(R('agent-os-panel/tabs/loop.js')), 'loop.js is missing');
    const loopJs = read('agent-os-panel/tabs/loop.js');
    assert.ok(loopJs.includes('data-pause'), 'loop.js does not render pause button');
    assert.ok(loopJs.includes('data-resume'), 'loop.js does not render resume button');
    assert.ok(loopJs.includes('data-approve'), 'loop.js does not bind approve button');
    assert.ok(loopJs.includes('data-reject'), 'loop.js does not bind reject button');
  });

  // 4. Verify agents.js displays stats and new columns
  await check('agents.js renders all columns and overview stats', () => {
    assert.ok(existsSync(R('agent-os-panel/tabs/agents.js')), 'agents.js is missing');
    const agentsJs = read('agent-os-panel/tabs/agents.js');
    assert.ok(agentsJs.includes('getIdentityBadge'), 'agents.js does not render identity column');
    assert.ok(agentsJs.includes('getActivityIndicator'), 'agents.js does not render activity column');
    assert.ok(agentsJs.includes('updateOverviewStats'), 'agents.js does not support overview-stats API');
  });

  // 5. Verify apps/website static files and assets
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

  await check('the website tour covers each panel tab in order and serves its screenshot', () => {
    const panel = read('agent-os-panel/index.html');
    const website = read('apps/website/index.html');
    const tabs = [...panel.matchAll(/<button data-tab="([^"]+)"/g)].map(match => match[1]);
    const tour = [...website.matchAll(/id="tour-tab-([^"]+)"[^>]*data-img="([^"]+)"/g)];
    assert.deepEqual(tour.map(match => match[1]), [...tabs, 'marketplace']);
    for (const [, , image] of tour) {
      assert.ok(existsSync(R(join('apps/website', image))), `Missing tour screenshot: ${image}`);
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

  await check('website News blog index, RSS feed, sitemap, /try tour, /launch, /llms.txt, and all v1.0.0..v6.3.0 release posts exist', () => {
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
    const latestPost = read('apps/website/news/v6.3.0.html');
    for (const tag of ['og:site_name', 'og:image:width', 'og:image:height', 'twitter:title', 'twitter:description', 'twitter:image']) {
      assert.ok(newsIndex.includes(tag), `apps/website/news/index.html missing ${tag}`);
      assert.ok(latestPost.includes(tag), `apps/website/news/v6.3.0.html missing ${tag}`);
    }
    assert.ok(latestPost.includes('og-card.jpg'), 'news posts must reference 1200x630 og-card.jpg');
    assert.ok(latestPost.includes('T12:00:00Z'), 'article:published_time must include full ISO-8601 timestamp');
    const rss = read('apps/website/news/rss.xml');
    const sitemap = read('apps/website/sitemap.xml');
    assert.ok(rss.includes('<rss version="2.0"'), 'rss.xml must be valid RSS 2.0');
    assert.ok(sitemap.includes('/launch/'), 'sitemap.xml missing /launch/');
    assert.ok(sitemap.includes('/try/'), 'sitemap.xml missing /try/');
    assert.ok(sitemap.includes('/llms.txt'), 'sitemap.xml missing /llms.txt');
    for (const ver of ['v1.0.0', 'v1.5.0', 'v2.0.0', 'v2.5.0', 'v2.6.0', 'v2.7.0', 'v3.0.0', 'v3.1.0', 'v3.2.0', 'v3.3.0', 'v3.4.0', 'v3.5.0', 'v3.5.1', 'v3.5.2', 'v3.6.0', 'v3.7.0', 'v3.8.0', 'v3.9.0', 'v4.0.0', 'v4.0.1', 'v4.1.0', 'v4.2.0', 'v4.3.0', 'v4.4.1', 'v4.5.0', 'v4.6.0', 'v5.0.1', 'v5.1.0', 'v5.2.0', 'v5.3.0', 'v5.4.0', 'v5.5.0', 'v5.6.0', 'v5.7.0', 'v5.8.0', 'v5.9.0', 'v6.0.0', 'v6.1.0', 'v6.2.0', 'v6.3.0']) {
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

  await check('panel implements progressive disclosure, Day-1 quickstart, room switcher, and local custom agents', () => {
    const html = read('agent-os-panel/index.html');
    const css = read('agent-os-panel/styles.css');
    const appJs = read('agent-os-panel/app.js');
    const agentsJs = read('agent-os-panel/tabs/agents.js');
    const lobbyJs = read('agent-os-panel/tabs/lobby.js');
    const messagesJs = read('agent-os-panel/tabs/messages.js');
    const draftsJs = read('agent-os-panel/tabs/roster-drafts.js');
    const presets = JSON.parse(read('agent-os-panel/presets.json'));

    assert.ok(html.includes('id="tab-more-toggle"'), 'index.html missing progressive disclosure toggle');
    assert.ok(html.includes('class="tab-advanced"'), 'index.html missing tab-advanced class on secondary tabs');
    assert.ok(!html.includes('simulated runner'), 'index.html still has stale simulated runner copy');
    assert.ok(html.includes('id="onboarding-quickstart"'), 'index.html missing onboarding quickstart card');
    assert.ok(html.includes('id="roster-filter-bar"'), 'index.html missing roster filter bar');
    assert.ok(css.includes('.tab-bar.show-advanced-tabs'), 'styles.css missing show-advanced-tabs rule');
    assert.ok(appJs.includes('setAdvancedTabsVisible'), 'app.js missing progressive disclosure wiring');
    assert.ok(agentsJs.includes('STARTER_TEAMS') && agentsJs.includes('loadOnboardingReadiness'), 'agents.js missing quickstart/starter teams');
    assert.ok(presets['starter-solo'] && presets['starter-squad'], 'presets.json missing Day-1 starter presets');
    assert.ok(lobbyJs.includes('Local Developer') && lobbyJs.includes('lobby-rooms-list'), 'lobby.js missing local auto-join or rooms list');
    assert.ok(messagesJs.includes('msg-room-select') && messagesJs.includes('room_id'), 'messages.js missing room switcher');
    assert.ok(!draftsJs.includes('[data-draft-kind="create"], [data-draft-kind="import"]'), 'roster-drafts.js still hides local create/import buttons');
  });

  await check('panel exposes Skill Studio (library, import, refine diff, assignment matrix & rollback)', () => {
    const html = read('agent-os-panel/index.html');
    const css = read('agent-os-panel/styles.css');
    const agentsJs = read('agent-os-panel/tabs/agents.js');
    assert.ok(existsSync(R('agent-os-panel/tabs/skills.js')), 'skills.js missing');
    const skillsJs = read('agent-os-panel/tabs/skills.js');
    assert.ok(html.includes('id="open-skill-studio"'), 'index.html missing open-skill-studio button');
    assert.ok(css.includes('.skill-studio-layout') && css.includes('.skill-diff-pre'), 'styles.css missing Skill Studio styles');
    assert.ok(agentsJs.includes('initSkillStudio') && agentsJs.includes('agent-skills'), 'agents.js missing Skill Studio wiring');
    for (const token of ['openSkillStudio', 'import-preview', 'run-refine', 'apply-refine', 'rollback-revision', 'fork-bundled', 'accept-refinement', 'open-simulate', 'simulate-recall']) {
      assert.ok(skillsJs.includes(token), `skills.js missing ${token}`);
    }
  });

  await check('panel exposes Gemini CLI, Gemini provider custody, vendor-agnostic key setup & local runtime/model selector', () => {
    const html = read('agent-os-panel/index.html');
    const agentsJs = read('agent-os-panel/tabs/agents.js');
    const tasksJs = read('agent-os-panel/tabs/tasks.js');
    const identityJs = read('agent-os-panel/tabs/identity.js');
    assert.ok(html.includes('id="local-runtime-override"') && html.includes('value="gemini-cli"'), 'index.html missing local runtime override with gemini-cli');
    assert.ok(html.includes('id="local-model-override"'), 'index.html missing local model override input');
    assert.ok(agentsJs.includes('Model Provider API Key Required') && agentsJs.includes('value="gemini"'), 'agents.js missing vendor-agnostic key modal or Gemini option');
    assert.ok(agentsJs.includes('gemini-2.5-pro') && agentsJs.includes('GEMINI_API_KEY'), 'agents.js missing Gemini models or readiness hint');
    assert.ok(tasksJs.includes('value="gemini-cli"'), 'tasks.js missing gemini-cli option');
    assert.ok(tasksJs.includes('data-local-run-worktree') && tasksJs.includes('data-worktree-diff') && tasksJs.includes('data-worktree-merge'), 'tasks.js missing Git worktree isolation & diff controls');
    assert.ok(tasksJs.includes('data-task-trace') && tasksJs.includes('/trace'), 'tasks.js missing Run Trace & Cost Attribution drawer');
    assert.ok(identityJs.includes('value="gemini-cli"'), 'identity.js missing gemini-cli option');
    assert.ok(identityJs.includes('id="derived-passkey-card"') && identityJs.includes('id="btn-derive-passkey"') && identityJs.includes('/wallet-capabilities'), 'identity.js missing Derived Passkey ID & Origin Wallets card');
  });

  await check('panel exposes Phase 5 Workspace Mode toggle, 3-step onboarding wizard, and Sandbox Diff / Undo drawer', () => {
    const html = read('agent-os-panel/index.html');
    const css = read('agent-os-panel/styles.css');
    assert.ok(existsSync(R('agent-os-panel/tabs/desktop-ux.js')), 'desktop-ux.js missing');
    const uxJs = read('agent-os-panel/tabs/desktop-ux.js');
    for (const id of ['btn-ux-mode-toggle', 'btn-open-onboarding', 'btn-open-sandbox-diff', 'header-workspace-pill']) {
      assert.ok(html.includes(`id="${id}"`), `index.html missing ${id}`);
    }
    assert.ok(read('agent-os-panel/main.js').includes("./tabs/desktop-ux.js"), 'main.js missing desktop-ux.js import');
    assert.ok(css.includes('body.workspace-mode') && css.includes('.onboarding-stepper'), 'styles.css missing Workspace Mode or onboarding styles');
    for (const token of ['openOnboardingWizard', 'openSandboxDiffDrawer', 'keychain_set_secret', '/api/desktop/secrets', '/api/sandbox/capabilities', '/api/sandbox/undo', 'buildMcpClientConfigPreview']) {
      assert.ok(uxJs.includes(token), `desktop-ux.js missing ${token}`);
    }
  });

  await check('panel exposes Phase 6 Living Memory & Graph Inspector (hybrid search, pin/forget, contradictions, blast radius)', () => {
    assert.ok(existsSync(R('agent-os-panel/tabs/memory-inspector.js')), 'memory-inspector.js missing');
    const memJs = read('agent-os-panel/tabs/memory.js');
    const inspJs = read('agent-os-panel/tabs/memory-inspector.js');
    assert.ok(memJs.includes("renderLivingMemoryInspector") && memJs.includes("'inspector'"), 'memory.js missing inspector sub-tab wiring');
    for (const token of ['/api/memory/v3/stats', '/api/memory/v3/search', '/api/memory/v3/pin', '/api/memory/v3/forget', '/api/memory/v3/contradictions/resolve', '/api/memory/v3/episodes', '/api/memory/v3/graph']) {
      assert.ok(inspJs.includes(token), `memory-inspector.js missing ${token}`);
    }
  });

  await check('panel exposes Phase 7 Operations & FinOps Cockpit (FinOps, Local AI, Learning, OTel & Secret-Free Backup)', () => {
    const html = read('agent-os-panel/index.html');
    assert.ok(existsSync(R('agent-os-panel/tabs/ops-cockpit.js')), 'ops-cockpit.js missing');
    const opsJs = read('agent-os-panel/tabs/ops-cockpit.js');
    assert.ok(html.includes('id="btn-open-ops-cockpit"'), 'index.html missing btn-open-ops-cockpit');
    assert.ok(read('agent-os-panel/main.js').includes('./tabs/ops-cockpit.js'), 'main.js missing ops-cockpit.js import');
    for (const token of ['openOpsCockpitModal', '/api/finops/policy', '/api/providers/local-models', '/api/learning/scorecards', '/api/learning/proposals', '/api/eval/run', '/api/ops/otel', '/api/ops/workspace-export', '/api/ops/workspace-import']) {
      assert.ok(opsJs.includes(token), `ops-cockpit.js missing ${token}`);
    }
  });

  await check('panel Files Explorer supports active workspace search, CRUD, File-Lease badges & RAG indexing (Phase 8.0)', () => {
    const filesJs = read('agent-os-panel/tabs/files.js');
    for (const token of ['/api/files/search', '/api/files/create', '/api/files/rename', '/api/kb/v2/ingest', 'leasedBy', 'file-search-input', 'file-index-rag-btn']) {
      assert.ok(filesJs.includes(token), `files.js missing ${token}`);
    }
  });

  await check('panel Apps tab renders Local Apps Hub, MCP Manager & Jog CI referral integration (Phase 8.1)', () => {
    const appsJs = read('agent-os-panel/tabs/apps.js');
    for (const token of ['https://usejog.com/join/ronnikc', '/api/apps/local/status', '/api/apps/local/jog-ci', '/api/apps/local/mcp', 'btn-local-jog-scaffold', 'local-mcp-add-form']) {
      assert.ok(appsJs.includes(token), `apps.js missing ${token}`);
    }
  });

  await check('panel Gantt, Kanban & Sprint tabs expose DAG waves, drag-and-drop, SmartDispatcher & handoff review (Phase 8.2)', () => {
    const ganttJs = read('agent-os-panel/tabs/gantt.js');
    const tasksJs = read('agent-os-panel/tabs/tasks.js');
    const sprintJs = read('agent-os-panel/tabs/sprint.js');
    for (const token of ['gantt-filter-input', 'launch-loop', '/api/loops/v2/runs', 'dagSummary']) {
      assert.ok(ganttJs.includes(token), `gantt.js missing ${token}`);
    }
    for (const token of ['kanban-filter-search', 'draggable="true"', 'data-drop-status', '/api/coordination/dispatch', '/api/coordination/handoffs']) {
      assert.ok(tasksJs.includes(token), `tasks.js missing ${token}`);
    }
    assert.ok(sprintJs.includes('data-sprint-wave-preview'), 'sprint.js missing wave preview');
  });

  await check('panel Loop, KB, Scheduled & UI Assist tabs wire live Phase 6 & Phase 7 backends (Phase 8.3)', () => {
    const loopJs = read('agent-os-panel/tabs/loop.js');
    const kbJs = read('agent-os-panel/tabs/kb.js');
    const schedJs = read('agent-os-panel/tabs/scheduled.js');
    const uiAssistJs = read('agent-os-panel/tabs/uiassist.js');
    for (const token of ['/api/loop/v2/runs', 'loop-v2-create-form', 'loop-v2-approve-btn']) {
      assert.ok(loopJs.includes(token), `loop.js missing ${token}`);
    }
    for (const token of ['/api/kb/v2/documents', '/api/kb/v2/ingest', '/api/kb/v2/query', 'kb-rag-upload-input']) {
      assert.ok(kbJs.includes(token), `kb.js missing ${token}`);
    }
    for (const token of ['/api/automations/rules', '/api/automations/trigger', 'auto-rule-create-form']) {
      assert.ok(schedJs.includes(token), `scheduled.js missing ${token}`);
    }
    for (const token of ['ui-assist-widget.js', 'agent-os-assist', '/api/security/firewall-scan', 'btn-uiassist-fw-test']) {
      assert.ok(uiAssistJs.includes(token), `uiassist.js missing ${token}`);
    }
  });

  await check('panel Requests Unified Approvals Inbox & Messages v2 search/RAG/firewall badges (Phase 8.4)', () => {
    const reqJs = read('agent-os-panel/tabs/requests.js');
    const msgJs = read('agent-os-panel/tabs/messages.js');
    for (const token of ['/api/approvals/unified', '/api/approvals/unified/decide', '/api/approvals/unified/receipts', 'data-unified-filter', 'data-unified-decide', 'data-receipt-ledger', 'wallet-sign-decide']) {
      assert.ok(reqJs.includes(token), `requests.js missing ${token}`);
    }
    for (const token of ['msg-filter-search', 'Firewall sanitized', '/api/kb/v2/ingest']) {
      assert.ok(msgJs.includes(token), `messages.js missing ${token}`);
    }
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
