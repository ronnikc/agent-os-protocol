// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/** CI fixtures for E47-05. Coverage links do not certify a native or deployed run. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import * as ts from 'typescript';
import {
  inspectProfileSource, migrateProfileCopyBeforeMutate, restoreProfileSnapshot, snapshotProfileBeforeUpgrade,
} from '../../packages/relay/src/migration-reader.js';

async function rehearseUpgrade() {
  const root = mkdtempSync(join(tmpdir(), 'phase47-upgrade-'));
  try {
    const sourceDir = join(root, 'previous');
    const targetDir = join(root, 'candidate');
    const backupRoot = join(root, 'snapshots');
    const profile = { appVersion: '6.9.0', profileSchemaVersion: 3, workAdmission: 'open', walletLocked: false };
    const consent = {
      learningEnabled: true, memoryCaptureEnabled: false, weightTrainingEnabled: false,
      exclusions: ['private-work', 'receipts'], scope: { workspaceIds: ['alpha'], revoked: ['beta'] },
    };
    const orders = [{ status: 'submitted_uncertain' }, { status: 'paid_delivery_pending' }];
    const unchanged = {
      'workbench/workbench.json': { threads: [{ threadId: 'thread-1', projectDir: 'workspace-alpha' }] },
      'approvals.json': [{ request_id: 'review-1', status: 'pending' }],
      'grants.json': { grants: [{ id: 'device-1', status: 'revoked' }] },
      'decision-receipts.jsonl': { receiptId: 'receipt-1', decision: 'approved' },
      'orders.json': orders,
      'fixture.aos-vault.json': { encrypted: 'opaque fixture bytes only' },
    };
    mkdirSync(join(sourceDir, 'workbench'), { recursive: true });
    for (const [name, data] of Object.entries({ ...unchanged, 'profile-meta.json': profile, 'learning-consent.json': consent })) {
      writeFileSync(join(sourceDir, name), JSON.stringify(data) + '\n');
    }
    const source = inspectProfileSource(sourceDir);
    const nested = migrateProfileCopyBeforeMutate({ sourceDir, targetDir: join(sourceDir, 'inside'), backupRoot });
    assert.equal(nested.ok, false);
    assert.equal(inspectProfileSource(sourceDir).manifestSha256, source.manifestSha256);
    const attempt = migrateProfileCopyBeforeMutate({ sourceDir, targetDir, backupRoot, simulateInterruptAfterFiles: 2 });
    assert.equal(attempt.status, 'interrupted');
    assert.equal(attempt.workAdmission, 'closed');
    assert.equal(attempt.walletState, 'locked');
    assert.ok(attempt.snapshotDir && !existsSync(targetDir));
    assert.equal(migrateProfileCopyBeforeMutate({ sourceDir, targetDir, backupRoot }).status, 'interrupted');

    const restoreDir = join(root, 'restored');
    const restored = restoreProfileSnapshot({ snapshotDir: attempt.snapshotDir, restoreDir });
    assert.equal(restored.status, 'restored');
    assert.equal(restored.walletState, 'locked');
    assert.equal(restored.workAdmission, 'closed');
    assert.equal(inspectProfileSource(restoreDir).manifestSha256, source.manifestSha256);

    const retry = join(root, 'retry');
    const migrated = migrateProfileCopyBeforeMutate({ sourceDir: restoreDir, targetDir: retry, backupRoot });
    assert.equal(migrated.status, 'completed');
    assert.equal(migrated.workAdmission, 'closed');
    assert.equal(migrated.walletState, 'locked');
    assert.equal(migrated.newGrants, 'none');
    assert.deepEqual(migrated.verifiedCounts, source.counts);
    assert.equal(inspectProfileSource(sourceDir).manifestSha256, source.manifestSha256);
    for (const name of Object.keys(unchanged)) {
      assert.deepEqual(readFileSync(join(retry, name)), readFileSync(join(sourceDir, name)), name);
    }
    const client = await import(pathToFileURL(join(process.cwd(), 'apps/website/shared/orders-client.js')).href);
    for (const order of JSON.parse(readFileSync(join(retry, 'orders.json'), 'utf8'))) {
      assert.equal(client.deriveOrthogonalOrderState(order).canOfferPayAgain, false);
    }
    // A30 also has real route checks in verify-phase38-orders-recovery. Here a
    // deterministic transport exercises the buyer UI state after an upgrade.
    const statuses = [202, 404, 200];
    const recovery = client.createSharedOrderRecoveryClient({
      lobbyOrigin: 'https://fixture.invalid',
      fetchImpl: async (_url: string, init: RequestInit) => {
        assert.equal(init.method, 'GET');
        const status = statuses.shift();
        assert.ok(status);
        const role = new Headers(init.headers).get('x-agent-os-caller-role');
        assert.equal(role, status === 404 ? 'sponsor' : 'buyer');
        return new Response(status === 200 ? 'original result' : '{}', { status });
      },
    });
    const artifactId = 'fixture-order';
    const held = await recovery.recoverBuyerArtifact({ artifactId });
    assert.equal(held.code, 'DELIVERY_DELAYED_HOLD', 'A30: retain the original payment');
    assert.equal(held.canOfferPayAgain, false);
    const denied = await recovery.recoverBuyerArtifact({ artifactId, callerRole: 'sponsor' });
    assert.equal(denied.code, 'BUYER_ONLY_ACCESS_DENIED');
    assert.equal(denied.bytes, undefined);
    const delivered = await recovery.recoverBuyerArtifact({ artifactId });
    assert.equal(Buffer.from(delivered.bytes).toString(), 'original result');
    assert.equal(delivered.recoveryChargeDisplay, '0 CCD');
    assert.equal(delivered.providerRerun, false);
    const result = JSON.parse(readFileSync(join(retry, 'learning-consent.json'), 'utf8'));
    for (const [field, value] of Object.entries(consent)) assert.deepEqual(result[field], value, 'Lost consent field ' + field);
    const meta = JSON.parse(readFileSync(join(retry, 'profile-meta.json'), 'utf8'));
    assert.equal(meta.appVersion, profile.appVersion);
    assert.equal(meta.migratedFromLine, profile.appVersion);
    assert.equal(meta.workAdmission, 'closed');
    assert.equal(meta.walletLocked, true);

    const first = snapshotProfileBeforeUpgrade(sourceDir, backupRoot, 'same-timestamp');
    writeFileSync(join(sourceDir, 'profile-meta.json'), JSON.stringify({ ...profile, profileSchemaVersion: 99 }));
    const next = snapshotProfileBeforeUpgrade(sourceDir, backupRoot, 'same-timestamp');
    assert.notEqual(first.snapshotDir, next.snapshotDir);
    const backup = join(root, 'old-copy');
    assert.ok(restoreProfileSnapshot({ snapshotDir: first.snapshotDir, restoreDir: backup }).ok);
    assert.equal(inspectProfileSource(backup).manifestSha256, source.manifestSha256);
    assert.equal(migrateProfileCopyBeforeMutate({ sourceDir, targetDir: join(root, 'future'), backupRoot }).status, 'refused_downgrade');
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

// These registers are single-line CSV records. Validate the shape before reading
// any status so a stray comma cannot move a browser result into native evidence.
function register(path: string, width: number) {
  const rows = new Map<string, string[]>();
  for (const line of readFileSync(path, 'utf8').replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/)) {
    const fields: string[] = [];
    let quoted = false;
    let value = '';
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"' && quoted && line[i + 1] === '"') { value += '"'; i++; }
      else if (ch === '"') quoted = !quoted;
      else if (ch === ',' && !quoted) { fields.push(value); value = ''; }
      else value += ch;
    }
    fields.push(value);
    const id = fields[0];
    assert.ok(id && !quoted && !rows.has(id), path + ' duplicate ID or malformed quotes ' + id);
    assert.equal(fields.length, width, path + ' shifted columns for ' + id);
    rows.set(id, fields);
  }
  assert.ok(rows.delete('ID'), path + ' missing ID header');
  return rows;
}

// Look for assertion labels, including compact ranges like C10–C13.
// Comments, section headings and console output alone cannot satisfy this gate.
function assertionLabels(file: string) {
  const tree = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const labels = new Set<string>();
  function collect(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.getText(tree).startsWith('assert.')) {
      for (const arg of node.arguments) {
        const label = ts.isStringLiteralLike(arg) ? arg.text : ts.isTemplateExpression(arg) ? arg.head.text : '';
        if (!label) continue;
        for (const [, prefix, first, last] of label.matchAll(/\b([ABCX])(\d{2})(?:[–-]\1(\d{2}))?\b/g)) {
          for (let i = Number(first); i <= Number(last ?? first); i++) labels.add(prefix + String(i).padStart(2, '0'));
        }
      }
    }
    ts.forEachChild(node, collect);
  }
  collect(tree);
  return labels;
}

function checkCoverage() {
  const workflow = parse(readFileSync('.github/workflows/verify.yml', 'utf8')) as {
    on: Record<string, unknown>;
    jobs: { verify: { strategy: { matrix: { os: string[] } }; steps: { run?: string; if?: string }[] } };
  };
  assert.ok('pull_request' in workflow.on);
  const job = workflow.jobs.verify;
  for (const os of ['ubuntu-latest', 'windows-latest']) assert.ok(job.strategy.matrix.os.includes(os));
  assert.ok(job.steps.some(s => s.run === 'npm run verify-all' && !s.if));
  const scripts: Record<string, string> = JSON.parse(readFileSync('package.json', 'utf8')).scripts;
  const reached = new Set<string>();
  function visit(name: string) {
    if (reached.has(name)) return;
    reached.add(name);
    for (const step of scripts[name].split(/\s*&&\s*/)) {
      const child = /^npm run ([\w-]+)$/.exec(step)?.[1];
      if (child) visit(child);
    }
  }
  visit('verify-all');
  function suite(name: string) {
    const script = 'verify-' + name;
    assert.ok(reached.has(script), 'Unreachable from verify-all: ' + script);
    const file = 'agent-os/scripts/' + script + '.ts';
    assert.equal(scripts[script], 'tsx ' + file);
    assert.ok(existsSync(file), file);
    return file;
  }

  const majorGate = readFileSync(suite('phase62'), 'utf8');
  for (const name of ['dual-domain-proof', 'matched-trials-and-restore', 'proof-pack-v3-cdp']) {
    const file = 'agent-os/scripts/verify-phase62-' + name + '.ts';
    assert.ok(majorGate.includes(file) && existsSync(file), 'Missing Phase 62 regression suite: ' + file);
  }

  const fleetGate = readFileSync(suite('phase61'), 'utf8');
  for (const name of ['delivery-v1-1', 'fairness-and-migration', 'fleet-and-cdp']) {
    const file = 'agent-os/scripts/verify-phase61-' + name + '.ts';
    assert.ok(fleetGate.includes(file) && existsSync(file), 'Missing Phase 61 regression suite: ' + file);
  }

  const compositorGate = readFileSync(suite('phase60'), 'utf8');
  for (const name of ['serve-local', 'tiered-router', 'compositor-ui']) {
    const file = 'agent-os/scripts/verify-phase60-' + name + '.ts';
    assert.ok(compositorGate.includes(file) && existsSync(file), 'Missing Phase 60 regression suite: ' + file);
  }

  // Phase 59 E59-06 carries the previous three releases forward on both platforms.
  for (const name of ['phase56', 'phase57', 'phase58']) suite(name);
  const swarmGate = readFileSync(suite('phase59'), 'utf8');
  for (const name of ['swarm-message-bus', 'swarm-protocols', 'protocol-ui']) {
    const file = 'agent-os/scripts/verify-phase59-' + name + '.ts';
    assert.ok(swarmGate.includes(file) && existsSync(file), 'Missing Phase 59 regression suite: ' + file);
  }

  const baseline = register('docs/phase-42/evidence-template.csv', 22);
  const candidate = register('docs/phase-42/candidate-evidence-116.csv', 22);
  const phase42 = [
    'reconciliation', 'wallet-and-launch', 'commerce-and-orders', 'hosted-rbac-and-rooms',
    'hosted-collab-and-offline', 'desktop-workspace-and-learning', 'services-and-contracts',
    'native-wallet-and-controls', 'connected-journeys',
  ].map(name => suite('phase42-' + name));
  const labels = phase42.map(assertionLabels);
  const added = assertionLabels(suite('phase47-carry-forward'));
  assert.equal(candidate.size, 116);
  assert.equal(baseline.size, 116);
  for (const [prefix, count] of Object.entries({ A: 36, B: 25, C: 43, X: 12 })) {
    for (let n = 1; n <= count; n++) {
      const id = prefix + String(n).padStart(2, '0');
      const row = candidate.get(id);
      const original = baseline.get(id);
      assert.ok(original && row, 'Lost Phase 42 ID ' + id);
      assert.equal(row[2], original[2], id);
      assert.match(row[2], /^42\.0\.[1-8]$/, id);
      const sprint = Number(row[2].slice(-1));
      // B17's named assertion is in X07. A30 is exercised in the upgrade fixture.
      const owner = id === 'A30' ? added : labels[id === 'B17' ? 8 : sprint];
      assert.ok(owner.has(id), 'Missing assertion for ' + id);
    }
  }
  // A30 is covered by the earlier real route suite. B17 is paired with X07.
  suite('phase38-orders-recovery');
  const matrix = register('docs/phase-43/traceability-matrix.csv', 10);
  const ledger = register('docs/phase-43/evidence-register.csv', 11);
  assert.equal(matrix.size, 20);
  const tracks = [
    ['43', 'threads-and-boss', 'hosted-threads-ui', 'desktop-threads', 'perf-and-compat'],
    ['43', 'hosted-threads-ui'], ['43', 'plan-gantt-loop'], ['43', 'files-memory-skills'], ['43', 'files-memory-skills'],
    ['44', 'providers'], ['44', 'providers'], ['44', 'instant-sandbox'], ['44', 'dropin-govern'], ['44', 'adaptive-delivery'],
    ['45', 'self-organizing-swarm'], ['45', 'security-lab'], ['45', 'forge-and-receipts'], ['45', 'agent-sre'],
    ['46', 'snapshot-pool'], ['46', 'shootout-arena'], ['46', 'grpo-gym'], ['46', 'harness-migration'],
    ['47', 'projects-ux-and-perf', 'carry-forward'],
    ['47', 'projects-domain', 'projects-orchestration', 'projects-context-and-forge', 'projects-ux-and-perf'],
  ];
  tracks.forEach(([phase, ...names], index) => {
    const id = 'T' + String(index + 1).padStart(2, '0');
    const row = matrix.get(id);
    assert.ok(row && row[7] && row[8], 'Missing success or recovery path ' + id);
    assert.equal(row[2], phase, id);
    for (const name of names) suite('phase' + phase + '-' + name);
    const evidence = id === 'T20' ? ['E47-00A', 'E47-00B', 'E47-00C'] :
      row[3].split(',').map(s => s.startsWith('E') ? s : 'E' + phase + '-' + s.split('.')[2].padStart(2, '0'));
    for (const ref of evidence) {
      const entry = ledger.get(ref);
      assert.ok(entry && entry.slice(4, 10).every(cell => cell.trim()), 'Incomplete evidence classes for ' + ref);
      assert.equal(entry[1], row[1], ref);
    }
  });
  for (const name of ['release-workflows', 'phase41-trust-evidence', 'launch']) suite(name);
  console.log('E47-05 traceability verified for 116 Phase 42 IDs and T01–T20 in the PR verification graph.');
}

await rehearseUpgrade();
console.log('E47-05 synthetic v6.9.0 interrupted profile upgrade, restore and retry passed.');
checkCoverage();
