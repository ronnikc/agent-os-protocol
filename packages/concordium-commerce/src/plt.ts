// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Protocol-Level Token (PLT) inspection, allow/deny/pause eligibility checks,
 * and unified finalized-transfer verification for native CCD and PLT assets.
 */

import {
  AccountAddress,
  TransactionEventTag,
  TransactionKindString,
  type AccountInfo,
  type BlockItemSummary,
  type TokenAccountInfo,
  type TokenEvent,
  type TokenTransferEvent,
} from '@concordium/web-sdk';
import {
  Cbor,
  TokenId,
  type TokenInfo,
  type TokenModuleAccountState,
  type TokenModuleState,
} from '@concordium/web-sdk/plt';

export interface PltNodeReader {
  getTokenInfo(tokenId: TokenId.Type): Promise<TokenInfo>;
  getAccountInfo(address: AccountAddress.Type): Promise<Pick<AccountInfo, 'accountTokens'>>;
  getTokenList?(): AsyncIterable<TokenId.Type>;
}

export interface PltTokenSummary {
  tokenId: string;
  decimals: number;
  name?: string;
  paused: boolean;
  hasAllowList: boolean;
  hasDenyList: boolean;
}

export type PltEligibilityReason =
  | 'token_not_found'
  | 'token_paused'
  | 'account_denied'
  | 'account_not_allowed';

export interface PltAccountEligibility {
  tokenId: string;
  account: string;
  eligible: boolean;
  reason?: PltEligibilityReason;
  balance?: string;
  token?: PltTokenSummary;
}

export interface ExpectedFinalizedTransfer {
  payer: string;
  recipient: string;
  sponsor: string;
  asset: string;
  amount: string;
  /** Optional lowercase hex string expected to match or appear inside the transaction memo. */
  memoHex?: string;
}

function decodeModuleState<T extends Record<string, unknown>>(cbor: Cbor.Type | undefined): T {
  if (!cbor) return {} as T;
  try {
    const decoded = Cbor.decode(cbor);
    if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
      return decoded as T;
    }
    return {} as T;
  } catch {
    return {} as T;
  }
}

export function summarizePltToken(info: TokenInfo): PltTokenSummary {
  const state = decodeModuleState<TokenModuleState>(info.state.moduleState);
  return {
    tokenId: info.id.toString(),
    decimals: info.state.decimals,
    name: typeof state.name === 'string' ? state.name : undefined,
    paused: Boolean(state.paused),
    hasAllowList: Boolean(state.allowList),
    hasDenyList: Boolean(state.denyList),
  };
}

export async function inspectPltToken(node: Pick<PltNodeReader, 'getTokenInfo'>, tokenId: string): Promise<PltTokenSummary> {
  const id = TokenId.fromString(tokenId);
  const info = await node.getTokenInfo(id);
  return summarizePltToken(info);
}

/**
 * Checks whether `accountAddress` can participate in transfers for a PLT `tokenId`
 * (verifying token existence, pause flag, deny list, and allow list).
 */
export async function checkPltAccountEligibility(
  node: PltNodeReader,
  tokenId: string,
  accountAddress: string,
): Promise<PltAccountEligibility> {
  const parsedAccount = AccountAddress.fromBase58(accountAddress);
  let token: PltTokenSummary;
  try {
    token = await inspectPltToken(node, tokenId);
  } catch {
    return {
      tokenId,
      account: parsedAccount.address,
      eligible: false,
      reason: 'token_not_found',
    };
  }

  if (token.paused) {
    return {
      tokenId: token.tokenId,
      account: parsedAccount.address,
      eligible: false,
      reason: 'token_paused',
      token,
    };
  }

  let accountInfo: Pick<AccountInfo, 'accountTokens'> | undefined;
  try {
    accountInfo = await node.getAccountInfo(parsedAccount);
  } catch {
    // If an account does not yet exist on chain or cannot be queried, allow-listed tokens fail closed.
    if (token.hasAllowList) {
      return {
        tokenId: token.tokenId,
        account: parsedAccount.address,
        eligible: false,
        reason: 'account_not_allowed',
        token,
      };
    }
    return {
      tokenId: token.tokenId,
      account: parsedAccount.address,
      eligible: true,
      token,
    };
  }

  const entry: TokenAccountInfo | undefined = (accountInfo.accountTokens ?? []).find(
    (item) => item.id.toString() === token.tokenId,
  );
  const accountState = decodeModuleState<TokenModuleAccountState>(entry?.state?.moduleState);
  const balance = entry?.state?.balance?.value?.toString();

  if (token.hasDenyList && accountState.denyList === true) {
    return {
      tokenId: token.tokenId,
      account: parsedAccount.address,
      eligible: false,
      reason: 'account_denied',
      balance,
      token,
    };
  }

  if (token.hasAllowList && accountState.allowList !== true) {
    return {
      tokenId: token.tokenId,
      account: parsedAccount.address,
      eligible: false,
      reason: 'account_not_allowed',
      balance,
      token,
    };
  }

  return {
    tokenId: token.tokenId,
    account: parsedAccount.address,
    eligible: true,
    balance,
    token,
  };
}

/**
 * Checks a `payTo` address across a set of PLT token IDs (or all tokens listed on the node).
 */
export async function checkPayToTokens(
  node: PltNodeReader,
  payTo: string,
  tokenIds?: string[],
): Promise<PltAccountEligibility[]> {
  const targets = tokenIds ? [...tokenIds] : [];
  if (!tokenIds && node.getTokenList) {
    for await (const id of node.getTokenList()) {
      targets.push(id.toString());
    }
  }
  const results: PltAccountEligibility[] = [];
  for (const tokenId of targets) {
    if (tokenId === 'CCD') continue;
    results.push(await checkPltAccountEligibility(node, tokenId, payTo));
  }
  return results;
}

function normalizeHex(hex: string): string {
  return hex.trim().replace(/^0x/i, '').toLowerCase();
}

function matchesExpectedMemo(actualHex: string | undefined, expectedMemoHex: string | undefined): boolean {
  if (!expectedMemoHex) return true;
  if (!actualHex) return false;
  const actual = normalizeHex(actualHex);
  const expected = normalizeHex(expectedMemoHex);
  return actual === expected || actual.includes(expected);
}

function isTokenTransferEvent(event: unknown): event is TokenTransferEvent {
  return Boolean(
    event &&
      typeof event === 'object' &&
      (event as TokenEvent).tag === TransactionEventTag.TokenTransfer,
  );
}

/**
 * Verifies a finalized Concordium BlockItemSummary against expected x402 settlement parameters.
 * Supports:
 * - Native CCD (`Transfer` and `TransferWithMemo`)
 * - Protocol-Level Tokens (`TokenUpdate` containing a matching `TokenTransferEvent`)
 */
export function verifyFinalizedTransferSummary(
  summary: BlockItemSummary | null | undefined,
  expected: ExpectedFinalizedTransfer,
): boolean {
  if (!summary || !('transactionType' in summary) || !('sender' in summary)) return false;

  const expectedAmount = BigInt(expected.amount);
  const payer = AccountAddress.fromBase58(expected.payer);
  const recipient = AccountAddress.fromBase58(expected.recipient);
  const sponsor = AccountAddress.fromBase58(expected.sponsor);

  if (!AccountAddress.equals(summary.sender, payer)) return false;
  if (!summary.sponsor || !AccountAddress.equals(summary.sponsor.sponsor, sponsor)) return false;
  if (summary.sponsor.cost.microCcdAmount <= 0n) return false;

  if (expected.asset === 'CCD') {
    if (summary.transactionType === TransactionKindString.Transfer) {
      if (expected.memoHex) return false;
      return (
        AccountAddress.equals(summary.transfer.to, recipient) &&
        summary.transfer.amount.microCcdAmount === expectedAmount
      );
    }
    if (summary.transactionType === TransactionKindString.TransferWithMemo) {
      const memoHex = summary.memo?.memo ? Buffer.from(summary.memo.memo).toString('hex') : undefined;
      return (
        AccountAddress.equals(summary.transfer.to, recipient) &&
        summary.transfer.amount.microCcdAmount === expectedAmount &&
        matchesExpectedMemo(memoHex, expected.memoHex)
      );
    }
    return false;
  }

  if (summary.transactionType !== TransactionKindString.TokenUpdate) return false;
  const events = Array.isArray(summary.events) ? summary.events : [];
  for (const event of events) {
    if (!isTokenTransferEvent(event)) continue;
    if (event.tokenId.toString() !== expected.asset) continue;
    if (!event.from || !event.to) continue;
    if (!AccountAddress.equals(event.from.address, payer)) continue;
    if (!AccountAddress.equals(event.to.address, recipient)) continue;
    if (event.amount.value !== expectedAmount) continue;
    const memoHex = event.memo?.content ? Buffer.from(event.memo.content).toString('hex') : undefined;
    if (!matchesExpectedMemo(memoHex, expected.memoHex)) continue;
    return true;
  }

  return false;
}
