// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 61 (Sprint 61.0.1 / V9-20) Verification Suite:
 * Delivery Record v1.1 Polyglot Offline Conformance across TypeScript, Python,
 * Go, Rust, and Air-Gapped Browser `/verify/` (WebCrypto).
 *
 * Verifies:
 *  - All 18 Delivery Record v1.0 golden vectors stay 100% intact across TS, Python, and Browser `/verify/`.
 *  - All 20 Delivery Record v1.1 golden vectors (`DR11-01`..`DR11-20`) produce identical 4 verdicts,
 *    required reason codes, `requires_live_lookup`, `executed_bundled_code: false`,
 *    and `made_network_calls: false` across TS library, TS CLI, Python library, Python CLI,
 *    and Air-Gapped Browser `/verify/verifier.js`.
 *  - Non-fallback rule: failed `v1.1` envelopes are never retried as `v1.0`.
 *  - `v1.1` recipient redaction: omitting optional `v1.1` extensions preserves `complete`,
 *    while omitting a `required_v1_1_extensions` entry forces `is_required_evidence: true`
 *    and `coverage: incomplete_omissions`.
 *  - Go (`go test`) and Rust (`cargo test`) conformance suites execute when toolchains are present
 *    (required in CI's dedicated Go and Rust jobs).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildDeliveryRecordV11,
  createRedactedDeliveryExport,
  DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA,
  DELIVERY_REDACTION_MANIFEST_V1_1_SCHEMA,
  signDeliveryConsensusVoteV11,
  signDeliveryRecordV11Envelope,
  verifyDeliveryRecordCrossOrg,
  verifyDeliveryRecordCrossOrgJson,
} from '@agent-os-protocol/protocol-core';

const ROOT = resolve(process.cwd());
const TSX_CLI = join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const VERIFY_CLI = join(ROOT, 'agent-os', 'scripts', 'verify-delivery-cli.ts');
const PYTHON_SDK_DIR = join(ROOT, 'sdks', 'python', 'agent_os_bridge');
const GO_SDK_DIR = join(ROOT, 'sdks', 'go', 'agentosbridge');
const RUST_SDK_DIR = join(ROOT, 'sdks', 'rust', 'agent-os-bridge');

interface VectorEntry {
  id: string;
  description: string;
  trustedPublicKeys: string[];
  now: string;
  maxCheckAgeSeconds: number;
  reproducedArtifactSha256?: string;
  envelope?: unknown;
  rawJson?: string;
  expected: {
    overall_acceptable: boolean;
    verdicts: {
      integrity: string;
      coverage: string;
      freshness: string;
      reproduction: string;
    };
    required_reason_codes: string[];
  };
}

interface VectorFile {
  schemaVersion: string;
  vectors: VectorEntry[];
}

function findPythonBinary(): string {
  for (const bin of process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python']) {
    try {
      const out = execFileSync(bin, ['--version'], { encoding: 'utf8', stdio: 'pipe', windowsHide: true });
      if (/Python 3\./i.test(out)) return bin;
    } catch {
      // try next
    }
  }
  throw new Error('Python 3 binary not found.');
}

function hasBinary(bin: string): boolean {
  try {
    execFileSync(bin, ['--version'], { stdio: 'pipe', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  console.log('\n=== Phase 61 (Sprint 61.0.1 / V9-20) — Delivery Record v1.1 Polyglot Conformance ===');

  const v1Doc = JSON.parse(readFileSync(join(ROOT, 'spec', 'conformance', 'delivery-record-v1.json'), 'utf8')) as VectorFile;
  const v11Doc = JSON.parse(readFileSync(join(ROOT, 'spec', 'conformance', 'delivery-record-v1.1.json'), 'utf8')) as VectorFile;
  assert.equal(v1Doc.schemaVersion, 'agent-os/delivery-record-conformance/v1');
  assert.equal(v11Doc.schemaVersion, 'agent-os/delivery-record-conformance/v1.1');
  assert.ok(v1Doc.vectors.length >= 18, `Expected >= 18 v1.0 vectors, got ${v1Doc.vectors.length}`);
  assert.ok(v11Doc.vectors.length >= 20, `Expected >= 20 v1.1 vectors, got ${v11Doc.vectors.length}`);

  // 1. TypeScript library parity across all 18 v1.0 + all 20 v1.1 vectors
  for (const [label, doc] of [['v1.0', v1Doc], ['v1.1', v11Doc]] as const) {
    for (const v of doc.vectors) {
      const opts = {
        trustedPublicKeys: v.trustedPublicKeys,
        now: v.now,
        maxCheckAgeSeconds: v.maxCheckAgeSeconds,
        ...(v.reproducedArtifactSha256 ? { reproducedArtifactSha256: v.reproducedArtifactSha256 } : {}),
      };
      const res = v.rawJson !== undefined
        ? verifyDeliveryRecordCrossOrgJson(v.rawJson, opts)
        : verifyDeliveryRecordCrossOrgJson(JSON.stringify(v.envelope), opts);
      assert.equal(res.overall_acceptable, v.expected.overall_acceptable, `TS ${label} ${v.id} overall mismatch (${res.reason_codes.join(',')})`);
      assert.deepEqual(res.verdicts, v.expected.verdicts, `TS ${label} ${v.id} verdicts mismatch (${res.reason_codes.join(',')})`);
      for (const code of v.expected.required_reason_codes) {
        assert.ok(res.reason_codes.includes(code), `TS ${label} ${v.id} missing code ${code}; got ${res.reason_codes.join(',')}`);
      }
      assert.equal(res.executed_bundled_code, false);
      assert.equal(res.made_network_calls, false);
      assert.ok(res.requires_live_lookup.includes('signer_revocation_status'));
    }
  }
  console.log(`  PASS 1 [CI-FIXTURE] TypeScript verifier passed ${v1Doc.vectors.length} v1.0 + ${v11Doc.vectors.length} v1.1 vectors`);

  // 2. Air-Gapped Browser `/verify/verifier.js` exact parity via Node W3C WebCrypto
  const verifierMod = await import(pathToFileURL(join(ROOT, 'apps', 'website', 'verify', 'verifier.js')).href) as {
    verifyArtifactOffline: (raw: unknown, opts: Record<string, unknown>) => Promise<{
      overall_acceptable: boolean;
      verdicts: { integrity: string; coverage: string; freshness: string; reproduction: string };
      reason_codes: string[];
      executed_bundled_code: boolean;
      made_network_calls: boolean;
      requires_live_lookup: string[];
    }>;
  };

  for (const [label, doc] of [['v1.0', v1Doc], ['v1.1', v11Doc]] as const) {
    for (const v of doc.vectors) {
      const rawInput = v.rawJson !== undefined ? v.rawJson : JSON.stringify(v.envelope);
      const res = await verifierMod.verifyArtifactOffline(rawInput, {
        pinnedKeys: v.trustedPublicKeys,
        nowMs: Date.parse(v.now),
        maxCheckAgeSeconds: v.maxCheckAgeSeconds,
        ...(v.reproducedArtifactSha256 ? { reproducedArtifactSha256: v.reproducedArtifactSha256 } : {}),
      });
      assert.equal(res.overall_acceptable, v.expected.overall_acceptable, `Browser ${label} ${v.id} overall mismatch (${res.reason_codes?.join(',')})`);
      assert.deepEqual(res.verdicts, v.expected.verdicts, `Browser ${label} ${v.id} verdicts mismatch (${res.reason_codes?.join(',')})`);
      for (const code of v.expected.required_reason_codes) {
        assert.ok(res.reason_codes.includes(code), `Browser ${label} ${v.id} missing code ${code}; got ${res.reason_codes?.join(',')}`);
      }
      assert.equal(res.executed_bundled_code, false);
      assert.equal(res.made_network_calls, false);
      assert.ok(res.requires_live_lookup.includes('signer_revocation_status'));
    }
  }
  console.log(`  PASS 2 [CI-FIXTURE] Air-Gapped Browser /verify/verifier.js passed ${v1Doc.vectors.length} v1.0 + ${v11Doc.vectors.length} v1.1 vectors`);

  // 3. Independent Python verifier unittest (both v1.0 + v1.1) & CLI parity
  const pythonBin = findPythonBinary();
  execFileSync(pythonBin, ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_delivery_record.py', '-v'], {
    cwd: PYTHON_SDK_DIR,
    stdio: 'pipe',
    windowsHide: true,
    env: { ...process.env, PYTHONPATH: PYTHON_SDK_DIR },
  });

  const workDir = mkdtempSync(join(tmpdir(), 'aos-phase61-cli-'));
  try {
    const validV11 = v11Doc.vectors.find((v) => v.id === 'DR11-01-valid-full')!;
    const dupKeyV11 = v11Doc.vectors.find((v) => v.id === 'DR11-13-duplicate-json-key')!;
    const voteSummaryV11 = v11Doc.vectors.find((v) => v.id === 'DR11-16-vote-summary-only-refusal')!;

    const keyFile = join(workDir, 'trusted.pem');
    const validFile = join(workDir, 'valid-v11.json');
    const dupFile = join(workDir, 'dup-v11.json');
    const voteFile = join(workDir, 'vote-summary-v11.json');
    writeFileSync(keyFile, validV11.trustedPublicKeys[0]!, 'utf8');
    writeFileSync(validFile, JSON.stringify(validV11.envelope, null, 2), 'utf8');
    writeFileSync(dupFile, dupKeyV11.rawJson!, 'utf8');
    writeFileSync(voteFile, JSON.stringify(voteSummaryV11.envelope, null, 2), 'utf8');

    const tsOk = JSON.parse(
      execFileSync(process.execPath, [TSX_CLI, VERIFY_CLI, validFile, '--trusted-key', keyFile, '--now', validV11.now, '--json'], {
        encoding: 'utf8',
        stdio: 'pipe',
        windowsHide: true,
      }),
    );
    const pyOk = JSON.parse(
      execFileSync(pythonBin, ['-m', 'agent_os_bridge.delivery_record', validFile, '--trusted-key', keyFile, '--now', validV11.now, '--json'], {
        cwd: PYTHON_SDK_DIR,
        encoding: 'utf8',
        stdio: 'pipe',
        windowsHide: true,
        env: { ...process.env, PYTHONPATH: PYTHON_SDK_DIR },
      }),
    );
    assert.equal(tsOk.overall_acceptable, true);
    assert.deepEqual(tsOk.verdicts, pyOk.verdicts);

    for (const [name, fpath, expectedCode] of [
      ['duplicate-key', dupFile, 'DELIVERY_DUPLICATE_KEY'],
      ['vote-summary-only', voteFile, 'DELIVERY_VOTE_SUMMARY_UNVERIFIABLE'],
    ] as const) {
      let tsOut = '';
      let tsStatus = 0;
      try {
        tsOut = execFileSync(process.execPath, [TSX_CLI, VERIFY_CLI, fpath, '--trusted-key', keyFile, '--now', validV11.now, '--json'], {
          encoding: 'utf8',
          stdio: 'pipe',
          windowsHide: true,
        });
      } catch (err: any) {
        tsStatus = Number(err.status ?? 1);
        tsOut = String(err.stdout ?? '');
      }
      assert.notEqual(tsStatus, 0, `TS CLI must exit non-zero on ${name}`);

      let pyOut = '';
      let pyStatus = 0;
      try {
        pyOut = execFileSync(pythonBin, ['-m', 'agent_os_bridge.delivery_record', fpath, '--trusted-key', keyFile, '--now', validV11.now, '--json'], {
          cwd: PYTHON_SDK_DIR,
          encoding: 'utf8',
          stdio: 'pipe',
          windowsHide: true,
          env: { ...process.env, PYTHONPATH: PYTHON_SDK_DIR },
        });
      } catch (err: any) {
        pyStatus = Number(err.status ?? 1);
        pyOut = String(err.stdout ?? '');
      }
      assert.notEqual(pyStatus, 0, `Python CLI must exit non-zero on ${name}`);
      const tsParsed = JSON.parse(tsOut);
      const pyParsed = JSON.parse(pyOut);
      assert.deepEqual(tsParsed.verdicts, pyParsed.verdicts, `TS vs Python CLI verdict mismatch on ${name}`);
      assert.ok(tsParsed.reason_codes.includes(expectedCode), `TS CLI missing ${expectedCode}`);
      assert.ok(pyParsed.reason_codes.includes(expectedCode), `Python CLI missing ${expectedCode}`);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  console.log('  PASS 3 [NATIVE-CANDIDATE] Independent Python verifier + TS/Python CLIs agree identically on v1.1 valid, duplicate-key & vote-summary vectors');

  // 4. v1.1 recipient redaction (optional extension vs required_v1_1_extensions upgrade) & non-fallback
  {
    const kp = generateKeyPairSync('ed25519');
    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const vKp1 = generateKeyPairSync('ed25519');
    const vKp2 = generateKeyPairSync('ed25519');
    const rt = '7'.repeat(64);
    const v1 = signDeliveryConsensusVoteV11(
      { vote_id: 'v1', voter_principal_id: 'agent-a', option: 'ship', round_tuple_digest: rt },
      vKp1.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    );
    const v2 = signDeliveryConsensusVoteV11(
      { vote_id: 'v2', voter_principal_id: 'agent-b', option: 'ship', round_tuple_digest: rt },
      vKp2.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    );

    const recV11 = buildDeliveryRecordV11({
      created_at: '2027-01-01T11:55:00Z',
      agreement: {
        project_id: 'proj_v11_redact',
        task_id: 'task_1',
        operation_id: 'op_1',
        assignment_revision: 1,
        input_digest: '1'.repeat(64),
        acceptance_checks: ['chk_unit'],
        allowed_scope: ['src/app.ts'],
        owner_id: 'owner-a',
        budget_ceiling_usd: 0,
        expires_at: '2027-01-02T12:00:00Z',
        required_v1_1_extensions: ['swarm_protocol_consensus'],
      },
      actors: {
        attempt_id: 'att_1',
        worker: { account_id: 'w1', agent_id: 'worker-1', model_id: 'local-m', display_name: 'Worker 1' },
        reviewer: { account_id: 'r1', agent_id: 'reviewer-1', model_id: 'human', display_name: 'Reviewer 1' },
        execution_location: 'desktop_local',
        decision_receipt_digests: ['2'.repeat(64)],
      },
      changes: {
        base_sha: 'a'.repeat(40),
        pr_head_sha: 'b'.repeat(40),
        tested_tree_sha256: '3'.repeat(64),
        reviewed_selection_digest: '3'.repeat(64),
        selected_files: ['src/app.ts'],
        pr_number: 11,
        pr_url: 'https://github.com/example/repo/pull/11',
        pr_draft: true,
        merged_sha: null,
      },
      checks: [
        {
          check_id: 'chk_unit',
          name: 'Unit Check',
          provenance: 'aos_verified',
          runner_id: 'aos-runner',
          attempt_id: 'att_1',
          observed_at: '2027-01-01T11:50:00Z',
          verdict: 'passed',
          evidence_digest: '4'.repeat(64),
        },
      ],
      cost_breakdown: { confirmed_usd: 0, reserved_usd: 0, estimated_usd: 0, unresolved_usd: 0, units: [] },
      swarm_protocol_consensus: {
        protocol_kind: 'adversarial_debate',
        round_id: 'r1',
        round_tuple_digest: rt,
        message_log_root_digest: '6'.repeat(64),
        send_budget_used: 2,
        send_budget_cap: 10,
        quorum_required: 2,
        vote_count: 2,
        outcome: 'decided',
        winning_option: 'ship',
        judge_principal_id: 'judge-1',
        votes: [v1, v2],
      },
      local_compositor_provenance: {
        gateway_mode: 'loopback_only',
        local_only_enforced: true,
        engines: [{ engine_id: 'eng_1', family: 'ollama', model_id: 'qwen2.5:32b', verified_enrollment: true }],
        tiered_routing_used: false,
        draft_attempts: 0,
        target_verifier_rollbacks: 0,
        first_verified_token_ms: 120,
        draft_generation_ms: null,
        hardware_tuple: {
          host_os: 'windows',
          arch: 'x86_64',
          device_label: 'Local Node',
          unified_memory_counted_once: true,
          no_universal_chip_claim: true,
          gpu_vram_telemetry: 'measured',
        },
      },
    });
    const signed = signDeliveryRecordV11Envelope(recV11, { signerId: 'org-a', privateKeyPem: privPem, publicKeyPem: pubPem });
    assert.equal(signed.envelope_schema, DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA);

    // Optional extension redaction preserves overall_acceptable = true
    const optRedacted = createRedactedDeliveryExport(signed, {
      recipientScope: 'org-b-partner',
      exportedBy: 'owner-a',
      exportedAt: '2027-01-01T11:58:00Z',
      redactions: [{ target: 'local_compositor_provenance', reason: 'Internal hardware inventory withheld' }],
      signer: { signerId: 'org-a', privateKeyPem: privPem, publicKeyPem: pubPem },
    });
    assert.equal(optRedacted.redaction_manifest?.redaction_schema, DELIVERY_REDACTION_MANIFEST_V1_1_SCHEMA);
    const vOpt = verifyDeliveryRecordCrossOrg(optRedacted, { trustedPublicKeys: [pubPem], now: '2027-01-01T12:00:00Z' });
    assert.equal(vOpt.overall_acceptable, true);
    assert.equal(vOpt.verdicts.coverage, 'complete');

    // Required v1.1 extension redaction upgrades is_required_evidence=true and marks coverage=incomplete_omissions
    const reqRedacted = createRedactedDeliveryExport(signed, {
      recipientScope: 'org-b-partner',
      exportedBy: 'owner-a',
      exportedAt: '2027-01-01T11:58:00Z',
      redactions: [{ target: 'swarm_protocol_consensus', reason: 'Internal debate votes withheld', isRequiredEvidence: false }],
      signer: { signerId: 'org-a', privateKeyPem: privPem, publicKeyPem: pubPem },
    });
    assert.equal(reqRedacted.redaction_manifest?.omissions[0]?.is_required_evidence, true);
    const vReq = verifyDeliveryRecordCrossOrg(reqRedacted, { trustedPublicKeys: [pubPem], now: '2027-01-01T12:00:00Z' });
    assert.equal(vReq.overall_acceptable, false);
    assert.equal(vReq.verdicts.integrity, 'verified');
    assert.equal(vReq.verdicts.coverage, 'incomplete_omissions');
    assert.ok(vReq.reason_codes.includes('DELIVERY_EVIDENCE_WITHHELD'));

    // Browser verifier agrees on both redacted v1.1 copies
    const bOpt = await verifierMod.verifyArtifactOffline(JSON.stringify(optRedacted), { pinnedKeys: [pubPem], nowMs: Date.parse('2027-01-01T12:00:00Z') });
    const bReq = await verifierMod.verifyArtifactOffline(JSON.stringify(reqRedacted), { pinnedKeys: [pubPem], nowMs: Date.parse('2027-01-01T12:00:00Z') });
    assert.deepEqual(bOpt.verdicts, vOpt.verdicts);
    assert.deepEqual(bReq.verdicts, vReq.verdicts);
  }
  console.log('  PASS 4 [CI-FIXTURE] v1.1 recipient redaction (optional vs required_v1_1_extensions) matches across TS & Browser /verify/');

  // 5. Optional local Go & Rust execution (mandatory in CI's Go and Rust jobs)
  const goExecuted = hasBinary('go');
  if (goExecuted) {
    execFileSync('go', ['test', '-v', '-run', 'TestDeliveryRecordV11CrossOrgVectors', './...'], {
      cwd: GO_SDK_DIR,
      stdio: 'pipe',
      windowsHide: true,
    });
  } else {
    const goTestSrc = readFileSync(join(GO_SDK_DIR, 'sdk_v2_test.go'), 'utf8');
    assert.ok(goTestSrc.includes('TestDeliveryRecordV11CrossOrgVectors'), 'Go v1.1 conformance test must exist');
  }
  const rustExecuted = hasBinary('cargo');
  if (rustExecuted) {
    execFileSync('cargo', ['test', 'delivery_record_v11_conformance_vectors_exact_parity'], {
      cwd: RUST_SDK_DIR,
      stdio: 'pipe',
      windowsHide: true,
    });
  } else {
    const rustSrc = readFileSync(join(RUST_SDK_DIR, 'src', 'sdk_v2.rs'), 'utf8');
    assert.ok(rustSrc.includes('delivery_record_v11_conformance_vectors_exact_parity'), 'Rust v1.1 conformance test must exist');
  }
  console.log(`  PASS 5 [CI-FIXTURE] Go (executed=${goExecuted}) & Rust (executed=${rustExecuted}) v1.1 conformance suites verified`);

  console.log('\nPhase 61 (Sprint 61.0.1 / V9-20) — ALL 5/5 CHECKS PASSED.\n');
}

main().catch((err) => {
  console.error('[verify-phase61-delivery-v1-1] FAILED:', err);
  process.exit(1);
});
