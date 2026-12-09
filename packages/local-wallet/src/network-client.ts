// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live Concordium Mainnet/Testnet Network Transport & Gasless CIS-8004 Sponsor Client
 * (`@agent-os-protocol/local-wallet`, Sprint 13.0.0 / AO-13A).
 *
 * Wraps `@concordium/web-sdk` `ConcordiumGRPCWebClient` and official Concordium `wallet-proxy`
 * behind a clean, mockable `ConcordiumNetworkTransport` interface with fail-closed SSRF guards
 * and Mainnet faucet protection.
 */

import {
  AccountAddress,
  ConcordiumGRPCWebClient,
  TransactionHash,
  type AccountTransactionSignature,
  type CryptographicParameters,
} from '@concordium/web-sdk';
import type { ConcordiumNetwork } from './vault.js';
import { WALLET_PROXY_BASE_URLS } from './identity-ceremony.js';

export const DEFAULT_CONCORDIUM_GRPC_ENDPOINTS: Record<ConcordiumNetwork, { host: string; port: number }> = {
  mainnet: { host: 'https://grpc.mainnet.concordium.software', port: 20000 },
  testnet: { host: 'https://grpc.testnet.concordium.com', port: 20000 },
};

export interface PltTokenBalance {
  tokenId: string;
  symbol?: string;
  amount: string;
  decimals: number;
}

export interface AccountBalanceSummary {
  network: ConcordiumNetwork;
  address: string;
  exists: boolean;
  ccdMicroBalance: string;
  ccdBalanceFormatted: string;
  pltBalances: PltTokenBalance[];
  fetchedAt: string;
}

export interface TransactionStatusResult {
  network: ConcordiumNetwork;
  txHash: string;
  status: 'received' | 'committed' | 'finalized' | 'absent' | 'unknown';
  blockHash?: string;
}

export interface FaucetDropResult {
  ok: true;
  network: 'testnet';
  address: string;
  txHash?: string;
  message: string;
}

export interface ConcordiumNetworkTransport {
  getGlobalContext(network: ConcordiumNetwork): Promise<CryptographicParameters>;
  submitCredentialDeployment(
    network: ConcordiumNetwork,
    payload: {
      network: ConcordiumNetwork;
      address: string;
      revealedAttributes: string[];
      credentialPayload: unknown;
    },
  ): Promise<{ txHash: string }>;
  getAccountBalanceAndStatus(network: ConcordiumNetwork, address: string): Promise<AccountBalanceSummary>;
  pollTransactionStatus(
    network: ConcordiumNetwork,
    txHash: string,
    opts?: { maxAttempts?: number; intervalMs?: number },
  ): Promise<TransactionStatusResult>;
  requestTestnetFaucetDrop(network: ConcordiumNetwork, address: string): Promise<FaucetDropResult>;
}

const PRIVATE_IPV4_RE =
  /^(?:10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[0-1])\.|0\.)/;

/**
 * Validates outbound HTTP(S) URLs for Concordium wallet-proxy, gRPC-web, and sponsor endpoints.
 * Blocks cloud metadata IPs (`169.254.169.254`), private LAN IPs, `.internal` hosts, and plain HTTP
 * (loopback HTTP allowed only when `allowLoopbackHttp` is explicitly enabled).
 */
export function isSafeNetworkEndpointUrl(
  rawUrl: string,
  opts: { allowLoopbackHttp?: boolean } = {},
): boolean {
  try {
    const u = new URL(String(rawUrl || '').trim());
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return false;
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    if (u.protocol === 'http:') {
      return Boolean(opts.allowLoopbackHttp && isLoopback);
    }
    if (u.protocol !== 'https:') return false;
    if (isLoopback) return true;
    if (host.endsWith('.internal') || host.endsWith('.local') || PRIVATE_IPV4_RE.test(host)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Exact BigInt microCCD -> CCD string formatter (zero floating-point precision loss or NaN).
 */
export function formatMicroCcdToCcd(microCcd: bigint | string | number): string {
  let raw: bigint;
  try {
    raw = typeof microCcd === 'bigint' ? microCcd : BigInt(String(microCcd ?? '0').trim() || '0');
  } catch {
    raw = 0n;
  }
  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${frac}`;
}

export function resolveWalletProxyUrl(network: ConcordiumNetwork, env: Record<string, string | undefined> = process.env): string {
  const override =
    (network === 'testnet' ? env.AGENT_OS_CONCORDIUM_TESTNET_WALLET_PROXY_URL : env.AGENT_OS_CONCORDIUM_MAINNET_WALLET_PROXY_URL) ||
    env.AGENT_OS_CONCORDIUM_WALLET_PROXY_URL;
  const candidate = (override || WALLET_PROXY_BASE_URLS[network]).replace(/\/+$/, '');
  if (!isSafeNetworkEndpointUrl(candidate, { allowLoopbackHttp: true })) {
    throw new Error(`Unsafe Concordium wallet-proxy endpoint rejected: ${candidate}`);
  }
  return candidate;
}

export function resolveGrpcEndpoint(
  network: ConcordiumNetwork,
  env: Record<string, string | undefined> = process.env,
): { host: string; port: number } {
  const override =
    (network === 'testnet' ? env.AGENT_OS_CONCORDIUM_TESTNET_GRPC_URL : env.AGENT_OS_CONCORDIUM_MAINNET_GRPC_URL) ||
    env.AGENT_OS_CONCORDIUM_GRPC_URL;
  if (!override) {
    return DEFAULT_CONCORDIUM_GRPC_ENDPOINTS[network];
  }
  if (!isSafeNetworkEndpointUrl(override, { allowLoopbackHttp: true })) {
    throw new Error(`Unsafe Concordium gRPC endpoint rejected: ${override}`);
  }
  const parsed = new URL(override);
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 20000 : 80);
  return { host: `${parsed.protocol}//${parsed.hostname}`, port };
}

export interface CreateConcordiumNetworkTransportOptions {
  fetchFn?: typeof fetch;
  env?: Record<string, string | undefined>;
  grpcClientFactory?: (network: ConcordiumNetwork) => Partial<ConcordiumGRPCWebClient>;
}

/**
 * Creates a live Mainnet/Testnet Concordium network transport using `wallet-proxy` +
 * `@concordium/web-sdk` `ConcordiumGRPCWebClient`.
 */
export function createConcordiumNetworkTransport(
  opts: CreateConcordiumNetworkTransportOptions = {},
): ConcordiumNetworkTransport {
  const fetchImpl = opts.fetchFn ?? fetch;
  const env = opts.env ?? process.env;

  const getGrpc = (network: ConcordiumNetwork): Partial<ConcordiumGRPCWebClient> => {
    if (opts.grpcClientFactory) return opts.grpcClientFactory(network);
    const ep = resolveGrpcEndpoint(network, env);
    return new ConcordiumGRPCWebClient(ep.host, ep.port);
  };

  return {
    async getGlobalContext(network: ConcordiumNetwork): Promise<CryptographicParameters> {
      const proxyBase = resolveWalletProxyUrl(network, env);
      const res = await fetchImpl(`${proxyBase}/v1/global`, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
      });
      if (!res.ok) {
        throw new Error(`Failed to fetch Concordium ${network} cryptographic parameters (HTTP ${res.status}).`);
      }
      const raw = (await res.json()) as { value?: CryptographicParameters } | CryptographicParameters;
      const ctx = (raw && typeof raw === 'object' && 'value' in raw && raw.value ? raw.value : raw) as CryptographicParameters;
      if (!ctx || typeof ctx !== 'object') {
        throw new Error('Malformed Concordium /v1/global cryptographic parameters response.');
      }
      return ctx;
    },

    async submitCredentialDeployment(network, payload): Promise<{ txHash: string }> {
      const grpc = getGrpc(network);
      if (typeof grpc.sendCredentialDeploymentTransaction === 'function' && payload.credentialPayload) {
        const cp = payload.credentialPayload as { payload?: unknown; expiry?: unknown; signatures?: unknown };
        if (cp.payload && cp.expiry) {
          const hash = await (grpc.sendCredentialDeploymentTransaction as any)(
            { unsignedCdi: cp.payload, expiry: cp.expiry },
            cp.signatures ?? [],
          );
          return { txHash: typeof hash === 'string' ? hash : TransactionHash.toHexString(hash) };
        }
      }

      // Fallback to wallet-proxy /v0/submitCredential endpoint
      const proxyBase = resolveWalletProxyUrl(network, env);
      const res = await fetchImpl(`${proxyBase}/v0/submitCredential`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        redirect: 'error',
        body: JSON.stringify(payload.credentialPayload ?? { address: payload.address }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Failed to submit credential deployment on ${network} (HTTP ${res.status}): ${text.slice(0, 200)}`);
      }
      const data = (await res.json()) as { submissionId?: string; txHash?: string };
      const txHash = String(data.submissionId || data.txHash || '').trim();
      if (!txHash) {
        throw new Error('Concordium credential submission did not return a transaction hash.');
      }
      return { txHash };
    },

    async getAccountBalanceAndStatus(network: ConcordiumNetwork, address: string): Promise<AccountBalanceSummary> {
      const cleanAddr = String(address || '').trim();
      if (!cleanAddr) {
        throw new Error('Concordium account address is required.');
      }
      const fetchedAt = new Date().toISOString();

      // Prefer wallet-proxy JSON balance endpoint (fast, firewall-friendly, includes PLTs when exposed)
      const proxyBase = resolveWalletProxyUrl(network, env);
      try {
        const res = await fetchImpl(`${proxyBase}/v1/accBalance/${encodeURIComponent(cleanAddr)}`, {
          headers: { Accept: 'application/json' },
          redirect: 'error',
        });
        if (res.status === 404) {
          return {
            network,
            address: cleanAddr,
            exists: false,
            ccdMicroBalance: '0',
            ccdBalanceFormatted: '0.000000',
            pltBalances: [],
            fetchedAt,
          };
        }
        if (res.ok) {
          const data = (await res.json()) as {
            finalizedBalance?: { accountAmount?: string | number; accountTokens?: Array<{ tokenId?: string; symbol?: string; state?: { balance?: { value?: string; decimals?: number } } }> };
            currentBalance?: { accountAmount?: string | number };
          };
          const bal = data.finalizedBalance ?? data.currentBalance;
          if (!bal) {
            return {
              network,
              address: cleanAddr,
              exists: false,
              ccdMicroBalance: '0',
              ccdBalanceFormatted: '0.000000',
              pltBalances: [],
              fetchedAt,
            };
          }
          const micro = String(bal.accountAmount ?? '0');
          const pltBalances: PltTokenBalance[] = Array.isArray(data.finalizedBalance?.accountTokens)
            ? data.finalizedBalance!.accountTokens!.map((t) => ({
                tokenId: String(t.tokenId ?? ''),
                symbol: t.symbol ? String(t.symbol) : undefined,
                amount: String(t.state?.balance?.value ?? '0'),
                decimals: Number(t.state?.balance?.decimals ?? 6),
              }))
            : [];
          return {
            network,
            address: cleanAddr,
            exists: true,
            ccdMicroBalance: micro,
            ccdBalanceFormatted: formatMicroCcdToCcd(micro),
            pltBalances,
            fetchedAt,
          };
        }
      } catch {
        // Fall through to gRPC-web client if wallet-proxy is unreachable
      }

      const grpc = getGrpc(network);
      if (typeof grpc.getAccountInfo === 'function') {
        const info = await grpc.getAccountInfo(AccountAddress.fromBase58(cleanAddr));
        const micro = String((info as any)?.accountAmount?.microCcdAmount ?? (info as any)?.accountAmount ?? '0');
        return {
          network,
          address: cleanAddr,
          exists: true,
          ccdMicroBalance: micro,
          ccdBalanceFormatted: formatMicroCcdToCcd(micro),
          pltBalances: [],
          fetchedAt,
        };
      }

      throw new Error(`Unable to fetch ${network} balance for ${cleanAddr}.`);
    },

    async pollTransactionStatus(network, txHash, pollOpts = {}): Promise<TransactionStatusResult> {
      const cleanHash = String(txHash || '').trim();
      const maxAttempts = Math.max(1, Math.min(20, pollOpts.maxAttempts ?? 1));
      const intervalMs = Math.max(0, Math.min(10_000, pollOpts.intervalMs ?? 500));
      const proxyBase = resolveWalletProxyUrl(network, env);

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const res = await fetchImpl(`${proxyBase}/v0/submissionStatus/${encodeURIComponent(cleanHash)}`, {
          headers: { Accept: 'application/json' },
          redirect: 'error',
        });
        if (res.ok) {
          const data = (await res.json()) as { status?: string; blockHashes?: string[] };
          const rawStatus = String(data.status ?? 'unknown').toLowerCase();
          const status: TransactionStatusResult['status'] =
            rawStatus === 'finalized'
              ? 'finalized'
              : rawStatus === 'committed'
                ? 'committed'
                : rawStatus === 'received'
                  ? 'received'
                  : rawStatus === 'absent'
                    ? 'absent'
                    : 'unknown';
          const blockHash = Array.isArray(data.blockHashes) && data.blockHashes[0] ? String(data.blockHashes[0]) : undefined;
          if (status === 'finalized' || status === 'committed' || attempt === maxAttempts - 1) {
            return { network, txHash: cleanHash, status, ...(blockHash ? { blockHash } : {}) };
          }
        } else if (attempt === maxAttempts - 1) {
          return { network, txHash: cleanHash, status: 'unknown' };
        }
        if (intervalMs > 0) {
          await new Promise((r) => setTimeout(r, intervalMs));
        }
      }
      return { network, txHash: cleanHash, status: 'unknown' };
    },

    async requestTestnetFaucetDrop(network: ConcordiumNetwork, address: string): Promise<FaucetDropResult> {
      if (network !== 'testnet') {
        throw new Error('TESTNET_ONLY: Testnet faucet drops are strictly disabled on Concordium Mainnet.');
      }
      const cleanAddr = String(address || '').trim();
      if (!cleanAddr) {
        throw new Error('Concordium Testnet account address is required for faucet drop.');
      }
      const proxyBase = resolveWalletProxyUrl('testnet', env);
      const res = await fetchImpl(`${proxyBase}/v0/testnetGTUDrop/${encodeURIComponent(cleanAddr)}`, {
        method: 'PUT',
        headers: { Accept: 'application/json' },
        redirect: 'error',
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Testnet faucet request failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
      }
      const data = (await res.json().catch(() => ({}))) as { submissionId?: string; txHash?: string };
      const txHash = data.submissionId || data.txHash ? String(data.submissionId || data.txHash) : undefined;
      return {
        ok: true,
        network: 'testnet',
        address: cleanAddr,
        ...(txHash ? { txHash } : {}),
        message: txHash
          ? `Testnet CCD drop submitted (${txHash.slice(0, 14)}…).`
          : 'Testnet CCD drop requested cleanly.',
      };
    },
  };
}

export interface SponsoredAgentMintTransportOptions {
  sponsorUrl?: string;
  registryMcpUrl?: string;
  fetchFn?: typeof fetch;
  allowLoopbackHttp?: boolean;
}

/**
 * Creates an SSRF-validated HTTP sponsor submitter compatible with `mintAgentIdsWithEmbeddedWallet()`.
 */
export function createSponsoredAgentMintTransport(opts: SponsoredAgentMintTransportOptions = {}) {
  const fetchImpl = opts.fetchFn ?? fetch;
  const allowLoopbackHttp = opts.allowLoopbackHttp ?? true;
  const sponsorUrl = String(opts.sponsorUrl || process.env.AGENT_OS_REGISTRY_SPONSOR_URL || '').trim();
  const registryMcpUrl = String(opts.registryMcpUrl || process.env.AGENT_OS_AGENT_REGISTRY_MCP_URL || '').trim();

  if (sponsorUrl && !isSafeNetworkEndpointUrl(sponsorUrl, { allowLoopbackHttp })) {
    throw new Error(`Unsafe AGENT_OS_REGISTRY_SPONSOR_URL rejected: ${sponsorUrl}`);
  }
  if (registryMcpUrl && !isSafeNetworkEndpointUrl(registryMcpUrl, { allowLoopbackHttp })) {
    throw new Error(`Unsafe AGENT_OS_AGENT_REGISTRY_MCP_URL rejected: ${registryMcpUrl}`);
  }

  return async (input: {
    agentSlug: string;
    agentCard: Record<string, unknown>;
    cardHash: string;
    ownerAddress: string;
    network: ConcordiumNetwork;
    ownershipSignature: AccountTransactionSignature;
  }): Promise<{ agentDid?: string; txHash?: string; sponsored: boolean }> => {
    const endpoint = sponsorUrl || registryMcpUrl;
    if (!endpoint) {
      return { sponsored: false };
    }
    const targetUrl = endpoint.endsWith('/mint') || endpoint.endsWith('/register')
      ? endpoint
      : `${endpoint.replace(/\/+$/, '')}/v1/agents/sponsor-mint`;
    const res = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      redirect: 'error',
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Gasless sponsor mint failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    const data = (await res.json()) as { agentDid?: string; txHash?: string; sponsored?: boolean };
    return {
      ...(data.agentDid ? { agentDid: String(data.agentDid) } : {}),
      ...(data.txHash ? { txHash: String(data.txHash) } : {}),
      sponsored: data.sponsored !== false,
    };
  };
}
