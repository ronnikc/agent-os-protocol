// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 53 (Sprint 53.0.1) Verification Suite:
 * Delivery Record v1.0 Cross-Org Offline Verifier, Redacted Recipient Exports,
 * Standalone `agent-os verify-delivery` CLI & Independent Pure-Stdlib Python Verifier.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildDeliveryRecord,
  createRedactedDeliveryExport,
  signDeliveryRecordEnvelope,
  verifyDeliveryRecordCrossOrg,
} from '@agent-os-protocol/protocol-core';

const ROOT = resolve(process.cwd());
const TSX_CLI = join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const VERIFY_CLI = join(ROOT, 'agent-os', 'scripts', 'verify-delivery-cli.ts');
const PYTHON_SDK_DIR = join(ROOT, 'sdks', 'python', 'agent_os_bridge');

function findPythonBinary(): string {
  for (const bin of process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python']) {
    try {
      const out = execFileSync(bin, ['--version'], { encoding: 'utf8', stdio: 'pipe', windowsHide: true });
      if (/Python 3\./i.test(out)) return bin;
    } catch {
      // try next
    }
  }
  throw new Error('Python 3 binary not found; independent second-language verifier requires Python 3.10+.');
}

interface GoldenVectorFile {
  schemaVersion: string;
  trustedSignerPublicKeyPem: string;
  vectors: Array<{
    id: string;
    description: string;
    trustedPublicKeys: string[];
    now: string;
    maxCheckAgeSeconds: number;
    reproducedArtifactSha256?: string;
    envelope: unknown;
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
  }>;
}

async function main(): Promise<void> {
  console.log('\n=== Phase 53 (Sprint 53.0.1) — Delivery Record v1.0 Cross-Org Verifier, Redaction & Python Parity ===');

  const vecPath = join(ROOT, 'spec', 'conformance', 'delivery-record-v1.json');
  const vecDoc = JSON.parse(readFileSync(vecPath, 'utf8')) as GoldenVectorFile;
  assert.equal(vecDoc.schemaVersion, 'agent-os/delivery-record-conformance/v1');
  assert.ok(vecDoc.vectors.length >= 10, 'Expected at least 10 Delivery Record v1.0 golden vectors');

  // 1. TypeScript conformance over all golden vectors
  for (const v of vecDoc.vectors) {
    const res = verifyDeliveryRecordCrossOrg(v.envelope, {
      trustedPublicKeys: v.trustedPublicKeys,
      now: v.now,
      maxCheckAgeSeconds: v.maxCheckAgeSeconds,
      ...(v.reproducedArtifactSha256 ? { reproducedArtifactSha256: v.reproducedArtifactSha256 } : {}),
    });
    assert.equal(res.overall_acceptable, v.expected.overall_acceptable, `${v.id}: overall_acceptable mismatch`);
    assert.deepEqual(res.verdicts, v.expected.verdicts, `${v.id}: 4-verdict mismatch`);
    for (const code of v.expected.required_reason_codes) {
      assert.ok(res.reason_codes.includes(code), `${v.id}: missing expected reason code ${code}`);
    }
    assert.equal(res.executed_bundled_code, false, `${v.id}: must execute zero bundled code`);
    assert.equal(res.made_network_calls, false, `${v.id}: must make zero network calls`);
    assert.ok(res.requires_live_lookup.includes('signer_revocation_status'), `${v.id}: live lookup disclosure required`);
  }
  console.log(`  PASS 1 [CI-FIXTURE] TypeScript verifier passed all ${vecDoc.vectors.length}/${vecDoc.vectors.length} Delivery Record v1.0 vectors with 4 separate verdicts`);

  // 2. Redaction authorization, silent-omission refusal & forced is_required_evidence upgrade
  {
    const kp = generateKeyPairSync('ed25519');
    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const rec = buildDeliveryRecord({
      agreement: {
        project_id: 'proj_redaction',
        task_id: 'task_1',
        operation_id: 'op_1',
        assignment_revision: 1,
        input_digest: '1'.repeat(64),
        acceptance_checks: ['chk_req'],
        allowed_scope: ['src/app.ts'],
        owner_id: 'owner-a',
        budget_ceiling_usd: 2,
        expires_at: '2026-12-31T00:00:00Z',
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
        pr_number: 7,
        pr_url: 'https://github.com/example/repo/pull/7',
        pr_draft: true,
        merged_sha: null,
      },
      checks: [
        {
          check_id: 'chk_req',
          name: 'Required Unit Check',
          provenance: 'aos_verified',
          runner_id: 'aos-runner',
          attempt_id: 'att_1',
          observed_at: '2026-12-29T11:50:00Z',
          verdict: 'passed',
          evidence_digest: '4'.repeat(64),
        },
      ],
      cost_breakdown: {
        confirmed_usd: 0,
        reserved_usd: 0,
        estimated_usd: 0,
        unresolved_usd: 0,
        units: [{ category: 'compute', amount_usd: 0, freshness: 'reported', unit_label: 'local' }],
      },
    });
    const signed = signDeliveryRecordEnvelope(rec, { signerId: 'org-a', privateKeyPem: privPem, publicKeyPem: pubPem });

    // Empty redactions / missing reason fail closed
    assert.throws(
      () => createRedactedDeliveryExport(signed, { recipientScope: 'org-b', exportedBy: 'owner-a', redactions: [], signer: { signerId: 'org-a', privateKeyPem: privPem, publicKeyPem: pubPem } }),
      /SILENT_OMISSION_FORBIDDEN/,
    );
    assert.throws(
      () => createRedactedDeliveryExport(signed, { recipientScope: 'org-b', exportedBy: 'owner-a', redactions: [{ target: 'cost_units', reason: '   ' }], signer: { signerId: 'org-a', privateKeyPem: privPem, publicKeyPem: pubPem } }),
      /SILENT_OMISSION_FORBIDDEN/,
    );

    // Caller tries to mark withholding a required check as isRequiredEvidence: false -> server MUST upgrade to true!
    const auth = { recipientScope: 'org-b', exportedBy: 'owner-a',
      redactions: [{ target: 'cost_units' as const, reason: 'commercial terms' }],
      signer: { signerId: 'org-a', privateKeyPem: privPem } };
    const renamed = { ...signed, signer: { ...signed.signer, id: 'different-label' } };
    const renamedResult = verifyDeliveryRecordCrossOrg(renamed, { trustedPublicKeys: [pubPem], now: '2026-12-29T12:00:00Z' });
    assert.match(renamedResult.trusted_signer_id!, /^[0-9a-f]{64}$/);
    assert.throws(() => createRedactedDeliveryExport({ ...signed, signature: '00'.repeat(64) }, auth), /SOURCE_UNVERIFIED/);
    assert.throws(() => createRedactedDeliveryExport(signed, { ...auth, trustedSourcePublicKeys: [] }), /SOURCE_UNVERIFIED/);
    const optional = createRedactedDeliveryExport(signed, auth);
    assert.throws(() => createRedactedDeliveryExport(optional, auth), /ALREADY_APPLIED/);
    assert.equal(verifyDeliveryRecordCrossOrg(optional, {
      trustedPublicKeys: [pubPem], now: '2026-12-29T12:00:00Z',
    }).overall_acceptable, true);

    const withheld = createRedactedDeliveryExport(signed, {
      recipientScope: 'org-b',
      exportedBy: 'owner-a',
      redactions: [{ target: 'check:chk_req', reason: 'Withheld test log', isRequiredEvidence: false }],
      signer: { signerId: 'org-a', privateKeyPem: privPem, publicKeyPem: pubPem },
    });
    assert.equal(withheld.redaction_manifest?.source_record_sha256, signed.record.record_sha256);
    assert.equal(withheld.redaction_manifest?.omissions[0]?.is_required_evidence, true, 'Required check omission must be forced to is_required_evidence=true');
    const vWithheld = verifyDeliveryRecordCrossOrg(withheld, { trustedPublicKeys: [pubPem], now: '2026-12-29T12:00:00Z' });
    assert.equal(vWithheld.verdicts.integrity, 'verified');
    assert.equal(vWithheld.verdicts.coverage, 'incomplete_omissions');
    assert.equal(vWithheld.overall_acceptable, false);
    assert.ok(vWithheld.reason_codes.includes('DELIVERY_EVIDENCE_WITHHELD'));
  }
  console.log('  PASS 2 [CI-FIXTURE] Redacted recipient export enforces SILENT_OMISSION_FORBIDDEN, source_record_sha256 & required-check upgrade');

  // 3. Independent Pure-Stdlib Python Verifier unittest + exact vector parity
  const pythonBin = findPythonBinary();
  execFileSync(pythonBin, ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_delivery_record.py', '-v'], {
    cwd: PYTHON_SDK_DIR,
    stdio: 'pipe',
    windowsHide: true,
    env: { ...process.env, PYTHONPATH: PYTHON_SDK_DIR },
  });
  console.log('  PASS 3 [NATIVE-CANDIDATE] Independent pure-stdlib Python verifier passed all Delivery Record v1.0 conformance & CLI tests');

  // 4. Live CLI parity: Node `verify-delivery-cli.ts` vs Python `python -m agent_os_bridge.delivery_record`
  const workDir = mkdtempSync(join(tmpdir(), 'aos-phase53-cli-'));
  try {
    const keyFile = join(workDir, 'trusted-org-a.pem');
    const validFile = join(workDir, 'valid-delivery.json');
    const tamperedFile = join(workDir, 'tampered-delivery.json');
    const withheldFile = join(workDir, 'withheld-delivery.json');
    const validVec = vecDoc.vectors.find((v) => v.id === 'DR-01-valid-trusted')!;
    const tamperedVec = vecDoc.vectors.find((v) => v.id === 'DR-04-tampered-bytes')!;
    const withheldVec = vecDoc.vectors.find((v) => v.id === 'DR-07-redacted-withheld-required')!;

    writeFileSync(keyFile, validVec.trustedPublicKeys[0]!, 'utf8');
    writeFileSync(validFile, JSON.stringify(validVec.envelope, null, 2), 'utf8');
    writeFileSync(tamperedFile, JSON.stringify(tamperedVec.envelope, null, 2), 'utf8');
    writeFileSync(withheldFile, JSON.stringify(withheldVec.envelope, null, 2), 'utf8');

    const tsValidJson = JSON.parse(
      execFileSync(process.execPath, [TSX_CLI, VERIFY_CLI, validFile, '--trusted-key', keyFile, '--now', validVec.now, '--json'], {
        encoding: 'utf8',
        stdio: 'pipe',
        windowsHide: true,
      }),
    ) as { overall_acceptable: boolean; verdicts: Record<string, string>; reason_codes: string[] };

    const pyValidJson = JSON.parse(
      execFileSync(pythonBin, ['-m', 'agent_os_bridge.delivery_record', validFile, '--trusted-key', keyFile, '--now', validVec.now, '--json'], {
        cwd: PYTHON_SDK_DIR,
        encoding: 'utf8',
        stdio: 'pipe',
        windowsHide: true,
        env: { ...process.env, PYTHONPATH: PYTHON_SDK_DIR },
      }),
    ) as { overall_acceptable: boolean; verdicts: Record<string, string>; reason_codes: string[] };

    assert.equal(tsValidJson.overall_acceptable, true);
    assert.deepEqual(tsValidJson.verdicts, pyValidJson.verdicts, 'TS and Python CLI verdicts must match identically');

    // Negative CLI check (withheld required evidence -> non-zero exit + identical verdicts across TS & Python)
    for (const [label, filePath, expectedIntegrity, expectedCoverage] of [
      ['tampered', tamperedFile, 'tampered', 'complete'],
      ['withheld', withheldFile, 'verified', 'incomplete_omissions'],
    ] as const) {
      let tsOut = '';
      let tsExit = 0;
      try {
        tsOut = execFileSync(process.execPath, [TSX_CLI, VERIFY_CLI, filePath, '--trusted-key', keyFile, '--now', validVec.now, '--json'], {
          encoding: 'utf8',
          stdio: 'pipe',
          windowsHide: true,
        });
      } catch (err: any) {
        tsExit = Number(err.status ?? 1);
        tsOut = String(err.stdout ?? '');
      }
      assert.notEqual(tsExit, 0, `TS CLI must exit non-zero for ${label}`);

      let pyOut = '';
      let pyExit = 0;
      try {
        pyOut = execFileSync(pythonBin, ['-m', 'agent_os_bridge.delivery_record', filePath, '--trusted-key', keyFile, '--now', validVec.now, '--json'], {
          cwd: PYTHON_SDK_DIR,
          encoding: 'utf8',
          stdio: 'pipe',
          windowsHide: true,
          env: { ...process.env, PYTHONPATH: PYTHON_SDK_DIR },
        });
      } catch (err: any) {
        pyExit = Number(err.status ?? 1);
        pyOut = String(err.stdout ?? '');
      }
      assert.notEqual(pyExit, 0, `Python CLI must exit non-zero for ${label}`);
      const tsParsed = JSON.parse(tsOut);
      const pyParsed = JSON.parse(pyOut);
      assert.equal(tsParsed.verdicts.integrity, expectedIntegrity);
      assert.equal(tsParsed.verdicts.coverage, expectedCoverage);
      assert.deepEqual(tsParsed.verdicts, pyParsed.verdicts, `TS & Python CLI mismatch on ${label}`);
    }

    // Hardlink refusal test (works reliably on both Linux and Windows NTFS!)
    const hardlinkFile = join(workDir, 'hardlinked-delivery.json');
    linkSync(validFile, hardlinkFile);
    let hardlinkBlocked = false;
    try {
      execFileSync(process.execPath, [TSX_CLI, VERIFY_CLI, hardlinkFile, '--trusted-key', keyFile, '--now', validVec.now, '--json'], {
        encoding: 'utf8',
        stdio: 'pipe',
        windowsHide: true,
      });
    } catch (err: any) {
      const combined = `${String(err.stdout ?? '')}${String(err.stderr ?? '')}`;
      hardlinkBlocked = combined.includes('HARDLINK_INPUT_FORBIDDEN');
    }
    assert.equal(hardlinkBlocked, true, 'TS CLI must refuse hardlinked envelope input');

    // Optional symlink refusal test (skip gracefully on Windows if unprivileged symlink creation is disabled)
    const symlinkFile = join(workDir, 'symlinked-delivery.json');
    let symlinkCreated = false;
    try {
      symlinkSync(validFile, symlinkFile);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      let symBlocked = false;
      try {
        execFileSync(process.execPath, [TSX_CLI, VERIFY_CLI, symlinkFile, '--trusted-key', keyFile, '--now', validVec.now, '--json'], {
          encoding: 'utf8',
          stdio: 'pipe',
          windowsHide: true,
        });
      } catch (err: any) {
        const combined = `${String(err.stdout ?? '')}${String(err.stderr ?? '')}`;
        symBlocked = combined.includes('SYMLINK_INPUT_FORBIDDEN');
      }
      assert.equal(symBlocked, true, 'TS CLI must refuse symlinked envelope input');
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  console.log('  PASS 4 [NATIVE-CANDIDATE] Standalone TS & Python CLIs emit identical 4-verdict JSON, exit codes & hardlink/symlink guards');

  console.log('\nPhase 53 (Sprint 53.0.1) — ALL 4/4 CHECKS PASSED.\n');
}

main().catch((err) => {
  console.error('[verify-phase53-delivery-verifier] FAILED:', err);
  process.exit(1);
});
