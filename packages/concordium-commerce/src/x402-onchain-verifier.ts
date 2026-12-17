// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Fail-closed on-chain settlement verifier for Agent OS x402 paid services.
 *
 * Verifies BEFORE any seller API key or MCP tool is invoked that the submitted
 * `txHash` actually exists on-chain, is finalized & succeeded, transfers to the
 * quoted `payTo` recipient, carries >= the quoted atomic amount, and is fresh
 * (within `maxTxAgeMs`, preventing historical txHash replay from block explorers).
 */

import type { X402ParsedPaymentHeader, X402PaymentRail } from './x402-service-merchant.js';

export const X402_ONCHAIN_VERIFY_ERROR_CODES = {
  TX_HASH_REQUIRED: 'X402_PAYMENT_TX_HASH_REQUIRED',
  UNVERIFIED: 'X402_PAYMENT_ONCHAIN_UNVERIFIED',
  NOT_FINALIZED: 'X402_PAYMENT_NOT_FINALIZED',
  RECIPIENT_MISMATCH: 'X402_PAYMENT_RECIPIENT_MISMATCH',
  PAYER_MISMATCH: 'X402_PAYMENT_PAYER_MISMATCH',
  AMOUNT_INSUFFICIENT: 'X402_PAYMENT_AMOUNT_INSUFFICIENT',
  TX_TOO_OLD: 'X402_PAYMENT_TX_TOO_OLD',
  UNSUPPORTED_ASSET: 'X402_PAYMENT_UNSUPPORTED_ASSET',
  EVENT_INDEX_MISMATCH: 'X402_PAYMENT_EVENT_INDEX_MISMATCH',
  AMBIGUOUS_BATCH_EVENT: 'X402_PAYMENT_AMBIGUOUS_BATCH_EVENT',
  TX_LEVEL_ONLY: 'X402_PAYMENT_TX_LEVEL_ONLY',
} as const;

export type X402OnChainEvidenceType =
  | 'simple_transfer'
  | 'event_log'
  | 'parsed_instruction'
  | 'tx_balance_delta';

export interface X402OnChainVerifyResult {
  ok: true;
  txHash: string;
  network: string;
  asset: string;
  sender: string;
  recipient: string;
  amountAtomic: string;
  /** Authoritative verifier-proven on-chain payment event index (`0` for single-transfer/tx-level txs, exact `logIndex` / instruction index for batch txs). */
  verifiedEventIndex: number;
  /** Distinguishes exact event/instruction proof from aggregate transaction-level balance-delta evidence. */
  verifiedEvidenceType?: X402OnChainEvidenceType;
  /** Canonical per-event replay identifier (`<network>:<txHash>#<verifiedEventIndex>` or `#tx` for tx-level balance delta). */
  paymentEventKey?: string;
  blockHash?: string;
  blockTimeMs?: number;
  verifiedAt: string;
}

export interface X402OnChainVerifyParams {
  rail: X402PaymentRail;
  payment: X402ParsedPaymentHeader;
  fetchImpl?: typeof fetch;
  nowMs?: number;
  /** Maximum age of a finalized on-chain transfer accepted for a fresh x402 call (default: 15 min). */
  maxTxAgeMs?: number;
  env?: NodeJS.ProcessEnv;
}

export type X402OnChainVerifier = (params: X402OnChainVerifyParams) => Promise<X402OnChainVerifyResult>;

const DEFAULT_MAX_TX_AGE_MS = 15 * 60 * 1000;
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const SOLANA_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const EVM_PUBLIC_RPCS: Record<string, string> = {
  'eip155:1': 'https://ethereum-rpc.publicnode.com',
  'eip155:56': 'https://bsc-rpc.publicnode.com',
  'eip155:8453': 'https://mainnet.base.org',
  'eip155:137': 'https://polygon-bor-rpc.publicnode.com',
  'eip155:42161': 'https://arbitrum-one-rpc.publicnode.com',
  'eip155:10': 'https://optimism-rpc.publicnode.com',
};

const EVM_CANONICAL_TOKENS: Record<string, Record<string, { address: string; decimals: number }>> = {
  'eip155:1': {
    USDC: { address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 },
    USDT: { address: '0xdac17f958d2ee523a2206206994597c13d831ec7', decimals: 6 },
  },
  'eip155:56': {
    USDC: { address: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', decimals: 18 },
    USDT: { address: '0x55d398326f99059ff775485246999027b3197955', decimals: 18 },
  },
  'eip155:8453': {
    USDC: { address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', decimals: 6 },
  },
  'eip155:137': {
    USDC: { address: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', decimals: 6 },
    USDT: { address: '0xc2132d05d31c914a87c6611c10748aeb04b58e8f', decimals: 6 },
  },
  'eip155:42161': {
    USDC: { address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', decimals: 6 },
    USDT: { address: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', decimals: 6 },
  },
  'eip155:10': {
    USDC: { address: '0x0b2c639c533813f4aa9d7837caf62653d097ff85', decimals: 6 },
    USDT: { address: '0x94b008aa00579c1307b0ef2c499ad98a8ce58e58', decimals: 6 },
  },
};

/** Exact base-10 decimal string to integer base units (zero floating-point drift). */
export function decimalToBaseUnits(amountDisplay: string, decimals: number): bigint {
  const cleaned = String(amountDisplay || '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) {
    throw new Error(`${X402_ONCHAIN_VERIFY_ERROR_CODES.AMOUNT_INSUFFICIENT}: Invalid decimal amount "${amountDisplay}".`);
  }
  const [intPart, fracRaw = ''] = cleaned.split('.');
  const fracPadded = fracRaw.slice(0, decimals).padEnd(decimals, '0');
  return BigInt(intPart + fracPadded);
}

function stripConcordiumDid(raw?: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/^did:ccd:(?:mainnet|testnet):([1-9A-HJ-NP-Za-km-z]{40,60})$/);
  return m ? m[1] : s;
}

async function fetchJsonWithTimeout<T>(fetcher: typeof fetch, url: string, init?: RequestInit, timeoutMs = 10_000): Promise<{ ok: boolean; status: number; data: T | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetcher(url, { ...init, signal: controller.signal });
    const data = (await res.json().catch(() => null)) as T | null;
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(timer);
  }
}

async function verifyConcordiumOnChain(params: X402OnChainVerifyParams): Promise<X402OnChainVerifyResult> {
  const { rail, payment } = params;
  const fetcher = params.fetchImpl ?? fetch;
  const nowMs = params.nowMs ?? Date.now();
  const maxTxAgeMs = params.maxTxAgeMs ?? DEFAULT_MAX_TX_AGE_MS;
  const env = params.env ?? process.env;

  const txHash = String(payment.txHash || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(txHash)) {
    throw new Error(`${X402_ONCHAIN_VERIFY_ERROR_CODES.TX_HASH_REQUIRED}: Concordium x402 settlement requires a valid 64-hex finalized transaction hash.`);
  }

  const proxyBase = (
    rail.chain === 'ccd:testnet'
      ? env.AGENT_OS_CCD_TESTNET_PROXY_URL || 'https://wallet-proxy.testnet.concordium.com'
      : env.AGENT_OS_CCD_MAINNET_PROXY_URL || 'https://wallet-proxy.mainnet.concordium.software'
  ).replace(/\/+$/, '');

  const statusRes = await fetchJsonWithTimeout<{
    status?: string;
    outcome?: string;
    sender?: string;
    to?: string;
    amount?: string;
    blockHashes?: string[];
  }>(fetcher, `${proxyBase}/v0/submissionStatus/${txHash}`);

  if (!statusRes.ok || !statusRes.data) {
    throw new Error(`${X402_ONCHAIN_VERIFY_ERROR_CODES.UNVERIFIED}: Transaction "${txHash}" was not found on Concordium ${rail.chain}.`);
  }

  const sub = statusRes.data;
  if (sub.status !== 'finalized' || sub.outcome !== 'success') {
    throw new Error(
      `${X402_ONCHAIN_VERIFY_ERROR_CODES.NOT_FINALIZED}: Concordium tx "${txHash}" status="${sub.status || 'unknown'}" outcome="${sub.outcome || 'unknown'}" (must be finalized + success).`,
    );
  }

  const assetUpper = rail.asset.toUpperCase();
  if (assetUpper !== 'CCD') {
    throw new Error(
      `${X402_ONCHAIN_VERIFY_ERROR_CODES.UNSUPPORTED_ASSET}: Direct Concordium PLT (${assetUpper}) on-chain verification requires token transfer event verification; please pay in CCD or an EVM/Solana rail until PLT transfer verification is enabled.`,
    );
  }

  if (sub.to !== rail.payTo) {
    throw new Error(
      `${X402_ONCHAIN_VERIFY_ERROR_CODES.RECIPIENT_MISMATCH}: Concordium tx recipient "${sub.to || 'unknown'}" does not match quoted payTo "${rail.payTo}".`,
    );
  }

  const claimedPayer = stripConcordiumDid(payment.payer);
  if (claimedPayer && claimedPayer !== 'anonymous-x402-payer' && sub.sender && sub.sender !== claimedPayer) {
    throw new Error(
      `${X402_ONCHAIN_VERIFY_ERROR_CODES.PAYER_MISMATCH}: Concordium tx sender "${sub.sender}" does not match claimed payer "${claimedPayer}".`,
    );
  }

  const expectedMicroCcd = decimalToBaseUnits(rail.amountDisplay, 6);
  const actualMicroCcd = BigInt(String(sub.amount || '0'));
  if (actualMicroCcd <= 0n || actualMicroCcd < expectedMicroCcd) {
    throw new Error(
      `${X402_ONCHAIN_VERIFY_ERROR_CODES.AMOUNT_INSUFFICIENT}: Concordium tx transferred ${actualMicroCcd.toString()} microCCD, below required ${expectedMicroCcd.toString()} microCCD (${rail.amountDisplay} CCD).`,
    );
  }

  // Anti-historical-tx replay freshness check via recipient's recent finalized transactions
  const fetchRecentTxs = async () =>
    fetchJsonWithTimeout<{
      transactions?: Array<{
        transactionHash?: string;
        blockTime?: number;
        blockHash?: string;
        details?: { outcome?: string; memo?: string; transferDestination?: string; transferAmount?: string };
      }>;
    }>(fetcher, `${proxyBase}/v3/accTransactions/${encodeURIComponent(rail.payTo)}?limit=25&order=descending`);

  let recent = await fetchRecentTxs();
  let matched = recent.data?.transactions?.find((t) => String(t.transactionHash || '').toLowerCase() === txHash);
  if (!matched && params.fetchImpl === undefined) {
    // Wallet proxy indexer can lag submissionStatus finality by ~1s; retry once before failing closed.
    await new Promise((r) => setTimeout(r, 1500));
    recent = await fetchRecentTxs();
    matched = recent.data?.transactions?.find((t) => String(t.transactionHash || '').toLowerCase() === txHash);
  }

  if (!matched || typeof matched.blockTime !== 'number') {
    throw new Error(
      `${X402_ONCHAIN_VERIFY_ERROR_CODES.TX_TOO_OLD}: Concordium tx "${txHash}" was not found among the 25 most recent finalized transfers to ${rail.payTo} (stale or unindexed tx refused).`,
    );
  }

  const blockTimeMs = Math.round(matched.blockTime * 1000);
  if (nowMs - blockTimeMs > maxTxAgeMs) {
    throw new Error(
      `${X402_ONCHAIN_VERIFY_ERROR_CODES.TX_TOO_OLD}: Concordium tx "${txHash}" finalized at ${new Date(blockTimeMs).toISOString()}, older than the ${Math.round(maxTxAgeMs / 60000)}-minute settlement window.`,
    );
  }

  if (payment.txEventIndex !== undefined && payment.txEventIndex !== 0) {
    throw new Error(
      `${X402_ONCHAIN_VERIFY_ERROR_CODES.EVENT_INDEX_MISMATCH}: Concordium simpleTransfer tx "${txHash}" has only event index 0 (requested txEventIndex=${payment.txEventIndex}).`,
    );
  }

  return {
    ok: true,
    txHash,
    network: rail.chain,
    asset: assetUpper,
    sender: sub.sender || claimedPayer || 'concordium-account',
    recipient: rail.payTo,
    amountAtomic: actualMicroCcd.toString(),
    verifiedEventIndex: 0,
    verifiedEvidenceType: 'simple_transfer',
    paymentEventKey: `${rail.chain}:${txHash}#0`,
    blockHash: matched.blockHash || sub.blockHashes?.[0],
    blockTimeMs,
    verifiedAt: new Date(nowMs).toISOString(),
  };
}

async function evmRpcCall<T>(fetcher: typeof fetch, rpcUrl: string, method: string, rpcParams: unknown[]): Promise<T | null> {
  const res = await fetchJsonWithTimeout<{ result?: T; error?: { message?: string } }>(fetcher, rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: rpcParams }),
  });
  if (!res.ok || !res.data || res.data.error) return null;
  return (res.data.result ?? null) as T | null;
}

async function verifyEvmOnChain(params: X402OnChainVerifyParams): Promise<X402OnChainVerifyResult> {
  const { rail, payment } = params;
  const fetcher = params.fetchImpl ?? fetch;
  const nowMs = params.nowMs ?? Date.now();
  const maxTxAgeMs = params.maxTxAgeMs ?? DEFAULT_MAX_TX_AGE_MS;
  const env = params.env ?? process.env;

  const txHash = String(payment.txHash || '').trim().toLowerCase();
  if (!/^0x[a-f0-9]{64}$/.test(txHash)) {
    throw new Error(`${X402_ONCHAIN_VERIFY_ERROR_CODES.TX_HASH_REQUIRED}: EVM x402 settlement requires a valid 0x-prefixed 64-hex transaction hash.`);
  }

  const envRpcKey = `AGENT_OS_EVM_RPC_${rail.chain.replace('eip155:', '')}`;
  const rpcUrl = env[envRpcKey] || EVM_PUBLIC_RPCS[rail.chain];
  if (!rpcUrl) {
    throw new Error(`${X402_ONCHAIN_VERIFY_ERROR_CODES.UNVERIFIED}: No RPC endpoint configured for EVM network ${rail.chain}.`);
  }

  const receipt = await evmRpcCall<{
    status?: string;
    from?: string;
    to?: string;
    blockHash?: string;
    logs?: Array<{ address?: string; topics?: string[]; data?: string; logIndex?: string | number }>;
  }>(fetcher, rpcUrl, 'eth_getTransactionReceipt', [txHash]);

  if (!receipt || receipt.status !== '0x1') {
    throw new Error(
      `${X402_ONCHAIN_VERIFY_ERROR_CODES.NOT_FINALIZED}: EVM tx "${txHash}" on ${rail.chain} is not confirmed with status 0x1.`,
    );
  }

  if (receipt.blockHash) {
    const block = await evmRpcCall<{ timestamp?: string }>(fetcher, rpcUrl, 'eth_getBlockByHash', [receipt.blockHash, false]);
    if (!block?.timestamp) {
      throw new Error(`${X402_ONCHAIN_VERIFY_ERROR_CODES.UNVERIFIED}: Could not verify block timestamp for EVM tx "${txHash}".`);
    }
    const blockTimeMs = Number(BigInt(block.timestamp)) * 1000;
    if (nowMs - blockTimeMs > maxTxAgeMs) {
      throw new Error(
        `${X402_ONCHAIN_VERIFY_ERROR_CODES.TX_TOO_OLD}: EVM tx "${txHash}" was mined at ${new Date(blockTimeMs).toISOString()}, outside the ${Math.round(maxTxAgeMs / 60000)}-minute settlement window.`,
      );
    }
  }

  const expectedPayTo = rail.payTo.toLowerCase();
  const assetUpper = rail.asset.toUpperCase();
  const isNative = assetUpper === 'ETH' || assetUpper === 'BNB' || assetUpper === 'POL' || assetUpper === 'MATIC';

  if (isNative) {
    if (payment.txEventIndex !== undefined && payment.txEventIndex !== 0) {
      throw new Error(
        `${X402_ONCHAIN_VERIFY_ERROR_CODES.EVENT_INDEX_MISMATCH}: EVM native transfer tx "${txHash}" has only event index 0 (requested txEventIndex=${payment.txEventIndex}).`,
      );
    }
    const tx = await evmRpcCall<{ from?: string; to?: string; value?: string }>(fetcher, rpcUrl, 'eth_getTransactionByHash', [txHash]);
    if (!tx || !tx.to || tx.to.toLowerCase() !== expectedPayTo) {
      throw new Error(
        `${X402_ONCHAIN_VERIFY_ERROR_CODES.RECIPIENT_MISMATCH}: EVM native transfer recipient "${tx?.to || 'unknown'}" does not match payTo "${rail.payTo}".`,
      );
    }
    const actualSender = (tx.from || receipt.from || '').toLowerCase();
    const claimedEvmPayer = typeof payment.payer === 'string' ? payment.payer.trim().toLowerCase() : '';
    if (/^0x[a-f0-9]{40}$/.test(claimedEvmPayer) && actualSender && actualSender !== claimedEvmPayer) {
      throw new Error(
        `${X402_ONCHAIN_VERIFY_ERROR_CODES.PAYER_MISMATCH}: EVM tx sender "${actualSender}" does not match claimed payer "${claimedEvmPayer}".`,
      );
    }
    const expectedWei = decimalToBaseUnits(rail.amountDisplay, 18);
    const actualWei = BigInt(tx.value || '0x0');
    if (actualWei <= 0n || actualWei < expectedWei) {
      throw new Error(
        `${X402_ONCHAIN_VERIFY_ERROR_CODES.AMOUNT_INSUFFICIENT}: EVM tx value ${actualWei.toString()} wei is below required ${expectedWei.toString()} wei (${rail.amountDisplay} ${assetUpper}).`,
      );
    }
    return {
      ok: true,
      txHash,
      network: rail.chain,
      asset: assetUpper,
      sender: tx.from || receipt.from || payment.payer || 'evm-account',
      recipient: rail.payTo,
      amountAtomic: actualWei.toString(),
      verifiedEventIndex: 0,
      verifiedEvidenceType: 'simple_transfer',
      paymentEventKey: `${rail.chain}:${txHash}#0`,
      blockHash: receipt.blockHash,
      verifiedAt: new Date(nowMs).toISOString(),
    };
  }

  const tokenSpec = EVM_CANONICAL_TOKENS[rail.chain]?.[assetUpper];
  if (!tokenSpec) {
    throw new Error(`${X402_ONCHAIN_VERIFY_ERROR_CODES.UNSUPPORTED_ASSET}: Unsupported ERC-20 asset "${assetUpper}" on ${rail.chain}.`);
  }

  const expectedBase = decimalToBaseUnits(rail.amountDisplay, tokenSpec.decimals);
  const claimedEvmPayer = typeof payment.payer === 'string' ? payment.payer.trim().toLowerCase() : '';
  const enforcePayerMatch = /^0x[a-f0-9]{40}$/.test(claimedEvmPayer);
  const matchingTransfers: Array<{ eventIndex: number; from: string; amount: bigint }> = [];
  const logs = receipt.logs ?? [];
  for (let i = 0; i < logs.length; i++) {
    const log = logs[i];
    if (!log || !log.address || log.address.toLowerCase() !== tokenSpec.address) continue;
    if (!Array.isArray(log.topics) || log.topics.length < 3) continue;
    if (log.topics[0].toLowerCase() !== ERC20_TRANSFER_TOPIC) continue;
    const logTo = `0x${log.topics[2].slice(-40).toLowerCase()}`;
    if (logTo !== expectedPayTo) continue;
    const logFrom = `0x${log.topics[1].slice(-40).toLowerCase()}`;
    if (enforcePayerMatch && logFrom !== claimedEvmPayer) continue;
    const amt = BigInt(log.data || '0x0');
    if (amt < expectedBase) continue;
    let eventIndex = i;
    if (typeof log.logIndex === 'number' && Number.isInteger(log.logIndex) && log.logIndex >= 0) {
      eventIndex = log.logIndex;
    } else if (typeof log.logIndex === 'string' && log.logIndex.trim()) {
      const parsedIdx = Number(BigInt(log.logIndex.trim()));
      if (Number.isInteger(parsedIdx) && parsedIdx >= 0) eventIndex = parsedIdx;
    }
    matchingTransfers.push({ eventIndex, from: logFrom, amount: amt });
  }

  let matchedTransfer: { eventIndex: number; from: string; amount: bigint } | null = null;
  if (payment.txEventIndex !== undefined) {
    matchedTransfer = matchingTransfers.find((t) => t.eventIndex === payment.txEventIndex) ?? null;
    if (!matchedTransfer) {
      throw new Error(
        `${X402_ONCHAIN_VERIFY_ERROR_CODES.EVENT_INDEX_MISMATCH}: No verified ${assetUpper} Transfer log at txEventIndex=${payment.txEventIndex} (>= ${rail.amountDisplay} to ${rail.payTo}${enforcePayerMatch ? ` from ${claimedEvmPayer}` : ''}) found in EVM tx "${txHash}".`,
      );
    }
  } else {
    if (matchingTransfers.length === 0) {
      throw new Error(
        `${X402_ONCHAIN_VERIFY_ERROR_CODES.RECIPIENT_MISMATCH}: No verified ${assetUpper} Transfer log >= ${rail.amountDisplay} to ${rail.payTo} found in EVM tx "${txHash}".`,
      );
    }
    if (matchingTransfers.length > 1) {
      throw new Error(
        `${X402_ONCHAIN_VERIFY_ERROR_CODES.AMBIGUOUS_BATCH_EVENT}: EVM tx "${txHash}" contains ${matchingTransfers.length} matching ${assetUpper} Transfer logs to ${rail.payTo}; specify exact txEventIndex (${matchingTransfers.map((t) => t.eventIndex).join(', ')}).`,
      );
    }
    matchedTransfer = matchingTransfers[0]!;
  }

  return {
    ok: true,
    txHash,
    network: rail.chain,
    asset: assetUpper,
    sender: matchedTransfer.from,
    recipient: rail.payTo,
    amountAtomic: matchedTransfer.amount.toString(),
    verifiedEventIndex: matchedTransfer.eventIndex,
    verifiedEvidenceType: 'event_log',
    paymentEventKey: `${rail.chain}:${txHash}#${matchedTransfer.eventIndex}`,
    blockHash: receipt.blockHash,
    verifiedAt: new Date(nowMs).toISOString(),
  };
}

async function verifySolanaOnChain(params: X402OnChainVerifyParams): Promise<X402OnChainVerifyResult> {
  const { rail, payment } = params;
  const fetcher = params.fetchImpl ?? fetch;
  const nowMs = params.nowMs ?? Date.now();
  const maxTxAgeMs = params.maxTxAgeMs ?? DEFAULT_MAX_TX_AGE_MS;
  const env = params.env ?? process.env;

  const sig = String(payment.txHash || '').trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,96}$/.test(sig)) {
    throw new Error(`${X402_ONCHAIN_VERIFY_ERROR_CODES.TX_HASH_REQUIRED}: Solana x402 settlement requires a valid base58 finalized transaction signature.`);
  }

  const rpcCandidates = env.AGENT_OS_SOLANA_RPC_URL
    ? [env.AGENT_OS_SOLANA_RPC_URL]
    : ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'];
  let tx: {
    blockTime?: number | null;
    meta?: {
      err: unknown;
      preBalances?: number[];
      postBalances?: number[];
      preTokenBalances?: Array<{ accountIndex?: number; owner?: string; mint?: string; uiTokenAmount?: { amount?: string } }>;
      postTokenBalances?: Array<{ accountIndex?: number; owner?: string; mint?: string; uiTokenAmount?: { amount?: string } }>;
      innerInstructions?: Array<{
        instructions?: Array<{ program?: string; parsed?: { type?: string; info?: Record<string, unknown> } }>;
      }>;
    };
    transaction?: {
      message?: {
        accountKeys?: Array<string | { pubkey?: string }>;
        instructions?: Array<{ program?: string; parsed?: { type?: string; info?: Record<string, unknown> } }>;
      };
    };
  } | null = null;
  for (const rpcUrl of rpcCandidates) {
    tx = await evmRpcCall(fetcher, rpcUrl, 'getTransaction', [
      sig,
      { encoding: 'jsonParsed', commitment: 'finalized', maxSupportedTransactionVersion: 0 },
    ]);
    if (tx) break;
  }

  if (!tx || !tx.meta || tx.meta.err !== null) {
    throw new Error(`${X402_ONCHAIN_VERIFY_ERROR_CODES.NOT_FINALIZED}: Solana transaction "${sig}" is not finalized or failed.`);
  }

  if (typeof tx.blockTime !== 'number' || nowMs - tx.blockTime * 1000 > maxTxAgeMs) {
    throw new Error(`${X402_ONCHAIN_VERIFY_ERROR_CODES.TX_TOO_OLD}: Solana transaction "${sig}" is outside the ${Math.round(maxTxAgeMs / 60000)}-minute settlement window.`);
  }

  const keys = (tx.transaction?.message?.accountKeys ?? []).map((k) => (typeof k === 'string' ? k : k.pubkey || ''));
  const allParsedInstructions: Array<{ program?: string; parsed?: { type?: string; info?: Record<string, unknown> } }> = [
    ...(tx.transaction?.message?.instructions ?? []),
    ...(tx.meta.innerInstructions ?? []).flatMap((group) => group.instructions ?? []),
  ];
  const claimedSolPayer =
    typeof payment.payer === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,48}$/.test(payment.payer.trim())
      ? payment.payer.trim()
      : '';
  const assetUpper = rail.asset.toUpperCase();
  if (assetUpper === 'SOL') {
    const expectedLamports = decimalToBaseUnits(rail.amountDisplay, 9);
    const matchedSolTransfers: Array<{ eventIndex: number; sender: string; amount: bigint }> = [];
    for (let i = 0; i < allParsedInstructions.length; i++) {
      const ix = allParsedInstructions[i];
      if (ix?.program !== 'system' || ix.parsed?.type !== 'transfer') continue;
      const info = ix.parsed.info ?? {};
      const dest = String(info.destination || '');
      const src = String(info.source || '');
      const lamports = BigInt(String(info.lamports ?? '0'));
      if (dest !== rail.payTo || lamports < expectedLamports) continue;
      if (claimedSolPayer && src && src !== claimedSolPayer) continue;
      matchedSolTransfers.push({ eventIndex: i, sender: src || keys[0] || 'solana-account', amount: lamports });
    }
    if (matchedSolTransfers.length > 0) {
      let chosen: { eventIndex: number; sender: string; amount: bigint } | null = null;
      if (payment.txEventIndex !== undefined) {
        chosen = matchedSolTransfers.find((t) => t.eventIndex === payment.txEventIndex) ?? null;
        if (!chosen) {
          throw new Error(
            `${X402_ONCHAIN_VERIFY_ERROR_CODES.EVENT_INDEX_MISMATCH}: No verified Solana SOL transfer instruction at txEventIndex=${payment.txEventIndex} in tx "${sig}".`,
          );
        }
      } else if (matchedSolTransfers.length > 1) {
        throw new Error(
          `${X402_ONCHAIN_VERIFY_ERROR_CODES.AMBIGUOUS_BATCH_EVENT}: Solana tx "${sig}" contains ${matchedSolTransfers.length} matching SOL transfers to ${rail.payTo}; specify exact txEventIndex.`,
        );
      } else {
        chosen = matchedSolTransfers[0]!;
      }
      return {
        ok: true,
        txHash: sig,
        network: rail.chain,
        asset: 'SOL',
        sender: chosen.sender,
        recipient: rail.payTo,
        amountAtomic: chosen.amount.toString(),
        verifiedEventIndex: chosen.eventIndex,
        verifiedEvidenceType: 'parsed_instruction',
        paymentEventKey: `${rail.chain}:${sig}#${chosen.eventIndex}`,
        blockTimeMs: tx.blockTime * 1000,
        verifiedAt: new Date(nowMs).toISOString(),
      };
    }

    if (payment.txEventIndex !== undefined && payment.txEventIndex !== 0) {
      throw new Error(
        `${X402_ONCHAIN_VERIFY_ERROR_CODES.TX_LEVEL_ONLY}: Solana SOL tx "${sig}" has only aggregate balance-delta evidence (no parsed instruction at txEventIndex=${payment.txEventIndex}).`,
      );
    }
    const idx = keys.indexOf(rail.payTo);
    if (idx < 0) {
      throw new Error(`${X402_ONCHAIN_VERIFY_ERROR_CODES.RECIPIENT_MISMATCH}: Solana payTo "${rail.payTo}" not found in transaction accounts.`);
    }
    const delta = BigInt((tx.meta.postBalances?.[idx] ?? 0) - (tx.meta.preBalances?.[idx] ?? 0));
    if (delta < expectedLamports) {
      throw new Error(`${X402_ONCHAIN_VERIFY_ERROR_CODES.AMOUNT_INSUFFICIENT}: Solana SOL transfer delta ${delta.toString()} < required ${expectedLamports.toString()} lamports.`);
    }
    return {
      ok: true,
      txHash: sig,
      network: rail.chain,
      asset: 'SOL',
      sender: keys[0] || payment.payer || 'solana-account',
      recipient: rail.payTo,
      amountAtomic: delta.toString(),
      verifiedEventIndex: 0,
      verifiedEvidenceType: 'tx_balance_delta',
      paymentEventKey: `${rail.chain}:${sig}#tx`,
      blockTimeMs: tx.blockTime * 1000,
      verifiedAt: new Date(nowMs).toISOString(),
    };
  }

  if (assetUpper === 'USDC') {
    const expected = decimalToBaseUnits(rail.amountDisplay, 6);
    const recipientTokenAccounts = new Set<string>([rail.payTo]);
    for (const b of [...(tx.meta.preTokenBalances ?? []), ...(tx.meta.postTokenBalances ?? [])]) {
      if (b.mint === SOLANA_USDC_MINT && b.owner === rail.payTo && typeof b.accountIndex === 'number' && keys[b.accountIndex]) {
        recipientTokenAccounts.add(keys[b.accountIndex]!);
      }
    }
    const matchedUsdcTransfers: Array<{ eventIndex: number; sender: string; amount: bigint }> = [];
    for (let i = 0; i < allParsedInstructions.length; i++) {
      const ix = allParsedInstructions[i];
      if (ix?.program !== 'spl-token') continue;
      if (ix.parsed?.type !== 'transfer' && ix.parsed?.type !== 'transferChecked') continue;
      const info = ix.parsed.info ?? {};
      if (info.mint && String(info.mint) !== SOLANA_USDC_MINT) continue;
      const dest = String(info.destination || '');
      if (!recipientTokenAccounts.has(dest)) continue;
      const authority = String(info.authority || info.source || '');
      if (claimedSolPayer && authority && authority !== claimedSolPayer) continue;
      const rawAmt =
        typeof (info.tokenAmount as { amount?: string } | undefined)?.amount === 'string'
          ? (info.tokenAmount as { amount: string }).amount
          : String(info.amount ?? '0');
      const amt = BigInt(rawAmt);
      if (amt < expected) continue;
      matchedUsdcTransfers.push({ eventIndex: i, sender: authority || keys[0] || 'solana-account', amount: amt });
    }
    if (matchedUsdcTransfers.length > 0) {
      let chosen: { eventIndex: number; sender: string; amount: bigint } | null = null;
      if (payment.txEventIndex !== undefined) {
        chosen = matchedUsdcTransfers.find((t) => t.eventIndex === payment.txEventIndex) ?? null;
        if (!chosen) {
          throw new Error(
            `${X402_ONCHAIN_VERIFY_ERROR_CODES.EVENT_INDEX_MISMATCH}: No verified Solana USDC transfer instruction at txEventIndex=${payment.txEventIndex} in tx "${sig}".`,
          );
        }
      } else if (matchedUsdcTransfers.length > 1) {
        throw new Error(
          `${X402_ONCHAIN_VERIFY_ERROR_CODES.AMBIGUOUS_BATCH_EVENT}: Solana tx "${sig}" contains ${matchedUsdcTransfers.length} matching USDC transfers to ${rail.payTo}; specify exact txEventIndex.`,
        );
      } else {
        chosen = matchedUsdcTransfers[0]!;
      }
      return {
        ok: true,
        txHash: sig,
        network: rail.chain,
        asset: 'USDC',
        sender: chosen.sender,
        recipient: rail.payTo,
        amountAtomic: chosen.amount.toString(),
        verifiedEventIndex: chosen.eventIndex,
        verifiedEvidenceType: 'parsed_instruction',
        paymentEventKey: `${rail.chain}:${sig}#${chosen.eventIndex}`,
        blockTimeMs: tx.blockTime * 1000,
        verifiedAt: new Date(nowMs).toISOString(),
      };
    }

    if (payment.txEventIndex !== undefined && payment.txEventIndex !== 0) {
      throw new Error(
        `${X402_ONCHAIN_VERIFY_ERROR_CODES.TX_LEVEL_ONLY}: Solana USDC tx "${sig}" has only aggregate token-balance-delta evidence (no parsed instruction at txEventIndex=${payment.txEventIndex}).`,
      );
    }
    const matchesRecipient = (b: { accountIndex?: number; owner?: string; mint?: string }) =>
      b.mint === SOLANA_USDC_MINT &&
      (b.owner === rail.payTo || (typeof b.accountIndex === 'number' && keys[b.accountIndex] === rail.payTo));
    const pre = (tx.meta.preTokenBalances ?? []).find(matchesRecipient);
    const post = (tx.meta.postTokenBalances ?? []).find(matchesRecipient);
    const delta = BigInt(post?.uiTokenAmount?.amount || '0') - BigInt(pre?.uiTokenAmount?.amount || '0');
    if (delta < expected) {
      throw new Error(`${X402_ONCHAIN_VERIFY_ERROR_CODES.AMOUNT_INSUFFICIENT}: Solana USDC transfer delta ${delta.toString()} < required ${expected.toString()}.`);
    }
    return {
      ok: true,
      txHash: sig,
      network: rail.chain,
      asset: 'USDC',
      sender: keys[0] || payment.payer || 'solana-account',
      recipient: rail.payTo,
      amountAtomic: delta.toString(),
      verifiedEventIndex: 0,
      verifiedEvidenceType: 'tx_balance_delta',
      paymentEventKey: `${rail.chain}:${sig}#tx`,
      blockTimeMs: tx.blockTime * 1000,
      verifiedAt: new Date(nowMs).toISOString(),
    };
  }

  throw new Error(`${X402_ONCHAIN_VERIFY_ERROR_CODES.UNSUPPORTED_ASSET}: Unsupported Solana asset "${assetUpper}".`);
}

/**
 * Default production fail-closed on-chain verifier for Concordium, EVM, and Solana x402 payments.
 */
export async function verifyX402PaymentOnChain(params: X402OnChainVerifyParams): Promise<X402OnChainVerifyResult> {
  const chain = params.rail.chain.toLowerCase();
  if (chain.startsWith('ccd:')) return verifyConcordiumOnChain(params);
  if (chain.startsWith('eip155:')) return verifyEvmOnChain(params);
  if (chain.startsWith('solana:')) return verifySolanaOnChain(params);
  throw new Error(`${X402_ONCHAIN_VERIFY_ERROR_CODES.UNVERIFIED}: Unsupported settlement network "${params.rail.chain}".`);
}
