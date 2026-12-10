// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 20.4.0 Verification — Cross-Language Governance Bridges (TS + Python + Go + Rust)
 * & Polyglot Open Protocol v1.0 Conformance (`AO-20E`).
 *
 * Verifies:
 *   1. Live byte-identical parity between TypeScript (`@agent-os-protocol/protocol-core`) and
 *      Python (`sdks/python/agent_os_bridge`) against `spec/v1/vectors/conformance-vectors-v1.json`.
 *   2. Zero-dependency Go (`sdks/go/agentosbridge/`) and minimal Rust (`sdks/rust/agent-os-bridge/`)
 *      manifests, domain prefixes, and conformance test wiring + CI workflows.
 *   3. Runs live `go test ./...` automatically when `go` is present on PATH (Ubuntu/Windows CI runners
 *      + dedicated `verify-go-sdk.yml`), and runs `cargo test` when `cargo` is present on PATH
 *      (plus dedicated `verify-desktop-rust.yml`).
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  canonicalDecisionJson,
  computeDecisionReceiptPayloadDigest,
  computeRequestTermsDigest,
  type DecisionReceiptPayload,
  type RequestTermsDigestInput,
} from '@agent-os-protocol/protocol-core';
import { runProtocolV11AdditiveSuite } from '../../packages/conformance/src/index.js';

function findPythonBinary(): string | null {
  for (const bin of process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python']) {
    const res = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (res.status === 0) return bin;
  }
  return null;
}

function hasCommand(bin: string, args: string[] = ['version']): boolean {
  const res = spawnSync(bin, args, { encoding: 'utf8' });
  return res.status === 0;
}

async function main(): Promise<void> {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  };

  console.log('Sprint 20.4.0 — Polyglot Conformance (TS + Python + Go + Rust) Verification\n');

  const root = resolve(process.cwd());
  const vectorsPath = join(root, 'spec', 'v1', 'vectors', 'conformance-vectors-v1.json');
  const vectorsDoc = JSON.parse(readFileSync(vectorsPath, 'utf8')) as {
    vectors: Array<{ id: string; kind: string; expectValid: boolean; input: Record<string, any> }>;
  };

  // 1. Live TypeScript + Python byte-identical conformance parity
  await check('1. Live TypeScript + Python byte-identical Open Protocol v1.0 digest parity', () => {
    const pyBin = findPythonBinary();
    assert.ok(pyBin, 'Python 3.10+ interpreter is required to verify TS <-> Python parity');

    const pyScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(root, 'sdks', 'python', 'agent_os_bridge'))})
from agent_os_bridge.client import canonical_json, AgentOsGovernanceClient, verify_decision_receipt

with open(${JSON.stringify(vectorsPath)}, "r", encoding="utf-8") as f:
    doc = json.load(f)

out = {}
ed25519_checks = {}
for v in doc["vectors"]:
    vid = v["id"]
    kind = v["kind"]
    inp = v["input"]
    if kind == "canonical-json":
        out[vid] = canonical_json(inp["value"])
    elif kind == "terms-digest":
        out[vid] = AgentOsGovernanceClient.compute_protocol_terms_digest(inp["request"])
    elif kind == "decision-receipt":
        rec = inp["receipt"]
        if v["expectValid"]:
            out[vid] = AgentOsGovernanceClient.compute_receipt_payload_digest(rec["payload"])
        if rec.get("signer", {}).get("scheme") == "ed25519":
            res = verify_decision_receipt(rec, expected_terms_digest=inp.get("expectedTermsDigest"))
            ed25519_checks[vid] = bool(res.get("valid"))
print(json.dumps({"digests": out, "ed25519": ed25519_checks}))
`;
    const pyOut = execFileSync(pyBin, ['-c', pyScript], { encoding: 'utf8' });
    const pyParsed = JSON.parse(pyOut) as { digests: Record<string, string>; ed25519: Record<string, boolean> };
    const pyResults = pyParsed.digests;

    let compared = 0;
    let ed25519Verified = 0;
    for (const v of vectorsDoc.vectors) {
      if (v.kind === 'canonical-json') {
        const tsVal = canonicalDecisionJson(v.input.value);
        assert.equal(pyResults[v.id], tsVal, `Python vs TS canonical_json mismatch on ${v.id}`);
        assert.equal(tsVal === v.input.expectedCanonicalJson, v.expectValid);
        compared += 1;
      } else if (v.kind === 'terms-digest') {
        const tsVal = computeRequestTermsDigest(v.input.request as RequestTermsDigestInput);
        assert.equal(pyResults[v.id], tsVal, `Python vs TS terms_digest mismatch on ${v.id}`);
        assert.equal(tsVal === v.input.expectedTermsDigest, v.expectValid);
        compared += 1;
      } else if (v.kind === 'decision-receipt') {
        if (v.expectValid) {
          const tsVal = computeDecisionReceiptPayloadDigest(v.input.receipt.payload as DecisionReceiptPayload);
          assert.equal(pyResults[v.id], tsVal, `Python vs TS payload_digest mismatch on ${v.id}`);
          assert.equal(tsVal, v.input.receipt.payload_digest);
          compared += 1;
        }
        if (v.input.receipt?.signer?.scheme === 'ed25519') {
          assert.equal(
            pyParsed.ed25519[v.id],
            v.expectValid,
            `Python offline Ed25519 verification mismatch on ${v.id}: got=${pyParsed.ed25519[v.id]} expected=${v.expectValid}`,
          );
          ed25519Verified += 1;
        }
      }
    }
    assert.ok(compared >= 6, `Expected >= 6 TS <-> Python vectors compared, got ${compared}`);
    assert.ok(ed25519Verified >= 2, `Expected >= 2 positive/negative Python Ed25519 receipt checks, got ${ed25519Verified}`);
  });

  // 2. Static validation of Go & Rust SDKs + CI workflow integration
  await check('2. Go (zero-dep stdlib) & Rust SDK manifests, domain prefixes & CI workflows valid', () => {
    const goDir = join(root, 'sdks', 'go', 'agentosbridge');
    const rustDir = join(root, 'sdks', 'rust', 'agent-os-bridge');

    const goMod = readFileSync(join(goDir, 'go.mod'), 'utf8');
    const goSrc = readFileSync(join(goDir, 'bridge.go'), 'utf8');
    const goTest = readFileSync(join(goDir, 'bridge_test.go'), 'utf8');
    assert.ok(goMod.includes('go 1.22'));
    assert.equal(/\brequire\b/.test(goMod), false, 'Go SDK must remain zero external dependencies');
    assert.ok(goSrc.includes('agent-os-decision-terms-v1:'));
    assert.ok(goSrc.includes('agent-os-decision-receipt-v1:'));
    assert.ok(goSrc.includes('VerifyDecisionReceiptEd25519'));
    assert.ok(goTest.includes('conformance-vectors-v1.json'));

    const cargoToml = readFileSync(join(rustDir, 'Cargo.toml'), 'utf8');
    const rustSrc = readFileSync(join(rustDir, 'src', 'lib.rs'), 'utf8');
    assert.ok(cargoToml.includes('name = "agent-os-bridge"'));
    assert.ok(rustSrc.includes('agent-os-decision-terms-v1:'));
    assert.ok(rustSrc.includes('agent-os-decision-receipt-v1:'));
    assert.ok(rustSrc.includes('conformance-vectors-v1.json'));

    const rustWf = readFileSync(join(root, '.github', 'workflows', 'verify-desktop-rust.yml'), 'utf8');
    const goWf = readFileSync(join(root, '.github', 'workflows', 'verify-go-sdk.yml'), 'utf8');
    assert.ok(rustWf.includes('sdks/rust/agent-os-bridge'));
    assert.ok(goWf.includes('sdks/go/agentosbridge'));
    assert.equal(existsSync(join(goDir, 'README.md')), true);
    assert.equal(existsSync(join(rustDir, 'README.md')), true);
  });

  // 3. Conditional live Go & Rust test execution when toolchains are on PATH
  await check('3. Conditional native Go / Rust conformance execution when toolchains are installed', () => {
    const goDir = join(root, 'sdks', 'go', 'agentosbridge');
    const rustDir = join(root, 'sdks', 'rust', 'agent-os-bridge');

    if (hasCommand('go', ['version'])) {
      execFileSync('go', ['test', '-v', './...'], { cwd: goDir, stdio: 'pipe' });
      console.log('       (executed live `go test -v ./...` — PASS)');
    } else {
      console.log('       (local `go` not on PATH — live Go tests enforced by verify-go-sdk.yml CI)');
    }

    if (hasCommand('cargo', ['--version'])) {
      execFileSync('cargo', ['test', '--quiet'], { cwd: rustDir, stdio: 'pipe' });
      console.log('       (executed live `cargo test` — PASS)');
    } else {
      console.log('       (local `cargo` not on PATH — live Rust tests enforced by verify-desktop-rust.yml CI)');
    }
  });

  // 4. Open Protocol v1.1 additive conformance (WAG, Hybrid PQ, EU VoP) + TS <-> Python parity
  await check('4. Open Protocol v1.1 additive conformance (WAG, Hybrid PQ, VoP) & TS <-> Python parity', async () => {
    const specV11Dir = join(root, 'spec', 'v1.1');
    const v11Report = await runProtocolV11AdditiveSuite({ specV11Dir });
    assert.equal(v11Report.ok, true, `v1.1 additive suite failed: ${JSON.stringify(v11Report.results)}`);
    assert.equal(v11Report.totalVectors, 6);
    assert.equal(v11Report.passed, 6);

    const pyBin = findPythonBinary();
    assert.ok(pyBin, 'Python interpreter required for v1.1 TS <-> Python parity');
    const v11VectorsPath = join(specV11Dir, 'vectors', 'conformance-vectors-v1.1.json');
    const pyScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(root, 'sdks', 'python', 'agent_os_bridge'))})
from agent_os_bridge.client import AgentOsGovernanceClient
with open(${JSON.stringify(v11VectorsPath)}, "r", encoding="utf-8") as f:
    doc = json.load(f)
out = {}
for v in doc["vectors"]:
    if v["kind"] == "vop-close-match" and v["expectValid"]:
        out[v["id"]] = AgentOsGovernanceClient.compute_protocol_terms_digest(v["input"]["request"])
print(json.dumps(out))
`;
    const pyOut = JSON.parse(execFileSync(pyBin, ['-c', pyScript], { encoding: 'utf8' })) as Record<string, string>;
    assert.equal(
      pyOut['v11-vop-close-match-valid'],
      'cff506ccb0895a2e90c42dbdbc7eec0479133eb0ab5f33fe20ab2233fb87ba0b',
    );
  });

  console.log(`\nALL ${passed}/${passed} POLYGLOT CONFORMANCE (v1.0 + v1.1) CHECKS PASSED.`);
}

main().catch((err) => {
  console.error('verify-polyglot-conformance failed:', err);
  process.exit(1);
});
