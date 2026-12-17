// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifier: x402 `buyer-requirements` & `concordium-buyer-proof` (v1 & v2)
 * (`@agent-os-protocol/concordium-commerce` — second implementation for `x402-foundation/x402#4182`).
 *
 * Proves deterministically offline:
 *  1. Parses the exact multi-network `PaymentRequired` from `extension-buyer-requirements.md`
 *     (Base `eip155:8453` + Concordium Mainnet `ccd:9dd9ca4d...`).
 *  2. Computes byte-exact SHA-256 v1 (`payer-account`) and v2 (`origin+payer` / `payer-key`)
 *     challenges, including CAIP-2 -> mainnet/testnet mapping and lowercase origin/EVM address rules.
 *  3. Maps all 5 normative facts (`adult`, `eu-residence`, `eu-nationality`, `id-document-valid`,
 *     `outside-embargo`) to Concordium `AtomicStatementV2` statements in UTC and rejects incomplete coverage.
 *  4. Enforces SSRF & same-origin guardrails on `binding: "request"` `challenge.url`.
 *  5. Enforces linkability consent (`BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED`) before disclosing a
 *     `concordium-buyer-proof` credential ID to an unapproved origin.
 *  6. Echoes `buyer-requirements` verbatim & attaches valid v1 (Concordium) and v2 (Base `eip155:8453`
 *     `origin+payer` and `payer-key`) `concordium-buyer-proof` envelopes to `PaymentPayload`.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  attachBuyerProofToPaymentPayload,
  buildConcordiumBuyerProofStatements,
  BUYER_PROOF_CHAIN_VERIFIER_REQUIRED_CODE,
  BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE,
  BUYER_PROOF_INVALID_CODE,
  BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED_CODE,
  computeConcordiumBuyerProofChallengeV1,
  computeConcordiumBuyerProofChallengeV2,
  CONCORDIUM_BUYER_PROOF_INFO_TYPE,
  CONCORDIUM_MAINNET_GENESIS_CAIP2,
  derivePayerAddressFromBuyerProofKey,
  evaluateAssuranceMinimumLevel,
  isValidRfc3339DateTime,
  parseBuyerRequirementsFrom402,
  validateConcordiumBuyerProofEnvelopeStructure,
  verifyConcordiumBuyerProofEnvelope,
  verifyConcordiumBuyerProofStatementsCoverFacts,
  X402_BUYER_REQUIREMENTS_EXTENSION_KEY,
  X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY,
  type ConcordiumBuyerProofPayerKey,
  type X402BuyerProofMinimumLevel,
  type X402PaymentRequiredLike,
} from '@agent-os-protocol/concordium-commerce';

async function run(): Promise<void> {
  // 1. Parse exact multi-network PaymentRequired from extension-buyer-requirements.md
  const multiNetwork402: X402PaymentRequiredLike = {
    x402Version: 2,
    resource: { url: 'https://api.example.com/v1/age-gated-data' },
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:8453',
        amount: '10000',
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
        maxTimeoutSeconds: 60,
      },
      {
        scheme: 'exact',
        network: CONCORDIUM_MAINNET_GENESIS_CAIP2,
        amount: '1000000',
        asset: 'CCD',
        payTo: '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW',
        maxTimeoutSeconds: 60,
        extra: { feePayer: '3JzqJH2FqYk9J8HjX3rJ6cH2xw6sQJ5dXfLw2v7Uo5W8x9Qk2s' },
      },
    ],
    extensions: {
      [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: {
        info: {
          facts: ['adult', 'eu-residence', 'outside-embargo'],
          accepted: [
            {
              proof: X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY,
              version: 1,
              binding: 'payer-account',
              verifier: 'facilitator',
              networks: [CONCORDIUM_MAINNET_GENESIS_CAIP2],
              issuers: { network: CONCORDIUM_MAINNET_GENESIS_CAIP2, identityProviders: [0, 1] },
            },
            {
              proof: X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY,
              version: 2,
              binding: 'origin+payer',
              verifier: 'seller',
              networks: ['eip155:8453'],
              issuers: { network: CONCORDIUM_MAINNET_GENESIS_CAIP2 },
            },
          ],
        },
      },
    },
  };

  const parsed = parseBuyerRequirementsFrom402(multiNetwork402);
  assert.equal(parsed.present, true);
  assert.equal(parsed.valid, true);
  if (!parsed.present || !parsed.valid) throw new Error('expected valid parse');
  assert.deepEqual(parsed.info.facts, ['adult', 'eu-residence', 'outside-embargo']);

  // Reject unknown fact fail-closed
  const badFact402 = structuredClone(multiNetwork402);
  (badFact402.extensions![X402_BUYER_REQUIREMENTS_EXTENSION_KEY] as { info: { facts: string[] } }).info.facts.push('credit-score-over-700');
  const badFactRes = parseBuyerRequirementsFrom402(badFact402);
  assert.equal(badFactRes.valid, false);

  // 2. Exact SHA-256 v1 and v2 challenges (normative strings + lowercasing rules)
  const acct = '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW';
  const expectedV1 = createHash('sha256')
    .update(`concordium-x402-buyer-proof:v1|mainnet|${acct}`, 'utf8')
    .digest('hex');
  assert.equal(computeConcordiumBuyerProofChallengeV1(CONCORDIUM_MAINNET_GENESIS_CAIP2, acct), expectedV1);

  const mixedCaseBaseAddr = '0x857b06519E91E3a54538791bdbb0e22373E36B66';
  const expectedV2 = createHash('sha256')
    .update(
      `concordium-x402-buyer-proof:v2|mainnet|https://api.example.com|eip155:8453|${mixedCaseBaseAddr.toLowerCase()}`,
      'utf8',
    )
    .digest('hex');
  assert.equal(
    computeConcordiumBuyerProofChallengeV2({
      network: CONCORDIUM_MAINNET_GENESIS_CAIP2,
      origin: 'HTTPS://API.EXAMPLE.COM/v1/age-gated-data',
      payerNetwork: 'eip155:8453',
      payerAddress: mixedCaseBaseAddr,
    }),
    expectedV2,
  );

  // 3. All 5 facts -> Concordium AtomicStatementV2 statements in UTC + negative coverage check
  const fixedUtc = new Date('2026-12-12T00:05:00.000Z');
  const all5Facts = ['adult', 'eu-residence', 'eu-nationality', 'id-document-valid', 'outside-embargo'] as const;
  const stmts = buildConcordiumBuyerProofStatements(all5Facts, fixedUtc);
  assert.equal(stmts.length, 6, 'outside-embargo emits both nationality and countryOfResidence AttributeNotInSet');
  const fullCoverage = verifyConcordiumBuyerProofStatementsCoverFacts(stmts, all5Facts, fixedUtc);
  assert.equal(fullCoverage.ok, true);

  // Drop one outside-embargo statement -> must fail closed
  const partialStmts = stmts.slice(0, -1);
  const partialCoverage = verifyConcordiumBuyerProofStatementsCoverFacts(partialStmts, all5Facts, fixedUtc);
  assert.equal(partialCoverage.ok, false);
  if (!partialCoverage.ok) assert.deepEqual(partialCoverage.missingFacts, ['outside-embargo']);

  // 4. SSRF & cross-origin guardrails on binding="request" challenge.url
  const ssrf402: X402PaymentRequiredLike = {
    x402Version: 2,
    resource: { url: 'https://api.example.com/v1/resource' },
    extensions: {
      [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: {
        info: {
          facts: ['adult'],
          accepted: [
            {
              proof: 'custom-request-proof',
              binding: 'request',
              verifier: 'seller',
              challenge: { url: 'http://169.254.169.254/latest/meta-data/' },
            },
          ],
        },
      },
    },
  };
  const ssrfRes = parseBuyerRequirementsFrom402(ssrf402);
  assert.equal(ssrfRes.valid, false);
  if (!ssrfRes.valid) assert.equal(ssrfRes.code, BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE);

  // 5. Linkability consent guard blocks unapproved new origin fail-closed
  const blockedConsent = await attachBuyerProofToPaymentPayload({
    paymentRequired: multiNetwork402,
    paymentPayload: { x402Version: 2, accepted: { network: 'eip155:8453' } },
    resourceUrl: 'https://api.example.com/v1/age-gated-data',
    payerAddress: mixedCaseBaseAddr,
    proofProvider: () => null,
  });
  assert.equal(blockedConsent.ok, false);
  if (!blockedConsent.ok) {
    assert.equal(blockedConsent.code, BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED_CODE);
  }

  // 6a. End-to-end v1 (Concordium payer-account) attachment + echo + verification
  const v1Attached = await attachBuyerProofToPaymentPayload({
    paymentRequired: multiNetwork402,
    paymentPayload: { x402Version: 2, accepted: { network: CONCORDIUM_MAINNET_GENESIS_CAIP2 } },
    resourceUrl: 'https://api.example.com/v1/age-gated-data',
    payerAddress: acct,
    trustedLinkableOrigins: ['https://api.example.com'],
    referenceDate: fixedUtc,
    proofProvider: (req) => ({
      type: CONCORDIUM_BUYER_PROOF_INFO_TYPE,
      version: 1,
      network: req.concordiumNetwork,
      account: req.payerAddress,
      presentation: {
        presentationContext: req.challenge,
        verifiableCredential: [{ id: 'did:ccd:mainnet:cred:01' }],
        proof: { type: 'ConcordiumZKProof2022' },
      },
      created: fixedUtc.toISOString(),
    }),
  });
  assert.equal(v1Attached.ok, true);
  if (!v1Attached.ok) throw new Error('v1 attach failed');
  assert.equal(v1Attached.challenge, expectedV1);
  assert.deepEqual(
    v1Attached.paymentPayload.extensions?.[X402_BUYER_REQUIREMENTS_EXTENSION_KEY],
    multiNetwork402.extensions?.[X402_BUYER_REQUIREMENTS_EXTENSION_KEY],
    'buyer-requirements must be echoed verbatim in PaymentPayload.extensions',
  );
  assert.ok(v1Attached.paymentPayload.extensions?.[X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY]);

  // 6b. End-to-end v2 cross-chain (Base eip155:8453 origin+payer) attachment + verification
  const v2Attached = await attachBuyerProofToPaymentPayload({
    paymentRequired: multiNetwork402,
    paymentPayload: { x402Version: 2, accepted: { network: 'eip155:8453' } },
    resourceUrl: 'https://api.example.com/v1/age-gated-data',
    payerAddress: mixedCaseBaseAddr,
    allowLinkableProofDisclosure: true,
    referenceDate: fixedUtc,
    proofProvider: (req) => ({
      type: CONCORDIUM_BUYER_PROOF_INFO_TYPE,
      version: 2,
      network: req.concordiumNetwork,
      origin: req.resourceOrigin,
      payer: {
        network: req.paymentNetwork,
        address: req.payerAddress.toLowerCase(),
      },
      presentation: {
        presentationContext: req.challenge,
        verifiableCredential: [{ id: 'did:ccd:mainnet:cred:01' }],
        proof: { type: 'ConcordiumZKProof2022' },
      },
    }),
  });
  assert.equal(v2Attached.ok, true);
  if (!v2Attached.ok) throw new Error('v2 attach failed');
  assert.equal(v2Attached.challenge, expectedV2);

  // Verify wrong origin fails closed (cross-seller replay protection)
  const v2ProofInfo = (
    v2Attached.paymentPayload.extensions?.[X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY] as { info: unknown }
  ).info as Parameters<typeof verifyConcordiumBuyerProofEnvelope>[0]['proofInfo'];
  const replayCheck = await verifyConcordiumBuyerProofEnvelope({
    requirements: parsed.info,
    paymentNetwork: 'eip155:8453',
    payerAddress: mixedCaseBaseAddr,
    resourceOrigin: 'https://other-seller.example.org',
    proofInfo: v2ProofInfo,
    referenceDate: fixedUtc,
  });
  assert.equal(replayCheck.valid, false);
  if (!replayCheck.valid) assert.equal(replayCheck.code, BUYER_PROOF_INVALID_CODE);

  // 6. Cross-implementation fixed golden challenge vectors locked with Fizzl / x402#4182
  assert.equal(
    computeConcordiumBuyerProofChallengeV1('mainnet', '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW'),
    '76d655feba3d50015bc4df00e3fdf6b010b2ab25d6d3528a7592fd8c444a5a2c',
  );
  assert.equal(
    computeConcordiumBuyerProofChallengeV2({
      network: 'mainnet',
      origin: 'https://api.example.com',
      payerNetwork: 'eip155:8453',
      payerAddress: '0x857b06519e91e3a54538791bdbb0e22373e36b66',
    }),
    '9856d5040622f0c7db8610e4e8a396bebebdde6f440ee494df5ec1ebd533192b',
  );

  // 7. Structural-only vs fail-closed on-chain chainVerifier enforcement
  const structCheck = validateConcordiumBuyerProofEnvelopeStructure({
    requirements: parsed.info,
    paymentNetwork: 'eip155:8453',
    payerAddress: mixedCaseBaseAddr,
    resourceOrigin: 'https://api.example.com',
    proofInfo: v2ProofInfo,
    referenceDate: fixedUtc,
  });
  assert.equal(structCheck.structureValid, true);

  // Without chainVerifier, verifyConcordiumBuyerProofEnvelope MUST fail closed!
  const missingChainVerifier = await verifyConcordiumBuyerProofEnvelope({
    requirements: parsed.info,
    paymentNetwork: 'eip155:8453',
    payerAddress: mixedCaseBaseAddr,
    resourceOrigin: 'https://api.example.com',
    proofInfo: v2ProofInfo,
    referenceDate: fixedUtc,
  });
  assert.equal(missingChainVerifier.valid, false);
  if (!missingChainVerifier.valid) {
    assert.equal(missingChainVerifier.code, BUYER_PROOF_CHAIN_VERIFIER_REQUIRED_CODE);
  }

  // A temporary verifier outage must remain distinct from an invalid credential.
  const offlineVerifier = await verifyConcordiumBuyerProofEnvelope({
    requirements: parsed.info,
    paymentNetwork: 'eip155:8453',
    payerAddress: mixedCaseBaseAddr,
    resourceOrigin: 'https://api.example.com',
    proofInfo: v2ProofInfo,
    referenceDate: fixedUtc,
    chainVerifier: async () => {
      throw new Error('Mock node unavailable');
    },
  });
  assert.equal(offlineVerifier.valid, false);
  if (!offlineVerifier.valid) assert.equal(offlineVerifier.code, 'buyer_proof_verifier_unavailable');

  // With chainVerifier returning inactive credential -> fail closed
  const revokedCred = await verifyConcordiumBuyerProofEnvelope({
    requirements: parsed.info,
    paymentNetwork: 'eip155:8453',
    payerAddress: mixedCaseBaseAddr,
    resourceOrigin: 'https://api.example.com',
    proofInfo: v2ProofInfo,
    referenceDate: fixedUtc,
    chainVerifier: async () => ({
      presentationValid: true,
      credentialActive: false,
      accountOrCis8Bound: true,
      credentialIdentityProviderIndex: 0,
    }),
  });
  assert.equal(revokedCred.valid, false);
  if (!revokedCred.valid) assert.equal(revokedCred.code, BUYER_PROOF_INVALID_CODE);

  // With chainVerifier passing all 4 on-chain checks -> valid: true & chainVerified: true
  const verifiedOnChain = await verifyConcordiumBuyerProofEnvelope({
    requirements: parsed.info,
    paymentNetwork: 'eip155:8453',
    payerAddress: mixedCaseBaseAddr,
    resourceOrigin: 'https://api.example.com',
    proofInfo: v2ProofInfo,
    referenceDate: fixedUtc,
    chainVerifier: async () => ({
      presentationValid: true,
      credentialActive: true,
      accountOrCis8Bound: true,
      credentialIdentityProviderIndex: 0,
    }),
  });
  assert.equal(verifiedOnChain.valid, true);
  if (verifiedOnChain.valid) assert.equal(verifiedOnChain.chainVerified, true);

  // 8. PR #4767 schema alignment: minimumLevel { framework, level } + strict challenge XOR (url vs value+expiresAt)
  const validMinLevelAndInline = parseBuyerRequirementsFrom402({
    resource: { url: 'https://api.example.com/resource' },
    extensions: {
      [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: {
        info: {
          facts: ['adult'],
          accepted: [
            {
              proof: 'eudi-sd-jwt',
              binding: 'request',
              verifier: 'seller',
              minimumLevel: { framework: 'eidas', level: 'substantial' },
              challenge: { value: 'a1b2c3d4', expiresAt: '2026-12-17T00:00:00Z' },
            },
          ],
        },
      },
    },
  });
  assert.equal(validMinLevelAndInline.valid, true);
  if (validMinLevelAndInline.present && validMinLevelAndInline.valid) {
    assert.deepEqual(validMinLevelAndInline.info.accepted[0]?.minimumLevel, {
      framework: 'eidas',
      level: 'substantial',
    });
  }

  for (const badMinLevel of ['substantial', { framework: '', level: 'high' }, { framework: 'eidas' }, []]) {
    const res = parseBuyerRequirementsFrom402({
      resource: { url: 'https://api.example.com/resource' },
      extensions: {
        [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: {
          info: {
            facts: ['adult'],
            accepted: [
              {
                proof: 'eudi-sd-jwt',
                binding: 'request',
                verifier: 'seller',
                minimumLevel: badMinLevel,
                challenge: { url: 'https://api.example.com/x402/challenge' },
              },
            ],
          },
        },
      },
    });
    assert.equal(res.valid, false, `Invalid minimumLevel (${JSON.stringify(badMinLevel)}) must be rejected!`);
  }

  for (const badChallenge of [
    {},
    { url: 'https://api.example.com/x402/challenge', value: 'a1b2', expiresAt: '2026-12-17T00:00:00Z' },
    { url: 'https://api.example.com/x402/challenge', value: 'a1b2' },
    { url: 'https://api.example.com/x402/challenge', expiresAt: '2026-12-17T00:00:00Z' },
    { value: 'a1b2' },
    { expiresAt: '2026-12-17T00:00:00Z' },
    { value: 'a1b2', expiresAt: 'not-an-iso-date' },
    { value: 'a1b2', expiresAt: '2026-12-17' },
    { value: 'a1b2', expiresAt: '2026-02-30T00:00:00Z' },
    { value: 'a1b2', expiresAt: '2026-12-17T00:00:45' },
  ]) {
    const res = parseBuyerRequirementsFrom402({
      resource: { url: 'https://api.example.com/resource' },
      extensions: {
        [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: {
          info: {
            facts: ['adult'],
            accepted: [
              {
                proof: 'eudi-sd-jwt',
                binding: 'request',
                verifier: 'seller',
                challenge: badChallenge,
              },
            ],
          },
        },
      },
    });
    assert.equal(res.valid, false, `Invalid challenge XOR / RFC 3339 (${JSON.stringify(badChallenge)}) must be rejected!`);
  }

  // 9. Shared cross-language conformance fixture pack (spec/conformance/x402-buyer-requirements-4767-vectors.json)
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const fixturePath = resolve(scriptDir, '..', '..', 'spec', 'conformance', 'x402-buyer-requirements-4767-vectors.json');
  const fixturePack = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
    resourceUrl: string;
    challenges: Array<{
      id: string;
      version: 1 | 2;
      expectedHex: string;
      input: {
        network: string;
        account?: string;
        origin?: string;
        payer?: { network: string; address: string };
      };
    }>;
    requirements: Array<{
      id: string;
      info: unknown;
      expectedValid: boolean;
    }>;
    payerKeyDerivation: Array<{
      id: string;
      payerNetwork: string;
      key: ConcordiumBuyerProofPayerKey;
      expectedValid: boolean;
      expectedAddress?: string;
    }>;
    minimumLevelAssurance: Array<{
      id: string;
      required: X402BuyerProofMinimumLevel;
      actual: X402BuyerProofMinimumLevel | null;
      expectedValid: boolean;
    }>;
    countryAndUtcFacts: {
      euResidenceAccepted: string[];
      euResidenceRejected: string[];
      utcRolloverReferenceIso: string;
      expectedAdultUpperYyyymmdd: string;
      rejectedAdultUpperYyyymmdd: string;
      expectedIdDocLowerYyyymmdd: string;
      rejectedIdDocLowerYyyymmdd: string;
    };
  };

  for (const vec of fixturePack.challenges) {
    const got =
      vec.version === 1
        ? computeConcordiumBuyerProofChallengeV1(vec.input.network, vec.input.account!)
        : computeConcordiumBuyerProofChallengeV2({
            network: vec.input.network,
            origin: vec.input.origin!,
            payerNetwork: vec.input.payer!.network,
            payerAddress: vec.input.payer!.address,
          });
    assert.equal(got, vec.expectedHex, `Shared challenge vector "${vec.id}" mismatch`);
  }

  for (const vec of fixturePack.requirements) {
    const parsedVec = parseBuyerRequirementsFrom402({
      resource: { url: fixturePack.resourceUrl },
      extensions: {
        [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: { info: vec.info },
      },
    });
    assert.equal(parsedVec.valid, vec.expectedValid, `Shared requirement vector "${vec.id}" expectedValid=${vec.expectedValid}`);
  }

  // Explicit RFC 3339 date-time checks
  assert.equal(isValidRfc3339DateTime('2026-12-17T00:00:45Z'), true);
  assert.equal(isValidRfc3339DateTime('2026-12-17T00:00:45.123456Z'), true);
  assert.equal(isValidRfc3339DateTime('2026-12-17T01:00:45+01:00'), true);
  assert.equal(isValidRfc3339DateTime('2024-02-29T12:00:00Z'), true);
  assert.equal(isValidRfc3339DateTime('2026-02-29T12:00:00Z'), false);
  assert.equal(isValidRfc3339DateTime('2026-02-30T00:00:00Z'), false);
  assert.equal(isValidRfc3339DateTime('2026-12-17'), false);
  assert.equal(isValidRfc3339DateTime('2026-12-17T00:00:45'), false);
  assert.equal(isValidRfc3339DateTime('2026-12-17T12:34:60Z'), false, 'An ordinary UTC minute cannot have a leap second');

  // 10. Normative payer.key derivation (EVM secp256k1-uncompressed + Solana ed25519; rejects compressed & unsupported)
  for (const vec of fixturePack.payerKeyDerivation) {
    const derived = derivePayerAddressFromBuyerProofKey(vec.payerNetwork, vec.key);
    assert.equal(derived.ok, vec.expectedValid, `payer.key derivation vector "${vec.id}" expectedValid=${vec.expectedValid}`);
    if (vec.expectedValid && derived.ok) {
      assert.equal(derived.derivedAddress, vec.expectedAddress, `payer.key address mismatch for "${vec.id}"`);
    }
  }

  // Verify compressed key & mismatched derived address are rejected in validateConcordiumBuyerProofEnvelopeStructure
  const evmGPub =
    '0479be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8';
  const evmGAddr = '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf';
  const evmPayerKeyReq = {
    facts: ['adult'] as const,
    accepted: [
      {
        proof: X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY,
        version: 2,
        binding: 'payer-key' as const,
        verifier: 'seller' as const,
        networks: ['eip155:8453'],
        minimumLevel: { framework: 'eidas', level: 'substantial' },
      },
    ],
  };
  const evmGChallenge = computeConcordiumBuyerProofChallengeV2({
    network: 'mainnet',
    origin: 'https://api.example.com',
    payerNetwork: 'eip155:8453',
    payerAddress: evmGAddr,
  });

  const validEvmKeyStruct = validateConcordiumBuyerProofEnvelopeStructure({
    requirements: { facts: [...evmPayerKeyReq.facts], accepted: [...evmPayerKeyReq.accepted] },
    paymentNetwork: 'eip155:8453',
    payerAddress: evmGAddr,
    resourceOrigin: 'https://api.example.com',
    proofInfo: {
      type: CONCORDIUM_BUYER_PROOF_INFO_TYPE,
      version: 2,
      network: 'mainnet',
      origin: 'https://api.example.com',
      payer: {
        network: 'eip155:8453',
        address: evmGAddr,
        key: { namespace: 'eip155', key_type: 'secp256k1-uncompressed', public_key_hex: evmGPub },
      },
      presentation: {
        presentationContext: evmGChallenge,
        verifiableCredential: [{ id: 'did:ccd:mainnet:cred:01' }],
      },
    },
  });
  assert.equal(validEvmKeyStruct.structureValid, true);

  const compressedRejected = validateConcordiumBuyerProofEnvelopeStructure({
    requirements: { facts: [...evmPayerKeyReq.facts], accepted: [...evmPayerKeyReq.accepted] },
    paymentNetwork: 'eip155:8453',
    payerAddress: evmGAddr,
    resourceOrigin: 'https://api.example.com',
    proofInfo: {
      type: CONCORDIUM_BUYER_PROOF_INFO_TYPE,
      version: 2,
      network: 'mainnet',
      origin: 'https://api.example.com',
      payer: {
        network: 'eip155:8453',
        address: evmGAddr,
        key: {
          namespace: 'eip155',
          key_type: 'secp256k1-compressed',
          public_key_hex: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
        },
      },
      presentation: {
        presentationContext: evmGChallenge,
        verifiableCredential: [{ id: 'did:ccd:mainnet:cred:01' }],
      },
    },
  });
  assert.equal(compressedRejected.structureValid, false);

  const wrongAddrRejected = validateConcordiumBuyerProofEnvelopeStructure({
    requirements: { facts: [...evmPayerKeyReq.facts], accepted: [...evmPayerKeyReq.accepted] },
    paymentNetwork: 'eip155:8453',
    payerAddress: mixedCaseBaseAddr,
    resourceOrigin: 'https://api.example.com',
    proofInfo: {
      type: CONCORDIUM_BUYER_PROOF_INFO_TYPE,
      version: 2,
      network: 'mainnet',
      origin: 'https://api.example.com',
      payer: {
        network: 'eip155:8453',
        address: mixedCaseBaseAddr.toLowerCase(),
        key: { namespace: 'eip155', key_type: 'secp256k1-uncompressed', public_key_hex: evmGPub },
      },
      presentation: {
        presentationContext: expectedV2,
        verifiableCredential: [{ id: 'did:ccd:mainnet:cred:01' }],
      },
    },
  });
  assert.equal(wrongAddrRejected.structureValid, false);

  // 11. minimumLevel assurance enforcement (unit + full verifyConcordiumBuyerProofEnvelope)
  for (const vec of fixturePack.minimumLevelAssurance) {
    const res = evaluateAssuranceMinimumLevel(vec.required, vec.actual);
    assert.equal(res.ok, vec.expectedValid, `minimumLevel vector "${vec.id}" expectedValid=${vec.expectedValid}`);
  }

  // Unmapped Concordium IdP MUST fail closed when minimumLevel is declared
  const unmappedAssuranceFail = await verifyConcordiumBuyerProofEnvelope({
    requirements: { facts: [...evmPayerKeyReq.facts], accepted: [...evmPayerKeyReq.accepted] },
    paymentNetwork: 'eip155:8453',
    payerAddress: evmGAddr,
    resourceOrigin: 'https://api.example.com',
    proofInfo: {
      type: CONCORDIUM_BUYER_PROOF_INFO_TYPE,
      version: 2,
      network: 'mainnet',
      origin: 'https://api.example.com',
      payer: {
        network: 'eip155:8453',
        address: evmGAddr,
        key: { namespace: 'eip155', key_type: 'secp256k1-uncompressed', public_key_hex: evmGPub },
      },
      presentation: {
        presentationContext: evmGChallenge,
        verifiableCredential: [{ id: 'did:ccd:mainnet:cred:01' }],
      },
    },
    chainVerifier: async () => ({
      presentationValid: true,
      credentialActive: true,
      accountOrCis8Bound: true,
      credentialIdentityProviderIndex: 0,
    }),
  });
  assert.equal(unmappedAssuranceFail.valid, false, 'Unmapped Concordium IdP must fail closed under minimumLevel');

  // Insufficient level (eidas:low < eidas:substantial) fails closed
  const lowAssuranceFail = await verifyConcordiumBuyerProofEnvelope({
    requirements: { facts: [...evmPayerKeyReq.facts], accepted: [...evmPayerKeyReq.accepted] },
    paymentNetwork: 'eip155:8453',
    payerAddress: evmGAddr,
    resourceOrigin: 'https://api.example.com',
    proofInfo: {
      type: CONCORDIUM_BUYER_PROOF_INFO_TYPE,
      version: 2,
      network: 'mainnet',
      origin: 'https://api.example.com',
      payer: {
        network: 'eip155:8453',
        address: evmGAddr,
        key: { namespace: 'eip155', key_type: 'secp256k1-uncompressed', public_key_hex: evmGPub },
      },
      presentation: {
        presentationContext: evmGChallenge,
        verifiableCredential: [{ id: 'did:ccd:mainnet:cred:01' }],
      },
    },
    chainVerifier: async () => ({
      presentationValid: true,
      credentialActive: true,
      accountOrCis8Bound: true,
      credentialIdentityProviderIndex: 0,
      issuerAssurance: { framework: 'eidas', level: 'low' },
    }),
  });
  assert.equal(lowAssuranceFail.valid, false);

  // Verified eidas:high satisfies eidas:substantial
  const highAssurancePass = await verifyConcordiumBuyerProofEnvelope({
    requirements: { facts: [...evmPayerKeyReq.facts], accepted: [...evmPayerKeyReq.accepted] },
    paymentNetwork: 'eip155:8453',
    payerAddress: evmGAddr,
    resourceOrigin: 'https://api.example.com',
    proofInfo: {
      type: CONCORDIUM_BUYER_PROOF_INFO_TYPE,
      version: 2,
      network: 'mainnet',
      origin: 'https://api.example.com',
      payer: {
        network: 'eip155:8453',
        address: evmGAddr,
        key: { namespace: 'eip155', key_type: 'secp256k1-uncompressed', public_key_hex: evmGPub },
      },
      presentation: {
        presentationContext: evmGChallenge,
        verifiableCredential: [{ id: 'did:ccd:mainnet:cred:01' }],
      },
    },
    chainVerifier: async () => ({
      presentationValid: true,
      credentialActive: true,
      accountOrCis8Bound: true,
      credentialIdentityProviderIndex: 0,
      issuerAssurance: { framework: 'eidas', level: 'high' },
    }),
  });
  assert.equal(highAssurancePass.valid, true);

  // 12. EU-27 vs NO/CH & UTC payment-day rollover vectors
  const utcRolloverDate = new Date(fixturePack.countryAndUtcFacts.utcRolloverReferenceIso);
  for (const okCountry of fixturePack.countryAndUtcFacts.euResidenceAccepted) {
    const res = verifyConcordiumBuyerProofStatementsCoverFacts(
      [{ type: 'AttributeInSet', attributeTag: 'countryOfResidence', set: [okCountry] }],
      ['eu-residence'],
      utcRolloverDate,
    );
    assert.equal(res.ok, true, `EU-27 member ${okCountry} should satisfy eu-residence`);
  }
  for (const badCountry of fixturePack.countryAndUtcFacts.euResidenceRejected) {
    const res = verifyConcordiumBuyerProofStatementsCoverFacts(
      [{ type: 'AttributeInSet', attributeTag: 'countryOfResidence', set: [badCountry] }],
      ['eu-residence'],
      utcRolloverDate,
    );
    assert.equal(res.ok, false, `Non-EU-27 country ${badCountry} must NOT satisfy eu-residence`);
  }
  assert.equal(
    verifyConcordiumBuyerProofStatementsCoverFacts(
      [
        {
          type: 'AttributeInRange',
          attributeTag: 'dob',
          lower: '19000101',
          upper: fixturePack.countryAndUtcFacts.expectedAdultUpperYyyymmdd,
        },
        {
          type: 'AttributeInRange',
          attributeTag: 'idDocExpiresAt',
          lower: fixturePack.countryAndUtcFacts.expectedIdDocLowerYyyymmdd,
          upper: '99991231',
        },
      ],
      ['adult', 'id-document-valid'],
      utcRolloverDate,
    ).ok,
    true,
  );
  assert.equal(
    verifyConcordiumBuyerProofStatementsCoverFacts(
      [
        {
          type: 'AttributeInRange',
          attributeTag: 'dob',
          lower: '19000101',
          upper: fixturePack.countryAndUtcFacts.rejectedAdultUpperYyyymmdd,
        },
      ],
      ['adult'],
      utcRolloverDate,
    ).ok,
    false,
  );

  console.log('\n=== x402 buyer-requirements & concordium-buyer-proof Verification (x402#4182 / #4767) ===');
  console.log('  [PASS] Multi-network 402 buyer-requirements parsing & strict 5-fact vocabulary guard');
  console.log('  [PASS] Normative v1 (payer-account) & v2 (Base eip155:8453 / Solana) SHA-256 challenges + shared JSON fixtures');
  console.log('  [PASS] All 5 facts -> UTC Concordium AtomicStatementV2 mapping, EU-27 vs NO/CH & UTC rollover');
  console.log('  [PASS] SSRF challenge.url guard & linkability consent guard (BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED)');
  console.log('  [PASS] Fail-closed chainVerifier requirement (BUYER_PROOF_CHAIN_VERIFIER_REQUIRED) & structural-only separation');
  console.log('  [PASS] PR #4767 strict RFC 3339 date-time, secp256k1-uncompressed/ed25519 payer.key derivation & minimumLevel assurance\n');
}

run().catch((err) => {
  console.error('[verify-x402-buyer-requirements] FAILED:', err);
  process.exit(1);
});
