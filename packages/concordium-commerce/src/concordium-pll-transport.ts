// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live Concordium Protocol-Level Locking (PLL) Escrow Transport & Fizzl Live
 * `/delivery/:tx` + Daily Mainnet Anchor Verification Harness (`AO-28D`).
 *
 * Architectural Stance:
 * - Zero custom Rust/WASM smart contracts (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`).
 * - Implements `PllEscrowTransport` cleanly behind an injectable `ConcordiumPllRpcAdapter`
 *   so live Concordium PLL Testnet/Mainnet transactions (post-Jan 27, 2027) and live Fizzl
 *   `/delivery/:tx` proofs (post-Dec 16, 2026) plug in with zero changes to Agent OS core,
 *   while deterministic CI replay fixtures keep CI 100% reproducible without network flakiness.
 */

import { createHash } from 'node:crypto';
import {
  computeRequestTermsDigest,
  verifyDecisionReceipt,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import {
  computeEscrowOnChainCommitment,
  encodeEscrowArbitrationParams,
  encodeEscrowLockParams,
  encodeEscrowReleaseParams,
  PROTOCOL_LEVEL_ESCROW_MODE,
  type ConcordiumEscrowCallPayload,
} from './escrow-contract-spec.js';
import { validateConcordiumPllRailSupport } from './pll-escrow-transport.js';
import type {
  PllArbitrationInput,
  PllEscrowTransport,
  PllFinalityStatus,
  PllPrepareLockInput,
  PllPreparedLock,
  PllReleaseInput,
  PllSettlementReceipt,
} from './pll-escrow-transport.js';
import {
  verifyFizzlDeliveryProofForEscrow,
  type FizzlDailyAnchorMemo,
  type FizzlDeliveryProofEnvelope,
  type VerifyFizzlDeliveryEscrowResult,
} from './delivery-proof-verifier.js';

export const FIZZL_ANCHOR_MEMO_INVALID_CODE = 'FIZZL_ANCHOR_MEMO_INVALID' as const;
export const FIZZL_DELIVERY_URL_UNSAFE_CODE = 'FIZZL_DELIVERY_URL_UNSAFE' as const;
export const CONCORDIUM_PLL_RPC_FAILED_CODE = 'CONCORDIUM_PLL_RPC_FAILED' as const;

export interface ConcordiumPllRpcAdapter {
  submitPllLock(params: {
    escrowId: string;
    commitmentHex: string;
    payload: ConcordiumEscrowCallPayload;
  }): Promise<{ txHash: string; blockHeight: number; finalized: boolean }>;
  queryPllLockFinality(params: {
    escrowId: string;
    txHash: string;
  }): Promise<{ finalized: boolean; blockHeight?: number; commitmentHex?: string }>;
  submitPllRelease(params: {
    escrowId: string;
    commitmentHex: string;
    payload: ConcordiumEscrowCallPayload;
    deliveryRoot?: string;
  }): Promise<{ txHash: string; finalized?: boolean; commitmentHex?: string }>;
  submitPllArbitration(params: {
    escrowId: string;
    commitmentHex: string;
    payload: ConcordiumEscrowCallPayload;
  }): Promise<{ txHash: string; finalized?: boolean; commitmentHex?: string }>;
}

const ALLOWED_FIZZL_DELIVERY_HOSTS = new Set([
  'ccd-facilitator.fizzl.eu',
  'checkout.fizzl.eu',
  'buy.fizzl.eu',
]);

export function validateFizzlDeliveryOrigin(baseUrl: string): { ok: true; url: URL } | { ok: false; code: typeof FIZZL_DELIVERY_URL_UNSAFE_CODE; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return { ok: false, code: FIZZL_DELIVERY_URL_UNSAFE_CODE, error: `Invalid Fizzl base URL: ${baseUrl}` };
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_FIZZL_DELIVERY_HOSTS.has(parsed.hostname.toLowerCase())) {
    return {
      ok: false,
      code: FIZZL_DELIVERY_URL_UNSAFE_CODE,
      error: `Fizzl delivery proof fetch blocked: host "${parsed.hostname}" is not an official Fizzl HTTPS endpoint.`,
    };
  }
  return { ok: true, url: parsed };
}

/**
 * Verifies a Fizzl daily mainnet anchor memo (`{"FZDL":1,"index":"Fizzl deliveries",...}`)
 * against the expected day and 32-byte Merkle root.
 */
export function verifyFizzlDailyAnchorMemo(
  rawMemoJson: string,
  expectedDay: string,
  expectedRootHex: string,
): { ok: true; memo: FizzlDailyAnchorMemo } | { ok: false; code: typeof FIZZL_ANCHOR_MEMO_INVALID_CODE; error: string } {
  let parsed: Partial<FizzlDailyAnchorMemo>;
  try {
    parsed = JSON.parse(rawMemoJson) as Partial<FizzlDailyAnchorMemo>;
  } catch {
    return { ok: false, code: FIZZL_ANCHOR_MEMO_INVALID_CODE, error: 'Daily anchor memo is not valid JSON.' };
  }
  if (parsed.FZDL !== 1 || parsed.index !== 'Fizzl deliveries') {
    return {
      ok: false,
      code: FIZZL_ANCHOR_MEMO_INVALID_CODE,
      error: 'Daily anchor memo missing canonical FZDL:1 / "Fizzl deliveries" header.',
    };
  }
  if (parsed.day !== expectedDay) {
    return {
      ok: false,
      code: FIZZL_ANCHOR_MEMO_INVALID_CODE,
      error: `Daily anchor memo day mismatch (${parsed.day} !== ${expectedDay}).`,
    };
  }
  if (typeof parsed.root !== 'string' || parsed.root.toLowerCase() !== expectedRootHex.toLowerCase()) {
    return {
      ok: false,
      code: FIZZL_ANCHOR_MEMO_INVALID_CODE,
      error: 'Daily anchor memo root does not match expected Fizzl delivery Merkle root.',
    };
  }
  if (typeof parsed.records !== 'number' || !Number.isInteger(parsed.records) || parsed.records < 1) {
    return {
      ok: false,
      code: FIZZL_ANCHOR_MEMO_INVALID_CODE,
      error: 'Daily anchor memo records count must be a positive integer.',
    };
  }
  return { ok: true, memo: parsed as FizzlDailyAnchorMemo };
}

/**
 * SSRF-guarded client for fetching live Fizzl `GET /delivery/:tx` envelopes.
 */
export async function fetchLiveFizzlDeliveryProof(input: {
  baseUrl: string;
  txHash: string;
  fetchImpl?: typeof fetch;
}): Promise<
  | { ok: true; envelope: FizzlDeliveryProofEnvelope }
  | { ok: false; code: string; error: string }
> {
  const originCheck = validateFizzlDeliveryOrigin(input.baseUrl);
  if (!originCheck.ok) return originCheck;
  const tx = String(input.txHash ?? '').trim();
  if (!/^[a-zA-Z0-9_-]{3,128}$/.test(tx)) {
    return { ok: false, code: 'INVALID_TX_HASH', error: `Invalid tx identifier: ${tx}` };
  }
  const url = `${originCheck.url.origin}/delivery/${encodeURIComponent(tx)}`;
  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const resp = await fetchFn(url, { headers: { Accept: 'application/json' } });
  if (!resp.ok) {
    return {
      ok: false,
      code: 'FIZZL_DELIVERY_FETCH_FAILED',
      error: `GET ${url} returned HTTP ${resp.status}.`,
    };
  }
  const envelope = (await resp.json()) as FizzlDeliveryProofEnvelope;
  return { ok: true, envelope };
}

/**
 * Live Concordium Protocol-Level Locking (PLL) escrow transport (`transportKind: 'concordium-pll-node'`).
 * Zero custom smart contracts — delegates raw chain submission/finality checks to an injectable
 * `ConcordiumPllRpcAdapter` while enforcing all commitment, verifier verdict, Fizzl delivery proof,
 * and M-of-N cryptographic arbitrator receipt invariants fail-closed.
 */
export class ConcordiumPllEscrowTransport implements PllEscrowTransport {
  readonly mode = PROTOCOL_LEVEL_ESCROW_MODE;
  readonly transportKind = 'concordium-pll-node' as const;

  private readonly locks = new Map<
    string,
    {
      escrowId: string;
      commitmentHex: string;
      memoHex: string;
      lockTxHash: string;
      verifierContractSha256: string;
      arbitrators: readonly string[];
      quorumThreshold: number;
      state: 'prepared' | 'finalized' | 'released' | 'settled_by_arbitration';
    }
  >();

  // Reserve synchronously before a submission. An ambiguous RPC outcome must
  // be reconciled by the operator, never retried as a fresh submission.
  private readonly submittedLocks = new Set<string>();
  private readonly submittedSettlements = new Set<string>();

  constructor(
    private readonly rpc: ConcordiumPllRpcAdapter,
    private readonly options: {
      quorumThreshold?: number;
      /** Pinned operator configuration, keyed by the arbitrator addresses in the lock. */
      arbitratorKeys?: Readonly<Record<string, string>>;
    } = {},
  ) {}

  async prepareLock(input: PllPrepareLockInput): Promise<PllPreparedLock> {
    const terms = structuredClone(input.commitmentInput);
    const support = validateConcordiumPllRailSupport({
      network: terms.network, assetKind: terms.assetKind, adapterKind: this.transportKind, requireLiveAdapter: true,
    });
    if (!support.ok) throw new Error(support.code + ': ' + support.reason);
    if (terms.tokenId?.trim().toUpperCase() === 'CCD') throw new Error('UNSUPPORTED_ESCROW_ASSET');
    const commitment = computeEscrowOnChainCommitment(terms);
    const lockPayload = encodeEscrowLockParams(terms);
    const escrowId = terms.escrowId.trim();
    if (terms.escrowId !== escrowId || terms.tokenId !== terms.tokenId?.trim()) {
      throw new Error('PLL_NON_CANONICAL_LOCK');
    }
    if (this.submittedLocks.has(escrowId)) throw new Error('PLL_LOCK_ALREADY_SUBMITTED');
    if (this.options.quorumThreshold !== undefined && this.options.quorumThreshold !== terms.arbitratorQuorumM) {
      throw new Error('PLL_QUORUM_MISMATCH');
    }
    this.submittedLocks.add(escrowId);
    const submitted = await this.rpc.submitPllLock({
      escrowId,
      commitmentHex: commitment.commitmentHex,
      payload: lockPayload,
    });
    if (!/^[a-f0-9]{64}$/i.test(submitted.txHash)) throw new Error('PLL_SUBMISSION_UNCERTAIN');
    // An acknowledgement cannot attest to the on-chain commitment. Require a read-back.
    const state = 'prepared' as const;
    this.locks.set(escrowId, {
      escrowId,
      commitmentHex: commitment.commitmentHex,
      memoHex: commitment.memoHex,
      lockTxHash: submitted.txHash,
      verifierContractSha256: terms.verifierContractSha256,
      arbitrators: [...terms.arbitrators],
      quorumThreshold: terms.arbitratorQuorumM,
      state,
    });
    return {
      mode: this.mode,
      escrowId,
      commitment,
      lockPayload,
      lockTxHash: submitted.txHash,
      state,
      preparedAt: new Date().toISOString(),
    };
  }

  async verifyLockFinality(escrowId: string, expectedCommitmentHex?: string): Promise<PllFinalityStatus> {
    const rec = this.locks.get(escrowId);
    if (!rec) return { finalized: false, escrowId, reason: 'LOCK_NOT_FOUND' };
    const status = await this.rpc.queryPllLockFinality({ escrowId, txHash: rec.lockTxHash });
    const observedCommitment = status.commitmentHex;
    if (!observedCommitment || observedCommitment.toLowerCase() !== rec.commitmentHex.toLowerCase() ||
        (expectedCommitmentHex && observedCommitment.toLowerCase() !== expectedCommitmentHex.toLowerCase())) {
      return {
        finalized: false,
        escrowId,
        commitmentHex: observedCommitment,
        state: rec.state,
        reason: 'COMMITMENT_HASH_MISMATCH',
      };
    }
    if (status.finalized !== true) {
      return { finalized: false, escrowId, state: rec.state, reason: 'LOCK_NOT_FINALIZED' };
    }
    if (rec.state === 'prepared') {
      rec.state = 'finalized';
    }
    return {
      finalized: status.finalized,
      escrowId,
      commitmentHex: observedCommitment,
      memoHex: rec.memoHex,
      lockTxHash: rec.lockTxHash,
      blockHeight: status.blockHeight,
      state: rec.state,
    };
  }

  async releaseWithVerdict(input: PllReleaseInput): Promise<PllSettlementReceipt> {
    const rec = this.locks.get(input.escrowId);
    if (!rec) {
      return { ok: false, mode: this.mode, escrowId: input.escrowId, state: 'prepared', code: 'LOCK_NOT_FOUND', error: 'Unknown PLL escrow lock.' };
    }
    if (rec.state !== 'finalized') {
      return { ok: false, mode: this.mode, escrowId: input.escrowId, state: rec.state, code: 'LOCK_NOT_FINALIZED', error: `Lock is in state ${rec.state}.` };
    }
    if (rec.commitmentHex.toLowerCase() !== input.commitmentHex.toLowerCase()) {
      return { ok: false, mode: this.mode, escrowId: input.escrowId, state: rec.state, code: 'COMMITMENT_HASH_MISMATCH', error: 'Escrow commitment mismatch.' };
    }
    if (rec.verifierContractSha256 !== input.verifierContractSha256 ||
        !/^[a-f0-9]{64}$/i.test(input.verdict.artifactSha256) || /^0+$/.test(input.verdict.artifactSha256)) {
      return { ok: false, mode: this.mode, escrowId: input.escrowId, state: rec.state, code: 'VERIFIER_BINDING_MISMATCH' };
    }
    if (input.verdict.passed !== true) {
      return { ok: false, mode: this.mode, escrowId: input.escrowId, state: rec.state, code: 'VERIFIER_VERDICT_FAILED', error: 'Cannot release PLL escrow without passing verdict.' };
    }

    const encodedCall = encodeEscrowReleaseParams({
      escrowId: input.escrowId,
      commitmentHex: input.commitmentHex,
      verdictId: input.verdict.verdictId,
      verdictPassed: input.verdict.passed,
      verifierContractSha256: input.verifierContractSha256,
      artifactSha256: input.verdict.artifactSha256,
      executedAtUnix: Math.floor(Date.parse(input.verdict.executedAt || new Date().toISOString()) / 1000),
    });
    if (this.submittedSettlements.has(input.escrowId)) {
      return { ok: false, mode: this.mode, escrowId: input.escrowId, state: rec.state, code: 'PLL_SETTLEMENT_ALREADY_SUBMITTED' };
    }
    this.submittedSettlements.add(input.escrowId);
    const res = await this.rpc.submitPllRelease({
      escrowId: input.escrowId,
      commitmentHex: input.commitmentHex,
      payload: encodedCall,
    });
    if (res.finalized !== true || res.commitmentHex !== rec.commitmentHex || !/^[a-f0-9]{64}$/i.test(res.txHash)) {
      return { ok: false, mode: this.mode, escrowId: rec.escrowId, state: rec.state,
        code: 'PLL_SETTLEMENT_UNCONFIRMED', settlementTxHash: res.txHash,
        error: 'Reconcile the submitted transaction before further action.' };
    }
    rec.state = 'released';
    return {
      ok: true,
      mode: this.mode,
      escrowId: input.escrowId,
      state: 'released',
      settlementTxHash: res.txHash,
      encodedCall,
      sellerShareBps: 10000,
      buyerRefundBps: 0,
      settledAt: new Date().toISOString(),
    };
  }

  /**
   * Composes Fizzl `fizzl-fzdl-v1` Merkle proof + TypeSafe Jev verdict + daily mainnet
   * `{"FZDL":1,...}` anchor memo verification before triggering PLL escrow release.
   */
  async releaseWithFizzlDeliveryProof(input: {
    escrowId: string;
    commitmentHex: string;
    verifierContractSha256: string;
    envelope: FizzlDeliveryProofEnvelope;
    expectedTx: string;
    expectedResponseBody: string | Buffer;
    dailyAnchorMemoJson: string;
    requireJevDelivered?: boolean;
  }): Promise<{
    ok: boolean;
    deliveryCheck: VerifyFizzlDeliveryEscrowResult;
    settlement?: PllSettlementReceipt;
    code?: string;
    error?: string;
  }> {
    const anchorCheck = verifyFizzlDailyAnchorMemo(
      input.dailyAnchorMemoJson,
      input.envelope.day,
      input.envelope.root,
    );
    if (!anchorCheck.ok) {
      return {
        ok: false,
        deliveryCheck: {
          ok: false,
          code: anchorCheck.code,
          error: anchorCheck.error,
          verdict: {
            verdictId: 'failed-anchor',
            taskId: input.escrowId,
            contractSha256: input.verifierContractSha256,
            passed: false,
            checks: [],
            evaluatedAt: new Date().toISOString(),
            verdictSha256: createHash('sha256').update(anchorCheck.error).digest('hex'),
          },
        } as unknown as VerifyFizzlDeliveryEscrowResult,
        code: anchorCheck.code,
        error: anchorCheck.error,
      };
    }

    const deliveryCheck = verifyFizzlDeliveryProofForEscrow({
      escrowId: input.escrowId,
      verifierContractSha256: input.verifierContractSha256,
      envelope: input.envelope,
      expectedTxHash: input.expectedTx,
      responseBody: input.expectedResponseBody,
      expectedAnchoredRoot: anchorCheck.memo.root,
      requireJevDelivered: input.requireJevDelivered ?? true,
    });
    if (!deliveryCheck.ok || !deliveryCheck.verdict?.passed) {
      return {
        ok: false,
        deliveryCheck,
        code: deliveryCheck.code ?? 'FIZZL_DELIVERY_PROOF_FAILED',
        error: deliveryCheck.error ?? 'Fizzl delivery proof verification failed.',
      };
    }

    const settlement = await this.releaseWithVerdict({
      escrowId: input.escrowId,
      commitmentHex: input.commitmentHex,
      verifierContractSha256: input.verifierContractSha256,
      verdict: deliveryCheck.verdict,
    });
    return {
      ok: settlement.ok,
      deliveryCheck,
      settlement,
      code: settlement.code,
      error: settlement.error,
    };
  }

  async settleArbitration(input: PllArbitrationInput): Promise<PllSettlementReceipt> {
    const rec = this.locks.get(input.escrowId);
    if (!rec) {
      return { ok: false, mode: this.mode, escrowId: input.escrowId, state: 'prepared', code: 'LOCK_NOT_FOUND', error: 'Unknown PLL escrow lock.' };
    }
    if (rec.state !== 'finalized' || rec.commitmentHex !== input.commitmentHex) {
      return { ok: false, mode: this.mode, escrowId: input.escrowId, state: rec.state, code: 'PLL_LOCK_NOT_ELIGIBLE' };
    }
    if (!Number.isInteger(input.sellerShareBps) || !Number.isInteger(input.buyerRefundBps) || input.sellerShareBps + input.buyerRefundBps !== 10000 || input.sellerShareBps < 0 || input.buyerRefundBps < 0) {
      return { ok: false, mode: this.mode, escrowId: input.escrowId, state: rec.state, code: 'INVALID_BPS_SPLIT', error: 'BPS split must sum to 10000.' };
    }

    const digest = computeRequestTermsDigest({
      title: 'PLL escrow arbitration', category: 'escrow-arbitration',
      terms: { escrowId: input.escrowId, commitmentHex: rec.commitmentHex, disputeAuditSha256: input.disputeAuditSha256,
        sellerShareBps: input.sellerShareBps, buyerRefundBps: input.buyerRefundBps },
    });
    if (input.expectedTermsDigest !== digest) {
      return { ok: false, mode: this.mode, escrowId: input.escrowId, state: rec.state, code: 'PLL_ARBITRATION_TERMS_MISMATCH' };
    }
    const verifiedSigners = new Set<string>();
    const verifiedKeys = new Set<string>();
    const digests: string[] = [];
    for (const receipt of input.arbitratorReceipts as DecisionReceipt[]) {
      const address = receipt?.payload?.decided_by;
      const key = this.options.arbitratorKeys?.[address];
      if (!key || !rec.arbitrators.includes(address) || verifiedSigners.has(address) || verifiedKeys.has(key)) continue;
      const check = verifyDecisionReceipt(receipt, { expectedTermsDigest: digest, expectedPublicKey: key });
      if (check.valid && receipt.payload.decision === 'approved') {
        verifiedSigners.add(address);
        verifiedKeys.add(key);
        digests.push(receipt.payload_digest);
      }
    }
    if (verifiedSigners.size < rec.quorumThreshold) {
      return {
        ok: false,
        mode: this.mode,
        escrowId: input.escrowId,
        state: rec.state,
        code: 'ARBITRATION_QUORUM_UNMET',
        error: `Need ${rec.quorumThreshold} distinct verified arbitrator receipts, got ${verifiedSigners.size}.`,
      };
    }

    const encodedCall = encodeEscrowArbitrationParams({
      escrowId: input.escrowId,
      commitmentHex: input.commitmentHex,
      disputeAuditSha256: input.disputeAuditSha256,
      sellerShareBps: input.sellerShareBps,
      buyerRefundBps: input.buyerRefundBps,
      arbitratorQuorumM: rec.quorumThreshold,
      arbitratorAddresses: [...verifiedSigners],
      arbitratorReceiptDigests: digests,
      settledAtUnix: Math.floor(Date.now() / 1000),
    });
    if (this.submittedSettlements.has(input.escrowId)) {
      return { ok: false, mode: this.mode, escrowId: input.escrowId, state: rec.state, code: 'PLL_SETTLEMENT_ALREADY_SUBMITTED' };
    }
    this.submittedSettlements.add(input.escrowId);
    const res = await this.rpc.submitPllArbitration({
      escrowId: input.escrowId,
      commitmentHex: input.commitmentHex,
      payload: encodedCall,
    });
    if (res.finalized !== true || res.commitmentHex !== rec.commitmentHex || !/^[a-f0-9]{64}$/i.test(res.txHash)) {
      return { ok: false, mode: this.mode, escrowId: rec.escrowId, state: rec.state,
        code: 'PLL_SETTLEMENT_UNCONFIRMED', settlementTxHash: res.txHash,
        error: 'Reconcile the submitted transaction before further action.' };
    }
    rec.state = 'settled_by_arbitration';
    return {
      ok: true,
      mode: this.mode,
      escrowId: input.escrowId,
      state: 'settled_by_arbitration',
      settlementTxHash: res.txHash,
      encodedCall,
      sellerShareBps: input.sellerShareBps,
      buyerRefundBps: input.buyerRefundBps,
      settledAt: new Date().toISOString(),
    };
  }
}
