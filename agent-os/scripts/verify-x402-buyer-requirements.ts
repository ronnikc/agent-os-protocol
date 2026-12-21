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
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  attachBuyerProofToPaymentPayload,
  buildConcordiumBuyerProofStatements,
  buildNonResurrectingConfigRestore,
  buildX402BuyerProofVerifierUnavailable503,
  computeSpendControlPolicyDigest,
  evaluateUnifiedBuyerAuthority,
  SPEND_CONTROL_POLICY_SCHEMA,
  type SignedSpendControlPolicy,
  type SpendControlPolicyPayload,
  type UnifiedBuyerAuthorityClient,
  BUYER_PROOF_CHAIN_VERIFIER_REQUIRED_CODE,
  BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE,
  BUYER_PROOF_INVALID_CODE,
  BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED_CODE,
  BUYER_PROOF_REQUIRED_CODE,
  BUYER_PROOF_VERIFIER_UNAVAILABLE_CODE,
  classifyX402BuyerProofHttpResponse,
  computeConcordiumBuyerProofChallengeV1,
  computeConcordiumBuyerProofChallengeV2,
  CONCORDIUM_BUYER_PROOF_INFO_TYPE,
  CONCORDIUM_MAINNET_GENESIS_CAIP2,
  derivePayerAddressFromBuyerProofKey,
  evaluateAssuranceMinimumLevel,
  fetchBuyerProofRequestChallenge,
  inspectX402Endpoint,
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

  // #4767: a missing selector in accepted[] never removes the proof's own version.
  // Use JSON round-trips to exercise the wire shape, not only TypeScript's 1 | 2 union.
  {
    const entry1 = parsed.info.accepted.find(e => e.binding === 'payer-account')!;
    const entry2 = parsed.info.accepted.find(e => e.binding === 'origin+payer')!;
    const unpinned1 = { ...entry1 };
    const unpinned2 = { ...entry2 };
    delete unpinned1.version;
    delete unpinned2.version;
    const proof1 = (v1Attached.paymentPayload.extensions?.[
      X402_CONCORDIUM_BUYER_PROOF_EXTENSION_KEY
    ] as { info: unknown }).info;
    const versionCheck = (
      accepted: typeof parsed.info.accepted,
      info: unknown,
      isCcd = false,
    ) => validateConcordiumBuyerProofEnvelopeStructure({
      requirements: { facts: parsed.info.facts, accepted },
      paymentNetwork: isCcd ? CONCORDIUM_MAINNET_GENESIS_CAIP2 : 'eip155:8453',
      payerAddress: isCcd ? acct : mixedCaseBaseAddr,
      resourceOrigin: 'https://api.example.com',
      proofInfo: JSON.parse(JSON.stringify(info)),
      referenceDate: fixedUtc,
    });
    assert.equal(versionCheck([unpinned1], proof1, true).structureValid, true);
    assert.equal(versionCheck([unpinned2], v2ProofInfo).structureValid, true);
    assert.equal(versionCheck([{ ...entry2, version: 1 }], v2ProofInfo).structureValid, false);
    assert.equal(versionCheck([{ ...entry1, version: 2 }], proof1, true).structureValid, false);
    for (const httpStatus of [402, 503]) {
      const reason = 'payment_signature_invalid';
      const classified = classifyX402BuyerProofHttpResponse({
        httpStatus, paymentRequiredError: reason,
        responseBodyText: JSON.stringify({ x402Version: 2, error: reason }),
      });
      assert.equal(classified?.kind, httpStatus === 402 ? 'payment_required' : 'service_unavailable');
    }
    const failures: string[] = [];
    for (const version of [undefined, null, 0, '2', 3]) {
      const check = versionCheck([unpinned2], { ...v2ProofInfo, version });
      if (check.structureValid || check.code !== BUYER_PROOF_INVALID_CODE) {
        failures.push('unexpected proof version ' + (version === undefined ? 'omitted' : JSON.stringify(version)));
      }
    }
    const future = versionCheck([{ ...entry2, version: 3 }], { ...v2ProofInfo, version: 3 });
    if (future.structureValid || future.code !== BUYER_PROOF_INVALID_CODE) {
      failures.push('unsupported version even when both fields agree');
    }
    // The draft permits v2 on any CAIP-2 network, including the same CCD rail as v1.
    const alternative = { ...unpinned2, networks: [CONCORDIUM_MAINNET_GENESIS_CAIP2] };
    for (const choices of [[alternative, unpinned1], [unpinned1, alternative]]) {
      const result = versionCheck(choices, proof1, true);
      if (!result.structureValid || result.matchedEntry.binding !== 'payer-account') {
        failures.push('v1 CCD selection with ' + choices[0]!.binding + ' listed first');
      }
    }
    // A buyer should ask its wallet for a proof only after selecting a supported profile.
    for (const includeV2 of [false, true]) {
      const accepted = [{ ...entry2, version: 3 }, ...(includeV2 ? [entry2] : [])];
      const requested: Array<number | undefined> = [];
      const result = await attachBuyerProofToPaymentPayload({
        paymentRequired: {
          ...multiNetwork402,
          extensions: {
            [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: { info: { facts: parsed.info.facts, accepted } },
          },
        },
        paymentPayload: { x402Version: 2, accepted: { network: 'eip155:8453' } },
        resourceUrl: 'https://api.example.com/v1/age-gated-data',
        trustedLinkableOrigins: ['https://api.example.com'],
        payerAddress: mixedCaseBaseAddr,
        referenceDate: fixedUtc,
        proofProvider: req => {
          requested.push(req.acceptedEntry.version);
          return req.acceptedEntry.version === 2 ? v2ProofInfo! : null;
        },
      });
      if (includeV2) {
        if (!result.ok || !result.attached || result.matchedEntry?.version !== 2 ||
            requested.length !== 1 || requested[0] !== 2) {
          failures.push('buyer should select supported v2 after a future version');
        }
      } else if (result.ok || requested.length !== 0) {
        failures.push('no supported version should mean no wallet request');
      }
    }
    // #4767 alternative v2 offers for the same payment network. The synthetic buyer
    // has only an origin+payer proof. The seller explicitly accepts that profile.
    const keyOnly = { ...entry2, binding: 'payer-key' as const };
    const testnetEntry = { ...entry2, issuers: { network: 'testnet' } };
    const alternatives: Array<[string, typeof parsed.info.accepted, boolean]> = [
      ['origin only', [entry2], true],
      ['key only', [keyOnly], false],
      ['origin then key', [entry2, keyOnly], true],
      ['key then origin', [keyOnly, entry2], true],
      ['issuer main then test', [entry2, testnetEntry], true],
      ['issuer test then main', [testnetEntry, entry2], true],
      ['issuer test only', [testnetEntry], false],
    ];
    for (const [label, alternativesForV2, expected] of alternatives) {
      const result = versionCheck(alternativesForV2, v2ProofInfo);
      if (result.structureValid !== expected ||
          (result.structureValid && result.matchedEntry.binding !== 'origin+payer')) {
        failures.push('v2 verifier ' + label);
      }
    }
    for (const [label, offers, expected] of alternatives.slice(0, 4)) {
      let asks = 0;
      const response = await attachBuyerProofToPaymentPayload({
        paymentRequired: {
          ...multiNetwork402,
          extensions: {
            [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: { info: { facts: parsed.info.facts, accepted: offers } },
          },
        },
        paymentPayload: { x402Version: 2, accepted: { network: 'eip155:8453' } },
        resourceUrl: 'https://api.example.com/v1/age-gated-data',
        trustedLinkableOrigins: ['https://api.example.com'],
        payerAddress: mixedCaseBaseAddr,
        referenceDate: fixedUtc,
        proofProvider: req => {
          asks += 1;
          return req.acceptedEntry.binding === 'origin+payer' ? v2ProofInfo! : null;
        },
      });
      if (expected ? (!response.ok || !response.attached || asks !== 1 ||
            response.matchedEntry?.binding !== 'origin+payer') : (response.ok || asks !== 0)) {
        failures.push('v2 buyer ' + label);
      }
    }
    // Same v2 binding and rail. The actual credential issuer is known only after
    // the one chain check. Listing an additional eligible issuer must be order independent.
    const providerOption = (id: number) => ({
      ...entry2, issuers: { ...entry2.issuers, identityProviders: [id] },
    });
    const choicesByIssuer: Array<[string, typeof parsed.info.accepted, boolean, boolean]> = [
      ['matching issuer first', [providerOption(0), providerOption(1)], true, true],
      ['matching issuer second', [providerOption(1), providerOption(0)], true, true],
      ['unlisted issuer', [providerOption(1)], true, false],
      ['invalid presentation', [providerOption(1), providerOption(0)], false, false],
    ];
    for (const [label, accepted, presentationValid, expected] of choicesByIssuer) {
      let calls = 0;
      const verified = await verifyConcordiumBuyerProofEnvelope({
        requirements: { facts: parsed.info.facts, accepted },
        paymentNetwork: 'eip155:8453',
        payerAddress: mixedCaseBaseAddr,
        resourceOrigin: 'https://api.example.com',
        proofInfo: v2ProofInfo,
        referenceDate: fixedUtc,
        chainVerifier: () => {
          calls++;
          return {
            presentationValid, credentialActive: true, accountOrCis8Bound: true,
            credentialIdentityProviderIndex: 0,
            verifiedStatements: buildConcordiumBuyerProofStatements(parsed.info.facts, fixedUtc),
          };
        },
      });
      assert.equal(calls, 1, 'Never retry verification on a different offer');
      if (verified.valid !== expected) failures.push('full verifier ' + label);
      if (verified.valid) {
        assert.deepEqual(verified.matchedEntry.issuers?.identityProviders, [0]);
        assert.equal(verified.payerControlProven, false);
      }
    }

    // Proposed local wallet capability fields on AttachBuyerProofInput. These
    // describe the available credential. No extra fields are added to the wire offer.
    const walletProfile = { proofNetwork: 'mainnet' as const, issuerIdentityProviderIndex: 0 };
    const walletCases: Array<[string, typeof parsed.info.accepted]> = [
      ['network mainnet first', [entry2, testnetEntry]],
      ['network mainnet second', [testnetEntry, entry2]],
      ['issuer zero first', [providerOption(0), providerOption(1)]],
      ['issuer zero second', [providerOption(1), providerOption(0)]],
    ];
    for (const [label, accepted] of walletCases) {
      const requests: string[] = [];
      const result = await attachBuyerProofToPaymentPayload({
        ...walletProfile,
        paymentRequired: {
          ...multiNetwork402,
          extensions: {
            [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: { info: { facts: parsed.info.facts, accepted } },
          },
        },
        paymentPayload: { x402Version: 2, accepted: { network: 'eip155:8453' } },
        resourceUrl: 'https://api.example.com/v1/age-gated-data',
        payerAddress: mixedCaseBaseAddr,
        trustedLinkableOrigins: ['https://api.example.com'],
        referenceDate: fixedUtc,
        proofProvider: req => {
          const allowedIds = req.acceptedEntry.issuers?.identityProviders;
          const supports = req.concordiumNetwork === 'mainnet' &&
            (!Array.isArray(allowedIds) || allowedIds.includes(0));
          requests.push(supports ? 'supported' : 'unavailable');
          return supports ? v2ProofInfo! : null;
        },
      });
      if (!result.ok || !result.attached || requests.length !== 1 || requests[0] !== 'supported') {
        failures.push('wallet selection ' + label);
      }
    }
    // CCD testnet payment, wallet credential on mainnet. A v1 offer with no
    // issuers.network still requires the credential on the payment rail.
    {
      const rail = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
      const railOnly = { ...entry1, networks: [rail] };
      delete railOnly.issuers;
      const explicit = { ...railOnly, issuers: { network: 'testnet' } };
      const portable = { ...entry2, networks: [rail], issuers: { network: 'mainnet' } };
      const cases: Array<[string, typeof parsed.info.accepted, 'mainnet' | 'testnet', number]> = [
        ['implicit v1 first', [railOnly, portable], 'mainnet', 2],
        ['v2 first', [portable, railOnly], 'mainnet', 2],
        ['v1 only, wrong rail', [railOnly], 'mainnet', 0],
        ['explicit v1 first', [explicit, portable], 'mainnet', 2],
        ['v1 right rail', [railOnly, portable], 'testnet', 1],
      ];
      for (const [label, accepted, proofNetwork, wanted] of cases) {
        const prompts: string[] = [];
        const offer: { info: { facts: typeof parsed.info.facts; accepted: typeof parsed.info.accepted } } = {
          info: { facts: parsed.info.facts, accepted },
        };
        const result = await attachBuyerProofToPaymentPayload({
          paymentRequired: {
            x402Version: 2, resource: multiNetwork402.resource,
            accepts: [{ ...multiNetwork402.accepts![1]!, network: rail }],
            extensions: { [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: offer },
          },
          paymentPayload: { x402Version: 2, accepted: { network: rail } },
          resourceUrl: 'https://api.example.com/v1/age-gated-data',
          payerAddress: acct, proofNetwork, trustedLinkableOrigins: ['https://api.example.com'],
          referenceDate: fixedUtc,
          proofProvider: req => {
            prompts.push(req.concordiumNetwork);
            if (req.concordiumNetwork !== proofNetwork) return null;
            const presentation = {
              presentationContext: req.challenge,
              verifiableCredential: [{ id: 'did:ccd:' + proofNetwork + ':cred:fixture' }],
            };
            if (req.acceptedEntry.binding === 'payer-account') {
              return { type: CONCORDIUM_BUYER_PROOF_INFO_TYPE, version: 1,
                network: proofNetwork, account: acct, presentation };
            }
            return { type: CONCORDIUM_BUYER_PROOF_INFO_TYPE, version: 2,
              network: proofNetwork, origin: req.resourceOrigin,
              payer: { network: rail, address: acct }, presentation };
          },
        });
        if (wanted === 0 ? result.ok || prompts.length !== 0 :
            !result.ok || !result.attached || result.matchedEntry?.version !== wanted ||
            prompts.length !== 1 || prompts[0] !== proofNetwork) {
          failures.push('CCD wallet ' + label + ' prompts=' + JSON.stringify(prompts));
        }
        if (result.ok && result.attached) {
          assert.deepEqual(result.paymentPayload.extensions?.[X402_BUYER_REQUIREMENTS_EXTENSION_KEY], offer);
        }
      }
    }

    // #4767 at 6a002e8. One payment option, same verifier and issuer, overlapping proof choices.
    // canSatisfyBuyerProof is a proposed local wallet capability check. Never serialize it.
    {
      type Entry = (typeof parsed.info.accepted)[number];
      const rail = CONCORDIUM_MAINNET_GENESIS_CAIP2;
      const first: Entry = { ...entry1, verifier: 'seller', issuers: { network: rail, identityProviders: [0] } };
      const second: Entry = { ...entry2, networks: [rail], verifier: 'seller', issuers: first.issuers };
      const high: Entry = { ...second, minimumLevel: { framework: 'eidas', level: 'high' } };
      const substantial: Entry = { ...second, minimumLevel: { framework: 'eidas', level: 'substantial' } };
      const rows: Array<[string, Entry[], 1 | 2, number]> = [
        ['v2 wallet, v1 first', [first, second], 2, 1],
        ['v2 wallet, v2 first', [second, first], 2, 1],
        ['v1 wallet, v2 first', [second, first], 1, 1],
        ['v1 wallet, v1 first', [first, second], 1, 1],
        ['substantial wallet, high first', [high, substantial], 2, 1],
        ['substantial wallet, substantial first', [substantial, high], 2, 1],
        ['substantial wallet, high only', [high], 2, 0],
      ];
      for (const [label, accepted, supported, expectedPrompts] of rows) {
        const canSatisfyBuyerProof = (entry: Entry) =>
          entry.version === supported && (!entry.minimumLevel ||
            evaluateAssuranceMinimumLevel(entry.minimumLevel, { framework: 'eidas', level: 'substantial' }).ok);
        const local = { canSatisfyBuyerProof };
        const info: typeof parsed.info = { facts: parsed.info.facts, accepted };
        const original: { info: typeof parsed.info } = structuredClone({ info });
        let prompts = 0;
        const result = await attachBuyerProofToPaymentPayload({
          ...local,
          paymentRequired: {
            x402Version: 2, resource: multiNetwork402.resource, accepts: [multiNetwork402.accepts![1]!],
            extensions: { [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: { info } },
          },
          paymentPayload: { x402Version: 2, accepted: { network: rail } },
          resourceUrl: 'https://api.example.com/v1/age-gated-data',
          payerAddress: acct, proofNetwork: 'mainnet', issuerIdentityProviderIndex: 0,
          trustedLinkableOrigins: ['https://api.example.com'], referenceDate: fixedUtc,
          proofProvider: req => {
            prompts++;
            if (!canSatisfyBuyerProof(req.acceptedEntry)) return null;
            const presentation = {
              presentationContext: req.challenge,
              verifiableCredential: [{ id: 'did:ccd:mainnet:cred:fixture' }],
            };
            if (supported === 1) return { type: CONCORDIUM_BUYER_PROOF_INFO_TYPE, version: 1,
              network: req.concordiumNetwork, account: acct, presentation };
            return { type: CONCORDIUM_BUYER_PROOF_INFO_TYPE, version: 2,
              network: req.concordiumNetwork, origin: req.resourceOrigin,
              payer: { network: rail, address: acct }, presentation };
          },
        });
        if (prompts !== expectedPrompts || (expectedPrompts === 0 ? result.ok :
            !result.ok || !result.attached || !result.matchedEntry || !canSatisfyBuyerProof(result.matchedEntry))) {
          failures.push('#4767 ' + label + ' prompts=' + prompts + ' attached=' + (result.ok && result.attached));
        }
        if (result.ok) assert.deepEqual(result.paymentPayload.extensions?.[X402_BUYER_REQUIREMENTS_EXTENSION_KEY], original);
      }
    }

    assert.deepEqual(failures, [], '#4767 proof-version negotiation');

    // Full verifier MUST reject structurally unsupported versions BEFORE invoking chainVerifier (0 chain calls)
    // and MUST never report payerControlProven=true for origin+payer!
    let chainCallsOnBadVersions = 0;
    for (const badVersion of [undefined, null, 0, '2', 3]) {
      const chainRes = await verifyConcordiumBuyerProofEnvelope({
        requirements: { facts: parsed.info.facts, accepted: [unpinned2] },
        paymentNetwork: 'eip155:8453',
        payerAddress: mixedCaseBaseAddr,
        resourceOrigin: 'https://api.example.com',
        proofInfo: JSON.parse(JSON.stringify({ ...v2ProofInfo, version: badVersion })),
        referenceDate: fixedUtc,
        chainVerifier: () => {
          chainCallsOnBadVersions += 1;
          throw new Error('Unexpected chainVerifier invocation on structurally invalid proof version');
        },
      });
      assert.equal(chainRes.valid, false);
      assert.equal(chainRes.code, BUYER_PROOF_INVALID_CODE);
    }
    const agreedFutureChainRes = await verifyConcordiumBuyerProofEnvelope({
      requirements: { facts: parsed.info.facts, accepted: [{ ...entry2, version: 3 }] },
      paymentNetwork: 'eip155:8453',
      payerAddress: mixedCaseBaseAddr,
      resourceOrigin: 'https://api.example.com',
      proofInfo: JSON.parse(JSON.stringify({ ...v2ProofInfo, version: 3 })),
      referenceDate: fixedUtc,
      chainVerifier: () => {
        chainCallsOnBadVersions += 1;
        throw new Error('Unexpected chainVerifier invocation on unsupported proof version');
      },
    });
    assert.equal(agreedFutureChainRes.valid, false);
    assert.equal(agreedFutureChainRes.code, BUYER_PROOF_INVALID_CODE);
    assert.equal(
      chainCallsOnBadVersions,
      0,
      'Structurally unsupported proof versions must fail closed with zero chainVerifier calls',
    );
  }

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

  // Missing verified statement evidence (neither chainVerifier.verifiedStatements nor extractedStatements) MUST fail closed!
  const missingStmtEvidence = await verifyConcordiumBuyerProofEnvelope({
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
  assert.equal(missingStmtEvidence.valid, false, 'Must fail closed when verified ZKP statements are absent');
  if (!missingStmtEvidence.valid) assert.equal(missingStmtEvidence.code, BUYER_PROOF_INVALID_CODE);

  // Extra narrower statement alongside a valid statement MUST fail closed (prevents over-disclosure)!
  const extraNarrowerStmt = await verifyConcordiumBuyerProofEnvelope({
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
      verifiedStatements: [
        ...buildConcordiumBuyerProofStatements(parsed.info.facts, fixedUtc),
        { type: 'AttributeInRange', attributeTag: 'dob', lower: '19900101', upper: '19950101' },
      ],
    }),
  });
  assert.equal(extraNarrowerStmt.valid, false, 'Extra narrower statement alongside valid statements MUST be rejected');
  if (!extraNarrowerStmt.valid) assert.equal(extraNarrowerStmt.code, BUYER_PROOF_INVALID_CODE);

  // A malformed JSON number in a statement must give a typed refusal, never a thrown TypeError.
  const invalidBound = await verifyConcordiumBuyerProofEnvelope({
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
      verifiedStatements: buildConcordiumBuyerProofStatements(parsed.info.facts, fixedUtc).map(stmt =>
        stmt.type === 'AttributeInRange' && stmt.attributeTag === 'dob'
          ? { ...stmt, upper: Number(stmt.upper) as unknown as string }
          : stmt,
      ),
    }),
  });
  assert.equal(invalidBound.valid, false, 'Numeric DOB upper boundary must fail closed');
  if (!invalidBound.valid) assert.equal(invalidBound.code, BUYER_PROOF_INVALID_CODE);

  // With chainVerifier passing all on-chain checks + exact verifiedStatements -> valid: true & chainVerified: true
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
      verifiedStatements: buildConcordiumBuyerProofStatements(parsed.info.facts, fixedUtc),
    }),
  });
  assert.equal(verifiedOnChain.valid, true);
  if (verifiedOnChain.valid) {
    assert.equal(verifiedOnChain.chainVerified, true);
    assert.equal(
      verifiedOnChain.payerControlProven,
      false,
      'origin+payer is person-vouching-for-address and MUST NOT be reported as proof of address control',
    );
  }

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
      verifiedStatements: buildConcordiumBuyerProofStatements([...evmPayerKeyReq.facts]),
    }),
  });
  assert.equal(highAssurancePass.valid, true);
  if (highAssurancePass.valid) {
    assert.equal(highAssurancePass.payerControlProven, true, 'payer-key binding proves cryptographic address control');
  }

  // 12. Exact #4767 (afc2325) privacy-preserving EU-27 / embargo / UTC 31-day date & leap-day checks
  const utcRolloverDate = new Date(fixturePack.countryAndUtcFacts.utcRolloverReferenceIso);
  const eu27Codes = [
    'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU',
    'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK',
  ];
  // Separate country-membership knowledge from permitted statement shape:
  for (const okCountry of fixturePack.countryAndUtcFacts.euResidenceAccepted) {
    assert.equal(eu27Codes.includes(okCountry), true, `EU-27 membership table must contain ${okCountry}`);
    // A singleton subset MUST be rejected to protect buyer privacy against country over-disclosure!
    const singletonRes = verifyConcordiumBuyerProofStatementsCoverFacts(
      [{ type: 'AttributeInSet', attributeTag: 'countryOfResidence', set: [okCountry] }],
      ['eu-residence'],
      utcRolloverDate,
    );
    assert.equal(singletonRes.ok, false, `Narrower singleton EU set [${okCountry}] must be rejected`);
  }
  for (const badCountry of fixturePack.countryAndUtcFacts.euResidenceRejected) {
    assert.equal(eu27Codes.includes(badCountry), false, `Non-EU-27 country ${badCountry} must NOT be in EU-27`);
    const extraRes = verifyConcordiumBuyerProofStatementsCoverFacts(
      [{ type: 'AttributeInSet', attributeTag: 'countryOfResidence', set: [...eu27Codes, badCountry] }],
      ['eu-residence'],
      utcRolloverDate,
    );
    assert.equal(extraRes.ok, false, `EU-27 plus non-member ${badCountry} must be rejected`);
  }
  // Exact 27-code set (reordered) passes; subset, duplicate replacing a code, and EEA addition fail:
  for (const [fact, attributeTag] of [
    ['eu-residence', 'countryOfResidence'],
    ['eu-nationality', 'nationality'],
  ] as const) {
    assert.equal(
      verifyConcordiumBuyerProofStatementsCoverFacts(
        [{ type: 'AttributeInSet', attributeTag, set: [...eu27Codes].reverse() }],
        [fact],
        utcRolloverDate,
      ).ok,
      true,
    );
    assert.equal(
      verifyConcordiumBuyerProofStatementsCoverFacts(
        [{ type: 'AttributeInSet', attributeTag, set: [...eu27Codes.slice(1), eu27Codes[1]] }],
        [fact],
        utcRolloverDate,
      ).ok,
      false,
    );
  }
  // Exact embargo set (CU, IR, KP) on BOTH nationality and countryOfResidence:
  assert.equal(
    verifyConcordiumBuyerProofStatementsCoverFacts(
      [
        { type: 'AttributeNotInSet', attributeTag: 'nationality', set: ['KP', 'CU', 'IR'] },
        { type: 'AttributeNotInSet', attributeTag: 'countryOfResidence', set: ['IR', 'KP', 'CU'] },
      ],
      ['outside-embargo'],
      utcRolloverDate,
    ).ok,
    true,
  );
  assert.equal(
    verifyConcordiumBuyerProofStatementsCoverFacts(
      [
        { type: 'AttributeNotInSet', attributeTag: 'nationality', set: ['CU', 'IR', 'KP', 'AU'] },
        { type: 'AttributeNotInSet', attributeTag: 'countryOfResidence', set: ['CU', 'IR', 'KP'] },
      ],
      ['outside-embargo'],
      utcRolloverDate,
    ).ok,
    false,
  );
  // Exact date bounds (18000101 lower, 99991231 upper, 31-day window, leap-day calendar validity):
  assert.equal(
    verifyConcordiumBuyerProofStatementsCoverFacts(
      [
        {
          type: 'AttributeInRange',
          attributeTag: 'dob',
          lower: '18000101',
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
          upper: fixturePack.countryAndUtcFacts.expectedAdultUpperYyyymmdd,
        },
      ],
      ['adult'],
      utcRolloverDate,
    ).ok,
    false,
    'Old lower bound 19000101 must be rejected under afc2325',
  );
  assert.equal(
    verifyConcordiumBuyerProofStatementsCoverFacts(
      [
        {
          type: 'AttributeInRange',
          attributeTag: 'dob',
          lower: '18000101',
          upper: fixturePack.countryAndUtcFacts.rejectedAdultUpperYyyymmdd,
        },
      ],
      ['adult'],
      utcRolloverDate,
    ).ok,
    false,
  );
  const leapUpper = buildConcordiumBuyerProofStatements(['adult'], new Date('2028-02-29T00:00:00Z'))[0];
  assert.equal(leapUpper.type, 'AttributeInRange');
  if (leapUpper.type === 'AttributeInRange') {
    assert.equal(leapUpper.lower, '18000101');
    assert.equal(leapUpper.upper, '20100301', 'UTC 2028-02-29 exclusive upper bound A(2028-02-29) must be 20100301');
    assert.ok('20100228' < leapUpper.upper && '20100301' >= leapUpper.upper);
  }
  // Full 19e9bde adult UTC boundary matrix (exclusive upper A(D) = (D + 1 UTC day) - 18y) + Feb 27 negative leap-day control:
  const adultWindowCases: Array<[string, string, string, string]> = [
    ['2026-02-27', '20080128', '20080228', '20080127'],
    ['2026-02-28', '20080129', '20080301', '20080128'],
    ['2026-03-01', '20080130', '20080302', '20080129'],
    ['2026-12-18', '20081118', '20081219', '20081117'],
    ['2028-02-28', '20100129', '20100229', '20100128'],
    ['2028-02-29', '20100130', '20100301', '20100129'],
    ['2028-03-01', '20100131', '20100302', '20100130'],
    ['2028-03-30', '20100229', '20100331', '20100228'],
  ];
  for (const [day, minUpper, maxUpper, staleUpper] of adultWindowCases) {
    const ref = new Date(`${day}T23:59:59Z`);
    const builtAdult = buildConcordiumBuyerProofStatements(['adult'], ref)[0];
    assert.equal(builtAdult.type, 'AttributeInRange');
    if (builtAdult.type === 'AttributeInRange') {
      assert.equal(builtAdult.lower, '18000101');
      assert.equal(builtAdult.upper, maxUpper, `Builder adult upper for ${day}`);
    }
    assert.equal(
      verifyConcordiumBuyerProofStatementsCoverFacts(
        [{ type: 'AttributeInRange', attributeTag: 'dob', lower: '18000101', upper: minUpper }],
        ['adult'],
        ref,
      ).ok,
      true,
      `Minimum allowed adult upper ${minUpper} on ${day}`,
    );
    assert.equal(
      verifyConcordiumBuyerProofStatementsCoverFacts(
        [{ type: 'AttributeInRange', attributeTag: 'dob', lower: '18000101', upper: maxUpper }],
        ['adult'],
        ref,
      ).ok,
      true,
      `Maximum allowed adult upper ${maxUpper} on ${day}`,
    );
    assert.equal(
      verifyConcordiumBuyerProofStatementsCoverFacts(
        [{ type: 'AttributeInRange', attributeTag: 'dob', lower: '18000101', upper: staleUpper }],
        ['adult'],
        ref,
      ).ok,
      false,
      `Stale adult upper ${staleUpper} on ${day} must be rejected`,
    );
  }
  // Feb 29, 2008 birthday: excluded on 2026-02-27 (upper 20080228), included on 2026-02-28 (upper 20080301)
  const feb27Upper = (buildConcordiumBuyerProofStatements(['adult'], new Date('2026-02-27T12:00:00Z'))[0] as any).upper;
  const feb28Upper = (buildConcordiumBuyerProofStatements(['adult'], new Date('2026-02-28T12:00:00Z'))[0] as any).upper;
  assert.equal('20080229' < feb27Upper, false, '2008-02-29 must be excluded on 2026-02-27');
  assert.equal('20080229' < feb28Upper, true, '2008-02-29 must be included on 2026-02-28');
  // Timezone offset must resolve UTC day BEFORE adding 1 day (2026-12-19T01:00:00+07:00 == 2026-12-18T18:00:00Z -> 20081219)
  assert.equal(
    (buildConcordiumBuyerProofStatements(['adult'], new Date('2026-12-19T01:00:00+07:00'))[0] as any).upper,
    '20081219',
  );
  // Strict raw country-code comparison (no trim/uppercase normalization):
  for (const fact of ['outside-embargo', 'eu-nationality', 'eu-residence'] as const) {
    const ref = new Date('2026-12-18T00:00:00Z');
    const canonicalReversed = buildConcordiumBuyerProofStatements([fact], ref).map((s) =>
      s.type === 'AttributeInSet' || s.type === 'AttributeNotInSet' ? { ...s, set: [...s.set].reverse() } : s,
    );
    assert.equal(verifyConcordiumBuyerProofStatementsCoverFacts(canonicalReversed, [fact], ref).ok, true);
    const lowered = canonicalReversed.map((s) =>
      s.type === 'AttributeInSet' || s.type === 'AttributeNotInSet'
        ? { ...s, set: [s.set[0].toLowerCase(), ...s.set.slice(1)] }
        : s,
    );
    assert.equal(verifyConcordiumBuyerProofStatementsCoverFacts(lowered, [fact], ref).ok, false, `${fact} must reject lowercase country code`);
    const padded = canonicalReversed.map((s) =>
      s.type === 'AttributeInSet' || s.type === 'AttributeNotInSet'
        ? { ...s, set: [`${s.set[0]} `, ...s.set.slice(1)] }
        : s,
    );
    assert.equal(verifyConcordiumBuyerProofStatementsCoverFacts(padded, [fact], ref).ok, false, `${fact} must reject whitespace-padded country code`);
  }

  // 13. Same-origin challenge.url binding for BOTH seller & facilitator + transport redirect refusal
  const facUrl = 'https://facilitator.example';
  for (const who of ['seller', 'facilitator'] as const) {
    const parseCh = (url: string, opts?: { facilitatorUrl?: string }) =>
      parseBuyerRequirementsFrom402(
        {
          x402Version: 2,
          resource: { url: 'https://seller.example/data' },
          extensions: {
            [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: {
              info: {
                facts: ['adult'],
                accepted: [{ proof: 'example-request-proof', binding: 'request', verifier: who, challenge: { url } }],
              },
            },
          },
        },
        { resourceUrl: 'https://seller.example/data', ...opts },
      );
    assert.equal(parseCh('https://seller.example:443/proof').valid, true);
    assert.equal(parseCh('https://seller.example:8443/proof').valid, false);
    assert.equal(parseCh(`${facUrl}/proof`).valid, false);
    assert.equal(parseCh('https://seller.example/proof', { facilitatorUrl: facUrl }).valid, true);
    assert.equal(parseCh(`${facUrl}/proof`, { facilitatorUrl: facUrl }).valid, false);
    assert.equal(parseCh('http://seller.example/proof').valid, false);
  }

  // 14. Live HTTP wire-response tests: challenge redirect refusal, 402 required/invalid reasons,
  //     503 buyer_proof_verifier_unavailable vs generic 503, and outside-embargo-only service lifecycle!
  let sellerSettlements = 0;
  let sellerDispatches = 0;
  let sellerOutage = false;
  const embargoReqInfo = {
    facts: ['outside-embargo'] as const,
    accepted: [
      {
        proof: 'concordium-buyer-proof',
        version: 1,
        binding: 'payer-account' as const,
        verifier: 'facilitator' as const,
        networks: [CONCORDIUM_MAINNET_GENESIS_CAIP2],
        issuers: { network: 'mainnet', identityProviders: [0, 1] },
      },
    ],
  };
  const encodePaymentReqHeader = (obj: Record<string, unknown>): string =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');

  let lastChallengePostBody: unknown = null;
  let lastChallengeMethod: string | undefined;
  const wireServer = createServer(async (req, res) => {
    const port = (wireServer.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const urlPath = req.url || '/';
    if (urlPath === '/challenge-ok') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ value: 'nonce-123456', expiresAt: new Date(Date.now() + 60_000).toISOString() }));
      return;
    }
    if (urlPath === '/challenge-post-only') {
      let raw = '';
      for await (const chunk of req) raw += chunk.toString();
      lastChallengeMethod = req.method;
      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end();
        return;
      }
      if (!/^application\/json(?:;|$)/i.test(String(req.headers['content-type'] || ''))) {
        res.writeHead(415);
        res.end();
        return;
      }
      lastChallengePostBody = JSON.parse(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ value: 'ab'.repeat(32), expiresAt: new Date(Date.now() + 60_000).toISOString() }));
      return;
    }
    if (urlPath === '/challenge-redirect') {
      res.writeHead(302, { location: 'https://evil.example/steal-challenge' });
      res.end();
      return;
    }
    const baseQuote = {
      x402Version: 2,
      resource: { url: `${base}${urlPath}` },
      accepts: [
        {
          scheme: 'exact',
          network: CONCORDIUM_MAINNET_GENESIS_CAIP2,
          amount: '1000000',
          asset: 'CCD',
          payTo: '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3',
          maxTimeoutSeconds: 120,
          extra: { feePayer: '4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H' },
        },
      ],
      extensions: {
        [X402_BUYER_REQUIREMENTS_EXTENSION_KEY]: { info: embargoReqInfo },
      },
    };
    if (urlPath === '/quote-ordinary') {
      res.writeHead(402, { 'PAYMENT-REQUIRED': encodePaymentReqHeader(baseQuote) });
      res.end();
      return;
    }
    if (urlPath === '/quote-proof-required-missing-ext') {
      const { extensions: _omitted, ...withoutExt } = baseQuote;
      res.writeHead(402, {
        'PAYMENT-REQUIRED': encodePaymentReqHeader({ ...withoutExt, error: BUYER_PROOF_REQUIRED_CODE }),
      });
      res.end();
      return;
    }
    if (urlPath === '/quote-proof-required') {
      res.writeHead(402, {
        'PAYMENT-REQUIRED': encodePaymentReqHeader({ ...baseQuote, error: BUYER_PROOF_REQUIRED_CODE }),
      });
      res.end();
      return;
    }
    if (urlPath === '/quote-proof-invalid') {
      res.writeHead(402, {
        'PAYMENT-REQUIRED': encodePaymentReqHeader({ ...baseQuote, error: BUYER_PROOF_INVALID_CODE }),
      });
      res.end();
      return;
    }
    if (urlPath === '/outage-verifier') {
      const r503 = buildX402BuyerProofVerifierUnavailable503(30);
      res.writeHead(r503.status, r503.headers);
      res.end(JSON.stringify(r503.body));
      return;
    }
    if (urlPath === '/outage-generic') {
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '15' });
      res.end(JSON.stringify({ error: 'upstream_maintenance' }));
      return;
    }
    if (urlPath === '/embargo-only') {
      const proofHdr = String(req.headers['x-test-proof'] || '');
      if (!proofHdr) {
        res.writeHead(402, {
          'PAYMENT-REQUIRED': encodePaymentReqHeader({ ...baseQuote, error: BUYER_PROOF_REQUIRED_CODE }),
        });
        res.end();
        return;
      }
      if (proofHdr === 'invalid') {
        res.writeHead(402, {
          'PAYMENT-REQUIRED': encodePaymentReqHeader({ ...baseQuote, error: BUYER_PROOF_INVALID_CODE }),
        });
        res.end();
        return;
      }
      if (sellerOutage) {
        const r503 = buildX402BuyerProofVerifierUnavailable503(30);
        res.writeHead(r503.status, r503.headers);
        res.end(JSON.stringify(r503.body));
        return;
      }
      sellerSettlements += 1;
      sellerDispatches += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, delivered: 'embargo-only-result' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => wireServer.listen(0, '127.0.0.1', () => r()));
  const wirePort = (wireServer.address() as { port: number }).port;
  const wireBase = `http://127.0.0.1:${wirePort}`;
  try {
    // Transport-boundary challenge fetch: POST with exact selectedPaymentRequirements (both seller & facilitator),
    // multi-offer refusal without selection, and 302 cross-origin redirect fail-closed!
    const selectedOffer = {
      scheme: 'exact',
      network: CONCORDIUM_MAINNET_GENESIS_CAIP2,
      amount: '2000000',
      asset: 'CCD',
      payTo: '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3',
      maxTimeoutSeconds: 120,
      extra: { feePayer: '4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H' },
    };
    for (const role of ['seller', 'facilitator'] as const) {
      lastChallengeMethod = undefined;
      lastChallengePostBody = null;
      const chPost = await fetchBuyerProofRequestChallenge(`${wireBase}/challenge-post-only`, {
        verifier: role,
        resourceUrl: `${wireBase}/embargo-only`,
        allowLoopbackHttp: true,
        selectedPaymentRequirements: selectedOffer,
      });
      assert.equal(chPost.ok, true, `POST challenge fetch must succeed for verifier=${role}`);
      assert.equal(lastChallengeMethod, 'POST');
      assert.deepEqual(lastChallengePostBody, selectedOffer);
    }
    const chMissingChoice = await fetchBuyerProofRequestChallenge(`${wireBase}/challenge-post-only`, {
      verifier: 'seller',
      resourceUrl: `${wireBase}/embargo-only`,
      allowLoopbackHttp: true,
      availableOffersCount: 2,
    });
    assert.equal(chMissingChoice.ok, false, 'Multi-offer challenge fetch without selectedPaymentRequirements must fail closed');
    const chOk = await fetchBuyerProofRequestChallenge(`${wireBase}/challenge-ok`, {
      verifier: 'facilitator',
      resourceUrl: `${wireBase}/embargo-only`,
      allowLoopbackHttp: true,
    });
    assert.equal(chOk.ok, true);
    const chRedir = await fetchBuyerProofRequestChallenge(`${wireBase}/challenge-redirect`, {
      verifier: 'facilitator',
      resourceUrl: `${wireBase}/embargo-only`,
      allowLoopbackHttp: true,
    });
    assert.equal(chRedir.ok, false, 'Cross-origin redirect on challenge.url MUST be rejected at transport boundary');
    if (!chRedir.ok) assert.equal(chRedir.code, BUYER_PROOF_CHALLENGE_UNSAFE_URL_CODE);

    // Preflight wire classification: ordinary 402 vs buyer_proof_required vs buyer_proof_invalid vs missing-extension vs 503
    const pOrdinary = await inspectX402Endpoint(`${wireBase}/quote-ordinary`, { allowLoopbackHttp: true });
    assert.equal(pOrdinary.httpStatus, 402);
    assert.equal(pOrdinary.safeToPay, true);
    assert.equal(pOrdinary.buyerProofError, undefined);

    const pRequired = await inspectX402Endpoint(`${wireBase}/quote-proof-required`, { allowLoopbackHttp: true });
    assert.equal(pRequired.httpStatus, 402);
    assert.equal(pRequired.quotes.some((q) => q.valid), true);
    assert.equal(pRequired.safeToPay, false, 'Explicit buyer_proof_required must report safeToPay: false');
    assert.equal(pRequired.buyerProofError, BUYER_PROOF_REQUIRED_CODE);
    assert.equal(pRequired.buyerProofAction, 'attach_proof');
    assert.equal(pRequired.errorReason, BUYER_PROOF_REQUIRED_CODE);

    const pMissingExt = await inspectX402Endpoint(`${wireBase}/quote-proof-required-missing-ext`, { allowLoopbackHttp: true });
    assert.equal(pMissingExt.httpStatus, 402);
    assert.equal(pMissingExt.safeToPay, false);
    assert.ok(pMissingExt.issues.length > 0, '402 buyer_proof_required without repeated buyer-requirements extension must report a protocol issue');

    const pInvalid = await inspectX402Endpoint(`${wireBase}/quote-proof-invalid`, { allowLoopbackHttp: true });
    assert.equal(pInvalid.httpStatus, 402);
    assert.equal(pInvalid.buyerProofError, BUYER_PROOF_INVALID_CODE);
    assert.equal(pInvalid.buyerProofAction, 'do_not_resubmit_invalid_proof');
    assert.equal(pInvalid.safeToPay, false);
    assert.notEqual(pRequired.buyerProofAction, pInvalid.buyerProofAction, '402 required vs invalid must be distinct');

    const pVerifOut = await inspectX402Endpoint(`${wireBase}/outage-verifier`, { allowLoopbackHttp: true });
    assert.equal(pVerifOut.httpStatus, 503);
    assert.equal(pVerifOut.buyerProofError, BUYER_PROOF_VERIFIER_UNAVAILABLE_CODE);
    assert.equal(pVerifOut.buyerProofAction, 'retry_later_preserving_proof');
    assert.equal(pVerifOut.retryAfterSeconds, 30);
    assert.equal(pVerifOut.safeToPay, false);

    const pGenOut = await inspectX402Endpoint(`${wireBase}/outage-generic`, { allowLoopbackHttp: true });
    assert.equal(pGenOut.httpStatus, 503);
    assert.equal(pGenOut.buyerProofError, undefined, 'Generic 503 MUST NOT be misclassified as buyer_proof_verifier_unavailable');
    assert.equal(pGenOut.buyerProofAction, 'retry_service_unavailable');
    assert.equal(pGenOut.retryAfterSeconds, 15);
    assert.equal(pGenOut.safeToPay, false);

    // outside-embargo-only service: zero settlements/dispatches on missing, invalid, and 503 outage; 1 completion after recovery!
    const rMissing = await inspectX402Endpoint(`${wireBase}/embargo-only`, { allowLoopbackHttp: true });
    assert.equal(rMissing.buyerProofError, BUYER_PROOF_REQUIRED_CODE);
    const rBad = await inspectX402Endpoint(`${wireBase}/embargo-only`, {
      allowLoopbackHttp: true,
      headers: { 'x-test-proof': 'invalid' },
    });
    assert.equal(rBad.buyerProofError, BUYER_PROOF_INVALID_CODE);
    sellerOutage = true;
    const rOutage = await inspectX402Endpoint(`${wireBase}/embargo-only`, {
      allowLoopbackHttp: true,
      headers: { 'x-test-proof': 'valid-embargo-proof' },
    });
    assert.equal(rOutage.buyerProofError, BUYER_PROOF_VERIFIER_UNAVAILABLE_CODE);
    assert.equal(rOutage.retryAfterSeconds, 30);
    assert.equal(sellerSettlements, 0, 'Zero settlements on proof refusal or verifier outage');
    assert.equal(sellerDispatches, 0, 'Zero provider dispatches on proof refusal or verifier outage');

    // Recover verifier & retry preserving still-valid proof -> single completion!
    sellerOutage = false;
    const recoveredHttp = await fetch(`${wireBase}/embargo-only`, {
      headers: { 'x-test-proof': 'valid-embargo-proof' },
    });
    assert.equal(recoveredHttp.status, 200);
    assert.equal(sellerSettlements, 1);
    assert.equal(sellerDispatches, 1);
    assert.equal(
      classifyX402BuyerProofHttpResponse({
        httpStatus: 503,
        responseBodyText: JSON.stringify({ x402Version: 2, error: 'buyer_proof_verifier_unavailable' }),
        retryAfterHeader: '30',
      })?.preserveProof,
      true,
    );
  } finally {
    await new Promise<void>((r) => wireServer.close(() => r()));
  }

  // Sprint 37.7.2 — Unified Launch / CLI / MCP buyer-authority parity (x401 + x402 separated), atomic boundaries & non-resurrecting restore
  {
    const now = Date.parse('2026-12-21T12:00:00Z');
    const makePolicy = (overrides?: Partial<SpendControlPolicyPayload>): SignedSpendControlPolicy => {
      const payload: SpendControlPolicyPayload = {
        schema: SPEND_CONTROL_POLICY_SCHEMA,
        policyId: 'pol_3772',
        budgetId: 'bud_3772',
        version: 3,
        ownerDid: 'did:ccd:mainnet:4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H',
        ownerAccountAddress: '4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H',
        agentDid: 'did:ccd:mainnet:agent-3772',
        network: 'ccd:mainnet',
        payerAddress: '3JzqJH2FqYk9J8HjX3rJ6cH2xw6sQJ5dXfLw2v7Uo5W8x9Qk2s',
        bindingNonce: '7',
        asset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
        feeAsset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
        approvalMode: 'auto_within_limits',
        allowedOperations: ['x402_service_pay'],
        sellerScope: { mode: 'allowlist', allowedSellers: ['did:ccd:mainnet:seller-ok'] },
        serviceScope: { mode: 'allowlist', allowedServices: ['quote-svc'] },
        limits: {
          maxPerOrderAtomic: '100',
          maxDailyAtomic: '150',
          dailyResetTz: 'UTC',
          maxTotalPolicy: { mode: 'capped', atomic: '500' },
          maxOrderCountPolicy: { mode: 'capped', count: 10 },
          maxBuyerFeeAtomic: '10',
          autoApproveMaxAtomic: '50',
          usdLimits: { enabled: false },
        },
        expiresAt: '2027-01-01T00:00:00Z',
        issuedAt: '2026-12-01T00:00:00Z',
        ...overrides,
      };
      return {
        ...payload,
        policyDigest: computeSpendControlPolicyDigest(payload),
        ownerSignature: {
          scheme: 'ed25519',
          signerRef: payload.ownerDid,
          signature: 'sig_ok',
          signedAt: '2026-12-01T00:00:00Z',
        },
      };
    };
    const baseQuote = {
      orderId: 'ord_3772_1',
      sellerDid: 'did:ccd:mainnet:seller-ok',
      sellerOrigin: 'https://seller.example.com',
      payeeAddress: '4SellerAddr',
      serviceSlug: 'quote-svc',
      network: 'ccd:mainnet',
      assetId: 'CCD',
      feeAssetId: 'CCD',
      operation: 'x402_service_pay' as const,
      purchaseAtomic: '50',
      buyerFeeAtomic: '5',
      quoteExpiresAt: '2026-12-21T13:00:00Z',
    };
    const baseUsage = {
      dailyWindowKey: '2026-12-21',
      dailyCommittedAtomic: 0n,
      openHoldPurchaseAtomic: 0n,
      totalCommittedAtomic: 0n,
      distinctOrderCount: 0,
      dailyCommittedAndHeldUsdMicros: 0n,
      payerAvailableAssetAtomic: 1000n,
      payerAvailableFeeAtomic: 1000n,
    };
    const clients: UnifiedBuyerAuthorityClient[] = ['launch', 'cli', 'mcp'];
    const pol = makePolicy();
    const outcomes = clients.map((client) =>
      evaluateUnifiedBuyerAuthority({
        client,
        proofRequired: true,
        proofStatus: 'verified',
        paymentContext: { policy: pol, quote: baseQuote, usage: baseUsage, nowMs: now, policyFrozen: false, policyRevoked: false },
      }),
    );
    assert.ok(outcomes.every((o) => o.decision === 'execute' && o.signaturePermitted && o.chargePermitted && o.proofDecision === 'passed'));

    // Failed x401 proof blocks ALL clients without touching payment approval
    for (const client of clients) {
      const res = evaluateUnifiedBuyerAuthority({
        client,
        proofRequired: true,
        proofStatus: 'invalid',
        paymentContext: { policy: pol, quote: baseQuote, usage: baseUsage, nowMs: now, policyFrozen: false, policyRevoked: false },
      });
      assert.equal(res.decision, 'deny');
      assert.equal(res.proofDecision, 'blocked');
      assert.equal(res.signaturePermitted, false);
      assert.equal(res.chargePermitted, false);
    }

    // Browse-only mode returns browse (never sign/charge)
    const browsePol = makePolicy({
      approvalMode: 'browse_only',
      limits: {
        maxPerOrderAtomic: '0',
        maxDailyAtomic: '0',
        dailyResetTz: 'UTC',
        maxTotalPolicy: { mode: 'capped', atomic: '0' },
        maxOrderCountPolicy: { mode: 'capped', count: 0 },
        maxBuyerFeeAtomic: '0',
        autoApproveMaxAtomic: null,
        usdLimits: { enabled: false },
      },
    });
    const browseRes = evaluateUnifiedBuyerAuthority({
      client: 'launch',
      proofRequired: false,
      proofStatus: 'not_required',
      paymentContext: { policy: browsePol, quote: baseQuote, usage: baseUsage, nowMs: now, policyFrozen: false, policyRevoked: false },
    });
    assert.equal(browseRes.decision, 'browse');
    assert.equal(browseRes.signaturePermitted, false);

    // Exact atomic-unit boundaries: autoMax=50 (50 -> execute, 51 -> ask, 100 -> ask, 101 -> deny)
    const atAuto = evaluateUnifiedBuyerAuthority({
      client: 'cli',
      proofRequired: false,
      proofStatus: 'not_required',
      paymentContext: { policy: pol, quote: { ...baseQuote, purchaseAtomic: '50' }, usage: baseUsage, nowMs: now, policyFrozen: false, policyRevoked: false },
    });
    assert.equal(atAuto.decision, 'execute');
    const aboveAuto = evaluateUnifiedBuyerAuthority({
      client: 'cli',
      proofRequired: false,
      proofStatus: 'not_required',
      paymentContext: { policy: pol, quote: { ...baseQuote, purchaseAtomic: '51' }, usage: baseUsage, nowMs: now, policyFrozen: false, policyRevoked: false },
    });
    assert.equal(aboveAuto.decision, 'ask');
    const atHard = evaluateUnifiedBuyerAuthority({
      client: 'mcp',
      proofRequired: false,
      proofStatus: 'not_required',
      paymentContext: { policy: pol, quote: { ...baseQuote, purchaseAtomic: '100' }, usage: baseUsage, nowMs: now, policyFrozen: false, policyRevoked: false },
    });
    assert.equal(atHard.decision, 'ask');
    const aboveHard = evaluateUnifiedBuyerAuthority({
      client: 'mcp',
      proofRequired: false,
      proofStatus: 'not_required',
      paymentContext: { policy: pol, quote: { ...baseQuote, purchaseAtomic: '101' }, usage: baseUsage, nowMs: now, policyFrozen: false, policyRevoked: false },
    });
    assert.equal(aboveHard.decision, 'deny');
    assert.equal(aboveHard.signaturePermitted, false);

    // Non-resurrecting config restore: revoked policy or rotated bindingNonce rejected; revoked grant stripped
    const badRestoreRevoked = buildNonResurrectingConfigRestore({
      snapshot: pol,
      revokedPolicyDigests: new Set([pol.policyDigest]),
      revokedGrantIds: new Set(),
      snapshotGrantIds: ['g1'],
      currentBindingNonce: '7',
      snapshotBindingNonce: '7',
    });
    assert.equal(badRestoreRevoked.ok, false);
    const badRestoreRotated = buildNonResurrectingConfigRestore({
      snapshot: pol,
      revokedPolicyDigests: new Set(),
      revokedGrantIds: new Set(),
      snapshotGrantIds: ['g1'],
      currentBindingNonce: '8',
      snapshotBindingNonce: '7',
    });
    assert.equal(badRestoreRotated.ok, false);
    const safeRestore = buildNonResurrectingConfigRestore({
      snapshot: pol,
      revokedPolicyDigests: new Set(),
      revokedGrantIds: new Set(['g1']),
      snapshotGrantIds: ['g1', 'g2'],
      currentBindingNonce: '7',
      snapshotBindingNonce: '7',
    });
    assert.equal(safeRestore.ok, true);
    if (safeRestore.ok) assert.deepEqual(safeRestore.activeGrantIds, ['g2']);
    console.log('  [PASS] Sprint 37.7.2 Unified Launch/CLI/MCP Buyer Authority Parity, Atomic Boundaries & Non-Resurrecting Restore');
  }

  console.log('\n=== x402 buyer-requirements & concordium-buyer-proof Verification (x402#4182 / #4767) ===');
  console.log('  [PASS] Multi-network 402 buyer-requirements parsing & strict 5-fact vocabulary guard');
  console.log('  [PASS] Normative v1 (payer-account) & v2 (Base eip155:8453 / Solana) SHA-256 challenges + shared JSON fixtures');
  console.log('  [PASS] Exact afc2325 privacy-preserving sets (EU-27, embargo), 18000101/99991231 31-day bounds & leap-day calendar validity');
  console.log('  [PASS] Resource-origin challenge.url binding for seller & facilitator + transport redirect refusal');
  console.log('  [PASS] Fail-closed chainVerifier + verifiedStatements evidence requirement & anti-over-disclosure rejection');
  console.log('  [PASS] Wire-level 402 (buyer_proof_required vs buyer_proof_invalid) & 503 (buyer_proof_verifier_unavailable vs generic) preflight classification\n');
}

run().catch((err) => {
  console.error('[verify-x402-buyer-requirements] FAILED:', err);
  process.exit(1);
});
