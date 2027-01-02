// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

export function verifyFleetSdkVectors(extraPath?: string): boolean {
  const env = { ...process.env };
  if (extraPath) env.AGENT_OS_FLEET_VECTOR = extraPath;
  else delete env.AGENT_OS_FLEET_VECTOR;
  const tools = [
    { bin: 'go', version: 'version', cwd: 'sdks/go/agentosbridge',
      args: ['test', '-count=1', '-v', '-run', '^TestDeliveryRecordV11CrossOrgVectors$', '.'],
      passed: /--- PASS: TestDeliveryRecordV11CrossOrgVectors/ },
    { bin: 'cargo', version: '--version', cwd: 'sdks/rust/agent-os-bridge',
      args: ['test', '--lib', 'delivery_record_v11_conformance_vectors_exact_parity'],
      passed: /delivery_record_v11_conformance_vectors_exact_parity \.\.\. ok/ },
  ];
  let complete = true;
  for (const t of tools) {
    const opts = { cwd: resolve(t.cwd), env, windowsHide: true, encoding: 'utf8' as const };
    if (spawnSync(t.bin, [t.version], opts).status !== 0) {
      assert.ok(process.env.GITHUB_ACTIONS !== 'true' || process.platform !== 'linux', `Missing ${t.bin} on Ubuntu CI`);
      console.log(`  SKIP ${t.bin} unavailable locally`);
      complete = false;
      continue;
    }
    const output = execFileSync(t.bin, t.args, opts);
    assert.match(output, t.passed, `${t.bin} must actually run the delivery parity test`);
    console.log(`  PASS ${t.bin} · golden vectors${extraPath ? ' + generated fleet envelope' : ''}`);
  }
  return complete;
}
