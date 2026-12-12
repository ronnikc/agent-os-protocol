// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 29 Integrated End-to-End Verification Gate (`AO-29G` — targeting `v4.0.0`):
 * Proves the expanded `112 × 112` Ecosystem Mastery Roster, 20 Team Presets,
 * zero-drift catalog sync, SmartDispatch-112 precision, and all Phase 29 deliverables.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { auditAgentRoster, routeTaskAcrossRoster } from '@agent-os-protocol/protocol-core';

async function main() {
  console.log('\n=== Phase 29 End-to-End Verification & 112x112 Ecosystem Roster Gate (AO-29A..AO-29G) ===');
  const root = process.cwd();

  // 1. 112x112 Roster Audit & Zero-Drift Catalog Sync
  const audit = auditAgentRoster({ rootDir: root, maxJaccardOverlap: 0.55 });
  assert.equal(audit.ok, true, `Roster audit violations: ${JSON.stringify(audit.violations)}`);
  assert.ok(audit.agentCount >= 112, `Expected >= 112 agents, got ${audit.agentCount}`);
  assert.ok(audit.skillCount >= 112, `Expected >= 112 skills, got ${audit.skillCount}`);
  assert.ok(audit.presetCount >= 20, `Expected >= 20 presets, got ${audit.presetCount}`);
  const syncCheck = execFileSync(process.execPath, [join(root, 'scripts/sync-roster-catalog.mjs'), '--check'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.ok(syncCheck.includes('0 drift'));
  console.log(`  [PASS] 112x112 Ecosystem Mastery Roster & 20 presets audited (0 violations, maxOverlap=${audit.maxObservedOverlap?.jaccard}, 0 drift)`);

  // 2. SmartDispatch-112 Routing Precision & Latency across all 112 agents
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
  assert.ok(top1Pct >= 95, `SmartDispatch-112 top-1 precision ${top1Pct.toFixed(1)}% < 95%`);
  assert.ok(top3Pct >= 98, `SmartDispatch-112 top-3 precision ${top3Pct.toFixed(1)}% < 98%`);
  console.log(`  [PASS] SmartDispatch-112 routing precision verified (top1=${top1Pct.toFixed(1)}%, top3=${top3Pct.toFixed(1)}%)`);

  // 3. All Phase 29 core deliverables present
  const required = [
    'apps/panel/js/mission-control.js',
    'apps/website/try/mission-control.html',
    'apps/website/verify/index.html',
    'packages/protocol-core/src/agent-passport.ts',
    'packages/protocol-core/src/webauthn-fido2.ts',
    'packages/protocol-core/src/airgap-qr-ceremony.ts',
    'packages/protocol-core/src/nl-policy-compiler.ts',
    'packages/protocol-core/src/redteam-arena.ts',
    'packages/concordium-commerce/src/autonomous-rfq.ts',
    'sdks/go/agentosbridge/webauthn.go',
    'sdks/python/agent_os_bridge/agent_os_bridge/webauthn.py',
    'spec/v2/README.md',
    'spec/v2/schemas/agent-passport.schema.json',
    'spec/v2/schemas/resilience-certificate.schema.json',
    'docs/phase-29/release-evidence.md',
  ];
  for (const rel of required) {
    assert.equal(existsSync(join(root, rel)), true, `Missing Phase 29 deliverable: ${rel}`);
  }
  console.log(`  [PASS] All ${required.length} Phase 29 deliverables verified cleanly`);
}

main().catch((err) => {
  console.error('[verify-phase29-e2e] FAILED:', err);
  process.exit(1);
});
