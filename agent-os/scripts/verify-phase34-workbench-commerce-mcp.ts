// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 34 Verification Gate (`AO-34A`–`AO-34D`):
 *  1. T3-Inspired Thread Workbench, Parallel Multi-Model Compare, Inline Diff-to-PR & 4 Governance-Bounded Permission Modes
 *  2. AgentOsCommerceMcpServer (stdio + hosted Streamable-HTTP `POST /mcp/commerce` MCP 2025-03-26),
 *     Dual-Rail Checkout Router (ChatGPT Wallet Fiat Token + Governed x402 Crypto), SSRF & raw PAN guards,
 *     and zero-secret Claude `.mcpb` / Codex / ChatGPT connector builders
 *  3. Live/Fallback `x402-list.com` (`state-of-x402`) service discovery & chain/budget filtering
 *  4. Consumer-grade `/launch/` Shopping Chat, Spend Meter, Freeze Switch, Visual Cart, Saved Profile zero-secret guard,
 *     and collapsed Advanced `.mjs` drawer invariants
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  ThreadWorkbenchManager,
  WORKBENCH_ERROR_CODES,
} from '../../packages/protocol-core/src/thread-workbench.js';
import {
  AgentOsCommerceMcpServer,
  COMMERCE_MCP_ERROR_CODES,
  buildClaudeMcpbManifest,
  buildClientConnectSnippets,
  fetchX402ListServices,
  fetchX402ListStats,
  routeDualRailCheckout,
} from '../../packages/concordium-commerce/src/commerce-mcp-server.js';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';

const ROOT = resolve(process.cwd());

async function main(): Promise<void> {
  console.log('\n=== Phase 34 Verification: T3 Workbench, Commerce MCP (/mcp/commerce), x402-list & Consumer /launch/ UX ===');

  // 1. AO-34A: Thread Workbench, Parallel Multi-Model Compare, Diff-to-PR & 4 Permission Modes
  const wb = new ThreadWorkbenchManager();
  const thr = wb.createThread({
    title: 'Add x402 Checkout Filter',
    projectDir: '/workspace/demo',
    provider: 'claude-cli',
    model: 'claude-sonnet-4-5',
    permissionMode: 'supervised',
  });
  assert.equal(wb.evaluateThreadAction(thr.threadId, { kind: 'read' }).allowed, true);
  assert.equal(wb.evaluateThreadAction(thr.threadId, { kind: 'file_edit' }).allowed, false);

  wb.setPermissionMode(thr.threadId, 'auto-accept-edits');
  assert.equal(wb.evaluateThreadAction(thr.threadId, { kind: 'file_edit' }).allowed, true);
  assert.equal(wb.evaluateThreadAction(thr.threadId, { kind: 'shell_exec' }).allowed, false);

  wb.setPermissionMode(thr.threadId, 'full-access');
  assert.equal(wb.evaluateThreadAction(thr.threadId, { kind: 'shell_exec' }).allowed, true);
  // Non-removable governance gate even in full-access!
  const prGateNoReceipt = wb.evaluateThreadAction(thr.threadId, { kind: 'git_pr', receiptVerified: false });
  assert.equal(prGateNoReceipt.allowed, false);
  assert.equal(prGateNoReceipt.code, WORKBENCH_ERROR_CODES.GOVERNANCE_RECEIPT_NON_REMOVABLE);
  assert.equal(
    wb.evaluateThreadAction(thr.threadId, { kind: 'spend', receiptVerified: false }).code,
    WORKBENCH_ERROR_CODES.GOVERNANCE_RECEIPT_NON_REMOVABLE,
  );

  // Mid-thread model handoff + diff + 1-click PR plan
  wb.switchThreadModel(thr.threadId, { provider: 'codex-cli', model: 'gpt-5' });
  assert.equal(wb.getThread(thr.threadId)?.handoffHistory.length, 1);
  const diffRes = wb.recordWorktreeDiff(thr.threadId, [
    { path: 'apps/website/launch/app.js', status: 'modified', additions: 42, deletions: 6, patch: '@@ -1,2 +1,4 @@\n+x402' },
  ]);
  assert.equal(diffRes.diffSha256.length, 64);
  assert.throws(
    () => wb.prepareOneClickPr(thr.threadId, { decisionReceiptVerified: false }),
    new RegExp(WORKBENCH_ERROR_CODES.GOVERNANCE_RECEIPT_NON_REMOVABLE),
  );
  const prPlan = wb.prepareOneClickPr(thr.threadId, { decisionReceiptVerified: true });
  assert.equal(prPlan.ok, true);
  assert.equal(prPlan.filesChanged, 1);
  assert.equal(prPlan.additions, 42);

  // Parallel 3-model worktree compare
  const cmp = wb.spawnParallelModelCompare({
    prompt: 'Refactor spend cap meter with zero dependencies',
    projectDir: '/workspace/demo',
    variants: [
      { provider: 'claude-cli', model: 'claude-sonnet-4-5' },
      { provider: 'codex-cli', model: 'gpt-5' },
      { provider: 'gemini-cli', model: 'gemini-2.5-pro' },
    ],
  });
  assert.equal(cmp.threads.length, 3);
  assert.equal(new Set(cmp.threads.map((t) => t.branch)).size, 3);
  console.log('  [PASS] AO-34A Thread Workbench, Parallel Multi-Model Compare, Diff-to-PR & 4 Governance-Bounded Permission Modes');

  // 2. AO-34B: Dual-Rail Checkout Router, SSRF/PAN fail-closed & Claude .mcpb / Codex / ChatGPT connectors
  const basePolicy = {
    agentDid: 'did:ccd:mainnet:agent:my-shopping-agent-4dcywkkv7j',
    ownerDid: 'did:ccd:mainnet:4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H',
    maxPerPaymentUsd: 5,
    maxPerDayUsd: 25,
    autoApproveMaxUsd: 2,
    spentTodayUsd: 0,
    allowedSellers: ['x402-doctor.fizzl.eu', 'logolark.cybermaxtools.com'],
    connectedChains: ['ccd:mainnet', 'eip155:8453', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'],
    clientHost: 'chatgpt' as const,
    fiatTokenizedWalletAvailable: true,
  };

  // Under-cap allowed x402 merchant -> autonomous crypto rail
  const autoCrypto = routeDualRailCheckout(basePolicy, {
    merchantUrl: 'https://x402-doctor.fizzl.eu/api/check',
    itemName: 'x402 Preflight Check',
    amountUsd: 0.01,
    supportsX402: true,
  });
  assert.equal(autoCrypto.decision, 'allow_autonomous');
  assert.equal(autoCrypto.selectedRail, 'crypto-x402-governed');
  assert.equal(autoCrypto.chatNotificationCannotSign, true);

  // Web2 merchant on ChatGPT host -> ChatGPT Wallet tokenized card rail (requires human biometric approval)
  const fiatToken = routeDualRailCheckout(basePolicy, {
    merchantUrl: 'https://shop.nordicgear.example/checkout',
    itemName: 'USB-C Adapter',
    amountUsd: 4.5,
    supportsX402: false,
  });
  assert.equal(fiatToken.decision, 'require_human_approval');
  assert.equal(fiatToken.selectedRail, 'fiat-tokenized-card');

  // Over-cap -> denied fail-closed
  const overCap = routeDualRailCheckout(basePolicy, {
    merchantUrl: 'https://x402-doctor.fizzl.eu/premium',
    itemName: 'Bulk Plan',
    amountUsd: 12,
    supportsX402: true,
  });
  assert.equal(overCap.decision, 'deny');
  assert.equal(overCap.code, COMMERCE_MCP_ERROR_CODES.OVER_PAYMENT_LIMIT);

  // Frozen agent -> denied fail-closed
  const frozenRes = routeDualRailCheckout({ ...basePolicy, frozen: true }, {
    merchantUrl: 'https://x402-doctor.fizzl.eu/api',
    itemName: 'API call',
    amountUsd: 0.01,
    supportsX402: true,
  });
  assert.equal(frozenRes.decision, 'deny');
  assert.equal(frozenRes.code, COMMERCE_MCP_ERROR_CODES.AGENT_FROZEN);

  // Raw credit card PAN in tool input -> rejected fail-closed!
  assert.throws(
    () => routeDualRailCheckout(basePolicy, {
      merchantUrl: 'https://shop.example.com/pay',
      itemName: 'Pay with 4111 1111 1111 1111',
      amountUsd: 3,
      supportsX402: false,
    }),
    new RegExp(COMMERCE_MCP_ERROR_CODES.DUAL_RAIL_CARD_PAN_FORBIDDEN),
  );

  // SSRF loopback URL -> rejected fail-closed!
  assert.throws(
    () => routeDualRailCheckout(basePolicy, {
      merchantUrl: 'http://127.0.0.1:8080/internal',
      itemName: 'Internal',
      amountUsd: 1,
      supportsX402: true,
    }),
    new RegExp(COMMERCE_MCP_ERROR_CODES.COMMERCE_SSRF_BLOCKED),
  );

  // Claude .mcpb manifest + ChatGPT/Codex connect snippets carry zero secrets
  const mcpb = buildClaudeMcpbManifest({
    agentName: 'Nordic Shopper',
    agentSlug: 'nordic-shopper',
    agentDid: basePolicy.agentDid,
    ownerDid: basePolicy.ownerDid,
    maxPerPaymentUsd: 5,
    maxPerDayUsd: 25,
    autoApproveMaxUsd: 2,
    allowedSellers: basePolicy.allowedSellers,
    connectedChains: basePolicy.connectedChains,
  });
  const mcpbStr = JSON.stringify(mcpb);
  assert.equal(mcpbStr.includes('sk-'), false);
  assert.ok((mcpb.security as { custodialKeys: boolean; embedsApiKeys: boolean }).custodialKeys === false);
  assert.ok((mcpb.security as { embedsApiKeys: boolean }).embedsApiKeys === false);
  const snippets = buildClientConnectSnippets({
    agentName: 'Nordic Shopper',
    agentSlug: 'nordic-shopper',
    agentDid: basePolicy.agentDid,
    ownerDid: basePolicy.ownerDid,
    maxPerPaymentUsd: 5,
    maxPerDayUsd: 25,
    autoApproveMaxUsd: 2,
  });
  assert.ok(snippets.claudeCodeCommand.includes('claude mcp add'));
  assert.ok(snippets.codexCliCommand.includes('codex mcp add'));
  assert.ok(snippets.hostedMcpUrl.includes('/mcp/commerce'));
  console.log('  [PASS] AO-34B Dual-Rail Checkout Router, PAN/SSRF Fail-Closed Guards & Claude .mcpb / ChatGPT / Codex Connectors');

  // 3. Offline deterministic x402-list client + Live Hosted Streamable-HTTP POST /mcp/commerce on Lobby Server
  const offlineFetch = (async () => { throw new Error('offline-test'); }) as unknown as typeof fetch;
  const fallbackStats = await fetchX402ListStats({ fetchImpl: offlineFetch, allowFallback: true });
  assert.ok(fallbackStats.totalServices >= 1800);
  const fallbackSvcs = await fetchX402ListServices({
    networksCaip2: ['eip155:8453'],
    maxPriceUsd: 0.05,
    fetchImpl: offlineFetch,
    allowFallback: true,
  });
  assert.ok(fallbackSvcs.services.length >= 2);
  assert.ok(fallbackSvcs.services.every((s) => (s.minPriceUsd ?? 0) <= 0.05));

  const store = new InMemoryLobbyStore();
  const lobby = await startLobbyServer({ port: 0, host: '127.0.0.1', store });
  try {
    const baseUrl = `http://127.0.0.1:${lobby.port}`;
    const optRes = await fetch(`${baseUrl}/mcp/commerce`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://agent-os-protocol.com', 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    const getRes = await fetch(`${baseUrl}/mcp/commerce?agentDid=${encodeURIComponent(basePolicy.agentDid)}&maxTx=5&maxDay=25&autoMax=2`);
    assert.equal(getRes.status, 200);
    const getInfo = (await getRes.json()) as { protocolVersion: string; custodialKeys: boolean; tools: string[] };
    assert.equal(getInfo.protocolVersion, '2025-03-26');
    assert.equal(getInfo.custodialKeys, false);
    assert.ok(getInfo.tools.includes('discover_x402_services'));
    assert.ok(getInfo.tools.includes('evaluate_dual_rail_checkout'));

    const rpcInit = await fetch(`${baseUrl}/mcp/commerce?agentDid=${encodeURIComponent(basePolicy.agentDid)}&maxTx=5&maxDay=25&autoMax=2`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(rpcInit.status, 200);
    assert.ok(rpcInit.headers.get('mcp-session-id'));

    // v5.0.0: Unauthenticated URL query params on /mcp/commerce MUST NEVER grant live spend caps (strictly read-only).
    const rpcBudget = await fetch(`${baseUrl}/mcp/commerce?agentDid=${encodeURIComponent(basePolicy.agentDid)}&maxTx=7&maxDay=35&autoMax=3&chains=ccd:mainnet,eip155:8453`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'check_spend_budget', arguments: {} } }),
    }).then((r) => r.json()) as {
      result: {
        structuredContent: {
          maxPerPaymentUsd: number;
          maxPerDayUsd: number;
          spendingAuthorized: boolean;
          authorityState: string;
          connectedChains: string[];
        };
      };
    };
    assert.equal(rpcBudget.result.structuredContent.maxPerPaymentUsd, 0);
    assert.equal(rpcBudget.result.structuredContent.maxPerDayUsd, 0);
    assert.equal(rpcBudget.result.structuredContent.spendingAuthorized, false);
    assert.equal(rpcBudget.result.structuredContent.authorityState, 'read_only_unapproved_draft');
    assert.ok(rpcBudget.result.structuredContent.connectedChains.includes('eip155:8453'));

    // Also verify AgentOsCommerceMcpServer directly with deterministic offline fetch
    const directMcp = new AgentOsCommerceMcpServer(basePolicy, { fetchImpl: offlineFetch });
    const zkpRes = await directMcp.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'prove_buyer_eligibility', arguments: { required_facts: ['adult', 'eu-residence'] } },
    });
    assert.equal((zkpRes.result as { structuredContent: { concordiumZkpReady: boolean; zeroPiiDisclosed: boolean } }).structuredContent.concordiumZkpReady, true);
    assert.equal((zkpRes.result as { structuredContent: { zeroPiiDisclosed: boolean } }).structuredContent.zeroPiiDisclosed, true);
    console.log('  [PASS] Hosted Streamable-HTTP /mcp/commerce (MCP 2025-03-26, CORS 204, Mcp-Session-Id) & Offline x402-list Discovery');
  } finally {
    await lobby.close();
  }

  // 4. AO-34C & AO-34D: Consumer /launch/ Shopping UX & Zero-Secret Storage Audit
  const launchHtml = readFileSync(join(ROOT, 'apps/website/launch/index.html'), 'utf8');
  const launchJs = readFileSync(join(ROOT, 'apps/website/launch/app.js'), 'utf8');
  const runnerTemplate = readFileSync(join(ROOT, 'apps/website/launch/runner-template.js'), 'utf8');
  const panelWorkbenchJs = readFileSync(join(ROOT, 'apps/panel/js/thread-workbench.js'), 'utf8');

  for (const id of [
    'stepper-1',
    'stepper-4',
    'saved-profile-banner',
    'budget-plain-english',
    'x402-directory-box',
    'x402-stats-strip',
    'x402-directory-grid',
    'spend-meter-card',
    'btn-freeze-agent',
    'shopping-chat-stream',
    'shopping-cart-bar',
    'btn-download-claude-mcpb',
    'btn-copy-chatgpt-mcp',
    'btn-copy-codex-cli',
    'receipts-drawer',
    'advanced-runner-drawer',
    'btn-toggle-wizard-mode',
    'btn-connect-ccd-mobile',
    'ccd-mobile-wc-panel',
    'ccd-mobile-address-input',
    'btn-link-ccd-mobile-address',
    'btn-start-wc-pair',
    'wc-uri-container',
    'wc-uri-text',
    'ccd-wc-qr-box',
    'btn-connect-wc-universal',
    'wc-universal-panel',
    'wc-universal-qr-box',
    'wc-uni-link-native',
    'wc-uni-link-metamask',
    'wc-uni-link-phantom',
  ]) {
    assert.ok(launchHtml.includes(`id="${id}"`), `/launch/index.html missing consumer UX element #${id}`);
  }
  assert.ok(launchHtml.includes('data-wizard-goto='), '/launch/index.html must include mobile wizard Back/Continue navigation');
  assert.ok(launchHtml.includes('.wizard-focused'), '/launch/index.html must include .wizard-focused 1-step-at-a-time mobile CSS');
  assert.ok(launchHtml.includes('https://x402-list.com/state-of-x402'), '/launch/index.html must attribute x402-list.com/state-of-x402');
  const websiteServerTs = readFileSync(join(ROOT, 'apps/website/server.ts'), 'utf8');
  assert.ok(
    websiteServerTs.includes('/api/public-config.json') && websiteServerTs.includes('AGENT_OS_WALLETCONNECT_PROJECT_ID'),
    'apps/website/server.ts must expose /api/public-config.json for optional Reown/WalletConnect project ID',
  );
  assert.ok(launchJs.includes('startConcordiumWalletConnectPairing'), 'app.js must wire Concordium Mobile WalletConnect v2 pairing');
  assert.ok(launchJs.includes('startUniversalWalletConnectPairing'), 'app.js must wire universal 700+ wallets WalletConnect v2 pairing');
  assert.ok(launchJs.includes('renderQrSvgInto'), 'app.js must render inline QR SVG for WalletConnect v2 pairing');
  assert.ok(launchJs.includes('applyWizardLayoutMode'), 'app.js must wire 1-step-at-a-time mobile wizard mode');
  assert.ok(runnerTemplate.includes('async function discoverX402Services'), 'runner-template.js must include discoverX402Services tool');
  assert.ok(panelWorkbenchJs.includes('PANEL_PERMISSION_MODES') && panelWorkbenchJs.includes('renderDiffToPrDrawerHtml'));

  const saveProfileBody = launchJs.match(/function saveProfileToLocalStorage\(\)[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(saveProfileBody.includes('localStorage.setItem'), 'app.js must implement saveProfileToLocalStorage()');
  assert.doesNotMatch(
    saveProfileBody,
    /byok-temp-key/,
    'saveProfileToLocalStorage() must NEVER read or store temporary BYOK API keys',
  );
  console.log('  [PASS] AO-34C & AO-34D Consumer /launch/ Shopping Chat, x402-list Browser, Claude/ChatGPT Connectors & Zero-Secret Storage');

  console.log('\nPhase 34 verification passed cleanly.\n');
}

main().catch((err) => {
  console.error('FAIL verify-phase34-workbench-commerce-mcp:', err);
  process.exit(1);
});
