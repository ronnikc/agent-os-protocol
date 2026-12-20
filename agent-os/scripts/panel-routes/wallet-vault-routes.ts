// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Embedded Concordium Wallet Vault Routes (`Sprint 12.0.0 / AO-12A`).
 *
 * All routes run strictly on loopback, enforce `isAllowedLocalMutation(req)` on every
 * state-changing or signing request, and NEVER return plaintext seeds or private keys
 * (except the one-time `recoverySeedPhraseOnce` returned strictly on `/api/wallet/create`).
 */

import {
  isSigningProviderPreference,
  readSignerPreferenceFile,
  resolveEffectiveSigningProvider,
  SIGNING_PROVIDER_LABELS,
  writeSignerPreferenceFile,
  type DecisionReceiptPayload,
  type SigningProviderPreference,
} from '@agent-os-protocol/protocol-core';
import { dirname, join } from 'node:path';
import {
  AGENT_MANDATE_PRESETS,
  AGENT_WALLET_LOCK_PRESETS,
  AgentWalletLockManager,
  LinkedWalletRegistry,
  WalletConnectPairingBridge,
  bindPasskeyToConcordiumAccount,
  completeIdentityIssuance,
  createConcordiumNetworkTransport,
  createSponsoredAgentMintTransport,
  deployConcordiumAccount,
  discoverCwpProviders,
  executeCwpOperation,
  exportPasskeyRecoveryEnvelope,
  listIdentityProviders,
  mintAgentIdsWithEmbeddedWallet,
  recoverIdentitiesAndAccounts,
  recoverVaultWithPasskey,
  rotatePasskeyAfterSeedRecovery,
  startIdentityIssuance,
  type AgentMandatePresetId,
  type AgentMintCandidate,
  type BoundAgentWalletRail,
  type ConcordiumNetwork,
  type ConcordiumNetworkTransport,
  type CwpAccountEntry,
  type IdentityProviderEntry,
  type LocalConcordiumVault,
  type WalletConnectorKind,
} from '@agent-os-protocol/local-wallet';
import { assertNotVoiceSigned } from '@agent-os/adapters';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';

/** POST wallet routes that need the paired human operator, with the action named in the refusal. */
export const OPERATOR_GATED_WALLET_ROUTES: ReadonlyMap<string, string> = new Map([
  ['/api/wallet/create', 'Creating (or replacing) the wallet vault'],
  ['/api/wallet/import', 'Importing a wallet backup over the current vault'],
  ['/api/wallet/recover', 'Recovering the wallet vault'],
  ['/api/wallet/unlock', 'Unlocking the wallet'],
  ['/api/wallet/unlock-with-key', 'Unlocking the wallet with a key'],
  ['/api/wallet/export-backup', 'Exporting the encrypted wallet backup'],
  ['/api/wallet/network', 'Switching the wallet network'],
  ['/api/wallet/signer-preference', 'Changing the wallet signer'],
  ['/api/wallet/accounts/derive', 'Deriving a new wallet account'],
  ['/api/wallet/accounts/select', 'Switching the active wallet account'],
  ['/api/wallet/walletconnect/pair', 'Pairing an external wallet'],
  ['/api/wallet/walletconnect/connect', 'Connecting an external wallet'],
  ['/api/wallet/identity/start', 'Starting a Concordium identity ceremony'],
  ['/api/wallet/identity/complete', 'Completing a Concordium identity ceremony'],
  ['/api/wallet/account/deploy', 'Deploying a wallet account on-chain'],
  ['/api/wallet/faucet', 'Requesting faucet funds into the wallet'],
  ['/api/wallet/passkey/bind', 'Binding a passkey to the wallet'],
  ['/api/wallet/passkey/export-recovery', 'Exporting the passkey recovery envelope'],
  ['/api/wallet/passkey/recover', 'Recovering the wallet with a passkey'],
  ['/api/wallet/passkey/rotate', 'Rotating the wallet passkey'],
  ['/api/wallet/cwp/link', 'Linking a wallet provider'],
  ['/api/wallet/linked-wallets/add', 'Adding a linked wallet'],
  ['/api/wallet/agents/lock', 'Granting an agent a wallet session'],
  ['/api/wallet/agents/mint-batch', 'Minting agent IDs from the wallet'],
]);

export interface WalletVaultRouteDeps {
  getVault: () => LocalConcordiumVault;
  setVault?: (next: LocalConcordiumVault) => void;
  getVaultPath?: () => string | undefined;
  getSignerPreferencePath?: () => string | undefined;
  revokeLostCredentials?: (credentialIds: string[]) => Promise<void> | void;
  fetchFn?: typeof fetch;
  networkTransport?: ConcordiumNetworkTransport;
  walletConnectBridge?: WalletConnectPairingBridge;
  agentWalletLockManager?: AgentWalletLockManager;
  linkedWalletRegistry?: LinkedWalletRegistry;
  cwpSearchDirs?: string[];
  buildIdentityRequest?: Parameters<typeof startIdentityIssuance>[1]['buildIdentityRequest'];
  buildRecoveryRequest?: Parameters<typeof recoverIdentitiesAndAccounts>[1]['buildRecoveryRequest'];
  submitCredentialDeployment?: Parameters<typeof deployConcordiumAccount>[1]['submitCredentialDeployment'];
  submitSponsoredMint?: Parameters<typeof mintAgentIdsWithEmbeddedWallet>[1]['submitSponsoredMint'];
  /**
   * Paired-operator check (Sprint 37.4.0). Loopback is not the owner: minting a signing confirmation
   * token, approving an agent spend ticket and exporting the vault's unlock key need the paired
   * human operator. Absent → those routes fail closed (403).
   */
  operator?: OperatorRequestCheck;
}

const inMemorySignerPreferences = new WeakMap<LocalConcordiumVault, SigningProviderPreference>();
const inMemoryWcBridges = new WeakMap<LocalConcordiumVault, WalletConnectPairingBridge>();
const inMemoryLockManagers = new WeakMap<LocalConcordiumVault, AgentWalletLockManager>();
const inMemoryLinkedWallets = new WeakMap<LocalConcordiumVault, LinkedWalletRegistry>();

function resolveLinkedWallets(vault: LocalConcordiumVault, deps: WalletVaultRouteDeps): LinkedWalletRegistry {
  if (deps.linkedWalletRegistry) return deps.linkedWalletRegistry;
  let existing = inMemoryLinkedWallets.get(vault);
  if (!existing) {
    const vp = deps.getVaultPath?.();
    const filePath = vp ? join(dirname(vp), 'linked-wallets.json') : undefined;
    existing = new LinkedWalletRegistry({ filePath });
    inMemoryLinkedWallets.set(vault, existing);
  }
  return existing;
}

function resolveLockManager(vault: LocalConcordiumVault, deps: WalletVaultRouteDeps): AgentWalletLockManager {
  if (deps.agentWalletLockManager) return deps.agentWalletLockManager;
  let existing = inMemoryLockManagers.get(vault);
  if (!existing) {
    const vp = deps.getVaultPath?.();
    const sessionsDir = vp ? join(dirname(vp), 'agent-wallet-sessions') : undefined;
    existing = new AgentWalletLockManager({ sessionsDir });
    inMemoryLockManagers.set(vault, existing);
  }
  return existing;
}

function resolveWcBridge(vault: LocalConcordiumVault, deps: WalletVaultRouteDeps): WalletConnectPairingBridge {
  if (deps.walletConnectBridge) return deps.walletConnectBridge;
  let existing = inMemoryWcBridges.get(vault);
  if (!existing) {
    existing = new WalletConnectPairingBridge();
    inMemoryWcBridges.set(vault, existing);
  }
  return existing;
}

function resolvePrefPath(deps: WalletVaultRouteDeps): string | undefined {
  if (deps.getSignerPreferencePath) return deps.getSignerPreferencePath();
  const vp = deps.getVaultPath?.();
  return vp ? join(dirname(vp), 'signer-preferences.json') : undefined;
}

export async function handleWalletVaultRoutes(
  ctx: PanelRouteContext,
  deps: WalletVaultRouteDeps,
): Promise<boolean> {
  const { req, res, path, method, parseBody: rawParseBody, sendJson, isAllowedLocalMutation } = ctx;
  if (!path.startsWith('/api/wallet/') && path !== '/api/wallet') return false;

  const vault = deps.getVault();
  const wcBridge = resolveWcBridge(vault, deps);
  const lockManager = resolveLockManager(vault, deps);
  const linkedWallets = resolveLinkedWallets(vault, deps);
  const getPrimaryOwnerDid = (): string => {
    const st = vault.getStatus();
    const acct = st.accounts.find((a) => a.address === st.activeAccountAddress) ?? st.accounts[0];
    if (acct?.did) return acct.did;
    const wcSess = wcBridge.getStatus().session;
    if (wcSess?.did) return wcSess.did;
    return `did:ccd:${st.network}:unlinked`;
  };
  const prefPath = resolvePrefPath(deps);
  const getSignerPref = (): SigningProviderPreference => {
    if (prefPath) return readSignerPreferenceFile(prefPath).preference;
    return inMemorySignerPreferences.get(vault) ?? 'auto';
  };
  const resolveSignerForStatus = () => {
    const st = vault.getStatus();
    const pref = getSignerPref();
    return {
      preference: pref,
      labels: SIGNING_PROVIDER_LABELS,
      resolved: resolveEffectiveSigningProvider({
        preference: pref,
        surface: process.env.AGENT_OS_DESKTOP_MODE === '1' ? 'desktop' : 'local-browser',
        embeddedWalletReady: Boolean(st.initialized && !st.locked),
        passkeyBound: Boolean(st.passkeyBound),
        walletConnectPaired: wcBridge.isPaired(),
      }),
    };
  };
  const networkTransport =
    deps.networkTransport ?? createConcordiumNetworkTransport({ ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}) });

  if (path === '/api/wallet/status' && method === 'GET') {
    const signer = resolveSignerForStatus();
    sendJson(
      res,
      {
        ok: true,
        wallet: vault.getStatus(),
        presets: AGENT_MANDATE_PRESETS,
        lockPresets: AGENT_WALLET_LOCK_PRESETS,
        linkedWallets: linkedWallets.listWallets(getPrimaryOwnerDid()),
        signerPreference: signer.preference,
        resolvedSigner: signer.resolved,
        signerLabels: signer.labels,
        walletConnect: wcBridge.getStatus(),
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/wallet/walletconnect/status' && method === 'GET') {
    sendJson(res, { ok: true, walletConnect: wcBridge.getStatus() }, 200, req);
    return true;
  }

  if (path === '/api/wallet/linked-wallets' && method === 'GET') {
    const st = vault.getStatus();
    const primaryAcct = st.accounts.find((a) => a.address === st.activeAccountAddress) ?? st.accounts[0] ?? null;
    const ownerDid = getPrimaryOwnerDid();
    sendJson(
      res,
      {
        ok: true,
        ownerDid,
        primaryConcordium: primaryAcct
          ? {
              family: 'concordium',
              chain: st.network === 'testnet' ? 'ccd:testnet' : 'ccd:mainnet',
              address: primaryAcct.address,
              did: primaryAcct.did,
              label: primaryAcct.label || 'Primary Concordium Account',
              assetSymbol: 'CCD',
              decimals: 6,
            }
          : null,
        wallets: linkedWallets.listWallets(ownerDid),
        lockPresets: AGENT_WALLET_LOCK_PRESETS,
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/wallet/cwp/providers' && method === 'GET') {
    const discovered = await discoverCwpProviders({
      ...(deps.cwpSearchDirs ? { searchDirs: deps.cwpSearchDirs } : {}),
    });
    sendJson(
      res,
      {
        ok: true,
        discovered,
        linked: wcBridge.listLinkedCwpProviders(),
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/wallet/agents/sessions' && method === 'GET') {
    const agentDid = ctx.url.searchParams.get('agentDid') || undefined;
    const activeOnly = ctx.url.searchParams.get('activeOnly') === '1';
    sendJson(
      res,
      {
        ok: true,
        sessions: lockManager.store.listSessions({ agentDid, activeOnly }),
        pendingApprovals: lockManager.listPendingApprovals(ctx.url.searchParams.get('includeResolved') === '1'),
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/wallet/agents/approvals' && method === 'GET') {
    sendJson(
      res,
      {
        ok: true,
        approvals: lockManager.listPendingApprovals(ctx.url.searchParams.get('includeResolved') === '1'),
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/wallet/signer-preference' && method === 'GET') {
    const signer = resolveSignerForStatus();
    sendJson(res, { ok: true, ...signer }, 200, req);
    return true;
  }

  if (path === '/api/wallet/presets' && method === 'GET') {
    sendJson(res, { ok: true, presets: AGENT_MANDATE_PRESETS }, 200, req);
    return true;
  }

  if (path === '/api/wallet/balances' && method === 'GET') {
    const status = vault.getStatus();
    const netParam = ctx.url.searchParams.get('network');
    const network: ConcordiumNetwork = netParam === 'testnet' ? 'testnet' : (netParam === 'mainnet' ? 'mainnet' : status.network);
    const address = String(ctx.url.searchParams.get('address') || status.activeAccountAddress || status.accounts[0]?.address || '').trim();
    if (!address) {
      sendJson(res, { ok: false, error: 'No active Concordium account address available.' }, 400, req);
      return true;
    }
    try {
      const balance = await networkTransport.getAccountBalanceAndStatus(network, address);
      sendJson(res, { ok: true, balance }, 200, req);
    } catch (err) {
      sendJson(res, { ok: false, error: err instanceof Error ? err.message : 'Failed to fetch account balance' }, 502, req);
    }
    return true;
  }

  if (path === '/api/wallet/identity-providers' && method === 'GET') {
    const netParam = ctx.url.searchParams.get('network');
    const network: ConcordiumNetwork = netParam === 'testnet' ? 'testnet' : (netParam === 'mainnet' ? 'mainnet' : vault.getStatus().network);
    try {
      const providers = await listIdentityProviders(network, {
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
      });
      sendJson(
        res,
        {
          ok: true,
          network,
          providers: providers.map((p) => ({
            ipIdentity: p.ipInfo.ipIdentity,
            name: p.ipInfo.ipDescription?.name || `Provider #${p.ipInfo.ipIdentity}`,
            description: p.ipInfo.ipDescription?.description || '',
            url: p.ipInfo.ipDescription?.url || '',
            issuanceStart: p.metadata.issuanceStart,
            recoveryStart: p.metadata.recoveryStart || null,
            provider: p,
          })),
        },
        200,
        req,
      );
    } catch (err) {
      sendJson(res, { ok: false, error: err instanceof Error ? err.message : 'Failed to list identity providers' }, 502, req);
    }
    return true;
  }

  if (!isAllowedLocalMutation(req)) {
    sendJson(res, { ok: false, error: 'Forbidden origin for local wallet operation.' }, 403, req);
    return true;
  }

  // Phase 14 (AO-14E): Fail-closed VOICE_CANNOT_SIGN guard on all signing, minting, deploy, faucet & passkey routes.
  const isVoiceRestrictedWalletPath =
    method === 'POST' &&
    (path.startsWith('/api/wallet/sign/') ||
      path.startsWith('/api/wallet/agents/mint') ||
      path.startsWith('/api/wallet/agents/lock') ||
      path.startsWith('/api/wallet/agents/spend') ||
      path.startsWith('/api/wallet/agents/approvals') ||
      path.startsWith('/api/wallet/agents/drain') ||
      path === '/api/wallet/account/deploy' ||
      path === '/api/wallet/faucet' ||
      path === '/api/wallet/export-backup' ||
      path.startsWith('/api/wallet/passkey/'));

  if (isVoiceRestrictedWalletPath) {
    const headerGuard = assertNotVoiceSigned({
      headers: req.headers,
      actionDescription: `wallet operation (${path})`,
    });
    if (!headerGuard.allowed) {
      sendJson(res, { ok: false, code: headerGuard.code, error: headerGuard.error }, headerGuard.status, req);
      return true;
    }
  }

  // The body stream can be read once: the operator gate below and the route handler share one parse.
  let parsedBodyOnce: Promise<any> | undefined;
  const parseBody = async (incomingReq: typeof req) => {
    if (incomingReq === req) {
      parsedBodyOnce ??= parseBodyUncached(incomingReq);
      return parsedBodyOnce;
    }
    return parseBodyUncached(incomingReq);
  };
  const parseBodyUncached = async (incomingReq: typeof req) => {
    const parsed = await rawParseBody(incomingReq);
    if (isVoiceRestrictedWalletPath) {
      const bodyGuard = assertNotVoiceSigned({
        body: parsed,
        headers: incomingReq.headers,
        actionDescription: `wallet operation (${path})`,
      });
      if (!bodyGuard.allowed) {
        const err = new Error(bodyGuard.error) as Error & { statusCode?: number; code?: string };
        err.statusCode = bodyGuard.status;
        err.code = bodyGuard.code;
        throw err;
      }
    }
    return parsed;
  };

  try {
    // Owner-consent gate (Sprint 37.4.0). Loopback access is not owner consent: any local process (an
    // agent included) can reach these routes. Everything that replaces, recovers, unlocks or exports the
    // vault, re-points where value goes or which signer is used, or grants an agent wallet authority needs
    // the paired human operator. Narrowing actions (lock, freeze, revoke, disconnect, remove a linked
    // wallet, drain to the owner) and read-only status stay open so a compromised session can always be
    // stopped. The body is parsed first so the voice guard keeps answering VOICE_CANNOT_SIGN.
    if (method === 'POST' && OPERATOR_GATED_WALLET_ROUTES.has(path)) {
      await parseBody(req);
      if (refuseWithoutOperator(ctx, deps.operator, OPERATOR_GATED_WALLET_ROUTES.get(path)!)) return true;
    }

    if (path === '/api/wallet/signer-preference' && method === 'POST') {
      const body = await parseBody(req);
      const pref = body.preference;
      if (!isSigningProviderPreference(pref)) {
        sendJson(res, { ok: false, error: 'Invalid signing provider preference.' }, 400, req);
        return true;
      }
      if (prefPath) {
        writeSignerPreferenceFile(prefPath, pref);
      } else {
        inMemorySignerPreferences.set(vault, pref);
      }
      const signer = resolveSignerForStatus();
      sendJson(res, { ok: true, ...signer }, 200, req);
      return true;
    }

    if (path === '/api/wallet/create' && method === 'POST') {
      const body = await parseBody(req);
      const passphrase = String(body.passphrase ?? '');
      const network: ConcordiumNetwork = body.network === 'testnet' ? 'testnet' : 'mainnet';
      const seedPhrase = typeof body.seedPhrase === 'string' && body.seedPhrase.trim() ? body.seedPhrase : undefined;
      const label = typeof body.label === 'string' ? body.label.trim().slice(0, 80) : undefined;
      const created = vault.create({ passphrase, network, seedPhrase, label });
      sendJson(res, { ok: true, wallet: created.status, recoverySeedPhraseOnce: created.recoverySeedPhraseOnce }, 200, req);
      return true;
    }

    if (path === '/api/wallet/import' && method === 'POST') {
      const body = await parseBody(req);
      const passphrase = String(body.passphrase ?? '');
      const backup = body.backup as any;
      const status = vault.importBackup({ backup, passphrase });
      sendJson(res, { ok: true, wallet: status }, 200, req);
      return true;
    }

    if (path === '/api/wallet/unlock' && method === 'POST') {
      const body = await parseBody(req);
      const passphrase = String(body.passphrase ?? '');
      const status = vault.unlock(passphrase);
      sendJson(res, { ok: true, wallet: status }, 200, req);
      return true;
    }

    if (path === '/api/wallet/keychain/export-key' && method === 'POST') {
      const isDesktopHeader = String(req.headers?.['x-agent-os-desktop'] ?? '') === '1';
      if (!isDesktopHeader && process.env.AGENT_OS_DESKTOP_MODE !== '1') {
        sendJson(res, { ok: false, error: 'OS Keychain sealing is strictly restricted to Desktop IPC.' }, 403, req);
        return true;
      }
      // The desktop header is forgeable by any local process: the unlock key leaves only to the
      // paired operator.
      if (refuseWithoutOperator(ctx, deps.operator, 'Exporting the wallet unlock key')) return true;
      const keyBuf = vault.getMasterKeyCopy();
      const unlockKeyHex = keyBuf.toString('hex');
      keyBuf.fill(0);
      sendJson(res, { ok: true, walletId: vault.getStatus().walletId, unlockKeyHex }, 200, req);
      return true;
    }

    if (path === '/api/wallet/unlock-with-key' && method === 'POST') {
      const body = await parseBody(req);
      const unlockKeyHex = String(body.unlockKeyHex ?? '').trim();
      if (!/^[a-fA-F0-9]{64}$/.test(unlockKeyHex)) {
        sendJson(res, { ok: false, error: 'Valid 256-bit hex unlock key is required.' }, 400, req);
        return true;
      }
      const keyBuf = Buffer.from(unlockKeyHex, 'hex');
      try {
        const status = vault.unlockWithMasterKey(keyBuf);
        sendJson(res, { ok: true, wallet: status }, 200, req);
      } finally {
        keyBuf.fill(0);
      }
      return true;
    }

    if (path === '/api/wallet/accounts/derive' && method === 'POST') {
      const body = await parseBody(req);
      const account = vault.deriveAdditionalAccount({
        label: typeof body.label === 'string' ? body.label : undefined,
      });
      sendJson(res, { ok: true, account, wallet: vault.getStatus() }, 200, req);
      return true;
    }

    if (path === '/api/wallet/accounts/select' && method === 'POST') {
      const body = await parseBody(req);
      const address = String(body.address ?? '').trim();
      const status = vault.setActiveAccount(address);
      sendJson(res, { ok: true, wallet: status }, 200, req);
      return true;
    }

    if (path === '/api/wallet/walletconnect/pair' && method === 'POST') {
      const body = await parseBody(req);
      const network: ConcordiumNetwork =
        body.network === 'testnet' ? 'testnet' : (body.network === 'mainnet' ? 'mainnet' : vault.getStatus().network);
      const proposal = wcBridge.createPairingProposal(network);
      sendJson(res, { ok: true, proposal, walletConnect: wcBridge.getStatus() }, 200, req);
      return true;
    }

    if (path === '/api/wallet/walletconnect/connect' && method === 'POST') {
      const body = await parseBody(req);
      const session = wcBridge.approvePairingSession({
        topic: typeof body.topic === 'string' ? body.topic : undefined,
        accountAddress: String(body.accountAddress ?? ''),
        network: body.network === 'testnet' ? 'testnet' : (body.network === 'mainnet' ? 'mainnet' : undefined),
        peerName: typeof body.peerName === 'string' ? body.peerName : undefined,
      });
      const signer = resolveSignerForStatus();
      sendJson(res, { ok: true, session, walletConnect: wcBridge.getStatus(), resolvedSigner: signer.resolved }, 200, req);
      return true;
    }

    if (path === '/api/wallet/walletconnect/disconnect' && method === 'POST') {
      const wc = wcBridge.disconnect();
      const signer = resolveSignerForStatus();
      sendJson(res, { ok: true, walletConnect: wc, resolvedSigner: signer.resolved }, 200, req);
      return true;
    }

    if (path === '/api/wallet/lock' && method === 'POST') {
      const status = vault.lock();
      sendJson(res, { ok: true, wallet: status }, 200, req);
      return true;
    }

    if (path === '/api/wallet/network' && method === 'POST') {
      const body = await parseBody(req);
      const network: ConcordiumNetwork = body.network === 'testnet' ? 'testnet' : 'mainnet';
      const status = vault.setNetwork(network);
      sendJson(res, { ok: true, wallet: status }, 200, req);
      return true;
    }

    if (path === '/api/wallet/export-backup' && method === 'POST') {
      const backup = vault.exportBackup();
      sendJson(res, { ok: true, backup }, 200, req);
      return true;
    }

    if (path === '/api/wallet/sign/prepare' && method === 'POST') {
      const body = await parseBody(req);
      // The confirmation token minted here IS the human's consent for every vault signature (messages,
      // decision receipts, agent mints, spend-ticket approvals): only the paired operator gets one.
      if (refuseWithoutOperator(ctx, deps.operator, 'Preparing a wallet signature')) return true;
      const actionRaw = String(body.action ?? 'sign_message');
      const action =
        actionRaw === 'decision_receipt' || actionRaw === 'account_transaction' || actionRaw === 'agent_mint'
          ? actionRaw
          : 'sign_message';
      const summary = String(body.summary ?? '').trim();
      if (!summary) {
        sendJson(res, { ok: false, error: 'A human-readable summary is required before signing.' }, 400, req);
        return true;
      }
      const challenge = vault.requestSigningConfirmation({
        action,
        summary: summary.slice(0, 500),
        termsDigest: typeof body.termsDigest === 'string' ? body.termsDigest : undefined,
        accountAddress: typeof body.accountAddress === 'string' ? body.accountAddress : undefined,
      });
      sendJson(res, { ok: true, challenge }, 200, req);
      return true;
    }

    if (path === '/api/wallet/sign/message' && method === 'POST') {
      const body = await parseBody(req);
      const message = String(body.message ?? '');
      const confirmationToken = String(body.confirmationToken ?? '');
      const accountAddress = typeof body.accountAddress === 'string' ? body.accountAddress : undefined;
      if (!message) {
        sendJson(res, { ok: false, error: 'message is required.' }, 400, req);
        return true;
      }
      const signed = await vault.signMessage({ message, accountAddress, confirmationToken });
      sendJson(res, { ok: true, ...signed }, 200, req);
      return true;
    }

    if (path === '/api/wallet/sign/decision-receipt' && method === 'POST') {
      const body = await parseBody(req);
      const payload = body.payload as DecisionReceiptPayload;
      const confirmationToken = String(body.confirmationToken ?? '');
      const accountAddress = typeof body.accountAddress === 'string' ? body.accountAddress : undefined;
      if (!payload || !payload.request_id || !payload.terms_digest) {
        sendJson(res, { ok: false, error: 'Valid DecisionReceiptPayload is required.' }, 400, req);
        return true;
      }
      const signed = await vault.signDecisionReceipt({ payload, accountAddress, confirmationToken });
      sendJson(res, { ok: true, ...signed }, 200, req);
      return true;
    }

    if (path === '/api/wallet/faucet' && method === 'POST') {
      const body = await parseBody(req);
      const status = vault.getStatus();
      const network: ConcordiumNetwork =
        body.network === 'testnet' ? 'testnet' : (body.network === 'mainnet' ? 'mainnet' : status.network);
      const address = String(body.address || status.activeAccountAddress || status.accounts[0]?.address || '').trim();
      const faucet = await networkTransport.requestTestnetFaucetDrop(network, address);
      sendJson(res, { ok: true, faucet }, 200, req);
      return true;
    }

    if (path === '/api/wallet/identity/start' && method === 'POST') {
      const body = await parseBody(req);
      const provider = body.provider as IdentityProviderEntry;
      if (!provider?.ipInfo || !provider?.metadata?.issuanceStart) {
        sendJson(res, { ok: false, error: 'Valid Identity Provider entry is required.' }, 400, req);
        return true;
      }
      const network: ConcordiumNetwork | undefined =
        body.network === 'testnet' ? 'testnet' : body.network === 'mainnet' ? 'mainnet' : undefined;
      const targetNet = network ?? vault.getStatus().network;
      let globalContext = body.globalContext as any;
      if (!globalContext && !deps.buildIdentityRequest) {
        globalContext = await networkTransport.getGlobalContext(targetNet);
      }
      const session = startIdentityIssuance(vault, {
        provider,
        network,
        identityIndex: typeof body.identityIndex === 'number' ? body.identityIndex : 0,
        redirectUri: typeof body.redirectUri === 'string' && body.redirectUri.trim() ? body.redirectUri.trim() : undefined,
        globalContext,
        ...(deps.buildIdentityRequest ? { buildIdentityRequest: deps.buildIdentityRequest } : {}),
      });
      sendJson(res, { ok: true, session, wallet: vault.getStatus() }, 200, req);
      return true;
    }

    if (path === '/api/wallet/identity/complete' && method === 'POST') {
      const body = await parseBody(req);
      const callbackOrCodeUri = String(body.callbackOrCodeUri ?? body.codeUri ?? '').trim();
      const ipIdentity = Number(body.ipIdentity ?? 0);
      const identityIndex = Number(body.identityIndex ?? 0);
      const network: ConcordiumNetwork | undefined =
        body.network === 'testnet' ? 'testnet' : body.network === 'mainnet' ? 'mainnet' : undefined;
      const result = await completeIdentityIssuance(vault, {
        callbackOrCodeUri,
        ipIdentity,
        ipName: typeof body.ipName === 'string' ? body.ipName : undefined,
        identityIndex,
        network,
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
      });
      sendJson(res, { ok: true, result, wallet: vault.getStatus() }, 200, req);
      return true;
    }

    if (path === '/api/wallet/account/deploy' && method === 'POST') {
      const body = await parseBody(req);
      const ipIdentity = Number(body.ipIdentity ?? 0);
      const identityIndex = Number(body.identityIndex ?? 0);
      const credNumber = Number(body.credNumber ?? 0);
      const network: ConcordiumNetwork | undefined =
        body.network === 'testnet' ? 'testnet' : body.network === 'mainnet' ? 'mainnet' : undefined;
      const submitFn =
        deps.submitCredentialDeployment ??
        ((payload: any) => networkTransport.submitCredentialDeployment(payload.network, payload));
      const deployed = await deployConcordiumAccount(vault, {
        ipIdentity,
        identityIndex,
        credNumber,
        network,
        revealedAttributes: Array.isArray(body.revealedAttributes) ? (body.revealedAttributes as any) : [],
        provider: body.provider as any,
        globalContext: body.globalContext as any,
        label: typeof body.label === 'string' ? body.label : undefined,
        submitCredentialDeployment: submitFn,
      });
      sendJson(res, { ok: true, deployed, wallet: vault.getStatus() }, 200, req);
      return true;
    }

    if (path === '/api/wallet/recover' && method === 'POST') {
      const body = await parseBody(req);
      const providers = Array.isArray(body.providers) ? (body.providers as IdentityProviderEntry[]) : [];
      const network: ConcordiumNetwork | undefined =
        body.network === 'testnet' ? 'testnet' : body.network === 'mainnet' ? 'mainnet' : undefined;
      const recovered = await recoverIdentitiesAndAccounts(vault, {
        providers,
        network,
        globalContext: body.globalContext as any,
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
        ...(deps.buildRecoveryRequest ? { buildRecoveryRequest: deps.buildRecoveryRequest } : {}),
      });
      sendJson(res, { ok: true, recovered, wallet: vault.getStatus() }, 200, req);
      return true;
    }

    if (path === '/api/wallet/passkey/bind' && method === 'POST') {
      const body = await parseBody(req);
      const bound = await bindPasskeyToConcordiumAccount(vault, {
        credentialId: String(body.credentialId ?? ''),
        publicKeyJwk: (body.publicKeyJwk ?? {}) as Record<string, unknown>,
        prfOutput: typeof body.prfOutputHex === 'string' && body.prfOutputHex ? body.prfOutputHex : undefined,
        accountAddress: typeof body.accountAddress === 'string' ? body.accountAddress : undefined,
      });
      sendJson(res, { ok: true, bound, wallet: vault.getStatus() }, 200, req);
      return true;
    }

    if (path === '/api/wallet/passkey/export-recovery' && method === 'POST') {
      const envelope = exportPasskeyRecoveryEnvelope(vault);
      sendJson(res, { ok: true, recoveryEnvelope: envelope }, 200, req);
      return true;
    }

    if (path === '/api/wallet/passkey/recover' && method === 'POST') {
      const body = await parseBody(req);
      const recovered = recoverVaultWithPasskey({
        recoveryEnvelope: body.recoveryEnvelope as any,
        prfOutput: typeof body.prfOutputHex === 'string' && body.prfOutputHex ? body.prfOutputHex : undefined,
        passphraseFallback: typeof body.passphrase === 'string' && body.passphrase ? body.passphrase : undefined,
        vaultPath: deps.getVaultPath?.(),
      });
      deps.setVault?.(recovered.vault);
      sendJson(
        res,
        {
          ok: true,
          recoveredVia: recovered.recoveredVia,
          credentialId: recovered.credentialId,
          wallet: recovered.status,
        },
        200,
        req,
      );
      return true;
    }

    if (path === '/api/wallet/passkey/rotate' && method === 'POST') {
      const body = await parseBody(req);
      const previousIds = Array.isArray(body.previousCredentialIds)
        ? body.previousCredentialIds.map(String)
        : (vault.getStatus().passkeyCredentialId ? [vault.getStatus().passkeyCredentialId!] : []);
      const rotated = await rotatePasskeyAfterSeedRecovery(vault, {
        previousCredentialIds: previousIds,
        newCredentialId: String(body.newCredentialId ?? ''),
        newPublicKeyJwk: (body.newPublicKeyJwk ?? {}) as Record<string, unknown>,
        newPrfOutput: typeof body.newPrfOutputHex === 'string' && body.newPrfOutputHex ? body.newPrfOutputHex : undefined,
        revokeLostCredentials: deps.revokeLostCredentials,
      });
      sendJson(res, { ok: true, rotated, wallet: vault.getStatus() }, 200, req);
      return true;
    }

    if (path === '/api/wallet/agents/mint-batch' && method === 'POST') {
      const body = await parseBody(req);
      const agents = Array.isArray(body.agents) ? (body.agents as AgentMintCandidate[]) : [];
      const mandatePreset = (typeof body.mandatePreset === 'string' ? body.mandatePreset : 'workspace-builder') as AgentMandatePresetId;
      const spendingCapUsd = typeof body.spendingCapUsd === 'number' ? body.spendingCapUsd : undefined;
      const confirmationToken = String(body.confirmationToken ?? '');
      const sponsorSubmitFn =
        deps.submitSponsoredMint ??
        (process.env.AGENT_OS_REGISTRY_SPONSOR_URL || process.env.AGENT_OS_AGENT_REGISTRY_MCP_URL
          ? createSponsoredAgentMintTransport({ ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}) })
          : undefined);
      const result = await mintAgentIdsWithEmbeddedWallet(vault, {
        agents,
        mandatePreset,
        spendingCapUsd,
        confirmationToken,
        accountAddress: typeof body.accountAddress === 'string' ? body.accountAddress : undefined,
        ...(sponsorSubmitFn ? { submitSponsoredMint: sponsorSubmitFn } : {}),
      });
      sendJson(res, { ...result, wallet: vault.getStatus() }, 200, req);
      return true;
    }

    if (path === '/api/wallet/cwp/link' && method === 'POST') {
      const body = await parseBody(req);
      const shortName = String(body.shortName ?? '').trim();
      if (!shortName) {
        sendJson(res, { ok: false, error: 'shortName is required to link a CAIP-397 provider.' }, 400, req);
        return true;
      }
      const discovered = await discoverCwpProviders({
        ...(deps.cwpSearchDirs ? { searchDirs: deps.cwpSearchDirs } : {}),
      });
      const provider = discovered.find((p) => p.shortName === shortName && p.info);
      if (!provider) {
        sendJson(res, { ok: false, error: `CAIP-397 provider "wallet-${shortName}" not found on PATH.` }, 404, req);
        return true;
      }
      let accounts: CwpAccountEntry[] = Array.isArray(body.accounts) ? (body.accounts as CwpAccountEntry[]) : [];
      if (accounts.length === 0) {
        const resAcc = await executeCwpOperation<{ accounts?: CwpAccountEntry[] }>(provider.path, 'accounts');
        accounts = Array.isArray(resAcc.accounts) ? resAcc.accounts : [];
      }
      const linked = wcBridge.linkCwpProvider(provider, accounts);
      sendJson(res, { ok: true, linked, walletConnect: wcBridge.getStatus() }, 200, req);
      return true;
    }

    if (path === '/api/wallet/linked-wallets/add' && method === 'POST') {
      const body = await parseBody(req);
      const ownerDid = typeof body.ownerDid === 'string' && body.ownerDid.trim() ? body.ownerDid.trim() : getPrimaryOwnerDid();
      const added = linkedWallets.addWallet({
        ownerDid,
        chain: String(body.chain ?? ''),
        address: String(body.address ?? ''),
        label: typeof body.label === 'string' ? body.label : undefined,
        connector: (typeof body.connector === 'string' ? body.connector : 'browser-injected') as WalletConnectorKind,
        assetSymbol: typeof body.assetSymbol === 'string' ? body.assetSymbol : undefined,
        decimals: typeof body.decimals === 'number' ? body.decimals : undefined,
        ownershipProof:
          body.ownershipProof && typeof (body.ownershipProof as any).signature === 'string'
            ? {
                message: String((body.ownershipProof as any).message ?? ''),
                signature: String((body.ownershipProof as any).signature ?? ''),
              }
            : undefined,
      });
      sendJson(
        res,
        { ok: true, wallet: added, wallets: linkedWallets.listWallets(ownerDid) },
        200,
        req,
      );
      return true;
    }

    if (path === '/api/wallet/linked-wallets/remove' && method === 'POST') {
      const body = await parseBody(req);
      const id = String(body.id ?? '').trim();
      if (!id) {
        sendJson(res, { ok: false, error: 'Linked wallet id is required.' }, 400, req);
        return true;
      }
      const removed = linkedWallets.removeWallet(id);
      sendJson(
        res,
        { ok: true, removed, wallets: linkedWallets.listWallets(getPrimaryOwnerDid()) },
        200,
        req,
      );
      return true;
    }

    if (path === '/api/wallet/agents/lock' && method === 'POST') {
      const body = await parseBody(req);
      const agent = body.agent as AgentMintCandidate;
      if (!agent?.slug) {
        sendJson(res, { ok: false, error: 'agent.slug is required.' }, 400, req);
        return true;
      }
      const sponsorSubmitFn =
        deps.submitSponsoredMint ??
        (process.env.AGENT_OS_REGISTRY_SPONSOR_URL || process.env.AGENT_OS_AGENT_REGISTRY_MCP_URL
          ? createSponsoredAgentMintTransport({ ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}) })
          : undefined);
      const locked = await lockManager.lockAgentWallet(vault, {
        agent,
        mandatePreset: (typeof body.mandatePreset === 'string' ? body.mandatePreset : 'commerce-capped') as AgentMandatePresetId,
        chain: typeof body.chain === 'string' ? body.chain : undefined,
        boundWalletAccount: typeof body.boundWalletAccount === 'string' ? body.boundWalletAccount : undefined,
        boundWallets: Array.isArray(body.boundWallets) ? (body.boundWallets as BoundAgentWalletRail[]) : undefined,
        provider: typeof body.provider === 'string' ? body.provider : undefined,
        assetSymbol: typeof body.assetSymbol === 'string' ? body.assetSymbol : undefined,
        decimals: typeof body.decimals === 'number' ? body.decimals : undefined,
        ...(body.maxPerPaymentRaw !== undefined ? { maxPerPaymentRaw: String(body.maxPerPaymentRaw) } : {}),
        ...(body.maxPerDayRaw !== undefined ? { maxPerDayRaw: String(body.maxPerDayRaw) } : {}),
        ...(body.autoApproveMaxRaw !== undefined ? { autoApproveMaxRaw: String(body.autoApproveMaxRaw) } : {}),
        ...(body.maxPerPaymentHuman !== undefined ? { maxPerPaymentHuman: String(body.maxPerPaymentHuman) } : {}),
        ...(body.maxPerDayHuman !== undefined ? { maxPerDayHuman: String(body.maxPerDayHuman) } : {}),
        ...(body.autoApproveMaxHuman !== undefined ? { autoApproveMaxHuman: String(body.autoApproveMaxHuman) } : {}),
        allowedRecipients: Array.isArray(body.allowedRecipients) ? body.allowedRecipients.map(String) : undefined,
        allowAnyRecipient: typeof body.allowAnyRecipient === 'boolean' ? body.allowAnyRecipient : undefined,
        maxCalls: typeof body.maxCalls === 'number' ? body.maxCalls : undefined,
        ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
        concordiumBindingTokenId: typeof body.concordiumBindingTokenId === 'string' ? body.concordiumBindingTokenId : undefined,
        confirmationToken: String(body.confirmationToken ?? ''),
        ownerAccountAddress: typeof body.ownerAccountAddress === 'string' ? body.ownerAccountAddress : undefined,
        ...(sponsorSubmitFn ? { submitSponsoredMint: sponsorSubmitFn } : {}),
      });
      sendJson(res, { ...locked, wallet: vault.getStatus() }, 200, req);
      return true;
    }

    if (path === '/api/wallet/agents/spend' && method === 'POST') {
      const body = await parseBody(req);
      const rawAmt = body.amountRaw !== undefined && body.amountRaw !== null ? String(body.amountRaw).trim() : '';
      if (!/^\d+$/.test(rawAmt)) {
        sendJson(res, { ok: false, code: 'AMOUNT_REQUIRED', error: 'Explicit non-negative integer amountRaw is required (never defaulted to 0).' }, 400, req);
        return true;
      }
      const result = await lockManager.proposeAgentSpend({
        sessionId: String(body.sessionId ?? ''),
        callerAgentDid: String(body.callerAgentDid ?? ''),
        operation: typeof body.operation === 'string' ? body.operation : 'send-transaction',
        amountRaw: rawAmt,
        recipient: typeof body.recipient === 'string' ? body.recipient : undefined,
        summary: String(body.summary ?? ''),
        vault,
      });
      const status = result.status === 'denied' ? 403 : result.status === 'approval_required' ? 202 : 200;
      sendJson(res, { ok: result.status !== 'denied', ...result }, status, req);
      return true;
    }

    if (path === '/api/wallet/agents/approvals/resolve' && method === 'POST') {
      const body = await parseBody(req);
      if (body.decision !== 'approve' && body.decision !== 'reject') {
        sendJson(res, { ok: false, code: 'INVALID_DECISION', error: 'Explicit decision ("approve" or "reject") is required.' }, 400, req);
        return true;
      }
      // Approving an agent's spend ticket is the owner's call (rejecting is narrowing and stays open).
      if (body.decision === 'approve' && refuseWithoutOperator(ctx, deps.operator, 'Approving an agent spend ticket')) return true;
      const confirmationToken = typeof body.confirmationToken === 'string' ? body.confirmationToken.trim() : '';
      if (body.decision === 'approve' && !confirmationToken) {
        sendJson(res, { ok: false, code: 'CONFIRMATION_TOKEN_REQUIRED', error: 'Explicit human-issued confirmationToken is required to approve a spend ticket.' }, 400, req);
        return true;
      }
      const resolved = await lockManager.resolveSpendApproval({
        approvalId: String(body.approvalId ?? ''),
        decision: body.decision,
        confirmationToken: confirmationToken || undefined,
        vault,
      });
      sendJson(res, resolved, resolved.ok ? 200 : 400, req);
      return true;
    }

    if (path === '/api/wallet/agents/freeze' && method === 'POST') {
      const body = await parseBody(req);
      const sessionId = String(body.sessionId ?? '');
      // Freezing narrows and stays open; lifting a freeze restores an agent's spending authority and
      // is owner consent.
      if (body.unfreeze && refuseWithoutOperator(ctx, deps.operator, 'Unfreezing an agent wallet session')) return true;
      const session = body.unfreeze
        ? lockManager.store.unfreezeSession(sessionId)
        : lockManager.store.freezeSession(sessionId, typeof body.reason === 'string' ? body.reason : undefined);
      sendJson(res, { ok: true, session }, 200, req);
      return true;
    }

    if (path === '/api/wallet/agents/revoke' && method === 'POST') {
      const body = await parseBody(req);
      const session = lockManager.store.revokeSession(
        String(body.sessionId ?? ''),
        typeof body.reason === 'string' ? body.reason : undefined,
      );
      sendJson(res, { ok: true, session }, 200, req);
      return true;
    }

    if (path === '/api/wallet/agents/drain' && method === 'POST') {
      const body = await parseBody(req);
      // Draining to the session owner's own address is a narrowing action; any other destination
      // re-points funds and needs the paired operator.
      const requestedDestination = typeof body.destinationAddress === 'string' ? body.destinationAddress.trim() : '';
      if (requestedDestination) {
        const owner = lockManager.store.getSession?.(String(body.sessionId ?? ''))?.ownerAddress;
        if (requestedDestination !== owner
          && refuseWithoutOperator(ctx, deps.operator, 'Draining an agent wallet to a destination other than its owner')) return true;
      }
      const drained = lockManager.store.drainAndRevokeSession(
        String(body.sessionId ?? ''),
        typeof body.destinationAddress === 'string' ? body.destinationAddress : undefined,
      );
      sendJson(res, { ok: true, ...drained }, 200, req);
      return true;
    }

    return false;
  } catch (err: any) {
    const statusCode = typeof err?.statusCode === 'number' ? err.statusCode : 400;
    sendJson(
      res,
      {
        ok: false,
        ...(err?.code ? { code: err.code } : {}),
        error: err instanceof Error ? err.message : 'Local wallet error',
      },
      statusCode,
      req,
    );
    return true;
  }
}
