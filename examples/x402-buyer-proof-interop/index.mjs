#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
// Runnable x402 Buyer-Proof Interop Starter Kit (x402-foundation/x402#4182)

import {
  buildConcordiumBuyerProofStatements,
  computeConcordiumBuyerProofChallengeV1,
  computeConcordiumBuyerProofChallengeV2,
  createConcordiumNodeBuyerProofChainVerifier,
  verifyConcordiumBuyerProofEnvelope,
} from '@agent-os-protocol/concordium-commerce';

async function main() {
  const mainnetAccount = '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW';
  const basePayer = '0x857b06519e91e3a54538791bdbb0e22373e36b66';
  const origin = 'https://api.example.com';

  const v1Challenge = computeConcordiumBuyerProofChallengeV1('mainnet', mainnetAccount);
  const v2Challenge = computeConcordiumBuyerProofChallengeV2({
    network: 'mainnet',
    origin,
    payerNetwork: 'eip155:8453',
    payerAddress: basePayer,
  });

  const chainVerifier = createConcordiumNodeBuyerProofChainVerifier({
    dataProvider: {
      async getGlobalParameters(network) {
        return { network, genesisHash: '9dd9ca4d19e9393877d2c44b70f89acb' };
      },
      async getAccountCredentials(_network, accountAddress) {
        return {
          accountAddress,
          credentials: [{ credId: 'cred-demo-01', ipIdentity: 1, active: true, validToYyyymm: '209912' }],
        };
      },
      async getCis8Binding(_network, publicKeyHex) {
        return {
          publicKeyHex,
          credId: 'cred-demo-01',
          accountAddress: mainnetAccount,
          stillBound: true,
        };
      },
    },
    verifyPresentation: ({ proofInfo, expectedChallenge }) =>
      proofInfo.presentation.presentationContext === expectedChallenge,
  });

  const requirements = {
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

  const result = await verifyConcordiumBuyerProofEnvelope({
    requirements,
    paymentNetwork: 'eip155:8453',
    payerAddress: basePayer,
    resourceOrigin: origin,
    extractedStatements: buildConcordiumBuyerProofStatements(['adult', 'eu-residence']),
    proofInfo: {
      type: 'concordium-x402-buyer-proof',
      version: 2,
      network: 'mainnet',
      origin,
      payer: {
        network: 'eip155:8453',
        address: basePayer,
        key: { public_key_hex: 'aabbccdd'.repeat(8), scheme: 'secp256k1' },
      },
      presentation: {
        presentationContext: v2Challenge,
        verifiableCredential: [{ credId: 'cred-demo-01' }],
      },
    },
    chainVerifier,
  });

  console.log(JSON.stringify({ v1Challenge, v2Challenge, verifiedCrossChainBase: result }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
