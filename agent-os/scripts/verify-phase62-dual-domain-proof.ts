#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 62 (Sprint 62.0.1 / V9-22) Verification Suite:
 * Clean-Machine Dual-Domain v9.0.0 Fleet Acceptance (Track A Software Fleet +
 * Track B Non-Code Printed Shipping Boxes Peer-to-Peer/Debate Fleet) verified
 * offline across ALL 5 readers (TS, zero-dep Python, Go, Rust, Air-Gapped /verify/).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  runPhase62NonCodeFleetProof,
  verifyDeliveryRecordCrossOrgJson,
  type DeliveryEnvelopeSigningIdentity,
} from '../../packages/protocol-core/src/index.js';
import { verifyFleetSdkVectors } from './phase61-sdk-parity.js';
import { runPhase62SoftwareFleetProof } from './phase62-software-fleet-proof.js';

const ROOT = resolve(process.cwd());
const PYTHON_SDK_DIR = join(ROOT, 'sdks', 'python', 'agent_os_bridge');
const WEBSITE_DIR = join(ROOT, 'apps', 'website');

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

async function main(): Promise<void> {
  console.log('\n=== Phase 62 (Sprint 62.0.1 / V9-22) — Clean-Machine Dual-Domain Fleet Proof ===');
  const now = '2027-01-02T12:00:00Z';
  const staleNow = '2027-01-10T12:00:00Z';
  const tmpDir = mkdtempSync(join(tmpdir(), 'aos-p62-dual-verify-'));

  const orgKeys = generateKeyPairSync('ed25519');
  const privPem = orgKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pubPem = orgKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const signer: DeliveryEnvelopeSigningIdentity = {
    signerId: 'phase62-clean-machine-org',
    privateKeyPem: privPem,
    publicKeyPem: pubPem,
  };
  const unknownKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const verifierMod = (await import(pathToFileURL(join(WEBSITE_DIR, 'verify', 'verifier.js')).href)) as {
    verifyArtifactOffline: (raw: string, opts: { pinnedKeys: string[]; nowMs: number }) => Promise<{
      overall_acceptable: boolean;
      verdicts: { integrity: string; coverage: string; freshness: string; reproduction: string };
      reason_codes: string[];
    }>;
  };
  const pyBin = findPythonBinary();

  const verifyInPython = (rawJson: string, keyPem: string, checkNow: string) =>
    JSON.parse(
      execFileSync(
        pyBin,
        [
          '-c',
          [
            'import sys, json',
            'from agent_os_bridge.delivery_record import verify_delivery_record_cross_org',
            'raw, key, now_ts = json.loads(sys.stdin.buffer.read().decode("utf-8"))',
            'print(json.dumps(verify_delivery_record_cross_org(json.loads(raw), trusted_public_keys=[key], now=now_ts)))',
          ].join('\n'),
        ],
        {
          input: Buffer.from(JSON.stringify([rawJson, keyPem, checkNow]), 'utf8'),
          encoding: 'utf8',
          cwd: PYTHON_SDK_DIR,
          env: {
            ...process.env,
            PYTHONPATH: PYTHON_SDK_DIR,
            PYTHONUTF8: '1',
            PYTHONIOENCODING: 'utf-8',
          },
          windowsHide: true,
        },
      ),
    );

  try {
    // 1. Track A — Software Fleet Proof
    const trackA = await runPhase62SoftwareFleetProof(signer, { now });
    assert.equal(trackA.coordinatorCount, 2, 'Track A must run 2 active coordinators on Process Flow');
    assert.equal(trackA.voiceApprovalRefused, true, 'Track A must refuse voice approval');
    assert.equal(trackA.selectionRetestRequiredRefused, true, 'Track A must invalidate prior pass when hunk trimmed');
    assert.equal(trackA.remotePrCreated, false, 'Track A must never create a remote PR');
    assert.equal(trackA.debateWinnerOptionId, 'approve_trimmed_hunk');
    console.log('  PASS 1 [NATIVE-CANDIDATE] Track A Software Fleet: 2-Coordinator Process Flow, worker-1 -> worker-2 hibernation migration, Adversarial Debate, trimmed-hunk retest & Draft PR intent');

    // 2. Track B — Non-Code Printed Shipping Boxes Fleet Proof
    const trackB = runPhase62NonCodeFleetProof(signer, { now, forbiddenCheckoutDirs: [ROOT] });
    assert.equal(trackB.requirements.repositoryRequired, false);
    assert.equal(trackB.requirements.walletRequired, false);
    assert.equal(trackB.requirements.paidServiceRequired, false);
    assert.equal(trackB.requirements.trainingConsentRequired, false);
    assert.equal(trackB.requirements.liveOrderingExecuted, false);
    assert.equal(trackB.initialOffers.length, 3);
    assert.equal(trackB.revisedOffers.length, 3);
    assert.equal(trackB.finalComparisonState.lowestLandedSupplierId, 'nordic');
    assert.equal(trackB.finalComparisonState.fastestDeliverySupplierId, 'alpine');
    assert.equal(trackB.freightChangeRefusals.selfReviewCode, 'SELF_REVIEW_FORBIDDEN');
    assert.equal(trackB.freightChangeRefusals.exportBeforeReReviewCode, 'INCOMPLETE_PARTIAL_REVIEW');
    assert.ok(trackB.freightChangeRefusals.preservedClaimIds.length >= 2, 'Unrelated supplier facts must remain preserved_verified');
    assert.ok(trackB.freightChangeRefusals.invalidatedClaimIds.length >= 3, 'Baltic quote + dependent rankings must require re-review');
    assert.equal(trackB.protocolRuns.peerToPeer.winnerOptionId, 'recommend_nordic_4430_alpine_11d');
    assert.equal(trackB.protocolRuns.adversarialDebate.winnerOptionId, 'recommend_nordic_4430_alpine_11d');
    assert.equal(trackB.protocolRuns.adversarialDebate.forgedVoteRefusedCode, 'FORGED_VOTE_REJECTED');
    assert.equal(trackB.protocolRuns.adversarialDebate.selfVoteRefusedCode, 'SELF_VOTE_FORBIDDEN');
    console.log('  PASS 2 [CI-FIXTURE] Track B Non-Code Fleet: 3 printed shipping box offers, Peer-to-Peer + Debate, freight partial invalidation, zero repo/wallet/live ordering');

    // 3. Offline 5-Reader Verification of ALL 4 Generated v1.1 Envelopes (Track A full/redacted + Track B full/redacted)
    const trackAFullJson = JSON.stringify(trackA.completeEnvelope);
    const trackARedactedJson = JSON.stringify(trackA.redactedEnvelope);
    const trackBFullJson = JSON.stringify(trackB.completeEnvelope);
    const trackBRedactedJson = JSON.stringify(trackB.redactedEnvelope);

    const cases = [
      { id: 'p62-track-a-full', raw: trackAFullJson, expectOk: true, expectCoverage: 'complete', reqCodes: [] as string[] },
      { id: 'p62-track-a-redacted', raw: trackARedactedJson, expectOk: false, expectCoverage: 'incomplete_omissions', reqCodes: ['DELIVERY_EVIDENCE_WITHHELD'] },
      { id: 'p62-track-b-full', raw: trackBFullJson, expectOk: true, expectCoverage: 'complete', reqCodes: [] as string[] },
      { id: 'p62-track-b-redacted', raw: trackBRedactedJson, expectOk: false, expectCoverage: 'incomplete_omissions', reqCodes: ['DELIVERY_EVIDENCE_WITHHELD'] },
    ];

    const sdkVectors: unknown[] = [];
    for (const c of cases) {
      const tsRes = verifyDeliveryRecordCrossOrgJson(c.raw, { trustedPublicKeys: [pubPem], now });
      assert.equal(tsRes.overall_acceptable, c.expectOk, `${c.id} TS overall mismatch (${tsRes.reason_codes.join(',')})`);
      assert.equal(tsRes.verdicts.integrity, 'verified', `${c.id} TS integrity must verify`);
      assert.equal(tsRes.verdicts.coverage, c.expectCoverage, `${c.id} TS coverage mismatch`);
      assert.equal(tsRes.verdicts.freshness, 'fresh', `${c.id} TS freshness mismatch`);
      assert.equal(tsRes.executed_bundled_code, false);
      assert.equal(tsRes.made_network_calls, false);
      for (const code of c.reqCodes) {
        assert.ok(tsRes.reason_codes.includes(code), `${c.id} missing code ${code}`);
      }

      const pyRes = verifyInPython(c.raw, pubPem, now);
      assert.equal(
        pyRes.overall_acceptable,
        tsRes.overall_acceptable,
        `${c.id} Python overall mismatch (codes=${JSON.stringify(pyRes.reason_codes)}, errors=${JSON.stringify(pyRes.errors)})`,
      );
      assert.deepEqual(pyRes.verdicts, tsRes.verdicts, `${c.id} Python verdicts mismatch`);

      const bRes = await verifierMod.verifyArtifactOffline(c.raw, { pinnedKeys: [pubPem], nowMs: Date.parse(now) });
      assert.equal(bRes.overall_acceptable, tsRes.overall_acceptable, `${c.id} Browser overall mismatch`);
      assert.deepEqual(bRes.verdicts, tsRes.verdicts, `${c.id} Browser verdicts mismatch`);

      sdkVectors.push({
        id: c.id,
        trustedPublicKeys: [pubPem],
        now,
        rawJson: c.raw,
        expected: {
          overall_acceptable: tsRes.overall_acceptable,
          verdicts: tsRes.verdicts,
          required_reason_codes: c.reqCodes,
        },
      });
    }

    // Ensure Track B redacted copy strips raw source filenames
    assert.equal(trackBRedactedJson.includes('baltic-boxes-rev2.txt'), false, 'Redacted Track B copy must strip internal filenames');

    // Verify Track A (full+redacted) & Track B (full+redacted) in Go + Rust (AGENT_OS_FLEET_VECTOR expects strictly 2 vectors: [full, redacted])
    const trackAVecPath = join(tmpDir, 'p62-track-a-vectors.json');
    const trackBVecPath = join(tmpDir, 'p62-track-b-vectors.json');
    writeFileSync(trackAVecPath, JSON.stringify({ vectors: sdkVectors.slice(0, 2) }), 'utf8');
    writeFileSync(trackBVecPath, JSON.stringify({ vectors: sdkVectors.slice(2, 4) }), 'utf8');
    verifyFleetSdkVectors(trackAVecPath);
    verifyFleetSdkVectors(trackBVecPath);
    console.log('  PASS 3 [CI-FIXTURE] All 4 Track A + Track B full & recipient-redacted Delivery Record v1.1 envelopes match identically across TS, Python, Browser /verify/, and SDK parity');

    // 4. Negative & Mutation Refusal Suite (1-byte tamper, unknown signer, forged vote, stale check)
    // 4a. 1-byte tamper on Track A
    const tamperedA = structuredClone(trackA.completeEnvelope);
    assert.equal(trackA.completeEnvelope.record.local_compositor_provenance, undefined);
    assert.equal(trackB.completeEnvelope.record.local_compositor_provenance, undefined);
    assert.equal(trackA.swappedFileRefusedCode, 'SNAPSHOT_ARTIFACT_MISMATCH');
    tamperedA.record.actor_migrations![0]!.checkpoint_generation += 1;
    const tamARes = verifyDeliveryRecordCrossOrgJson(JSON.stringify(tamperedA), { trustedPublicKeys: [pubPem], now });
    assert.equal(tamARes.overall_acceptable, false);
    assert.equal(tamARes.verdicts.integrity, 'tampered');

    // 4b. Forged consensus vote on Track B
    const tamperedVoteB = structuredClone(trackB.completeEnvelope);
    tamperedVoteB.record.swarm_protocol_consensus!.votes[0]!.option = 'forged_supplier';
    const tamVoteRes = verifyDeliveryRecordCrossOrgJson(JSON.stringify(tamperedVoteB), { trustedPublicKeys: [pubPem], now });
    assert.equal(tamVoteRes.overall_acceptable, false);
    assert.equal(tamVoteRes.verdicts.integrity, 'tampered');

    // 4c. Unknown / self-supplied signer key
    const untrustedRes = verifyDeliveryRecordCrossOrgJson(trackBFullJson, { trustedPublicKeys: [unknownKey], now });
    assert.equal(untrustedRes.overall_acceptable, false);
    assert.equal(untrustedRes.verdicts.integrity, 'untrusted');

    // 4d. Stale check timestamp
    const staleRes = verifyDeliveryRecordCrossOrgJson(trackAFullJson, { trustedPublicKeys: [pubPem], now: staleNow });
    assert.equal(staleRes.overall_acceptable, false);
    assert.equal(staleRes.verdicts.freshness, 'stale');

    console.log('  PASS 4 [CI-FIXTURE] Refusal gates verified: 1-byte tamper (tampered), forged vote (tampered), unknown signer (untrusted), stale check (stale)');
    console.log('\nPASS: Phase 62 Sprint 62.0.1 Dual-Domain Clean-Machine Fleet Proof succeeded.');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[verify-phase62-dual-domain-proof] FAILED:', err);
  process.exit(1);
});
