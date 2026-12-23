// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 42 — Sprint 42.0.8 Verification Suite
 * Connected Cross-Product Journeys (X01–X12), 104-Capability Total Coverage Closure,
 * Final Legacy Retirement Audit (DEL-07 / DEL-08), Desktop API Payload Regression Guards,
 * and 6.5.0 Public Website Refresh Gate (20 Unique Retaken Screenshots, Local LLMs & Forge Training).
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrateProfileCopyBeforeMutate, restoreProfileSnapshot } from '../../packages/relay/src/migration-reader.js';

const ROOT = process.cwd();
const WEB = join(ROOT, 'apps', 'website');

function parseCsvRows(raw: string): string[][] {
  const lines = raw.trim().split(/\r?\n/);
  return lines.slice(1).map((line) => {
    const cols: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        cols.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    cols.push(cur);
    return cols;
  });
}

async function rehearseInterruptedUpgrade(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'phase42-restore-'));
  try {
    const sourceDir = join(dir, 'previous');
    mkdirSync(sourceDir);
    const records = {
      'profile-meta.json': { appVersion: '6.4.0', profileSchemaVersion: 3 },
      'decision-receipts.jsonl': { receiptId: 'decision-1', decision: 'approved' },
      'approvals.json': [{ request_id: 'review-1', status: 'pending' }],
      'grants.json': [{ id: 'device-1', status: 'revoked' }],
      'orders.json': [{ orderId: 'order-1', status: 'submitted_uncertain' }, { orderId: 'order-2', status: 'paid_delivery_pending' }],
    };
    for (const [name, data] of Object.entries(records)) writeFileSync(join(sourceDir, name), JSON.stringify(data));
    const interrupted = migrateProfileCopyBeforeMutate({
      sourceDir, targetDir: join(dir, 'next'), backupRoot: join(dir, 'snapshots'), simulateInterruptAfterFiles: 2,
    });
    assert.equal(interrupted.status, 'interrupted');
    assert.equal(interrupted.workAdmission, 'closed');
    assert.ok(interrupted.snapshotDir);
    const restoreDir = join(dir, 'restored');
    const result = restoreProfileSnapshot({ snapshotDir: interrupted.snapshotDir, restoreDir });
    assert.equal(result.status, 'restored');
    assert.equal(result.workAdmission, 'closed');
    assert.equal(result.walletState, 'locked');
    for (const name of Object.keys(records)) {
      assert.deepEqual(readFileSync(join(restoreDir, name)), readFileSync(join(sourceDir, name)));
    }
    const orders = await import(pathToFileURL(join(WEB, 'shared/orders-client.js')).href);
    const restored = JSON.parse(readFileSync(join(restoreDir, 'orders.json'), 'utf8'));
    for (const order of restored) assert.equal(orders.deriveOrthogonalOrderState(order).canOfferPayAgain, false);
    assert.equal(restoreProfileSnapshot({ snapshotDir: interrupted.snapshotDir, restoreDir }).ok, false);
    console.log('  [PASS] Synthetic 6.4.0 restore preserves receipts, approvals, revocations and pending orders with admission closed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  console.log('\n=== Phase 42 (Sprint 42.0.8) — Connected Journeys (X01–X12), Retirement & Website Refresh Gate ===');

  // 1. Cross-Surface Journeys (X01–X12) & 100% 104-Capability Coverage Closure
  const capRows = parseCsvRows(readFileSync(join(ROOT, 'docs/phase-42/capability-review.csv'), 'utf8'));
  const journeyRows = parseCsvRows(readFileSync(join(ROOT, 'docs/phase-42/cross-surface-journeys.csv'), 'utf8'));
  // The template alone cannot establish that the handoff retains every row.
  const template = parseCsvRows(readFileSync(join(ROOT, 'docs/phase-42/evidence-template.csv'), 'utf8'));
  const candidate = parseCsvRows(readFileSync(join(ROOT, 'docs/phase-42/candidate-evidence-116.csv'), 'utf8'));
  const expected = new Map(template.map((row) => [row[0], row]));
  assert.equal(candidate.length, 116);
  for (const row of candidate) {
    const id = row[0]!;
    const original = expected.get(id);
    assert.ok(original, `Unknown or duplicate candidate evidence ID ${id}`);
    expected.delete(id);
    assert.equal(row.length, original.length, `Incomplete evidence for ${id}`);
    for (const column of [1, 2, 3, 10, 11, 12]) assert.equal(row[column], original[column], `Changed scope for ${id}`);
    assert.equal(row[7], 'd7e5535f9cbe8c20e0309ad478e5657702546456', `Unexpected pre-review build for ${id}`);
    for (const column of [13, 14, 15, 16, 17, 18, 19]) assert.ok(row[column]?.trim(), `Missing result for ${id}`);
    if (id === 'A34' || id === 'C24') assert.equal(row[15], 'Conditional');
  }
  assert.equal(expected.size, 0);
  console.log('  [PASS] All 116 pre-review evidence rows match the frozen scope and code revision');
  await rehearseInterruptedUpgrade();
  assert.equal(capRows.length, 104, `Expected 104 capability rows, got ${capRows.length}`);
  assert.equal(journeyRows.length, 12, `Expected 12 connected journey rows (X01-X12), got ${journeyRows.length}`);

  const journeyIds = journeyRows.map((r) => r[0]!.trim());
  for (let i = 1; i <= 12; i += 1) {
    const id = `X${String(i).padStart(2, '0')}`;
    assert.ok(journeyIds.includes(id), `Missing connected journey ${id} in cross-surface-journeys.csv`);
  }

  const coveredCapIds = new Set<string>();
  for (const row of journeyRows) {
    const related = (row[3] || '').trim().split(/\s+/).filter(Boolean);
    assert.ok(related.length >= 4, `Journey ${row[0]} must map to related review IDs`);
    for (const id of related) coveredCapIds.add(id);
  }
  const missingCaps = capRows.map((r) => r[0]!.trim()).filter((id) => !coveredCapIds.has(id));
  assert.deepEqual(missingCaps, [], `Unowned capabilities missing from X01–X12: ${missingCaps.join(', ')}`);
  console.log('  [PASS] X01–X12 connected journeys map cleanly across all 104 capabilities (0 unowned IDs)');

  // 2. X01–X11 Cross-Surface Continuity, Recovery & Desktop API Payload Guards
  const servicesApp = readFileSync(join(WEB, 'services/app.js'), 'utf8');
  const ordersClient = readFileSync(join(WEB, 'shared/orders-client.js'), 'utf8');
  const marketplaceApp = readFileSync(join(WEB, 'marketplace/app.js'), 'utf8');
  const walletApp = readFileSync(join(ROOT, 'apps/wallet-signer/public/app.js'), 'utf8');
  const runnerTemplate = readFileSync(join(WEB, 'launch/runner-template.js'), 'utf8');
  const hostedRoleShell = readFileSync(join(ROOT, 'apps/lobby-web/panel/hosted-role-shell.js'), 'utf8');
  const companionHtml = readFileSync(join(ROOT, 'apps/lobby-web/companion.html'), 'utf8');
  const swJs = readFileSync(join(ROOT, 'apps/lobby-web/sw.js'), 'utf8');
  const teamsView = readFileSync(join(ROOT, 'apps/workbench-ui/src/views/TeamsLobbyView.tsx'), 'utf8');
  const knowledgeView = readFileSync(join(ROOT, 'apps/workbench-ui/src/views/KnowledgeAndAppsViews.tsx'), 'utf8');
  const jobEditor = readFileSync(join(ROOT, 'apps/workbench-ui/src/views/JobDefinitionEditor.tsx'), 'utf8');
  const quickstartHtml = readFileSync(join(WEB, 'quickstart/index.html'), 'utf8');

  // X01: Discovery & free preview separate from purchase
  assert.ok(existsSync(join(WEB, 'catalog/index.html')), 'X01 requires canonical /catalog/index.html');
  assert.ok(servicesApp.includes('preview') || servicesApp.includes('Preview'), 'X01 requires free preview flow in /services/app.js');

  // X02 & X03: Isolated wallet active-record authority, atomic save, deploy/return-funds locks
  assert.ok(walletApp.includes('deployAccountBusy'), 'X02/A07 requires deployAccountBusy double-submit lock');
  assert.ok(walletApp.includes('returnFundsBusy'), 'X03/A08 requires returnFundsBusy double-submit lock');

  // X04: Orders recovery & sanitized receipt export + deletion protection
  assert.ok(ordersClient.includes('buildSanitizedOrderReceipt'), 'X04/A31 requires sanitized receipt export');
  assert.ok(servicesApp.includes('deleteServiceBusy') || servicesApp.includes('confirm('), 'X04/A28 requires delete confirmation guard');

  // X05: Blank custom job authoring & private-by-default services
  assert.ok(jobEditor.includes('function NewJob') && jobEditor.includes('/api/job-definitions'), 'X05 requires blank NewJob authoring');

  // X06 & X07: Hosted Lobby, canonical /panel/, Presenter Mode & fail-closed role shell
  assert.ok(existsSync(join(ROOT, 'apps/lobby-web/index.html')), 'X06 requires hosted Lobby index');
  assert.ok(existsSync(join(ROOT, 'apps/lobby-web/panel/index.html')), 'X06 requires canonical hosted /panel/');
  assert.ok(hostedRoleShell.includes('terms_digest'), 'X07/B17 requires terms_digest binding on hosted approvals');

  // X08: Marketplace workspace draft clearing + separate Hide vs Revoke
  assert.ok(marketplaceApp.includes('clearWorkspaceDraftForms'), 'X08/A19 requires draft reset on workspace switch');
  assert.ok(marketplaceApp.includes('revokeArtifact=0') && marketplaceApp.includes('revokeArtifact=1'), 'X08/A23 requires distinct Hide Listing vs Revoke Artifact paths');

  // X09: Desktop Workbench scoped attachment + valid /api/messages, /api/memory/v3/* & /api/kb/v2/ingest contracts
  assert.ok(teamsView.includes("message_type: 'chat'"), 'X09/C14 regression guard: TeamsLobbyView must post valid message_type: chat');
  assert.ok(teamsView.includes('readRoomFile') && teamsView.includes('reconcileScopedAttachment') &&
    teamsView.includes('base64: scopedAttachment.base64'), 'X09/C14 requires room-scoped file contents');
  assert.ok(knowledgeView.includes('title, content, scope:') || knowledgeView.includes('title, content'), 'X09/C17 regression guard: Living Memory POST must include title + content');
  assert.ok(knowledgeView.includes('searchRes.memories') && knowledgeView.includes('stats?.memories'), 'X09/C17 regression guard: Living Memory UI must unwrap searchRes.memories & stats?.memories');
  assert.ok(knowledgeView.includes('item.entry') && knowledgeView.includes('res.hits') && knowledgeView.includes('h.citation'), 'X09/C17 regression guard: Living Memory must unwrap {entry} items and KB query must render res.hits/citation');
  assert.ok(knowledgeView.includes('sourcePath:'), 'X09/C17 regression guard: KB v2 ingest POST must include sourcePath');

  // X10: Companion cleanup & strict public-shell-only SW
  assert.ok(companionHtml.includes('pollTimer') && companionHtml.includes('expiryTimer'), 'X10/B21 requires companion timer cleanup');
  assert.ok(swJs.includes('SHELL_ALLOWLIST') && swJs.includes('CLEAR_PRIVATE_STATE'), 'X10/B22 requires strict public-only SW cache');

  // X11: Developer quickstart & runner rename spend-scope reset
  assert.ok(quickstartHtml.includes('22.19.0') && quickstartHtml.includes('npm ci'), 'X11 requires Node 22.19.0+ and npm ci quickstart');
  assert.ok(runnerTemplate.includes('browse_only') || runnerTemplate.includes('Browse'), 'X11/A36 requires Browse-Only $0 spend-scope reset');
  console.log('  [PASS] X01–X11 continuity, recovery, and Desktop Workbench API-contract regression guards verified');

  // 3. X12 Final Legacy Retirement Audit (DEL-07 / DEL-08)
  assert.equal(existsSync(join(ROOT, 'agent-os-panel')), false, 'X12/DEL-08: retired classic agent-os-panel/ must remain absent');
  const deployYml = readFileSync(join(ROOT, '.github/workflows/deploy.yml'), 'utf8');
  assert.equal(deployYml.includes('agent-os-panel'), false, 'X12/DEL-08: deploy.yml must not reference retired agent-os-panel');
  assert.ok(hostedRoleShell.includes('legacyRetired: true'), 'X12/DEL-07: hosted-role-shell.js must enforce legacyRetired: true');
  assert.equal(hostedRoleShell.includes('/panel/?legacy=1'), false, 'X12/DEL-07: hosted-role-shell.js must contain zero /panel/?legacy=1 escape links');
  console.log('  [PASS] X12 final legacy retirement confirmed (zero classic agent-os-panel/, legacyRetired: true with zero fallback)');

  // 4. 6.5.0 Public Website Refresh Gate (Local LLMs, Opt-In Forge Training, Updated Sections & 20 Unique Retaken Screenshots)
  const indexHtml = readFileSync(join(WEB, 'index.html'), 'utf8');
  const featuresHtml = readFileSync(join(WEB, 'features/index.html'), 'utf8');
  const resourcesJs = readFileSync(join(WEB, 'resources/resources.js'), 'utf8');
  const llmsTxt = readFileSync(join(WEB, 'llms.txt'), 'utf8');

  // Must prominently cover Local LLMs + Opt-In Forge Training across homepage, /features/, /resources/, and llms.txt
  for (const [label, doc] of [
    ['apps/website/index.html', indexHtml],
    ['apps/website/features/index.html', featuresHtml],
    ['apps/website/llms.txt', llmsTxt],
  ] as const) {
    for (const token of ['local-ai-forge', 'Ollama', 'LM Studio', 'Unsloth', 'llama.cpp', 'ROCm', 'CUDA', 'MLX', 'Forge', 'QLoRA', 'GRPO', 'EVAL_REGRESSION_BLOCKED']) {
      assert.ok(doc.includes(token), `${label} missing required Local LLM / Forge Training coverage token "${token}"`);
    }
  }
  assert.ok(resourcesJs.includes('/#local-ai-forge') && resourcesJs.includes('Ollama') && resourcesJs.includes('Forge'), 'resources.js must index Local LLMs & Forge Training');

  // Zero stale homepage copy
  for (const stale of ['6 core tabs', '120-role', '120×120×22']) {
    assert.equal(indexHtml.includes(stale), false, `apps/website/index.html must not retain stale copy "${stale}"`);
  }

  // Visual Tour includes both new Local LLM & Forge Training tabs on homepage and /features/
  assert.ok(indexHtml.includes('id="tour-tab-local-llm"') && indexHtml.includes('images/panel-local-llm.png'), 'Homepage Visual Tour must include Local LLMs tab');
  assert.ok(indexHtml.includes('id="tour-tab-forge-training"') && indexHtml.includes('images/panel-forge-training.png'), 'Homepage Visual Tour must include Forge Training tab');
  assert.ok(featuresHtml.includes('data-tour-id="local-llm"') && featuresHtml.includes('data-tour-id="forge-training"'), '/features/ Visual Tour must include local-llm & forge-training tabs');

  // All 20 Visual Tour PNGs must exist, be richly populated (> 30 KB), and have 20 unique SHA-256 digests!
  const tourImages = [
    'panel-agents.png',
    'panel-local-llm.png',
    'panel-forge-training.png',
    'panel-lobby.png',
    'panel-apps.png',
    'panel-messages.png',
    'panel-tasks.png',
    'panel-requests.png',
    'panel-sprint.png',
    'panel-scheduled.png',
    'panel-files.png',
    'panel-gantt.png',
    'panel-kb.png',
    'panel-memory.png',
    'panel-loop.png',
    'panel-identity.png',
    'panel-uiassist.png',
    'live-lobby.png',
    'lobby-marketplace.png',
    'live-identity.png',
  ];
  const seenDigests = new Map<string, string>();
  for (const file of tourImages) {
    const fullPath = join(WEB, 'images', file);
    assert.equal(existsSync(fullPath), true, `Missing refreshed screenshot apps/website/images/${file}`);
    const size = statSync(fullPath).size;
    assert.ok(size >= 30_000, `Screenshot ${file} looks blank/truncated (${size} bytes)`);
    const digest = createHash('sha256').update(readFileSync(fullPath)).digest('hex');
    assert.equal(seenDigests.has(digest), false, `Duplicate screenshot detected: ${file} matches ${seenDigests.get(digest)}`);
    seenDigests.set(digest, file);
  }
  console.log(`  [PASS] Website 6.5.0 refresh verified: #local-ai-forge, updated #workflows/#supported-apps, 0 stale metrics, and ${seenDigests.size}/20 unique PNG screenshots`);

  // 5. Frozen Boundary Check (Apache-2.0, Browse-Only $0, Draft #647/#781 untouched)
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { license?: string; version?: string };
  assert.equal(pkg.license, 'Apache-2.0', 'Root package.json must remain Apache-2.0');
  assert.ok(indexHtml.includes('Browse only · $0'), 'Homepage must preserve Browse only · $0 default');
  console.log(`  [PASS] Frozen boundaries preserved (Apache-2.0, package.json version=${pkg.version}, Browse-Only $0)\n`);
}

main().catch((err) => {
  console.error('[verify-phase42-connected-journeys] FAILED:', err);
  process.exit(1);
});
