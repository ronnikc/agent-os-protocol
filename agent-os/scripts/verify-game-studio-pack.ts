// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Game Studio Swarm Pack Verification Gate (`120 x 120 x 22` Roster Expansion)
 * & `apps/age-of-jarls-agent` v7.0.0 Upgrade Verification.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { auditAgentRoster, routeTaskAcrossRoster } from '@agent-os-protocol/protocol-core';

const NEW_AGENTS = [
  'game-canvas-and-rendering-engineer',
  'game-simulation-and-balance-engineer',
  'multiplayer-netcode-and-ai-regent-engineer',
  'game-rpg-dungeon-and-combat-designer',
  'game-audio-ux-and-accessibility-engineer',
  'game-anti-cheat-and-replay-auditor',
  'gamemaster-treasury-and-league-operator',
  'game-launch-and-storefront-compliance-specialist',
];

const NEW_SKILLS = [
  'canvas-camera-and-fog-architecture',
  'deterministic-game-sim-and-soak',
  'human-ai-multiplayer-room-protocol',
  'procedural-dungeon-and-tactical-combat',
  'procedural-web-audio-and-game-feel',
  'replay-verified-ranked-leagues',
  'gamemaster-ccd-treasury-and-x401-gate',
  'game-launch-steam-rule13-and-sef-chronicles',
];

const PRIVATE_REPO_LEAK = 'github.com/ronnikc/vikinghold-age-of-jarls';

async function main() {
  console.log('\n=== Game Studio Swarm Pack (120x120x22) & Age of Jarls Agent v7.0.0 Gate ===');
  const root = process.cwd();

  // 1. 120x120x22 Roster Audit & Zero-Drift Catalog Sync
  const audit = auditAgentRoster({ rootDir: root, maxJaccardOverlap: 0.55 });
  assert.equal(audit.ok, true, `Roster audit violations: ${JSON.stringify(audit.violations)}`);
  assert.ok(audit.agentCount >= 120, `Expected >= 120 agents, got ${audit.agentCount}`);
  assert.ok(audit.skillCount >= 120, `Expected >= 120 skills, got ${audit.skillCount}`);
  assert.ok(audit.presetCount >= 22, `Expected >= 22 presets, got ${audit.presetCount}`);

  const agentSlugs = new Set(audit.agents.map((a) => a.slug));
  const skillSlugs = new Set(audit.skills.map((s) => s.slug));
  for (const slug of NEW_AGENTS) {
    assert.ok(agentSlugs.has(slug), `Missing Game Studio agent: ${slug}`);
    const content = readFileSync(join(root, 'agent-os/sub-agents/agents', `${slug}.md`), 'utf8');
    assert.ok(!content.includes(PRIVATE_REPO_LEAK), `Private repo URL leaked in agent ${slug}`);
  }
  for (const slug of NEW_SKILLS) {
    assert.ok(skillSlugs.has(slug), `Missing Game Studio skill: ${slug}`);
    const content = readFileSync(join(root, 'agent-os/sub-agents/skills', slug, 'SKILL.md'), 'utf8');
    assert.ok(!content.includes(PRIVATE_REPO_LEAK), `Private repo URL leaked in skill ${slug}`);
  }

  const syncCheck = execFileSync(process.execPath, [join(root, 'scripts/sync-roster-catalog.mjs'), '--check'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.ok(syncCheck.includes('0 drift'), `Catalog sync drift detected: ${syncCheck}`);
  console.log(
    `  [PASS] 120x120x22 Roster audited (0 violations, maxOverlap=${audit.maxObservedOverlap?.jaccard}, 0 drift)`
  );

  // 2. SmartDispatch-120 Routing Precision across all 120 agents
  let top1 = 0;
  let top3 = 0;
  for (const a of audit.agents) {
    const prompt = `Execute ${a.title} task: ${a.scope}. Keywords: ${a.keywords.slice(0, 4).join(', ')}.`;
    const ranked = routeTaskAcrossRoster(prompt, audit.agents, 3);
    if (ranked[0]?.slug === a.slug) top1 += 1;
    if (ranked.some((r) => r.slug === a.slug)) top3 += 1;
  }
  const top1Pct = (top1 / audit.agents.length) * 100;
  const top3Pct = (top3 / audit.agents.length) * 100;
  assert.ok(top1Pct >= 95, `SmartDispatch-120 top-1 precision ${top1Pct.toFixed(1)}% < 95%`);
  assert.ok(top3Pct >= 98, `SmartDispatch-120 top-3 precision ${top3Pct.toFixed(1)}% < 98%`);
  console.log(`  [PASS] SmartDispatch-120 routing precision verified (top1=${top1Pct.toFixed(1)}%, top3=${top3Pct.toFixed(1)}%)`);

  // 3. New Team Presets verified
  const presets = JSON.parse(readFileSync(join(root, 'agent-os/sub-agents/presets.json'), 'utf8')) as Record<
    string,
    { agents: string[] }
  >;
  assert.ok(presets['indie-game-studio'], 'Missing indie-game-studio preset');
  assert.ok(presets['web3-gamemaster-leagues'], 'Missing web3-gamemaster-leagues preset');

  // 4. apps/age-of-jarls-agent v7.0.0 Upgrade & Hygiene
  const appReadme = readFileSync(join(root, 'apps/age-of-jarls-agent/README.md'), 'utf8');
  const appHtml = readFileSync(join(root, 'apps/age-of-jarls-agent/index.html'), 'utf8');
  const appJs = readFileSync(join(root, 'apps/age-of-jarls-agent/app.js'), 'utf8');

  assert.ok(!appReadme.includes(PRIVATE_REPO_LEAK), 'Private repo URL still present in apps/age-of-jarls-agent/README.md');
  assert.ok(appReadme.includes('https://age-of-jarls.gothard.dk/'), 'Public live site URL missing in README.md');
  assert.ok(appHtml.includes("script-src 'self'"), 'Strict CSP script-src self missing in index.html');
  assert.ok(appHtml.includes('wss://age-of-jarls.gothard.dk/ws'), 'Hosted live realm default missing in index.html');
  assert.ok(appHtml.includes('btn-fetch-models'), 'Live Fetch Models button missing in index.html');
  assert.ok(appHtml.includes('btn-download-runner'), '1-File standalone runner download missing in index.html');
  assert.ok(appHtml.includes('agent-wallet-input'), 'Ranked AI Jarl agentWallet input missing in index.html');
  assert.ok(appJs.includes('ccdexplorer.io'), 'CCDExplorer link missing in app.js');
  assert.ok(!appJs.includes('ccdscan.io'), 'Deprecated ccdscan.io found in app.js');
  assert.ok(!appJs.includes('npm run agent:play'), 'Stale npm run agent:play command still present in app.js');
  assert.ok(!appJs.includes('?key='), 'Gemini API key must not be passed in URL query string (?key=)');
  assert.ok(appJs.includes("'x-goog-api-key'"), 'Gemini live model discovery must use x-goog-api-key header');
  assert.ok(appJs.includes('isSafeProviderBaseUrl'), 'Provider base URL scheme guard missing in app.js');
  assert.ok(appJs.includes('gemini-4-neon'), 'Canonical Gemini 4 default missing in app.js');
  assert.ok(existsSync(join(root, 'docs/game-studio-swarm-pack-spec.md')), 'Spec doc missing');

  // 5. Generated 1-File Standalone Node 22+ Runner Syntax Check (node --check)
  const runnerFnMatch = appJs.match(/function buildStandaloneRunnerSource\(cfg\) \{[\s\S]*?\n\}/);
  assert.ok(runnerFnMatch, 'buildStandaloneRunnerSource(cfg) not found in app.js');
  const buildRunner = vm.runInNewContext(`(${runnerFnMatch[0]})`, {});
  const runnerCode = buildRunner({
    did: 'did:ccd:mainnet:jarl-test-001',
    name: 'Ragnar AI Jarl',
    doctrine: 'balanced',
    provider: 'gemini-compatible',
    model: 'gemini-4-neon',
    wsUrl: 'wss://age-of-jarls.gothard.dk/ws',
    room: 'MIDGARD',
    roomMode: 'open_realm',
    aiRegentWatch: true,
    agentWallet: '',
    gameMasterApiUrl: 'https://age-of-jarls.gothard.dk/gamemaster',
  }) as string;
  const tmpDir = mkdtempSync(join(tmpdir(), 'ao-jarls-runner-'));
  try {
    const tmpRunner = join(tmpDir, 'vikinghold-agent-test.mjs');
    writeFileSync(tmpRunner, runnerCode, 'utf8');
    execFileSync(process.execPath, ['--check', tmpRunner], { encoding: 'utf8', windowsHide: true });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 6. Website & Repo Live Roster Parity
  const rootReadme = readFileSync(join(root, 'README.md'), 'utf8');
  const websiteIndex = readFileSync(join(root, 'apps/website/index.html'), 'utf8');
  const tryIndex = readFileSync(join(root, 'apps/website/try/index.html'), 'utf8');
  const llmsTxt = readFileSync(join(root, 'apps/website/llms.txt'), 'utf8');
  assert.ok(rootReadme.includes(`${audit.agentCount} specialist agents`), `README.md must reflect ${audit.agentCount} specialist agents`);
  assert.ok(rootReadme.includes(`${audit.presetCount} curated team presets`), `README.md must reflect ${audit.presetCount} curated team presets`);
  assert.ok(websiteIndex.includes(`The ${audit.agentCount}-Role Agent Catalog`), `apps/website/index.html must reflect ${audit.agentCount}-Role Agent Catalog`);
  assert.ok(websiteIndex.includes(`${audit.skillCount} bundled skills`), `apps/website/index.html must reflect ${audit.skillCount} bundled skills`);
  assert.ok(tryIndex.includes(`${audit.agentCount}-Agent SmartDispatch`), `apps/website/try/index.html must reflect ${audit.agentCount}-Agent SmartDispatch`);
  assert.ok(llmsTxt.includes(`${audit.agentCount} Specialist Agents`), `apps/website/llms.txt must reflect ${audit.agentCount} Specialist Agents`);

  console.log(`  [PASS] apps/age-of-jarls-agent v7.0.0 CSP, header-auth Fetch Models, syntax-checked .mjs runner & repo/website ${audit.agentCount}x${audit.skillCount}x${audit.presetCount} parity verified`);
}

main().catch((err) => {
  console.error('[verify-game-studio-pack] FAILED:', err);
  process.exit(1);
});
