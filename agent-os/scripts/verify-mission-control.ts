// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 29.0.0 Verification Gate (`AO-29A`):
 * Visual Live Swarm Mission Control & Time-Travel Canvas.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-expect-error Pure browser ESM module
import {
  createMissionControlGraphState,
  scrubMissionControlTimeline,
  triggerKillSwitchShockwave,
} from '../../apps/panel/js/mission-control.js';

async function main() {
  console.log('\n=== Sprint 29.0.0 — Visual Live Swarm Mission Control & Time-Travel Canvas (AO-29A) ===');

  const initial = createMissionControlGraphState();
  assert.ok(initial.nodes.length >= 4);
  assert.ok(initial.edges.length >= 3);
  assert.equal(initial.killSwitchWaveActive, false);

  const halted = triggerKillSwitchShockwave(initial, 'agent-sub');
  assert.equal(halted.killSwitchWaveActive, true);
  assert.ok(halted.haltedNodeIds.includes('agent-sub'));
  assert.equal(halted.lastEvent.code, 'KILL_SWITCH_ACTIVE');
  assert.ok(halted.lastEvent.latencyMs < 50);

  const rewound = scrubMissionControlTimeline(halted, 1);
  assert.equal(rewound.activeStep, 1);
  assert.equal(rewound.forkedFromStep, 1);
  assert.equal(rewound.killSwitchWaveActive, false);

  const pagePath = join(process.cwd(), 'apps/website/try/mission-control.html');
  assert.equal(existsSync(pagePath), true, 'Missing apps/website/try/mission-control.html');
  const html = readFileSync(pagePath, 'utf8');
  assert.ok(html.includes("connect-src 'none'"), 'mission-control.html must enforce air-gapped CSP');
  assert.ok(!html.includes('cdn.jsdelivr.net') && !html.includes('unpkg.com'));
  assert.ok(html.includes('KILL_SWITCH_ACTIVE') && html.includes('agent-os-passport/v2'));
  console.log('  [PASS] Swarm topology graph, <50 ms Kill-Switch shockwave, Time-Travel scrub & zero-CDN showcase verified');
}

main().catch((err) => {
  console.error('[verify-mission-control] FAILED:', err);
  process.exit(1);
});
