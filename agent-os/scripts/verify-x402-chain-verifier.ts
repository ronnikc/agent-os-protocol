// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * AO-30A Verification Gate — Turnkey `ConcordiumNodeBuyerProofChainVerifier`
 * (HTTP gateway + SSRF guard + v1 account + v2 CIS-8 cross-chain + fail-closed refusals).
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  BUYER_PROOF_NODE_URL_UNSAFE_CODE,
  buildConcordiumBuyerProofStatements,
  computeConcordiumBuyerProofChallengeV1,
  computeConcordiumBuyerProofChallengeV2,
  createConcordiumNodeBuyerProofChainVerifier,
  validateConcordiumNodeUrl,
  verifyConcordiumBuyerProofEnvelope,
  type X402BuyerRequirementsInfo,
} from '@agent-os-protocol/concordium-commerce';

async function main() {
  console.log('\n=== AO-30A: Turnkey x402 Concordium Buyer-Proof Chain Verifier Gate ===');

  // 1. SSRF URL guard rejects cleartext & metadata endpoints
  const badMeta = validateConcordiumNodeUrl('https://169.254.169.254/latest');
  assert.equal(badMeta.ok, false);
  assert.equal(badMeta.code, BUYER_PROOF_NODE_URL_UNSAFE_CODE);
  const badHttp = validateConcordiumNodeUrl('http://wallet-proxy.mainnet.concordium.software');
  assert.equal(badHttp.ok, false);
  assert.equal(badHttp.code, BUYER_PROOF_NODE_URL_UNSAFE_CODE);
  const okHttps = validateConcordiumNodeUrl('https://wallet-proxy.mainnet.concordium.software/');
  assert.equal(okHttps.ok, true);

  // 2. Start local mock Concordium node HTTP gateway for live HTTP path testing
  const mainnetAcct = '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW';
  // Normative secp256k1 uncompressed public key (generator point G) -> exact Keccak-256 address
  const basePayer = '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf';
  const cis8Key =
    '0479be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8';
  const solanaPubHex = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
  const solanaPayer = 'FVen3X669xLzsi6N2V91DoiyzHzg1uAgqiT8jZ9nS96Z';
  let credentialActive = true;
  let credentialIp = 1;
  let simulateNode503 = false;

  const server = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    if (simulateNode503) {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: 'service_unavailable' }));
      return;
    }
    if (u.pathname === '/v2/global') {
      res.end(JSON.stringify({ network: 'mainnet', genesisHash: '9dd9ca4d19e9393877d2c44b70f89acb' }));
      return;
    }
    if (u.pathname === `/v2/accounts/${mainnetAcct}`) {
      res.end(
        JSON.stringify({
          accountAddress: mainnetAcct,
          credentials: [
            {
              credId: 'cred-live-01',
              ipIdentity: credentialIp,
              active: credentialActive,
              validToYyyymm: '209912',
            },
          ],
        }),
      );
      return;
    }
    if (u.pathname === `/v2/cis8/${cis8Key}` || u.pathname === `/v2/cis8/${solanaPubHex}`) {
      res.end(
        JSON.stringify({
          publicKeyHex: u.pathname.endsWith(solanaPubHex) ? solanaPubHex : cis8Key,
          credId: 'cred-live-01',
          accountAddress: mainnetAcct,
          stillBound: true,
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;

  try {
    let cryptoOk = true;
    let returnVerifiedStatements = true;
    let currentVerifiedFacts: Array<'adult' | 'eu-residence'> = ['adult'];
    const chainVerifier = createConcordiumNodeBuyerProofChainVerifier({
      nodeBaseUrl: `http://127.0.0.1:${port}`,
      allowLoopbackHttp: true,
      verifyPresentation: ({ expectedChallenge, proofInfo }) => {
        const valid = cryptoOk && proofInfo.presentation.presentationContext === expectedChallenge;
        return returnVerifiedStatements
          ? { valid, verifiedStatements: buildConcordiumBuyerProofStatements(currentVerifiedFacts) }
          : { valid };
      },
    });

    const v1Challenge = computeConcordiumBuyerProofChallengeV1('mainnet', mainnetAcct);
    assert.equal(v1Challenge, '76d655feba3d50015bc4df00e3fdf6b010b2ab25d6d3528a7592fd8c444a5a2c');

    const v1Req: X402BuyerRequirementsInfo = {
      facts: ['adult'],
      accepted: [
        {
          proof: 'concordium-buyer-proof',
          version: 1,
          binding: 'payer-account',
          verifier: 'facilitator',
          networks: ['ccd:9dd9ca4d19e9393877d2c44b70f89acb'],
          issuers: { network: 'mainnet', identityProviders: [0, 1] },
        },
      ],
    };

    // 3. Live HTTP v1 verification succeeds using verifiedStatements returned by chainVerifier (no caller extractedStatements needed!)
    currentVerifiedFacts = ['adult'];
    const v1Ok = await verifyConcordiumBuyerProofEnvelope({
      requirements: v1Req,
      paymentNetwork: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb',
      payerAddress: mainnetAcct,
      resourceOrigin: 'https://api.example.com',
      proofInfo: {
        type: 'concordium-x402-buyer-proof',
        version: 1,
        network: 'mainnet',
        account: mainnetAcct,
        presentation: {
          presentationContext: v1Challenge,
          verifiableCredential: [{ credId: 'cred-live-01' }],
        },
      },
      chainVerifier,
    });
    assert.equal(v1Ok.valid, true);
    assert.equal(v1Ok.chainVerified, true);
    assert.equal(v1Ok.credentialIdentityProviderIndex, 1);
    assert.equal(v1Ok.payerControlProven, true);

    // 3b. Missing verified statement evidence MUST fail closed!
    returnVerifiedStatements = false;
    const missingEvidence = await verifyConcordiumBuyerProofEnvelope({
      requirements: v1Req,
      paymentNetwork: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb',
      payerAddress: mainnetAcct,
      resourceOrigin: 'https://api.example.com',
      proofInfo: {
        type: 'concordium-x402-buyer-proof',
        version: 1,
        network: 'mainnet',
        account: mainnetAcct,
        presentation: {
          presentationContext: v1Challenge,
          verifiableCredential: [{ credId: 'cred-live-01' }],
        },
      },
      chainVerifier,
    });
    returnVerifiedStatements = true;
    assert.equal(missingEvidence.valid, false, 'Missing verified statement evidence from presentation MUST fail closed');

    // 4. Live HTTP v2 cross-chain Base (eip155:8453) CIS-8 verification succeeds with exact secp256k1-uncompressed derivation
    currentVerifiedFacts = ['adult', 'eu-residence'];
    const v2Challenge = computeConcordiumBuyerProofChallengeV2({
      network: 'mainnet',
      origin: 'https://api.example.com',
      payerNetwork: 'eip155:8453',
      payerAddress: basePayer,
    });

    const v2Req: X402BuyerRequirementsInfo = {
      facts: ['adult', 'eu-residence'],
      accepted: [
        {
          proof: 'concordium-buyer-proof',
          version: 2,
          binding: 'payer-key',
          verifier: 'seller',
          networks: ['eip155:8453', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'],
          issuers: { network: 'mainnet', identityProviders: [0, 1] },
        },
      ],
    };
    const v2Ok = await verifyConcordiumBuyerProofEnvelope({
      requirements: v2Req,
      paymentNetwork: 'eip155:8453',
      payerAddress: basePayer,
      resourceOrigin: 'https://api.example.com',
      extractedStatements: buildConcordiumBuyerProofStatements(['adult', 'eu-residence']),
      proofInfo: {
        type: 'concordium-x402-buyer-proof',
        version: 2,
        network: 'mainnet',
        origin: 'https://api.example.com',
        payer: {
          network: 'eip155:8453',
          address: basePayer,
          key: { namespace: 'eip155', key_type: 'secp256k1-uncompressed', public_key_hex: cis8Key },
        },
        presentation: {
          presentationContext: v2Challenge,
          verifiableCredential: [{ credId: 'cred-live-01' }],
        },
      },
      chainVerifier,
    });
    assert.equal(v2Ok.valid, true);

    // 4b. Live HTTP v2 cross-chain Solana CIS-8 verification succeeds with exact Ed25519 -> Base58 derivation
    const solChallenge = computeConcordiumBuyerProofChallengeV2({
      network: 'mainnet',
      origin: 'https://api.example.com',
      payerNetwork: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      payerAddress: solanaPayer,
    });
    const solOk = await verifyConcordiumBuyerProofEnvelope({
      requirements: v2Req,
      paymentNetwork: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      payerAddress: solanaPayer,
      resourceOrigin: 'https://api.example.com',
      extractedStatements: buildConcordiumBuyerProofStatements(['adult', 'eu-residence']),
      proofInfo: {
        type: 'concordium-x402-buyer-proof',
        version: 2,
        network: 'mainnet',
        origin: 'https://api.example.com',
        payer: {
          network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
          address: solanaPayer,
          key: { namespace: 'solana', key_type: 'ed25519', public_key_hex: solanaPubHex },
        },
        presentation: {
          presentationContext: solChallenge,
          verifiableCredential: [{ credId: 'cred-live-01' }],
        },
      },
      chainVerifier,
    });
    assert.equal(solOk.valid, true);

    // 4c. Direct chainVerifier call MUST reject compressed secp256k1 key & mismatched payer address fail-closed
    const directCompressedFail = await chainVerifier({
      proofInfo: {
        type: 'concordium-x402-buyer-proof',
        version: 2,
        network: 'mainnet',
        origin: 'https://api.example.com',
        payer: {
          network: 'eip155:8453',
          address: basePayer,
          key: {
            namespace: 'eip155',
            key_type: 'secp256k1-compressed',
            public_key_hex: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
          },
        },
        presentation: {
          presentationContext: v2Challenge,
          verifiableCredential: [{ credId: 'cred-live-01' }],
        },
      },
      matchedEntry: v2Req.accepted[0]!,
      expectedChallenge: v2Challenge,
      paymentNetwork: 'eip155:8453',
      payerAddress: basePayer,
      resourceOrigin: 'https://api.example.com',
    });
    assert.equal(directCompressedFail.accountOrCis8Bound, false);
    assert.equal(directCompressedFail.presentationValid, false);

    // 5. Fail-closed on revoked credential
    credentialActive = false;
    const revoked = await verifyConcordiumBuyerProofEnvelope({
      requirements: v1Req,
      paymentNetwork: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb',
      payerAddress: mainnetAcct,
      resourceOrigin: 'https://api.example.com',
      extractedStatements: buildConcordiumBuyerProofStatements(['adult']),
      proofInfo: {
        type: 'concordium-x402-buyer-proof',
        version: 1,
        network: 'mainnet',
        account: mainnetAcct,
        presentation: {
          presentationContext: v1Challenge,
          verifiableCredential: [{ credId: 'cred-live-01' }],
        },
      },
      chainVerifier,
    });
    assert.equal(revoked.valid, false);
    credentialActive = true;

    // 6. Fail-closed on unaccepted IdP
    currentVerifiedFacts = ['adult'];
    credentialIp = 99;
    const badIp = await verifyConcordiumBuyerProofEnvelope({
      requirements: v1Req,
      paymentNetwork: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb',
      payerAddress: mainnetAcct,
      resourceOrigin: 'https://api.example.com',
      extractedStatements: buildConcordiumBuyerProofStatements(['adult']),
      proofInfo: {
        type: 'concordium-x402-buyer-proof',
        version: 1,
        network: 'mainnet',
        account: mainnetAcct,
        presentation: {
          presentationContext: v1Challenge,
          verifiableCredential: [{ credId: 'cred-live-01' }],
        },
      },
      chainVerifier,
    });
    assert.equal(badIp.valid, false);
    credentialIp = 1;

    // 7. Fail-closed on cryptographic presentation failure
    cryptoOk = false;
    const badCrypto = await verifyConcordiumBuyerProofEnvelope({
      requirements: v1Req,
      paymentNetwork: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb',
      payerAddress: mainnetAcct,
      resourceOrigin: 'https://api.example.com',
      extractedStatements: buildConcordiumBuyerProofStatements(['adult']),
      proofInfo: {
        type: 'concordium-x402-buyer-proof',
        version: 1,
        network: 'mainnet',
        account: mainnetAcct,
        presentation: {
          presentationContext: v1Challenge,
          verifiableCredential: [{ credId: 'cred-live-01' }],
        },
      },
      chainVerifier,
    });
    assert.equal(badCrypto.valid, false);

    // 8. Live HTTP 503 verifier boundary outage returns buyer_proof_verifier_unavailable (distinct from invalid proof)
    cryptoOk = true;
    simulateNode503 = true;
    const outage503 = await verifyConcordiumBuyerProofEnvelope({
      requirements: v1Req,
      paymentNetwork: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb',
      payerAddress: mainnetAcct,
      resourceOrigin: 'https://api.example.com',
      extractedStatements: buildConcordiumBuyerProofStatements(['adult']),
      proofInfo: {
        type: 'concordium-x402-buyer-proof',
        version: 1,
        network: 'mainnet',
        account: mainnetAcct,
        presentation: {
          presentationContext: v1Challenge,
          verifiableCredential: [{ credId: 'cred-live-01' }],
        },
      },
      chainVerifier,
    });
    simulateNode503 = false;
    assert.equal(outage503.valid, false);
    if (!outage503.valid) {
      assert.equal(outage503.code, 'buyer_proof_verifier_unavailable');
    }

    console.log('  [PASS] SSRF node guard, live HTTP v1/v2 CIS-8 verification, HTTP 503 outage boundary & fail-closed revocations/IdP/ZKP checks verified');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error('[verify-x402-chain-verifier] FAILED:', err);
  process.exit(1);
});
