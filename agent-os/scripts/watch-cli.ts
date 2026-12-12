// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * `agent-os watch [--json] [--url <panel-base-url>]` — Live Fleet Governance & Kill-Switch Cockpit
 * (Phase 27 — AO-27E).
 */

import {
  BehavioralCircuitBreaker,
  KillSwitchController,
} from '@agent-os-protocol/protocol-core';
import { getRuntimeVersion } from './runtime-version.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const jsonMode = args.includes('--json');
  const urlIdx = args.indexOf('--url');
  const baseUrl = urlIdx >= 0 && args[urlIdx + 1] ? args[urlIdx + 1].replace(/\/+$/, '') : 'http://127.0.0.1:4720';

  const killSwitch = new KillSwitchController();
  const breaker = new BehavioralCircuitBreaker();

  let panelReachable = false;
  let health: Record<string, unknown> | null = null;
  try {
    const resp = await fetch(`${baseUrl}/api/ops/system-health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (resp.ok) {
      panelReachable = true;
      health = (await resp.json()) as Record<string, unknown>;
    }
  } catch {
    panelReachable = false;
  }

  const snapshot = {
    schema: 'agent-os-watch-snapshot/v1',
    runtimeVersion: getRuntimeVersion(),
    timestamp: new Date().toISOString(),
    panelUrl: baseUrl,
    panelReachable,
    killSwitchActiveCount: killSwitch.listActive().length,
    killSwitchDigest: killSwitch.snapshotDigest(),
    circuitBreakerTrippedCount: breaker.listTripped().length,
    circuitBreakerPolicy: {
      windowMs: breaker.windowMs,
      maxCallsPerWindow: breaker.maxCallsPerWindow,
      maxConsecutiveRefusals: breaker.maxConsecutiveRefusals,
      maxSpendUsdPerWindow: breaker.maxSpendUsdPerWindow,
    },
    ...(health ? { systemHealth: health } : {}),
  };

  if (jsonMode) {
    console.log(JSON.stringify(snapshot, null, 2));
  } else {
    console.log(`\n=== Agent OS Fleet Watch (v${snapshot.runtimeVersion}) ===`);
    console.log(`  Panel Endpoint:       ${snapshot.panelUrl} (${panelReachable ? 'ONLINE' : 'offline — standalone mode'})`);
    console.log(`  Active Kill-Switches: ${snapshot.killSwitchActiveCount} (digest=${snapshot.killSwitchDigest.slice(0, 12)}...)`);
    console.log(`  Tripped Breakers:     ${snapshot.circuitBreakerTrippedCount} (limits: ${breaker.maxCallsPerWindow} calls/min, ${breaker.maxConsecutiveRefusals} refusals, $${breaker.maxSpendUsdPerWindow}/min)`);
    console.log('');
  }
}

main().catch((err) => {
  console.error('[agent-os watch] FAILED:', err);
  process.exit(1);
});
