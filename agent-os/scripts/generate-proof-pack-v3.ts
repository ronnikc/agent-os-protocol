#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 62 / Sprint 62.0.3 (`V9-23`) — Local Proof Pack v3 witness generator with a one-use example key.
 *
 * Generates strictly public, secret-free, offline-verifiable Proof Pack v3 witness artifacts
 * in a fresh private temporary directory (never writing the private key to disk):
 *   - `v9-proof-pack-witness-key.pub.pem` (public SPKI PEM only — example key, never production)
 *   - `v9-software-fleet-delivery-record-v1.1.json` (Track A Software Fleet Delivery Record v1.1)
 *   - `v9-noncode-fleet-delivery-record-v1.1.json` (Track B Printed Shipping Boxes Fleet Delivery Record v1.1)
 *   - `v9-noncode-fleet-redacted-v1.1.json` (Track B recipient-redacted Delivery Record v1.1 omitting internal filenames)
 *   - `v9-matched-trials-report-v1.json` (Hash-pinned 20-trial v8.0.0 vs v9.0.0 matched report)
 */

import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  evaluateV9MatchedTrialsSuite,
  runPhase62NonCodeFleetProof,
  type DeliveryEnvelopeSigningIdentity,
} from '../../packages/protocol-core/src/index.js';
import { runPhase62SoftwareFleetProof } from './phase62-software-fleet-proof.js';

const ROOT = resolve(process.cwd());
const WITNESS_ISO = '2027-01-02T12:00:00.000Z'; // Fixed fixture clock, not a production signing timestamp.

async function main(): Promise<void> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const signer: DeliveryEnvelopeSigningIdentity = {
    signerId: 'phase62-example-only',
    privateKeyPem,
    publicKeyPem,
  };

  // 1. Track A — Clean-machine Software Fleet Proof (Delivery Record v1.1)
  const trackA = await runPhase62SoftwareFleetProof(signer, { now: WITNESS_ISO });

  // 2. Track B — Non-Code Printed Shipping Boxes Peer-to-Peer + Adversarial Debate Fleet Proof
  const trackB = runPhase62NonCodeFleetProof(signer, { now: WITNESS_ISO, forbiddenCheckoutDirs: [ROOT] });

  // 3. Hash-Pinned 20-Trial v8.0.0 vs v9.0.0 Matched Report
  const trialsRawJson = readFileSync(join(ROOT, 'spec', 'conformance', 'v9-matched-trials-20.json'), 'utf8');
  const trialsReport = evaluateV9MatchedTrialsSuite(trialsRawJson);

  const outDir = mkdtempSync(join(tmpdir(), 'aos-phase62-samples-'));
  const outputs: Record<string, string> = {
    'v9-proof-pack-witness-key.pub.pem': publicKeyPem.replace(/\r\n/g, '\n'),
    'v9-software-fleet-delivery-record-v1.1.json': JSON.stringify(trackA.completeEnvelope, null, 2) + '\n',
    'v9-noncode-fleet-delivery-record-v1.1.json': JSON.stringify(trackB.completeEnvelope, null, 2) + '\n',
    'v9-noncode-fleet-redacted-v1.1.json': JSON.stringify(trackB.redactedEnvelope, null, 2) + '\n',
    'v9-matched-trials-report-v1.json': JSON.stringify(trialsReport, null, 2) + '\n',
  };

  const hashes: Record<string, string> = {};
  for (const [name, content] of Object.entries(outputs)) {
    const normalized = content.replace(/\r\n/g, '\n');
    writeFileSync(join(outDir, name), normalized, 'utf8');
    hashes[name] = createHash('sha256').update(normalized, 'utf8').digest('hex');
  }
  const spkiDer = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  const spkiSha256 = createHash('sha256').update(spkiDer).digest('hex');

  console.log(JSON.stringify({ outDir, spkiSha256, hashes }, null, 2));
}

main().catch((err) => {
  console.error('[generate-proof-pack-v3] FAILED:', err);
  process.exit(1);
});
