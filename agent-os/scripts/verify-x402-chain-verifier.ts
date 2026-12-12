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
  const basePayer = '0x857b06519e91e3a54538791bdbb0e22373e36b66';
  const cis8Key = '11223344'.repeat(8);
  let credentialActive = true;
  let credentialIp = 1;

  const server = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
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
    if (u.pathname === `/v2/cis8/${cis8Key}`) {
      res.end(
        JSON.stringify({
          publicKeyHex: cis8Key,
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
    const chainVerifier = createConcordiumNodeBuyerProofChainVerifier({
      nodeBaseUrl: `http://127.0.0.1:${port}`,
      allowLoopbackHttp: true,
      verifyPresentation: ({ expectedChallenge, proofInfo }) =>
        cryptoOk && proofInfo.presentation.presentationContext === expectedChallenge,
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

    // 3. Live HTTP v1 verification succeeds
    const v1Ok = await verifyConcordiumBuyerProofEnvelope({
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
    assert.equal(v1Ok.valid, true);
    assert.equal(v1Ok.chainVerified, true);
    assert.equal(v1Ok.credentialIdentityProviderIndex, 1);

    // 4. Live HTTP v2 cross-chain Base (eip155:8453) CIS-8 verification succeeds
    const v2Challenge = computeConcordiumBuyerProofChallengeV2({
      network: 'mainnet',
      origin: 'https://api.example.com',
      payerNetwork: 'eip155:8453',
      payerAddress: basePayer,
    });
    assert.equal(v2Challenge, '9856d5040622f0c7db8610e4e8a396bebebdde6f440ee494df5ec1ebd533192b');

    const v2Req: X402BuyerRequirementsInfo = {
      facts: ['adult', 'eu-residence'],
      accepted: [
        {
          proof: 'concordium-buyer-proof',
          version: 2,
          binding: 'payer-key',
          verifier: 'seller',
          networks: ['eip155:8453'],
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
          key: { public_key_hex: cis8Key, scheme: 'secp256k1' },
        },
        presentation: {
          presentationContext: v2Challenge,
          verifiableCredential: [{ credId: 'cred-live-01' }],
        },
      },
      chainVerifier,
    });
    assert.equal(v2Ok.valid, true);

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

    console.log('  [PASS] SSRF node guard, live HTTP v1/v2 CIS-8 verification & fail-closed revocations/IdP/ZKP checks verified');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error('[verify-x402-chain-verifier] FAILED:', err);
  process.exit(1);
});
