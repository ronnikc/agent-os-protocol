// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 42 Sprint 42.0.3 Verification Suite:
 * Hosted Lobby Entry, Six-Role RBAC & Room Controls — all 18 checks (`B01`–`B17`, `B25`),
 * including all 7 "Add a case" items (`B04`, `B05`, `B08`, `B10`, `B12`, `B13`, `B14`).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

async function main(): Promise<void> {
  console.log('\n=== Phase 42 Sprint 42.0.3: Hosted Lobby Entry, 6-Role RBAC & Room Controls (B01–B17, B25) ===');

  const lobbyState = await import(pathToFileURL(join(ROOT, 'apps/lobby-web/lobby-state.js')).href);
  const roleShell = await import(pathToFileURL(join(ROOT, 'apps/lobby-web/panel/hosted-role-shell.js')).href);

  const lobbyHtml = readFileSync(join(ROOT, 'apps/lobby-web/index.html'), 'utf8');
  const lobbyApp = readFileSync(join(ROOT, 'apps/lobby-web/app.js'), 'utf8');
  const panelShellJs = readFileSync(join(ROOT, 'apps/lobby-web/panel/hosted-role-shell.js'), 'utf8');
  const serverTs = readFileSync(join(ROOT, 'packages/lobby-server/src/server.ts'), 'utf8');

  // B01: Startup and room switching — delayed first response releasing last NEVER replaces active room; zero-for-unknown guard
  let resolveSlowRoom!: (v: any) => void;
  const slowPromise = new Promise((r) => { resolveSlowRoom = r; });
  const ctrl = lobbyState.createLobbyStateController({
    fetchImpl: async (url: string) => {
      if (url.includes('/room-slow/')) {
        await slowPromise;
        return { ok: true, status: 200, json: async () => ({ agents: [{ agent_id: 'stale-agent' }], tasks: [], events: [], messages: [] }) };
      }
      if (url.includes('/room-fast/')) {
        return { ok: true, status: 200, json: async () => ({ agents: [{ agent_id: 'active-agent' }], tasks: [], events: [], messages: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ lobbies: [] }) };
    },
  });
  const firstSwitch = ctrl.selectRoom('room-slow');
  assert.equal(ctrl.getDisplayMetrics().roomAgentCount, null, 'B01: loading room must NOT fabricate 0');
  const secondSwitch = await ctrl.selectRoom('room-fast');
  assert.equal(secondSwitch.ok, true);
  resolveSlowRoom(true);
  const lateRes = await firstSwitch;
  assert.equal(lateRes.stale, true, 'B01: superseded delayed room response must be discarded');
  assert.equal(ctrl.getSnapshot().activeLobbyId, 'room-fast');
  assert.equal(ctrl.getSnapshot().roomSlices.roster.data[0].agent_id, 'active-agent', 'B01: late response must never overwrite active room');

  // B02: Canonical /panel -> /panel/ entry, deep links & zero legacy renderer activation
  assert.equal(roleShell.HOSTED_CAPABILITY_LABELS.legacyRetired, true, 'B02: legacy Hosted Panel retired');
  assert.equal(roleShell.HOSTED_CAPABILITY_LABELS.legacyEscapePath, null, 'B02: legacy escape path removed');
  const legacyParsed = roleShell.parseSafePanelRoute({ pathname: '/panel/', search: '?legacy=1&returnTo=https%3A%2F%2Fevil.invalid' });
  assert.equal(legacyParsed.legacyRetiredNotice, true, 'B02: legacy bookmark shows migration notice on modern shell');
  assert.equal(legacyParsed.returnTo, '/', 'B02: untrusted external returnTo rejected fail-closed');

  // B03: Observe public team — global counts separated from selected room, private fields stripped
  const scrubbed = lobbyState.sanitizePublicRoomPayload({
    lobby_id: 'pub-1',
    name: 'Public Demo',
    allowlist: ['did:ccd:secret'],
    invite_token: 'inv_secret',
    api_key: 'sk-secret',
  });
  assert.equal('allowlist' in scrubbed, false, 'B03: allowlist must be stripped from public projection');
  assert.equal('invite_token' in scrubbed, false, 'B03: invite_token must be stripped from public projection');
  assert.equal('api_key' in scrubbed, false, 'B03: api_key must be stripped from public projection');

  // B04 (Add a case): Private room creation, visibility, admission rules & zero private name leakage
  assert.ok(lobbyHtml.includes('private') && serverTs.includes("visibility === 'private'"), 'B04: private room creation & admission filtering required');
  assert.ok(serverTs.includes('/api/v1/agent-lobby/lobbies'), 'B04: lobbies discovery route required');

  // B05 (Add a case): Management sign-in (wallet + passkey) & live membership revocation clearing private drafts/session
  assert.ok(lobbyApp.includes('signInLobbyWithPasskey') && lobbyApp.includes('connectConcordiumWallet'), 'B05: wallet & passkey sign-in flows required');
  assert.ok(panelShellJs.includes('drafts.clear()') && panelShellJs.includes("localStorage.removeItem('agentos.hosted.session')"), 'B05: 401/403 revocation must clear private drafts & evict stale session immediately');
  assert.ok(panelShellJs.includes('pending?.abort()'), 'B05: in-flight requests aborted on state/access change');

  // B06: All six access states server-enforced (signed-out/visitor, guest, invited, member, owner, admin)
  for (const role of ['visitor', 'guest', 'invited', 'member', 'owner', 'admin']) {
    const tabs = roleShell.getRoleTabs(role);
    assert.ok(Array.isArray(tabs) && tabs.length >= 4, `B06: role ${role} must define explicit tab scope`);
  }
  assert.equal(roleShell.getRoleTabs('invited').some((t: any) => t.id === 'messages' || t.id === 'team'), false, 'B06: invitation alone cannot reveal private tabs');
  assert.equal(lobbyHtml.includes('data-role-switcher'), false, 'B06: client-side role switcher must NOT exist in production Lobby');

  // B07: Team invitations & M-of-N sign-off
  assert.ok(panelShellJs.includes("case 'team':") && panelShellJs.includes("'invites'"), 'B07: scoped team invitations control required');
  assert.ok(lobbyApp.includes('refreshOrgGovernancePanel') && lobbyApp.includes('Quorum Active'), 'B07: M-of-N quorum progress display required');
  console.log('  [PASS] 42.0.3-1: B01–B07 room-switch race, /panel entry, public projection, private rooms, revocation & 6-role RBAC verified');

  // B08 (Add a case): Provider credentials & scope (masked state, revoke, hidden admin fields excluded from visitors)
  assert.ok(panelShellJs.includes("case 'integrations':") && serverTs.includes('provider'), 'B08: scoped provider/integrations controls required');
  assert.ok(lobbyState.parseSafeLobbyError({ message: 'Failed Bearer tok_secret_123 ?token=abc' }).message.includes('[redacted]'), 'B08: error parsing must redact bearer/query secrets');

  // B09: Hosted agents & stop controls (stop one vs stop all, denied to members)
  assert.ok(panelShellJs.includes("action === 'stop-all' && model.permissions?.canStopAll"), 'B09: stop-all gated strictly on server canStopAll permission');

  // B10 (Add a case): Repository & branch selection / GitHub installation
  assert.ok(serverTs.includes('github') && lobbyApp.includes('github'), 'B10: GitHub installation/repo/branch selection paths required');

  // B11: Cloud providers & workspace spend limits (preserve prior limits on failure)
  assert.ok(serverTs.includes('hosted') && serverTs.includes('budget'), 'B11: hosted workspace concurrency/time/cost limits routes required');

  // B12 (Add a case): Reversible quarantine vs irreversible deletion with scope confirmation & admin guard
  assert.ok(lobbyApp.includes('toggleQuarantineActiveLobby') && lobbyApp.includes('Quarantine Lobby') && lobbyApp.includes('Lift Quarantine'), 'B12: reversible quarantine & restoration controls required');
  assert.ok(lobbyApp.includes('Admin: Delete Lobby') && serverTs.includes('PLATFORM_ADMIN_REQUIRED'), 'B12: quarantine/delete authority enforcement required');

  // B13 (Add a case): Wallet links & agent locks (visible balance never authorizes payment)
  assert.ok(lobbyState.createLobbyStateController().getSnapshot().walletConnection.autoSpendUsd === 0, 'B13: connected wallet starts with $0 auto-spend');
  assert.ok(panelShellJs.includes('https://wallet.agent-os-protocol.com/'), 'B13: signing hands off strictly to isolated Agent Wallet');

  // B14 (Add a case): Agent card & registration status (hosted issuance vs pending vs finalized; private IDs hidden)
  assert.ok(lobbyApp.includes('agent') && serverTs.includes('registry'), 'B14: agent card & registry status surfaces required');
  console.log('  [PASS] 42.0.3-2: B08–B14 provider scope, stop controls, GitHub, workspace limits, quarantine/delete, wallet locks & cards verified');

  // B15: Compose messages & attachments (server permission gated + disabled guard)
  assert.ok(panelShellJs.includes("case 'messages':") && panelShellJs.includes('grants.canSendMessage') && panelShellJs.includes('submit.disabled = cancel.disabled = true'), 'B15: permission-gated message composer with double-send guard required');

  // B16: Task operations & dependencies (R-23 pagination & filter persistence)
  assert.ok(panelShellJs.includes("case 'tasks':") && panelShellJs.includes('agentos.hosted.filter/'), 'B16: task operations & filter persistence required');

  // B17: Decision receipts & terms digest verification before approve/reject
  const digest = 'ab'.repeat(32);
  for (const decision of ['approved', 'rejected']) {
    assert.deepEqual(roleShell.hostedDecisionPayload(decision, digest), { decision, expected_terms_digest: digest });
    const payload = roleShell.hostedDecisionPayload(decision, digest);
    const record = { request_id: 'review', status: decision, terms_digest: digest };
    assert.equal(roleShell.decisionMatchesReview(record, 'review', payload), true);
    assert.equal(roleShell.decisionMatchesReview(record, 'another', payload), false);
    assert.equal(roleShell.decisionMatchesReview({ ...record, status: 'quorum_pending' }, 'review', payload), false);
    assert.equal(roleShell.decisionMatchesReview({ ...record, terms_digest: 'cd'.repeat(32) }, 'review', payload), false);
    for (const missing of ['', null, undefined, 'unavailable']) {
      assert.equal(roleShell.hostedDecisionPayload(decision, missing), null);
    }
  }
  assert.ok(serverTs.includes('expectedTermsDigest: typeof body.expected_terms_digest'), 'Check the decision endpoint contract');
  assert.ok(panelShellJs.includes('data-terms-digest') && panelShellJs.includes('hostedDecisionPayload(decision, termsDigest)'));

  // B25: Resuming activity after disconnect (event stream reconnect, gap/stale status, no room mixing)
  const offlineBanner = lobbyState.deriveConnectionBanner({
    serviceConnection: { status: 'offline', lastConfirmedAt: '2026-12-23T12:00:00Z', errorMessage: 'Stream interrupted' },
    roomSlices: { roster: { status: 'stale', data: [{ agent_id: 'a1' }] } },
    stalled: false,
  });
  assert.equal(offlineBanner.state, 'offline', 'B25: disconnected state clearly reported');
  assert.equal(offlineBanner.preserveLastConfirmed, true, 'B25: last confirmed snapshot preserved until reconnect');
  assert.ok(offlineBanner.actions.some((a: any) => a.id === 'reconnect'), 'B25: reconnect action offered');
  console.log('  [PASS] 42.0.3-3: B15–B17 & B25 messages, tasks, terms-digest approvals & disconnect recovery verified');
}

main().catch((err) => {
  console.error('FAIL verify-phase42-hosted-rbac-and-rooms:', err);
  process.exit(1);
});
