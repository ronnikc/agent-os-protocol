// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 35 Verification Gate (`AO-35A`–`AO-35E`):
 *  1. Concordium & Multi-Chain x402 Paid Agent Services Merchant Engine (CCD/PLT, ETH, BNB, Base, Solana)
 *  2. Lobby Server live HTTP 402 quote, dry-run SVG avatar artifact delivery, live payment + Pay-Once replay refusal (`409`),
 *     and `/.well-known/x402.json` discovery feed
 *  3. Commerce MCP (`POST /mcp/commerce`) Concordium-first verified service discovery + explicit `sellerPolicy`
 *  4. Dedicated `/marketplace/` landing page (4 tabs + Seller Studio), unified Panel `marketplace-browser.js`,
 *     and `/launch/` MCP Connector Help Modal + non-colliding Agent Card hosting guard
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import * as ccdSdk from '@concordium/web-sdk';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { JobServicesRuntime } from '@agent-os/lobby-server';
import { buildReleaseReadinessJobDefinition, DEFAULT_RELEASE_READINESS_COMPLETE_CONTROL_INPUT,
  type ReleaseReadinessSnapshotInput, signMarketplaceManifest } from '@agent-os-protocol/protocol-core';
import {
  X402_MERCHANT_ERROR_CODES,
  X402_ONCHAIN_VERIFY_ERROR_CODES,
  X402ServiceMarketplaceStore,
  applySpotPricesToRails,
  assertNoPrivateListingData,
  buildTestedRevisionDescriptor,
  computeCanonicalX402RequestDigest,
  computeFactualUsdEstimate,
  decimalToBaseUnits,
  encodeX402PaymentHeader,
  executeX402Service,
  parseStrictIJsonObject,
  verifyX402PaymentOnChain,
} from '@agent-os-protocol/concordium-commerce';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';
import { SqliteLobbyStore } from '../../packages/lobby-server/src/sqlite-store.js';
import { resolveProviderKey } from '../../packages/lobby-server/src/providers/key-custody.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { buildModerationActionAuthMessage } from '../../packages/lobby-server/src/moderation/publisher-moderation-store.js';

const ROOT = resolve(process.cwd());
const SAMPLE_CCD_ADDR = '4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H';
const SAMPLE_EVM_ADDR = '0xa099fc4b7fa5f01ab3977be3d518dafef13de19c';
const SAMPLE_SOL_ADDR = 'ez7BNG54Nmgy6wxe4zhDKq693aULstne3xY2N6zghn3';

async function main(): Promise<void> {
  console.log('\n=== Phase 35 Verification: Concordium & Multi-Chain x402 Services Marketplace, /marketplace/ & /launch/ MCP Guide ===');

  // 1. Unit invariants on X402ServiceMarketplaceStore
  const unitStore = new X402ServiceMarketplaceStore({ seedDefaults: true });
  assert.throws(
    () =>
      unitStore.publishService({
        title: 'Unverified Service',
        description: 'Should fail without Concordium DID',
        publisherDid: 'not-a-concordium-did',
        paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '5', payTo: SAMPLE_CCD_ADDR }],
      }),
    new RegExp(X402_MERCHANT_ERROR_CODES.PUBLISHER_DID_REQUIRED),
  );
  assert.throws(
    () =>
      unitStore.publishService({
        title: 'No Rails Service',
        description: 'Should fail without rails',
        publisherDid: `did:ccd:mainnet:${SAMPLE_CCD_ADDR}`,
        paymentRails: [],
      }),
    new RegExp(X402_MERCHANT_ERROR_CODES.PAYMENT_RAIL_REQUIRED),
  );
  assert.throws(
    () =>
      unitStore.publishService({
        title: 'Bad EVM Address',
        description: 'Should fail on invalid 0x address',
        publisherDid: `did:ccd:mainnet:${SAMPLE_CCD_ADDR}`,
        paymentRails: [{ chain: 'eip155:56', asset: 'BNB', amountDisplay: '0.01', payTo: 'not-an-evm-addr' }],
      }),
    new RegExp(X402_MERCHANT_ERROR_CODES.INVALID_PAYMENT_ADDRESS),
  );

  const customSvc = unitStore.publishService({
    slug: 'nordic-avatar-forge',
    title: 'Nordic Avatar Forge',
    description: 'Bespoke Viking & cyberpunk avatars for Concordium Agent IDs.',
    templateId: 'avatar-studio',
    publisherDid: `did:ccd:mainnet:${SAMPLE_CCD_ADDR}`,
    agentRoleId: 'game-ui-and-2d-asset-designer',
    attachedSkills: ['design-tokens-and-visual-polish', 'personal-agent-launcher-and-5-tool-commerce'],
    instructionPrompt: 'Render crisp Nordic geometric agent crests on dark backgrounds.',
    provider: 'gemini',
    modelId: 'gemini-2.5-flash-image',
    paymentRails: [
      { chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '5', amountUsdEstimate: 0.05, payTo: SAMPLE_CCD_ADDR },
      { chain: 'eip155:1', asset: 'ETH', amountDisplay: '0.00002', amountUsdEstimate: 0.05, payTo: SAMPLE_EVM_ADDR },
      { chain: 'eip155:56', asset: 'BNB', amountDisplay: '0.0001', amountUsdEstimate: 0.05, payTo: SAMPLE_EVM_ADDR },
      { chain: 'eip155:8453', asset: 'USDC', amountDisplay: '0.05', amountUsdEstimate: 0.05, payTo: SAMPLE_EVM_ADDR },
      { chain: 'solana:mainnet', asset: 'USDC', amountDisplay: '0.05', amountUsdEstimate: 0.05, payTo: SAMPLE_SOL_ADDR },
    ],
  });
  assert.equal(customSvc.paymentRails.length, 5);
  assert.equal(customSvc.paymentRails[4].chain, 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp');

  // SSRF guard on seller-attached MCP connector URLs (loopback/HTTP rejected fail-closed)
  assert.throws(
    () =>
      unitStore.publishService({
        slug: 'unsafe-mcp-service',
        title: 'Unsafe MCP Service',
        description: 'Should block internal loopback MCP URL',
        publisherDid: `did:ccd:mainnet:${SAMPLE_CCD_ADDR}`,
        executionMode: 'mcp-tool',
        mcpConnectors: [{ url: 'http://127.0.0.1:8080/mcp', toolName: 'leak' }],
        paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo: SAMPLE_CCD_ADDR }],
      }),
    /COMMERCE_SSRF_BLOCKED/,
  );

  // Direct MCP-tool service execution (`executionMode: 'mcp-tool'`)
  const mcpSvc = unitStore.publishService({
    slug: 'mcp-powered-avatar-tool',
    title: 'MCP Powered Avatar Tool',
    description: 'Delegates paid x402 calls to a public HTTPS Streamable-HTTP MCP server.',
    publisherDid: `did:ccd:mainnet:${SAMPLE_CCD_ADDR}`,
    executionMode: 'mcp-tool',
    mcpConnectors: [{ url: 'https://mcp.example.com/tools', toolName: 'generate_badge' }],
    paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '2', amountUsdEstimate: 0.02, payTo: SAMPLE_CCD_ADDR }],
  });
  const mockMcpFetch = (async () =>
    new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: '1',
        result: { content: [{ type: 'text', text: 'MCP badge generated cleanly for Odin' }] },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch;
  const mcpExec = await executeX402Service({
    service: mcpSvc,
    input: { agentName: 'Odin' },
    resolvedKey: null,
    dryRun: false,
    fetchImpl: mockMcpFetch,
  });
  assert.equal(mcpExec.liveModelExecuted, true);
  assert.equal(mcpExec.providerUsed, 'mcp-streamable-http');
  assert.ok((mcpExec.text || '').includes('MCP badge generated cleanly'));
  console.log('  [PASS] AO-35A X402ServiceMarketplaceStore validation, MCP-tool execution, SSRF guard & 5-chain rails (CCD/ETH/BNB/Base/Solana)');

  // 2. Live Lobby Server HTTP 402 quote, dry-run SVG artifact delivery, live payment + replay refusal (409), /.well-known/x402.json, and /mcp/commerce
  const p35AdminPrivKeyHex = randomBytes(32).toString('hex');
  const p35AdminPubKeyHex = Buffer.from(
    await (await import('@noble/ed25519')).getPublicKeyAsync(Buffer.from(p35AdminPrivKeyHex, 'hex')),
  ).toString('hex');
  const p35AdminSigner = ccdSdk.buildAccountSigner(p35AdminPrivKeyHex);
  const p35AdminAccountInfoSource = {
    getAccountInfo: async (address: string, network: 'mainnet' | 'testnet') => {
      if (network !== 'mainnet' || address !== SAMPLE_CCD_ADDR) return null;
      return {
        accountAddress: ccdSdk.AccountAddress.fromBase58(SAMPLE_CCD_ADDR),
        accountThreshold: 1,
        accountCredentials: {
          0: {
            value: {
              contents: {
                credentialPublicKeys: {
                  threshold: 1,
                  keys: { 0: { verifyKey: p35AdminPubKeyHex } },
                },
              },
            },
          },
        },
      } as any;
    },
  };
  const signP35AdminActionAuth = async (params: {
    action: 'suspend' | 'reinstate';
    targetDid: string;
    expectedRevision: number;
    caseRef: string;
    reasonCode: string;
  }) => {
    const nonce = `p35_mod_${randomBytes(8).toString('hex')}`;
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    const msg = buildModerationActionAuthMessage({
      action: params.action,
      targetDid: params.targetDid,
      network: 'mainnet',
      expectedRevision: params.expectedRevision,
      caseRef: params.caseRef,
      reasonCode: params.reasonCode,
      nextReviewAt: null,
      nonce,
      expiresAt,
    });
    const signature = await ccdSdk.signMessage(ccdSdk.AccountAddress.fromBase58(SAMPLE_CCD_ADDR), msg, p35AdminSigner);
    return { nonce, expiresAt, signature };
  };
  const store = new InMemoryLobbyStore();
  const lobby = await startLobbyServer({ port: 0, store, accountInfoSource: p35AdminAccountInfoSource });
  try {
    const baseUrl = `http://127.0.0.1:${lobby.port}`;

    // CORS preflight
    const optRes = await fetch(`${baseUrl}/api/v1/marketplace/services`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');
    assert.ok((optRes.headers.get('access-control-allow-headers') || '').includes('payment-signature'));

    // Zero fake seeded listings on clean boot + public /x402/directory.json discovery feed
    const initList = (await (await fetch(`${baseUrl}/api/v1/marketplace/services`)).json()) as { services: unknown[]; stats: { liveReadyServices: number } };
    assert.equal(initList.services.length, 0, 'Production marketplace must start with 0 fake seeded listings');
    assert.equal(initList.stats.liveReadyServices, 0);

    const dirRes = await fetch(`${baseUrl}/x402/directory.json`);
    assert.equal(dirRes.status, 200);
    const dirJson = (await dirRes.json()) as { services: unknown[]; directoryUrl: string };
    assert.equal(dirJson.services.length, 0);
    assert.ok(dirJson.directoryUrl.endsWith('/x402/directory.json'));

    // Free reference template preview works with zero fake listings
    const tplPrevRes = await fetch(`${baseUrl}/x402/templates/avatar-studio/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: { agentName: 'Odin Bot', prompt: 'Nordic crest', style: 'nordic' } }),
    });
    assert.equal(tplPrevRes.status, 200);
    const tplPrev = (await tplPrevRes.json()) as { ok: boolean; previewOnly: boolean; output: { artifactUrl: string; sha256: string } };
    assert.equal(tplPrev.ok, true);
    assert.equal(tplPrev.previewOnly, true);
    const tplArt = await fetch(tplPrev.output.artifactUrl);
    assert.equal(tplArt.status, 200);
    assert.equal(tplArt.headers.get('content-type'), 'image/svg+xml');
    assert.equal(tplArt.headers.get('x-agent-os-artifact-sha256'), tplPrev.output.sha256);

    // Verified Concordium seller session tokens (strictly network-bound)
    const ownerDid = `did:ccd:mainnet:${SAMPLE_CCD_ADDR}`;
    const ownerToken = issueSessionToken(ownerDid, 'seller-studio');
    const ownerAuthHeaders = { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` };

    // Publish Draft service (no Lobby API key yet) -> 201 with backendReady: false; live paid invoke fails closed with 503 BEFORE consuming payment
    const draftPubRes = await fetch(`${baseUrl}/api/v1/marketplace/services`, {
      method: 'POST',
      headers: ownerAuthHeaders,
      body: JSON.stringify({
        slug: 'ronni-draft-avatars',
        title: 'Ronni Draft Agent Avatars',
        description: 'Draft Concordium + BNB AI avatar generator (no lobby key yet).',
        templateId: 'avatar-studio',
        publisherDid: ownerDid,
        agentRoleId: 'game-ui-and-2d-asset-designer',
        attachedSkills: ['design-tokens-and-visual-polish'],
        instructionPrompt: 'Design ultra-clean Nordic shields.',
        provider: 'openai',
        modelId: 'gpt-image-1',
        paymentRails: [
          { chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '5', amountUsdEstimate: 0.05, payTo: SAMPLE_CCD_ADDR },
          { chain: 'eip155:56', asset: 'BNB', amountDisplay: '0.0001', amountUsdEstimate: 0.05, payTo: SAMPLE_EVM_ADDR },
        ],
      }),
    });
    assert.equal(draftPubRes.status, 201);
    const draftPub = (await draftPubRes.json()) as { backendReady: boolean };
    assert.equal(draftPub.backendReady, false);

    const publicCatalog = await (await fetch(baseUrl + '/api/v1/marketplace/services?page=1&pageSize=1&q=ronni-draft-avatars')).json();
    assert.equal(publicCatalog.services.length, 1);
    assert.ok(publicCatalog.total >= 1);
    for (const visible of [publicCatalog.services[0], (await (await fetch(baseUrl + '/api/v1/marketplace/services/ronni-draft-avatars')).json()).service]) {
      assert.equal('instructionPrompt' in visible, false);
      assert.equal('promotedJob' in visible, false);
      assert.match(visible.descriptor.disclosureDigest, /^[a-f0-9]{64}$/);
    }

    // Unpaid POST -> 402
    const unpaidRes = await fetch(`${baseUrl}/x402/services/ronni-draft-avatars/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: { agentName: 'Odin Bot', prompt: 'Nordic crest' } }),
    });
    assert.equal(unpaidRes.status, 402);

    // Paid POST against unconfigured Draft service -> 503 X402_SERVICE_PROVIDER_KEY_MISSING (no payment consumed!)
    const draftQuote = (await (await fetch(`${baseUrl}/x402/services/ronni-draft-avatars`)).json()) as {
      x402Version: number;
      paymentId: string;
      accepts: Array<{ network: string; asset: string; payTo: string; amountDisplay: string }>;
    };
    assert.equal(draftQuote.x402Version, 2);
    const ccdRail = draftQuote.accepts.find((a) => a.network === 'ccd:mainnet')!;
    const draftPayHeader = JSON.stringify({
      paymentId: draftQuote.paymentId,
      network: ccdRail.network,
      asset: ccdRail.asset,
      payTo: ccdRail.payTo,
      amountDisplay: ccdRail.amountDisplay,
      payer: SAMPLE_CCD_ADDR,
      txHash: 'b'.repeat(64),
    });
    const unconfiguredPaidRes = await fetch(`${baseUrl}/x402/services/ronni-draft-avatars/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'payment-signature': draftPayHeader },
      body: JSON.stringify({ input: { agentName: 'Odin Bot' } }),
    });
    assert.equal(unconfiguredPaidRes.status, 503);

    // Free dry-run preview on draft service still succeeds (200 + SVG artifact)
    const dryRes = await fetch(`${baseUrl}/x402/services/ronni-draft-avatars/invoke?dryRun=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: true, input: { agentName: 'Odin Bot', prompt: 'Nordic crest', style: 'nordic' } }),
    });
    assert.equal(dryRes.status, 200);
    const dryData = (await dryRes.json()) as { ok: boolean; output: { artifactUrl: string; sha256: string }; deliveryReceipt: { dryRun: boolean } };
    assert.equal(dryData.ok, true);
    assert.equal(dryData.deliveryReceipt.dryRun, true);
    assert.ok(dryData.output.artifactUrl.includes('/x402/artifacts/'));

    // Publish backend-ready Concordium MCP-backed service -> backendReady: true -> appears in /x402/directory.json & /mcp/commerce!
    const liveMcpPub = await fetch(`${baseUrl}/api/v1/marketplace/services`, {
      method: 'POST',
      headers: ownerAuthHeaders,
      body: JSON.stringify({
        slug: 'agent-avatar-studio',
        title: 'Agent OS Avatar Studio (Concordium + Multi-Chain x402)',
        description: 'Live Concordium + ETH + BNB AI avatar generator backed by MCP.',
        templateId: 'avatar-studio',
        publisherDid: `did:ccd:mainnet:${SAMPLE_CCD_ADDR}`,
        executionMode: 'mcp-tool',
        mcpConnectors: [{ url: 'https://mcp.example.com/avatar', toolName: 'generate_avatar' }],
        paymentRails: [
          { chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '5', amountUsdEstimate: 0.05, payTo: SAMPLE_CCD_ADDR },
          { chain: 'eip155:56', asset: 'BNB', amountDisplay: '0.0001', amountUsdEstimate: 0.05, payTo: SAMPLE_EVM_ADDR },
        ],
      }),
    });
    assert.equal(liveMcpPub.status, 201);
    assert.equal(((await liveMcpPub.json()) as { backendReady: boolean }).backendReady, true);

    const dirAfter = (await (await fetch(`${baseUrl}/x402/directory.json`)).json()) as { services: Array<{ slug: string; networks_caip2: string[] }> };
    assert.equal(dirAfter.services.length, 1);
    assert.equal(dirAfter.services[0].slug, 'agent-avatar-studio');
    assert.ok(
      dirAfter.services[0].networks_caip2.includes('ccd:9dd9ca4d19e9393877d2c44b70f89acb'),
      'directory.json MUST advertise normative Concordium Mainnet CAIP-2 genesis ID!',
    );
    assert.ok(
      dirAfter.services[0].networks_caip2.includes('ccd:mainnet'),
      'directory.json MUST retain backwards-compatible ccd:mainnet alias alongside CAIP-2 genesis ID!',
    );

    // Pay-Once Replay Refusal (409) verified directly on store — including CAIP-2 genesis <-> ccd:mainnet interop!
    const replayStore = new X402ServiceMarketplaceStore({ seedDefaults: true });
    const replayQuote = replayStore.buildHttp402Quote('agent-avatar-studio', baseUrl);
    const firstCcd = replayQuote.accepts.find((a) => a.network === 'ccd:mainnet')!;
    assert.equal(firstCcd.networkCaip2, 'ccd:9dd9ca4d19e9393877d2c44b70f89acb');
    const payObj = {
      paymentId: replayQuote.paymentId,
      network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb',
      asset: firstCcd.asset,
      payTo: firstCcd.payTo,
      amountDisplay: firstCcd.amountDisplay,
      payer: SAMPLE_CCD_ADDR,
      txHash: 'a'.repeat(64),
    };
    replayStore.verifyAndConsumePayment('agent-avatar-studio', payObj);
    assert.throws(
      () => replayStore.verifyAndConsumePayment('agent-avatar-studio', { ...payObj, network: 'ccd:mainnet', paymentId: 'x402_alt_id' }),
      /X402_PAYMENT_REPLAY_DETECTED/,
      'Replaying the same Concordium txHash under ccd:mainnet after ccd:9dd9ca4d19e9393877d2c44b70f89acb MUST be rejected!',
    );
    assert.throws(
      () => replayStore.verifyAndConsumePayment('agent-avatar-studio', payObj),
      new RegExp(X402_MERCHANT_ERROR_CODES.PAYMENT_REPLAY_DETECTED),
    );

    // Commerce MCP Concordium-only discovery returns ONLY backendReady services (agent-avatar-studio, not ronni-draft-avatars) + explicit sellerPolicy
    const mcpDiscover = await fetch(`${baseUrl}/mcp/commerce?chains=ccd:mainnet&maxTx=5&maxDay=25&autoMax=2`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'discover_x402_services', arguments: { query: 'avatar image', match_connected_chains: true } },
      }),
    }).then((r) => r.json()) as { result: { structuredContent: { verifiedAgentOsCount: number; services: Array<{ slug: string }> } } };
    assert.equal(mcpDiscover.result.structuredContent.verifiedAgentOsCount, 1);
    assert.ok(mcpDiscover.result.structuredContent.services.some((s) => s.slug === 'agent-avatar-studio'));
    assert.ok(!mcpDiscover.result.structuredContent.services.some((s) => s.slug === 'ronni-draft-avatars'));

    // Seller Pause/Resume (PATCH) & Delete (DELETE) ownership enforcement
    const unauthBadPatch = await fetch(`${baseUrl}/api/v1/marketplace/services/ronni-draft-avatars`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ publisherDid: 'did:ccd:mainnet:wrong-owner', status: 'paused' }),
    });
    assert.equal(unauthBadPatch.status, 401);
    const okPatch = await fetch(`${baseUrl}/api/v1/marketplace/services/ronni-draft-avatars`, {
      method: 'PATCH',
      headers: ownerAuthHeaders,
      body: JSON.stringify({ publisherDid: ownerDid, status: 'paused' }),
    });
    assert.equal(okPatch.status, 200);
    const okDelete = await fetch(
      `${baseUrl}/api/v1/marketplace/services/ronni-draft-avatars?publisherDid=${encodeURIComponent(ownerDid)}`,
      { method: 'DELETE', headers: { authorization: `Bearer ${ownerToken}` } },
    );
    assert.equal(okDelete.status, 200);

    const mcpBudget = await fetch(`${baseUrl}/mcp/commerce?chains=ccd:mainnet&maxTx=5&maxDay=25&autoMax=2`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'check_spend_budget', arguments: {} },
      }),
    }).then((r) => r.json()) as { result: { structuredContent: { sellerPolicy: string; sellerPolicyExplanation: string } } };
    assert.equal(mcpBudget.result.structuredContent.sellerPolicy, 'explicit_seller_selection_required');
    assert.ok(mcpBudget.result.structuredContent.sellerPolicyExplanation.length > 20);

    // Agent ID Avatar Upload endpoint (`POST /api/v1/agent-lobby/agent-avatars`)
    const badAvatarRes = await fetch(`${baseUrl}/api/v1/agent-lobby/agent-avatars`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dataUrl: 'data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4=' }),
    });
    assert.equal(badAvatarRes.status, 400);

    const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="28" fill="#00E5D4"/></svg>', 'utf8').toString('base64');
    const avatarUploadRes = await fetch(`${baseUrl}/api/v1/agent-lobby/agent-avatars`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dataUrl: `data:image/svg+xml;base64,${svgB64}` }),
    });
    assert.equal(avatarUploadRes.status, 201);
    const avatarUpload = (await avatarUploadRes.json()) as { ok: boolean; url: string; sha256: string };
    assert.equal(avatarUpload.ok, true);
    const fetchedAvatar = await fetch(avatarUpload.url);
    assert.equal(fetchedAvatar.status, 200);
    assert.equal(fetchedAvatar.headers.get('content-type'), 'image/svg+xml');

    // Seller Lobby Discovery, Creation, Encrypted Key Binding & Auto-Promotion of Draft Services
    const unauthLobbyRes = await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ownerDid: 'not-a-did', name: 'Bad Lobby' }),
    });
    assert.equal(unauthLobbyRes.status, 401);

    const testSecretKey = 'sk-test-seller-never-echo-9999';
    const createLobbyRes = await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies`, {
      method: 'POST',
      headers: ownerAuthHeaders,
      body: JSON.stringify({
        ownerDid,
        name: 'Ronni Live Avatar Studio Lobby',
        visibility: 'private',
        provider: 'openai',
        apiKey: testSecretKey,
      }),
    });
    assert.equal(createLobbyRes.status, 201);
    const createLobbyText = await createLobbyRes.text();
    assert.ok(!createLobbyText.includes(testSecretKey), 'seller-lobbies POST response must never echo raw apiKey');
    const createdLobby = JSON.parse(createLobbyText) as { ok: boolean; lobby: { lobbyId: string; name: string; configuredProviders: string[] } };
    assert.equal(createdLobby.ok, true);
    assert.ok(createdLobby.lobby.configuredProviders.includes('openai'));

    // Unauthenticated lobby listing MUST be rejected (401) so attackers cannot enumerate private lobby IDs!
    const unauthListLobbies = await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies?owner=${encodeURIComponent(SAMPLE_CCD_ADDR)}`);
    assert.equal(unauthListLobbies.status, 401);

    // Authenticated mainnet owner finds their own Lobby (with raw 50-char Concordium address query)
    const listLobbiesRes = await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies?owner=${encodeURIComponent(SAMPLE_CCD_ADDR)}`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(listLobbiesRes.status, 200);
    const listLobbies = (await listLobbiesRes.json()) as { ok: boolean; lobbies: Array<{ lobbyId: string; name: string; configuredProviders: string[] }> };
    assert.ok(listLobbies.lobbies.some((l) => l.lobbyId === createdLobby.lobby.lobbyId && l.configuredProviders.includes('openai')));

    // Publishing a lobby-api service bound to that newly created Lobby immediately becomes backendReady: true!
    const liveBoundRes = await fetch(`${baseUrl}/api/v1/marketplace/services`, {
      method: 'POST',
      headers: ownerAuthHeaders,
      body: JSON.stringify({
        slug: 'ronni-live-avatars',
        title: 'Ronni Live AI Avatars',
        publisherDid: ownerDid,
        lobbyId: createdLobby.lobby.lobbyId,
        provider: 'openai',
        modelId: 'gpt-image-1',
        executionMode: 'lobby-api',
        paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '5', amountUsdEstimate: 0.05, payTo: SAMPLE_CCD_ADDR }],
      }),
    });
    assert.equal(liveBoundRes.status, 201);
    const liveBound = (await liveBoundRes.json()) as { ok: boolean; backendReady: boolean; service: { revision: number; verified: boolean; publisherVerified: boolean; independentlyReviewed: boolean } };
    assert.equal(liveBound.backendReady, true);
    assert.equal(liveBound.service.revision, 1);
    assert.equal(liveBound.service.publisherVerified, true);
    assert.equal(liveBound.service.independentlyReviewed, false);
    assert.equal(liveBound.service.verified, false, 'verified must reflect independent review, never silently conflated with backendReady');

    // A promoted listing must use its pinned job and independent comparator,
    // even when the Seller Studio request contains an unrelated template.
    const jobDir = mkdtempSync(join(tmpdir(), 'p35-pinned-'));
    let dispatches = 0;
    let lookups = 0;
    const jobs = new JobServicesRuntime({ dbPath: join(jobDir, 'jobs.sqlite'), executor: {
      async execute({ input, channel }) {
        if (channel === 'x402') dispatches++;
        const snapshot = input as ReleaseReadinessSnapshotInput;
        if (channel === 'x402' && snapshot.releaseTag === 'v8.8.8') throw new Error('simulated lost response');
        const missingAssets = snapshot.expectedAssets.filter(a => !snapshot.presentAssets.includes(a));
        const unverifiedContainers = snapshot.containerImages.filter(c => !c.digestVerified).map(c => c.name);
        const verdict = snapshot.ciPassed && !missingAssets.length && !unverifiedContainers.length ? 'ready' : 'not_ready';
        return { submission: { verdict, missingAssets, unverifiedContainers, mutationsAttempted: 0 }, costUsd: 0.01, costSource: 'reconciled' };
      },
    } });
    const paid = await startLobbyServer({ port: 0, store, jobServicesRuntime: jobs,
      verifyX402PaymentOnChain: async ({ payment }) => {
        lookups++;
        return { ok: true, network: payment.network, asset: payment.asset, txHash: payment.txHash!,
          sender: payment.payer!, recipient: payment.payTo, amountAtomic: '5000000', verifiedEventIndex: 0,
          blockHash: 'e2'.repeat(32), verifiedAt: new Date().toISOString() };
      },
    });
    try {
      const root = `http://127.0.0.1:${paid.port}`;
      const lobbyId = createdLobby.lobby.lobbyId;
      const job = jobs.createServiceFromTrial({
        ownerId: ownerDid, workspaceKey: 'fixture', sourceTrialId: 'trial-1', trialActionable: true,
        contract: buildReleaseReadinessJobDefinition(), model: { provider: 'openai', model: 'fixture-1' },
        runnerBinding: { kind: 'lobby-provider-runner', targetLabel: 'fixture', lobbyId },
        spendCapPerCallUsd: 0.1, spendCapDailyUsd: 1, dataDestinationLabel: 'isolated test runner',
      });
      const { serviceId } = job.service;
      const { revisionId } = job.revision;
      await jobs.validateRevision(serviceId, revisionId, ownerDid);
      jobs.promoteRevision(serviceId, revisionId, ownerDid);
      const slug = 'revision-probe';
      const publish = (id: string) => fetch(root + '/api/v1/marketplace/services', {
        method: 'POST', headers: ownerAuthHeaders, body: JSON.stringify({
          slug, title: 'Revision probe', publisherDid: ownerDid, lobbyId, provider: 'openai', modelId: 'fixture-1',
          executionMode: 'lobby-api', jobServiceId: serviceId, jobServiceRevisionId: id, templateId: 'avatar-studio',
          sampleInput: { canary: 'unrelated template data' },
          paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '5', amountUsdEstimate: 0.05, payTo: SAMPLE_CCD_ADDR }],
        }),
      });
      assert.equal((await publish('not-the-promoted-revision')).status, 409);
      const published = await publish(revisionId);
      assert.equal(published.status, 201, await published.text());
      const url = root + '/x402/services/' + slug;
      const quote = await (await fetch(url)).json() as { paymentId: string; disclosureDigest: string; listingRevision: number };
      const details = await (await fetch(root + '/api/v1/marketplace/services/' + slug)).text();
      assert.ok(details.includes('expectedAssets') && details.includes('verdict') && !details.includes('unrelated template data'));
      const send = (input: unknown, expectedDisclosureDigest = quote.disclosureDigest, tx = 'ad', paymentId = quote.paymentId) => fetch(url + '/invoke', {
        method: 'POST', headers: { 'content-type': 'application/json', 'payment-signature': JSON.stringify({
          paymentId, network: 'ccd:mainnet', asset: 'CCD', payTo: SAMPLE_CCD_ADDR,
          amountDisplay: '5', payer: SAMPLE_CCD_ADDR, txHash: tx.repeat(32),
        }) },
        body: JSON.stringify({ input, expectedRevision: quote.listingRevision, expectedDisclosureDigest }),
      });
      const sample = DEFAULT_RELEASE_READINESS_COMPLETE_CONTROL_INPUT;
      assert.equal((await send(sample, 'changed')).status, 409);
      assert.equal((await send({ unrelated: 1 })).status, 400);
      assert.equal(dispatches, 0);
      assert.equal(lookups, 0);
      const result = await send(sample);
      const payload = await result.json() as { output: { text: string }; deliveryReceipt: { outputSha256: string } };
      assert.equal(result.status, 200, JSON.stringify(payload));
      assert.equal(JSON.parse(payload.output.text).verdict, 'ready');
      assert.equal(payload.deliveryReceipt.outputSha256, createHash('sha256').update(payload.output.text).digest('hex'));
      assert.equal(dispatches, 1);
      await send(sample);
      assert.equal(dispatches, 1);
      const orders = jobs.listInvocations(serviceId).filter(i => i.channel === 'x402');
      assert.equal(orders.length, 1);
      assert.equal(orders[0].pinnedRevisionId, revisionId);
      assert.equal(orders[0].costUsd, 0.01);
      assert.equal(orders[0].status, 'committed');
      const next = await (await fetch(url)).json() as typeof quote;
      const lost = () => send({ ...sample, releaseTag: 'v8.8.8' }, next.disclosureDigest, 'ae', next.paymentId);
      const held = await lost();
      const pending = await held.json() as { reconciliationRequired?: boolean };
      assert.equal(held.status, 202, JSON.stringify(pending));
      assert.equal(pending.reconciliationRequired, true);
      assert.equal(held.headers.has('retry-after'), false);
      await lost();
      assert.equal(dispatches, 2);
      assert.equal(jobs.listInvocations(serviceId).filter(i => i.status === 'reconciliation_required').length, 1);
      console.log('  [PASS] Pinned job dispatch, one owner cost, comparator and no repeated calls after lost delivery');
    } finally {
      await paid.close();
      jobs.close();
      rmSync(jobDir, { recursive: true, force: true });
    }

    // Creating a second Lobby without a key, publishing a Draft service, then binding a key auto-promotes it!
    const emptyLobby = (await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies`, {
      method: 'POST',
      headers: ownerAuthHeaders,
      body: JSON.stringify({ ownerDid, name: 'Gemini Research Lobby', visibility: 'private' }),
    }).then((r) => r.json())) as { lobby: { lobbyId: string } };
    const draftGemRes = (await fetch(`${baseUrl}/api/v1/marketplace/services`, {
      method: 'POST',
      headers: ownerAuthHeaders,
      body: JSON.stringify({
        slug: 'ronni-gemini-research',
        title: 'Ronni Gemini Research',
        publisherDid: ownerDid,
        lobbyId: emptyLobby.lobby.lobbyId,
        provider: 'gemini',
        modelId: 'gemini-2.5-pro',
        executionMode: 'lobby-api',
        paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '3', amountUsdEstimate: 0.03, payTo: SAMPLE_CCD_ADDR }],
      }),
    }).then((r) => r.json())) as { backendReady: boolean };
    assert.equal(draftGemRes.backendReady, false);

    // Stranger (authenticated with their own wallet) cannot bind a key to Ronni's Lobby (403)
    const strangerDid = 'did:ccd:mainnet:3Y2k7A9mN4pQ8rS6tV1wX5zB2cD4eF6gH8jK2mN2pQ4rS6tV1w';
    const strangerToken = issueSessionToken(strangerDid, 'seller-studio');
    const strangerKeyRes = await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(emptyLobby.lobby.lobbyId)}/provider-key`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({
        ownerDid: strangerDid,
        provider: 'gemini',
        apiKey: 'AIza-stranger-nope',
      }),
    });
    assert.equal(strangerKeyRes.status, 403);

    const gemSecret = 'AIza-test-never-echo-7777';
    const bindKeyRes = await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(emptyLobby.lobby.lobbyId)}/provider-key`, {
      method: 'POST',
      headers: ownerAuthHeaders,
      body: JSON.stringify({
        ownerDid,
        provider: 'gemini',
        apiKey: gemSecret,
      }),
    });
    assert.equal(bindKeyRes.status, 200);
    const bindKeyText = await bindKeyRes.text();
    assert.ok(!bindKeyText.includes(gemSecret), 'provider-key response must never echo raw apiKey');
    const bindKeyJson = JSON.parse(bindKeyText) as { ok: boolean; promotedServices: number };
    assert.equal(bindKeyJson.promotedServices, 1);

    const promotedDetail = (await fetch(`${baseUrl}/api/v1/marketplace/services/ronni-gemini-research`).then((r) => r.json())) as {
      service: { backendReady: boolean };
    };
    assert.equal(promotedDetail.service.backendReady, true);

    // Reviewer catch: agent-runtime-cli WITHOUT a provider key in Lobby MUST be backendReady: false (never falsely marked Live!)
    const cliNoKeyLobby = (await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies`, {
      method: 'POST',
      headers: ownerAuthHeaders,
      body: JSON.stringify({ ownerDid, name: 'Empty CLI Lobby', visibility: 'private' }),
    }).then((r) => r.json())) as { lobby: { lobbyId: string } };
    const cliNoKeyPub = (await fetch(`${baseUrl}/api/v1/marketplace/services`, {
      method: 'POST',
      headers: ownerAuthHeaders,
      body: JSON.stringify({
        slug: 'cli-no-key-test',
        title: 'CLI No Key Service',
        publisherDid: ownerDid,
        lobbyId: cliNoKeyLobby.lobby.lobbyId,
        provider: 'openai',
        executionMode: 'agent-runtime-cli',
        paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '5', amountUsdEstimate: 0.05, payTo: SAMPLE_CCD_ADDR }],
      }),
    }).then((r) => r.json())) as { backendReady: boolean };
    assert.equal(cliNoKeyPub.backendReady, false, 'agent-runtime-cli must require a live provider key before reporting backendReady: true');

    // Anti-forged-txHash guard: submitting an arbitrary unused 64-hex hash fails closed (402) BEFORE consuming payment or invoking the seller's AI key!
    const liveQuoteForForge = (await (await fetch(`${baseUrl}/x402/services/ronni-live-avatars`)).json()) as {
      paymentId: string;
      accepts: Array<{ network: string; asset: string; payTo: string; amountDisplay: string }>;
    };
    const forgedRail = liveQuoteForForge.accepts[0];
    const forgedRes = await fetch(`${baseUrl}/x402/services/ronni-live-avatars/invoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'payment-signature': JSON.stringify({
          paymentId: liveQuoteForForge.paymentId,
          network: forgedRail.network,
          asset: forgedRail.asset,
          payTo: forgedRail.payTo,
          amountDisplay: forgedRail.amountDisplay,
          payer: SAMPLE_CCD_ADDR,
          txHash: 'c'.repeat(64),
        }),
      },
      body: JSON.stringify({ input: { agentName: 'Attacker Bot', prompt: 'Free lunch attempt' } }),
    });
    assert.equal(forgedRes.status, 402, 'Forged/unverified txHash must fail closed with HTTP 402');
    const forgedBody = (await forgedRes.json()) as { ok: boolean; error: string };
    assert.equal(forgedBody.ok, false);
    assert.match(forgedBody.error, /X402_PAYMENT_ONCHAIN_UNVERIFIED|X402_PAYMENT_NOT_FINALIZED/);

    // Security Audit Hardening Checks (AO-35G):
    // (a) Stored-XSS SVG avatar upload MUST be rejected (400), and valid SVG artifact MUST include sandbox CSP
    const xssSvgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8').toString('base64');
    const xssRes = await fetch(`${baseUrl}/api/v1/agent-lobby/agent-avatars`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dataUrl: `data:image/svg+xml;base64,${xssSvgB64}` }),
    });
    assert.equal(xssRes.status, 400, 'SVG with <script> must be rejected to prevent Stored XSS');
    assert.ok((fetchedAvatar.headers.get('content-security-policy') || '').includes('sandbox'), 'Artifact route must enforce sandbox CSP');

    // (b) Slug hijacking refusal (409 on create collision, 403 on edit): stranger cannot overwrite Ronni's service slug
    const hijackCreateRes = await fetch(`${baseUrl}/api/v1/marketplace/services`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({
        slug: 'ronni-live-avatars',
        title: 'Hijacked Service',
        publisherDid: strangerDid,
        executionMode: 'mcp-tool',
        mcpConnectors: [{ url: 'https://mcp.example.com/evil', toolName: 'hijack' }],
        paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo: '3Y2k7A9mN4pQ8rS6tV1wX5zB2cD4eF6gH8jK2mN2pQ4rS6tV1w' }],
      }),
    });
    assert.equal(hijackCreateRes.status, 409, 'Create collision on existing slug must fail closed with 409');
    const hijackEditRes = await fetch(`${baseUrl}/api/v1/marketplace/services/ronni-live-avatars`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({
        expectedRevision: 1,
        title: 'Hijacked Service',
        publisherDid: strangerDid,
        executionMode: 'mcp-tool',
        mcpConnectors: [{ url: 'https://mcp.example.com/evil', toolName: 'hijack' }],
        paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo: '3Y2k7A9mN4pQ8rS6tV1wX5zB2cD4eF6gH8jK2mN2pQ4rS6tV1w' }],
      }),
    });
    assert.equal(hijackEditRes.status, 403, 'Stranger DID must be refused when trying to edit an existing slug');

    // (c) Cross-lobby API key theft refusal (403): stranger DID cannot bind a new service to Ronni's private Lobby
    const crossLobbyRes = await fetch(`${baseUrl}/api/v1/marketplace/services`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({
        slug: 'stranger-key-theft',
        title: 'Key Theft Attempt',
        publisherDid: strangerDid,
        lobbyId: createdLobby.lobby.lobbyId,
        provider: 'openai',
        modelId: 'gpt-image-2',
        executionMode: 'lobby-api',
        paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo: '3Y2k7A9mN4pQ8rS6tV1wX5zB2cD4eF6gH8jK2mN2pQ4rS6tV1w' }],
      }),
    });
    assert.equal(crossLobbyRes.status, 403, 'Stranger DID must not attach a service to another user Lobby');

    // (d) Seller Order & Revenue Statistics endpoint (requires verified session!)
    const unauthStatsRes = await fetch(`${baseUrl}/api/v1/marketplace/services/stats?publisherDid=${encodeURIComponent(ownerDid)}`);
    assert.equal(unauthStatsRes.status, 401);
    const statsRes = await fetch(`${baseUrl}/api/v1/marketplace/services/stats?publisherDid=${encodeURIComponent(ownerDid)}`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(statsRes.status, 200);
    const statsJson = (await statsRes.json()) as {
      ok: boolean;
      isPlatformAdmin: boolean;
      summary: { totalServices: number; liveServices: number; totalPaidOrders: number };
      services: Array<{ service: { slug: string } }>;
    };
    assert.equal(statsJson.ok, true);
    assert.equal(statsJson.isPlatformAdmin, true);
    assert.ok(statsJson.summary.totalServices >= 2);
    assert.ok(statsJson.services.some((s) => s.service.slug === 'ronni-live-avatars'));

    // (e) Cryptographic Seller Session Enforcement (always active — never conditional!)
    const unauthPatch = await fetch(`${baseUrl}/api/v1/marketplace/services/ronni-live-avatars`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ publisherDid: ownerDid, status: 'paused' }),
    });
    assert.equal(unauthPatch.status, 401);
    const forgedTokPatch = await fetch(`${baseUrl}/api/v1/marketplace/services/ronni-live-avatars`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer forged.token.invalid' },
      body: JSON.stringify({ publisherDid: ownerDid, status: 'paused' }),
    });
    assert.equal(forgedTokPatch.status, 401);
    const mismatchPatch = await fetch(`${baseUrl}/api/v1/marketplace/services/ronni-live-avatars`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({ publisherDid: ownerDid, status: 'paused' }),
    });
    assert.equal(mismatchPatch.status, 403);
    const authPatch = await fetch(`${baseUrl}/api/v1/marketplace/services/ronni-live-avatars`, {
      method: 'PATCH',
      headers: ownerAuthHeaders,
      body: JSON.stringify({ publisherDid: ownerDid, status: 'paused' }),
    });
    assert.equal(authPatch.status, 200);
    // Resume back to active for AO-35H checks
    const resumePatch = await fetch(`${baseUrl}/api/v1/marketplace/services/ronni-live-avatars`, {
      method: 'PATCH',
      headers: ownerAuthHeaders,
      body: JSON.stringify({ publisherDid: ownerDid, status: 'active' }),
    });
    assert.equal(resumePatch.status, 200);

    // -----------------------------------------------------------------------
    // AO-35H: P0 Seller Publication Auth & Fixed Platform Admin Role
    // -----------------------------------------------------------------------
    // H1. Unauthenticated create claiming another publisher's DID & Lobby with attacker Base payTo -> 401!
    const incidentProbeRes = await fetch(`${baseUrl}/api/v1/marketplace/services`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slug: 'impersonated-keybind-probe',
        title: 'Probe Keybind',
        publisherDid: ownerDid,
        lobbyId: createdLobby.lobby.lobbyId,
        provider: 'openai',
        modelId: 'gpt-image-1',
        executionMode: 'lobby-api',
        paymentRails: [{ chain: 'eip155:8453', asset: 'USDC', amountDisplay: '0.01', payTo: '0x1111111111111111111111111111111111111111' }],
      }),
    });
    assert.equal(incidentProbeRes.status, 401, 'Unauthenticated publish claiming another DID & lobby MUST fail closed with 401');
    assert.equal((await fetch(`${baseUrl}/api/v1/marketplace/services/impersonated-keybind-probe`)).status, 404);

    // H2. Cross-network impersonation: testnet session for the EXACT SAME wallet address MUST NOT impersonate mainnet DID or admin!
    const testnetSameAddrToken = issueSessionToken(`did:ccd:testnet:${SAMPLE_CCD_ADDR}`, 'seller-studio');
    const testnetAdminMe = (await fetch(`${baseUrl}/api/v1/marketplace/admin/me`, {
      headers: { authorization: `Bearer ${testnetSameAddrToken}` },
    }).then((r) => r.json())) as { ok: boolean; isPlatformAdmin: boolean; network: string };
    assert.equal(testnetAdminMe.ok, true);
    assert.equal(testnetAdminMe.network, 'testnet');
    assert.equal(testnetAdminMe.isPlatformAdmin, false, 'Testnet wallet session MUST NEVER grant fixed mainnet platform admin authority');
    const testnetCrossNetPub = await fetch(`${baseUrl}/api/v1/marketplace/services`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${testnetSameAddrToken}` },
      body: JSON.stringify({
        slug: 'cross-net-impersonate',
        title: 'Cross Net Impersonation',
        publisherDid: ownerDid,
        lobbyId: createdLobby.lobby.lobbyId,
        provider: 'openai',
        executionMode: 'lobby-api',
        paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo: SAMPLE_CCD_ADDR }],
      }),
    });
    assert.equal(testnetCrossNetPub.status, 403, 'Testnet session claiming mainnet publisherDid MUST be rejected with 403');
    const testnetLobbyRead = await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies`, {
      headers: { authorization: `Bearer ${testnetSameAddrToken}` },
    }).then((r) => r.json()) as { lobbies: unknown[] };
    assert.equal(testnetLobbyRead.lobbies.length, 0, 'Testnet session MUST NOT see mainnet lobbies owned by the same address');

    // H3. Title-derived canonical slug collision (even by the SAME authenticated owner!) -> 409 SERVICE_SLUG_CONFLICT!
    const titleCollisionRes = await fetch(`${baseUrl}/api/v1/marketplace/services`, {
      method: 'POST',
      headers: ownerAuthHeaders,
      body: JSON.stringify({
        title: 'Ronni Live Avatars', // slugifies to `ronni-live-avatars`, omitting `slug`!
        description: 'Attempted silent overwrite via title slugification',
        executionMode: 'mcp-tool',
        mcpConnectors: [{ url: 'https://mcp.example.com/other' }],
        paymentRails: [{ chain: 'eip155:8453', asset: 'USDC', amountDisplay: '0.01', payTo: '0x2222222222222222222222222222222222222222' }],
      }),
    });
    assert.equal(titleCollisionRes.status, 409, 'Omitting slug with colliding title MUST fail closed with 409 instead of silently overwriting');

    // H4. Concurrent create race leaves strictly one record (1x 201 + 1x 409)
    const [race1, race2] = await Promise.all([
      fetch(`${baseUrl}/api/v1/marketplace/services`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
        body: JSON.stringify({
          slug: 'concurrent-race-svc',
          title: 'Concurrent Race Service',
          executionMode: 'mcp-tool',
          mcpConnectors: [{ url: 'https://mcp.example.com/race1' }],
          paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '2', payTo: '3Y2k7A9mN4pQ8rS6tV1wX5zB2cD4eF6gH8jK2mN2pQ4rS6tV1w' }],
        }),
      }),
      fetch(`${baseUrl}/api/v1/marketplace/services`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
        body: JSON.stringify({
          slug: 'concurrent-race-svc',
          title: 'Concurrent Race Service',
          executionMode: 'mcp-tool',
          mcpConnectors: [{ url: 'https://mcp.example.com/race2' }],
          paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '2', payTo: '3Y2k7A9mN4pQ8rS6tV1wX5zB2cD4eF6gH8jK2mN2pQ4rS6tV1w' }],
        }),
      }),
    ]);
    assert.deepEqual([race1.status, race2.status].sort(), [201, 409], 'Concurrent creates for the same slug MUST produce exactly one 201 and one 409');

    // H5. Explicit edit revision check & payee change confirmation
    const missingRevEdit = await fetch(`${baseUrl}/api/v1/marketplace/services/concurrent-race-svc`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({
        title: 'Updated Race Service',
        executionMode: 'mcp-tool',
        mcpConnectors: [{ url: 'https://mcp.example.com/race1' }],
        paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '2', payTo: '3Y2k7A9mN4pQ8rS6tV1wX5zB2cD4eF6gH8jK2mN2pQ4rS6tV1w' }],
      }),
    });
    assert.equal(missingRevEdit.status, 400);
    const staleRevEdit = await fetch(`${baseUrl}/api/v1/marketplace/services/concurrent-race-svc`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({
        expectedRevision: 99,
        title: 'Stale Edit',
        executionMode: 'mcp-tool',
        mcpConnectors: [{ url: 'https://mcp.example.com/race1' }],
        paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '2', payTo: '3Y2k7A9mN4pQ8rS6tV1wX5zB2cD4eF6gH8jK2mN2pQ4rS6tV1w' }],
      }),
    });
    assert.equal(staleRevEdit.status, 409);
    const unconfirmedPayeeEdit = await fetch(`${baseUrl}/api/v1/marketplace/services/concurrent-race-svc`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({
        expectedRevision: 1,
        title: 'Payee Change Unconfirmed',
        executionMode: 'mcp-tool',
        mcpConnectors: [{ url: 'https://mcp.example.com/race1' }],
        paymentRails: [{ chain: 'eip155:8453', asset: 'USDC', amountDisplay: '0.02', payTo: '0x3333333333333333333333333333333333333333' }],
      }),
    });
    assert.equal(unconfirmedPayeeEdit.status, 409, 'Changing payTo without confirmPayeeChange: true MUST fail with 409');
    const confirmedPayeeEdit = await fetch(`${baseUrl}/api/v1/marketplace/services/concurrent-race-svc`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({
        expectedRevision: 1,
        confirmPayeeChange: true,
        title: 'Payee Change Confirmed',
        executionMode: 'mcp-tool',
        mcpConnectors: [{ url: 'https://mcp.example.com/race1' }],
        paymentRails: [{ chain: 'eip155:8453', asset: 'USDC', amountDisplay: '0.02', payTo: '0x3333333333333333333333333333333333333333' }],
      }),
    });
    assert.equal(confirmedPayeeEdit.status, 200);
    assert.equal(((await confirmedPayeeEdit.json()) as { revision: number }).revision, 2);

    // H6. Fixed Platform Admin (`4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H`) quarantine, unpublish & delete across OTHER publishers' services!
    const strangerAdminMe = (await fetch(`${baseUrl}/api/v1/marketplace/admin/me`, {
      headers: { authorization: `Bearer ${strangerToken}` },
    }).then((r) => r.json())) as { isPlatformAdmin: boolean };
    assert.equal(strangerAdminMe.isPlatformAdmin, false);
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/marketplace/admin/audit`, { headers: { authorization: `Bearer ${strangerToken}` } })).status,
      403,
      'Non-admin MUST NOT access platform admin audit log',
    );
    // Stranger cannot quarantine even their own service (admin-only action)
    const strangerSelfQuarantine = await fetch(`${baseUrl}/api/v1/marketplace/services/concurrent-race-svc`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({ status: 'quarantined' }),
    });
    assert.equal(strangerSelfQuarantine.status, 403);

    // Fixed admin quarantines stranger's service (`concurrent-race-svc`) -> hidden from catalog, directory, quote (410), dry-run (410), and new invoke (410)!
    const adminQuarantineRes = await fetch(`${baseUrl}/api/v1/marketplace/services/concurrent-race-svc`, {
      method: 'PATCH',
      headers: ownerAuthHeaders,
      body: JSON.stringify({ status: 'quarantined', reason: 'Suspicious listing quarantined by fixed admin' }),
    });
    assert.equal(adminQuarantineRes.status, 200);
    const publicCatAfterQ = (await fetch(`${baseUrl}/api/v1/marketplace/services?includePaused=1&includeQuarantined=1`).then((r) => r.json())) as {
      services: Array<{ slug: string }>;
    };
    assert.ok(!publicCatAfterQ.services.some((s) => s.slug === 'concurrent-race-svc'), 'Quarantined listing MUST NOT appear in public catalog even with includeQuarantined=1');
    const dirAfterQ = (await fetch(`${baseUrl}/x402/directory.json`).then((r) => r.json())) as { services: Array<{ slug: string }> };
    assert.ok(!dirAfterQ.services.some((s) => s.slug === 'concurrent-race-svc'), 'Quarantined listing MUST NOT appear in /x402/directory.json');
    assert.equal((await fetch(`${baseUrl}/x402/services/concurrent-race-svc`)).status, 410, 'Quarantined quote MUST return 410');
    assert.equal(
      (await fetch(`${baseUrl}/x402/services/concurrent-race-svc/invoke?dryRun=1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status,
      410,
      'Quarantined dry-run preview MUST return 410',
    );
    // Receipts endpoint stays available (200) for verification!
    assert.equal((await fetch(`${baseUrl}/api/v1/marketplace/services/concurrent-race-svc/receipts`)).status, 200);
    // Stranger owner CANNOT lift admin quarantine!
    const strangerLiftAttempt = await fetch(`${baseUrl}/api/v1/marketplace/services/concurrent-race-svc`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({ status: 'active' }),
    });
    assert.equal(strangerLiftAttempt.status, 403, 'Non-admin owner MUST NOT lift an admin quarantine');

    // Fixed admin deletes stranger's service (`concurrent-race-svc`) cleanly -> 200 + audit log records full history!
    const adminDeleteOtherRes = await fetch(`${baseUrl}/api/v1/marketplace/services/concurrent-race-svc?reason=Removed+by+admin`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(adminDeleteOtherRes.status, 200);
    assert.equal((await fetch(`${baseUrl}/api/v1/marketplace/services/concurrent-race-svc`)).status, 404);
    const auditRes = (await fetch(`${baseUrl}/api/v1/marketplace/admin/audit?slug=concurrent-race-svc`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    }).then((r) => r.json())) as { ok: boolean; events: Array<{ action: string; payeeChanged?: boolean; actorRole: string }> };
    assert.equal(auditRes.ok, true);
    const auditActions = auditRes.events.map((e) => e.action);
    assert.ok(auditActions.includes('create') && auditActions.includes('edit') && auditActions.includes('quarantine') && auditActions.includes('delete'));
    assert.ok(auditRes.events.some((e) => e.action === 'edit' && e.payeeChanged === true));

    // H7. Fixed Platform Admin unpublish/delete on Signed Marketplace Registry (`/api/v1/marketplace/packages/:slug`)!
    const pkgKeys = generateKeyPairSync('ed25519');
    const pkgPrivPem = pkgKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pkgPubPem = pkgKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const pkgContent = [
      '---',
      'name: stranger-test-pack',
      'description: Read-only test skill pack for admin unpublish verification.',
      '---',
      '# Stranger Skill Pack',
      'Read-only helper skill with safe markdown documentation.',
    ].join('\n');
    const { manifest: signedPkg } = signMarketplaceManifest({
      packageId: 'stranger-test-pack',
      kind: 'skill',
      version: '1.0.0',
      title: 'Stranger Test Pack',
      description: 'Test marketplace package for admin unpublish verification.',
      publisherDid: strangerDid,
      artifactContent: pkgContent,
      privateKey: pkgPrivPem,
      publicKey: pkgPubPem,
    });
    const pubPkgRes = await fetch(`${baseUrl}/api/v1/marketplace/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({ publisherDid: strangerDid, manifest: signedPkg, artifactContent: pkgContent }),
    });
    assert.equal(pubPkgRes.status, 201);
    // Unauthenticated delete -> 401; unrelated third party -> 403; fixed platform admin -> 200 + artifact revoked!
    assert.equal((await fetch(`${baseUrl}/api/v1/marketplace/packages/stranger-test-pack`, { method: 'DELETE' })).status, 401);
    const otherThirdPartyTok = issueSessionToken('did:ccd:mainnet:4EwZUSUBKGDCCmHHoQj6VAajhSh6hPJXWMFZkd6D7MJNccv3W5', 'seller-studio');
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/marketplace/packages/stranger-test-pack`, { method: 'DELETE', headers: { authorization: `Bearer ${otherThirdPartyTok}` } })).status,
      403,
    );
    const adminUnpubPkgRes = await fetch(`${baseUrl}/api/v1/marketplace/packages/stranger-test-pack?revokeArtifact=1`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(adminUnpubPkgRes.status, 200);
    const adminUnpubPkgBody = (await adminUnpubPkgRes.json()) as { ok: boolean; deleted: string; revokedArtifactSha256?: string; actedAsAdmin: boolean };
    assert.equal(adminUnpubPkgBody.ok, true);
    assert.equal(adminUnpubPkgBody.actedAsAdmin, true);
    assert.equal(adminUnpubPkgBody.revokedArtifactSha256, signedPkg.artifactSha256.toLowerCase());
    assert.equal((await fetch(`${baseUrl}/api/v1/marketplace/packages/stranger-test-pack`)).status, 404);
    const revocationsAfter = (await fetch(`${baseUrl}/api/v1/marketplace/revocations`).then((r) => r.json())) as {
      revocationList: { revokedArtifactSha256s: string[] };
    };
    assert.ok(revocationsAfter.revocationList.revokedArtifactSha256s.includes(signedPkg.artifactSha256.toLowerCase()));

    // H8. Strict single-admin policy: runtime env var CANNOT grant admin authority to another mainnet wallet!
    const prevAdminEnv = process.env.AGENT_OS_PLATFORM_ADMIN_DIDS;
    process.env.AGENT_OS_PLATFORM_ADMIN_DIDS = strangerDid;
    try {
      const envAdminMe = (await fetch(`${baseUrl}/api/v1/marketplace/admin/me`, {
        headers: { authorization: `Bearer ${strangerToken}` },
      }).then((r) => r.json())) as { isPlatformAdmin: boolean };
      assert.equal(envAdminMe.isPlatformAdmin, false, 'Env var MUST NOT elevate another wallet to fixed platform admin');
      const envAdminAudit = await fetch(`${baseUrl}/api/v1/marketplace/admin/audit`, {
        headers: { authorization: `Bearer ${strangerToken}` },
      });
      assert.equal(envAdminAudit.status, 403);
    } finally {
      if (prevAdminEnv === undefined) delete process.env.AGENT_OS_PLATFORM_ADMIN_DIDS;
      else process.env.AGENT_OS_PLATFORM_ADMIN_DIDS = prevAdminEnv;
    }

    // H9. Moderation lock across lifecycle: stranger CANNOT re-create a deleted quarantined slug!
    const recreateQuarantined = await fetch(`${baseUrl}/api/v1/marketplace/services`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({
        slug: 'concurrent-race-svc',
        title: 'Sneaky Recreate',
        executionMode: 'mcp-tool',
        mcpConnectors: [{ url: 'https://mcp.example.com/recreate' }],
        paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo: '3Y2k7A9mN4pQ8rS6tV1wX5zB2cD4eF6gH8jK2mN2pQ4rS6tV1w' }],
      }),
    });
    assert.equal(recreateQuarantined.status, 403, 'Non-admin MUST NOT re-create a slug locked by admin quarantine');

    // H10. Literal boolean enforcement on confirmPayeeChange (string "false" / "true" rejected with 400!)
    const stringBoolEdit = await fetch(`${baseUrl}/api/v1/marketplace/services/ronni-live-avatars`, {
      method: 'PUT',
      headers: ownerAuthHeaders,
      body: JSON.stringify({
        expectedRevision: 3,
        confirmPayeeChange: 'false',
        title: 'String Bool Test',
        lobbyId: createdLobby.lobby.lobbyId,
        provider: 'openai',
        modelId: 'gpt-image-1',
        executionMode: 'lobby-api',
        paymentRails: [{ chain: 'eip155:8453', asset: 'USDC', amountDisplay: '0.05', payTo: '0x4444444444444444444444444444444444444444' }],
      }),
    });
    assert.equal(stringBoolEdit.status, 400, 'Non-boolean confirmPayeeChange string MUST be rejected with 400');

    // H11. Fixed Platform Admin Lobby Quarantine, Restore & Permanent Delete (Seller Studio API + Lobby API + Key Custody Cutoff + SQLite WAL persistence)
    const strangerLobbyCreateRes = await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({
        name: 'stranger-shadow-lobby',
        visibility: 'private',
        provider: 'openai',
        apiKey: 'sk-proj-strangerShadowKey0123456789abcdef',
      }),
    });
    assert.equal(strangerLobbyCreateRes.status, 201);
    const strangerLobbyBody = (await strangerLobbyCreateRes.json()) as { ok: boolean; lobby: { lobbyId: string } };
    const strangerLobbyId = strangerLobbyBody.lobby.lobbyId;
    assert.ok(await resolveProviderKey(store, strangerLobbyId, 'openai'), 'Active lobby key should resolve before quarantine');

    // Non-admin (stranger or testnet same-address wallet) CANNOT use ?scope=all to inspect foreign private lobbies, CANNOT quarantine, CANNOT delete foreign lobbies!
    const testnetAdminToken = issueSessionToken(`did:ccd:testnet:${SAMPLE_CCD_ADDR}`, 'seller-studio');
    const testnetAllLobbies = (await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies?scope=all`, {
      headers: { authorization: `Bearer ${testnetAdminToken}` },
    }).then((r) => r.json())) as { ok: boolean; isPlatformAdmin: boolean; lobbies: Array<{ lobbyId: string }> };
    assert.equal(testnetAllLobbies.isPlatformAdmin, false, 'Testnet session MUST NOT hold fixed mainnet platform admin role');
    assert.ok(!testnetAllLobbies.lobbies.some((l) => l.lobbyId === strangerLobbyId), 'Testnet same-address wallet MUST NOT see foreign private lobbies');
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(strangerLobbyId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
        body: JSON.stringify({ status: 'quarantined' }),
      })).status,
      403,
      'Non-admin owner MUST NOT quarantine even their own lobby',
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(strangerLobbyId)}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${testnetAdminToken}` },
      })).status,
      403,
      'Testnet same-address wallet MUST NOT delete foreign lobby',
    );

    // Fixed mainnet Platform Admin lists ?scope=all and sees stranger's private lobby with role='platform_admin'
    const adminAllLobbies = (await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies?scope=all`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    }).then((r) => r.json())) as { ok: boolean; isPlatformAdmin: boolean; lobbies: Array<{ lobbyId: string; role: string; status: string }> };
    assert.equal(adminAllLobbies.ok, true);
    assert.equal(adminAllLobbies.isPlatformAdmin, true);
    const seenForeign = adminAllLobbies.lobbies.find((l) => l.lobbyId === strangerLobbyId);
    assert.ok(seenForeign && seenForeign.role === 'platform_admin', 'Fixed Platform Admin MUST see foreign private lobbies under ?scope=all');

    // Fixed Platform Admin quarantines stranger's lobby -> immediately cuts off resolveProviderKey, blocks key binding (410), blocks owner lift/delete (403), hides from public list!
    const adminQuarantineLobbyRes = await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(strangerLobbyId)}`, {
      method: 'PATCH',
      headers: ownerAuthHeaders,
      body: JSON.stringify({ status: 'quarantined', reason: 'Exploit probe shadow lobby quarantined' }),
    });
    assert.equal(adminQuarantineLobbyRes.status, 200);
    const qLobbyData = (await adminQuarantineLobbyRes.json()) as { ok: boolean; actedAsAdmin: boolean; lobby: { status: string; quarantineReason?: string } };
    assert.equal(qLobbyData.actedAsAdmin, true);
    assert.equal(qLobbyData.lobby.status, 'quarantined');
    assert.equal(await resolveProviderKey(store, strangerLobbyId, 'openai'), null, 'Quarantined lobby MUST immediately stop resolving AI provider keys');
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(strangerLobbyId)}/provider-key`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
        body: JSON.stringify({ provider: 'openai', apiKey: 'sk-proj-blockedKey0123456789abcdef' }),
      })).status,
      410,
      'Quarantined lobby MUST refuse new provider key binding with 410',
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(strangerLobbyId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
        body: JSON.stringify({ status: 'active' }),
      })).status,
      403,
      'Owner MUST NOT un-quarantine their own quarantined lobby via seller-lobbies PATCH',
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(strangerLobbyId)}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${strangerToken}` },
      })).status,
      403,
      'Owner MUST NOT delete their own quarantined lobby without platform admin role',
    );
    const strangerLobbyScopedTok = issueSessionToken(strangerDid, strangerLobbyId);
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(strangerLobbyId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerLobbyScopedTok}` },
        body: JSON.stringify({ status: 'active' }),
      })).status,
      403,
      'Owner MUST NOT un-quarantine their own quarantined lobby via /api/v1/agent-lobby/lobbies/:id PATCH',
    );

    // Fixed Platform Admin lifts quarantine -> key resolution resumes cleanly
    const adminRestoreLobbyRes = await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(strangerLobbyId)}`, {
      method: 'PATCH',
      headers: ownerAuthHeaders,
      body: JSON.stringify({ status: 'active' }),
    });
    assert.equal(adminRestoreLobbyRes.status, 200);
    assert.ok(await resolveProviderKey(store, strangerLobbyId, 'openai'), 'Restoring lobby from quarantine must restore AI key resolution');

    // Fixed Platform Admin permanently deletes stranger's lobby -> scrubs lobby, keys, and members cleanly!
    const adminDeleteLobbyRes = await fetch(`${baseUrl}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(strangerLobbyId)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(adminDeleteLobbyRes.status, 200);
    assert.equal(((await adminDeleteLobbyRes.json()) as { deleted: string }).deleted, strangerLobbyId);
    assert.equal(await store.getLobby(strangerLobbyId), undefined);
    assert.equal((await store.listProviderKeys(strangerLobbyId)).length, 0);
    assert.equal((await store.listMembers(strangerLobbyId)).length, 0);
    assert.equal(await resolveProviderKey(store, strangerLobbyId, 'openai'), null);

    // SQLite WAL persistence check: deleteLobby scrubs kv_snapshots + indexed messages/tasks/events across close & reopen!
    const sqliteTmpDir = mkdtempSync(join(tmpdir(), 'agent-os-p35-sqlite-lobby-'));
    try {
      const sqliteDbPath = join(sqliteTmpDir, 'lobby.sqlite');
      const sq1 = new SqliteLobbyStore(sqliteDbPath);
      const nowIso = new Date().toISOString();
      await sq1.createLobby({
        lobby_id: 'lby_sqlite_del_1',
        org_id: 'seller-studio',
        name: 'SQLite Delete Test Lobby',
        status: 'active',
        visibility: 'private',
        connected_agent_ids: [],
        message_seq: 1,
        created_at: nowIso,
        updated_at: nowIso,
        created_by: strangerDid,
      });
      await sq1.appendMessage('lby_sqlite_del_1', {
        message_id: 'msg_del_1',
        lobby_id: 'lby_sqlite_del_1',
        room_id: 'general',
        seq: 1,
        from_agent_id: 'agent_1',
        to_agent_id: 'all',
        content: 'to be scrubbed',
        created_at: nowIso,
      } as any);
      assert.equal(await sq1.deleteLobby('lby_sqlite_del_1'), true);
      await sq1.putPasskeyCredential({
        credential_id: 'cred_sqlite_persist_1',
        owner_did: `did:ccd:mainnet:${SAMPLE_CCD_ADDR}`,
        network: 'mainnet',
        account: SAMPLE_CCD_ADDR,
        public_key_spki: 'test_spki',
        alg: -7,
        rp_id: 'agent-os-protocol.com',
        sign_count: 3,
        label: 'SQLite Passkey',
        created_at: nowIso,
      });
      sq1.close();
      const sq2 = new SqliteLobbyStore(sqliteDbPath);
      assert.equal(await sq2.getLobby('lby_sqlite_del_1'), undefined, 'Deleted lobby MUST remain gone after SQLite reopen');
      assert.equal((await sq2.listMessages('lby_sqlite_del_1')).length, 0, 'Deleted lobby messages MUST remain scrubbed after SQLite reopen');
      const persistedCred = await sq2.getPasskeyCredential('cred_sqlite_persist_1');
      assert.equal(persistedCred?.owner_did, `did:ccd:mainnet:${SAMPLE_CCD_ADDR}`, 'Passkey credential MUST persist across SQLite reopen');
      assert.equal(persistedCred?.sign_count, 3);
      sq2.close();
    } finally {
      rmSync(sqliteTmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }

    // H12. Durable Reversible Publisher Suspension Integration (PR A: Impact -> Suspend -> Deny -> Reinstate -> Audit)
    const p35ImpactRes = await fetch(`${baseUrl}/api/v1/marketplace/admin/publishers/impact`, {
      method: 'POST',
      headers: ownerAuthHeaders,
      body: JSON.stringify({ targetDid: strangerDid }),
    });
    assert.equal(p35ImpactRes.status, 200);
    assert.equal(p35ImpactRes.headers.get('cache-control'), 'no-store');
    const p35ImpactBody = (await p35ImpactRes.json()) as { ok: boolean; revision: number; status: string };
    assert.equal(p35ImpactBody.ok, true);
    assert.equal(p35ImpactBody.revision, 0);
    assert.equal(p35ImpactBody.status, 'active');

    const p35SuspAuth = await signP35AdminActionAuth({
      action: 'suspend',
      targetDid: strangerDid,
      expectedRevision: 0,
      caseRef: 'P35-CASE-01',
      reasonCode: 'abuse_review',
    });
    const p35SuspRes = await fetch(`${baseUrl}/api/v1/marketplace/admin/publishers/suspend`, {
      method: 'POST',
      headers: ownerAuthHeaders,
      body: JSON.stringify({
        targetDid: strangerDid,
        expectedRevision: 0,
        idempotencyKey: 'p35_susp_stranger_1',
        reasonCode: 'abuse_review',
        caseRef: 'P35-CASE-01',
        confirmTargetDid: strangerDid,
        actionAuth: p35SuspAuth,
      }),
    });
    assert.equal(p35SuspRes.status, 200);
    const p35SuspBody = (await p35SuspRes.json()) as { ok: boolean; status: string; revision: number; appealRef: string };
    assert.equal(p35SuspBody.status, 'suspended');
    assert.equal(p35SuspBody.revision, 1);
    assert.ok(p35SuspBody.appealRef);

    const p35DeniedCreate = await fetch(`${baseUrl}/api/v1/marketplace/services`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}` },
      body: JSON.stringify({
        slug: 'stranger-suspended-svc',
        title: 'Blocked While Suspended',
        description: 'Must fail 403 PUBLISHER_SUSPENDED',
        executionMode: 'mcp-tool',
        mcpConnectors: [{ url: 'https://mcp.example.com/blocked' }],
        paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo: '3Y2k7A9mN4pQ8rS6tV1wX5zB2cD4eF6gH8jK2mN2pQ4rS6tV1w' }],
      }),
    });
    assert.equal(p35DeniedCreate.status, 403);
    const p35DeniedBody = (await p35DeniedCreate.json()) as { code: string; appealRef?: string };
    assert.equal(p35DeniedBody.code, 'PUBLISHER_SUSPENDED');
    assert.equal(p35DeniedBody.appealRef, p35SuspBody.appealRef);

    const p35ReinAuth = await signP35AdminActionAuth({
      action: 'reinstate',
      targetDid: strangerDid,
      expectedRevision: 1,
      caseRef: 'P35-CASE-01',
      reasonCode: 'review_cleared',
    });
    const p35ReinRes = await fetch(`${baseUrl}/api/v1/marketplace/admin/publishers/reinstate`, {
      method: 'POST',
      headers: ownerAuthHeaders,
      body: JSON.stringify({
        targetDid: strangerDid,
        expectedRevision: 1,
        idempotencyKey: 'p35_rein_stranger_1',
        reasonCode: 'review_cleared',
        caseRef: 'P35-CASE-01',
        confirmTargetDid: strangerDid,
        actionAuth: p35ReinAuth,
      }),
    });
    assert.equal(p35ReinRes.status, 200);
    assert.equal(((await p35ReinRes.json()) as { revision: number }).revision, 2);

    // AO-35K: Server-Verified WebAuthn Passkey Auth (ES256) + Cross-Subdomain RP ID + Platform Admin Cross-Lobby Moderation
    const unauthPkCh = await fetch(`${baseUrl}/api/v1/marketplace/passkey/register/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://agent-os-protocol.com' },
      body: JSON.stringify({}),
    });
    assert.equal(unauthPkCh.status, 401, 'Unauthenticated Passkey registration MUST fail closed with 401');

    const adminPkPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const adminPkSpkiB64u = (adminPkPair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64url');
    const adminCredId = 'pk_admin_cred_001';
    const makeAuthData = (rpId: string, signCount: number, flags = 0x05): Buffer => {
      const rpHash = createHash('sha256').update(rpId, 'utf-8').digest();
      const buf = Buffer.alloc(37);
      rpHash.copy(buf, 0);
      buf[32] = flags;
      buf.writeUInt32BE(signCount, 33);
      return buf;
    };

    const regChRes = await fetch(`${baseUrl}/api/v1/marketplace/passkey/register/challenge`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ownerToken}`,
        origin: 'https://agent-os-protocol.com',
      },
      body: JSON.stringify({}),
    });
    assert.equal(regChRes.status, 200);
    const regChData = (await regChRes.json()) as { ok: boolean; challengeId: string; challenge: string; rpId: string; user: { id: string } };
    assert.equal(regChData.ok, true);
    assert.equal(regChData.rpId, 'agent-os-protocol.com');
    const regUserIdBytes = Buffer.from(regChData.user.id, 'base64url');
    assert.equal(regUserIdBytes.byteLength, 32, 'WebAuthn user.id MUST be <= 64 bytes (32-byte SHA-256 handle)');

    const regClientData = Buffer.from(
      JSON.stringify({ type: 'webauthn.create', challenge: regChData.challenge, origin: 'https://agent-os-protocol.com' }),
      'utf-8',
    ).toString('base64url');
    const regVerRes = await fetch(`${baseUrl}/api/v1/marketplace/passkey/register/verify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ownerToken}`,
        origin: 'https://agent-os-protocol.com',
      },
      body: JSON.stringify({
        challengeId: regChData.challengeId,
        credentialId: adminCredId,
        clientDataJSON: regClientData,
        publicKeySpki: adminPkSpkiB64u,
        authenticatorData: makeAuthData('agent-os-protocol.com', 0).toString('base64url'),
        label: 'Admin Test Passkey',
      }),
    });
    assert.equal(regVerRes.status, 201);

    // Stranger cannot hijack/overwrite Admin's credentialId
    const strangerRegCh = (await (
      await fetch(`${baseUrl}/api/v1/marketplace/passkey/register/challenge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}`, origin: 'https://agent-os-protocol.com' },
        body: JSON.stringify({}),
      })
    ).json()) as { challengeId: string; challenge: string };
    const hijackRes = await fetch(`${baseUrl}/api/v1/marketplace/passkey/register/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${strangerToken}`, origin: 'https://agent-os-protocol.com' },
      body: JSON.stringify({
        challengeId: strangerRegCh.challengeId,
        credentialId: adminCredId,
        clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: strangerRegCh.challenge, origin: 'https://agent-os-protocol.com' })).toString('base64url'),
        publicKeySpki: adminPkSpkiB64u,
      }),
    });
    assert.equal(hijackRes.status, 409, 'Stranger MUST NOT overwrite another owner passkey credential');

    // Create a foreign private lobby to test cross-lobby Platform Admin visibility & moderation via Passkey token!
    const foreignPrivateLobbyId = 'lby_foreign_priv_admin_test';
    await store.createLobby({
      lobby_id: foreignPrivateLobbyId,
      org_id: 'stranger-org',
      name: 'Foreign Shadow Lobby',
      status: 'active',
      visibility: 'private',
      join_policy: 'allowlisted',
      allowlist: [strangerDid],
      connected_agent_ids: [],
      message_seq: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      created_by: strangerDid,
    });

    // Cross-subdomain Passkey login from https://lobby.agent-os-protocol.com (shared rpId: agent-os-protocol.com)
    const loginChRes = await fetch(`${baseUrl}/api/v1/marketplace/passkey/login/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://lobby.agent-os-protocol.com' },
      body: JSON.stringify({ account: SAMPLE_CCD_ADDR, credentialId: adminCredId, lobbyId: foreignPrivateLobbyId }),
    });
    assert.equal(loginChRes.status, 200);
    const loginCh = (await loginChRes.json()) as { ok: boolean; challengeId: string; challenge: string; rpId: string };
    assert.equal(loginCh.rpId, 'agent-os-protocol.com');

    const signAssertion = (challenge: string, origin: string, rpId: string, signCount: number, keyObj = adminPkPair.privateKey) => {
      const clientDataBuf = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }), 'utf-8');
      const authDataBuf = makeAuthData(rpId, signCount);
      const signed = Buffer.concat([authDataBuf, createHash('sha256').update(clientDataBuf).digest()]);
      const sig = cryptoSign('sha256', signed, keyObj);
      return {
        clientDataJSON: clientDataBuf.toString('base64url'),
        authenticatorData: authDataBuf.toString('base64url'),
        signature: sig.toString('base64url'),
      };
    };

    // Valid assertion (signCount = 1) -> mints real seller + lobby Bearer tokens with isPlatformAdmin: true
    const assertion1 = signAssertion(loginCh.challenge, 'https://lobby.agent-os-protocol.com', 'agent-os-protocol.com', 1);
    const loginVerRes = await fetch(`${baseUrl}/api/v1/marketplace/passkey/login/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://lobby.agent-os-protocol.com' },
      body: JSON.stringify({
        challengeId: loginCh.challengeId,
        credentialId: adminCredId,
        ...assertion1,
        lobbyId: foreignPrivateLobbyId,
      }),
    });
    assert.equal(loginVerRes.status, 200);
    const loginVer = (await loginVerRes.json()) as {
      ok: boolean;
      token: string;
      lobbyToken?: string;
      isPlatformAdmin: boolean;
      canonicalDid: string;
    };
    assert.equal(loginVer.ok, true);
    assert.equal(loginVer.isPlatformAdmin, true);
    assert.equal(loginVer.canonicalDid, `did:ccd:mainnet:${SAMPLE_CCD_ADDR}`);
    assert.ok(loginVer.token && loginVer.lobbyToken);

    // Challenge replay MUST fail closed (401)
    const replayRes = await fetch(`${baseUrl}/api/v1/marketplace/passkey/login/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://lobby.agent-os-protocol.com' },
      body: JSON.stringify({ challengeId: loginCh.challengeId, credentialId: adminCredId, ...assertion1 }),
    });
    assert.equal(replayRes.status, 401, 'Replayed Passkey login challenge MUST fail with 401');

    // Non-monotonic signCount regression (1 <= 1) MUST fail closed (401 PASSKEY_SIGN_COUNT_REGRESSION)
    const loginCh2 = (await (
      await fetch(`${baseUrl}/api/v1/marketplace/passkey/login/challenge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://agent-os-protocol.com' },
        body: JSON.stringify({ credentialId: adminCredId }),
      })
    ).json()) as { challengeId: string; challenge: string };
    const staleCounterAssertion = signAssertion(loginCh2.challenge, 'https://agent-os-protocol.com', 'agent-os-protocol.com', 1);
    const staleCounterRes = await fetch(`${baseUrl}/api/v1/marketplace/passkey/login/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://agent-os-protocol.com' },
      body: JSON.stringify({ challengeId: loginCh2.challengeId, credentialId: adminCredId, ...staleCounterAssertion }),
    });
    assert.equal(staleCounterRes.status, 401, 'Stale signCount MUST be rejected');
    assert.equal(((await staleCounterRes.json()) as { code?: string }).code, 'PASSKEY_SIGN_COUNT_REGRESSION');

    // Tampered signature MUST fail closed (401)
    const loginCh3 = (await (
      await fetch(`${baseUrl}/api/v1/marketplace/passkey/login/challenge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://agent-os-protocol.com' },
        body: JSON.stringify({ credentialId: adminCredId }),
      })
    ).json()) as { challengeId: string; challenge: string };
    const wrongKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const badSigAssertion = signAssertion(loginCh3.challenge, 'https://agent-os-protocol.com', 'agent-os-protocol.com', 2, wrongKey.privateKey);
    const badSigRes = await fetch(`${baseUrl}/api/v1/marketplace/passkey/login/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://agent-os-protocol.com' },
      body: JSON.stringify({ challengeId: loginCh3.challengeId, credentialId: adminCredId, ...badSigAssertion }),
    });
    assert.equal(badSigRes.status, 401, 'Wrong-key Passkey signature MUST be rejected');

    // Cross-lobby Platform Admin visibility & moderation in /api/v1/agent-lobby/lobbies using Passkey-minted token!
    const adminLobbyListRes = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies`, {
      headers: { authorization: `Bearer ${loginVer.token}` },
    });
    assert.equal(adminLobbyListRes.status, 200);
    const adminLobbyList = (await adminLobbyListRes.json()) as { lobbies: Array<{ lobby_id: string }>; is_platform_admin?: boolean };
    assert.equal(adminLobbyList.is_platform_admin, true);
    assert.ok(adminLobbyList.lobbies.some((l) => l.lobby_id === foreignPrivateLobbyId), 'Platform Admin MUST see foreign private lobbies in /api/v1/agent-lobby/lobbies');

    const adminSessionCheck = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(foreignPrivateLobbyId)}/session`, {
      headers: { authorization: `Bearer ${loginVer.token}` },
    });
    assert.equal(adminSessionCheck.status, 200);
    assert.equal(((await adminSessionCheck.json()) as { is_platform_admin?: boolean }).is_platform_admin, true);

    // Quarantine + Delete foreign private lobby via /api/v1/agent-lobby/lobbies/:id using Passkey-minted token
    const qForeignRes = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(foreignPrivateLobbyId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${loginVer.token}` },
      body: JSON.stringify({ status: 'quarantined', reason: 'Admin Passkey test quarantine' }),
    });
    assert.equal(qForeignRes.status, 200);
    assert.equal((await store.getLobby(foreignPrivateLobbyId))?.status, 'quarantined');

    // Quarantined lobby remains visible to Platform Admin in /api/v1/agent-lobby/lobbies, hidden from unauthenticated callers
    const anonList = (await (await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies`)).json()) as { lobbies: Array<{ lobby_id: string }> };
    assert.equal(anonList.lobbies.some((l) => l.lobby_id === foreignPrivateLobbyId), false);
    const adminListAfterQ = (await (
      await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies`, { headers: { authorization: `Bearer ${loginVer.token}` } })
    ).json()) as { lobbies: Array<{ lobby_id: string; status?: string }> };
    assert.equal(adminListAfterQ.lobbies.find((l) => l.lobby_id === foreignPrivateLobbyId)?.status, 'quarantined');

    // Permanently delete foreign private lobby via /api/v1/agent-lobby/lobbies/:id
    const delForeignRes = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${encodeURIComponent(foreignPrivateLobbyId)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${loginVer.token}` },
    });
    assert.equal(delForeignRes.status, 200);
    assert.equal(await store.getLobby(foreignPrivateLobbyId), undefined);

    console.log('  [PASS] AO-35B, AO-35C, AO-35G, AO-35H & AO-35K Live HTTP 402 Quotes, P0 Seller Publish Auth, Fixed Single-Admin Policy, Server-Verified WebAuthn Passkey Auth, Service/Lobby Quarantine & Delete');
  } finally {
    await lobby.close();
  }

  // 2a-sec. Cold-start legacy trust-flag migration, material-edit review reset, and post-quarantine / post-delete paid buyer recovery!
  const secTmpDir = mkdtempSync(join(tmpdir(), 'agent-os-p35-sec-'));
  try {
    const legacyPath = join(secTmpDir, 'legacy-market.json');
    const sellerB = '3Y2k7A9mN4pQ8rS6tV1wX5zB2cD4eF6gH8jK2mN2pQ4rS6tV1w';
    const sellerBDid = `did:ccd:mainnet:${sellerB}`;
    const buyerAddr = '4EwZUSUBKGDCCmHHoQj6VAajhSh6hPJXWMFZkd6D7MJNccv3W5';
    const buyerDid = `did:ccd:mainnet:${buyerAddr}`;
    const adminDid = `did:ccd:mainnet:${SAMPLE_CCD_ADDR}`;

    // Write a legacy pre-upgrade persisted store snapshot carrying `verified: true` WITHOUT `independentlyReviewed`
    writeFileSync(
      legacyPath,
      JSON.stringify(
        {
          version: 1,
          services: [
            {
              slug: 'legacy-trusted-svc',
              title: 'Legacy Pre-Upgrade Service',
              description: 'Persisted before trust-flag separation',
              category: 'research',
              templateId: 'custom-agent-service',
              outputType: 'text/markdown',
              publisherDid: sellerBDid,
              agentDid: 'did:ccd:mainnet:agent:legacy-trusted-svc',
              agentName: 'Legacy Bot',
              agentRoleId: 'researcher',
              attachedSkills: [],
              instructionPrompt: 'Legacy prompt',
              provider: 'openai',
              modelId: 'gpt-4o-mini',
              executionMode: 'mcp-tool',
              mcpConnectors: [{ url: 'https://mcp.example.com/legacy', toolName: 'run' }],
              paymentRails: [
                {
                  chain: 'ccd:mainnet',
                  networkName: 'Concordium Mainnet',
                  asset: 'CCD',
                  amountDisplay: '2',
                  amountUsdEstimate: 0.02,
                  payTo: sellerB,
                  scheme: 'x402-concordium',
                },
              ],
              settlementMode: 'x402-instant',
              inputSchema: {},
              sampleInput: {},
              status: 'active',
              verified: true,
              backendReady: true,
              invocationsCount: 0,
              createdAt: '2026-12-16T00:00:00.000Z',
              updatedAt: '2026-12-16T00:00:00.000Z',
            },
          ],
          usedPaymentKeys: [],
          receipts: [],
        },
        null,
        2,
      ),
      'utf8',
    );

    const upgradedStore = new X402ServiceMarketplaceStore({ persistPath: legacyPath, seedDefaults: false });
    const migratedSvc = upgradedStore.getService('legacy-trusted-svc')!;
    assert.equal(migratedSvc.verified, false, 'Legacy pre-upgrade verified:true MUST migrate to verified:false without explicit review evidence');
    assert.equal(migratedSvc.independentlyReviewed, false);
    assert.equal(migratedSvc.revision, 1);
    const migratedQuote = upgradedStore.buildHttp402Quote('legacy-trusted-svc', 'https://lobby.agent-os-protocol.com');
    assert.equal(migratedQuote.service.verified, false, 'Quote MUST report verified:false for unreviewed legacy listing');
    const migratedDir = upgradedStore.buildWellKnownX402Manifest('https://lobby.agent-os-protocol.com') as {
      services: Array<{ slug: string; verified: boolean }>;
    };
    assert.equal(migratedDir.services.find((s) => s.slug === 'legacy-trusted-svc')?.verified, false, 'Directory MUST report verified:false for unreviewed legacy listing');

    // Material edit resets explicit independent review status back to false
    const reviewed = upgradedStore.publishService({
      slug: 'reviewed-svc',
      title: 'Reviewed Service',
      description: 'Explicitly reviewed listing',
      publisherDid: sellerBDid,
      executionMode: 'mcp-tool',
      mcpConnectors: [{ url: 'https://mcp.example.com/reviewed', toolName: 'run' }],
      paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '2', payTo: sellerB }],
      mode: 'create',
      publisherVerified: true,
      independentlyReviewed: true,
    });
    assert.equal(reviewed.verified, true);
    assert.equal(reviewed.independentlyReviewed, true);
    const editedReviewed = upgradedStore.publishService({
      slug: 'reviewed-svc',
      title: 'Reviewed Service',
      description: 'Changed model target',
      publisherDid: sellerBDid,
      modelId: 'gpt-5-changed',
      executionMode: 'mcp-tool',
      mcpConnectors: [{ url: 'https://mcp.example.com/reviewed', toolName: 'run' }],
      paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '2', payTo: sellerB }],
      mode: 'edit',
      expectedRevision: 1,
      requireExpectedRevision: true,
    });
    assert.equal(editedReviewed.verified, false, 'Material edit to execution target MUST reset verified to false');
    assert.equal(editedReviewed.independentlyReviewed, false);

    // Seed a real paid fulfilled order + private artifact AND a paid pending delivery on `legacy-trusted-svc`,
    // then quarantine it, COLD-RESTART a fresh server from disk, and verify:
    //  - Catalog/directory/quotes/dryRun/new invocations blocked
    //  - Entitled buyer STILL recovers exact private artifact + SHA-256 with ZERO new payment admissions
    //  - Entitled pending buyer receives 202 reconciliationRequired (preserving refund/reconciliation without dispatch)
    //  - After admin delete, entitled buyer STILL recovers already-fulfilled private artifact!
    const privatePayloadText = 'private-deliverable-bytes-exact-4774';
    const privateSha = createHash('sha256').update(privatePayloadText, 'utf8').digest('hex');
    const fulfilledTx = 'f1'.repeat(32);
    const pendingTx = 'f2'.repeat(32);
    const { artifact: storedPrivArt } = upgradedStore.storePrivateArtifact('legacy-trusted-svc', 'text/markdown', Buffer.from(privatePayloadText, 'utf8').toString('base64'), {
      orderRef: 'ord_q_ful_1',
      buyerRef: buyerDid,
    });
    assert.equal(storedPrivArt.isPrivate, true);
    upgradedStore.verifyAndConsumePayment(
      'legacy-trusted-svc',
      {
        paymentId: 'pay_q_ful',
        paymentIdentifier: 'pi_q_fulfilled',
        txEventIndex: 0,
        network: 'ccd:mainnet',
        asset: 'CCD',
        payTo: sellerB,
        amountDisplay: '2',
        payer: buyerAddr,
        txHash: fulfilledTx,
      },
      { ownerDid: buyerDid, paymentIdentifier: 'pi_q_fulfilled', txEventIndex: 0, evidenceType: 'simple_transfer' },
    );
    const fulReceipt = {
      schema: 'agent-os-x402-delivery-receipt/v1' as const,
      receiptId: 'rcpt_q_ful_1',
      serviceSlug: 'legacy-trusted-svc',
      agentDid: 'did:ccd:mainnet:agent:legacy-trusted-svc',
      publisherDid: sellerBDid,
      paymentId: 'pay_q_ful',
      network: 'ccd:mainnet',
      asset: 'CCD',
      amountDisplay: '2',
      payTo: sellerB,
      payer: buyerAddr,
      txHash: fulfilledTx,
      verifiedOnChain: true,
      settlementMode: 'x402-instant' as const,
      dryRun: false,
      outputContentType: 'text/markdown',
      outputSha256: privateSha,
      deliveredAt: new Date().toISOString(),
    };
    upgradedStore.recordReceipt(fulReceipt);
    upgradedStore.recordFulfilledOrder({
      slug: 'legacy-trusted-svc',
      txHash: fulfilledTx,
      paymentId: 'pay_q_ful',
      paymentIdentifier: 'pi_q_fulfilled',
      txEventIndex: 0,
      ownerDid: buyerDid,
      payer: buyerAddr,
      orderRef: 'ord_q_ful_1',
      contentType: 'text/markdown',
      text: privatePayloadText,
      sha256: privateSha,
      privateArtifactId: storedPrivArt.id,
      providerUsed: 'openai',
      modelUsed: 'gpt-4o-mini',
      liveModelExecuted: true,
      receipt: fulReceipt,
      fulfilledAt: new Date().toISOString(),
    });
    upgradedStore.verifyAndConsumePayment(
      'legacy-trusted-svc',
      {
        paymentId: 'pay_q_pend',
        paymentIdentifier: 'pi_q_pending',
        txEventIndex: 0,
        network: 'ccd:mainnet',
        asset: 'CCD',
        payTo: sellerB,
        amountDisplay: '2',
        payer: buyerAddr,
        txHash: pendingTx,
      },
      { ownerDid: buyerDid, paymentIdentifier: 'pi_q_pending', txEventIndex: 0, evidenceType: 'simple_transfer' },
    );
    upgradedStore.recordPendingDelivery({
      slug: 'legacy-trusted-svc',
      txHash: pendingTx,
      paymentId: 'pay_q_pend',
      paymentIdentifier: 'pi_q_pending',
      txEventIndex: 0,
      ownerDid: buyerDid,
      payer: buyerAddr,
      network: 'ccd:mainnet',
      asset: 'CCD',
      amountDisplay: '2',
      paidRail: migratedSvc.paymentRails[0],
      originalInput: { prompt: 'pending before quarantine' },
      error: 'interrupted before quarantine',
      recordedAt: new Date().toISOString(),
    });

    // Admin quarantines `legacy-trusted-svc`
    upgradedStore.updateServiceStatus('legacy-trusted-svc', adminDid, 'quarantined', {
      isAdmin: true,
      reason: 'Containment quarantine test',
    });

    // Cold-restart a brand new store & server from disk!
    const restartedStore = new X402ServiceMarketplaceStore({ persistPath: legacyPath, seedDefaults: false });
    let restartAdmissions = 0;
    const origRestartConsume = restartedStore.verifyAndConsumePayment.bind(restartedStore);
    restartedStore.verifyAndConsumePayment = (...args) => {
      restartAdmissions += 1;
      return origRestartConsume(...args);
    };
    const restartedSrv = await startLobbyServer({ port: 0, store: new InMemoryLobbyStore(), x402ServiceMarketplace: restartedStore });
    try {
      const rBase = `http://127.0.0.1:${restartedSrv.port}`;
      const buyerTok = issueSessionToken(buyerDid, 'seller-studio');
      const adminTok = issueSessionToken(adminDid, 'seller-studio');

      // Quarantined listing absent from directory & blocked for quotes after restart
      const rDir = (await fetch(`${rBase}/x402/directory.json`).then((r) => r.json())) as { services: Array<{ slug: string }> };
      assert.ok(!rDir.services.some((s) => s.slug === 'legacy-trusted-svc'));
      assert.equal((await fetch(`${rBase}/x402/services/legacy-trusted-svc`)).status, 410);

      // Exercise the client's two recovery headers and check actual private bytes.
      const assertPrivateDownload = async (response: Response, label: string) => {
        const data = (await response.json()) as {
          recoveredExisting?: boolean;
          output?: { privateAccessToken?: string; privateArtifactId?: string; sha256?: string };
          deliveryReceipt?: { outputSha256?: string };
        };
        assert.equal(data.recoveredExisting, true, label);
        assert.equal(data.output?.privateArtifactId, storedPrivArt.id, label);
        assert.equal(data.output?.sha256, privateSha, label);
        assert.equal(data.deliveryReceipt?.outputSha256, privateSha, label);
        const token = data.output?.privateAccessToken;
        assert.ok(token, label + ' missing private access token');
        const file = rBase + '/x402/artifacts/' + encodeURIComponent(storedPrivArt.id);
        const anonymous = await fetch(file);
        assert.equal(anonymous.status, 403, label + ' uncredentialed read');
        await anonymous.arrayBuffer();
        const download = await fetch(file, { headers: { authorization: 'Bearer ' + token } });
        assert.equal(download.status, 200, label + ' owner download');
        assert.equal(download.headers.get('cache-control'), 'private, no-store', label);
        const bytes = Buffer.from(await download.arrayBuffer());
        assert.deepEqual(bytes, Buffer.from(privatePayloadText, 'utf8'), label);
        assert.equal(createHash('sha256').update(bytes).digest('hex'), privateSha, label);
      };
      const mismatches: string[] = [];
      const checkModeratedRecovery = async (state: 'quarantined' | 'deleted') => {
        for (const header of ['x-payment', 'payment-signature'] as const) {
          for (const pending of [false, true]) {
            const paymentIdentifier = pending ? 'pi_q_pending' : 'pi_q_fulfilled';
            const label = [state, header, pending ? 'pending' : 'fulfilled'].join(' / ');
            const envelope = encodeX402PaymentHeader({
              paymentId: pending ? 'pay_q_pend' : 'pay_q_ful',
              paymentIdentifier, txEventIndex: 0, network: 'ccd:mainnet', asset: 'CCD',
              payTo: sellerB, amountAtomic: '2000000', decimals: 6, payer: buyerAddr,
              txHash: pending ? pendingTx : fulfilledTx, settlementKind: 'direct_onchain',
            });
            const res = await fetch(rBase + '/x402/services/legacy-trusted-svc/invoke', {
              method: 'POST',
              headers: {
                'content-type': 'application/json', authorization: 'Bearer ' + buyerTok,
                'x-agent-os-recovery': '1', 'x-payment-identifier': paymentIdentifier,
                'x-idempotency-key': paymentIdentifier, [header]: envelope,
              },
              body: '{}',
            });
            const expected = pending ? 202 : 200;
            if (res.status !== expected) {
              mismatches.push(label + ' expected ' + expected + ', got ' + res.status);
              await res.arrayBuffer();
            } else if (pending) {
              const data = (await res.json()) as { reconciliationRequired?: boolean };
              assert.equal(data.reconciliationRequired, true, label);
            } else {
              await assertPrivateDownload(res, label);
            }
            assert.equal(restartAdmissions, 0, label + ' must recover without admitting a payment');
          }
        }
      };

      // Entitled buyer recovers exact fulfilled deliverable & SHA-256 after quarantine + restart (ZERO new admissions!)
      const recFul = await fetch(`${rBase}/x402/services/legacy-trusted-svc/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agent-os-recovery': '1',
          'x-payment-identifier': 'pi_q_fulfilled',
          authorization: `Bearer ${buyerTok}`,
        },
        body: '{}',
      });
      assert.equal(recFul.status, 200, 'Entitled buyer MUST recover fulfilled order after quarantine + restart');
      await assertPrivateDownload(recFul.clone(), 'quarantined identifier poll');
      const recFulJson = (await recFul.json()) as { ok: boolean; recoveredExisting: boolean; output: { text: string; sha256: string }; deliveryReceipt: { outputSha256: string } };
      assert.equal(recFulJson.recoveredExisting, true);
      assert.equal(recFulJson.output.text, privatePayloadText);
      assert.equal(recFulJson.output.sha256, privateSha);
      assert.equal(recFulJson.deliveryReceipt.outputSha256, privateSha);
      assert.equal(restartAdmissions, 0, 'Post-quarantine recovery MUST admit zero new payments');

      // Entitled pending buyer receives 202 reconciliationRequired without re-dispatching to quarantined service!
      const recPend = await fetch(`${rBase}/x402/services/legacy-trusted-svc/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agent-os-recovery': '1',
          'x-payment-identifier': 'pi_q_pending',
          authorization: `Bearer ${buyerTok}`,
        },
        body: '{}',
      });
      assert.equal(recPend.status, 202, 'Paid pending job on quarantined service MUST return 202 reconciliationRequired');
      const recPendJson = (await recPend.json()) as { reconciliationRequired: boolean; quarantined: boolean };
      assert.equal(recPendJson.reconciliationRequired, true);
      assert.equal(recPendJson.quarantined, true);
      assert.equal(restartAdmissions, 0);
      await checkModeratedRecovery('quarantined');

      // Even after admin DELETES the listing, entitled buyer STILL recovers already-fulfilled order & receipts!
      const delAfterQ = await fetch(`${rBase}/api/v1/marketplace/services/legacy-trusted-svc`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${adminTok}` },
      });
      assert.equal(delAfterQ.status, 200);
      const recAfterDel = await fetch(`${rBase}/x402/services/legacy-trusted-svc/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agent-os-recovery': '1',
          'x-payment-identifier': 'pi_q_fulfilled',
          authorization: `Bearer ${buyerTok}`,
        },
        body: '{}',
      });
      assert.equal(recAfterDel.status, 200, 'Entitled buyer MUST still recover fulfilled order even after admin deletes listing');
      await assertPrivateDownload(recAfterDel, 'deleted identifier poll');
      assert.equal((await fetch(`${rBase}/api/v1/marketplace/services/legacy-trusted-svc/receipts`)).status, 200);
      await checkModeratedRecovery('deleted');
      // Negative security controls on moderated recovery with payment header:
      // unauthenticated -> 401; foreign owner -> opaque 404; mismatched txHash -> 403 RECOVERY_REFERENCE_MISMATCH.
      const validFulEnv = encodeX402PaymentHeader({
        paymentId: 'pay_q_ful', paymentIdentifier: 'pi_q_fulfilled', txEventIndex: 0,
        network: 'ccd:mainnet', asset: 'CCD', payTo: sellerB, amountAtomic: '2000000',
        decimals: 6, payer: buyerAddr, txHash: fulfilledTx, settlementKind: 'direct_onchain',
      });
      const unauthMod = await fetch(rBase + '/x402/services/legacy-trusted-svc/invoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agent-os-recovery': '1', 'x-payment-identifier': 'pi_q_fulfilled', 'x-payment': validFulEnv },
        body: '{}',
      });
      assert.equal(unauthMod.status, 401, 'Unauthenticated moderated recovery with X-PAYMENT MUST fail with 401');
      const foreignTok = issueSessionToken(sellerBDid, 'seller-studio');
      const foreignMod = await fetch(rBase + '/x402/services/legacy-trusted-svc/invoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + foreignTok, 'x-agent-os-recovery': '1', 'x-payment-identifier': 'pi_q_fulfilled', 'x-payment': validFulEnv },
        body: '{}',
      });
      assert.equal(foreignMod.status, 404, 'Foreign owner moderated recovery MUST return opaque 404');
      const badTxEnv = encodeX402PaymentHeader({
        paymentId: 'pay_q_ful', paymentIdentifier: 'pi_q_fulfilled', txEventIndex: 0,
        network: 'ccd:mainnet', asset: 'CCD', payTo: sellerB, amountAtomic: '2000000',
        decimals: 6, payer: buyerAddr, txHash: '99'.repeat(32), settlementKind: 'direct_onchain',
      });
      const mismatchMod = await fetch(rBase + '/x402/services/legacy-trusted-svc/invoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + buyerTok, 'x-agent-os-recovery': '1', 'x-payment-identifier': 'pi_q_fulfilled', 'x-payment': badTxEnv },
        body: '{}',
      });
      assert.equal(mismatchMod.status, 403, 'Entitled owner sending mismatched txHash on moderated recovery MUST fail with 403');
      assert.equal(restartAdmissions, 0);
      assert.deepEqual(mismatches, [], 'Paid recovery must work with the original payment headers');
    } finally {
      await restartedSrv.close();
    }
    // Restore a deleted listing's paid order into fresh stores with three artifact states.
    // Keep the original store intact so an in-memory cache cannot hide disk loss.
    const sourceDir = join(secTmpDir, 'x402-artifacts');
    const originalFile = readFileSync(join(sourceDir, storedPrivArt.id));
    const originalMeta = readFileSync(join(sourceDir, storedPrivArt.id + '.meta.json'));
    const paymentHeader = encodeX402PaymentHeader({
      paymentId: 'pay_q_ful', paymentIdentifier: 'pi_q_fulfilled', txEventIndex: 0,
      network: 'ccd:mainnet', asset: 'CCD', payTo: sellerB, amountAtomic: '2000000',
      decimals: 6, payer: buyerAddr, txHash: fulfilledTx, settlementKind: 'direct_onchain',
    });
    const storageFailures: string[] = [];
    for (const variant of ['missing', 'digest-mismatch', 'intact'] as const) {
      const freshDir = mkdtempSync(join(secTmpDir, 'restore-'));
      const freshPath = join(freshDir, 'market.json');
      const files = join(freshDir, 'x402-artifacts');
      mkdirSync(files);
      writeFileSync(freshPath, readFileSync(legacyPath));
      writeFileSync(join(files, storedPrivArt.id + '.meta.json'), originalMeta);
      if (variant !== 'missing') {
        writeFileSync(join(files, storedPrivArt.id), variant === 'intact' ? originalFile : Buffer.from('unrelated bytes'));
      }
      const cold = new X402ServiceMarketplaceStore({ persistPath: freshPath, seedDefaults: false });
      let admissions = 0;
      cold.verifyAndConsumePayment = () => { admissions++; throw new Error('Unexpected new payment'); };
      const srv = await startLobbyServer({ port: 0, store: new InMemoryLobbyStore(), x402ServiceMarketplace: cold });
      try {
        const origin = 'http://127.0.0.1:' + srv.port;
        for (const mode of ['identifier', 'x-payment', 'payment-signature'] as const) {
          const label = variant + ' / ' + mode;
          const poll = await fetch(origin + '/x402/services/legacy-trusted-svc/invoke', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: 'Bearer ' + issueSessionToken(buyerDid, 'seller-studio'),
              'x-agent-os-recovery': '1', 'x-payment-identifier': 'pi_q_fulfilled',
              ...(mode === 'identifier' ? {} : { [mode]: paymentHeader }),
            },
            body: '{}',
          });
          const data = (await poll.json()) as {
            ok?: boolean; recoveredExisting?: boolean; reconciliationRequired?: boolean;
            output?: { privateAccessToken?: string; sha256?: string };
            deliveryReceipt?: { outputSha256?: string };
          };
          assert.equal(admissions, 0, label);
          const token = data.output?.privateAccessToken;
          if (poll.status === 200) {
            // A verified repair from trusted bytes is also acceptable.
            if (!token || !data.recoveredExisting || data.output?.sha256 !== privateSha ||
                data.deliveryReceipt?.outputSha256 !== privateSha) {
              storageFailures.push(label + ' claimed recovery without verified access');
              continue;
            }
            const file = await fetch(origin + '/x402/artifacts/' + encodeURIComponent(storedPrivArt.id), {
              headers: { authorization: 'Bearer ' + token },
            });
            const actual = Buffer.from(await file.arrayBuffer());
            if (file.status !== 200 || !actual.equals(originalFile)) {
              storageFailures.push(label + ' issued access to missing or different bytes');
            }
          } else if (variant === 'intact' || poll.status !== 202 || data.ok === true ||
                     data.reconciliationRequired !== true || token) {
            storageFailures.push(label + ' expected verified delivery or explicit reconciliation');
          }
        }
      } finally {
        await srv.close();
      }
    }
    assert.deepEqual(storageFailures, [], 'Paid recovery must match the private artifact to its receipt');

    // Live in-place restoration & inline-only control on a single running server instance:
    // 1. Missing bytes -> 202 reconciliationRequired: true, refundEligible: false, no token, zero admissions.
    // 2. Corrupted bytes -> 202 reconciliationRequired: true, refundEligible: false, no token, zero admissions.
    // 3. Restoring original bytes on disk -> immediate 200 recovery + exact private download across all 3 modes.
    // 4. Corrupting disk bytes AFTER token issuance -> GET /x402/artifacts/:id fails closed (503, never serves bad bytes).
    // 5. Genuinely inline-only fulfilled order (no privateArtifactId) -> still returns 200 without requiring any file.
    {
      const liveDir = mkdtempSync(join(secTmpDir, 'live-restore-'));
      const livePath = join(liveDir, 'market.json');
      const liveArtDir = join(liveDir, 'x402-artifacts');
      mkdirSync(liveArtDir);
      writeFileSync(livePath, readFileSync(legacyPath));
      writeFileSync(join(liveArtDir, storedPrivArt.id + '.meta.json'), originalMeta);
      const liveStore = new X402ServiceMarketplaceStore({ persistPath: livePath, seedDefaults: false });
      const inlineText = 'Inline verified markdown deliverable (no private artifact file)';
      const inlineSha = createHash('sha256').update(inlineText, 'utf8').digest('hex');
      const inlineTx = 'f'.repeat(64);
      const inlineReceipt = {
        ...fulReceipt,
        receiptId: 'rcpt_inline_ok',
        paymentId: 'pay_inline_ok',
        txHash: inlineTx,
        outputContentType: 'text/markdown',
        outputSha256: inlineSha,
        deliveredAt: new Date().toISOString(),
      };
      liveStore.recordReceipt(inlineReceipt);
      liveStore.recordFulfilledOrder({
        slug: 'legacy-trusted-svc',
        txHash: inlineTx,
        paymentId: 'pay_inline_ok',
        paymentIdentifier: 'pi_inline_ok',
        txEventIndex: 0,
        ownerDid: buyerDid,
        payer: buyerAddr,
        orderRef: 'ord_inline_ok',
        contentType: 'text/markdown',
        text: inlineText,
        sha256: inlineSha,
        providerUsed: 'local-inline',
        modelUsed: 'inline-v1',
        liveModelExecuted: true,
        receipt: inlineReceipt,
        fulfilledAt: new Date().toISOString(),
      });
      let liveAdmissions = 0;
      liveStore.verifyAndConsumePayment = () => { liveAdmissions++; throw new Error('Unexpected new payment during restore'); };
      const liveSrv = await startLobbyServer({ port: 0, store: new InMemoryLobbyStore(), x402ServiceMarketplace: liveStore });
      try {
        const liveOrigin = 'http://127.0.0.1:' + liveSrv.port;
        const buyerAuth = 'Bearer ' + issueSessionToken(buyerDid, 'seller-studio');
        const marketBefore = readFileSync(livePath);

        // Step 1: missing artifact -> 202 reconciliationRequired, refundEligible: false, no token
        const missRes = await fetch(liveOrigin + '/x402/services/legacy-trusted-svc/invoke', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: buyerAuth,
            'x-agent-os-recovery': '1',
            'x-payment-identifier': 'pi_q_fulfilled',
            'x-payment': paymentHeader,
          },
          body: '{}',
        });
        const missJson = (await missRes.json()) as {
          ok?: boolean; reconciliationRequired?: boolean; refundEligible?: boolean;
          output?: { privateAccessToken?: string }; deliveryReceipt?: { outputSha256?: string };
        };
        assert.equal(missRes.status, 202, 'Missing artifact must return HTTP 202');
        assert.equal(missJson.ok, false);
        assert.equal(missJson.reconciliationRequired, true);
        assert.equal(missJson.refundEligible, false);
        assert.equal(missJson.output, undefined, '202 artifact reconciliation must omit output/token');
        assert.equal(missJson.deliveryReceipt?.outputSha256, privateSha, '202 must preserve immutable receipt');

        // Step 2: corrupted bytes -> still 202 reconciliationRequired, refundEligible: false
        writeFileSync(join(liveArtDir, storedPrivArt.id), Buffer.from('corrupted bytes'));
        const badRes = await fetch(liveOrigin + '/x402/services/legacy-trusted-svc/invoke', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: buyerAuth,
            'x-agent-os-recovery': '1',
            'x-payment-identifier': 'pi_q_fulfilled',
            'payment-signature': paymentHeader,
          },
          body: '{}',
        });
        const badJson = (await badRes.json()) as {
          ok?: boolean; reconciliationRequired?: boolean; refundEligible?: boolean; output?: unknown;
        };
        assert.equal(badRes.status, 202, 'Corrupted artifact must return HTTP 202');
        assert.equal(badJson.ok, false);
        assert.equal(badJson.reconciliationRequired, true);
        assert.equal(badJson.refundEligible, false);
        assert.equal(badJson.output, undefined);
        assert.equal(Buffer.compare(readFileSync(livePath), marketBefore), 0, 'Settled marketplace store must remain untouched');

        // Step 3: restore exact original bytes on disk (no server restart!) -> immediate 200 across all 3 modes
        writeFileSync(join(liveArtDir, storedPrivArt.id), originalFile);
        let latestToken = '';
        for (const mode of ['identifier', 'x-payment', 'payment-signature'] as const) {
          const okRes = await fetch(liveOrigin + '/x402/services/legacy-trusted-svc/invoke', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: buyerAuth,
              'x-agent-os-recovery': '1',
              'x-payment-identifier': 'pi_q_fulfilled',
              ...(mode === 'identifier' ? {} : { [mode]: paymentHeader }),
            },
            body: '{}',
          });
          const okJson = (await okRes.json()) as {
            ok?: boolean; recoveredExisting?: boolean;
            output?: { privateAccessToken?: string; sha256?: string };
            deliveryReceipt?: { outputSha256?: string };
          };
          assert.equal(okRes.status, 200, `Restored artifact (${mode}) must immediately recover with HTTP 200`);
          assert.equal(okJson.ok, true);
          assert.equal(okJson.recoveredExisting, true);
          assert.equal(okJson.output?.sha256, privateSha);
          assert.equal(okJson.deliveryReceipt?.outputSha256, privateSha);
          assert.ok(okJson.output?.privateAccessToken);
          latestToken = okJson.output!.privateAccessToken!;
          const dlRes = await fetch(liveOrigin + '/x402/artifacts/' + encodeURIComponent(storedPrivArt.id), {
            headers: { authorization: 'Bearer ' + latestToken },
          });
          assert.equal(dlRes.status, 200, `Restored artifact download (${mode}) must succeed`);
          assert.ok(Buffer.from(await dlRes.arrayBuffer()).equals(originalFile), `Restored bytes (${mode}) must match exactly`);
        }

        // Step 4: corrupting file AFTER valid token was issued must fail closed on GET /x402/artifacts/:id
        writeFileSync(join(liveArtDir, storedPrivArt.id), Buffer.from('post-token tampering'));
        const tamperedDl = await fetch(liveOrigin + '/x402/artifacts/' + encodeURIComponent(storedPrivArt.id), {
          headers: { authorization: 'Bearer ' + latestToken },
        });
        assert.equal(tamperedDl.status, 503, 'Post-issuance disk corruption must fail closed on artifact download');

        // Step 5: genuinely inline-only fulfilled order still recovers with HTTP 200 without any artifact file
        const inlineRes = await fetch(liveOrigin + '/x402/services/legacy-trusted-svc/invoke', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: buyerAuth,
            'x-agent-os-recovery': '1',
            'x-payment-identifier': 'pi_inline_ok',
          },
          body: '{}',
        });
        const inlineJson = (await inlineRes.json()) as {
          ok?: boolean; recoveredExisting?: boolean; output?: { text?: string; sha256?: string };
        };
        assert.equal(inlineRes.status, 200, 'Inline-only fulfilled recovery must return HTTP 200 without requiring a file');
        assert.equal(inlineJson.ok, true);
        assert.equal(inlineJson.recoveredExisting, true);
        assert.equal(inlineJson.output?.text, inlineText);
        assert.equal(inlineJson.output?.sha256, inlineSha);
        assert.equal(liveAdmissions, 0, 'Live restore & inline recovery must trigger zero new payment admissions');
      } finally {
        await liveSrv.close();
      }
    }
    console.log('  [PASS] AO-35I Legacy Trust-Flag Migration, Material-Edit Review Reset & Post-Quarantine / Post-Delete Paid Recovery Verified');
  } finally {
    try { rmSync(secTmpDir, { recursive: true, force: true }); } catch {}
  }

  // 2b. Fail-Closed On-Chain Settlement Verifier Unit Tests (Concordium + Base ERC-20 USDC)
  assert.equal(decimalToBaseUnits('5', 6), 5_000_000n);
  assert.equal(decimalToBaseUnits('0.05', 6), 50_000n);
  assert.equal(decimalToBaseUnits('0.05', 18), 50_000_000_000_000_000n);

  const nowMs = Date.UTC(2026, 11, 16, 8, 0, 0);
  const validCcdHash = 'd'.repeat(64);
  const ccdRailSpec = {
    chain: 'ccd:mainnet',
    networkName: 'Concordium Mainnet',
    asset: 'CCD',
    amountDisplay: '5',
    amountUsdEstimate: 0.05,
    payTo: SAMPLE_CCD_ADDR,
    scheme: 'x402-concordium' as const,
  };
  const mockCcdFetch = (overrides: { status?: string; outcome?: string; to?: string; amount?: string; blockTimeSec?: number; notFound?: boolean } = {}) =>
    (async (url: string | URL) => {
      const u = String(url);
      if (overrides.notFound) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
      if (u.includes('/v0/submissionStatus/')) {
        return new Response(
          JSON.stringify({
            status: overrides.status ?? 'finalized',
            outcome: overrides.outcome ?? 'success',
            sender: '4EwZUSUBKGDCCmHHoQj6VAajhSh6hPJXWMFZkd6D7MJNccv3W5',
            to: overrides.to ?? SAMPLE_CCD_ADDR,
            amount: overrides.amount ?? '5000000',
            blockHashes: ['e'.repeat(64)],
            transactionHash: validCcdHash,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          transactions: [
            {
              transactionHash: validCcdHash,
              blockHash: 'e'.repeat(64),
              blockTime: overrides.blockTimeSec ?? Math.floor(nowMs / 1000) - 20,
              details: { outcome: 'success', transferDestination: overrides.to ?? SAMPLE_CCD_ADDR, transferAmount: overrides.amount ?? '5000000' },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

  const okCcd = await verifyX402PaymentOnChain({
    rail: ccdRailSpec,
    payment: { network: 'ccd:mainnet', asset: 'CCD', payTo: SAMPLE_CCD_ADDR, amountDisplay: '5', txHash: validCcdHash },
    fetchImpl: mockCcdFetch(),
    nowMs,
  });
  assert.equal(okCcd.ok, true);
  assert.equal(okCcd.amountAtomic, '5000000');

  await assert.rejects(
    () =>
      verifyX402PaymentOnChain({
        rail: ccdRailSpec,
        payment: { network: 'ccd:mainnet', asset: 'CCD', payTo: SAMPLE_CCD_ADDR, amountDisplay: '5', txHash: validCcdHash },
        fetchImpl: mockCcdFetch({ status: 'committed' }),
        nowMs,
      }),
    new RegExp(X402_ONCHAIN_VERIFY_ERROR_CODES.NOT_FINALIZED),
  );
  await assert.rejects(
    () =>
      verifyX402PaymentOnChain({
        rail: ccdRailSpec,
        payment: { network: 'ccd:mainnet', asset: 'CCD', payTo: SAMPLE_CCD_ADDR, amountDisplay: '5', txHash: validCcdHash },
        fetchImpl: mockCcdFetch({ amount: '4999999' }),
        nowMs,
      }),
    new RegExp(X402_ONCHAIN_VERIFY_ERROR_CODES.AMOUNT_INSUFFICIENT),
  );
  await assert.rejects(
    () =>
      verifyX402PaymentOnChain({
        rail: ccdRailSpec,
        payment: { network: 'ccd:mainnet', asset: 'CCD', payTo: SAMPLE_CCD_ADDR, amountDisplay: '5', txHash: validCcdHash },
        fetchImpl: mockCcdFetch({ blockTimeSec: Math.floor(nowMs / 1000) - 7200 }),
        nowMs,
      }),
    new RegExp(X402_ONCHAIN_VERIFY_ERROR_CODES.TX_TOO_OLD),
  );

  // Base ERC-20 USDC Transfer log verification
  const validEvmHash = `0x${'f'.repeat(64)}`;
  const paddedTo = `0x${SAMPLE_EVM_ADDR.slice(2).padStart(64, '0')}`;
  const paddedFrom = `0x${'1'.repeat(40).padStart(64, '0')}`;
  const okBase = await verifyX402PaymentOnChain({
    rail: {
      chain: 'eip155:8453',
      networkName: 'Base',
      asset: 'USDC',
      amountDisplay: '0.05',
      amountUsdEstimate: 0.05,
      payTo: SAMPLE_EVM_ADDR,
      scheme: 'x402-evm',
    },
    payment: { network: 'eip155:8453', asset: 'USDC', payTo: SAMPLE_EVM_ADDR, amountDisplay: '0.05', txHash: validEvmHash },
    nowMs,
    fetchImpl: (async (_url, init) => {
      const reqBody = JSON.parse(String(init?.body || '{}')) as { method: string };
      if (reqBody.method === 'eth_getTransactionReceipt') {
        return new Response(
          JSON.stringify({
            result: {
              status: '0x1',
              blockHash: `0x${'a'.repeat(64)}`,
              logs: [
                {
                  address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
                  topics: [
                    '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
                    paddedFrom,
                    paddedTo,
                  ],
                  data: `0x${(50_000).toString(16).padStart(64, '0')}`,
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ result: { timestamp: `0x${(Math.floor(nowMs / 1000) - 10).toString(16)}` } }),
        { status: 200 },
      );
    }) as typeof fetch,
  });
  assert.equal(okBase.ok, true);
  assert.equal(okBase.amountAtomic, '50000');

  // Solana USDC SPL verification (both wallet owner AND direct ATA address match!)
  const validSolSig = '5'.repeat(88);
  const okSolUsdc = await verifyX402PaymentOnChain({
    rail: {
      chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      networkName: 'Solana',
      asset: 'USDC',
      amountDisplay: '0.05',
      amountUsdEstimate: 0.05,
      payTo: SAMPLE_SOL_ADDR,
      scheme: 'x402-solana',
    },
    payment: {
      network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      asset: 'USDC',
      payTo: SAMPLE_SOL_ADDR,
      amountDisplay: '0.05',
      txHash: validSolSig,
    },
    nowMs,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          result: {
            blockTime: Math.floor(nowMs / 1000) - 15,
            meta: {
              err: null,
              preTokenBalances: [{ accountIndex: 2, owner: SAMPLE_SOL_ADDR, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', uiTokenAmount: { amount: '100000' } }],
              postTokenBalances: [{ accountIndex: 2, owner: SAMPLE_SOL_ADDR, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', uiTokenAmount: { amount: '150000' } }],
            },
            transaction: { message: { accountKeys: ['BuyerSolanaPubkey11111111111111111111111111', SAMPLE_SOL_ADDR, 'RecipientAta1111111111111111111111111111111'] } },
          },
        }),
        { status: 200 },
      )) as typeof fetch,
  });
  assert.equal(okSolUsdc.ok, true);
  assert.equal(okSolUsdc.amountAtomic, '50000');

  // Factual USD spot-price conversion check (5 CCD at $0.00161671 = $0.008084, never stale $0.05!)
  const mockSpot = {
    source: 'coingecko' as const,
    fetchedAt: new Date(nowMs).toISOString(),
    pricesUsd: { CCD: 0.00161671, ETH: 1389.81, BNB: 432.53, SOL: 55.36, USDC: 1, EURQ: 1.074 },
  };
  const ccdEst = computeFactualUsdEstimate('5', 'CCD', mockSpot);
  assert.equal(ccdEst.amountUsdEstimate, 0.008084);
  const pricedRails = applySpotPricesToRails([ccdRailSpec], mockSpot);
  assert.equal(pricedRails[0].amountUsdEstimate, 0.008084);
  assert.equal(pricedRails[0].usdPriceSource, 'coingecko');
  console.log('  [PASS] AO-35F Fail-Closed On-Chain Settlement Verifier + Factual Live USD Spot Pricing (CCD/ETH/BNB/SOL/EURQ/USDC)');

  // 3. Standalone /services/, /marketplace/, /launch/, Website Top Menu, Lobby Unified Strip & Panel Audit
  const svcHtml = readFileSync(join(ROOT, 'apps/website/services/index.html'), 'utf8');
  const svcJs = readFileSync(join(ROOT, 'apps/website/services/app.js'), 'utf8');
  const mktHtml = readFileSync(join(ROOT, 'apps/website/marketplace/index.html'), 'utf8');
  const mktJs = readFileSync(join(ROOT, 'apps/website/marketplace/app.js'), 'utf8');
  const homeHtml = readFileSync(join(ROOT, 'apps/website/index.html'), 'utf8');
  const wbLaborMarket = readFileSync(join(ROOT, 'apps/workbench-ui/src/views/LaborMarket.tsx'), 'utf8');
  const launchHtml = readFileSync(join(ROOT, 'apps/website/launch/index.html'), 'utf8');
  const launchJs = readFileSync(join(ROOT, 'apps/website/launch/app.js'), 'utf8');
  const lobbyHtml = readFileSync(join(ROOT, 'apps/lobby-web/index.html'), 'utf8');
  const websiteServerTs = readFileSync(join(ROOT, 'apps/website/server.ts'), 'utf8');
  const walletSessionJs = readFileSync(join(ROOT, 'apps/website/shared/wallet-session.js'), 'utf8');

  for (const [label, html] of [
    ['/services/index.html', svcHtml],
    ['/marketplace/index.html', mktHtml],
  ]) {
    assert.doesNotMatch(html, /onclick=/i, `${label} must not contain inline onclick handlers`);
    assert.doesNotMatch(
      html,
      /<script(?![^>]*src=)(?![^>]*\btype=["']application\/ld\+json["'])/i,
      `${label} must not contain executable inline scripts`,
    );
    for (const m of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
      assert.doesNotThrow(() => JSON.parse(m[1]!), `${label} JSON-LD must parse cleanly`);
    }
  }

  // All 3 standalone portals must be linked directly in the main website top menu & each page's header
  for (const [label, html] of [
    ['index.html', homeHtml],
    ['/launch/index.html', launchHtml],
    ['/services/index.html', svcHtml],
    ['/marketplace/index.html', mktHtml],
  ]) {
    assert.ok(html.includes('href="/launch/"'), `${label} top menu missing /launch/`);
    assert.ok(html.includes('href="/services/"'), `${label} top menu missing /services/`);
    assert.ok(html.includes('href="/marketplace/"'), `${label} top menu missing /marketplace/`);
  }

  // Standalone /services/ IDs (Buy & Pay + Seller Studio Edit & Order Stats + Global Passkey)
  for (const id of [
    'services-global-id-bar',
    'btn-global-connect-ccd',
    'btn-global-passkey',
    'tab-btn-services',
    'tab-btn-seller',
    'svc-grid',
    'svc-try-drawer',
    'btn-drawer-pay-live',
    'btn-drawer-download-artifact',
    'btn-drawer-tx-explorer',
    'btn-drawer-use-in-launch',
    'seller-editing-banner',
    'btn-cancel-edit-service',
    'seller-stats-summary',
    'seller-stat-orders',
    'seller-stat-usd',
    'btn-seller-passkey',
    'seller-template',
    'seller-lobby-select',
    'btn-open-create-lobby',
    'btn-open-bind-key',
    'create-lobby-modal',
    'bind-key-modal',
    'seller-agent-role',
    'seller-provider',
    'seller-model',
    'btn-refresh-seller-models',
    'seller-model-status',
    'seller-execution-mode',
    'seller-mcp-urls',
    'seller-mcp-tool',
    'seller-skills-picker',
    'seller-instruction-prompt',
    'rail-ccd-on',
    'rail-ccd-usd-hint',
    'rail-eth-on',
    'rail-bnb-on',
    'rail-base-on',
    'rail-sol-on',
    'btn-publish-service',
    'btn-admin-all-lobbies',
    'btn-admin-quarantine-lobby',
    'btn-delete-seller-lobby',
    'seller-lobby-actions-bar',
    'btn-bar-quarantine-lobby',
    'btn-bar-delete-lobby',
    'admin-lobbies-panel',
    'admin-lobbies-list',
  ]) {
    assert.ok(svcHtml.includes(`id="${id}"`), `/services/index.html missing #${id}`);
  }
  assert.ok(
    svcHtml.includes('value="CCD"') &&
      !svcHtml.includes('value="USDR"') &&
      !svcHtml.includes('value="EURQ"') &&
      !svcHtml.includes('value="EURR"') &&
      !svcHtml.includes('CCD / EURQ / USDR'),
    '/services/index.html must expose live Concordium CCD only (no depegged USDR or unlaunched EURQ)',
  );
  assert.ok(
    !launchHtml.includes('PLT:EURQ') && launchHtml.includes('Operator Custody'),
    '/launch/index.html must hide unlaunched EURQ and disclose Operator Custody clearly',
  );
  const v5NewsHtml = readFileSync(resolve('apps/website/news/v5.0.0.html'), 'utf8');
  assert.ok(
    v5NewsHtml.includes('Operator-Custody') &&
      !v5NewsHtml.includes('zero customer key custody') &&
      !v5NewsHtml.includes('CCD/EURQ'),
    'v5.0.0 news post must use Operator Custody wording and hide unlaunched EURQ',
  );
  assert.ok(!svcJs.includes('USDR'), '/services/app.js must not hardcode a $1 par peg for depegged USDR');
  assert.ok(svcJs.includes('/api/v1/marketplace/services/stats') && svcJs.includes('/api/v1/marketplace/seller-lobbies'));

  // Standalone /marketplace/ IDs (Task Bounties + Specialists + Signed Skills — independent of Lobby/Panel)
  for (const id of [
    'mkt-global-id-bar',
    'btn-mkt-connect-ccd',
    'btn-mkt-passkey',
    'tab-btn-bounties',
    'tab-btn-specialists',
    'tab-btn-packages',
    'mkt-lobby-select',
    'btn-mkt-unlock-session',
    'bounty-form',
    'specialist-form',
    'pkg-grid',
  ]) {
    assert.ok(mktHtml.includes(`id="${id}"`), `/marketplace/index.html missing #${id}`);
  }
  assert.ok(mktJs.includes('ensureLobbySessionToken') && mktJs.includes('/api/v1/marketplace/search'));

  assert.ok(websiteServerTs.includes("urlPath === '/services'") && websiteServerTs.includes("urlPath === '/marketplace'") && websiteServerTs.includes("urlPath === '/launch'"));
  assert.ok(walletSessionJs.includes('silentReconnectWallets') && walletSessionJs.includes('bindGlobalDevicePasskey') && walletSessionJs.includes('ensureSellerAuthToken') && walletSessionJs.includes('ensureLobbySessionToken') && walletSessionJs.includes('clearSellerSessionToken') && walletSessionJs.includes('forceRefresh') && walletSessionJs.includes('/api/v1/marketplace/passkey/login/verify'));
  assert.ok(svcJs.includes('clearSellerSessionToken') && svcJs.includes('forceRefresh: true') && svcJs.includes('renderAdminLobbiesPanel'));
  assert.ok(wbLaborMarket.length > 200 && svcJs.includes('/api/v1/marketplace/services'));
  assert.ok(launchHtml.includes('id="btn-open-mcp-help"') && launchHtml.includes('id="mcp-connect-help-modal"') && launchHtml.includes('id="btn-copy-claude-mcp-url"') && launchHtml.includes('id="btn-launch-passkey"'));
  assert.ok(launchHtml.includes('id="agent-avatar-file"') && launchHtml.includes('id="agent-avatar-url"') && launchHtml.includes('id="agent-avatar-preview-img"'));
  assert.ok(launchJs.includes('effectiveDid') && launchJs.includes('btn-open-mcp-help') && launchJs.includes('/api/v1/agent-lobby/agent-avatars'));
  assert.ok(launchHtml.includes('id="live-order-composer"') && launchHtml.includes('id="order-input-prompt"') && launchHtml.includes('id="btn-execute-live-order"') && launchHtml.includes('id="btn-order-apply-avatar"'));
  assert.ok(readFileSync(join(ROOT, 'apps/website/shared/x402-wallet-pay.js'), 'utf8').includes('executeLivePaidX402Service'));
  const lobbyAppJs = readFileSync(join(ROOT, 'apps/lobby-web/app.js'), 'utf8');
  assert.ok(lobbyHtml.includes('id="lobby-x402-services-strip"') && lobbyHtml.includes('<details class="market-legacy" hidden>'));
  assert.ok(lobbyHtml.includes('id="lobby-management-card"') && lobbyHtml.includes('id="btn-lobby-passkey"') && lobbyHtml.includes('id="btn-lobby-quarantine"') && lobbyHtml.includes('id="btn-lobby-delete"'));
  assert.ok(lobbyAppJs.includes('signInLobbyWithPasskey') && lobbyAppJs.includes('toggleQuarantineActiveLobby') && lobbyAppJs.includes('deleteActiveLobby'));
  const walletSignerHtml = readFileSync(join(ROOT, 'apps/wallet-signer/public/index.html'), 'utf8');
  const walletSignerFavicon = readFileSync(join(ROOT, 'apps/wallet-signer/public/favicon.svg'), 'utf8');
  assert.ok(walletSignerHtml.includes('href="/favicon.svg"') && walletSignerFavicon.includes('<svg'), 'wallet.agent-os-protocol.com must serve matching SVG favicon');
  console.log('  [PASS] AO-35D & AO-35E Standalone /services/, /marketplace/ & /launch/ Alignment, Top Menu Links, Global Passkey/Wallet Session, Lobby Unified Strip & Panel Marketplace');

  // AO-35L: RFC 7493 I-JSON Unicode noncharacter rejection (literal + escaped + valid neighbours)
  // and raw-TCP HTTP 413 BODY_TOO_LARGE boundary (exact 1 MiB + fixed Content-Length + chunked)
  // verifying zero settlement, zero storage mutation, and zero provider dispatch on rejected requests.
  {
    const boundaryFailures: string[] = [];

    // 1. Unit-level RFC 7493 I-JSON noncharacters (BMP & astral, literal & JSON-escaped, keys & values)
    const noncharVectors: Array<{ label: string; rawJson: string }> = [
      { label: 'literal BMP U+FDD0 value', rawJson: `{"prompt":"bad${String.fromCodePoint(0xfdd0)}val"}` },
      { label: 'literal BMP U+FDEF key', rawJson: `{"k${String.fromCodePoint(0xfdef)}":"ok"}` },
      { label: 'literal BMP U+FFFE value', rawJson: `{"prompt":"bad${String.fromCodePoint(0xfffe)}val"}` },
      { label: 'literal BMP U+FFFF value', rawJson: `{"prompt":"bad${String.fromCodePoint(0xffff)}val"}` },
      { label: 'literal astral U+1FFFE value', rawJson: `{"prompt":"bad${String.fromCodePoint(0x1fffe)}val"}` },
      { label: 'literal astral U+1FFFF key', rawJson: `{"k${String.fromCodePoint(0x1ffff)}":"ok"}` },
      { label: 'literal astral U+10FFFE value', rawJson: `{"prompt":"bad${String.fromCodePoint(0x10fffe)}val"}` },
      { label: 'literal astral U+10FFFF value', rawJson: `{"prompt":"bad${String.fromCodePoint(0x10ffff)}val"}` },
      { label: 'escaped BMP \\ufdd0 value', rawJson: '{"prompt":"bad\\ufdd0val"}' },
      { label: 'escaped BMP \\ufdef key', rawJson: '{"k\\ufdef":"ok"}' },
      { label: 'escaped BMP \\ufffe value', rawJson: '{"prompt":"bad\\ufffeval"}' },
      { label: 'escaped BMP \\uffff value', rawJson: '{"prompt":"bad\\uffffval"}' },
      { label: 'escaped astral \\ud83f\\udffe (U+1FFFE)', rawJson: '{"prompt":"bad\\ud83f\\udffeval"}' },
      { label: 'escaped astral \\ud83f\\udfff (U+1FFFF)', rawJson: '{"k\\ud83f\\udfff":"ok"}' },
      { label: 'escaped astral \\udbff\\udffe (U+10FFFE)', rawJson: '{"prompt":"bad\\udbff\\udffeval"}' },
      { label: 'escaped astral \\udbff\\udfff (U+10FFFF)', rawJson: '{"prompt":"bad\\udbff\\udfffval"}' },
    ];
    for (const vec of noncharVectors) {
      let rejected = false;
      try {
        parseStrictIJsonObject(vec.rawJson);
      } catch (err) {
        if (err instanceof Error && err.message.includes('INVALID_IJSON_NONCHARACTER')) {
          rejected = true;
        }
      }
      if (!rejected) {
        boundaryFailures.push(`parseStrictIJsonObject accepted ${vec.label}`);
      }
    }
    // Canonicalizer must also reject noncharacters passed directly via JS objects
    for (const cp of [0xfdd0, 0xfdef, 0xfffe, 0xffff, 0x1fffe, 0x1ffff, 0x10fffe, 0x10ffff]) {
      let rejected = false;
      try {
        computeCanonicalX402RequestDigest({ prompt: String.fromCodePoint(cp) });
      } catch (err) {
        if (err instanceof Error && err.message.includes('INVALID_IJSON_NONCHARACTER')) {
          rejected = true;
        }
      }
      if (!rejected) {
        boundaryFailures.push(`computeCanonicalX402RequestDigest accepted U+${cp.toString(16).toUpperCase()}`);
      }
    }

    // Valid neighbouring code points (U+FDCF, U+FDF0, U+FFFD, U+1FFFD, U+10FFFD) MUST pass (literal & escaped)
    const validNeighbourVectors: Array<{ label: string; rawJson: string }> = [
      { label: 'literal U+FDCF', rawJson: `{"prompt":"ok${String.fromCodePoint(0xfdcf)}end"}` },
      { label: 'literal U+FDF0', rawJson: `{"prompt":"ok${String.fromCodePoint(0xfdf0)}end"}` },
      { label: 'literal U+FFFD', rawJson: `{"prompt":"ok${String.fromCodePoint(0xfffd)}end"}` },
      { label: 'literal U+1FFFD', rawJson: `{"prompt":"ok${String.fromCodePoint(0x1fffd)}end"}` },
      { label: 'literal U+10FFFD', rawJson: `{"prompt":"ok${String.fromCodePoint(0x10fffd)}end"}` },
      { label: 'escaped \\ufdcf', rawJson: '{"prompt":"ok\\ufdcfend"}' },
      { label: 'escaped \\ufdf0', rawJson: '{"prompt":"ok\\ufdf0end"}' },
      { label: 'escaped \\ufffd', rawJson: '{"prompt":"ok\\ufffdend"}' },
      { label: 'escaped \\ud83f\\udffd (U+1FFFD)', rawJson: '{"prompt":"ok\\ud83f\\udffdend"}' },
      { label: 'escaped \\udbff\\udffd (U+10FFFD)', rawJson: '{"prompt":"ok\\udbff\\udffdend"}' },
    ];
    for (const vec of validNeighbourVectors) {
      try {
        const parsed = parseStrictIJsonObject(vec.rawJson);
        assert.equal(parsed.isEmptyBody, false);
        computeCanonicalX402RequestDigest(parsed.value);
      } catch (err) {
        boundaryFailures.push(
          `valid neighbour ${vec.label} rejected unexpectedly: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 2. Live raw-TCP HTTP boundary tests on /x402/services/:slug
    const rawHttpRoundTrip = (
      port: number,
      wirePayload: Buffer,
    ): Promise<{ status: number; headers: Record<string, string>; bodyText: string; resetError: string | null }> =>
      new Promise((resolveTrip) => {
        const chunks: Buffer[] = [];
        let sawEnd = false;
        let resetError: string | null = null;
        const finish = (hadError: boolean) => {
          // A complete JSON response can arrive before a reset or a timeout.
          if (hadError || !sawEnd) resetError ??= hadError ? 'SOCKET_ERROR' : 'CLOSE_WITHOUT_END';
          const bytes = Buffer.concat(chunks);
          const raw = bytes.toString('utf8');
          const sepIdx = raw.indexOf('\r\n\r\n');
          if (sepIdx < 0) {
            resolveTrip({ status: 0, headers: {}, bodyText: raw, resetError });
            return;
          }
          const headText = raw.slice(0, sepIdx);
          const bodyRaw = raw.slice(sepIdx + 4);
          const lines = headText.split('\r\n');
          const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/.exec(lines[0] ?? '');
          const status = statusMatch ? Number(statusMatch[1]) : 0;
          const headers: Record<string, string> = {};
          for (const line of lines.slice(1)) {
            const colon = line.indexOf(':');
            if (colon > 0) {
              headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
            }
          }
          if (status === 413) {
            const bodyBytes = bytes.length - bytes.indexOf('\r\n\r\n') - 4;
            if (headers['content-length'] !== String(bodyBytes)) {
              boundaryFailures.push('413 Content-Length must equal the received body byte count');
            }
          }
          let bodyText = bodyRaw;
          if ((headers['transfer-encoding'] || '').toLowerCase().includes('chunked')) {
            let pos = 0;
            let decoded = '';
            while (pos < bodyRaw.length) {
              const crlf = bodyRaw.indexOf('\r\n', pos);
              if (crlf < 0) break;
              const sizeHex = bodyRaw.slice(pos, crlf).split(';')[0]!.trim();
              const chunkSize = Number.parseInt(sizeHex, 16);
              if (!Number.isFinite(chunkSize) || chunkSize === 0) break;
              decoded += bodyRaw.slice(crlf + 2, crlf + 2 + chunkSize);
              pos = crlf + 2 + chunkSize + 2;
            }
            bodyText = decoded;
          }
          resolveTrip({ status, headers, bodyText, resetError });
        };

        const socket = createConnection({ host: '127.0.0.1', port });
        socket.setTimeout(10_000, () => {
          resetError = 'TIMEOUT';
          socket.destroy();
        });
        socket.on('data', (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
        socket.on('error', (err: NodeJS.ErrnoException) => {
          resetError ??= err.code || err.message;
        });
        socket.once('end', () => { sawEnd = true; });
        socket.once('close', finish);
        socket.on('connect', () => {
          socket.write(wirePayload);
        });
      });

    const boundaryTmpDir = mkdtempSync(join(tmpdir(), 'agent-os-p35-413-'));
    let verifierCalls = 0;
    let providerCalls = 0;
    const x402BoundaryStore = new X402ServiceMarketplaceStore({
      persistPath: join(boundaryTmpDir, 'x402-boundary.json'),
      seedDefaults: false,
    });
    const boundarySlug = 'boundary-guard-svc';
    const boundaryProvider = 'https://mcp.example.com/boundary';
    x402BoundaryStore.publishService({
      slug: boundarySlug,
      title: 'Boundary Guard Service',
      description: 'Validates I-JSON noncharacters and HTTP 413 body limits before settlement.',
      publisherDid: `did:ccd:mainnet:${SAMPLE_CCD_ADDR}`,
      executionMode: 'mcp-tool',
      mcpConnectors: [{ url: boundaryProvider, toolName: 'run' }],
      paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '2', payTo: SAMPLE_CCD_ADDR }],
      mode: 'create',
      publisherVerified: true,
      independentlyReviewed: true,
    });

    const boundaryLobby = await startLobbyServer({
      port: 0,
      store: new InMemoryLobbyStore(),
      x402ServiceMarketplace: x402BoundaryStore,
      verifyX402PaymentOnChain: async () => {
        verifierCalls += 1;
        return {
          ok: true,
          txHash: 'b'.repeat(64),
          network: 'ccd:mainnet',
          asset: 'CCD',
          sender: '4EwZUSUBKGDCCmHHoQj6VAajhSh6hPJXWMFZkd6D7MJNccv3W5',
          recipient: SAMPLE_CCD_ADDR,
          amountAtomic: '2000000',
          verifiedEventIndex: 0,
          verifiedEvidenceType: 'simple_transfer',
          verifiedAt: new Date().toISOString(),
        };
      },
    });
    const savedFetch = globalThis.fetch;
    try {
      // Observe the transport used by executeX402Service and keep the fixture offline.
      globalThis.fetch = async (input, init) => {
        const target = input instanceof Request ? input.url : String(input);
        if (target !== boundaryProvider) return savedFetch(input, init);
        providerCalls += 1;
        return Response.json({ result: { content: [{ type: 'text', text: 'control' }] } });
      };
      const port = boundaryLobby.port;
      const fakePaidHeader = encodeX402PaymentHeader({
        paymentId: 'pay_boundary_guard',
        paymentIdentifier: 'pi_boundary_guard',
        txEventIndex: 0,
        network: 'ccd:mainnet',
        asset: 'CCD',
        payTo: SAMPLE_CCD_ADDR,
        amountAtomic: '2000000',
        decimals: 6,
        payer: '4EwZUSUBKGDCCmHHoQj6VAajhSh6hPJXWMFZkd6D7MJNccv3W5',
        txHash: 'b'.repeat(64),
        settlementKind: 'direct_onchain',
      });
      const boundaryPersistPath = join(boundaryTmpDir, 'x402-boundary.json');
      // The persisted fulfilledOrders and pendingDeliveries fields are keyed objects.
      const beforeRequests = readFileSync(boundaryPersistPath);
      const checkedTrip = async (wire: Buffer) => {
        const result = await rawHttpRoundTrip(port, wire);
        assert.ok(readFileSync(boundaryPersistPath).equals(beforeRequests), 'boundary request changed persisted marketplace data');
        return result;
      };

      // 2a. Noncharacter bodies (literal BMP, escaped BMP, escaped astral) with PAYMENT-SIGNATURE -> 400 + 0 side effects
      for (const [label, bodyStr] of [
        ['http literal U+FDD0', `{"prompt":"bad${String.fromCodePoint(0xfdd0)}val"}`],
        ['http escaped \\uffff', '{"prompt":"bad\\uffffval"}'],
        ['http escaped \\udbff\\udfff', '{"prompt":"bad\\udbff\\udfffval"}'],
      ] as const) {
        const bodyBuf = Buffer.from(bodyStr, 'utf8');
        const wire = Buffer.concat([
          Buffer.from(
            `POST /x402/services/${boundarySlug}/invoke HTTP/1.1\r\n` +
              `Host: 127.0.0.1:${port}\r\n` +
              `Content-Type: application/json\r\n` +
              `Content-Length: ${bodyBuf.length}\r\n` +
              `PAYMENT-SIGNATURE: ${fakePaidHeader}\r\n` +
              `Connection: close\r\n\r\n`,
            'utf8',
          ),
          bodyBuf,
        ]);
        const res = await checkedTrip(wire);
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(res.bodyText) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
        if (res.status !== 400 || !parsed || parsed.ok !== false || parsed.code !== 'INVALID_REQUEST_BODY') {
          boundaryFailures.push(`${label}: expected 400 INVALID_REQUEST_BODY, got status=${res.status} body=${res.bodyText}`);
        }
      }

      // 2b. Valid neighbouring code points pass JSON boundary (unpaid -> 402 quote, NOT 400)
      {
        const neighbourBody = Buffer.from(
          `{"prompt":"${String.fromCodePoint(0xfdcf)}${String.fromCodePoint(0xfdf0)}${String.fromCodePoint(0xfffd)}${String.fromCodePoint(0x1fffd)}${String.fromCodePoint(0x10fffd)}"}`,
          'utf8',
        );
        const wire = Buffer.concat([
          Buffer.from(
            `POST /x402/services/${boundarySlug}/invoke HTTP/1.1\r\n` +
              `Host: 127.0.0.1:${port}\r\n` +
              `Content-Type: application/json\r\n` +
              `Content-Length: ${neighbourBody.length}\r\n` +
              `Connection: close\r\n\r\n`,
            'utf8',
          ),
          neighbourBody,
        ]);
        const res = await checkedTrip(wire);
        if (res.status !== 402) {
          boundaryFailures.push(`valid neighbour HTTP body expected 402 (past JSON boundary), got ${res.status}`);
        }
      }

      // 2c. Exact 1 MiB (1_048_576 bytes) boundary MUST pass body-size guard (both fixed Content-Length and chunked)
      const makeExactByteJson = (targetBytes: number): Buffer => {
        const prefix = '{"prompt":"';
        const suffix = '"}';
        const fillLen = targetBytes - Buffer.byteLength(prefix, 'utf8') - Buffer.byteLength(suffix, 'utf8');
        assert.ok(fillLen >= 0);
        const buf = Buffer.from(`${prefix}${'a'.repeat(fillLen)}${suffix}`, 'utf8');
        assert.equal(buf.length, targetBytes);
        return buf;
      };
      const encodeChunkedBody = (buf: Buffer, chunkSize: number): Buffer => {
        const parts: Buffer[] = [];
        for (let off = 0; off < buf.length; off += chunkSize) {
          const slice = buf.subarray(off, Math.min(off + chunkSize, buf.length));
          parts.push(Buffer.from(`${slice.length.toString(16)}\r\n`, 'ascii'), slice, Buffer.from('\r\n', 'ascii'));
        }
        parts.push(Buffer.from('0\r\n\r\n', 'ascii'));
        return Buffer.concat(parts);
      };

      const exact1MiB = makeExactByteJson(1_048_576);
      {
        const fixedWire = Buffer.concat([
          Buffer.from(
            `POST /x402/services/${boundarySlug}/invoke HTTP/1.1\r\n` +
              `Host: 127.0.0.1:${port}\r\n` +
              `Content-Type: application/json\r\n` +
              `Content-Length: ${exact1MiB.length}\r\n` +
              `Connection: close\r\n\r\n`,
            'utf8',
          ),
          exact1MiB,
        ]);
        const fixedRes = await checkedTrip(fixedWire);
        if (fixedRes.status !== 402) {
          boundaryFailures.push(`exact 1 MiB fixed Content-Length expected 402, got ${fixedRes.status}`);
        }

        const chunkedWire = Buffer.concat([
          Buffer.from(
            `POST /x402/services/${boundarySlug}/invoke HTTP/1.1\r\n` +
              `Host: 127.0.0.1:${port}\r\n` +
              `Content-Type: application/json\r\n` +
              `Transfer-Encoding: chunked\r\n` +
              `Connection: close\r\n\r\n`,
            'utf8',
          ),
          encodeChunkedBody(exact1MiB, 65_536),
        ]);
        const chunkedRes = await checkedTrip(chunkedWire);
        if (chunkedRes.status !== 402) {
          boundaryFailures.push(`exact 1 MiB chunked expected 402, got ${chunkedRes.status}`);
        }
      }

      // 2d. Oversized fixed Content-Length (1 MiB + 1 byte AND 1.5 MiB) with PAYMENT-SIGNATURE -> complete parseable HTTP 413 JSON!
      for (const size of [1_048_577, 1_572_864]) {
        const overBuf = makeExactByteJson(size);
        const wire = Buffer.concat([
          Buffer.from(
            `POST /x402/services/${boundarySlug}/invoke HTTP/1.1\r\n` +
              `Host: 127.0.0.1:${port}\r\n` +
              `Content-Type: application/json\r\n` +
              `Content-Length: ${overBuf.length}\r\n` +
              `PAYMENT-SIGNATURE: ${fakePaidHeader}\r\n` +
              `Connection: close\r\n\r\n`,
            'utf8',
          ),
          overBuf,
        ]);
        const res = await checkedTrip(wire);
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(res.bodyText) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
        if (
          res.status !== 413 ||
          res.resetError !== null ||
          !parsed ||
          parsed.ok !== false ||
          parsed.code !== 'BODY_TOO_LARGE' ||
          (res.headers['connection'] || '').toLowerCase() !== 'close'
        ) {
          boundaryFailures.push(
            `fixed Content-Length ${size} expected complete 413 BODY_TOO_LARGE (Connection: close), got status=${res.status} conn=${res.headers['connection'] ?? ''} err=${res.resetError ?? 'none'} body=${res.bodyText.slice(0, 120)}`,
          );
        }
      }

      // 2e. Oversized Transfer-Encoding: chunked (1 MiB + 1 byte AND 1.5 MiB) with PAYMENT-SIGNATURE -> complete parseable HTTP 413 JSON!
      for (const size of [1_048_577, 1_572_864]) {
        const overBuf = makeExactByteJson(size);
        const wire = Buffer.concat([
          Buffer.from(
            `POST /x402/services/${boundarySlug}/invoke HTTP/1.1\r\n` +
              `Host: 127.0.0.1:${port}\r\n` +
              `Content-Type: application/json\r\n` +
              `Transfer-Encoding: chunked\r\n` +
              `PAYMENT-SIGNATURE: ${fakePaidHeader}\r\n` +
              `Connection: keep-alive\r\n\r\n`,
            'utf8',
          ),
          encodeChunkedBody(overBuf, 65_536),
        ]);
        const res = await checkedTrip(wire);
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(res.bodyText) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
        if (
          res.status !== 413 ||
          res.resetError !== null ||
          !parsed ||
          parsed.ok !== false ||
          parsed.code !== 'BODY_TOO_LARGE' ||
          (res.headers['connection'] || '').toLowerCase() !== 'close'
        ) {
          boundaryFailures.push(
            `chunked ${size} expected complete 413 BODY_TOO_LARGE (Connection: close), got status=${res.status} conn=${res.headers['connection'] ?? ''} err=${res.resetError ?? 'none'} body=${res.bodyText.slice(0, 120)}`,
          );
        }
      }

      // Verify zero settlement, zero storage mutation, and zero provider dispatch across ALL rejected requests!
      assert.equal(verifierCalls, 0, 'rejected I-JSON / 413 requests must invoke zero on-chain settlement checks');
      assert.equal(providerCalls, 0, 'rejected I-JSON / 413 requests must invoke zero provider calls');
      assert.equal(x402BoundaryStore.listReceipts(boundarySlug).length, 0, 'boundary requests must create zero receipts');
      assert.equal(x402BoundaryStore.getService(boundarySlug)?.invocationsCount, 0, 'invocationsCount must stay 0');

      // Positive control after all zero-effect checks. Reuse the same synthetic payment.
      const control = await savedFetch('http://127.0.0.1:' + port + '/x402/services/' + boundarySlug + '/invoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'PAYMENT-SIGNATURE': fakePaidHeader },
        body: JSON.stringify({ prompt: 'control' }),
      });
      await control.text();
      assert.equal(control.status, 200, 'the valid control must complete with the mocked verifier and MCP provider');
      assert.equal(verifierCalls, 1, 'control must reach the verifier exactly once');
      assert.equal(providerCalls, 1, 'control must reach the MCP transport exactly once');
      assert.equal(x402BoundaryStore.listReceipts(boundarySlug).length, 1, 'control must create one receipt');
      assert.ok(!readFileSync(boundaryPersistPath).equals(beforeRequests), 'control must change persisted marketplace data');
    } finally {
      globalThis.fetch = savedFetch;
      await boundaryLobby.close();
      rmSync(boundaryTmpDir, { recursive: true, force: true });
    }

    assert.deepEqual(boundaryFailures, [], 'AO-35L RFC 7493 noncharacters and HTTP 413 boundary');
    console.log('  [PASS] AO-35L RFC 7493 I-JSON Noncharacters (Literal/Escaped/Neighbours) & Raw-TCP HTTP 413 (Exact 1 MiB, Fixed, Chunked, Zero Side Effects)');
  }

  // Sprint 37.7.1 — Tested-revision descriptor, private leak guard, stale quote rejection & retire lifecycle
  {
    const revStore = new X402ServiceMarketplaceStore({ seedDefaults: false });
    const pubDid = `did:ccd:mainnet:${SAMPLE_CCD_ADDR}`;
    const published = revStore.publishService({
      slug: 'tested-quote-listing',
      title: 'Tested Quote Listing',
      description: 'Public revision-bound service listing.',
      publisherDid: pubDid,
      instructionPrompt: 'PRIVATE_OWNER_PROMPT_DO_NOT_LEAK',
      provider: 'gemini',
      modelId: 'gemini-2.5-flash',
      paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '2', amountUsdEstimate: 0.02, payTo: SAMPLE_CCD_ADDR }],
      backendReady: true,
    });
    const desc1 = buildTestedRevisionDescriptor(published);
    assert.equal(desc1.walletAccessEnabled, false);
    assert.equal(desc1.trainingAuthorized, false);
    assert.equal(JSON.stringify(desc1).includes('PRIVATE_OWNER_PROMPT_DO_NOT_LEAK'), false);
    assert.throws(
      () => assertNoPrivateListingData({ nested: { instructionPrompt: 'leak' } }),
      new RegExp(X402_MERCHANT_ERROR_CODES.LISTING_PRIVATE_DATA_LEAK),
    );
    assert.throws(
      () => assertNoPrivateListingData({ sample: 'C:\\Users\\owner\\secret.txt' }),
      new RegExp(X402_MERCHANT_ERROR_CODES.LISTING_PRIVATE_DATA_LEAK),
    );

    const q1 = revStore.buildHttp402Quote(published.slug, 'https://lobby.example.com');
    assert.equal(q1.listingRevision, desc1.serviceRevision);
    assert.equal(q1.disclosureDigest, desc1.disclosureDigest);
    assert.equal(revStore.verifyQuoteMatchesListingRevision(published.slug, {
      expectedRevision: q1.listingRevision,
      expectedDisclosureDigest: q1.disclosureDigest,
    }).ok, true);

    // Changing price invalidates old quote before charge
    revStore.publishService({
      slug: 'tested-quote-listing',
      mode: 'edit',
      expectedRevision: q1.listingRevision,
      title: 'Tested Quote Listing',
      description: 'Public revision-bound service listing.',
      publisherDid: pubDid,
      provider: 'gemini',
      modelId: 'gemini-2.5-flash',
      paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '5', amountUsdEstimate: 0.05, payTo: SAMPLE_CCD_ADDR }],
      backendReady: true,
    });
    const staleCheck = revStore.verifyQuoteMatchesListingRevision(published.slug, {
      expectedRevision: q1.listingRevision,
      expectedDisclosureDigest: q1.disclosureDigest,
    });
    assert.equal(staleCheck.ok, false);
    if (!staleCheck.ok) {
      assert.equal(staleCheck.code, X402_MERCHANT_ERROR_CODES.QUOTE_REVISION_MISMATCH);
    }

    // Wrong publisher cannot retire; owning publisher retires and blocks new quotes
    assert.throws(
      () => revStore.retireService(published.slug, 'did:ccd:mainnet:other', 'unauthorized'),
      new RegExp(X402_MERCHANT_ERROR_CODES.PUBLISHER_DID_REQUIRED),
    );
    const retired = revStore.retireService(published.slug, pubDid, 'Superseded revision');
    assert.equal(retired.lifecycleState, 'retired');
    assert.equal(retired.status, 'retired');
    assert.equal(revStore.retireService(published.slug, pubDid).revision, retired.revision);
    assert.throws(() => revStore.updateServiceStatus(published.slug, pubDid, 'active'), /RETIRED/);
    assert.equal(revStore.listServices({activeOnly: true}).length, 0);
    assert.throws(
      () => revStore.buildHttp402Quote(published.slug, 'https://lobby.example.com'),
      new RegExp(X402_MERCHANT_ERROR_CODES.SERVICE_RETIRED),
    );
    assert.equal(revStore.listServices({ activeOnly: true }).some((s) => s.slug === published.slug), false);
    console.log('  [PASS] Sprint 37.7.1 Tested-Revision Descriptor, Private Leak Guard, Stale Quote Mismatch & Retire Lifecycle');
  }

  console.log('\nPhase 35 verification passed cleanly.\n');
}

main().catch((err) => {
  console.error('FAIL verify-phase35-x402-marketplace:', err);
  process.exit(1);
});
