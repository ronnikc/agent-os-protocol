// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Concordium Protocol-Level Locking (PLL) Escrow Transport Boundary
 * (`@agent-os-protocol/concordium-commerce` — Phase 19 / AO-19E).
 *
 * Architectural Stance:
 *   - ZERO custom Rust/WASM smart contracts (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`).
 *   - Standardizes the `PllEscrowTransport` adapter interface so `VerifierGatedEscrowEngine`
 *     snaps directly onto Concordium's native Protocol-Level Locking (PLL) upgrade once live.
 *   - Ships a deterministic offline `InMemoryPllEscrowTransport` simulator for CI, local dev,
 *     and replay verification.
 */

import { createHash } from 'node:crypto';
import {
  verifyDecisionReceipt,
  type DecisionReceipt,
  type VerificationVerdict,
} from '@agent-os-protocol/protocol-core';
import {
  computeEscrowOnChainCommitment,
  encodeEscrowArbitrationParams,
  encodeEscrowLockParams,
  encodeEscrowReleaseParams,
  PROTOCOL_LEVEL_ESCROW_MODE,
  type ConcordiumEscrowCallPayload,
  type ConcordiumEscrowCommitment,
  type ConcordiumEscrowCommitmentInput,
} from './escrow-contract-spec.js';

export type PllLockLifecycleState =
  | 'prepared'
  | 'finalized'
  | 'released'
  | 'settled_by_arbitration';

export interface PllPrepareLockInput {
  commitmentInput: ConcordiumEscrowCommitmentInput;
  /** Optional simulated block height for deterministic offline runs. */
  blockHeight?: number;
}

export interface PllPreparedLock {
  mode: typeof PROTOCOL_LEVEL_ESCROW_MODE;
  escrowId: string;
  commitment: ConcordiumEscrowCommitment;
  lockPayload: ConcordiumEscrowCallPayload;
  lockTxHash: string;
  state: PllLockLifecycleState;
  preparedAt: string;
}

export interface PllFinalityStatus {
  finalized: boolean;
  escrowId: string;
  commitmentHex?: string;
  memoHex?: string;
  lockTxHash?: string;
  blockHeight?: number;
  state?: PllLockLifecycleState;
  reason?: string;
}

export interface PllReleaseInput {
  escrowId: string;
  commitmentHex: string;
  verifierContractSha256: string;
  verdict: VerificationVerdict;
}

export interface PllArbitrationInput {
  escrowId: string;
  commitmentHex: string;
  disputeAuditSha256: string;
  /** Basis points (0..10000); `sellerShareBps + buyerRefundBps` MUST equal 10000. */
  sellerShareBps: number;
  buyerRefundBps: number;
  expectedTermsDigest: string;
  arbitratorReceipts: DecisionReceipt[];
}

export interface PllSettlementReceipt {
  ok: boolean;
  mode: typeof PROTOCOL_LEVEL_ESCROW_MODE;
  escrowId: string;
  state: PllLockLifecycleState;
  settlementTxHash?: string;
  encodedCall?: ConcordiumEscrowCallPayload;
  sellerShareBps?: number;
  buyerRefundBps?: number;
  settledAt?: string;
  code?: string;
  error?: string;
}

/**
 * Drop-in Concordium PLL transport interface.
 * Implement this interface against Concordium's native PLL gRPC primitives once
 * Concordium ships its PLL protocol upgrade — with zero changes to Agent OS core!
 */
export interface PllEscrowTransport {
  readonly mode: typeof PROTOCOL_LEVEL_ESCROW_MODE;
  readonly transportKind: 'in-memory-pll-simulator' | 'concordium-pll-node';
  prepareLock(input: PllPrepareLockInput): Promise<PllPreparedLock>;
  verifyLockFinality(escrowId: string, expectedCommitmentHex?: string): Promise<PllFinalityStatus>;
  releaseWithVerdict(input: PllReleaseInput): Promise<PllSettlementReceipt>;
  settleArbitration(input: PllArbitrationInput): Promise<PllSettlementReceipt>;
}

export interface SupportedEscrowRailSpec {
  network: 'ccd:testnet' | 'ccd:mainnet';
  /** Simple PLL locks Protocol-Level Tokens (PLTs) only — native CCD is not supported. */
  assetKind: 'PLT';
  adapterKind: 'in-memory-pll-simulator' | 'concordium-pll-node';
  verifierBinding: 'verifierContractSha256';
  finalityRule: 'concordium-finalized-block';
}

/** Target date for Concordium Simple PLL mainnet activation (January 27, 2027). */
export const CONCORDIUM_PLL_MAINNET_ACTIVATION_DATE = '2027-01-27';

export function validateConcordiumPllRailSupport(input: {
  network: string;
  assetKind: string;
  adapterKind: PllEscrowTransport['transportKind'];
  requireLiveAdapter?: boolean;
  /**
   * Explicitly confirms Concordium Simple PLL has activated on mainnet
   * (targeted for January 27, 2027). Defaults to `false`.
   */
  mainnetPllActivated?: boolean;
}): { ok: true; rail: SupportedEscrowRailSpec } | { ok: false; code: string; reason: string } {
  const net = input.network.trim();
  const asset = input.assetKind.trim().toUpperCase();
  if (net !== 'ccd:testnet' && net !== 'ccd:mainnet') {
    return {
      ok: false,
      code: 'UNSUPPORTED_ESCROW_RAIL',
      reason: `Network "${net}" is not a supported Concordium PLL escrow rail.`,
    };
  }
  if (asset !== 'PLT') {
    return {
      ok: false,
      code: 'UNSUPPORTED_ESCROW_ASSET',
      reason:
        asset === 'CCD'
          ? 'Simple PLL locks Protocol-Level Tokens (PLTs) only; native CCD is not supported for Concordium PLL escrow.'
          : `Asset "${asset}" is not supported for Concordium PLL escrow (only PLT is supported).`,
    };
  }
  if (!['in-memory-pll-simulator', 'concordium-pll-node'].includes(input.adapterKind)) {
    return { ok: false, code: 'UNSUPPORTED_ESCROW_ADAPTER', reason: 'Unknown PLL adapter.' };
  }
  if (input.requireLiveAdapter && input.adapterKind !== 'concordium-pll-node') {
    return {
      ok: false,
      code: 'SIMULATOR_NOT_PERMITTED_FOR_LIVE',
      reason: 'In-memory PLL simulator cannot satisfy a live escrow adapter requirement.',
    };
  }
  if (net === 'ccd:mainnet' && input.adapterKind === 'concordium-pll-node' && input.mainnetPllActivated !== true) {
    return {
      ok: false,
      code: 'PLL_MAINNET_NOT_YET_ACTIVE',
      reason: `Concordium Simple PLL is not active on mainnet until ${CONCORDIUM_PLL_MAINNET_ACTIVATION_DATE} (pass mainnetPllActivated: true only after protocol activation is independently confirmed).`,
    };
  }
  return {
    ok: true,
    rail: {
      network: net,
      assetKind: 'PLT',
      adapterKind: input.adapterKind,
      verifierBinding: 'verifierContractSha256',
      finalityRule: 'concordium-finalized-block',
    },
  };
}

interface StoredPllLockRecord {
  escrowId: string;
  commitmentInput: ConcordiumEscrowCommitmentInput;
  commitment: ConcordiumEscrowCommitment;
  lockPayload: ConcordiumEscrowCallPayload;
  lockTxHash: string;
  state: PllLockLifecycleState;
  blockHeight: number;
  preparedAt: string;
  finalizedAt?: string;
  settlementTxHash?: string;
}

function deterministicTxHash(domain: string, seed: string): string {
  return createHash('sha256').update(`${domain}:${seed}`, 'utf8').digest('hex');
}

/**
 * Deterministic offline Concordium PLL simulator.
 * Enforces every commitment hash, verdict pass check, BPS invariant, and M-of-N
 * arbitrator cryptographic DecisionReceipt rule fail-closed.
 */
export class InMemoryPllEscrowTransport implements PllEscrowTransport {
  readonly mode = PROTOCOL_LEVEL_ESCROW_MODE;
  readonly transportKind = 'in-memory-pll-simulator' as const;

  private readonly locks = new Map<string, StoredPllLockRecord>();
  private blockCounter = 100_000;
  private readonly autoFinalize: boolean;

  constructor(options?: { autoFinalize?: boolean }) {
    this.autoFinalize = options?.autoFinalize ?? true;
  }

  async prepareLock(input: PllPrepareLockInput): Promise<PllPreparedLock> {
    const commitment = computeEscrowOnChainCommitment(input.commitmentInput);
    const lockPayload = encodeEscrowLockParams(input.commitmentInput);
    const escrowId = input.commitmentInput.escrowId;
    const blockHeight = input.blockHeight ?? ++this.blockCounter;
    const lockTxHash = deterministicTxHash('pll-lock', `${escrowId}:${commitment.commitmentHex}:${blockHeight}`);
    const now = new Date().toISOString();

    const record: StoredPllLockRecord = {
      escrowId,
      commitmentInput: input.commitmentInput,
      commitment,
      lockPayload,
      lockTxHash,
      state: this.autoFinalize ? 'finalized' : 'prepared',
      blockHeight,
      preparedAt: now,
      ...(this.autoFinalize ? { finalizedAt: now } : {}),
    };
    this.locks.set(escrowId, record);

    return {
      mode: this.mode,
      escrowId,
      commitment,
      lockPayload,
      lockTxHash,
      state: record.state,
      preparedAt: now,
    };
  }

  /** Manually finalizes a prepared lock when `autoFinalize: false`. */
  markFinalized(escrowId: string): void {
    const rec = this.locks.get(escrowId);
    if (!rec) throw new Error(`Unknown PLL escrow lock: ${escrowId}`);
    if (rec.state === 'prepared') {
      rec.state = 'finalized';
      rec.finalizedAt = new Date().toISOString();
    }
  }

  async verifyLockFinality(escrowId: string, expectedCommitmentHex?: string): Promise<PllFinalityStatus> {
    const rec = this.locks.get(escrowId);
    if (!rec) {
      return { finalized: false, escrowId, reason: 'LOCK_NOT_FOUND' };
    }
    if (expectedCommitmentHex && rec.commitment.commitmentHex !== expectedCommitmentHex.toLowerCase()) {
      return {
        finalized: false,
        escrowId,
        commitmentHex: rec.commitment.commitmentHex,
        state: rec.state,
        reason: 'COMMITMENT_HASH_MISMATCH',
      };
    }
    const finalized = rec.state === 'finalized' || rec.state === 'released' || rec.state === 'settled_by_arbitration';
    return {
      finalized,
      escrowId,
      commitmentHex: rec.commitment.commitmentHex,
      memoHex: rec.commitment.memoHex,
      lockTxHash: rec.lockTxHash,
      blockHeight: rec.blockHeight,
      state: rec.state,
      ...(finalized ? {} : { reason: 'LOCK_NOT_YET_FINALIZED' }),
    };
  }

  async releaseWithVerdict(input: PllReleaseInput): Promise<PllSettlementReceipt> {
    const rec = this.locks.get(input.escrowId);
    if (!rec) {
      return {
        ok: false,
        mode: this.mode,
        escrowId: input.escrowId,
        state: 'prepared',
        code: 'LOCK_NOT_FOUND',
        error: `PLL lock '${input.escrowId}' not found.`,
      };
    }
    if (rec.state !== 'finalized') {
      return {
        ok: false,
        mode: this.mode,
        escrowId: input.escrowId,
        state: rec.state,
        code: 'INVALID_LOCK_STATE',
        error: `PLL lock '${input.escrowId}' must be finalized before release (current: ${rec.state}).`,
      };
    }
    if (rec.commitment.commitmentHex !== input.commitmentHex.toLowerCase()) {
      return {
        ok: false,
        mode: this.mode,
        escrowId: input.escrowId,
        state: rec.state,
        code: 'COMMITMENT_HASH_MISMATCH',
        error: 'Release commitmentHex does not match finalized PLL lock commitment.',
      };
    }
    if (!input.verdict.passed) {
      return {
        ok: false,
        mode: this.mode,
        escrowId: input.escrowId,
        state: rec.state,
        code: 'VERDICT_FAILED_RELEASE_BLOCKED',
        error: 'PLL release blocked fail-closed: independent VerificationVerdict did not pass.',
      };
    }

    const encodedCall = encodeEscrowReleaseParams({
      escrowId: input.escrowId,
      commitmentHex: rec.commitment.commitmentHex,
      verdictId: input.verdict.verdictId,
      verdictPassed: true,
      verifierContractSha256: input.verifierContractSha256,
      artifactSha256: input.verdict.artifactSha256 || '0'.repeat(64),
      executedAtUnix: Math.floor(Date.parse(input.verdict.executedAt || new Date().toISOString()) / 1000),
    });

    const settledAt = new Date().toISOString();
    const settlementTxHash = deterministicTxHash('pll-release', `${input.escrowId}:${encodedCall.parameterHex}`);
    rec.state = 'released';
    rec.settlementTxHash = settlementTxHash;

    return {
      ok: true,
      mode: this.mode,
      escrowId: input.escrowId,
      state: 'released',
      settlementTxHash,
      encodedCall,
      sellerShareBps: 10000,
      buyerRefundBps: 0,
      settledAt,
    };
  }

  async settleArbitration(input: PllArbitrationInput): Promise<PllSettlementReceipt> {
    const rec = this.locks.get(input.escrowId);
    if (!rec) {
      return {
        ok: false,
        mode: this.mode,
        escrowId: input.escrowId,
        state: 'prepared',
        code: 'LOCK_NOT_FOUND',
        error: `PLL lock '${input.escrowId}' not found.`,
      };
    }
    if (rec.state !== 'finalized') {
      return {
        ok: false,
        mode: this.mode,
        escrowId: input.escrowId,
        state: rec.state,
        code: 'INVALID_LOCK_STATE',
        error: `PLL lock '${input.escrowId}' must be finalized before arbitration settlement (current: ${rec.state}).`,
      };
    }
    if (rec.commitment.commitmentHex !== input.commitmentHex.toLowerCase()) {
      return {
        ok: false,
        mode: this.mode,
        escrowId: input.escrowId,
        state: rec.state,
        code: 'COMMITMENT_HASH_MISMATCH',
        error: 'Arbitration commitmentHex does not match finalized PLL lock commitment.',
      };
    }
    if (
      !Number.isInteger(input.sellerShareBps) ||
      !Number.isInteger(input.buyerRefundBps) ||
      input.sellerShareBps < 0 ||
      input.buyerRefundBps < 0 ||
      input.sellerShareBps + input.buyerRefundBps !== 10000
    ) {
      return {
        ok: false,
        mode: this.mode,
        escrowId: input.escrowId,
        state: rec.state,
        code: 'INVALID_BPS_SPLIT',
        error: 'sellerShareBps + buyerRefundBps must equal 10000.',
      };
    }

    const designatedArbitrators = new Set(rec.commitmentInput.arbitrators.map((a) => a.trim()));
    const validSigners = new Set<string>();
    const validDigests: string[] = [];

    for (const receipt of input.arbitratorReceipts) {
      const signerId = receipt.signer?.id?.trim() || '';
      if (!designatedArbitrators.has(signerId)) continue;
      if (validSigners.has(signerId)) continue;
      const verified = verifyDecisionReceipt(receipt, {
        expectedTermsDigest: input.expectedTermsDigest,
      });
      if (verified.valid) {
        validSigners.add(signerId);
        validDigests.push(receipt.payload_digest);
      }
    }

    const requiredQuorum = rec.commitmentInput.arbitratorQuorumM;
    if (validSigners.size < requiredQuorum) {
      return {
        ok: false,
        mode: this.mode,
        escrowId: input.escrowId,
        state: rec.state,
        code: 'ARBITRATION_QUORUM_NOT_MET',
        error: `Arbitration requires ${requiredQuorum} valid designated arbitrator receipt(s); verified ${validSigners.size}.`,
      };
    }

    const encodedCall = encodeEscrowArbitrationParams({
      escrowId: input.escrowId,
      commitmentHex: rec.commitment.commitmentHex,
      disputeAuditSha256: input.disputeAuditSha256,
      sellerShareBps: input.sellerShareBps,
      buyerRefundBps: input.buyerRefundBps,
      arbitratorQuorumM: requiredQuorum,
      arbitratorAddresses: [...validSigners],
      arbitratorReceiptDigests: validDigests,
      settledAtUnix: Math.floor(Date.now() / 1000),
    });

    const settledAt = new Date().toISOString();
    const settlementTxHash = deterministicTxHash('pll-arb', `${input.escrowId}:${encodedCall.parameterHex}`);
    rec.state = 'settled_by_arbitration';
    rec.settlementTxHash = settlementTxHash;

    return {
      ok: true,
      mode: this.mode,
      escrowId: input.escrowId,
      state: 'settled_by_arbitration',
      settlementTxHash,
      encodedCall,
      sellerShareBps: input.sellerShareBps,
      buyerRefundBps: input.buyerRefundBps,
      settledAt,
    };
  }
}
