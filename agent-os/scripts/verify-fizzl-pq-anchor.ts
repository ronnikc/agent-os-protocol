// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/** Offline FZTI v4 interoperability replay. Public anchor and cosignature by Fizzl (fizzl.eu). */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  PQ_ATTESTATION_ARTIFACT_DOMAIN_PREFIX,
  PQ_COSIGNATURE_DOMAIN_PREFIX,
  PQ_COSIGNATURE_INVALID_CODE,
  PQ_DIGEST_BINDING_MISMATCH_CODE,
  PQ_DOWNGRADE_REJECTED_CODE,
  UNTRUSTED_PQ_SIGNER_CODE,
  verifyPqArtifactCosignature,
  type PqArtifactCosignatureEnvelope,
} from '@agent-os-protocol/protocol-core';
import {
  createMlDsa65Provider,
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
} from '@agent-os-protocol/pq-crypto';

// Snapshot pins from the 19 Dec transaction and published signer. Never trust a key
// solely because its fingerprint agrees with the keyId in the same response.
const TX = 'dac3f047dfee821996b9603114416b51ee5a28ab81c882ff3cdb6c0201e23bf6';
const DATA_SHA256 = 'e9b8f488efac1503afe5adf3afdc23e781d05e966b90f4bd5ec1be6fd07b3453';
const KEY_ID = '4ea8590d7bd6192ef58fac7a5e530639bb090e63d125aa44572df98ed2d7965a';
const fixture = new URL('../../spec/v1.2/vectors/fizzl-fzti-v4-2026-12-19.json', import.meta.url);
const { registerData, anchor } = JSON.parse(readFileSync(fixture, 'utf8')) as {
  registerData: { network: string; blockHeight: number; tx: string; dataHex: string };
  anchor: {
    kind: string;
    day: string;
    root: string;
    tx: string;
    pq_cosignature: PqArtifactCosignatureEnvelope & { keyId: string };
  };
};

function decodeBase64Url(value: string, size: number): Buffer {
  const bytes = Buffer.from(value, 'base64url');
  assert.equal(bytes.length, size);
  assert.equal(bytes.toString('base64url'), value, 'Expected canonical unpadded base64url');
  return bytes;
}

// This capture uses a single CBOR text string with a one-byte length (0x78, 0xfa).
// Pin the original RegisterData bytes, including framing, before reading the JSON.
assert.equal(registerData.network, 'mainnet');
assert.equal(registerData.blockHeight, 55_768_404);
assert.equal(registerData.tx, TX);
assert.equal(anchor.tx, TX);
assert.equal(anchor.kind, 'trust');
assert.match(registerData.dataHex, /^78fa[0-9a-f]{500}$/);
const data = Buffer.from(registerData.dataHex, 'hex');
assert.equal(createHash('sha256').update(data).digest('hex'), DATA_SHA256, 'RegisterData snapshot');
const record = JSON.parse(data.subarray(2).toString('utf8')) as {
  FZTI: number; index: string; day: string; records: number; root: string; pq: string;
};
assert.equal(record.FZTI, 4);
assert.equal(record.index, 'x402 Trust Index');
assert.equal(record.records, 133_830);
assert.equal(record.day, '2026-12-19');
assert.equal(anchor.day, record.day);
assert.match(record.root, /^[0-9a-f]{64}$/);
assert.equal(anchor.root, record.root);

const envelope = anchor.pq_cosignature;
assert.equal(envelope.algorithm, 'ML-DSA-65');
assert.equal(envelope.nistFips, 'FIPS-204');
assert.equal(envelope.keyId, KEY_ID);
assert.equal(envelope.classicalPayloadDigest, record.root);
decodeBase64Url(envelope.publicKeyBase64Url, ML_DSA_65_PUBLIC_KEY_BYTES);
const signature = decodeBase64Url(envelope.signatureBase64Url, ML_DSA_65_SIGNATURE_BYTES);

// The commitment hashes binary bytes. The artifact verifier separately verifies
// the signature over the UTF-8 attestation prefix plus the lowercase hex root.
function checkBinding(pq: string, signatureBytes: Buffer): void {
  const digest = createHash('sha256').update(Buffer.from(record.root, 'hex')).update(signatureBytes).digest('hex');
  assert.equal(digest, pq, 'FZTI v4 commitment mismatch');
}
checkBinding(record.pq, signature);
const policy = {
  pqProvider: createMlDsa65Provider(),
  productionMode: true,
  requirePq: true,
  trustedPqKeyHashes: [KEY_ID],
};
const verify = (value: PqArtifactCosignatureEnvelope | undefined, options = policy) =>
  verifyPqArtifactCosignature(record.root, PQ_ATTESTATION_ARTIFACT_DOMAIN_PREFIX, value, options);
const result = await verify(envelope);
assert.equal(result.valid, true, result.reason);
assert.equal(result.pqVerified, true);
assert.equal(result.pqKeySha256, KEY_ID);

// Check each layer in isolation so a checksum failure cannot mask a skipped signature check.
const changed = Buffer.from(signature);
changed[0] ^= 1;
assert.throws(() => checkBinding('00'.repeat(32), signature), /commitment mismatch/);
assert.throws(() => checkBinding(record.pq, changed), /commitment mismatch/);
const refusals = [
  [await verify({ ...envelope, signatureBase64Url: changed.toString('base64url') }), PQ_COSIGNATURE_INVALID_CODE],
  [await verify({ ...envelope, domainPrefix: PQ_COSIGNATURE_DOMAIN_PREFIX }), PQ_COSIGNATURE_INVALID_CODE],
  [await verify({ ...envelope, classicalPayloadDigest: '00'.repeat(32) }), PQ_DIGEST_BINDING_MISMATCH_CODE],
  [await verify(envelope, { ...policy, trustedPqKeyHashes: ['00'.repeat(32)] }), UNTRUSTED_PQ_SIGNER_CODE],
  [await verify(undefined), PQ_DOWNGRADE_REJECTED_CODE],
] as const;
for (const [rejected, code] of refusals) {
  assert.equal(rejected.valid, false, code);
  assert.equal(rejected.pqVerified, false, code);
  assert.equal(rejected.code, code);
}

console.log('[PASS] Fizzl (fizzl.eu) FZTI v4, 2026-12-19 | offline RegisterData + ML-DSA-65 + 7 negative controls');
