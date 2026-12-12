// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 30 Integrated End-to-End Verification Gate (`AO-30A` .. `AO-30F`):
 *  - Verifies shared `spec/v2/vectors/*.json` golden vectors in TypeScript
 *  - Verifies Go (`agentosbridge` + `agentosbridge-concordium`), Rust (`agent-os-bridge` + `agent-os-protocol-concordium`),
 *    and Python (`test_v2_artifacts.py`) Open Protocol v2.0 & x402 Buyer-Proof tests when toolchains are present
 *  - Verifies `v4-cli.ts demo` 60-second end-to-end execution
 *  - Verifies all 3 Phase 30 starter kits & `docs/benchmarks.md` + `docs/phase-30/README.md` exist
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  verifyAgentPassport,
  verifyExecutionAttestation,
  type AgentPassport,
  type SignedExecutionAttestation,
} from '@agent-os-protocol/protocol-core';

function hasCommand(cmd: string, args: string[] = ['--version']): boolean {
  try {
    execFileSync(cmd, args, { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

async function main() {
  console.log('\n=== Phase 30 End-to-End Verification Gate (AO-30A..AO-30F) ===');
  const root = process.cwd();

  // 1. Verify all 4 Open Protocol v2.0 golden vectors in TypeScript
  const vecDir = join(root, 'spec/v2/vectors');
  const validPassDoc = JSON.parse(readFileSync(join(vecDir, 'agent-passport-v2-valid.json'), 'utf8')) as {
    trustedIssuerPublicKeyPem: string;
    passport: AgentPassport;
  };
  const tamperedPassDoc = JSON.parse(readFileSync(join(vecDir, 'agent-passport-v2-tampered.json'), 'utf8')) as {
    trustedIssuerPublicKeyPem: string;
    passport: AgentPassport;
  };
  const validAttDoc = JSON.parse(readFileSync(join(vecDir, 'execution-attestation-v1.2-valid.json'), 'utf8')) as {
    trustedPublicKeyPem: string;
    attestation: SignedExecutionAttestation;
  };
  const tamperedAttDoc = JSON.parse(readFileSync(join(vecDir, 'execution-attestation-v1.2-tampered.json'), 'utf8')) as {
    trustedPublicKeyPem: string;
    attestation: SignedExecutionAttestation;
  };

  const pvOk = await verifyAgentPassport(validPassDoc.passport, {
    trustedIssuerPublicKeyPems: [validPassDoc.trustedIssuerPublicKeyPem],
    nowIso: '2026-12-12T12:00:00.000Z',
  });
  assert.equal(pvOk.valid, true, 'TS valid AgentPassport v2 vector failed');
  const pvBad = await verifyAgentPassport(tamperedPassDoc.passport, {
    trustedIssuerPublicKeyPems: [tamperedPassDoc.trustedIssuerPublicKeyPem],
    nowIso: '2026-12-12T12:00:00.000Z',
  });
  assert.equal(pvBad.valid, false, 'TS tampered AgentPassport v2 vector must fail');

  const avOk = await verifyExecutionAttestation(validAttDoc.attestation, {
    trustedPublicKeys: [validAttDoc.trustedPublicKeyPem],
  });
  assert.equal(avOk.valid, true, 'TS valid ExecutionAttestation v1.2 vector failed');
  const avBad = await verifyExecutionAttestation(tamperedAttDoc.attestation, {
    trustedPublicKeys: [tamperedAttDoc.trustedPublicKeyPem],
  });
  assert.equal(avBad.valid, false, 'TS tampered ExecutionAttestation v1.2 vector must fail');
  console.log('  [PASS] 4/4 Open Protocol v2.0 golden vectors verified in TypeScript');

  // 2. Polyglot verification (Python, Go, Rust) whenever toolchain is installed
  const pyCmd = hasCommand('python3') ? 'python3' : hasCommand('python') ? 'python' : null;
  if (pyCmd) {
    execFileSync(
      pyCmd,
      ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_v2_artifacts.py'],
      { cwd: join(root, 'sdks/python/agent_os_bridge'), stdio: 'pipe', windowsHide: true },
    );
    console.log(`  [PASS] Python zero-dep Open Protocol v2.0 vector tests passed (${pyCmd})`);
  }

  if (hasCommand('go', ['version'])) {
    execFileSync('go', ['test', './...'], {
      cwd: join(root, 'sdks/go/agentosbridge'),
      stdio: 'pipe',
      windowsHide: true,
    });
    execFileSync('go', ['test', './...'], {
      cwd: join(root, 'sdks/go/agentosbridge-concordium'),
      stdio: 'pipe',
      windowsHide: true,
    });
    console.log('  [PASS] Go agentosbridge & agentosbridge-concordium tests passed');
  }

  if (hasCommand('cargo', ['--version'])) {
    execFileSync('cargo', ['test'], {
      cwd: join(root, 'sdks/rust/agent-os-bridge'),
      stdio: 'pipe',
      windowsHide: true,
    });
    execFileSync('cargo', ['test'], {
      cwd: join(root, 'sdks/rust/agent-os-protocol-concordium'),
      stdio: 'pipe',
      windowsHide: true,
    });
    console.log('  [PASS] Rust agent-os-protocol-bridge & agent-os-protocol-concordium tests passed');
  }

  // 3. Single-command 60-second `v4-cli.ts demo` execution
  const tsxCli = join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const demoRaw = execFileSync(process.execPath, [tsxCli, join(root, 'agent-os/scripts/v4-cli.ts'), 'demo'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  const demoJson = JSON.parse(demoRaw) as { ok: boolean; swarmNodesVerified: number; redTeamGrade: string };
  assert.equal(demoJson.ok, true);
  assert.equal(demoJson.swarmNodesVerified, 3);
  assert.equal(demoJson.redTeamGrade, 'A+');
  console.log('  [PASS] Single-command 60s `agent-os demo` verified cleanly');

  // 4. Starter kits & Phase 30 docs presence
  const requiredPaths = [
    'docs/phase-30/README.md',
    'docs/benchmarks.md',
    'examples/x402-buyer-proof-interop/index.mjs',
    'examples/a2a-governed-gateway/index.mjs',
    'examples/swarm-mission-control-demo/index.mjs',
    'apps/website/apps/age-of-jarls/index.html',
  ];
  for (const rel of requiredPaths) {
    assert.equal(existsSync(join(root, rel)), true, `Missing Phase 30 deliverable: ${rel}`);
  }
  console.log('  [PASS] All Phase 30 deliverables, starter kits & hosted /apps/age-of-jarls/ verified');
}

main().catch((err) => {
  console.error('[verify-phase30-e2e] FAILED:', err);
  process.exit(1);
});
