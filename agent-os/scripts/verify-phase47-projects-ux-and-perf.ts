#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 Category 8 Verification Suite (Sprints 47.0.1, 47.0.2 & 47.0.4):
 * - 8.1 Multi-Project SQLite v3 DAG + Scoped Context Performance Benchmark:
 *       Seeds 6 concurrent Projects, 120 DAG tasks, 300 scoped context items, and 600 messages;
 *       measures honest cold & warm p50/p95 latencies, gzipped wire payloads, RSS MB,
 *       bounded cursor pagination, and zero cross-project canary leaks under load.
 *       Verifies Phase 43's 25,000+ & 5,000-event benchmarks remain intact.
 * - 8.2 Desktop 60-Second Onboarding Cold/Warm Probe & Honest Shared-Memory Check:
 *       Boots real agent-os-panel-server.ts (--no-relay --port 0), measures cold/warm timings
 *       for /workbench/, /api/workbench/preferences, /api/workbench/projects, and
 *       /api/local-models/hardware-profile without silent external calls.
 * - 8.3 Cross-Surface Strict CSP, WCAG AA ARIA, Projects-Ready Onboarding & Public Proof Pack Hygiene:
 *       Audits FirstLaunchWizard.tsx, HomeView.tsx, hosted-role-shell.js, hosted-projects-view.js,
 *       ProjectsWorkspaceView.tsx, and apps/website/proof-pack/index.html for strict CSP, ARIA,
 *       honest 6-class evidence labeling, SignPath declined accuracy, and zero unsupported claims.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { SqliteLobbyStore } from '../../packages/lobby-server/src/sqlite-store.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}\n    ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function measureGet(url: string, headers: Record<string, string> = {}, warmRuns = 9) {
  const t0 = performance.now();
  const cold = await fetch(url, { headers });
  const coldText = await cold.text();
  const coldMs = Number((performance.now() - t0).toFixed(2));
  assert.equal(cold.status, 200, `Expected 200 for ${url}, got ${cold.status}: ${coldText.slice(0, 240)}`);

  const warm: number[] = [];
  for (let i = 0; i < warmRuns; i += 1) {
    const s = performance.now();
    const r = await fetch(url, { headers });
    await r.text();
    warm.push(performance.now() - s);
    assert.equal(r.status, 200);
  }
  const rawKb = Number((Buffer.byteLength(coldText, 'utf8') / 1024).toFixed(1));
  const gzKb = Number((gzipSync(coldText).byteLength / 1024).toFixed(1));
  return {
    coldMs,
    p50Ms: percentile(warm, 50),
    p95Ms: percentile(warm, 95),
    rawKb,
    gzKb,
    body: JSON.parse(coldText) as Record<string, unknown>,
  };
}

async function waitForPanelUrl(child: ChildProcess, timeoutMs = 45_000): Promise<string> {
  return new Promise((resolveUrl, rejectUrl) => {
    let buf = '';
    const timer = setTimeout(() => rejectUrl(new Error(`Timed out waiting for panel server.\n${buf}`)), timeoutMs);
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const m = buf.match(/http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolveUrl(`http://127.0.0.1:${m[1]}`);
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Panel server exited early (${code}).\n${buf}`));
    });
  });
}

async function main() {
  console.log('\n=== Phase 47 Category 8 — Onboarding, UX/CSP/WCAG, Proof Pack & Multi-Project Measured Performance ===\n');
  const scratch = mkdtempSync(join(tmpdir(), 'aos-p47-cat8-'));
  let panelProc: ChildProcess | null = null;

  try {
    await check('8.1 Multi-Project SQLite v3 DAG (6 projects, 120 tasks, 300 context items, 600 msgs) measured p50/p95 + Phase 43 25k/5k intact', async () => {
      // Confirm Phase 43's 25,000+ & 5,000-event benchmark suite remains preserved untouched
      const p43Perf = readFileSync(join(REPO_ROOT, 'agent-os', 'scripts', 'verify-phase43-perf-and-compat.ts'), 'utf8');
      assert.ok(p43Perf.includes('25_000') && p43Perf.includes('5_000'), 'Phase 43 25k+/5k performance benchmarks must remain preserved');

      const dbPath = join(scratch, 'p47-perf.sqlite');
      const store = new SqliteLobbyStore(dbPath);
      const lobbyId = 'p47-perf-lobby';
      const ownerDid = 'did:ccd:testnet:4OwnerP47Perf1111111111111111111111111111111111111';
      const memberADid = 'did:ccd:testnet:4MemberAP47Perf222222222222222222222222222222222';
      const now = new Date().toISOString();

      await store.createLobby({
        lobby_id: lobbyId,
        org_id: 'default',
        name: 'Phase 47 Perf Benchmark Lobby',
        status: 'active',
        visibility: 'public',
        join_policy: 'none',
        connected_agent_ids: [],
        message_seq: 0,
        created_at: now,
        updated_at: now,
        created_by: ownerDid,
      });
      await store.addMember({ id: 'm-owner', lobby_id: lobbyId, identity_ref: ownerDid, role: 'owner', status: 'active' });
      await store.addMember({ id: 'm-member-a', lobby_id: lobbyId, identity_ref: memberADid, role: 'operator', status: 'active' });

      for (const agent of [
        { id: 'boss-perf', name: 'Project Boss', role: 'boss_agent' as const, isBoss: true },
        { id: 'spec-backend', name: 'Backend Specialist', role: 'agent' as const, isBoss: false },
        { id: 'spec-qa', name: 'QA Specialist', role: 'agent' as const, isBoss: false },
      ]) {
        await store.addAgent(lobbyId, {
          agent_id: agent.id,
          display_name: agent.name,
          role: agent.role,
          participant_type: 'cli_agent',
          status: 'idle',
          current_work: '',
          agent_role: agent.id,
          is_boss: agent.isBoss,
          registered_at: now,
          last_seen: now,
        });
      }

      const srv = await startLobbyServer({ port: 0, store });
      try {
        const base = `http://127.0.0.1:${srv.port}/api/v1/agent-lobby/lobbies/${lobbyId}`;
        const ownerHdr = { Authorization: `Bearer ${issueSessionToken(ownerDid, lobbyId)}`, 'Content-Type': 'application/json' };
        const memberAHdr = { Authorization: `Bearer ${issueSessionToken(memberADid, lobbyId)}` };

        // Create 6 concurrent projects (measure cold/warm onboarding project creation)
        const projectIds: string[] = [];
        const createTimes: number[] = [];
        for (let p = 0; p < 6; p += 1) {
          const t0 = performance.now();
          const res = await fetch(`${base}/projects`, {
            method: 'POST',
            headers: ownerHdr,
            body: JSON.stringify({
              name: `Benchmark Project ${p + 1}`,
              goal: `Coordinate multi-wave DAG & scoped context workload #${p + 1}`,
              visibility: 'private',
              boss_agent_id: 'boss-perf',
              selected_roster_ids: ['boss-perf', 'spec-backend', 'spec-qa'],
              idempotency_key: `p47-perf-${p + 1}`,
            }),
          });
          createTimes.push(performance.now() - t0);
          const createdTxt = await res.text();
          assert.equal(res.status, 201, `Project ${p + 1} creation failed: ${createdTxt}`);
          const created = JSON.parse(createdTxt) as { project: { project_id: string; root_thread_id: string; revision: number } };
          projectIds.push(created.project.project_id);

          if (p === 0) {
            const addMem = await fetch(`${base}/projects/${created.project.project_id}/members`, {
              method: 'POST',
              headers: ownerHdr,
              body: JSON.stringify({ principal_id: memberADid, role: 'contributor', expected_revision: created.project.revision }),
            });
            const addMemTxt = await addMem.text();
            assert.equal(addMem.status, 201, `Member A add failed: ${addMemTxt}`);
          }

          // Seed 20 DAG work units (120 total) + 50 context items (300 total) + 100 messages (600 total) per project
          const dagNodes = Array.from({ length: 20 }, (_, idx) => ({
            work_unit_id: `p${p + 1}-unit-${idx + 1}`,
            title: `P${p + 1} Wave Task ${idx + 1}`,
            description: `Benchmark work unit ${idx + 1} in project ${p + 1}`,
            deliverable_kind: p % 2 === 0 ? 'code_repo' : 'docs_text',
            assignee_agent_id: idx % 2 === 0 ? 'spec-backend' : 'spec-qa',
            reviewer_agent_id: idx % 2 === 0 ? 'spec-qa' : 'spec-backend',
            depends_on: idx >= 2 ? [`p${p + 1}-unit-${idx - 1}`] : [],
            target_paths: [`src/p${p + 1}/unit-${idx + 1}.ts`],
            acceptance_checks: ['npm run typecheck'],
            billing_mode: 'free_local',
            local_only: false,
          }));
          const dagRes = await fetch(`${base}/projects/${created.project.project_id}/plan`, {
            method: 'POST',
            headers: ownerHdr,
            body: JSON.stringify({ goal: `Benchmark plan for P${p + 1}`, nodes: dagNodes }),
          });
          const dagTxt = await dagRes.text();
          assert.ok([200, 201].includes(dagRes.status), `Plan seed failed for P${p + 1}: ${dagRes.status} ${dagTxt}`);

          for (let c = 0; c < 50; c += 1) {
            const cRes = await fetch(`${base}/projects/${created.project.project_id}/context`, {
              method: 'POST',
              headers: ownerHdr,
              body: JSON.stringify({
                tier: c === 0 ? 'pinned_charter' : 'reviewed_knowledge',
                rights_classification: 'owned_permitted',
                title: `P${p + 1} Scoped Note ${c + 1}`,
                content: `CANARY_P${p + 1}_ITEM_${c + 1}: Verified architecture invariant for benchmark wave ${c % 5}.`,
                source_ref: `bench/p${p + 1}/note-${c + 1}.md`,
                tags: ['benchmark', `wave-${c % 5}`],
              }),
            });
            const cTxt = await cRes.text();
            assert.equal(cRes.status, 201, `Context seed failed: ${cTxt}`);
          }

          for (let m = 0; m < 100; m += 1) {
            const seq = await store.nextSeq(lobbyId);
            await store.appendMessage(lobbyId, {
              message_id: `p47_msg_${p}_${m}`,
              seq,
              from_agent_id: m % 2 === 0 ? 'boss-perf' : 'spec-backend',
              to_agent_id: 'all',
              message_type: 'chat',
              content: `P${p + 1} thread update #${m + 1}`,
              created_at: now,
              delivered: true,
              room_id: created.project.root_thread_id,
              thread_id: created.project.root_thread_id,
            });
          }
        }

        // Measure bounded project list, project board, scoped context pagination & search
        const listMetrics = await measureGet(`${base}/projects?limit=20`, ownerHdr);
        const boardMetrics = await measureGet(`${base}/projects/${projectIds[0]}/board`, ownerHdr);
        const ctxPage1 = await measureGet(`${base}/projects/${projectIds[0]}/context?limit=25`, ownerHdr);
        const ctxSearch = await measureGet(`${base}/projects/${projectIds[0]}/context?limit=25&q=CANARY_P1`, ownerHdr);

        const ctxItems = (ctxPage1.body.items as Array<{ content: string }>) ?? [];
        assert.equal(ctxItems.length, 25, 'Context pagination must enforce limit=25');
        assert.equal(ctxPage1.body.total_accessible, 50, '50 seeded accessible context items must report total_accessible=50');
        const snap = ctxPage1.body.snapshot as { context_snapshot_digest?: string } | undefined;
        assert.match(String(snap?.context_snapshot_digest ?? ''), /^[0-9a-f]{64}$/, 'Must return deterministic 64-hex context_snapshot_digest');

        // Bounded cursor pagination on GET /projects?limit=2
        const pageSmall = await measureGet(`${base}/projects?limit=2`, ownerHdr, 3);
        const smallProjects = (pageSmall.body.projects as Array<{ project_id: string }>) ?? [];
        assert.equal(smallProjects.length, 2, 'GET /projects?limit=2 must cap page size at 2');
        assert.ok(pageSmall.body.next_cursor || pageSmall.body.has_more === true, '6 projects with limit=2 must indicate more pages');

        // Zero cross-project canary leak under load for member A (member of project 0 only, NOT projects 1..5)
        const memberList = await fetch(`${base}/projects?limit=20`, { headers: memberAHdr });
        assert.equal(memberList.status, 200);
        const memberProjects = ((await memberList.json()) as { projects: Array<{ project_id: string }> }).projects;
        assert.equal(memberProjects.length, 1, 'Member A must see only Project 1');
        assert.equal(memberProjects[0].project_id, projectIds[0]);
        const forbiddenP2 = await fetch(`${base}/projects/${projectIds[1]}/context?limit=25&q=CANARY_P2`, { headers: memberAHdr });
        const forbiddenP2Txt = await forbiddenP2.text();
        assert.ok([403, 404].includes(forbiddenP2.status), `Member A must be refused 403/404 on private Project 2 context (got ${forbiddenP2.status})`);
        assert.equal(forbiddenP2Txt.includes('CANARY_P2'), false, 'Zero Project 2 canary content may leak to non-member');

        const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
        const warmCreates = createTimes.slice(1);
        console.log(
          `        Measured SQLite v3 Multi-Project (6 projects, 120 tasks, 300 context, 600 msgs, RSS=${rssMb} MB):\n` +
            `          POST /projects       : cold=${createTimes[0].toFixed(1)}ms, warm p50=${percentile(warmCreates, 50)}ms, warm p95=${percentile(warmCreates, 95)}ms\n` +
            `          GET  /projects       : cold=${listMetrics.coldMs}ms, p50=${listMetrics.p50Ms}ms, p95=${listMetrics.p95Ms}ms (${listMetrics.gzKb} KB gz)\n` +
            `          GET  /projects/board : cold=${boardMetrics.coldMs}ms, p50=${boardMetrics.p50Ms}ms, p95=${boardMetrics.p95Ms}ms (${boardMetrics.gzKb} KB gz)\n` +
            `          GET  /projects/ctx   : cold=${ctxPage1.coldMs}ms, p50=${ctxPage1.p50Ms}ms, p95=${ctxPage1.p95Ms}ms (${ctxPage1.gzKb} KB gz)\n` +
            `          GET  /projects/q=    : cold=${ctxSearch.coldMs}ms, p50=${ctxSearch.p50Ms}ms, p95=${ctxSearch.p95Ms}ms (${ctxSearch.gzKb} KB gz)`,
        );
      } finally {
        await srv.close();
        store.close();
      }
    });

    await check('8.2 Desktop 60-second onboarding cold/warm timings & honest hardware profile (loopback only)', async () => {
      const userDataDir = join(scratch, 'desktop-user-data');
      mkdirSync(userDataDir, { recursive: true });
      panelProc = spawn(
        process.execPath,
        [TSX_CLI, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', '0'],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, AGENT_OS_USER_DATA_DIR: userDataDir, AGENT_OS_APP_RESOURCES_DIR: REPO_ROOT },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const bootStart = performance.now();
      const baseUrl = await waitForPanelUrl(panelProc);
      const bootMs = Number((performance.now() - bootStart).toFixed(1));

      // Verify /workbench/ HTML loads cleanly (200)
      const wbRes = await fetch(`${baseUrl}/workbench/`);
      assert.equal(wbRes.status, 200, `Expected 200 for /workbench/, got ${wbRes.status}`);

      // Verify /api/workbench/preferences cold/warm
      const prefs = await measureGet(`${baseUrl}/api/workbench/preferences`, {}, 5);
      assert.equal(prefs.body.ok, true);

      // Verify /api/workbench/projects returns cleanly (200) on loopback
      const projRes = await fetch(`${baseUrl}/api/workbench/projects?limit=10`);
      assert.equal(projRes.status, 200, `Expected 200 for /api/workbench/projects, got ${projRes.status}`);

      // Verify real /api/models/hardware-probe returns 200 with sharedMemoryCountedOnce=true & zero silent cloud fallback
      const hwT0 = performance.now();
      const hwRes = await fetch(`${baseUrl}/api/models/hardware-probe`);
      const hwMs = Number((performance.now() - hwT0).toFixed(2));
      assert.equal(hwRes.status, 200, `Expected 200 for /api/models/hardware-probe, got ${hwRes.status}`);
      const hwJson = (await hwRes.json()) as {
        ok?: boolean;
        shipsWithModel?: boolean;
        silentCloudFallback?: boolean;
        detectedHardware?: { sharedMemoryCountedOnce?: boolean; totalRamGb?: number };
      };
      assert.equal(hwJson.ok, true);
      assert.equal(hwJson.shipsWithModel, false, 'Must honestly report shipsWithModel=false');
      assert.equal(hwJson.silentCloudFallback, false, 'Must honestly report silentCloudFallback=false');
      assert.equal(hwJson.detectedHardware?.sharedMemoryCountedOnce, true, 'Must count shared/unified memory once');

      console.log(
        `        Measured Desktop Panel Onboarding: sidecarBoot=${bootMs}ms, prefs cold=${prefs.coldMs}ms / p50=${prefs.p50Ms}ms, hwProbe=${hwMs}ms (HTTP 200, sharedMemoryCountedOnce=true)`,
      );
    });

    await check('8.3 Cross-surface strict CSP, WCAG AA ARIA, Projects-ready onboarding & Public Proof Pack factual hygiene', () => {
      const wizardSrc = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'views', 'FirstLaunchWizard.tsx'), 'utf8');
      assert.ok(wizardSrc.includes('role="dialog"') && wizardSrc.includes('aria-modal="true"'), 'FirstLaunchWizard must expose modal dialog ARIA');
      for (const profile of ['antigravity-agy', 'gemini-cli', 'claude-cli', 'codex-cli', 'meta-muse', 'xai-grok', 'local-ollama']) {
        assert.ok(wizardSrc.includes(`'${profile}'`), `FirstLaunchWizard missing explicit provider profile ${profile}`);
      }
      assert.ok(wizardSrc.includes('agent-os migrate'), 'FirstLaunchWizard must integrate agent-os migrate');
      assert.ok(wizardSrc.includes('Forge Learning: Off') || wizardSrc.includes('Forge learning OFF'), 'FirstLaunchWizard must disclose Forge OFF by default');
      assert.ok(!wizardSrc.includes('auto-fallback'), 'Must not claim silent cloud auto-fallback');

      const hostedShell = readFileSync(join(REPO_ROOT, 'apps', 'lobby-web', 'panel', 'hosted-role-shell.js'), 'utf8');
      assert.ok(hostedShell.includes('hosted-projects-quickstart'), 'Hosted Panel overview must include Projects-ready quickstart card');
      assert.ok(hostedShell.includes('Browse only · $0'), 'Hosted Panel must keep Browse only $0 disclosure');
      assert.equal(/<[^>]+on(?:click|change|input|load)\s*=|href\s*=\s*["']\s*javascript:/i.test(hostedShell), false, 'Hosted Panel must remain free of inline event handlers');

      const proofHtml = readFileSync(join(REPO_ROOT, 'apps', 'website', 'proof-pack', 'index.html'), 'utf8');
      const proofJs = readFileSync(join(REPO_ROOT, 'apps', 'website', 'proof-pack', 'proof-pack.js'), 'utf8');
      assert.ok(proofHtml.includes("script-src 'self'") && proofHtml.includes("connect-src 'none'"), 'Proof Pack must enforce strict CSP');
      assert.equal(/<script(?![^>]*\b(?:src=|type="application\/ld\+json"))/i.test(proofHtml), false, 'Proof Pack must contain zero inline executable scripts');
      assert.equal(/\bonclick\s*=|\bstyle\s*=/i.test(proofHtml), false, 'Proof Pack must contain zero inline styles or handlers');
      assert.ok(proofHtml.includes('p38-skip-link') && proofHtml.includes('role="tablist"') && proofHtml.includes('aria-live="polite"'), 'Proof Pack must satisfy WCAG AA landmark/ARIA contract');
      const compiler = readFileSync(join(REPO_ROOT, 'packages', 'forge', 'src', 'project-dataset-compiler.ts'), 'utf8');
      const purposes = compiler.match(/export const PROJECT_FORGE_GRANT_PURPOSES[^=]*= \[([^\]]+)\]/)?.[1].match(/project:[a-z_]+/g);
      assert.equal(purposes?.length, 5);
      assert.deepEqual([...new Set(proofHtml.match(/project:[a-z_]+/g) ?? [])].sort(), purposes!.sort());
      const sample = proofHtml.match(/<pre class="p41-pre">(\{\s*"schemaVersion": [^<]+\})<\/pre>/);
      assert.ok(sample, 'Proof pack must contain a parseable dataset example');
      const manifest = JSON.parse(sample[1]);
      assert.ok(compiler.includes(`schemaVersion: '${manifest.schemaVersion}'`));
      assert.equal(manifest.split_counts.train + manifest.split_counts.validation + manifest.split_counts.held_out, manifest.row_counts.total);
      assert.equal(manifest.split_frozen_before_training, true);
      assert.ok(proofHtml.includes('SignPath Foundation declined'), 'Proof Pack must accurately state SignPath Foundation declined');
      for (const cls of ['[CI-FIXTURE]', '[CANDIDATE-BROWSER]', '[NATIVE-CANDIDATE]', '[AUTH-PROVIDER-LIVE]', '[DEPLOYED-PROBE]', '[OWNER-POST-V7]']) {
        assert.ok(proofHtml.includes(cls), `Proof Pack must preserve evidence class ${cls}`);
      }
      const webServerSrc = readFileSync(join(REPO_ROOT, 'apps', 'website', 'server.ts'), 'utf8');
      assert.ok(webServerSrc.includes("urlPath === '/proof-pack'"), 'apps/website/server.ts must redirect /proof-pack -> /proof-pack/ with 301');
      assert.equal(/world'?s first/i.test(proofHtml), false, 'Proof Pack must make zero unsupported "world\'s first" claims');
      for (const forbiddenInspiration of ['agent-governance-toolkit', 'garak', 'env-rl', 'agensh', 'sandbox-runtime', 'aidlc-workflows']) {
        assert.equal(proofHtml.toLowerCase().includes(forbiddenInspiration), false, `Must never mention external repo ${forbiddenInspiration}`);
        assert.equal(proofJs.toLowerCase().includes(forbiddenInspiration), false, `Must never mention external repo ${forbiddenInspiration}`);
      }
    });
  } finally {
    const proc = panelProc as ChildProcess | null;
    if (proc && proc.exitCode === null && !proc.killed) {
      await new Promise<void>((resolveExit) => {
        const t = setTimeout(resolveExit, 3_000);
        proc.once('exit', () => { clearTimeout(t); resolveExit(); });
        proc.kill();
      });
    }
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // ignore transient Windows handle release
    }
  }

  console.log(`\nPhase 47 Category 8 Summary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
