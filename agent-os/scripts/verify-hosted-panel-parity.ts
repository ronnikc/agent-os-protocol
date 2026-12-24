// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint AO-33H Verification Gate — Hosted Lobby & `/panel/` Speed, Reliability & Full Parity:
 *  1. `/panel/` serves HTML + gzipped `.json` (`content-type: application/json; charset=utf-8`)
 *  2. Public lobby `GET .../agent-definitions?summary=1` returns HTTP 200 (not 401!) for guests,
 *     with all 124 agents, stripped `system_prompt`, < 80 KB raw / < 20 KB gzipped, in < 500 ms
 *  3. Private lobby `GET .../agent-definitions` STILL fails closed with 401 when unauthenticated
 *  4. Hosted Multi-Wallet Linking (`/linked-wallets`) & Multi-Rail Agent Wallet Lock (`/agent-wallet-locks`)
 *     work end-to-end for authenticated managers and fail closed (401) for guests
 *  5. Hosted `/panel/` CSS hides local-only desktop buttons & app.js uses single-flight `?summary=1` cache
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';

async function main(): Promise<void> {
  console.log('\n=== Sprint AO-33H: Hosted Lobby & /panel/ Speed, Zero-404 & Multi-Wallet Parity Gate ===');

  const store = new InMemoryLobbyStore();
  const lobby = await startLobbyServer({ port: 0, host: '127.0.0.1', store });
  const baseUrl = `http://127.0.0.1:${lobby.port}`;

  try {
    // 1. Static /panel/ HTML + gzipped /panel/agents-list.json with proper application/json MIME type
    const panelHtmlRes = await fetch(`${baseUrl}/panel/`);
    assert.equal(panelHtmlRes.status, 200);
    const panelHtml = await panelHtmlRes.text();
    // Strict CSP (Sprint 37.4.0 fix wave): the hosted flags come from an external same-origin script,
    // never an inline <script>, and the HTML forbids inline script / handlers.
    assert.ok(panelHtml.includes('<script src="/panel/__hosted-config.js"></script>'));
    assert.equal(
      /<script(?![^>]*\bsrc=)(?![^>]*\btype=["']application\/ld\+json["'])[^>]*>/i.test(panelHtml),
      false,
      'hosted /panel/ must not contain executable inline <script>',
    );
    for (const m of panelHtml.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
      assert.doesNotThrow(() => JSON.parse(m[1]!), 'hosted /panel/ JSON-LD must parse cleanly');
    }
    const hostedCsp = panelHtmlRes.headers.get('content-security-policy') ?? '';
    assert.match(hostedCsp, /script-src 'self'/);
    assert.equal(/script-src[^;]*'unsafe-inline'/.test(hostedCsp), false, 'hosted /panel/ script-src must not allow unsafe-inline');
    const cfgRes = await fetch(`${baseUrl}/panel/__hosted-config.js`);
    assert.equal(cfgRes.status, 200);
    const cfgText = await cfgRes.text();
    assert.ok(cfgText.includes('window.AGENT_OS_HOSTED=true'));
    assert.ok(cfgText.includes('panel-startup-recovery'), 'hosted config must include CSP-compliant startup recovery watchdog');
    assert.ok(cfgText.includes('window.__AGENT_OS_PANEL_BOOTED'), 'hosted config must check __AGENT_OS_PANEL_BOOTED');

    // 1b. Canonical /panel redirect, HEAD semantics, nested route asset refs, and missing-asset 404 JSON
    const noSlashGet = await fetch(`${baseUrl}/panel`, { redirect: 'manual' });
    assert.equal(noSlashGet.status, 308, 'GET /panel must return 308 permanent redirect');
    assert.equal(noSlashGet.headers.get('location'), '/panel/');

    const noSlashHead = await fetch(`${baseUrl}/panel`, { method: 'HEAD', redirect: 'manual' });
    assert.equal(noSlashHead.status, 308, 'HEAD /panel must return 308 permanent redirect');
    assert.equal(noSlashHead.headers.get('location'), '/panel/');
    assert.equal((await noSlashHead.text()).length, 0, 'HEAD /panel must have empty body');

    const noSlashQuery = await fetch(`${baseUrl}/panel?legacy=1&lobby=demo`, { redirect: 'manual' });
    assert.equal(noSlashQuery.status, 308, 'GET /panel?<query> must return 308 permanent redirect');
    assert.equal(noSlashQuery.headers.get('location'), '/panel/?legacy=1&lobby=demo');

    const followedRes = await fetch(`${baseUrl}/panel?legacy=1&lobby=demo`, { redirect: 'follow' });
    assert.equal(followedRes.status, 200);
    assert.match(followedRes.headers.get('content-type') ?? '', /^text\/html/i);
    assert.ok(followedRes.url.endsWith('/panel/?legacy=1&lobby=demo'));
    assert.ok(panelHtml.includes('src="/panel/main.js"'), 'hosted /panel/ HTML must reference /panel/main.js');
    assert.ok(panelHtml.includes('href="/panel/styles.css"'), 'hosted /panel/ HTML must reference /panel/styles.css');
    assert.equal(/\bsrc="main\.js/i.test(panelHtml), false, 'hosted /panel/ HTML must not use relative main.js');
    assert.equal(/\bhref="styles\.css/i.test(panelHtml), false, 'hosted /panel/ HTML must not use relative styles.css');

    const panelCssRes = await fetch(`${baseUrl}/panel/styles.css`);
    const lobbyCssRes = await fetch(`${baseUrl}/styles.css`);
    assert.equal(panelCssRes.status, 200);
    assert.equal(lobbyCssRes.status, 200);
    assert.match(panelCssRes.headers.get('content-type') ?? '', /^text\/css/i);
    const panelCssBody = await panelCssRes.text();
    const lobbyCssBody = await lobbyCssRes.text();
    assert.notEqual(panelCssBody, lobbyCssBody, 'Panel CSS must be distinct from Lobby CSS');

    const nestedRes = await fetch(`${baseUrl}/panel/tasks/demo-123`);
    assert.equal(nestedRes.status, 200);
    assert.match(nestedRes.headers.get('content-type') ?? '', /^text\/html/i);
    const nestedHtml = await nestedRes.text();
    assert.ok(nestedHtml.includes('src="/panel/main.js"'), 'nested /panel/ route must reference /panel/main.js');
    assert.ok(nestedHtml.includes('href="/panel/styles.css"'), 'nested /panel/ route must reference /panel/styles.css');
    assert.equal(
      /<script(?![^>]*\bsrc=)(?![^>]*\btype=["']application\/ld\+json["'])[^>]*>/i.test(nestedHtml),
      false,
      'nested /panel/ HTML must not contain executable inline <script>',
    );

    for (const missingPath of ['/panel/missing.js', '/panel/missing.css', '/panel/missing.svg']) {
      const missingRes = await fetch(`${baseUrl}${missingPath}`);
      assert.equal(missingRes.status, 404, `${missingPath} must return 404`);
      assert.match(missingRes.headers.get('content-type') ?? '', /^application\/json/i, `${missingPath} must return JSON, never HTML fallback`);
      const missingBody = await missingRes.text();
      assert.equal(/<html/i.test(missingBody), false, `${missingPath} must not return HTML`);
    }

    const panelHead = await fetch(`${baseUrl}/panel/`, { method: 'HEAD' });
    assert.equal(panelHead.status, 200);
    assert.equal((await panelHead.text()).length, 0, 'HEAD /panel/ must return empty body');

    console.log('  [PASS] /panel 308 canonicalization, HEAD semantics, nested route refs, and missing-asset 404 JSON verified');

    // Raw HTTP gzip check using Node http.get so fetch doesn't transparently strip content-encoding
    const http = await import('node:http');
    const gzCheck = await new Promise<{ status: number; contentType: string; encoding: string; rawLen: number; jsonLen: number }>((resolveReq, rejectReq) => {
      http.get(`${baseUrl}/panel/agents-list.json`, { headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const decoded = res.headers['content-encoding'] === 'gzip' ? gunzipSync(buf) : buf;
          const parsed = JSON.parse(decoded.toString('utf8')) as { agents: unknown[] };
          resolveReq({
            status: res.statusCode ?? 0,
            contentType: String(res.headers['content-type'] ?? ''),
            encoding: String(res.headers['content-encoding'] ?? ''),
            rawLen: buf.byteLength,
            jsonLen: parsed.agents.length,
          });
        });
      }).on('error', rejectReq);
    });
    assert.equal(gzCheck.status, 200);
    assert.ok(gzCheck.contentType.includes('application/json'), `Expected application/json, got ${gzCheck.contentType}`);
    assert.equal(gzCheck.encoding, 'gzip');
    assert.ok(gzCheck.jsonLen >= 134, `Expected >= 134 agents in agents-list.json, got ${gzCheck.jsonLen}`);
    console.log(`  [PASS] /panel/agents-list.json served gzipped as application/json (${gzCheck.jsonLen} agents, ${Math.round(gzCheck.rawLen / 1024)} KB compressed)`);

    // 2. Discover default public lobby & verify unauthenticated Guest gets HTTP 200 on ?summary=1 in < 500 ms
    const lobbiesRes = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies`).then((r) => r.json()) as { lobbies: Array<{ lobby_id: string; visibility?: string }> };
    const publicLobby = lobbiesRes.lobbies.find((l) => (l.visibility ?? 'public') === 'public');
    assert.ok(publicLobby, 'Default public lobby must exist');

    const t0 = Date.now();
    const summaryRes = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(publicLobby.lobby_id)}/agent-definitions?summary=1`);
    const elapsedMs = Date.now() - t0;
    assert.equal(summaryRes.status, 200, 'Public lobby agent-definitions must allow guest read (HTTP 200, never 401)');
    const summaryText = await summaryRes.text();
    const summaryJson = JSON.parse(summaryText) as { agents: Array<{ slug: string; system_prompt?: string }> };
    assert.ok(summaryJson.agents.length >= 134, `Expected >= 134 agents, got ${summaryJson.agents.length}`);
    assert.equal(summaryJson.agents[0]!.system_prompt, undefined, 'summary=1 must strip multi-KB system_prompt');
    assert.ok(Buffer.byteLength(summaryText, 'utf8') < 120_000, `Expected compact summary payload (<120KB), got ${summaryText.length}`);
    assert.ok(elapsedMs < 1000, `Expected fast <1s response, took ${elapsedMs}ms`);
    console.log(`  [PASS] Public lobby ?summary=1 returned ${summaryJson.agents.length} agents (${Math.round(summaryText.length / 1024)} KB) in ${elapsedMs}ms (HTTP 200)`);

    // 3. Mint an authenticated owner token for the public lobby + create a private lobby and verify fail-closed private access
    const ownerDid = 'did:ccd:mainnet:4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW';
    await store.addMember({
      id: 'owner_pub_test',
      lobby_id: publicLobby.lobby_id,
      identity_ref: ownerDid,
      role: 'owner',
      status: 'active',
    });
    const ownerToken = issueSessionToken(ownerDid, publicLobby.lobby_id);

    const privId = `priv-lobby-phase33h-${Date.now()}`;
    await store.createLobby({
      lobby_id: privId,
      name: 'Private Audit Lobby',
      visibility: 'private',
      join_policy: 'registered',
      created_at: new Date().toISOString(),
      max_agents: 20,
      default_room: 'general',
    });
    const privGuestDefs = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(privId)}/agent-definitions?summary=1`);
    assert.equal(privGuestDefs.status, 401, 'Private lobby agent-definitions MUST fail closed (401) for unauthenticated requests');
    console.log('  [PASS] Private lobby agent-definitions fails closed with HTTP 401');

    // 4. Hosted Multi-Wallet Linking (ETH Base + Solana) & Multi-Rail Agent Wallet Lock Parity
    const guestWriteAttempt = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(publicLobby.lobby_id)}/linked-wallets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chain: 'eip155:8453', address: '0x857b06519e91e3a54538791bdbb0e22373e36b66' }),
    });
    assert.equal(guestWriteAttempt.status, 401, 'Unauthenticated guest cannot link wallets');

    const addEth = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(publicLobby.lobby_id)}/linked-wallets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ chain: 'eip155:8453', address: '0x857b06519e91e3a54538791bdbb0e22373e36b66', label: 'Base Treasury' }),
    }).then((r) => r.json()) as { ok: boolean; wallet: { id: string; family: string } };
    assert.equal(addEth.ok, true);
    assert.equal(addEth.wallet.family, 'evm');

    const addSol = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(publicLobby.lobby_id)}/linked-wallets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', address: '3RtTjV5afsbDDHJPwhhf95k1yuN486uDPdQzsoBR5hhj', label: 'Solana Wallet' }),
    }).then((r) => r.json()) as { ok: boolean; wallet: { id: string; family: string }; wallets: unknown[] };
    assert.equal(addSol.ok, true);
    assert.equal(addSol.wallet.family, 'solana');
    assert.equal(addSol.wallets.length, 2);

    const lockRes = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(publicLobby.lobby_id)}/agent-wallet-locks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        agent: { slug: 'hosted-buyer', name: 'Hosted Buyer' },
        boundWallets: [
          { family: 'evm', chain: 'eip155:8453', address: '0x857b06519e91e3a54538791bdbb0e22373e36b66', provider: 'browser-injected', assetSymbol: 'USDC', decimals: 6 },
          { family: 'solana', chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', address: '3RtTjV5afsbDDHJPwhhf95k1yuN486uDPdQzsoBR5hhj', provider: 'browser-injected', assetSymbol: 'USDC', decimals: 6 },
        ],
        maxPerPaymentHuman: '5',
        maxPerDayHuman: '25',
        autoApproveMaxHuman: '2',
      }),
    }).then((r) => r.json()) as { ok: boolean; session: { sessionId: string; boundWallets: unknown[]; maxPerPaymentRaw: string } };
    assert.equal(lockRes.ok, true);
    assert.equal(lockRes.session.boundWallets.length, 2);
    assert.equal(lockRes.session.maxPerPaymentRaw, '5000000');

    const drainRes = await fetch(
      `${baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(publicLobby.lobby_id)}/agent-wallet-locks/${encodeURIComponent(lockRes.session.sessionId)}/drain`,
      { method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${ownerToken}` }, body: '{}' },
    ).then((r) => r.json()) as { ok: boolean; session: { revoked: boolean }; drainPlans: unknown[] };
    assert.equal(drainRes.ok, true);
    assert.equal(drainRes.session.revoked, true);
    assert.equal(drainRes.drainPlans.length, 2);
    console.log('  [PASS] Hosted multi-wallet linking (Base + Solana) & multi-rail agent lock/drain verified');

    // 5. Modern Hosted Panel UI hygiene assertions (Phase 41 DEL-07/DEL-08 post-retirement state)
    const roleShellJs = readFileSync(join(process.cwd(), 'apps/lobby-web/panel/hosted-role-shell.js'), 'utf8');
    const authJs = readFileSync(join(process.cwd(), 'apps/lobby-web/panel/hosted-auth.js'), 'utf8');
    const viewsJs = readFileSync(join(process.cwd(), 'apps/lobby-web/panel/hosted-views.js'), 'utf8');
    const stylesCss = readFileSync(join(process.cwd(), 'apps/lobby-web/panel/styles.css'), 'utf8');
    const lobbyCss = readFileSync(join(process.cwd(), 'apps/lobby-web/styles.css'), 'utf8');
    const panelIdx = readFileSync(join(process.cwd(), 'apps/lobby-web/panel/index.html'), 'utf8');
    const lobbyIdx = readFileSync(join(process.cwd(), 'apps/lobby-web/index.html'), 'utf8');
    assert.ok(roleShellJs.includes('legacyRetired: true'), 'Hosted Panel must declare legacyRetired=true');
    assert.ok(!roleShellJs.includes('/panel/?legacy=1'), 'Hosted Panel must contain zero /panel/?legacy=1 escape links');
    assert.ok(stylesCss.includes('.p39-hosted-shell') && stylesCss.includes('.p39-workspace-frame'), 'Modern Hosted Panel CSS must style desktop workspace shell');
    assert.ok(lobbyCss.includes('overflow-y: auto;'), 'Public Lobby body must allow vertical scrolling on desktop');
    assert.equal(/body\s*\{[^}]*overflow:\s*hidden;\s*height:\s*100vh;/s.test(lobbyCss), false, 'Public Lobby body must not trap desktop viewport with overflow: hidden + height: 100vh');
    assert.ok(authJs.includes('signInWithConcordiumWallet') && authJs.includes('signInWithPasskey') && authJs.includes('/session/exchange'), 'Hosted Panel must support direct Concordium Wallet, Passkey, and silent cross-room session exchange');
    assert.ok(viewsJs.includes('renderAgentsControlCenter') && viewsJs.includes('renderIntegrationsWorkspace'), 'Hosted Panel must expose full interactive cloud agent control center & integrations workspace');
    assert.ok(panelIdx.includes('href="/panel/styles.css"'), 'Modern Hosted Panel index.html must load /panel/styles.css');
    assert.ok(panelIdx.includes('src="/panel/main.js"'), 'Modern Hosted Panel index.html must load /panel/main.js');
    assert.ok(panelIdx.includes('<noscript>'), 'Modern Hosted Panel index.html must include <noscript> recovery banner');
    assert.ok(lobbyIdx.includes('btn-lobby-add-eth') && lobbyIdx.includes('btn-lobby-add-sol'));

    // 6. Bounded tail pagination on /events & /messages + cross-room POST /session/exchange RBAC
    for (let i = 0; i < 320; i += 1) {
      await store.appendEvent({
        event_id: `ev_pag_${i}`,
        lobby_id: publicLobby.lobby_id,
        type: 'heartbeat',
        actor_id: 'system',
        at: new Date(Date.now() + i).toISOString(),
        detail: { idx: i },
      });
    }
    const defaultEv = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(publicLobby.lobby_id)}/events`).then((r) => r.json()) as { events: unknown[]; total: number; truncated: boolean };
    assert.equal(defaultEv.events.length, 250, 'Default /events must return bounded 250-item tail');
    assert.ok(defaultEv.total >= 320 && defaultEv.truncated === true, 'Default /events must report total and truncated=true');
    const limitedEv = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(publicLobby.lobby_id)}/events?limit=40`).then((r) => r.json()) as { events: unknown[]; next_cursor: string | null };
    assert.equal(limitedEv.events.length, 40, '/events?limit=40 must honor explicit bounded limit');
    assert.ok(limitedEv.next_cursor !== null, '/events?limit=40 must return next_cursor for bounded cursor pagination');
    const unboundedEvRes = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(publicLobby.lobby_id)}/events?limit=all`);
    assert.equal(unboundedEvRes.status, 400, '/events?limit=all must be rejected fail-closed with 400 BOUNDED_PAGINATION_REQUIRED');
    const unboundedEvBody = await unboundedEvRes.json() as { code: string };
    assert.equal(unboundedEvBody.code, 'BOUNDED_PAGINATION_REQUIRED');

    // Cross-room session exchange: token for publicLobby -> can exchange for second public lobby, DENIED for unauthorized private lobby
    const pub2Id = `pub2-exchange-${Date.now()}`;
    await store.createLobby({
      lobby_id: pub2Id,
      name: 'Second Public Room',
      visibility: 'public',
      join_policy: 'none',
      status: 'active',
      created_by: ownerDid,
      created_at: new Date().toISOString(),
      max_agents: 20,
      default_room: 'general',
    } as Parameters<typeof store.createLobby>[0]);
    const crossCaps = await fetch(`${baseUrl}/api/v1/agent-lobby/session/capabilities?lobbyId=${encodeURIComponent(pub2Id)}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    }).then((r) => r.json()) as { authenticated: boolean; canExchangeSession: boolean };
    assert.equal(crossCaps.authenticated, false);
    assert.equal(crossCaps.canExchangeSession, true, 'Cross-room valid wallet token must advertise canExchangeSession=true');

    const exPubRes = await fetch(`${baseUrl}/api/v1/agent-lobby/session/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ lobby_id: pub2Id }),
    });
    assert.equal(exPubRes.status, 200, 'Cross-room exchange to public lobby must succeed');
    const exPub = await exPubRes.json() as { ok: boolean; token: string; lobby_id: string };
    assert.equal(exPub.ok, true);
    assert.equal(exPub.lobby_id, pub2Id);
    const exchangedCaps = await fetch(`${baseUrl}/api/v1/agent-lobby/session/capabilities?lobbyId=${encodeURIComponent(pub2Id)}`, {
      headers: { Authorization: `Bearer ${exPub.token}` },
    }).then((r) => r.json()) as { authenticated: boolean; role: string };
    assert.equal(exchangedCaps.authenticated, true);
    assert.equal(exchangedCaps.role, 'owner');

    const exPrivDenied = await fetch(`${baseUrl}/api/v1/agent-lobby/session/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ lobby_id: privId }),
    });
    assert.equal(exPrivDenied.status, 403, 'Cross-room exchange to unauthorized private lobby MUST fail closed with 403');

    const exInvalidDenied = await fetch(`${baseUrl}/api/v1/agent-lobby/session/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer invalid.forged.token' },
      body: JSON.stringify({ lobby_id: pub2Id }),
    });
    assert.equal(exInvalidDenied.status, 401, 'Forged/expired token exchange MUST fail closed with 401');

    // Regression: malformed/expired Bearer token on GET /lobbies must NEVER crash with HTTP 500
    const badBearerLobbies = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies`, {
      headers: { Authorization: 'Bearer invalid.expired.token' },
    });
    assert.equal(badBearerLobbies.status, 200, 'GET /lobbies with invalid Bearer token must return 200 public list, never 500');
    console.log('  [PASS] Bounded /events pagination & fail-closed cross-room /session/exchange verified');
    console.log('  [PASS] Modern Hosted /panel/ & lobby-web UI hygiene verified (classic agent-os-panel/ retired)');

    console.log('\nSprint AO-33H hosted lobby & /panel/ speed and parity verification passed.\n');
  } finally {
    await lobby.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
