// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 13.0.0 (`AO-13A`) Verification — Live Concordium gRPC-Web, Wallet-Proxy &
 * Gasless CIS-8004 Sponsor Transport.
 */

import assert from 'node:assert/strict';
import {
  LocalConcordiumVault,
  createConcordiumNetworkTransport,
  createSponsoredAgentMintTransport,
  formatMicroCcdToCcd,
  isSafeNetworkEndpointUrl,
  resolveGrpcEndpoint,
  resolveWalletProxyUrl,
} from '@agent-os-protocol/local-wallet';
import { handleWalletVaultRoutes } from './panel-routes/wallet-vault-routes.js';

/** Route checks run as the PAIRED human operator; the operator gate itself is covered on the real Panel by verify-phase37-owner-consent. */
const PAIRED_OPERATOR = { isOperatorBrowserRequest: (): boolean => true };

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack : err);
  }
}

async function main(): Promise<void> {
  console.log('verify-live-wallet-transport — Sprint 13.0.0 Live Concordium Transport, Balances & Faucet\n');

  await test('1. Endpoint resolver, SSRF guards & exact microCCD formatting reject unsafe hosts and avoid NaN', () => {
    assert.equal(resolveWalletProxyUrl('mainnet', {}), 'https://wallet-proxy.mainnet.concordium.software');
    assert.equal(resolveWalletProxyUrl('testnet', {}), 'https://wallet-proxy.testnet.concordium.com');
    assert.deepEqual(resolveGrpcEndpoint('mainnet', {}), { host: 'https://grpc.mainnet.concordium.software', port: 20000 });
    assert.deepEqual(resolveGrpcEndpoint('testnet', {}), { host: 'https://grpc.testnet.concordium.com', port: 20000 });

    assert.equal(isSafeNetworkEndpointUrl('https://wallet-proxy.mainnet.concordium.software'), true);
    assert.equal(isSafeNetworkEndpointUrl('http://127.0.0.1:4739', { allowLoopbackHttp: true }), true);
    assert.equal(isSafeNetworkEndpointUrl('http://127.0.0.1:4739', { allowLoopbackHttp: false }), false);
    assert.equal(isSafeNetworkEndpointUrl('https://169.254.169.254/latest/meta-data'), false);
    assert.equal(isSafeNetworkEndpointUrl('https://10.0.0.5/internal'), false);
    assert.equal(isSafeNetworkEndpointUrl('http://evil.example.com/sponsor'), false);

    assert.equal(formatMicroCcdToCcd(0n), '0.000000');
    assert.equal(formatMicroCcdToCcd('15250000'), '15.250000');
    assert.equal(formatMicroCcdToCcd('not-a-number'), '0.000000');
  });

  await test('2. ConcordiumNetworkTransport fetches /v1/global, parses CCD+PLT balances, submits credentials & polls status', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, method: init?.method || 'GET' });
      if (u.endsWith('/v1/global')) {
        return new Response(JSON.stringify({ value: { onChainCommitmentKey: 'aa', bulletproofGenerators: 'bb', genesisString: 'Testnet' } }), { status: 200 });
      }
      if (u.includes('/v1/accBalance/')) {
        return new Response(
          JSON.stringify({
            finalizedBalance: {
              accountAmount: '2500000000',
              accountTokens: [{ tokenId: 'EUDemo', symbol: 'EUR', state: { balance: { value: '1000000', decimals: 6 } } }],
            },
          }),
          { status: 200 },
        );
      }
      if (u.endsWith('/v0/submitCredential')) {
        return new Response(JSON.stringify({ submissionId: 'cc'.repeat(32) }), { status: 200 });
      }
      if (u.includes('/v0/submissionStatus/')) {
        return new Response(JSON.stringify({ status: 'finalized', blockHashes: ['dd'.repeat(32)] }), { status: 200 });
      }
      if (u.includes('/v0/testnetGTUDrop/')) {
        return new Response(JSON.stringify({ submissionId: 'ee'.repeat(32) }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const transport = createConcordiumNetworkTransport({ fetchFn: mockFetch, env: {} });
    const globalCtx = await transport.getGlobalContext('testnet');
    assert.equal((globalCtx as any).genesisString, 'Testnet');

    const bal = await transport.getAccountBalanceAndStatus('testnet', '3kBx2h5Y2veb4hZgAJWPrr8GvQcxoX2G2S5hH1s4s7S8Y9k123');
    assert.equal(bal.exists, true);
    assert.equal(bal.ccdBalanceFormatted, '2500.000000');
    assert.equal(bal.pltBalances.length, 1);
    assert.equal(bal.pltBalances[0].symbol, 'EUR');

    const submitted = await transport.submitCredentialDeployment('testnet', {
      network: 'testnet',
      address: bal.address,
      revealedAttributes: [],
      credentialPayload: { mock: true },
    });
    assert.equal(submitted.txHash, 'cc'.repeat(32));

    const polled = await transport.pollTransactionStatus('testnet', submitted.txHash);
    assert.equal(polled.status, 'finalized');
    assert.equal(polled.blockHash, 'dd'.repeat(32));

    // Faucet works on Testnet and FAILS CLOSED on Mainnet
    const drop = await transport.requestTestnetFaucetDrop('testnet', bal.address);
    assert.equal(drop.ok, true);
    assert.equal(drop.txHash, 'ee'.repeat(32));

    await assert.rejects(
      () => transport.requestTestnetFaucetDrop('mainnet', bal.address),
      /TESTNET_ONLY/,
    );
  });

  await test('3. createSponsoredAgentMintTransport validates SSRF and posts signed Agent ID mint requests', async () => {
    assert.throws(
      () => createSponsoredAgentMintTransport({ sponsorUrl: 'https://169.254.169.254/steal' }),
      /Unsafe AGENT_OS_REGISTRY_SPONSOR_URL/,
    );

    let capturedBody: Record<string, unknown> | null = null;
    const sponsor = createSponsoredAgentMintTransport({
      sponsorUrl: 'https://sponsor.agentosprotocol.com',
      fetchFn: (async (_url: string | URL, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body || '{}'));
        return new Response(JSON.stringify({ agentDid: 'did:ccd:mainnet:agent:qa-1', txHash: '11'.repeat(32), sponsored: true }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const out = await sponsor({
      agentSlug: 'qa-specialist',
      agentCard: { name: 'QA Specialist' },
      cardHash: '22'.repeat(32),
      ownerAddress: '3kBx2h5Y2veb4hZgAJWPrr8GvQcxoX2G2S5hH1s4s7S8Y9k123',
      network: 'mainnet',
      ownershipSignature: {} as any,
    });
    assert.equal(out.sponsored, true);
    assert.equal(out.agentDid, 'did:ccd:mainnet:agent:qa-1');
    assert.equal((capturedBody as any)?.agentSlug, 'qa-specialist');
  });

  await test('4. /api/wallet/balances & /api/wallet/faucet HTTP routes enforce Testnet-only faucet and return live balances', async () => {
    const vault = new LocalConcordiumVault();
    vault.create({ passphrase: 'transport-route-pass-1', network: 'mainnet' });

    const mockTransport = createConcordiumNetworkTransport({
      fetchFn: (async (url: string | URL) => {
        const u = String(url);
        if (u.includes('/v1/accBalance/')) {
          return new Response(JSON.stringify({ finalizedBalance: { accountAmount: '42000000' } }), { status: 200 });
        }
        if (u.includes('/v0/testnetGTUDrop/')) {
          return new Response(JSON.stringify({ submissionId: 'ff'.repeat(32) }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch,
      env: {},
    });

    const invokeRoute = async (method: string, path: string, bodyObj: Record<string, unknown> = {}) => {
      let statusCode = 0;
      let payload: any = null;
      const handled = await handleWalletVaultRoutes(
        {
          req: { headers: { host: '127.0.0.1:4800' } } as any,
          res: {} as any,
          url: new URL(`http://127.0.0.1:4800${path}`),
          path: path.split('?')[0],
          method,
          parseBody: async () => bodyObj,
          sendJson: (_r, data, code) => { statusCode = code ?? 200; payload = data; },
          isAllowedLocalMutation: () => true,
          matchRoute: () => null,
          broadcastWs: () => {},
        },
        { operator: PAIRED_OPERATOR, getVault: () => vault, networkTransport: mockTransport },
      );
      assert.equal(handled, true);
      return { statusCode, payload };
    };

    const balRes = await invokeRoute('GET', '/api/wallet/balances');
    assert.equal(balRes.statusCode, 200);
    assert.equal(balRes.payload.balance.ccdBalanceFormatted, '42.000000');

    // Mainnet faucet attempt MUST fail closed with 400
    const mainFaucet = await invokeRoute('POST', '/api/wallet/faucet', { network: 'mainnet' });
    assert.equal(mainFaucet.statusCode, 400);
    assert.match(String(mainFaucet.payload.error), /TESTNET_ONLY/);

    // Testnet faucet succeeds cleanly
    const testFaucet = await invokeRoute('POST', '/api/wallet/faucet', { network: 'testnet' });
    assert.equal(testFaucet.statusCode, 200);
    assert.equal(testFaucet.payload.faucet.ok, true);
    assert.equal(testFaucet.payload.faucet.txHash, 'ff'.repeat(32));
  });

  console.log(`\nverify-live-wallet-transport: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
