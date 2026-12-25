#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 39 Sprint 39.0.6 Verification Suite & Read-Only Post-Deploy Probe:
 * Validates `/panel`, `/panel/`, public Lobby `/`, asset MIME types, startup recovery hooks,
 * visitor capability boundaries, and `/health` INDEPENDENTLY so a broken page or asset can
 * never hide behind an HTTP 200 `/health` check.
 *
 * Usage:
 *   npm run verify-phase39-post-deploy-probe                     # Ephemeral local server (CI)
 *   npx tsx agent-os/scripts/verify-phase39-post-deploy-probe.ts --url https://lobby.agent-os-protocol.com
 */

import assert from 'node:assert/strict';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';

export interface ProbeCheckResult {
  name: string;
  ok: boolean;
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  elapsedMs: number;
  detail: string;
}

function redactUrl(u: string): string {
  return u.replace(/([?&](?:token|key|secret|auth)=)[^&]+/gi, '$1[redacted]');
}

async function runProbeAgainstOrigin(baseUrl: string): Promise<{ ok: boolean; health: unknown; checks: ProbeCheckResult[] }> {
  const origin = baseUrl.replace(/\/+$/, '');
  const checks: ProbeCheckResult[] = [];

  async function probe(name: string, path: string, opts: RequestInit = {}, verify: (res: Response, body: string) => string) {
    const target = `${origin}${path}`;
    const t0 = Date.now();
    const res = await fetch(target, opts);
    const body = opts.method === 'HEAD' ? '' : await res.text();
    const elapsedMs = Date.now() - t0;
    const ct = res.headers.get('content-type') ?? '';
    try {
      const detail = verify(res, body);
      checks.push({
        name,
        ok: true,
        url: redactUrl(target),
        finalUrl: redactUrl(res.url || target),
        status: res.status,
        contentType: ct,
        elapsedMs,
        detail,
      });
    } catch (err) {
      checks.push({
        name,
        ok: false,
        url: redactUrl(target),
        finalUrl: redactUrl(res.url || target),
        status: res.status,
        contentType: ct,
        elapsedMs,
        detail: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  // 1. Canonical /panel -> /panel/ 308 redirect (manual redirect check)
  await probe('GET /panel canonical 308', '/panel?tab=tasks', { redirect: 'manual' }, (res) => {
    assert.equal(res.status, 308, `Expected 308 from /panel, got ${res.status}`);
    assert.equal(res.headers.get('location'), '/panel/?tab=tasks');
    return '308 -> /panel/?tab=tasks';
  });

  // 2. Hosted /panel/ HTML, strict CSP, absolute assets & startup recovery hook
  await probe('GET /panel/ HTML & CSP', '/panel/', {}, (res, body) => {
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/html/i);
    assert.match(res.headers.get('content-security-policy') ?? '', /script-src 'self'/);
    assert.ok(body.includes('/panel/__hosted-config.js'), 'Missing __hosted-config.js');
    assert.ok(body.includes('/panel/main.js'), 'Missing /panel/main.js');
    assert.ok(body.includes('/panel/styles.css'), 'Missing /panel/styles.css');
    return '200 text/html with strict CSP and canonical /panel/ assets';
  });

  // 3. Hosted Panel JS/CSS assets & missing-asset 404 non-HTML check
  for (const [label, assetPath, mimeRe] of [
    ['Panel hosted-config JS', '/panel/__hosted-config.js', /javascript/i],
    ['Panel main JS', '/panel/main.js', /javascript/i],
    ['Panel role-shell JS', '/panel/hosted-role-shell.js', /javascript/i],
    ['Panel styles CSS', '/panel/styles.css', /text\/css/i],
  ] as const) {
    await probe(label, assetPath, {}, (res, body) => {
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', mimeRe);
      assert.ok(body.length > 50, `${assetPath} unexpectedly empty`);
      return `200 ${res.headers.get('content-type')}`;
    });
  }

  await probe('Panel missing asset 404 non-HTML', '/panel/nonexistent-probe.js', {}, (res, body) => {
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(/<html/i.test(body), false, 'Missing asset must never return HTML fallback');
    return '404 non-HTML with nosniff';
  });

  // 4. Public Lobby / HTML, zero CDN, observation grid & modular JS assets
  await probe('GET / Public Lobby observation HTML', '/', {}, (res, body) => {
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/html/i);
    assert.equal(body.includes('fonts.googleapis.com'), false, 'Public Lobby must not depend on external font CDN');
    assert.ok(body.includes('id="lobby-observation-grid"'), 'Missing 2x2 observation grid');
    assert.ok(body.includes('id="lobby-recovery-banner"'), 'Missing recovery banner');
    assert.ok(body.includes('id="lobby-network-telemetry"'), 'Missing separated telemetry strip');
    assert.equal(body.includes('id="p39-presenter-overlay"'), false, 'Presenter overlay must remain removed');
    assert.equal(body.includes('id="p41-whatif-exercise"'), false, 'What-If exercise must remain removed from Lobby');
    return '200 text/html with zero-CDN observation grid';
  });

  for (const [label, assetPath] of [
    ['Lobby state engine JS', '/lobby-state.js'],
    ['Lobby observation JS', '/lobby-observation.js'],
    ['Panel plan view JS', '/panel/hosted-plan-view.js'],
    ['Panel views JS', '/panel/hosted-views.js'],
  ] as const) {
    await probe(label, assetPath, {}, (res, body) => {
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /javascript/i);
      assert.ok(body.length > 100);
      return `200 ${res.headers.get('content-type')}`;
    });
  }

  // 5. Read-only API probes (independent of /health): lobbies, stats, visitor capabilities
  await probe('GET /api/v1/agent-lobby/lobbies', '/api/v1/agent-lobby/lobbies', {}, (res, body) => {
    assert.equal(res.status, 200);
    const parsed = JSON.parse(body);
    const list = parsed.lobbies ?? parsed.data;
    assert.ok(Array.isArray(list), 'Lobbies endpoint must return array');
    return `200 (${list.length} public room(s))`;
  });

  await probe('GET /api/v1/agent-lobby/session/capabilities (visitor)', '/api/v1/agent-lobby/session/capabilities', {}, (res, body) => {
    assert.equal(res.status, 200);
    const parsed = JSON.parse(body);
    assert.equal(parsed.role, 'visitor');
    assert.equal(parsed.permissions?.canCreateTask, false);
    assert.equal(parsed.permissions?.canStopAll, false);
    return '200 role=visitor read-only confirmed';
  });

  // 6. Independent /health probe
  let health: unknown = null;
  await probe('GET /health (independent)', '/health', {}, (res, body) => {
    assert.equal(res.status, 200);
    health = JSON.parse(body);
    return `200 revision=${String((health as { revision?: string })?.revision ?? 'local')}`;
  });

  return { ok: checks.every((c) => c.ok), health, checks };
}

async function main(): Promise<void> {
  const urlFlagIdx = process.argv.indexOf('--url');
  const explicitUrl = urlFlagIdx >= 0 ? process.argv[urlFlagIdx + 1] : '';

  console.log('\n=== Phase 39 Sprint 39.0.6: Read-Only Post-Deploy Verification Probe ===');

  if (explicitUrl) {
    const result = await runProbeAgainstOrigin(explicitUrl);
    for (const c of result.checks) {
      console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.name}: ${c.detail} (${c.elapsedMs}ms)`);
    }
    assert.equal(result.ok, true);
    console.log(`\nLive post-deploy probe passed (${result.checks.length}/${result.checks.length} checks) against ${explicitUrl}.\n`);
    return;
  }

  const store = new InMemoryLobbyStore();
  const lobby = await startLobbyServer({ port: 0, host: '127.0.0.1', store });
  try {
    const result = await runProbeAgainstOrigin(`http://127.0.0.1:${lobby.port}`);
    for (const c of result.checks) {
      console.log(`  [PASS] ${c.name}: ${c.detail} (${c.elapsedMs}ms)`);
    }
    assert.equal(result.ok, true);
    console.log(`\nEphemeral post-deploy probe passed (${result.checks.length}/${result.checks.length} checks).\n`);
  } finally {
    await lobby.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
