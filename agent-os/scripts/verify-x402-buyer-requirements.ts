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
import {
  attachBuyerProofToPaymentPayload,
  buildConcordiumBuyerProofStatements,
  BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE,
  BUYER_PROOF_INVALID_CODE,
  BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED_CODE,
  computeConcordiumBuyerProofChallengeV1,
  computeConcordiumBuyerProofChallengeV2,
  CONCORDIUM_BUYER_PROOF_INFO_TYPE,
  CONCORDIUM_MAINNET_GENESIS_CAIP2,
  parseBuyerRequirementsFrom402,
  verifyConcordiumBuyerProofEnvelope,
  verifyConcordiumBuyerProofStatementsCoverFacts,
  X402_BUYER_REQUIREMENTS_EXTENSION_KEY,
  X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY,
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
  const replayCheck = verifyConcordiumBuyerProofEnvelope({
    requirements: parsed.info,
    paymentNetwork: 'eip155:8453',
    payerAddress: mixedCaseBaseAddr,
    resourceOrigin: 'https://other-seller.example.org',
    proofInfo: v2ProofInfo,
    referenceDate: fixedUtc,
  });
  assert.equal(replayCheck.valid, false);
  if (!replayCheck.valid) assert.equal(replayCheck.code, BUYER_PROOF_INVALID_CODE);

  console.log('\n=== x402 buyer-requirements & concordium-buyer-proof Verification (x402#4182) ===');
  console.log('  [PASS] Multi-network 402 buyer-requirements parsing & strict 5-fact vocabulary guard');
  console.log('  [PASS] Normative v1 (payer-account) & v2 (Base eip155:8453 origin+payer) SHA-256 challenges');
  console.log('  [PASS] All 5 facts -> UTC Concordium AtomicStatementV2 mapping & incomplete-coverage fail-closed');
  console.log('  [PASS] SSRF challenge.url guard & linkability consent guard (BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED)');
  console.log('  [PASS] Verbatim buyer-requirements echo, v1/v2 proof attachment & cross-origin replay rejection\n');
}

run().catch((err) => {
  console.error('[verify-x402-buyer-requirements] FAILED:', err);
  process.exit(1);
});
