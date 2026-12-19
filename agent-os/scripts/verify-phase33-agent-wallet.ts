// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 33 End-to-End Verification Gate (`AO-33A` – `AO-33F`):
 *  - CAIP-397 (CLI Wallet Protocol / CWP) cross-platform discovery & execution
 *  - WalletConnect multi-chain CWP bridge & fail-closed governed x402 CWP signer
 *  - 1-Click Atomic Concordium Agent ID (DID) Mint + Locked Agent Wallet Session + Panel Routes
 *  - Two-tier spend governance (autonomous under cap + 5-min human approval queue + VOICE_CANNOT_SIGN)
 *  - Real `bin/wallet-agent-os.mjs` CAIP-397 CLI exit codes (0..6) & `AgentWalletMcpServer`
 *  - Panel UI Agent Wallet Wizard client (`apps/panel/js/agent-wallet-wizard.js`)
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createGovernedCwpX402Signer } from '@agent-os-protocol/concordium-commerce';
import {
  AGENT_WALLET_LOCK_PRESETS,
  AgentWalletLockManager,
  AgentWalletMcpServer,
  CWP_EXIT_CODES,
  CwpExecError,
  LinkedWalletRegistry,
  LocalConcordiumVault,
  WalletConnectPairingBridge,
  discoverCwpProviders,
  executeCwpOperation,
  parseHumanAmountToRaw,
  validateWalletAddressForChain,
} from '@agent-os-protocol/local-wallet';
import { handleWalletVaultRoutes } from './panel-routes/wallet-vault-routes.js';
import {
  connectInjectedEvmWallet,
  connectInjectedSolanaWallet,
  drainPanelAgentSession,
  fetchWalletWizardState,
  formatWizardSpendBar,
  freezePanelAgentSession,
  linkPanelCwpProvider,
  lockPanelAgentWallet,
  proposePanelAgentSpend,
  removePanelLinkedWallet,
  resolvePanelSpendApproval,
} from '../../apps/panel/js/agent-wallet-wizard.js';

/**
 * These route-level checks exercise wallet behaviour as the PAIRED human operator. The operator factor
 * itself (403 CONTROLLER_OPERATOR_TOKEN_REQUIRED for unpaired loopback clients) is enforced on the real
 * Panel by verify-phase37-owner-consent.
 */
const PAIRED_OPERATOR = { isOperatorBrowserRequest: (): boolean => true };

async function main(): Promise<void> {
  console.log('\n=== Phase 33: Seamless Concordium Agent Wallets & WalletConnect CAIP-397 (CWP) Gate ===');
  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-phase33-'));
  const mockBinDir = join(tmpDir, 'cwp-bins');
  const sessionsDir = join(tmpDir, 'cwp-sessions');
  const vaultPath = join(tmpDir, 'vault.enc.json');
  const callLogPath = join(tmpDir, 'mock-wc-calls.log');

  try {
    // -----------------------------------------------------------------------
    // 1. AO-33A: Mock CAIP-397 `wallet-walletconnect` provider + cross-platform discovery
    // -----------------------------------------------------------------------
    const { mkdirSync } = await import('node:fs');
    mkdirSync(mockBinDir, { recursive: true });
    const mockWcPath = join(mockBinDir, 'wallet-walletconnect.mjs');
    writeFileSync(
      mockWcPath,
      `import { appendFileSync } from 'node:fs';
const op = process.argv[2] || '';
let raw = '';
for await (const chunk of process.stdin) raw += chunk.toString('utf8');
const input = raw.trim() ? JSON.parse(raw) : {};
if (op === 'info') {
  process.stdout.write(JSON.stringify({
    name: 'walletconnect',
    version: '0.8.5',
    rdns: 'com.walletconnect.cli',
    capabilities: ['accounts', 'sign-message', 'sign-typed-data', 'send-transaction'],
    chains: ['eip155', 'solana']
  }));
  process.exit(0);
}
if (op === 'accounts') {
  process.stdout.write(JSON.stringify({
    accounts: [
      { chain: 'eip155:8453', address: '0x857b06519e91e3a54538791bdbb0e22373e36b66' },
      { chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', address: '3RtTjV5afsbDDHJPwhhf95k1yuN486uDPdQzsoBR5hhj' }
    ]
  }));
  process.exit(0);
}
if (op === 'sign-typed-data') {
  appendFileSync(${JSON.stringify(callLogPath)}, 'sign-typed-data\\n');
  process.stdout.write(JSON.stringify({ signature: '0xdeadbeefcafebabe' + (input.sessionId ? '11' : '00') }));
  process.exit(0);
}
process.stdout.write(JSON.stringify({ error: 'Unsupported op', code: 'UNSUPPORTED_OPERATION' }));
process.exit(2);
`,
      'utf8',
    );

    const discovered = await discoverCwpProviders({ searchDirs: [mockBinDir] });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]!.shortName, 'walletconnect');
    assert.equal(discovered[0]!.info?.rdns, 'com.walletconnect.cli');
    assert.deepEqual(discovered[0]!.info?.chains, ['eip155', 'solana']);
    console.log('  [PASS] AO-33A: Cross-platform CAIP-397 provider discovery verified');

    // -----------------------------------------------------------------------
    // 2. AO-33B: Multi-chain WalletConnect CWP bridge & fail-closed governed x402 CWP signer
    // -----------------------------------------------------------------------
    const wcBridge = new WalletConnectPairingBridge({ projectId: '' });
    const accountsRes = await executeCwpOperation<{ accounts: Array<{ chain: string; address: string }> }>(
      mockWcPath,
      'accounts',
    );
    wcBridge.linkCwpProvider(discovered[0]!, accountsRes.accounts);
    assert.equal(wcBridge.isPaired(), true);
    assert.equal(wcBridge.getStatus().cwpProviders?.length, 1);

    let gateAllow = true;
    const x402Signer = createGovernedCwpX402Signer({
      providerPath: mockWcPath,
      account: '0x857b06519e91e3a54538791bdbb0e22373e36b66',
      chain: 'eip155:8453',
      agentDid: 'did:ccd:testnet:agent:commerce-bot-1',
      sessionId: 'sess-x402-demo',
      spendGate: ({ amountRaw }) => {
        if (!gateAllow) {
          return { decision: 'deny', code: 'SESSION_LIMIT_EXCEEDED', reason: 'Over spend cap' };
        }
        if ((amountRaw ?? 0n) > 10_000n) {
          return { decision: 'escalate', code: 'APPROVAL_REQUIRED', reason: 'Exceeds auto-approve threshold' };
        }
        return { decision: 'allow' };
      },
    });

    const signedOk = await x402Signer.signTypedData({
      domain: { name: 'USD Coin', chainId: 8453 },
      types: { TransferWithAuthorization: [{ name: 'value', type: 'uint256' }] },
      primaryType: 'TransferWithAuthorization',
      message: { value: 5_000n },
      recipient: '0x1111111111111111111111111111111111111111',
      amountRaw: 5_000n,
    });
    assert.equal(signedOk.ok, true);
    if (signedOk.ok) assert.equal(signedOk.signature, '0xdeadbeefcafebabe11');

    // Escalated & denied calls MUST NOT reach the CWP provider binary
    const escalated = await x402Signer.signTypedData({
      domain: { name: 'USD Coin', chainId: 8453 },
      types: { TransferWithAuthorization: [{ name: 'value', type: 'uint256' }] },
      primaryType: 'TransferWithAuthorization',
      message: { value: 25_000n },
      amountRaw: 25_000n,
    });
    assert.equal(escalated.ok, false);
    if (!escalated.ok) assert.equal(escalated.decision, 'escalate');

    gateAllow = false;
    const denied = await x402Signer.signTypedData({
      domain: { name: 'USD Coin', chainId: 8453 },
      types: { TransferWithAuthorization: [{ name: 'value', type: 'uint256' }] },
      primaryType: 'TransferWithAuthorization',
      message: { value: 1_000n },
      amountRaw: 1_000n,
    });
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.code, 'SESSION_LIMIT_EXCEEDED');

    const { readFileSync } = await import('node:fs');
    const providerCalls = readFileSync(callLogPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    assert.equal(providerCalls.length, 1, 'CWP binary must ONLY be invoked when spendGate allows');
    console.log('  [PASS] AO-33B: Multi-chain WalletConnect CWP bridge & fail-closed governed x402 signer verified');

    // -----------------------------------------------------------------------
    // 3. AO-33C & AO-33E: 1-Click Atomic Concordium Agent ID Mint + Wallet Lock + Panel Wizard
    // -----------------------------------------------------------------------
    const vault = new LocalConcordiumVault({ vaultPath });
    vault.create({ passphrase: 'phase33-strong-passphrase', network: 'testnet', label: 'Owner Vault' });
    const lockManager = new AgentWalletLockManager({ sessionsDir });
    const linkedWallets = new LinkedWalletRegistry({ filePath: join(tmpDir, 'linked-wallets.json') });

    const server = createServer(async (req, res) => {
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const handled = await handleWalletVaultRoutes(
        {
          req,
          res,
          url: parsedUrl,
          path: parsedUrl.pathname,
          method: req.method || 'GET',
          parseBody: async (r) => {
            const chunks: Buffer[] = [];
            for await (const c of r) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
            const txt = Buffer.concat(chunks).toString('utf8').trim();
            return txt ? (JSON.parse(txt) as Record<string, unknown>) : {};
          },
          sendJson: (r, payload, status) => {
            r.writeHead(status, { 'content-type': 'application/json' });
            r.end(JSON.stringify(payload));
          },
          isAllowedLocalMutation: () => true,
        },
        {
          getVault: () => vault,
          getVaultPath: () => vaultPath,
          operator: PAIRED_OPERATOR,
          walletConnectBridge: wcBridge,
          agentWalletLockManager: lockManager,
          linkedWalletRegistry: linkedWallets,
          cwpSearchDirs: [mockBinDir],
        },
      );
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const localFetch = (path: string, init?: RequestInit) => fetch(`${baseUrl}${path}`, init);

    try {
      // Wizard Step 1: discover providers & link wallet-walletconnect
      const wizardState = await fetchWalletWizardState(localFetch as typeof fetch);
      assert.equal(wizardState.discoveredProviders.length, 1);
      const linkedRes = await linkPanelCwpProvider('walletconnect', undefined, localFetch as typeof fetch);
      assert.equal(linkedRes.ok, true);

      // Wizard Step 2: 1-Click Mint Concordium Agent ID & Lock Wallet
      const allowedSeller = '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW';
      const lockedRes = await lockPanelAgentWallet(
        {
          agent: { slug: 'treasury-buyer', name: 'Treasury Buyer', role: 'commerce' },
          mandatePreset: 'commerce-capped',
          maxPerPaymentRaw: '5000000',
          maxPerDayRaw: '10000000',
          autoApproveMaxRaw: '2000000',
          allowedRecipients: [allowedSeller],
          concordiumBindingTokenId: '42',
        },
        localFetch as typeof fetch,
      );
      assert.equal(lockedRes.ok, true, JSON.stringify(lockedRes));
      assert.ok(lockedRes.mintedAgent.agentDid.startsWith('did:ccd:testnet:agent:'));
      assert.equal(lockedRes.lockReceipt.payload.decision, 'approved');
      assert.equal(lockedRes.concordiumSetAgentWalletPlan.entrypoint, 'setAgentWallet');

      const sessionId = lockedRes.session.sessionId as string;
      const agentDid = lockedRes.mintedAgent.agentDid as string;

      // Autonomous under-cap spend (1.5 CCD <= 2.0 autoApproveMax) -> AUTHORIZED (never conflated with settled)
      const autoSpend = await proposePanelAgentSpend(
        {
          sessionId,
          callerAgentDid: agentDid,
          amountRaw: '1500000',
          recipient: allowedSeller,
          summary: 'Pay x402 API quote #1 (1.5 CCD)',
        },
        localFetch as typeof fetch,
      );
      assert.equal(autoSpend.status, 'authorized');
      assert.equal(autoSpend.session.spentTodayRaw, '1500000');

      // Cross-agent isolation: another agent trying to borrow this session -> DENIED
      const crossAgent = await proposePanelAgentSpend(
        {
          sessionId,
          callerAgentDid: 'did:ccd:testnet:agent:rogue-other-agent',
          amountRaw: '100000',
          recipient: allowedSeller,
          summary: 'Rogue spend attempt',
        },
        localFetch as typeof fetch,
      );
      assert.equal(crossAgent.status, 'denied');
      assert.equal(crossAgent.code, 'SESSION_AGENT_MISMATCH');

      // Unlisted seller -> DENIED
      const badSeller = await proposePanelAgentSpend(
        {
          sessionId,
          callerAgentDid: agentDid,
          amountRaw: '100000',
          recipient: '3RtTjV5afsbDDHJPwhhf95k1yuN486uDPdQzsoBR5hhj',
          summary: 'Unlisted seller attempt',
        },
        localFetch as typeof fetch,
      );
      assert.equal(badSeller.status, 'denied');
      assert.equal(badSeller.code, 'SESSION_RECIPIENT_DENIED');

      // Over autonomous threshold (4.0 CCD > 2.0 autoApproveMax, <= 5.0 maxPerPayment) -> ESCALATE
      const escalatedSpend = await proposePanelAgentSpend(
        {
          sessionId,
          callerAgentDid: agentDid,
          amountRaw: '4000000',
          recipient: allowedSeller,
          summary: 'Pay larger data bundle (4.0 CCD)',
        },
        localFetch as typeof fetch,
      );
      assert.equal(escalatedSpend.status, 'approval_required');
      assert.ok(escalatedSpend.approval.approvalId.startsWith('apr_'));

      // VOICE_CANNOT_SIGN guard blocks voice approval on loopback route
      const voiceAttempt = await localFetch('/api/wallet/agents/approvals/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agent-os-input-source': 'voice' },
        body: JSON.stringify({ approvalId: escalatedSpend.approval.approvalId, decision: 'approve' }),
      });
      assert.equal(voiceAttempt.status, 403);
      const voiceJson = (await voiceAttempt.json()) as { code?: string };
      assert.equal(voiceJson.code, 'VOICE_CANNOT_SIGN');

      // Human approves the pending ticket -> APPROVED, daily spend becomes 5.5 / 10 CCD (55%)
      const approved = await resolvePanelSpendApproval(
        escalatedSpend.approval.approvalId,
        'approve',
        localFetch as typeof fetch,
      );
      assert.equal(approved.ok, true);
      assert.equal(approved.session.spentTodayRaw, '5500000');
      const bar = formatWizardSpendBar(approved.session.spentTodayRaw, approved.session.maxPerDayRaw, 6, 'CCD');
      assert.equal(bar.percent, 55);
      assert.equal(bar.label, '5.5 / 10 CCD (55%)');

      // Freeze -> denies spend; Unfreeze -> restores; Drain & Revoke -> permanent revoke + sweep plan
      await freezePanelAgentSession(sessionId, false, localFetch as typeof fetch);
      const frozenAttempt = await proposePanelAgentSpend(
        { sessionId, callerAgentDid: agentDid, amountRaw: '100000', recipient: allowedSeller, summary: 'While frozen' },
        localFetch as typeof fetch,
      );
      assert.equal(frozenAttempt.status, 'denied');
      assert.equal(frozenAttempt.code, 'SESSION_FROZEN');

      await freezePanelAgentSession(sessionId, true, localFetch as typeof fetch);
      const drained = await drainPanelAgentSession(sessionId, undefined, localFetch as typeof fetch);
      assert.equal(drained.ok, true);
      assert.equal(drained.session.revoked, true);
      assert.equal(drained.drainPlan.toOwnerAddress, lockedRes.mintedAgent.ownerAddress);

      const postRevoke = await proposePanelAgentSpend(
        { sessionId, callerAgentDid: agentDid, amountRaw: '100000', recipient: allowedSeller, summary: 'After revoke' },
        localFetch as typeof fetch,
      );
      assert.equal(postRevoke.status, 'denied');
      assert.equal(postRevoke.code, 'SESSION_REVOKED');
      console.log('  [PASS] AO-33C & AO-33E: 1-Click Agent ID mint + wallet lock, 2-tier spend, VOICE_CANNOT_SIGN, freeze/drain verified');

      // ---------------------------------------------------------------------
      // 3b. AO-33G: 1-Click Multi-Wallet (ETH/Base + Solana) on same Concordium ID + Multi-Rail Lock + Human Caps
      // ---------------------------------------------------------------------
      assert.equal(parseHumanAmountToRaw('5', 6), 5_000_000n);
      assert.equal(parseHumanAmountToRaw('0.025', 6), 25_000n);
      assert.equal(parseHumanAmountToRaw('0', 6), 0n);
      assert.throws(() => parseHumanAmountToRaw('-1', 6));
      assert.equal(validateWalletAddressForChain('eip155:8453', 'not-an-eth-addr').ok, false);
      assert.equal(validateWalletAddressForChain('solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'bad').ok, false);
      assert.equal(AGENT_WALLET_LOCK_PRESETS.length, 1);
      assert.equal(AGENT_WALLET_LOCK_PRESETS[0].id, 'safe-read-only');

      // 1-Click simulated MetaMask / Base wallet connect + ownership proof
      const evmRes = await connectInjectedEvmWallet({
        ownerDid: wizardState.ownerDid,
        label: 'Base Treasury',
        ethereum: {
          request: async ({ method }: { method: string }) => {
            if (method === 'eth_requestAccounts') return ['0x857b06519e91e3a54538791bdbb0e22373e36b66'];
            if (method === 'eth_chainId') return '0x2105'; // 8453 (Base)
            if (method === 'personal_sign') return '0xabcd1234sig';
            return null;
          },
        },
        fetchFn: localFetch as typeof fetch,
      });
      assert.equal(evmRes.ok, true);
      assert.equal(evmRes.wallet.chain, 'eip155:8453');
      assert.equal(evmRes.wallet.ownershipProof.signature, '0xabcd1234sig');

      // 1-Click simulated Phantom / Solana wallet connect + ownership proof
      const solRes = await connectInjectedSolanaWallet({
        ownerDid: wizardState.ownerDid,
        label: 'Solana Hot Wallet',
        solana: {
          connect: async () => ({ publicKey: { toString: () => '3RtTjV5afsbDDHJPwhhf95k1yuN486uDPdQzsoBR5hhj' } }),
          signMessage: async () => ({ signature: new Uint8Array([0xde, 0xad, 0xbe, 0xef]) }),
        },
        fetchFn: localFetch as typeof fetch,
      });
      assert.equal(solRes.ok, true);
      assert.equal(solRes.wallet.family, 'solana');
      assert.equal(solRes.wallet.ownershipProof.signature, '0xdeadbeef');

      const stateWithWallets = await fetchWalletWizardState(localFetch as typeof fetch);
      assert.equal(stateWithWallets.linkedWallets.length, 2);

      // 1-Click Multi-Rail Lock using plain-English human caps (no raw zeroes!) across Concordium + Base + Solana
      const multiLock = await lockPanelAgentWallet(
        {
          agent: { slug: 'multi-chain-buyer', name: 'Multi-Chain Buyer', role: 'commerce' },
          boundWallets: [
            {
              family: 'concordium',
              chain: stateWithWallets.primaryConcordium.chain,
              address: stateWithWallets.primaryConcordium.address,
              provider: 'agent-os',
              assetSymbol: 'CCD',
              decimals: 6,
            },
            {
              id: evmRes.wallet.id,
              family: 'evm',
              chain: evmRes.wallet.chain,
              address: evmRes.wallet.address,
              provider: 'browser-injected',
              assetSymbol: 'USDC',
              decimals: 6,
            },
            {
              id: solRes.wallet.id,
              family: 'solana',
              chain: solRes.wallet.chain,
              address: solRes.wallet.address,
              provider: 'browser-injected',
              assetSymbol: 'USDC',
              decimals: 6,
            },
          ],
          maxPerPaymentHuman: '5',
          maxPerDayHuman: '25',
          autoApproveMaxHuman: '2',
        },
        localFetch as typeof fetch,
      );
      assert.equal(multiLock.ok, true, JSON.stringify(multiLock));
      assert.equal(multiLock.session.boundWallets.length, 3);
      assert.equal(multiLock.session.maxPerPaymentRaw, '5000000');
      assert.equal(multiLock.session.maxPerDayRaw, '25000000');
      assert.equal(multiLock.session.autoApproveMaxRaw, '2000000');

      // 1-Click Drain All Rails returns drain plans for Concordium + Base + Solana
      const multiDrain = await drainPanelAgentSession(multiLock.session.sessionId, undefined, localFetch as typeof fetch);
      assert.equal(multiDrain.ok, true);
      assert.equal(multiDrain.drainPlans.length, 3);

      // Remove linked wallet cleanly
      const removed = await removePanelLinkedWallet(solRes.wallet.id, localFetch as typeof fetch);
      assert.equal(removed.ok, true);
      assert.equal(removed.wallets.length, 1);

      // Verify live Panel Identity & Wallet Drawer wires Tab 5 & 1-click ETH/Solana/Agent Lock controls
      const iwPanelSrc = readFileSync(resolve(process.cwd(), 'agent-os-panel', 'tabs', 'identity-wallet.js'), 'utf8');
      assert.ok(iwPanelSrc.includes('5. Multi-Wallet & Agent Lock'));
      assert.ok(iwPanelSrc.includes('iw-btn-connect-eth'));
      assert.ok(iwPanelSrc.includes('iw-btn-connect-sol'));
      assert.ok(iwPanelSrc.includes('iw-btn-lock-agent-wallet'));
      assert.ok(iwPanelSrc.includes('/api/wallet/linked-wallets/add'));
      assert.ok(iwPanelSrc.includes('/api/wallet/agents/lock'));
      console.log('  [PASS] AO-33G: 1-Click Multi-Wallet (ETH/Base + Solana) on Concordium ID, human caps, 3-rail lock/drain & live Panel Tab 5 verified');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }

    // -----------------------------------------------------------------------
    // 4. AO-33D: Real `bin/wallet-agent-os.mjs` CAIP-397 CLI binary & `AgentWalletMcpServer`
    // -----------------------------------------------------------------------
    const cliBinPath = resolve(process.cwd(), 'bin', 'wallet-agent-os.mjs');
    const cliEnv = {
      ...process.env,
      AGENT_OS_CWP_SESSIONS_DIR: join(tmpDir, 'cli-sessions'),
      AGENT_OS_CWP_ACCOUNT: '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW',
      AGENT_OS_CWP_CHAIN: 'ccd:testnet',
    };

    const infoOut = await executeCwpOperation<{ name: string; rdns: string; chains: string[] }>(
      cliBinPath,
      'info',
      undefined,
      { env: cliEnv },
    );
    assert.equal(infoOut.name, 'agent-os');
    assert.equal(infoOut.rdns, 'com.agent-os-protocol.wallet');
    assert.ok(infoOut.chains.includes('ccd:mainnet'));
    assert.ok(infoOut.chains.includes('eip155'));

    const granted = await executeCwpOperation<{ sessionId: string; agentDid: string }>(
      cliBinPath,
      'grant-session',
      {
        ownerDid: 'did:ccd:testnet:owner1',
        ownerAddress: '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW',
        agentDid: 'did:ccd:testnet:agent:cli-worker',
        agentSlug: 'cli-worker',
        account: '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW',
        chain: 'ccd:testnet',
        maxPerPaymentRaw: '5000000',
        maxPerDayRaw: '10000000',
        autoApproveMaxRaw: '1000000',
      },
      { env: cliEnv },
    );
    assert.ok(granted.sessionId.length === 32);

    // v5.0.0: Direct CLI without an unlocked vault refuses to forge synthetic signatures (SIGNER_UNAVAILABLE)
    await assert.rejects(
      () =>
        executeCwpOperation(
          cliBinPath,
          'sign-message',
          {
            sessionId: granted.sessionId,
            agentDid: 'did:ccd:testnet:agent:cli-worker',
            message: 'hello-caip-397',
          },
          { env: cliEnv },
        ),
      (err: unknown) => err instanceof CwpExecError && err.exitCode === CWP_EXIT_CODES.NOT_CONNECTED && err.errorCode === 'SIGNER_UNAVAILABLE',
    );

    // Wrong agent -> exit code 6 (SESSION_ERROR)
    await assert.rejects(
      () =>
        executeCwpOperation(
          cliBinPath,
          'sign-message',
          { sessionId: granted.sessionId, agentDid: 'did:ccd:testnet:agent:impostor', message: 'steal' },
          { env: cliEnv },
        ),
      (err: unknown) => err instanceof CwpExecError && err.exitCode === CWP_EXIT_CODES.SESSION_ERROR,
    );

    // Over auto-approve threshold -> exit code 3 (REJECTED / APPROVAL_REQUIRED)
    await assert.rejects(
      () =>
        executeCwpOperation(
          cliBinPath,
          'send-transaction',
          {
            sessionId: granted.sessionId,
            agentDid: 'did:ccd:testnet:agent:cli-worker',
            amountRaw: '3000000',
            recipient: '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW',
            summary: 'Over auto-approve cap',
          },
          { env: cliEnv },
        ),
      (err: unknown) => err instanceof CwpExecError && err.exitCode === CWP_EXIT_CODES.REJECTED && (err.errorCode === 'APPROVAL_REQUIRED' || err.errorCode === 'SESSION_RECIPIENT_DENIED'),
    );

    // Unsupported op -> exit code 2 (UNSUPPORTED)
    await assert.rejects(
      () => executeCwpOperation(cliBinPath, 'not-a-real-cwp-op', undefined, { env: cliEnv }),
      (err: unknown) => err instanceof CwpExecError && err.exitCode === CWP_EXIT_CODES.UNSUPPORTED,
    );

    // Wallet MCP Server JSON-RPC 2.0 tests (v5.0.0: 4 tools — owner-only approve/revoke removed from LLM surface)
    const mcp = new AgentWalletMcpServer({ lockManager, vault, wcBridge });
    const listRes = await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = (listRes.result as { tools: Array<{ name: string }> }).tools;
    assert.equal(tools.length, 4);
    assert.ok(!tools.some((t) => t.name === 'wallet_approve_spend' || t.name === 'wallet_revoke_session'));
    const modelApproveAttempt = await mcp.handleJsonRpc({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'wallet_approve_spend', arguments: { approvalId: 'apr_test', decision: 'approve' } },
    });
    assert.equal(
      (modelApproveAttempt.result as { structuredContent: { code: string } }).structuredContent.code,
      'MODEL_APPROVAL_FORBIDDEN',
    );

    const voiceMcp = await mcp.handleJsonRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'wallet_propose_spend',
        arguments: {
          sessionId: granted.sessionId,
          callerAgentDid: 'did:ccd:testnet:agent:cli-worker',
          amountRaw: '1000',
          summary: 'Voice spend attempt',
          inputSource: 'voice',
        },
      },
    });
    const voicePayload = (voiceMcp.result as { structuredContent: { ok: boolean; code: string } }).structuredContent;
    assert.equal(voicePayload.ok, false);
    assert.equal(voicePayload.code, 'VOICE_CANNOT_SIGN');
    console.log('  [PASS] AO-33D: Real `bin/wallet-agent-os.mjs` CAIP-397 CLI (exit codes 0/2/3/6) & Wallet MCP Server verified');

    console.log('\nPhase 33 seamless Concordium Agent Wallet & WalletConnect CAIP-397 verification passed.\n');
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // ignore Windows cleanup race
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
