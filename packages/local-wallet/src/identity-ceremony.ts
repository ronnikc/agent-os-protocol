// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Zero-Chrome Concordium Human Identity Issuance, On-Chain Account Creation &
 * 24-Word Identity/Account Recovery (`@agent-os-protocol/local-wallet`, Sprint 12.1.0 / AO-12B).
 *
 * - Defaults to Concordium Mainnet with 1-click Testnet Free Sandbox toggle.
 * - Defaults to `revealedAttributes: []` (zero public PII on-chain).
 * - Never exposes raw `identityObject` or private keys in public responses.
 */

import { randomUUID } from 'node:crypto';
import {
  createCredentialPayloadNoSeed,
  createIdentityRecoveryRequestWithKeys,
  createIdentityRequestWithKeys,
  getAccountAddress,
  signCredentialTransaction,
  TransactionExpiry,
  type ArInfo,
  type AttributeKey,
  type CryptographicParameters,
  type IdentityObjectV1,
  type IdObjectRequestV1,
  type IdRecoveryRequest,
  type IpInfo,
  type Versioned,
} from '@concordium/web-sdk';
import {
  derivePreviewAccountAddress,
  type ConcordiumNetwork,
  type LocalConcordiumVault,
  type StoredAccountRecord,
} from './vault.js';

export const WALLET_PROXY_BASE_URLS: Record<ConcordiumNetwork, string> = {
  mainnet: 'https://wallet-proxy.mainnet.concordium.software',
  testnet: 'https://wallet-proxy.testnet.concordium.com',
};

export const DEFAULT_IDENTITY_CALLBACK_URL = 'https://agentosprotocol.com/wallet-callback';

export interface IdentityProviderEntry {
  ipInfo: IpInfo;
  arsInfos: Record<string, ArInfo>;
  metadata: {
    issuanceStart: string;
    recoveryStart?: string;
    icon?: string;
    support?: string;
  };
}

export interface IdentityIssuanceSession {
  sessionId: string;
  network: ConcordiumNetwork;
  ipIdentity: number;
  ipName: string;
  identityIndex: number;
  issuanceUrl: string;
  redirectUri: string;
  createdAt: string;
}

export interface CompleteIdentityResult {
  status: 'confirmed' | 'pending';
  network: ConcordiumNetwork;
  ipIdentity: number;
  identityIndex: number;
  retryAfterMs?: number;
}

export interface DeployAccountResult {
  ok: boolean;
  network: ConcordiumNetwork;
  address: string;
  did: string;
  txHash: string;
  revealedAttributes: AttributeKey[];
  account: StoredAccountRecord;
}

export interface RecoverAccountsResult {
  network: ConcordiumNetwork;
  recoveredIdentities: number;
  recoveredAccounts: StoredAccountRecord[];
}

function isSafeHttpsOrLoopbackUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') {
      const host = u.hostname.toLowerCase();
      if (host === '169.254.169.254' || host.endsWith('.internal')) return false;
      return true;
    }
    if (u.protocol === 'http:') {
      const host = u.hostname.toLowerCase();
      return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Safely parses `code_uri` from:
 * - Static fragment relay URL: `https://agentosprotocol.com/wallet-callback#code_uri=https://...`
 * - Tauri deep link: `agent-os://identity-callback?code_uri=https://...`
 * - Direct pasted HTTPS `code_uri` URL
 */
export function parseIdentityCallbackUrl(rawInput: string): { ok: true; codeUri: string } | { ok: false; error: string } {
  const raw = String(rawInput || '').trim();
  if (!raw) return { ok: false, error: 'Identity callback URL or code_uri is empty.' };

  let candidate = '';
  if (raw.startsWith('agent-os://identity-callback')) {
    const qIdx = raw.indexOf('?');
    if (qIdx !== -1) {
      const params = new URLSearchParams(raw.slice(qIdx + 1));
      candidate = params.get('code_uri') || '';
    }
  } else if (raw.includes('#')) {
    const hash = raw.slice(raw.indexOf('#') + 1);
    const params = new URLSearchParams(hash);
    candidate = params.get('code_uri') || '';
    if (!candidate && raw.includes('?')) {
      const q = raw.slice(raw.indexOf('?') + 1, raw.indexOf('#'));
      candidate = new URLSearchParams(q).get('code_uri') || '';
    }
  } else if (raw.includes('code_uri=')) {
    const qIdx = raw.indexOf('?');
    const params = new URLSearchParams(qIdx !== -1 ? raw.slice(qIdx + 1) : raw);
    candidate = params.get('code_uri') || '';
  } else {
    candidate = raw;
  }

  if (!candidate || !isSafeHttpsOrLoopbackUrl(candidate)) {
    return { ok: false, error: 'Invalid or unsafe identity provider code_uri (must be HTTPS or loopback).' };
  }
  return { ok: true, codeUri: candidate };
}

/**
 * Fetch available Concordium Identity Providers from `wallet-proxy` `/v1/ip_info`.
 */
export async function listIdentityProviders(
  network: ConcordiumNetwork = 'mainnet',
  opts: { walletProxyBaseUrl?: string; fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Promise<IdentityProviderEntry[]> {
  const base = (opts.walletProxyBaseUrl || WALLET_PROXY_BASE_URLS[network]).replace(/\/+$/, '');
  if (!isSafeHttpsOrLoopbackUrl(base)) {
    throw new Error(`Unsafe wallet-proxy base URL rejected: ${base}`);
  }
  const fetchFn = opts.fetchFn ?? fetch;
  const res = await fetchFn(`${base}/v1/ip_info`, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 8_000),
  });
  if (!res.ok) {
    throw new Error(`wallet-proxy /v1/ip_info returned HTTP ${res.status}`);
  }
  const list = (await res.json()) as IdentityProviderEntry[];
  if (!Array.isArray(list)) {
    throw new Error('wallet-proxy /v1/ip_info returned non-array payload');
  }
  return list.filter((entry) => entry?.ipInfo && entry?.metadata?.issuanceStart);
}

/**
 * Builds a Concordium V1 Identity Issuance Request locally from the unlocked HD wallet
 * and returns the Identity Provider redirect URL (zero Chrome extension required).
 */
export function startIdentityIssuance(
  vault: LocalConcordiumVault,
  params: {
    provider: IdentityProviderEntry;
    network?: ConcordiumNetwork;
    identityIndex?: number;
    globalContext?: CryptographicParameters;
    redirectUri?: string;
    /** Optional override for deterministic test fixtures when globalContext is synthetic. */
    buildIdentityRequest?: (input: {
      ipInfo: IpInfo;
      arsInfos: Record<string, ArInfo>;
      prfKeyHex: string;
      idCredSecHex: string;
      blindingRandomnessHex: string;
    }) => Versioned<IdObjectRequestV1> | Record<string, unknown>;
  },
): IdentityIssuanceSession {
  const { hdWallet, network } = vault.getUnlockedHdWallet(params.network);
  const ipIdentity = Number(params.provider.ipInfo.ipIdentity ?? 0);
  const ipName = params.provider.ipInfo.ipDescription?.name || `Identity Provider #${ipIdentity}`;
  const identityIndex = Math.max(0, Number(params.identityIndex ?? 0) || 0);
  const redirectUri = params.redirectUri || DEFAULT_IDENTITY_CALLBACK_URL;
  if (!isSafeHttpsOrLoopbackUrl(redirectUri)) {
    throw new Error(`Unsafe identity redirect_uri rejected: ${redirectUri}`);
  }
  if (!isSafeHttpsOrLoopbackUrl(params.provider.metadata.issuanceStart)) {
    throw new Error(`Unsafe Identity Provider issuanceStart URL rejected.`);
  }

  const prfKeyHex = hdWallet.getPrfKey(ipIdentity, identityIndex).toString('hex');
  const idCredSecHex = hdWallet.getIdCredSec(ipIdentity, identityIndex).toString('hex');
  const blindingRandomnessHex = hdWallet.getSignatureBlindingRandomness(ipIdentity, identityIndex).toString('hex');

  let idObjectRequest: unknown;
  if (params.buildIdentityRequest) {
    idObjectRequest = params.buildIdentityRequest({
      ipInfo: params.provider.ipInfo,
      arsInfos: params.provider.arsInfos,
      prfKeyHex,
      idCredSecHex,
      blindingRandomnessHex,
    });
  } else if (params.globalContext) {
    const arCount = Object.keys(params.provider.arsInfos || {}).length;
    idObjectRequest = createIdentityRequestWithKeys({
      ipInfo: params.provider.ipInfo,
      arsInfos: params.provider.arsInfos,
      arThreshold: Math.max(1, arCount - 1),
      globalContext: params.globalContext,
      prfKey: prfKeyHex,
      idCredSec: idCredSecHex,
      blindingRandomness: blindingRandomnessHex,
    });
  } else {
    throw new Error('CryptographicParameters (globalContext) or buildIdentityRequest hook is required.');
  }

  const issuanceUrlObj = new URL(params.provider.metadata.issuanceStart);
  issuanceUrlObj.searchParams.set('response_type', 'code');
  issuanceUrlObj.searchParams.set('redirect_uri', redirectUri);
  issuanceUrlObj.searchParams.set('scope', 'identity');
  issuanceUrlObj.searchParams.set('state', JSON.stringify({ idObjectRequest }));

  const now = new Date().toISOString();
  vault.recordIdentity({
    ipIdentity,
    ipName,
    identityIndex,
    network,
    status: 'pending',
    createdAt: now,
  });

  return {
    sessionId: `id_sess_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    network,
    ipIdentity,
    ipName,
    identityIndex,
    issuanceUrl: issuanceUrlObj.toString(),
    redirectUri,
    createdAt: now,
  };
}

/**
 * Polls the Identity Provider `code_uri` returned via callback and stores the signed
 * `identityObject` encrypted inside `LocalConcordiumVault` once issued.
 */
export async function completeIdentityIssuance(
  vault: LocalConcordiumVault,
  params: {
    callbackOrCodeUri: string;
    ipIdentity: number;
    ipName?: string;
    identityIndex?: number;
    network?: ConcordiumNetwork;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<CompleteIdentityResult> {
  const { network } = vault.getUnlockedHdWallet(params.network);
  const parsed = parseIdentityCallbackUrl(params.callbackOrCodeUri);
  if (!parsed.ok) throw new Error(parsed.error);

  const fetchFn = params.fetchFn ?? fetch;
  const res = await fetchFn(parsed.codeUri, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(params.timeoutMs ?? 8_000),
  });
  if (!res.ok) {
    throw new Error(`Identity Provider status check returned HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    status?: string;
    detail?: string;
    token?: { identityObject?: IdentityObjectV1; v?: number; value?: IdentityObjectV1 };
  };

  const identityIndex = Math.max(0, Number(params.identityIndex ?? 0) || 0);
  if (body.status === 'pending') {
    return {
      status: 'pending',
      network,
      ipIdentity: params.ipIdentity,
      identityIndex,
      retryAfterMs: 3_000,
    };
  }
  if (body.status === 'error') {
    throw new Error(body.detail || 'Identity Provider rejected the identity verification request.');
  }
  const identityObject = body.token?.identityObject ?? body.token?.value ?? body.token;
  if (!identityObject || typeof identityObject !== 'object') {
    throw new Error('Identity Provider response missing identityObject.');
  }

  vault.recordIdentity({
    ipIdentity: params.ipIdentity,
    ipName: params.ipName || `Identity Provider #${params.ipIdentity}`,
    identityIndex,
    network,
    status: 'confirmed',
    createdAt: new Date().toISOString(),
    identityObject,
  });

  return {
    status: 'confirmed',
    network,
    ipIdentity: params.ipIdentity,
    identityIndex,
  };
}

/**
 * Deploys a zero-PII on-chain Concordium account from a confirmed local identity object.
 */
export async function deployConcordiumAccount(
  vault: LocalConcordiumVault,
  params: {
    ipIdentity: number;
    identityIndex?: number;
    credNumber?: number;
    network?: ConcordiumNetwork;
    revealedAttributes?: AttributeKey[];
    provider?: IdentityProviderEntry;
    globalContext?: CryptographicParameters;
    label?: string;
    submitCredentialDeployment: (input: {
      network: ConcordiumNetwork;
      credentialDeployment?: unknown;
      signature?: string;
      publicKeyHex: string;
      revealedAttributes: AttributeKey[];
      credNumber: number;
    }) => Promise<{ txHash: string; accountAddress?: string }>;
  },
): Promise<DeployAccountResult> {
  const { hdWallet, network } = vault.getUnlockedHdWallet(params.network);
  const identityIndex = Math.max(0, Number(params.identityIndex ?? 0) || 0);
  const credNumber = Math.max(0, Number(params.credNumber ?? 0) || 0);
  const revealedAttributes: AttributeKey[] = params.revealedAttributes ?? [];

  const storedId = vault.getStoredIdentity(network, params.ipIdentity, identityIndex);
  if (!storedId || (storedId.status !== 'confirmed' && storedId.status !== 'recovered') || !storedId.identityObject) {
    throw new Error('Confirmed Human Identity is required before deploying a Concordium account.');
  }

  const signingKeyHex = hdWallet.getAccountSigningKey(params.ipIdentity, identityIndex, credNumber).toString('hex');
  const publicKeyHex = hdWallet.getAccountPublicKey(params.ipIdentity, identityIndex, credNumber).toString('hex');

  let credentialDeployment: unknown = undefined;
  let signature: string | undefined = undefined;
  let derivedAddress: string | undefined = undefined;

  if (params.provider && params.globalContext) {
    const expiry = TransactionExpiry.futureMinutes(30);
    const payload = createCredentialPayloadNoSeed(
      {
        ipInfo: params.provider.ipInfo,
        arsInfos: params.provider.arsInfos,
        globalContext: params.globalContext,
        idObject: storedId.identityObject as IdentityObjectV1,
        revealedAttributes,
        credNumber,
        idCredSec: hdWallet.getIdCredSec(params.ipIdentity, identityIndex).toString('hex'),
        prfKey: hdWallet.getPrfKey(params.ipIdentity, identityIndex).toString('hex'),
        sigRetrievelRandomness: hdWallet
          .getSignatureBlindingRandomness(params.ipIdentity, identityIndex)
          .toString('hex'),
        credentialPublicKeys: {
          threshold: 1,
          keys: { 0: { schemeId: 'Ed25519', verifyKey: publicKeyHex } },
        },
        attributeRandomness: {} as any,
      },
      expiry,
    );
    const details = { unsignedCdi: payload.unsignedCdi, expiry };
    signature = await signCredentialTransaction(details, signingKeyHex);
    derivedAddress = getAccountAddress(payload.unsignedCdi.credId).address;
    credentialDeployment = details;
  }

  const submitted = await params.submitCredentialDeployment({
    network,
    credentialDeployment,
    signature,
    publicKeyHex,
    revealedAttributes,
    credNumber,
  });

  const address = submitted.accountAddress || derivedAddress;
  if (!address) {
    throw new Error(
      'On-chain credential deployment did not return a confirmed Concordium account address (preview-address fallback is forbidden for confirmed accounts).',
    );
  }
  const account: StoredAccountRecord = {
    address,
    did: `did:ccd:${network}:${address}`,
    network,
    ipIdentity: params.ipIdentity,
    identityIndex,
    credNumber,
    publicKeyHex,
    status: 'confirmed',
    label: params.label || `Concordium Account #${credNumber + 1}`,
    createdAt: new Date().toISOString(),
  };
  vault.recordAccount(account, true);

  return {
    ok: true,
    network,
    address,
    did: account.did,
    txHash: submitted.txHash,
    revealedAttributes,
    account,
  };
}

/**
 * Recovers existing verified identities & on-chain accounts from a 24-word Concordium seed phrase
 * across Identity Providers (`createIdentityRecoveryRequestWithKeys` + account discovery).
 */
export async function recoverIdentitiesAndAccounts(
  vault: LocalConcordiumVault,
  params: {
    providers: IdentityProviderEntry[];
    network?: ConcordiumNetwork;
    maxIdentityIndex?: number;
    maxCredNumber?: number;
    globalContext?: CryptographicParameters;
    fetchFn?: typeof fetch;
    buildRecoveryRequest?: (input: {
      ipInfo: IpInfo;
      idCredSecHex: string;
      timestamp: number;
    }) => Versioned<IdRecoveryRequest> | Record<string, unknown>;
    lookupAccount?: (input: {
      network: ConcordiumNetwork;
      ipIdentity: number;
      identityIndex: number;
      credNumber: number;
      publicKeyHex: string;
    }) => Promise<{ exists: boolean; accountAddress?: string }>;
  },
): Promise<RecoverAccountsResult> {
  const { hdWallet, network } = vault.getUnlockedHdWallet(params.network);
  const maxId = Math.max(0, Math.min(5, params.maxIdentityIndex ?? 1));
  const maxCred = Math.max(0, Math.min(5, params.maxCredNumber ?? 1));
  const fetchFn = params.fetchFn ?? fetch;

  let recoveredIdentities = 0;
  const recoveredAccounts: StoredAccountRecord[] = [];

  for (const provider of params.providers) {
    const recoveryStart = provider.metadata.recoveryStart;
    if (!recoveryStart || !isSafeHttpsOrLoopbackUrl(recoveryStart)) continue;
    const ipIdentity = Number(provider.ipInfo.ipIdentity ?? 0);
    const ipName = provider.ipInfo.ipDescription?.name || `Identity Provider #${ipIdentity}`;

    for (let identityIndex = 0; identityIndex <= maxId; identityIndex++) {
      const idCredSecHex = hdWallet.getIdCredSec(ipIdentity, identityIndex).toString('hex');
      const timestamp = Math.floor(Date.now() / 1000);
      let idRecoveryRequest: unknown;
      if (params.buildRecoveryRequest) {
        idRecoveryRequest = params.buildRecoveryRequest({
          ipInfo: provider.ipInfo,
          idCredSecHex,
          timestamp,
        });
      } else if (params.globalContext) {
        idRecoveryRequest = createIdentityRecoveryRequestWithKeys({
          ipInfo: provider.ipInfo,
          globalContext: params.globalContext,
          timestamp,
          idCredSec: idCredSecHex,
        });
      } else {
        continue;
      }

      const url = new URL(recoveryStart);
      url.searchParams.set('state', JSON.stringify({ idRecoveryRequest }));
      const res = await fetchFn(url.toString(), {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(8_000),
      }).catch(() => null);
      if (!res || !res.ok) break;

      const body = (await res.json().catch(() => null)) as { value?: IdentityObjectV1; identityObject?: IdentityObjectV1 } | null;
      const identityObject = body?.identityObject ?? body?.value ?? body;
      if (!identityObject || typeof identityObject !== 'object') break;

      vault.recordIdentity({
        ipIdentity,
        ipName,
        identityIndex,
        network,
        status: 'recovered',
        createdAt: new Date().toISOString(),
        identityObject,
      });
      recoveredIdentities++;

      for (let credNumber = 0; credNumber <= maxCred; credNumber++) {
        const publicKeyHex = hdWallet.getAccountPublicKey(ipIdentity, identityIndex, credNumber).toString('hex');
        const found = params.lookupAccount
          ? await params.lookupAccount({ network, ipIdentity, identityIndex, credNumber, publicKeyHex })
          : { exists: credNumber === 0, accountAddress: derivePreviewAccountAddress(publicKeyHex, network) };
        if (!found.exists) break;
        const address = found.accountAddress || derivePreviewAccountAddress(publicKeyHex, network);
        const acct: StoredAccountRecord = {
          address,
          did: `did:ccd:${network}:${address}`,
          network,
          ipIdentity,
          identityIndex,
          credNumber,
          publicKeyHex,
          status: 'confirmed',
          label: `Recovered Account #${credNumber + 1}`,
          createdAt: new Date().toISOString(),
        };
        vault.recordAccount(acct, recoveredAccounts.length === 0);
        recoveredAccounts.push(acct);
      }
    }
  }

  return { network, recoveredIdentities, recoveredAccounts };
}
