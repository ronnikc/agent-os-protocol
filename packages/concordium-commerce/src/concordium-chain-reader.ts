// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Single Trusted Concordium Mainnet & Testnet Chain Reader (`@agent-os-protocol/concordium-commerce`, v5.0.0).
 *
 * Shared by `ConcordiumAutonomousPayer`, `lobby-server`, `HostedAllowancePilotLedger` deposit scanner,
 * and isolated treasury signer verification so every component uses the exact verified live endpoints:
 *  - `/v1/accBalance/<addr>` (`finalizedBalance.accountAtDisposal` required — fail closed if missing)
 *  - `/v0/transactionCost?type=simpleTransfer` (live verified simple-transfer fee bound)
 *  - `/v0/accNonce/<addr>` (fail closed — ZERO `?? 1` fallback!)
 *  - `/v0/submissionStatus/<txHash>` (finalized & rejected status + actual fee cost)
 *  - `/v3/accTransactions/<addr>` (forward-paginated finalized transfer feed for deposit scanning)
 *  - Concordium gRPC `getAccountInfo` for finalized on-chain credential & signing-key verification.
 */

import { AccountAddress } from '@concordium/web-sdk';

export type ConcordiumChainNetwork = 'ccd:mainnet' | 'ccd:testnet';

export interface ConcordiumChainReaderOptions {
  walletProxyMainnet?: string;
  walletProxyTestnet?: string;
  grpcHostMainnet?: string;
  grpcHostTestnet?: string;
  grpcPort?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export const DEFAULT_CONCORDIUM_WALLET_PROXY: Record<ConcordiumChainNetwork, string> = {
  'ccd:mainnet': 'https://wallet-proxy.mainnet.concordium.software',
  'ccd:testnet': 'https://wallet-proxy.testnet.concordium.com',
};

export const DEFAULT_CONCORDIUM_GRPC_HOST: Record<ConcordiumChainNetwork, string> = {
  'ccd:mainnet': 'grpc.mainnet.concordium.software',
  'ccd:testnet': 'grpc.testnet.concordium.com',
};

export function normalizeConcordiumNetwork(network: string): ConcordiumChainNetwork {
  const norm = String(network || '').trim().toLowerCase();
  if (norm === 'ccd:mainnet' || norm === 'mainnet' || norm === 'concordium:mainnet') return 'ccd:mainnet';
  if (norm === 'ccd:testnet' || norm === 'testnet' || norm === 'concordium:testnet') return 'ccd:testnet';
  throw new Error(`Unsupported Concordium network "${network}". Expected "ccd:mainnet" or "ccd:testnet".`);
}

export function resolveWalletProxyBaseUrl(network: ConcordiumChainNetwork, opts: ConcordiumChainReaderOptions = {}): string {
  if (network === 'ccd:testnet') {
    return (opts.walletProxyTestnet || process.env.AGENT_OS_CONCORDIUM_WALLET_PROXY_TESTNET || DEFAULT_CONCORDIUM_WALLET_PROXY['ccd:testnet']).replace(/\/+$/, '');
  }
  return (opts.walletProxyMainnet || process.env.AGENT_OS_CONCORDIUM_WALLET_PROXY_MAINNET || DEFAULT_CONCORDIUM_WALLET_PROXY['ccd:mainnet']).replace(/\/+$/, '');
}

export function assertValidConcordiumAccountAddress(address: string): string {
  const trimmed = String(address || '').trim();
  try {
    AccountAddress.fromBase58(trimmed);
  } catch {
    throw new Error(`Invalid Concordium Base58 account address "${trimmed}".`);
  }
  return trimmed;
}

export interface ConcordiumSpendableBalanceResult {
  network: ConcordiumChainNetwork;
  address: string;
  finalizedAmountAtomic: bigint;
  spendableAtDisposalAtomic: bigint;
  accountIndex?: number;
  finalizedNonce?: bigint;
  queriedAt: string;
}

/**
 * Reads the finalized spendable CCD balance (`finalizedBalance.accountAtDisposal`) via `/v1/accBalance/<addr>`.
 * Fails closed if the endpoint errors or if `finalizedBalance.accountAtDisposal` is missing/non-numeric.
 */
export async function fetchConcordiumSpendableBalance(
  networkInput: string,
  addressInput: string,
  opts: ConcordiumChainReaderOptions = {},
): Promise<ConcordiumSpendableBalanceResult> {
  const network = normalizeConcordiumNetwork(networkInput);
  const address = assertValidConcordiumAccountAddress(addressInput);
  const fetcher = opts.fetchImpl ?? fetch;
  const proxy = resolveWalletProxyBaseUrl(network, opts);
  const res = await fetcher(`${proxy}/v1/accBalance/${encodeURIComponent(address)}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
  });
  if (!res.ok) {
    throw new Error(`Concordium /v1/accBalance lookup failed for ${address} on ${network} (HTTP ${res.status}).`);
  }
  const data = (await res.json().catch(() => null)) as {
    finalizedBalance?: {
      accountAmount?: string;
      accountAtDisposal?: string;
      accountIndex?: number;
      accountNonce?: number | string;
    };
  } | null;

  const fb = data?.finalizedBalance;
  const atDisposal = fb?.accountAtDisposal;
  const totalAmt = fb?.accountAmount;
  if (!atDisposal || !/^\d+$/.test(String(atDisposal))) {
    throw new Error(
      `Concordium /v1/accBalance for ${address} on ${network} did not return finalizedBalance.accountAtDisposal (account may not exist finalized on this network).`,
    );
  }
  if (!totalAmt || !/^\d+$/.test(String(totalAmt))) {
    throw new Error(`Concordium /v1/accBalance for ${address} on ${network} missing finalizedBalance.accountAmount.`);
  }
  const finalizedNonce =
    fb?.accountNonce !== undefined && /^\d+$/.test(String(fb.accountNonce)) ? BigInt(String(fb.accountNonce)) : undefined;

  return {
    network,
    address,
    finalizedAmountAtomic: BigInt(totalAmt),
    spendableAtDisposalAtomic: BigInt(atDisposal),
    accountIndex: typeof fb?.accountIndex === 'number' ? fb.accountIndex : undefined,
    finalizedNonce,
    queriedAt: new Date().toISOString(),
  };
}

export interface ConcordiumTransferCostResult {
  network: ConcordiumChainNetwork;
  costAtomic: bigint;
  energy: number;
  signatureCount: number;
  queriedAt: string;
}

/**
 * Fetches the live Concordium simple-transfer fee bound via `/v0/transactionCost?type=simpleTransfer`.
 * Fails closed if the network does not return a valid integer microCCD cost.
 */
export async function fetchConcordiumSimpleTransferCost(
  networkInput: string,
  opts: ConcordiumChainReaderOptions & { signatureCount?: number } = {},
): Promise<ConcordiumTransferCostResult> {
  const network = normalizeConcordiumNetwork(networkInput);
  const signatureCount = Math.max(1, Math.floor(opts.signatureCount ?? 1));
  const fetcher = opts.fetchImpl ?? fetch;
  const proxy = resolveWalletProxyBaseUrl(network, opts);
  const query = signatureCount > 1 ? `type=simpleTransfer&numSignatures=${signatureCount}` : 'type=simpleTransfer';
  const res = await fetcher(`${proxy}/v0/transactionCost?${query}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
  });
  if (!res.ok) {
    throw new Error(`Concordium /v0/transactionCost?${query} failed on ${network} (HTTP ${res.status}).`);
  }
  const data = (await res.json().catch(() => null)) as { cost?: string | number; energy?: number } | null;
  const costStr = data?.cost !== undefined ? String(data.cost) : '';
  if (!/^\d+$/.test(costStr) || BigInt(costStr) <= 0n) {
    throw new Error(`Concordium /v0/transactionCost?${query} returned invalid cost "${costStr}".`);
  }
  return {
    network,
    costAtomic: BigInt(costStr),
    energy: typeof data?.energy === 'number' ? data.energy : 501,
    signatureCount,
    queriedAt: new Date().toISOString(),
  };
}

/**
 * Fetches the live Concordium transfer-with-memo fee bound via `/v0/transactionCost?type=transferWithMemo&memoSize=<n>`.
 * Fails closed if the network does not return a valid integer microCCD cost.
 */
export async function fetchConcordiumMemoTransferCost(
  networkInput: string,
  memoSizeBytes: number,
  opts: ConcordiumChainReaderOptions & { signatureCount?: number } = {},
): Promise<ConcordiumTransferCostResult> {
  const network = normalizeConcordiumNetwork(networkInput);
  const memoSize = Math.max(1, Math.min(256, Math.floor(memoSizeBytes || 1)));
  const signatureCount = Math.max(1, Math.floor(opts.signatureCount ?? 1));
  const fetcher = opts.fetchImpl ?? fetch;
  const proxy = resolveWalletProxyBaseUrl(network, opts);
  const query =
    signatureCount > 1
      ? `type=transferWithMemo&memoSize=${memoSize}&numSignatures=${signatureCount}`
      : `type=transferWithMemo&memoSize=${memoSize}`;
  const res = await fetcher(`${proxy}/v0/transactionCost?${query}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
  });
  if (!res.ok) {
    throw new Error(`Concordium /v0/transactionCost?${query} failed on ${network} (HTTP ${res.status}).`);
  }
  const data = (await res.json().catch(() => null)) as { cost?: string | number; energy?: number } | null;
  const costStr = data?.cost !== undefined ? String(data.cost) : '';
  if (!/^\d+$/.test(costStr) || BigInt(costStr) <= 0n) {
    throw new Error(`Concordium /v0/transactionCost?${query} returned invalid cost "${costStr}".`);
  }
  return {
    network,
    costAtomic: BigInt(costStr),
    energy: typeof data?.energy === 'number' ? data.energy : 600,
    signatureCount,
    queriedAt: new Date().toISOString(),
  };
}

export interface ConcordiumAccountNonceResult {
  network: ConcordiumChainNetwork;
  address: string;
  nonce: bigint;
  allFinal: boolean;
}

/**
 * Reads the next Concordium account sequence number via `/v0/accNonce/<addr>`.
 * Fails closed on any HTTP error or missing nonce (ZERO `?? 1` fallback!).
 */
export async function fetchConcordiumNextAccountNonce(
  networkInput: string,
  addressInput: string,
  opts: ConcordiumChainReaderOptions = {},
): Promise<ConcordiumAccountNonceResult> {
  const network = normalizeConcordiumNetwork(networkInput);
  const address = assertValidConcordiumAccountAddress(addressInput);
  const fetcher = opts.fetchImpl ?? fetch;
  const proxy = resolveWalletProxyBaseUrl(network, opts);
  const res = await fetcher(`${proxy}/v0/accNonce/${encodeURIComponent(address)}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
  });
  if (!res.ok) {
    throw new Error(`Concordium /v0/accNonce lookup failed for ${address} on ${network} (HTTP ${res.status}).`);
  }
  const data = (await res.json().catch(() => null)) as { nonce?: number | string; allFinal?: boolean } | null;
  const nonceStr = data?.nonce !== undefined ? String(data.nonce) : '';
  if (!/^\d+$/.test(nonceStr) || BigInt(nonceStr) < 1n) {
    throw new Error(`Concordium /v0/accNonce returned invalid nonce "${nonceStr}" for ${address} on ${network}.`);
  }
  return {
    network,
    address,
    nonce: BigInt(nonceStr),
    allFinal: Boolean(data?.allFinal),
  };
}

/**
 * Serialized per-`(network, payerAddress)` Concordium sequence-number allocator.
 *
 * Distinct from the wallet-binding rotation `bindingNonce`! Ensures concurrent submissions from the
 * same Concordium payer account never allocate colliding transaction sequence numbers.
 */
export class ConcordiumNonceAllocator {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly nextLocalNonce = new Map<string, bigint>();

  private key(network: string, address: string): string {
    return `${normalizeConcordiumNetwork(network)}:${assertValidConcordiumAccountAddress(address)}`;
  }

  /**
   * Serializes a critical section (nonce allocation + transaction submission) per `(network, payerAddress)`.
   */
  async withAllocatedNonce<T>(
    network: ConcordiumChainNetwork,
    payerAddress: string,
    readLiveNonce: () => Promise<bigint>,
    fn: (allocatedNonce: bigint) => Promise<T>,
  ): Promise<{ result: T; nonce: bigint }> {
    const k = this.key(network, payerAddress);
    let release!: () => void;
    const prev = this.queues.get(k) ?? Promise.resolve();
    const nextTail = new Promise<void>((r) => {
      release = r;
    });
    this.queues.set(k, nextTail);

    await prev;
    try {
      const liveNonce = await readLiveNonce();
      const tracked = this.nextLocalNonce.get(k);
      const chosen = tracked !== undefined && tracked > liveNonce ? tracked : liveNonce;
      let broadcasted = false;
      try {
        const result = await fn(chosen);
        broadcasted = true;
        this.nextLocalNonce.set(k, chosen + 1n);
        return { result, nonce: chosen };
      } catch (err: any) {
        // Only leave local next nonce unchanged if error is explicitly preBroadcast;
        // if outcome is uncertain, advance local watermark so subsequent attempts never reuse an uncertain nonce!
        if (!broadcasted && err?.preBroadcast !== true) {
          this.nextLocalNonce.set(k, chosen + 1n);
        }
        throw err;
      }
    } finally {
      release();
      if (this.queues.get(k) === nextTail) {
        this.queues.delete(k);
      }
    }
  }

  /** Resets in-memory watermark after manual reconciliation. */
  reset(network: ConcordiumChainNetwork, payerAddress: string): void {
    this.nextLocalNonce.delete(this.key(network, payerAddress));
  }
}

export interface ConcordiumSubmissionStatusResult {
  status: 'finalized' | 'rejected' | 'uncertain';
  /** Underlying Concordium wallet-proxy submissionStatus value (`finalized` | `committed` | `received` | `absent`), when reported. */
  chainStatus?: string;
  outcome?: string;
  blockHash?: string;
  /** Exact microCCD fee charged on-chain; undefined if not yet reported (never silently substituted with '0'!). */
  actualFeeAtomic?: string;
  sender?: string;
  to?: string;
  amountAtomic?: string;
  reason?: string;
}

/**
 * Checks or polls `/v0/submissionStatus/<txHash>` for finalized outcome and exact actual fee cost
 * (capturing `cost` on BOTH finalized AND rejected transactions; leaving `actualFeeAtomic` undefined
 * when absent on a rejected tx instead of silently reporting `'0'`).
 */
export async function fetchConcordiumTransactionFinality(
  networkInput: string,
  txHash: string,
  opts: ConcordiumChainReaderOptions & { pollTimeoutMs?: number; pollIntervalMs?: number } = {},
): Promise<ConcordiumSubmissionStatusResult> {
  const network = normalizeConcordiumNetwork(networkInput);
  const proxy = resolveWalletProxyBaseUrl(network, opts);
  const fetcher = opts.fetchImpl ?? fetch;
  const pollTimeoutMs = opts.pollTimeoutMs ?? 0;
  const pollIntervalMs = opts.pollIntervalMs ?? 1500;
  const deadline = Date.now() + Math.max(0, pollTimeoutMs);
  let lastChainStatus: string | undefined;

  while (true) {
    const res = await fetcher(`${proxy}/v0/submissionStatus/${encodeURIComponent(txHash)}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    }).catch(() => null);

    if (res && res.ok) {
      const data = (await res.json().catch(() => null)) as {
        status?: string;
        outcome?: string;
        blockHashes?: string[];
        cost?: string | number;
        sender?: string;
        to?: string;
        amount?: string | number;
        rejectReason?: unknown;
      } | null;

      if (typeof data?.status === 'string' && data.status.trim()) {
        lastChainStatus = data.status.trim().toLowerCase();
      }

      if (data?.status === 'finalized') {
        const costStr = data.cost !== undefined && /^\d+$/.test(String(data.cost)) ? String(data.cost) : undefined;
        const amountStr = data.amount !== undefined && /^\d+$/.test(String(data.amount)) ? String(data.amount) : undefined;
        if (data.outcome === 'success') {
          return {
            status: 'finalized',
            chainStatus: 'finalized',
            outcome: 'success',
            blockHash: data.blockHashes?.[0],
            actualFeeAtomic: costStr,
            sender: data.sender,
            to: data.to,
            amountAtomic: amountStr,
          };
        }
        return {
          status: 'rejected',
          chainStatus: 'finalized',
          outcome: data.outcome || 'reject',
          blockHash: data.blockHashes?.[0],
          actualFeeAtomic: costStr,
          sender: data.sender,
          to: data.to,
          amountAtomic: amountStr,
          reason: data.rejectReason ? JSON.stringify(data.rejectReason) : data.outcome || 'rejected on-chain',
        };
      }
    }

    if (Date.now() >= deadline) {
      return {
        status: 'uncertain',
        ...(lastChainStatus ? { chainStatus: lastChainStatus } : {}),
        reason: pollTimeoutMs > 0 ? 'Timed out waiting for Concordium finality.' : 'Transaction not finalized yet.',
      };
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
}

export interface ConcordiumAccountTransactionRecord {
  id: string;
  transactionHash: string;
  blockHash: string;
  blockHeight: bigint;
  blockTimeSec: number;
  costAtomic?: string;
  outcome: string;
  type: string;
  transferSource?: string;
  transferDestination?: string;
  transferAmountAtomic?: string;
  memoHex?: string;
  memoUtf8?: string;
}

function tryDecodeConcordiumMemo(memoHex?: string): string | undefined {
  if (!memoHex || !/^[0-9a-fA-F]+$/.test(memoHex)) return undefined;
  try {
    const raw = Buffer.from(memoHex, 'hex');
    if (raw.length === 0) return undefined;
    // CBOR major type 3 (text string) prefix detection: 0x60..0x77 (len 0..23), 0x78 <len> (1-byte len), 0x79 <u16>
    const b0 = raw[0]!;
    if (b0 >= 0x60 && b0 <= 0x77) {
      const len = b0 - 0x60;
      if (1 + len <= raw.length) return raw.subarray(1, 1 + len).toString('utf8');
    } else if (b0 === 0x78 && raw.length >= 2) {
      const len = raw[1]!;
      if (2 + len <= raw.length) return raw.subarray(2, 2 + len).toString('utf8');
    } else if (b0 === 0x79 && raw.length >= 3) {
      const len = raw.readUInt16BE(1);
      if (3 + len <= raw.length) return raw.subarray(3, 3 + len).toString('utf8');
    }
    return raw.toString('utf8');
  } catch {
    return undefined;
  }
}

/**
 * Reads finalized account transactions from `/v3/accTransactions/<addr>` (used by the resumable
 * hosted-balance deposit scanner & on-chain reconciliation).
 */
export async function fetchConcordiumAccountTransactions(
  networkInput: string,
  addressInput: string,
  opts: ConcordiumChainReaderOptions & { fromId?: string; limit?: number; order?: 'ascending' | 'descending' } = {},
): Promise<{ count: number; transactions: ConcordiumAccountTransactionRecord[] }> {
  const network = normalizeConcordiumNetwork(networkInput);
  const address = assertValidConcordiumAccountAddress(addressInput);
  const proxy = resolveWalletProxyBaseUrl(network, opts);
  const fetcher = opts.fetchImpl ?? fetch;
  const params = new URLSearchParams();
  params.set('order', opts.order ?? 'ascending');
  params.set('limit', String(Math.min(100, Math.max(1, opts.limit ?? 50))));
  if (opts.fromId) params.set('from', opts.fromId);

  const res = await fetcher(`${proxy}/v3/accTransactions/${encodeURIComponent(address)}?${params.toString()}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 12_000),
  });
  if (!res.ok) {
    throw new Error(`Concordium /v3/accTransactions lookup failed for ${address} on ${network} (HTTP ${res.status}).`);
  }
  const data = (await res.json().catch(() => null)) as {
    count?: number;
    transactions?: Array<{
      id?: number | string;
      transactionHash?: string;
      blockHash?: string;
      blockHeight?: number | string;
      blockTime?: number;
      cost?: string | number;
      details?: {
        outcome?: string;
        type?: string;
        transferSource?: string;
        transferDestination?: string;
        transferAmount?: string | number;
        memo?: string;
      };
    }>;
  } | null;

  const list = Array.isArray(data?.transactions) ? data.transactions : [];
  const transactions: ConcordiumAccountTransactionRecord[] = [];
  for (const tx of list) {
    if (tx.id === undefined || !tx.transactionHash || !tx.blockHash || tx.blockHeight === undefined) continue;
    const memoHex = typeof tx.details?.memo === 'string' ? tx.details.memo : undefined;
    transactions.push({
      id: String(tx.id),
      transactionHash: String(tx.transactionHash).toLowerCase(),
      blockHash: String(tx.blockHash).toLowerCase(),
      blockHeight: BigInt(String(tx.blockHeight)),
      blockTimeSec: typeof tx.blockTime === 'number' ? tx.blockTime : 0,
      costAtomic: tx.cost !== undefined && /^\d+$/.test(String(tx.cost)) ? String(tx.cost) : undefined,
      outcome: String(tx.details?.outcome || 'unknown'),
      type: String(tx.details?.type || 'unknown'),
      transferSource: tx.details?.transferSource,
      transferDestination: tx.details?.transferDestination,
      transferAmountAtomic:
        tx.details?.transferAmount !== undefined && /^\d+$/.test(String(tx.details.transferAmount))
          ? String(tx.details.transferAmount)
          : undefined,
      memoHex,
      memoUtf8: tryDecodeConcordiumMemo(memoHex),
    });
  }
  return { count: typeof data?.count === 'number' ? data.count : transactions.length, transactions };
}

export interface ConcordiumAccountKeyVerificationResult {
  verified: boolean;
  network: ConcordiumChainNetwork;
  address: string;
  accountThreshold: number;
  credentialThreshold?: number;
  matchedCredentialIndex?: number;
  matchedKeyIndex?: number;
  singleKeySufficient: boolean;
  spendableAtDisposalAtomic?: bigint;
  reason: string;
}

export interface ConcordiumAccountCredentialSnapshot {
  accountThreshold: number;
  credentials: Array<{
    credentialIndex: number;
    threshold: number;
    keys: Array<{ keyIndex: number; verifyKeyHex: string }>;
  }>;
}

/**
 * Verifies that `address` exists finalized on `network` and that `expectedPublicKeyHex` matches an
 * active credential signing key on-chain, reporting account/credential signature thresholds.
 */
export async function verifyConcordiumAccountAndKey(
  networkInput: string,
  addressInput: string,
  expectedPublicKeyHex: string,
  opts: ConcordiumChainReaderOptions & {
    accountSnapshotReader?: (network: ConcordiumChainNetwork, address: string) => Promise<ConcordiumAccountCredentialSnapshot | null>;
  } = {},
): Promise<ConcordiumAccountKeyVerificationResult> {
  const network = normalizeConcordiumNetwork(networkInput);
  const address = assertValidConcordiumAccountAddress(addressInput);
  const normKey = expectedPublicKeyHex.trim().toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(normKey)) {
    return {
      verified: false,
      network,
      address,
      accountThreshold: 0,
      singleKeySufficient: false,
      reason: 'Expected Ed25519 verifyKey must be 32 bytes (64 hex characters).',
    };
  }

  let snapshot: ConcordiumAccountCredentialSnapshot | null = null;
  let spendableAtDisposalAtomic: bigint | undefined;

  if (opts.accountSnapshotReader) {
    snapshot = await opts.accountSnapshotReader(network, address);
  } else {
    // Query finalized on-chain account credentials via Concordium gRPC + spendable balance via wallet-proxy
    const bal = await fetchConcordiumSpendableBalance(network, address, opts);
    spendableAtDisposalAtomic = bal.spendableAtDisposalAtomic;
    const { ConcordiumGRPCNodeClient, credentials } = await import('@concordium/web-sdk/nodejs');
    const grpcHost =
      (network === 'ccd:testnet' ? opts.grpcHostTestnet : opts.grpcHostMainnet) ||
      process.env.AGENT_OS_CONCORDIUM_GRPC_HOST?.trim() ||
      DEFAULT_CONCORDIUM_GRPC_HOST[network];
    const grpcPort = opts.grpcPort ?? Number(process.env.AGENT_OS_CONCORDIUM_GRPC_PORT || 20000);
    const client = new ConcordiumGRPCNodeClient(grpcHost, grpcPort, credentials.createSsl());
    const info = (await client.getAccountInfo(AccountAddress.fromBase58(address))) as unknown as {
      accountThreshold?: number;
      accountCredentials?: Record<
        string,
        {
          value?: {
            contents?: {
              credentialPublicKeys?: {
                threshold?: number;
                keys?: Record<string, { verifyKey?: string }>;
              };
            };
          };
        }
      >;
    };
    const creds: ConcordiumAccountCredentialSnapshot['credentials'] = [];
    for (const [cIdxStr, credObj] of Object.entries(info?.accountCredentials || {})) {
      const cpk = credObj?.value?.contents?.credentialPublicKeys;
      if (!cpk) continue;
      const rawCredThreshold = cpk.threshold;
      const credThreshold =
        typeof rawCredThreshold === 'number' && Number.isInteger(rawCredThreshold) && rawCredThreshold >= 1
          ? rawCredThreshold
          : 0;
      const keys: Array<{ keyIndex: number; verifyKeyHex: string }> = [];
      for (const [kIdxStr, keyObj] of Object.entries(cpk.keys || {})) {
        if (typeof keyObj?.verifyKey === 'string') {
          keys.push({ keyIndex: Number(kIdxStr), verifyKeyHex: keyObj.verifyKey.toLowerCase() });
        }
      }
      creds.push({
        credentialIndex: Number(cIdxStr),
        threshold: credThreshold,
        keys,
      });
    }
    const rawAccountThreshold = info?.accountThreshold;
    const accountThreshold =
      typeof rawAccountThreshold === 'number' && Number.isInteger(rawAccountThreshold) && rawAccountThreshold >= 1
        ? rawAccountThreshold
        : 0;
    snapshot = {
      accountThreshold,
      credentials: creds,
    };
  }

  if (!snapshot || snapshot.credentials.length === 0) {
    return {
      verified: false,
      network,
      address,
      accountThreshold: 0,
      singleKeySufficient: false,
      spendableAtDisposalAtomic,
      reason: `Finalized Concordium account ${address} was not found or has no active credentials on ${network}.`,
    };
  }

  if (!Number.isInteger(snapshot.accountThreshold) || snapshot.accountThreshold < 1) {
    return {
      verified: false,
      network,
      address,
      accountThreshold: 0,
      singleKeySufficient: false,
      spendableAtDisposalAtomic,
      reason: `Finalized Concordium account ${address} is missing valid accountThreshold metadata on ${network}.`,
    };
  }

  for (const cred of snapshot.credentials) {
    if (!Number.isInteger(cred.threshold) || cred.threshold < 1) continue;
    for (const k of cred.keys) {
      if (k.verifyKeyHex.toLowerCase() === normKey) {
        const singleKeySufficient = snapshot.accountThreshold === 1 && cred.threshold === 1;
        return {
          verified: true,
          network,
          address,
          accountThreshold: snapshot.accountThreshold,
          credentialThreshold: cred.threshold,
          matchedCredentialIndex: cred.credentialIndex,
          matchedKeyIndex: k.keyIndex,
          singleKeySufficient,
          spendableAtDisposalAtomic,
          reason: singleKeySufficient
            ? `Verified finalized ${network} account ${address} (credential ${cred.credentialIndex}, key ${k.keyIndex}, threshold 1/1).`
            : `Matched key on finalized ${network} account ${address}, but account/credential threshold (${snapshot.accountThreshold}/${cred.threshold}) requires multi-sig.`,
        };
      }
    }
  }

  return {
    verified: false,
    network,
    address,
    accountThreshold: snapshot.accountThreshold,
    singleKeySufficient: false,
    spendableAtDisposalAtomic,
    reason: `Public key ${normKey.slice(0, 12)}… does not match any active finalized credential on ${address} (${network}).`,
  };
}
