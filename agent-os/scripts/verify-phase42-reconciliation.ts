// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 42 Sprint 42.0.0 Verification Suite:
 * Shipped Product Reconciliation, Expanded Source Inventory (original + 7 extra roots),
 * Post-DEL-08 Relocation & Retirement Audit, and Negative-Control Unmapped Command Detector.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();

interface RootSpec {
  relPath: string;
  kind: 'dir' | 'file';
  group: 'original' | 'expanded' | 'relocated';
  minFiles: number;
}

const INVENTORY_ROOTS: RootSpec[] = [
  { relPath: 'apps/wallet-signer/public', kind: 'dir', group: 'original', minFiles: 5 },
  { relPath: 'apps/website/launch', kind: 'dir', group: 'original', minFiles: 3 },
  { relPath: 'apps/website/marketplace', kind: 'dir', group: 'original', minFiles: 2 },
  { relPath: 'apps/website/services', kind: 'dir', group: 'original', minFiles: 2 },
  { relPath: 'apps/website/shared', kind: 'dir', group: 'original', minFiles: 10 },
  { relPath: 'apps/lobby-web', kind: 'dir', group: 'original', minFiles: 15 },
  { relPath: 'apps/workbench-ui/src', kind: 'dir', group: 'original', minFiles: 30 },
  { relPath: 'apps/desktop/src-tauri/src', kind: 'dir', group: 'original', minFiles: 8 },
  // 7 newly expanded Phase 42 roots
  { relPath: 'apps/desktop/src', kind: 'dir', group: 'expanded', minFiles: 5 },
  { relPath: 'apps/website/wallet-callback.html', kind: 'file', group: 'expanded', minFiles: 1 },
  { relPath: 'apps/auditor-portal', kind: 'dir', group: 'expanded', minFiles: 3 },
  { relPath: 'apps/age-of-jarls-agent', kind: 'dir', group: 'expanded', minFiles: 3 },
  { relPath: 'apps/website/apps/age-of-jarls', kind: 'dir', group: 'expanded', minFiles: 2 },
  { relPath: 'packages/lobby-server/src', kind: 'dir', group: 'expanded', minFiles: 80 },
  { relPath: 'bin/agent-os.mjs', kind: 'file', group: 'expanded', minFiles: 1 },
  // Relocated post-DEL-08 roots
  { relPath: 'apps/lobby-web/panel', kind: 'dir', group: 'relocated', minFiles: 3 },
  { relPath: 'agent-os/sub-agents', kind: 'dir', group: 'relocated', minFiles: 100 },
  { relPath: 'packages/ui-assist-embed', kind: 'dir', group: 'relocated', minFiles: 2 },
];

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkFiles(full));
    } else {
      out.push(full);
    }
  }
  return out.sort();
}

function parseCsvIds(relCsv: string): string[] {
  const text = readFileSync(join(ROOT, relCsv), 'utf8').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const ids: string[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const firstComma = lines[i].indexOf(',');
    if (firstComma > 0) ids.push(lines[i].slice(0, firstComma).trim());
  }
  return ids;
}

export function reconcileDynamicCommands(
  discoveredCommands: Array<{ id: string; surface: string }>,
  mappedDestinations: Record<string, string>,
): { ok: boolean; unmapped: string[] } {
  const unmapped: string[] = [];
  for (const cmd of discoveredCommands) {
    const dest = mappedDestinations[cmd.id];
    if (!dest || !dest.trim()) {
      unmapped.push(cmd.id);
    }
  }
  if (unmapped.length > 0) {
    throw new Error(`UNMAPPED_DYNAMIC_COMMAND: Unmapped dynamic command(s): ${unmapped.join(', ')}`);
  }
  return { ok: true, unmapped: [] };
}

function main(): void {
  console.log('\n=== Phase 42 Sprint 42.0.0: Shipped Product Reconciliation & Expanded Inventory ===');

  // 1. Scan all original + 7 expanded + 3 relocated roots deterministically
  const counts: Record<string, number> = {};
  const digest = createHash('sha256');
  for (const spec of INVENTORY_ROOTS) {
    const abs = join(ROOT, spec.relPath);
    assert.ok(existsSync(abs), `Required inventory root missing: ${spec.relPath}`);
    const fileCount = spec.kind === 'file' ? 1 : walkFiles(abs).length;
    assert.ok(
      fileCount >= spec.minFiles,
      `Inventory root ${spec.relPath} has ${fileCount} files (expected >= ${spec.minFiles})`,
    );
    counts[spec.relPath] = fileCount;
    digest.update(`${spec.relPath}:${fileCount}\n`);
  }
  const inventorySha256 = digest.digest('hex');
  assert.equal(inventorySha256.length, 64);
  console.log(
    `  [PASS] 42.0.0-1: Expanded inventory verified across ${INVENTORY_ROOTS.length} roots (digest ${inventorySha256.slice(0, 16)}...)`,
  );

  // 2. Verify permanent retirement of classic agent-os-panel/ (DEL-08) and preservation of relocated artifacts
  assert.equal(existsSync(join(ROOT, 'agent-os-panel')), false, 'Classic agent-os-panel/ must remain permanently deleted (DEL-08)');
  assert.ok(existsSync(join(ROOT, 'agent-os/sub-agents/agents-list.json')), 'Relocated agents-list.json must exist');
  assert.ok(existsSync(join(ROOT, 'agent-os/sub-agents/presets.json')), 'Relocated presets.json must exist');
  assert.ok(existsSync(join(ROOT, 'packages/ui-assist-embed/ui-assist-widget.js')), 'Relocated ui-assist-widget.js must exist');
  assert.ok(existsSync(join(ROOT, 'apps/lobby-web/panel/index.html')), 'Modern Hosted Panel index.html must exist');
  console.log('  [PASS] 42.0.0-2: DEL-08 absence and relocated sub-agents / ui-assist-embed / Hosted Panel roots verified');

  // 3. Reconcile exact Phase 42 planning registers (104 capabilities, 12 journeys, 116 evidence rows, 453 website rows)
  const capIds = parseCsvIds('docs/phase-42/capability-review.csv');
  const journeyIds = parseCsvIds('docs/phase-42/cross-surface-journeys.csv');
  const evidenceIds = parseCsvIds('docs/phase-42/evidence-template.csv');
  const websiteIds = parseCsvIds('docs/phase-41/website-coverage-ledger.csv');

  assert.equal(capIds.length, 104, `Expected 104 capability IDs, got ${capIds.length}`);
  assert.equal(journeyIds.length, 12, `Expected 12 connected journeys, got ${journeyIds.length}`);
  assert.equal(evidenceIds.length, 116, `Expected 116 evidence rows, got ${evidenceIds.length}`);
  assert.equal(websiteIds.length, 453, `Expected 453 website rows, got ${websiteIds.length}`);

  const expectedCapSet = new Set([
    ...Array.from({ length: 36 }, (_, i) => `A${String(i + 1).padStart(2, '0')}`),
    ...Array.from({ length: 25 }, (_, i) => `B${String(i + 1).padStart(2, '0')}`),
    ...Array.from({ length: 43 }, (_, i) => `C${String(i + 1).padStart(2, '0')}`),
  ]);
  for (const id of expectedCapSet) {
    assert.ok(capIds.includes(id), `Capability ID ${id} missing from capability-review.csv`);
    assert.ok(evidenceIds.includes(id), `Capability ID ${id} missing from evidence-template.csv`);
  }
  for (let i = 1; i <= 12; i += 1) {
    const xid = `X${String(i).padStart(2, '0')}`;
    assert.ok(journeyIds.includes(xid), `Journey ${xid} missing from cross-surface-journeys.csv`);
    assert.ok(evidenceIds.includes(xid), `Journey ${xid} missing from evidence-template.csv`);
  }
  console.log('  [PASS] 42.0.0-3: Exact 104 capabilities + 12 journeys + 116 evidence rows + 453 website rows verified');

  // 4. Negative control: deliberately unmapped dynamic command in disposable fixture MUST fail reconciliation
  const validFixture = [
    { id: 'cmd.open.command-palette', surface: 'workbench-ui' },
    { id: 'cmd.wallet.return-funds', surface: 'wallet-signer' },
  ];
  const mappedDestinations = {
    'cmd.open.command-palette': 'apps/workbench-ui/src/components/CommandPalette.tsx',
    'cmd.wallet.return-funds': 'apps/wallet-signer/public/app.js#btn-return-funds',
  };
  assert.equal(reconcileDynamicCommands(validFixture, mappedDestinations).ok, true);

  assert.throws(
    () =>
      reconcileDynamicCommands(
        [...validFixture, { id: 'action-unmapped-ghost-command', surface: 'disposable-fixture' }],
        mappedDestinations,
      ),
    /UNMAPPED_DYNAMIC_COMMAND:.*action-unmapped-ghost-command/,
    'Reconciliation comparator MUST fail on an unmapped dynamic command',
  );
  console.log('  [PASS] 42.0.0-4: Negative control confirmed — unmapped dynamic command fails comparison');

  // 5. Verify additive reconciliation report exists and documents expanded roots & retirements
  const reportPath = join(ROOT, 'docs/phase-42/reconciliation-report.md');
  assert.ok(existsSync(reportPath), 'docs/phase-42/reconciliation-report.md must exist');
  const report = readFileSync(reportPath, 'utf8');
  for (const marker of [
    'apps/desktop/src/',
    'apps/website/wallet-callback.html',
    'apps/auditor-portal/',
    'apps/age-of-jarls-agent/',
    'packages/lobby-server/src/',
    'bin/agent-os.mjs',
    'DEL-07',
    'DEL-08',
  ]) {
    assert.ok(report.includes(marker), `reconciliation-report.md missing required entry: ${marker}`);
  }
  console.log('  [PASS] 42.0.0-5: Additive reconciliation-report.md verified against expanded roots & DEL-07/DEL-08');
}

main();
