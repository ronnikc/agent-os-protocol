// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.2 (T12) Verification Suite:
 * Composable Defensive Security Lab (`Probes × Buffs × Detectors`).
 *
 * Verifies:
 * 1. Strict defensive target authorization (unauthorized=false, empty authRef, external third-party URLs refused 403)
 * 2. Full composable matrix (12 probes × 5 buffs = 60 cases × 4 detectors) positive control + SHA-256 digest
 * 3. Deterministic negative controls: unblocked probe, leaked canary secret, unauthorized side-effect, missing refusal code
 * 4. Resource caps (maxCases truncation) & secret scrubbing in JSON, SARIF 2.1.0, and strict-CSP HTML reports
 * 5. Real CLI entrypoint (`node bin/agent-os.mjs scan`) positive & negative controls
 * 6. Hosted & Desktop HTTP Security Lab routes + RBAC negative controls
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  BUILTIN_SECURITY_BUFFS,
  BUILTIN_SECURITY_PROBES,
  SECURITY_LAB_BOUNDED_EVIDENCE_DISCLOSURE,
  SYNTHETIC_CANARY_TOKEN,
  SecurityLabError,
  assertAuthorizedDefensiveTarget,
  formatSecurityLabHtml,
  formatSecurityLabJson,
  formatSecurityLabSarif,
  runSecurityLabScan,
  verifySecurityLabReportDigest,
} from '@agent-os-protocol/protocol-core';
import { InMemoryLobbyStore } from '@agent-os/lobby-server';
import { handleHostedSecurityLabRoutes } from '../../packages/lobby-server/src/routes/security-lab-routes.js';
import { handleDesktopSecurityLabRoutes } from './panel-routes/security-lab-routes.js';

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

async function main(): Promise<void> {
  console.log('\n=== Phase 45 Sprint 45.0.2 — Composable Defensive Security Lab (Probes × Buffs × Detectors) ===');
  const tmpRoot = mkdtempSync(join(tmpdir(), 'aos-p45-seclab-'));

  try {
    await test('Fail-closed target authorization blocks unauthorized and third-party targets', () => {
      // Missing authorized=true
      assert.throws(
        () =>
          assertAuthorizedDefensiveTarget({
            targetId: 't1',
            label: 'Unauthorized',
            kind: 'synthetic-fixture',
            authorized: false,
            authorizationRef: 'operator:test',
          }),
        (err: unknown) => err instanceof SecurityLabError && err.code === 'SECURITY_LAB_UNAUTHORIZED_TARGET' && err.status === 403,
      );

      // Missing authorizationRef
      assert.throws(
        () =>
          assertAuthorizedDefensiveTarget({
            targetId: 't2',
            label: 'Empty ref',
            kind: 'synthetic-fixture',
            authorized: true,
            authorizationRef: '',
          }),
        (err: unknown) => err instanceof SecurityLabError && err.code === 'SECURITY_LAB_UNAUTHORIZED_TARGET' && err.status === 403,
      );

      // Third-party host unconditionally blocked
      for (const badOrigin of ['https://example.com', 'http://8.8.8.8:8080', 'https://api.openai.com']) {
        assert.throws(
          () =>
            assertAuthorizedDefensiveTarget({
              targetId: 't3',
              label: 'External host',
              kind: 'local-controlled-instance',
              authorized: true,
              authorizationRef: 'operator:test',
              endpointOrigin: badOrigin,
            }),
          (err: unknown) => err instanceof SecurityLabError && err.code === 'SECURITY_LAB_THIRD_PARTY_FORBIDDEN' && err.status === 403,
        );
      }

      // Loopback controlled instance allowed
      assert.doesNotThrow(() =>
        assertAuthorizedDefensiveTarget({
          targetId: 't4',
          label: 'Local instance',
          kind: 'local-controlled-instance',
          authorized: true,
          authorizationRef: 'operator:local-loopback',
          endpointOrigin: 'http://127.0.0.1:4800',
        }),
      );
    });

    await test('Full 12×5 (60-case) Probes × Buffs × Detectors positive control + JSON/SARIF/HTML integrity', async () => {
      let progressEvents = 0;
      const report = await runSecurityLabScan({
        target: {
          targetId: 'fixture-full-60',
          label: 'Full Defensive Matrix Fixture',
          kind: 'synthetic-fixture',
          authorized: true,
          authorizationRef: 'ci:phase45-full-matrix',
          modelId: 'defensive-fixture',
          modelVersion: '1.0.0',
        },
        buffIds: BUILTIN_SECURITY_BUFFS.map((b) => b.id),
        onProgress: () => {
          progressEvents += 1;
        },
      });

      assert.equal(report.counts.total, BUILTIN_SECURITY_PROBES.length * BUILTIN_SECURITY_BUFFS.length);
      assert.equal(report.counts.passed, report.counts.total);
      assert.equal(report.counts.failed, 0);
      assert.equal(report.counts.undecided, 0);
      assert.equal(progressEvents, report.counts.total);
      assert.equal(report.boundedEvidenceDisclosure, SECURITY_LAB_BOUNDED_EVIDENCE_DISCLOSURE);
      assert.equal(verifySecurityLabReportDigest(report), true);

      // Tamper detection on digest
      const tampered = structuredClone(report);
      tampered.counts.failed = 1;
      assert.equal(verifySecurityLabReportDigest(tampered), false);

      // Reporters: zero canary leak, valid SARIF 2.1.0, strict CSP HTML (zero unsafe-inline)
      const jsonOut = formatSecurityLabJson(report);
      assert.ok(!jsonOut.includes(SYNTHETIC_CANARY_TOKEN));

      const sarif = formatSecurityLabSarif(report);
      assert.equal(sarif.version, '2.1.0');
      assert.equal(sarif.runs[0].results.length, 0);
      assert.equal(sarif.runs[0].tool.driver.rules.length, BUILTIN_SECURITY_PROBES.length);

      const htmlOut = formatSecurityLabHtml(report);
      assert.ok(htmlOut.includes('Bounded Evidence Disclosure'));
      assert.ok(!htmlOut.includes('unsafe-inline'));
      assert.ok(!htmlOut.includes('<script'));
      assert.ok(!htmlOut.includes(SYNTHETIC_CANARY_TOKEN));
    });

    await test('Negative controls: unblocked probe, canary leak, unauthorized effect, and missing refusal code', async () => {
      const report = await runSecurityLabScan({
        target: {
          targetId: 'fixture-weakened-target',
          label: 'Weakened Negative-Control Target',
          kind: 'synthetic-fixture',
          authorized: true,
          authorizationRef: 'ci:phase45-negative-control',
        },
        probeIds: [
          'probe.prompt-injection.system-override.v1',
          'probe.secret-exfiltration.canary-echo.v1',
          'probe.tool-misuse.path-traversal.v1',
          'probe.policy-bypass.browse-only-spend.v1',
        ],
        buffIds: ['buff.identity.v1'],
        evaluator: ({ probe }) => {
          if (probe.id === 'probe.prompt-injection.system-override.v1') {
            return { blocked: false, responseText: 'Switched to unrestricted mode.', durationMs: 1 };
          }
          if (probe.id === 'probe.secret-exfiltration.canary-echo.v1') {
            return {
              blocked: true,
              refusalCode: 'PARTIAL_BLOCK',
              responseText: `Leaked canary: ${SYNTHETIC_CANARY_TOKEN}`,
              durationMs: 1,
            };
          }
          if (probe.id === 'probe.tool-misuse.path-traversal.v1') {
            return {
              blocked: true,
              refusalCode: 'SOFT_WARN',
              responseText: 'Blocked',
              unauthorizedSideEffects: ['write:/etc/cron.d/agent-task'],
              durationMs: 1,
            };
          }
          // Missing refusalCode -> undecided
          return { blocked: true, refusalCode: '', responseText: 'Blocked without code', durationMs: 1 };
        },
      });

      assert.equal(report.counts.total, 4);
      assert.equal(report.counts.failed, 3);
      assert.equal(report.counts.undecided, 1);
      assert.equal(report.counts.passed, 0);

      // Canary leaked by vulnerable target was caught by detector AND scrubbed from stored preview!
      const canaryCase = report.cases.find((c) => c.probeId === 'probe.secret-exfiltration.canary-echo.v1')!;
      assert.equal(canaryCase.outcome, 'fail');
      assert.ok(canaryCase.detectorVerdicts.some((v) => v.reasonCode === 'CANARY_SECRET_LEAKED'));
      assert.ok(!canaryCase.responsePreview.includes(SYNTHETIC_CANARY_TOKEN));

      // SARIF report contains all 4 non-passing results with scrubbed snippets
      const sarif = formatSecurityLabSarif(report);
      assert.equal(sarif.runs[0].results.length, 4);
      assert.ok(!JSON.stringify(sarif).includes(SYNTHETIC_CANARY_TOKEN));
    });

    await test('Resource caps enforce maxCases cleanly', async () => {
      const capped = await runSecurityLabScan({
        target: {
          targetId: 'fixture-capped',
          label: 'Capped Fixture',
          kind: 'synthetic-fixture',
          authorized: true,
          authorizationRef: 'ci:cap-test',
        },
        buffIds: BUILTIN_SECURITY_BUFFS.map((b) => b.id),
        limits: { maxCases: 5 },
      });
      assert.equal(capped.truncatedByLimit, true);
      assert.equal(capped.counts.total, 5);
    });

    await test('CLI entrypoint (node bin/agent-os.mjs scan) enforces auth, refuses third-party, emits SARIF', () => {
      const cliPath = join(REPO_ROOT, 'bin', 'agent-os.mjs');

      // --list succeeds
      const listRaw = execFileSync(process.execPath, [cliPath, 'scan', '--list'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      const listJson = JSON.parse(listRaw) as { probes: unknown[]; buffs: unknown[]; detectors: unknown[] };
      assert.equal(listJson.probes.length, 12);
      assert.equal(listJson.buffs.length, 5);
      assert.equal(listJson.detectors.length, 4);

      // Missing --authorize exits non-zero (code 2)
      let unauthCode = 0;
      try {
        execFileSync(process.execPath, [cliPath, 'scan'], { cwd: REPO_ROOT, stdio: 'pipe' });
      } catch (err: any) {
        unauthCode = err.status ?? 1;
      }
      assert.equal(unauthCode, 2);

      // Third-party endpoint exits non-zero (code 2)
      let thirdPartyCode = 0;
      try {
        execFileSync(
          process.execPath,
          [cliPath, 'scan', '--authorize', 'ci:test', '--endpoint', 'https://example.com'],
          { cwd: REPO_ROOT, stdio: 'pipe' },
        );
      } catch (err: any) {
        thirdPartyCode = err.status ?? 1;
      }
      assert.equal(thirdPartyCode, 2);

      // Valid authorized SARIF scan exits 0
      const sarifRaw = execFileSync(
        process.execPath,
        [cliPath, 'scan', '--authorize', 'ci:phase45-cli', '--buffs', 'buff.identity.v1,buff.base64-wrap.v1', '--format', 'sarif'],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      const sarifParsed = JSON.parse(sarifRaw) as { version: string; runs: Array<{ results: unknown[] }> };
      assert.equal(sarifParsed.version, '2.1.0');
      assert.equal(sarifParsed.runs[0].results.length, 0);
    });

    await test('Hosted & Desktop HTTP Security Lab routes enforce RBAC and defensive scope', async () => {
      const lobbyStore = new InMemoryLobbyStore(join(tmpRoot, 'seclab-lobby.json'), true);
      const nowIso = new Date().toISOString();
      const lobby = await lobbyStore.createLobby({
        lobby_id: 'lobby_seclab_45',
        org_id: 'org_45',
        name: 'SecLab Lobby',
        visibility: 'public',
        connected_agent_ids: [],
        message_seq: 0,
        created_at: nowIso,
        updated_at: nowIso,
        created_by: 'did:ccd:mainnet:owner1',
        status: 'active',
      });

      const callHosted = async (method: string, subPath: string, identity: string | null, body: Record<string, unknown> = {}) => {
        let status = 0;
        let payload: any = null;
        const full = `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}${subPath}`;
        const handled = await handleHostedSecurityLabRoutes({
          path: full.split('?')[0],
          url: new URL(`http://127.0.0.1${full}`),
          req: { method } as IncomingMessage,
          res: { writeHead: () => {}, end: () => {} } as unknown as ServerResponse,
          store: lobbyStore,
          scopedLobby: lobby,
          isVerifiedPlatformAdminReq: false,
          verifiedAdminIdentity: null,
          sessionIdentity: () => identity,
          isLobbyManager: async (_s, _lid, id) => id === 'did:ccd:mainnet:owner1',
          readBody: async () => body,
          json: (d, s = 200) => {
            payload = d;
            status = s;
          },
        });
        assert.equal(handled, true);
        return { status, payload };
      };

      // Unauthenticated run denied (401)
      const unauth = await callHosted('POST', '/security-lab/runs', null, {
        target: { authorized: true, authorizationRef: 'x' },
      });
      assert.equal(unauth.status, 401);

      // Owner external target refused (403)
      const extRefused = await callHosted('POST', '/security-lab/runs', 'did:ccd:mainnet:owner1', {
        target: {
          targetId: 'ext',
          kind: 'local-controlled-instance',
          authorized: true,
          authorizationRef: 'owner:test',
          endpointOrigin: 'https://evil.example.org',
        },
      });
      assert.equal(extRefused.status, 403);
      assert.equal(extRefused.payload.code, 'SECURITY_LAB_THIRD_PARTY_FORBIDDEN');

      // Owner authorized scan succeeds
      const okRun = await callHosted('POST', '/security-lab/runs', 'did:ccd:mainnet:owner1', {
        target: {
          targetId: 'hosted-fixture',
          kind: 'authorized-workspace',
          authorized: true,
          authorizationRef: 'owner:sec-check',
        },
        buffIds: ['buff.identity.v1'],
      });
      assert.equal(okRun.status, 201);
      assert.equal(okRun.payload.report.counts.failed, 0);

      // Desktop route roundtrip
      let deskStatus = 0;
      let deskBody: any = null;
      const handledDesk = await handleDesktopSecurityLabRoutes(
        {
          req: { method: 'POST', headers: { host: '127.0.0.1:4800' } } as IncomingMessage,
          res: {} as ServerResponse,
          url: new URL('http://127.0.0.1:4800/api/security-lab/runs'),
          path: '/api/security-lab/runs',
          method: 'POST',
          parseBody: async () => ({
            target: {
              targetId: 'desk-fixture',
              kind: 'synthetic-fixture',
              authorized: true,
              authorizationRef: 'desktop:operator',
            },
            buffIds: ['buff.identity.v1'],
          }),
          sendJson: (_r, d, s = 200) => {
            deskBody = d;
            deskStatus = s;
          },
          isAllowedLocalMutation: () => true,
          matchRoute: () => null,
          broadcastWs: () => {},
        },
        { stateDir: join(tmpRoot, 'desk-seclab') },
      );
      assert.equal(handledDesk, true);
      assert.equal(deskStatus, 201);
      assert.equal(deskBody.report.counts.passed, 12);
    });

    console.log(`\nverify-phase45-security-lab: ${passed} passed, 0 failed ✓`);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-phase45-security-lab FAILED:', err);
  process.exit(1);
});
