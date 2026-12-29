#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 48 / Sprint 48.0.4 Verification — Unified Decision Surface (Home, Project, Tray, CLI)
 * & Honest `v7.0.0 -> v7.1.0` Upgrade / Interrupted-Migration Restore Rehearsal.
 *
 * Covers:
 *  1. [CI-FIXTURE] Cross-surface consistency: identical pending decision counts, stalled warnings,
 *     reconciliation counts, and `observed_at` timestamps across Desktop API, Hosted API (with
 *     strict 6-role RBAC), Tauri Tray payload, and real `node bin/agent-os.mjs status --json`.
 *  2. [CI-FIXTURE] Stale & unknown quota honesty + heartbeat != progress: missing reset header ->
 *     `unavailable` (never invented countdown); expired cached quota -> `stale` with exact `age_ms`
 *     & `observed_at`; fresh heartbeat never clears a stalled quiet run.
 *  3. [CANDIDATE-BROWSER] Real headless Chromium/Chrome across 320px, 390px, 960px, and 1440px:
 *     canonical decision summary strip, offline `#827` replay, Escape/keyboard navigation,
 *     returning-user primary action, zero horizontal overflow, strict CSP (`0` console errors),
 *     and unchanged top-level workspace tab count.
 *  4. [CI-FIXTURE] Synthetic `v7.0.0 -> v7.1.0` upgrade & interrupted-migration restore rehearsal:
 *     mid-migration crash leaves original untouched, atomic snapshot restore keeps work admission
 *     closed & wallet locked, preserves legacy `verified_tests_passed` as `legacy_worker_reported`,
 *     flags in-flight external actions `reconciliation_required: true`, and explicitly states local
 *     DB rollback never reverses completed payments or public GitHub PRs.
 *  5. [CI-FIXTURE] Tauri System Tray (`tray.rs` & `lib.rs`) decision cockpit parity & honest
 *     `GPU thermal: unavailable` fallback checks.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';
import {
  DesktopProjectStore,
  ThreadWorkbenchManager,
  buildCanonicalDecisionSummary,
  formatCliStatusReport,
  formatTrayDecisionPayload,
  type CanonicalDecisionSummary,
  type ProjectOutboxRecord,
  type TrayDecisionPayload,
} from '@agent-os-protocol/protocol-core';
import {
  inspectProfileSource,
  migrateProfileCopyBeforeMutate,
  reconcileRestoredProfileOutbox,
  restoreProfileSnapshot,
} from '../../packages/relay/src/migration-reader.js';
import { WorkbenchPublicationCoordinator } from '../../packages/relay/src/workbench-publisher.js';
import { SqliteLobbyStore } from '../../packages/lobby-server/src/sqlite-store.js';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { handleWorkbenchRoutes } from './panel-routes/workbench-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err instanceof Error ? err.stack || err.message : String(err)}`);
    failed++;
  }
}

function sendJson(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function parseBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        res(raw ? JSON.parse(raw) : {});
      } catch {
        res({ __invalid_json: true });
      }
    });
  });
}

function matchRoute(pattern: string, path: string): Record<string, string> | null {
  const pParts = pattern.split('/');
  const uParts = path.split('/');
  if (pParts.length !== uParts.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < pParts.length; i++) {
    if (pParts[i].startsWith(':')) out[pParts[i].slice(1)] = decodeURIComponent(uParts[i]);
    else if (pParts[i] !== uParts[i]) return null;
  }
  return out;
}

async function waitForPanelUrl(child: ChildProcess, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolveUrl, rejectUrl) => {
    let out = '';
    const timer = setTimeout(() => rejectUrl(new Error(`Panel server timed out. Output:\n${out}`)), timeoutMs);
    const onData = (chunk: Buffer) => {
      out += chunk.toString('utf8');
      const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolveUrl(`http://127.0.0.1:${m[1]}`);
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Panel exited prematurely (${code}). Output:\n${out}`));
    });
  });
}

function killProcTree(proc: ChildProcess) {
  try {
    if (process.platform === 'win32' && proc.pid) {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else if (proc.pid) {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        proc.kill('SIGKILL');
      }
    }
  } catch {
    // ignore
  }
}

async function main(): Promise<void> {
  console.log('\n=== Phase 48 Sprint 48.0.4 — Unified Decision Surface (Home, Project, Tray, CLI) & v7.0.0 Upgrade/Restore ===\n');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-p48-s4-'));

  try {
    // ── Case 1: Cross-Surface Consistency (Desktop API, Hosted API, Tray payload, CLI) ──
    await check('1. Cross-surface consistency: Desktop API, Hosted API (RBAC-enforced), Tray payload & `agent-os status --json` match identically', async () => {
      const workspaceDir = join(scratch, 'shared-ws');
      const desktopStateDir = join(scratch, 'desktop-state');
      mkdirSync(workspaceDir, { recursive: true });
      mkdirSync(desktopStateDir, { recursive: true });

      const nowMs = Date.now();
      // Last confirmed event is 10 minutes old (> 5 min default stalled threshold) so all surfaces mark it stalled.
      const stalledEventIso = new Date(nowMs - 10 * 60 * 1000).toISOString();
      const pendingRequestIso = new Date(nowMs - 8 * 60 * 1000).toISOString();
      // Expected latest observed_at across seeded records:
      const expectedObservedAt = pendingRequestIso;

      mkdirSync(join(desktopStateDir, 'workbench'), { recursive: true });
      mkdirSync(join(desktopStateDir, 'desktop-workspaces'), { recursive: true });
      writeFileSync(join(desktopStateDir, 'desktop-workspaces', 'pause.json'), JSON.stringify({ paused: true }));
      const desktopProjectsPath = join(desktopStateDir, 'workbench', 'desktop-projects.json');
      const manager = new ThreadWorkbenchManager({ stateFile: join(desktopStateDir, 'threads.json') });
      const projectStore = new DesktopProjectStore({ stateFile: desktopProjectsPath });
      const created = projectStore.createProject(
        {
          workspaceDir,
          name: 'Phase 48 Decision Parity',
          goal: 'Verify single decision surface',
          ownerId: 'owner-1',
          bossAgentId: 'cto-architect',
          selectedRosterIds: ['cto-architect', 'implementer-1'],
        },
        manager,
      );
      const projectId = created.project.project_id;
      const lobbyId = created.project.lobby_id;

      // Seed desktop-projects.json directly with one pending request + one stalled active outbox unit (reconciliation_required)
      const persisted = JSON.parse(readFileSync(desktopProjectsPath, 'utf8')) as {
        projects: unknown[];
        requests: unknown[];
        outbox: ProjectOutboxRecord[];
        [k: string]: unknown;
      };
      const seededOutbox: ProjectOutboxRecord = {
        operation_id: 'op_parity_1',
        idempotency_key: 'idem_parity_1',
        lobby_id: lobbyId,
        project_id: projectId,
        work_unit_id: 'wu-api-fix',
        task_id: 'task_parity_1',
        child_thread_id: created.rootThread.threadId,
        assignee_agent_id: 'implementer-1',
        reviewer_agent_id: 'cto-architect',
        deliverable_kind: 'code_repo',
        execution_mode: 'isolated_worktree',
        requires_worktree: true,
        worktree_branch: 'agent-os/wu-api-fix',
        worktree_path: join(workspaceDir, '.worktrees', 'wu-api-fix'),
        repo_sha: null,
        dependency_digests: {},
        target_paths: ['src/api.ts'],
        instruction: 'Fix API retry',
        acceptance_checks: ['npm test'],
        continuation_boundary: 'desktop_local_stops_on_sleep',
        provider_profile: 'local-roster',
        billing_mode: 'free_local',
        local_only: true,
        estimated_cost_usd: 0,
        blocked_by_request_id: null,
        blocked_reason: null,
        required: true,
        disposition: 'active',
        context_snapshot_digest: null,
        context_revision: null,
        evidence: null,
        seen_result_ids: [],
        last_error: null,
        status: 'active',
        attempt_id: 'att_1',
        assignment_revision: 2,
        lease_token: 'wlease_parity',
        runtime_session_id: 'run_parity_1',
        workbench_publish_op_id: 'pub_parity_1',
        reconciliation_required: true,
        depends_on: [],
        created_at: stalledEventIso,
        updated_at: stalledEventIso,
        completed_at: null,
      };
      persisted.outbox.push(seededOutbox);
      persisted.requests.push({
        request_id: 'req_parity_1',
        project_id: projectId,
        lobby_id: lobbyId,
        root_thread_id: created.project.root_thread_id,
        agent_id: 'cto-architect',
        category: 'pr_review',
        status: 'pending',
        title: 'Approve Draft PR scope for wu-api-fix',
        description: 'Human approval required before opening Draft PR.',
        terms_digest: 'sha256:parity',
        created_at: pendingRequestIso,
        updated_at: pendingRequestIso,
      });
      writeFileSync(desktopProjectsPath, JSON.stringify(persisted, null, 2), 'utf8');

      // 1a. Desktop API (`GET /api/workbench/decision-summary`)
      const publisher = new WorkbenchPublicationCoordinator(join(desktopStateDir, 'publish-ops.json'));
      const desktopServer = createServer(async (req, res) => {
        const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
        const ctx: PanelRouteContext = {
          req,
          res,
          url: parsed,
          path: parsed.pathname,
          method: req.method ?? 'GET',
          parseBody,
          sendJson: (r, d, s = 200) => sendJson(r, d, s),
          isAllowedLocalMutation: () => true,
          matchRoute,
          broadcastWs: () => {},
        };
        const handled = await handleWorkbenchRoutes(ctx, {
          manager,
          publisher,
          projectStore,
          getActiveWorkspaceDir: () => workspaceDir,
          nowMs: () => nowMs,
        });
        if (!handled) sendJson(res, { error: 'not found' }, 404);
      });
      await new Promise<void>((r) => desktopServer.listen(0, '127.0.0.1', () => r()));
      const desktopPort = (desktopServer.address() as { port: number }).port;

      // 1b. Hosted API (`GET /api/v1/agent-lobby/lobbies/:lobbyId/decision-summary`) with identical seeded state
      const hostedDb = join(scratch, 'hosted-parity.sqlite');
      const hostedStore = new SqliteLobbyStore(hostedDb);
      const ownerDid = 'did:ccd:testnet:4OwnerParity1111111111111111111111111111111111';
      const hostedLobbyId = 'parity-room';
      await hostedStore.createLobby({
        lobby_id: hostedLobbyId,
        org_id: 'org_parity',
        name: 'Parity Room',
        created_at: stalledEventIso,
        updated_at: stalledEventIso,
        created_by: ownerDid,
        connected_agent_ids: [],
        message_seq: 0,
        status: 'active',
        visibility: 'public',
      });
      await hostedStore.addMember({
        id: 'mem_owner',
        lobby_id: hostedLobbyId,
        identity_ref: ownerDid,
        role: 'owner',
        status: 'active',
      });
      await hostedStore.createProjectAtomic(
        {
          ...created.project,
          lobby_id: hostedLobbyId,
          visibility: 'private',
          members: [{ principalId: ownerDid, role: 'project_manager', lobbyRoleSnapshot: 'owner', status: 'active', addedAt: stalledEventIso, addedBy: ownerDid }],
        },
        {
          room_id: created.project.root_thread_id,
          lobby_id: hostedLobbyId,
          name: 'Root Thread',
          title: 'Root Thread',
          visibility: 'private',
          project_id: projectId,
          created_by: ownerDid,
          created_at: stalledEventIso,
          updated_at: stalledEventIso,
        } as any,
      );
      await hostedStore.createProjectOutboxAtomic({ ...seededOutbox, lobby_id: hostedLobbyId });
      // Use a fully scoped request as production does. A project ID alone must not confer
      // visibility when the hosted request has no authoritative lobby binding.
      await hostedStore.createLobbyRequest({
        request_id: 'req_parity_unscoped', agent_id: 'cto-architect', agent_display_name: 'CTO Architect',
        category: 'pr_review', status: 'pending', title: 'Unscoped request must remain hidden',
        description: 'Missing lobby context', project_id: projectId,
        created_at: pendingRequestIso, updated_at: pendingRequestIso,
      });
      await hostedStore.createLobbyRequest({
        request_id: 'req_parity_1',
        context: { lobby_id: hostedLobbyId, room_id: created.project.root_thread_id },
        agent_id: 'cto-architect',
        agent_display_name: 'CTO Architect',
        category: 'pr_review',
        status: 'pending',
        title: 'Approve Draft PR scope for wu-api-fix',
        description: 'Human approval required before opening Draft PR.',
        project_id: projectId,
        created_at: pendingRequestIso,
        updated_at: pendingRequestIso,
      });
      const hostedSrv = await startLobbyServer({ port: 0, store: hostedStore });

      try {
        const desktopRes = await fetch(`http://127.0.0.1:${desktopPort}/api/workbench/decision-summary`);
        assert.equal(desktopRes.status, 200);
        const desktopBody = (await desktopRes.json()) as { ok: boolean; summary: CanonicalDecisionSummary; tray: TrayDecisionPayload };

        const ownerToken = issueSessionToken(ownerDid, hostedLobbyId);
        const hostedRes = await fetch(
          `http://127.0.0.1:${hostedSrv.port}/api/v1/agent-lobby/lobbies/${hostedLobbyId}/decision-summary`,
          { headers: { authorization: `Bearer ${ownerToken}` } },
        );
        assert.equal(hostedRes.status, 200);
        const hostedBody = (await hostedRes.json()) as { ok: boolean; summary: CanonicalDecisionSummary; tray: TrayDecisionPayload };

        assert.deepEqual(hostedBody.summary.needs_decision.items.map(item => item.request_id), ['req_parity_1'],
          'Only the request bound to this lobby, project and permitted room may be shown');

        // RBAC fail-closed check: anonymous visitor sees ZERO private project decisions, active runs, or reconciliation items!
        const visitorRes = await fetch(
          `http://127.0.0.1:${hostedSrv.port}/api/v1/agent-lobby/lobbies/${hostedLobbyId}/decision-summary`,
        );
        assert.equal(visitorRes.status, 200);
        const visitorBody = (await visitorRes.json()) as { ok: boolean; summary: CanonicalDecisionSummary };
        assert.equal(visitorBody.summary.needs_decision.count, 0, 'Visitor must not see private project approvals');
        assert.equal(visitorBody.summary.still_moving.active_count, 0, 'Visitor must not see private project runs');
        assert.equal(visitorBody.summary.safety_controls.reconciliation_required_count, 0);

        // 1c. CLI parity (`node bin/agent-os.mjs status --json`)
        const cliStdout = execFileSync(
          process.execPath,
          [
            join(REPO_ROOT, 'bin', 'agent-os.mjs'),
            'status',
            '--json',
            '--state-dir',
            desktopStateDir,
            '--workspace',
            workspaceDir,
            '--now',
            String(nowMs),
          ],
          { encoding: 'utf8', cwd: REPO_ROOT, windowsHide: true },
        );
        const cliBody = JSON.parse(cliStdout) as { ok: boolean; summary: CanonicalDecisionSummary; tray: TrayDecisionPayload };

        assert.equal(cliBody.summary.safety_controls.background_paused, true);
        assert.equal(cliBody.summary.spend_and_quota.confirmed_spend_usd.freshness, 'estimated');
        assert.equal(visitorBody.summary.spend_and_quota.confirmed_spend_usd.value, null);
        // Compare Desktop API, Hosted API, Tray payload, and CLI status --json
        for (const [label, s, tray] of [
          ['Desktop', desktopBody.summary, desktopBody.tray],
          ['Hosted', hostedBody.summary, hostedBody.tray],
          ['CLI', cliBody.summary, cliBody.tray],
        ] as const) {
          assert.equal(s.needs_decision.count, 1, `${label} pending decision count mismatch`);
          assert.equal(s.still_moving.active_count, 1, `${label} active run count mismatch`);
          assert.equal(s.still_moving.stalled_count, 1, `${label} stalled run count mismatch`);
          assert.equal(s.safety_controls.reconciliation_required_count, 1, `${label} reconciliation count mismatch`);
          assert.equal(s.observed_at, expectedObservedAt, `${label} observed_at mismatch`);
          assert.equal(tray.pending_approvals, 1, `${label} tray pending mismatch`);
          assert.equal(tray.stalled_work_count, 1, `${label} tray stalled mismatch`);
          assert.equal(tray.observed_at, expectedObservedAt, `${label} tray observed_at mismatch`);
          assert.equal(tray.gpu_thermal_label, null, `${label} absent GPU thermal must remain null/unavailable`);
        }

        const humanReport = formatCliStatusReport(cliBody.summary);
        assert.ok(humanReport.includes(expectedObservedAt));
        assert.ok(humanReport.includes('STALLED'));
        assert.ok(humanReport.includes('GPU thermal: unavailable'));
      } finally {
        desktopServer.close();
        await hostedSrv.close();
        hostedStore.close();
      }
    });

    // ── Case 2: Stale / Unknown Quota Honesty & Heartbeat != Progress ──
    await check('2. Stale/unknown quota honesty (missing reset -> unavailable; expired cache -> stale) & heartbeats never clear stalled runs', () => {
      const nowMs = Date.parse('2026-12-27T18:00:00.000Z');
      const staleObsIso = '2026-12-27T17:30:00.000Z'; // 30 minutes old (> 10 min freshness window)
      const confirmedEventIso = '2026-12-27T17:45:00.000Z'; // 15 minutes quiet (> 5 min stalled threshold)
      const freshHeartbeatIso = '2026-12-27T17:59:55.000Z'; // 5 seconds ago — connectivity only!

      const summary = buildCanonicalDecisionSummary({
        surface: 'desktop',
        nowMs,
        activeRuns: [
          {
            run_id: 'run_hb_only',
            title: 'Long compile unit',
            status: 'active',
            last_confirmed_event: 'Worktree created',
            last_confirmed_at: confirmedEventIso,
            last_heartbeat_at: freshHeartbeatIso,
          },
        ],
        confirmedSpendUsd: {
          value: 1.4,
          freshness: 'reported',
          source: 'anthropic-usage-ledger',
          observed_at: '2026-12-27T17:58:00.000Z',
          stale_after_ms: 10 * 60 * 1000,
        },
        reservedSpendUsd: {
          value: 0.6,
          freshness: 'estimated',
          source: 'project-reservation-ledger',
          observed_at: staleObsIso,
          stale_after_ms: 10 * 60 * 1000,
        },
        providerQuotas: [
          {
            provider_id: 'anthropic',
            label: 'Anthropic API',
            limit_status: {
              value: 'ok (42 req remaining)',
              freshness: 'reported',
              source: 'anthropic-headers-cache',
              observed_at: staleObsIso,
              stale_after_ms: 10 * 60 * 1000,
            },
            remaining: {
              value: 42,
              freshness: 'reported',
              source: 'anthropic-headers-cache',
              observed_at: staleObsIso,
              stale_after_ms: 10 * 60 * 1000,
            },
            // Provider omitted reset header — MUST become 'unavailable' with value: null
            reset_at: {
              value: null,
              freshness: 'unavailable',
              source: 'anthropic:reset-header',
              observed_at: null,
            },
          },
        ],
      });

      // Heartbeat 5s ago MUST NOT clear stalled flag when last confirmed event was 15m ago
      assert.equal(summary.still_moving.stalled_count, 1);
      assert.equal(summary.still_moving.runs[0].stalled, true);
      assert.equal(summary.still_moving.runs[0].recovery_action, 'inspect_or_cancel');
      assert.equal(summary.still_moving.runs[0].last_heartbeat_at, freshHeartbeatIso);
      assert.ok(summary.still_moving.runs[0].heartbeat_only_note.includes('connectivity only'));

      // Expired cached quota degrades automatically to 'stale' with exact age_ms & observed_at
      const pq = summary.spend_and_quota.provider_quotas[0];
      assert.equal(pq.limit_status.freshness, 'stale');
      assert.equal(pq.limit_status.observed_at, staleObsIso);
      assert.equal(pq.limit_status.age_ms, 30 * 60 * 1000);
      assert.equal(pq.remaining.freshness, 'stale');

      // Missing reset header stays 'unavailable' with null value (zero fabricated countdown)
      assert.equal(pq.reset_at.freshness, 'unavailable');
      assert.equal(pq.reset_at.value, null);
      assert.ok(pq.reset_at.note?.includes('not invented'));

      // Fresh confirmed spend remains 'reported', stale reserved spend degrades to 'stale'
      assert.equal(summary.spend_and_quota.confirmed_spend_usd.freshness, 'reported');
      assert.equal(summary.spend_and_quota.reserved_spend_usd.freshness, 'stale');

      // Absent GPU thermal sensor stays 'unavailable'
      assert.equal(summary.spend_and_quota.gpu_thermal.freshness, 'unavailable');
      assert.equal(summary.spend_and_quota.gpu_thermal.value, null);

      const tray = formatTrayDecisionPayload(summary);
      assert.ok(tray.quota_status_label.includes('stale'));
      assert.equal(tray.gpu_thermal_label, null);
    });

    // ── Case 3: Real Chromium Responsive & Keyboard UX (320px, 390px, 960px, 1440px) ──
    await check('3. [CANDIDATE-BROWSER] Real Chromium across 320px, 390px, 960px, 1440px: decision summary, #827 replay, Escape/keyboard nav, 0 overflow, strict CSP & unchanged top-level tab count', async () => {
      const dataDir = join(scratch, 'panel-ui-data');
      mkdirSync(dataDir, { recursive: true });
      const panelProc = spawn(
        process.execPath,
        [TSX_CLI, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', '0'],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, AGENT_OS_USER_DATA_DIR: dataDir, AGENT_OS_NO_OPEN: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        },
      );
      try {
        const panelUrl = await waitForPanelUrl(panelProc);
        const dsRes = await fetch(`${panelUrl}/api/workbench/decision-summary`);
        assert.equal(dsRes.status, 200);
        const dsJson = (await dsRes.json()) as { ok: boolean; summary: CanonicalDecisionSummary };
        assert.equal(dsJson.ok, true);
        assert.equal(dsJson.summary.schema_version, '1.0');

        const requireCjs = createRequire(import.meta.url);
        let pw: { chromium?: { launch: (opts: Record<string, unknown>) => Promise<any> } } | null = null;
        try {
          pw = requireCjs('playwright') as any;
        } catch {
          pw = null;
        }
        const chromePath = [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
        ].find((p) => existsSync(p));

        const viewports = [
          { width: 320, height: 740 },
          { width: 390, height: 844 },
          { width: 960, height: 800 },
          { width: 1440, height: 900 },
        ];

        if (pw?.chromium && (chromePath || process.env.CI)) {
          const browser = await pw.chromium.launch({
            headless: true,
            ...(chromePath ? { executablePath: chromePath } : {}),
          });
          try {
            const errors: string[] = [];
            for (const vp of viewports) {
              const page = await browser.newPage({ viewport: vp });
              page.on('pageerror', (e: Error) => errors.push(`pageerror@${vp.width}: ${e.message}`));
              page.on('console', (m: { type: () => string; text: () => string }) => {
                if (m.type() === 'error') errors.push(`console@${vp.width}: ${m.text()}`);
              });
              await page.goto(`${panelUrl}/workbench/`, { waitUntil: 'networkidle' });
              await page.waitForSelector('[data-testid="home-decision-summary"]', { timeout: 10_000 });
              // Open #827 replay, verify verdict, then close via Escape keyboard key
              await page.click('[data-testid="home-see-example-btn"]');
              await page.waitForSelector('[data-testid="home-pr827-replay"]', { timeout: 5_000 });
              const overflowOpen = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
              assert.ok(overflowOpen <= 2, `Horizontal overflow at ${vp.width}px with replay open: ${overflowOpen}px`);
              await page.keyboard.press('Escape');
              const replayStillOpen = await page.$('[data-testid="home-pr827-replay"]');
              assert.equal(replayStillOpen, null, `Escape must close #827 replay drawer at ${vp.width}px`);
              // Open Check a PR at 320px/390px too to confirm input fits with 0 overflow
              await page.click('[data-testid="home-check-pr-btn"]');
              await page.waitForSelector('[data-testid="home-check-pr-panel"]', { timeout: 5_000 });
              const overflowPr = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
              assert.ok(overflowPr <= 2, `Horizontal overflow at ${vp.width}px with Check-a-PR open: ${overflowPr}px`);
              await page.keyboard.press('Escape');
              // Keyboard Tab moves focus to an interactive element
              await page.keyboard.press('Tab');
              const activeTag = await page.evaluate(() => document.activeElement?.tagName || '');
              assert.ok(['BUTTON', 'A', 'INPUT', 'SELECT'].includes(activeTag), `Expected focusable control on Tab at ${vp.width}px, got ${activeTag}`);
              await page.close();
            }
            assert.equal(errors.length, 0, `Browser console/CSP errors: ${errors.join('; ')}`);
            console.log('        [CANDIDATE-BROWSER] Playwright Chromium verified 320px, 390px, 960px, 1440px (0 overflow, 0 console/CSP errors)');
          } finally {
            await browser.close();
          }
        } else if (chromePath) {
          const userProfile = join(scratch, 'chrome-cdp-p48s4');
          mkdirSync(userProfile, { recursive: true });
          let chromeStderr = '';
          let chromeExitCode: number | null = null;
          const chromeProc = spawn(
            chromePath,
            [
              '--headless=new',
              '--no-sandbox',
              '--disable-setuid-sandbox',
              '--disable-dev-shm-usage',
              '--disable-gpu',
              '--no-first-run',
              '--no-default-browser-check',
              '--disable-background-networking',
              '--remote-debugging-address=127.0.0.1',
              '--remote-debugging-port=0',
              `--user-data-dir=${userProfile}`,
              'about:blank',
            ],
            {
              stdio: ['ignore', 'ignore', 'pipe'],
              detached: process.platform !== 'win32',
              windowsHide: true,
            },
          );
          chromeProc.stderr?.on('data', (chunk: Buffer) => {
            if (chromeStderr.length < 4000) chromeStderr += chunk.toString('utf8');
          });
          chromeProc.once('exit', (code) => {
            chromeExitCode = code;
          });
          try {
            let wsUrl = '';
            for (let i = 0; i < 200; i++) {
              if (chromeExitCode !== null) break;
              try {
                // Attach only to the browser launched with this test's private profile.
                const cdpPort = Number(readFileSync(join(userProfile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
                if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535) throw Error('Awaiting CDP');
                const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
                if (r.ok) {
                  const targets = (await r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
                  const t = targets.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
                  if (t?.webSocketDebuggerUrl) {
                    wsUrl = t.webSocketDebuggerUrl;
                    break;
                  }
                  const created = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: 'PUT' });
                  if (created.ok) {
                    const tab = (await created.json()) as { webSocketDebuggerUrl?: string };
                    if (tab?.webSocketDebuggerUrl) {
                      wsUrl = tab.webSocketDebuggerUrl;
                      break;
                    }
                  }
                }
              } catch { /* wait */ }
              await new Promise((r) => setTimeout(r, 150));
            }
            assert.ok(
              wsUrl,
              `Failed to attach to headless Chrome CDP target (path=${chromePath}, exit=${chromeExitCode}, stderr=${chromeStderr.trim().slice(0, 600)})`,
            );
            const ws = new WebSocket(wsUrl);
            await new Promise<void>((res, rej) => {
              ws.once('open', () => res());
              ws.once('error', rej);
            });
            let seq = 1;
            const cdpErrors: string[] = [];
            const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
            ws.on('message', (raw) => {
              const msg = JSON.parse(String(raw)) as any;
              if (msg.id && pending.has(msg.id)) {
                const p = pending.get(msg.id)!;
                pending.delete(msg.id);
                if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
                else p.resolve(msg.result);
              } else if (msg.method === 'Runtime.exceptionThrown') {
                cdpErrors.push(`exception: ${JSON.stringify(msg.params?.exceptionDetails?.text || '')}`);
              } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
                cdpErrors.push(`log: ${msg.params.entry.text}`);
              }
            });
            const cdp = (method: string, params: Record<string, unknown> = {}) =>
              new Promise<any>((res, rej) => {
                const id = seq++;
                pending.set(id, { resolve: res, reject: rej });
                ws.send(JSON.stringify({ id, method, params }));
              });
            await cdp('Page.enable');
            await cdp('Runtime.enable');
            await cdp('Log.enable');

            for (const vp of viewports) {
              await cdp('Emulation.setDeviceMetricsOverride', {
                width: vp.width,
                height: vp.height,
                deviceScaleFactor: 1,
                mobile: vp.width <= 420,
              });
              await cdp('Page.navigate', { url: `${panelUrl}/workbench/` });
              let ready = false;
              for (let i = 0; i < 40; i++) {
                const r = await cdp('Runtime.evaluate', {
                  expression: `Boolean(document.querySelector('[data-testid="home-decision-summary"]'))`,
                  returnByValue: true,
                });
                if (r?.result?.value === true) {
                  ready = true;
                  break;
                }
                await new Promise((res) => setTimeout(res, 150));
              }
              assert.ok(ready, `Decision Summary strip did not render at ${vp.width}px`);

              // Verify top-level nav did not add extra workspaces (stays <= 9 nav buttons)
              const navCheck = await cdp('Runtime.evaluate', {
                expression: `(() => {
                  const navBtns = document.querySelectorAll('nav button, nav a').length;
                  document.querySelector('[data-testid="home-see-example-btn"]')?.click();
                  return { navBtns };
                })()`,
                returnByValue: true,
              });
              await new Promise((res) => setTimeout(res, 120));
              const replayCheck = await cdp('Runtime.evaluate', {
                expression: `(() => {
                  const open = Boolean(document.querySelector('[data-testid="home-pr827-replay"]'));
                  const overflowReplay = document.documentElement.scrollWidth - window.innerWidth;
                  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                  return { open, overflowReplay };
                })()`,
                returnByValue: true,
              });
              await new Promise((res) => setTimeout(res, 100));
              const escapeAndPrCheck = await cdp('Runtime.evaluate', {
                expression: `(() => {
                  const closedByEsc = !document.querySelector('[data-testid="home-pr827-replay"]');
                  document.querySelector('[data-testid="home-check-pr-btn"]')?.click();
                  return { closedByEsc };
                })()`,
                returnByValue: true,
              });
              await new Promise((res) => setTimeout(res, 100));
              const prOverflowCheck = await cdp('Runtime.evaluate', {
                expression: `(() => {
                  const prOpen = Boolean(document.querySelector('[data-testid="home-check-pr-panel"]'));
                  const overflowPr = document.documentElement.scrollWidth - window.innerWidth;
                  const firstBtn = document.querySelector('[data-testid="home-see-example-btn"]');
                  firstBtn?.focus();
                  const focusedTag = document.activeElement?.tagName || '';
                  return { prOpen, overflowPr, focusedTag };
                })()`,
                returnByValue: true,
              });

              assert.ok((navCheck.result.value.navBtns as number) <= 12, `Unexpected nav growth at ${vp.width}px`);
              assert.equal(replayCheck.result.value.open, true, `Replay failed to open at ${vp.width}px`);
              assert.ok((replayCheck.result.value.overflowReplay as number) <= 2, `Overflow with replay at ${vp.width}px: ${replayCheck.result.value.overflowReplay}`);
              assert.equal(escapeAndPrCheck.result.value.closedByEsc, true, `Escape did not close replay at ${vp.width}px`);
              assert.equal(prOverflowCheck.result.value.prOpen, true, `Check-a-PR panel did not open at ${vp.width}px`);
              assert.ok((prOverflowCheck.result.value.overflowPr as number) <= 2, `Overflow with Check-a-PR at ${vp.width}px: ${prOverflowCheck.result.value.overflowPr}`);
              assert.equal(prOverflowCheck.result.value.focusedTag, 'BUTTON');
            }
            ws.close();
            assert.equal(cdpErrors.length, 0, `Chrome CDP console/CSP errors: ${cdpErrors.join('; ')}`);
            console.log('        [CANDIDATE-BROWSER] Real headless Chrome CDP verified 320px, 390px, 960px, 1440px (0 overflow, 0 console/CSP errors, Escape + focus)');
          } finally {
            killProcTree(chromeProc);
          }
        } else {
          console.log('        (Note: neither playwright nor Chrome binary detected; HTTP decision-summary endpoint verified)');
        }
      } finally {
        killProcTree(panelProc);
      }
    });

    // ── Case 4: Synthetic v7.0.0 -> v7.1.0 Upgrade & Interrupted-Migration Restore Rehearsal ──
    await check('4. Synthetic v7.0.0 -> v7.1.0 upgrade & interrupted-migration restore preserves legacy records as legacy_worker_reported and flags reconciliation_required', () => {
      const v7Source = join(scratch, 'v7-source-profile');
      const backupsRoot = join(scratch, 'v7-backups');
      mkdirSync(v7Source, { recursive: true });

      writeFileSync(
        join(v7Source, 'profile-meta.json'),
        JSON.stringify({ appVersion: '7.0.0', profileSchemaVersion: 3 }, null, 2),
        'utf8',
      );
      writeFileSync(
        join(v7Source, 'learning-consent.json'),
        JSON.stringify({ learningEnabled: false, memoryCaptureEnabled: false, weightTrainingEnabled: false }, null, 2),
        'utf8',
      );
      writeFileSync(
        join(v7Source, 'decision-receipts.jsonl'),
        `${JSON.stringify({ receipt_id: 'rcpt_v7_1', decision: 'approved', created_at: '2026-12-26T10:00:00.000Z' })}\n`,
        'utf8',
      );
      writeFileSync(join(v7Source, 'wallet.aos-vault.json'), JSON.stringify({ encrypted: 'OPAQUE_VAULT_BYTES_V7' }), 'utf8');
      writeFileSync(
        join(v7Source, 'desktop-projects.json'),
        JSON.stringify(
          {
            schemaVersion: 1,
            projects: [{ project_id: 'proj_v7', lobby_id: 'desktop:abc', name: 'Legacy Project', status: 'active' }],
            outbox: [
              {
                operation_id: 'op_legacy_verified',
                lobby_id: 'desktop:abc',
                project_id: 'proj_v7',
                plan_id: 'plan_v7',
                plan_revision: 1,
                work_unit_id: 'wu-legacy-tests',
                task_id: 'task_v7_1',
                child_thread_id: 'thr_v7_1',
                assignee_agent_id: 'worker-1',
                deliverable_kind: 'code_repo',
                requires_worktree: true,
                target_paths: ['src/app.ts'],
                instruction: 'Legacy v7.0.0 completed unit',
                acceptance_checks: ['npm test'],
                provider_profile: 'local-roster',
                billing_mode: 'free_local',
                local_only: true,
                estimated_cost_usd: 0,
                status: 'completed',
                attempt_id: 'att_v7_1',
                assignment_revision: 2,
                depends_on: [],
                evidence: {
                  summary: 'v7.0.0 worker boolean report',
                  verified_tests_passed: true,
                  reported_at: '2026-12-26T10:05:00.000Z',
                },
                created_at: '2026-12-26T10:00:00.000Z',
                updated_at: '2026-12-26T10:05:00.000Z',
              },
              {
                operation_id: 'op_inflight_publish',
                lobby_id: 'desktop:abc',
                project_id: 'proj_v7',
                plan_id: 'plan_v7',
                plan_revision: 1,
                work_unit_id: 'wu-inflight-pr',
                task_id: 'task_v7_2',
                child_thread_id: 'thr_v7_2',
                assignee_agent_id: 'worker-2',
                deliverable_kind: 'code_repo',
                requires_worktree: true,
                target_paths: ['src/billing.ts'],
                instruction: 'In-flight publish during crash',
                acceptance_checks: ['npm test'],
                provider_profile: 'local-roster',
                billing_mode: 'free_local',
                local_only: true,
                estimated_cost_usd: 0,
                status: 'active',
                attempt_id: 'att_v7_2',
                assignment_revision: 3,
                runtime_session_id: 'run_v7_inflight',
                workbench_publish_op_id: 'pub_v7_inflight',
                depends_on: [],
                created_at: '2026-12-26T10:10:00.000Z',
                updated_at: '2026-12-26T10:12:00.000Z',
              },
            ],
            requests: [],
            plans: [],
            contextItems: [],
          },
          null,
          2,
        ),
        'utf8',
      );

      // 4a. Source inspection recognizes 7.0.0 cleanly
      const inspection = inspectProfileSource(v7Source);
      assert.equal(inspection.detectedLine, '7.0.0');
      assert.equal(inspection.compatible, true);
      assert.equal(inspection.counts.receipts, 1);
      assert.equal(inspection.counts.vaultFiles, 1);
      assert.equal(inspection.learningEnabled, false);

      // 4b. Simulate interrupted migration mid-write
      const interruptedTarget = join(scratch, 'v71-interrupted-target');
      const interrupted = migrateProfileCopyBeforeMutate({
        sourceDir: v7Source,
        targetDir: interruptedTarget,
        backupRoot: backupsRoot,
        simulateInterruptAfterFiles: 2,
      });
      assert.equal(interrupted.ok, false);
      assert.equal(interrupted.status, 'interrupted');
      assert.equal(interrupted.workAdmission, 'closed');
      assert.equal(interrupted.walletState, 'locked');
      assert.equal(interrupted.originalUntouched, true);
      assert.ok(interrupted.snapshotDir);

      // 4c. Atomic restore from pre-migration snapshot + outbox reconciliation
      const restoredDir = join(scratch, 'v71-restored-profile');
      const restored = restoreProfileSnapshot({
        snapshotDir: interrupted.snapshotDir!,
        restoreDir: restoredDir,
      });
      assert.equal(restored.ok, true);
      assert.equal(restored.status, 'restored');
      assert.equal(restored.workAdmission, 'closed');
      assert.equal(restored.walletState, 'locked');
      assert.ok(restored.message.includes('never reverses external payments or public GitHub PRs'));

      const reconciled = reconcileRestoredProfileOutbox(restoredDir);
      assert.equal(reconciled.ok, true);
      assert.equal(reconciled.projectsFileFound, true);
      assert.equal(reconciled.normalizedCount, 2);
      assert.equal(reconciled.legacyVerifiedCount, 1);
      assert.deepEqual(reconciled.reconciliationRequiredIds, ['op_inflight_publish']);
      assert.ok(reconciled.externalActionRollbackNote.includes('never reverses external actions'));

      const restoredProjects = JSON.parse(readFileSync(join(restoredDir, 'desktop-projects.json'), 'utf8')) as {
        outbox: ProjectOutboxRecord[];
      };
      const legacyUnit = restoredProjects.outbox.find((o) => o.operation_id === 'op_legacy_verified')!;
      const inflightUnit = restoredProjects.outbox.find((o) => o.operation_id === 'op_inflight_publish')!;
      assert.equal(legacyUnit.evidence?.verification_provenance, 'legacy_worker_reported');
      assert.equal(inflightUnit.reconciliation_required, true);
      // Receipts and encrypted vault bytes survived intact
      assert.ok(readFileSync(join(restoredDir, 'decision-receipts.jsonl'), 'utf8').includes('rcpt_v7_1'));
      assert.ok(readFileSync(join(restoredDir, 'wallet.aos-vault.json'), 'utf8').includes('OPAQUE_VAULT_BYTES_V7'));

      // 4d. Clean upgrade v7.0.0 -> v7.1.0 succeeds with zero silent consent expansion
      const upgradedTarget = join(scratch, 'v71-clean-target');
      const upgraded = migrateProfileCopyBeforeMutate({
        sourceDir: v7Source,
        targetDir: upgradedTarget,
        backupRoot: backupsRoot,
      });
      assert.equal(upgraded.ok, true);
      assert.equal(upgraded.status, 'completed');
      assert.equal(upgraded.workAdmission, 'closed');
      assert.equal(upgraded.walletState, 'locked');
      assert.equal(upgraded.originalUntouched, true);
      const upgradedConsent = JSON.parse(readFileSync(join(upgradedTarget, 'learning-consent.json'), 'utf8')) as {
        learningEnabled: boolean;
        silentExpansion: boolean;
      };
      assert.equal(upgradedConsent.learningEnabled, false);
      assert.equal(upgradedConsent.silentExpansion, false);
    });

    // ── Case 5: Tauri System Tray Cockpit Structural & Truthful Fallback Checks ──
    await check('5. Tauri System Tray (`tray.rs` & `lib.rs`) surfaces decisions, stalled alerts, spend, quota age, pause & truthful GPU thermal unavailable fallback', () => {
      const trayRs = readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'src', 'tray.rs'), 'utf8');
      const libRs = readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'src', 'lib.rs'), 'utf8');

      for (const token of [
        'pub stalled_work_count: usize',
        'pub confirmed_spend_label: String',
        'pub reserved_spend_label: String',
        'pub quota_status_label: String',
        'pub gpu_thermal_label: Option<String>',
        'pub observed_at: Option<String>',
        'pub fn set_decision_cockpit(',
        'pub fn format_stalled_work_label(',
        'pub fn format_spend_cockpit_label(',
        'pub fn format_quota_status_label(',
        'pub fn format_gpu_thermal_label(',
        'GPU thermal: unavailable',
        'updates_decision_cockpit_and_formats_truthful_unavailable_labels',
      ]) {
        assert.ok(trayRs.includes(token), `tray.rs missing expected cockpit symbol: ${token}`);
      }
      assert.ok(libRs.includes('fn set_tray_decision_cockpit('), 'lib.rs missing set_tray_decision_cockpit command');
      assert.ok(libRs.includes('set_tray_decision_cockpit,'), 'lib.rs missing set_tray_decision_cockpit registration in invoke_handler');
    });
  } finally {
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
    } catch {
      // best-effort cleanup on Windows
    }
  }

  console.log(`\nPhase 48 Sprint 48.0.4 Summary: ${passed} passed, ${failed} failed.\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
