// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hosted Mainnet Treasury Worker (`@agent-os-protocol/lobby-server`, v5.0.0).
 *
 * Bridges `HostedAllowancePilotLedger`, `ConcordiumDepositScanner`, and the isolated
 * `TreasurySignerClient`:
 *  - Verifies zero-value domain-separated readiness against finalized on-chain credentials AND
 *    refreshes readiness automatically on expiry, signer recovery, or rotation (never cached forever).
 *  - Runs a persistent background deposit scanner automatically so owners never need to click "Scan".
 *  - Persists deterministic Concordium `txHash` + `nonce` BEFORE gRPC broadcast across ALL THREE
 *    payout purposes (`owner_withdrawal`, `seller_settlement`, `external_merchant_order`) so even a
 *    crash after send / before response reconciles deterministically on restart with zero double-pay!
 *  - Supports strict process separation: PM2 `lobby-server` can instantiate the ledger + read-only
 *    deposit scanner WITHOUT any payout authority key or signer socket access, while the isolated
 *    `agentos-payout` systemd daemon (`bin/agent-os-payout-worker.mjs`) holds `payout_authority_key`
 *    and is the ONLY process authorized to execute payouts over the Unix socket.
 */

import {
  ConcordiumDepositScanner,
  ConcordiumNonceAllocator,
  HostedAllowancePilotLedger,
  TreasurySignerClient,
  fetchConcordiumNextAccountNonce,
  fetchConcordiumSimpleTransferCost,
  fetchConcordiumSpendableBalance,
  fetchConcordiumTransactionFinality,
  type ConcordiumChainNetwork,
  type ConcordiumChainReaderOptions,
  type DepositScanResult,
  type HostedExternalPayoutRecord,
  type HostedFeePayer,
  type HostedSellerPayoutRecord,
  type HostedWithdrawalRecord,
  type TreasuryReadinessVerification,
  type TreasurySignerTransport,
} from '@agent-os-protocol/concordium-commerce';
import type { AccountTransaction, AccountTransactionSignature } from '@concordium/web-sdk';

export interface HostedTreasuryWorkerOptions {
  enabled: boolean;
  network: ConcordiumChainNetwork;
  treasuryAddress?: string;
  signerRef?: string;
  signerTransport?: TreasurySignerTransport;
  /** Isolated Ed25519 Payout Authority private key (held ONLY by `agentos-payout`, NEVER by PM2/deploy). */
  authorityPrivateKeyHex?: string;
  /** Optional external readiness file written by the isolated `agentos-payout` worker (read-only by lobby-server). */
  readinessStatusPath?: string;
  readinessMaxAgeMs?: number;
  persistPath?: string;
  storageBackend?: 'auto' | 'sqlite' | 'locked-file';
  readerOpts?: ConcordiumChainReaderOptions;
  grpcSubmitFn?: (
    network: ConcordiumChainNetwork,
    tx: AccountTransaction,
    sig: AccountTransactionSignature,
  ) => Promise<string>;
}

export class HostedTreasuryWorker {
  public readonly ledger: HostedAllowancePilotLedger;
  private readonly enabled: boolean;
  private readonly network: ConcordiumChainNetwork;
  private readonly treasuryAddress: string;
  private readonly signerClient?: TreasurySignerClient;
  private readonly scanner: ConcordiumDepositScanner;
  private readonly nonceAllocator = new ConcordiumNonceAllocator();
  private readonly readerOpts: ConcordiumChainReaderOptions;
  private readonly grpcSubmitFn?: HostedTreasuryWorkerOptions['grpcSubmitFn'];
  private readonly readinessMaxAgeMs: number;
  private lastReadiness: TreasuryReadinessVerification | null = null;
  private lastReadinessCheckedMs = 0;
  private scanTimer: ReturnType<typeof setInterval> | null = null;
  private scanInFlight = false;

  constructor(options: HostedTreasuryWorkerOptions) {
    this.enabled = options.enabled === true;
    this.network = options.network;
    this.treasuryAddress = (options.treasuryAddress || '').trim();
    this.readerOpts = options.readerOpts ?? {};
    this.grpcSubmitFn = options.grpcSubmitFn;
    this.readinessMaxAgeMs = options.readinessMaxAgeMs ?? 5 * 60_000;

    this.ledger = new HostedAllowancePilotLedger({
      enabled: this.enabled,
      network: this.network,
      treasuryAddress: this.treasuryAddress,
      persistPath: options.persistPath,
      storageBackend: options.storageBackend,
    });

    if (this.enabled && (options.signerTransport || options.signerRef)) {
      this.signerClient = new TreasurySignerClient({
        signerRef: options.signerRef,
        transport: options.signerTransport,
        authorityPrivateKeyHex: options.authorityPrivateKeyHex,
        readerOpts: this.readerOpts,
      });
    }

    this.scanner = new ConcordiumDepositScanner({
      ledger: this.ledger,
      readerOpts: this.readerOpts,
    });
  }

  get isEnabled(): boolean {
    return this.enabled && Boolean(this.treasuryAddress);
  }

  get hasDirectSigner(): boolean {
    return Boolean(this.signerClient);
  }

  get readiness(): TreasuryReadinessVerification | null {
    return this.lastReadiness;
  }

  private isReadinessFresh(): boolean {
    return Boolean(this.lastReadiness?.verified && Date.now() - this.lastReadinessCheckedMs < this.readinessMaxAgeMs);
  }

  /**
   * Verifies readiness against the isolated treasury signer & finalized on-chain credentials.
   * Refreshes automatically when expired, after errors, or when `force` is true.
   */
  async verifyReadiness(force = false): Promise<TreasuryReadinessVerification> {
    if (!force && this.isReadinessFresh() && this.lastReadiness) {
      return this.lastReadiness;
    }
    if (!this.isEnabled) {
      this.lastReadiness = {
        verified: false,
        network: this.network,
        treasuryAddress: this.treasuryAddress,
        singleKeySufficient: false,
        verifiedAt: new Date().toISOString(),
        reason: 'Hosted Mainnet Balance is disabled or AGENT_OS_ALLOWANCE_TREASURY_CCD is unset.',
      };
      this.lastReadinessCheckedMs = Date.now();
      return this.lastReadiness;
    }
    if (!this.signerClient) {
      this.lastReadiness = {
        verified: false,
        network: this.network,
        treasuryAddress: this.treasuryAddress,
        singleKeySufficient: false,
        verifiedAt: new Date().toISOString(),
        reason: 'Isolated treasury signer is managed by the dedicated agentos-payout worker.',
      };
      this.lastReadinessCheckedMs = Date.now();
      return this.lastReadiness;
    }
    this.lastReadiness = await this.signerClient.verifyStartupReadiness(this.network, this.treasuryAddress);
    this.lastReadinessCheckedMs = Date.now();
    return this.lastReadiness;
  }

  /** Starts automatic background finalized-deposit scanning so owners never need to press Scan. */
  startBackgroundDepositScanner(intervalMs = 15_000): void {
    if (!this.isEnabled || this.scanTimer) return;
    const tick = async () => {
      if (this.scanInFlight) return;
      this.scanInFlight = true;
      try {
        await this.scanner.scanOnce();
      } catch {
        // Non-fatal transient RPC/proxy error; will retry next tick cleanly
      } finally {
        this.scanInFlight = false;
      }
    };
    this.scanTimer = setInterval(tick, Math.max(3_000, intervalMs));
    this.scanTimer.unref?.();
  }

  stopBackgroundDepositScanner(): void {
    if (this.scanTimer) {
      clearInterval(this.scanTimer);
      this.scanTimer = null;
    }
  }

  async scanDeposits(): Promise<DepositScanResult> {
    return this.scanner.scanOnce();
  }

  async estimateSimpleTransferFeeAtomic(): Promise<string> {
    const cost = await fetchConcordiumSimpleTransferCost(this.network, this.readerOpts);
    return cost.costAtomic.toString();
  }

  async reconcileOnChain(): Promise<ReturnType<HostedAllowancePilotLedger['reconcileAgainstOnChainTreasury']> | null> {
    if (!this.isEnabled) return null;
    const bal = await fetchConcordiumSpendableBalance(this.network, this.treasuryAddress, this.readerOpts);
    return this.ledger.reconcileAgainstOnChainTreasury(bal.spendableAtDisposalAtomic);
  }

  private async broadcastSignedTx(tx: AccountTransaction, sig: AccountTransactionSignature): Promise<string> {
    if (this.grpcSubmitFn) {
      return this.grpcSubmitFn(this.network, tx, sig);
    }
    const { ConcordiumGRPCNodeClient, credentials } = await import('@concordium/web-sdk/nodejs');
    const grpcHost =
      process.env.AGENT_OS_CONCORDIUM_GRPC_HOST?.trim() ||
      (this.network === 'ccd:testnet' ? 'grpc.testnet.concordium.com' : 'grpc.mainnet.concordium.software');
    const grpcPort = Number(process.env.AGENT_OS_CONCORDIUM_GRPC_PORT || 20000);
    const client = new ConcordiumGRPCNodeClient(grpcHost, grpcPort, credentials.createSsl());
    const hashObj = await client.sendAccountTransaction(tx, sig);
    return typeof hashObj === 'string'
      ? hashObj
      : String((hashObj as { toString?: () => string })?.toString?.() ?? hashObj);
  }

  /**
   * Reconciles any `broadcasting` owner withdrawals, seller payouts, or external merchant payouts
   * after a restart BEFORE submitting new transactions — guarantees zero duplicate payouts even
   * when a crash occurred after gRPC send and before receiving a response hash!
   */
  async reconcileInFlightPayouts(): Promise<{
    withdrawalsFinalized: number;
    withdrawalsRejected: number;
    sellerPayoutsFinalized: number;
    sellerPayoutsRejected: number;
    externalPayoutsFinalized: number;
    externalPayoutsRejected: number;
  }> {
    let withdrawalsFinalized = 0;
    let withdrawalsRejected = 0;
    let sellerPayoutsFinalized = 0;
    let sellerPayoutsRejected = 0;
    let externalPayoutsFinalized = 0;
    let externalPayoutsRejected = 0;

    for (const w of this.ledger.listWithdrawals()) {
      if (w.status === 'broadcasting' && w.payoutTxHash) {
        const fin = await fetchConcordiumTransactionFinality(this.network, w.payoutTxHash, this.readerOpts);
        if (fin.status === 'finalized' && fin.actualFeeAtomic !== undefined) {
          this.ledger.finalizeWithdrawal(w.withdrawalId, w.payoutTxHash, fin.actualFeeAtomic);
          withdrawalsFinalized += 1;
        } else if (fin.status === 'rejected' && fin.actualFeeAtomic !== undefined) {
          this.ledger.reconcileRejectedWithdrawal(w.withdrawalId, fin.actualFeeAtomic);
          withdrawalsRejected += 1;
        }
      }
    }
    for (const p of this.ledger.listSellerPayouts()) {
      if (p.status === 'broadcasting' && p.payoutTxHash) {
        const fin = await fetchConcordiumTransactionFinality(this.network, p.payoutTxHash, this.readerOpts);
        if (fin.status === 'finalized' && fin.actualFeeAtomic !== undefined) {
          this.ledger.finalizeSellerPayout(p.payoutId, p.payoutTxHash, fin.actualFeeAtomic);
          sellerPayoutsFinalized += 1;
        } else if (fin.status === 'rejected' && fin.actualFeeAtomic !== undefined) {
          this.ledger.reconcileRejectedSellerPayout(p.payoutId, fin.actualFeeAtomic);
          sellerPayoutsRejected += 1;
        }
      }
    }
    for (const ext of this.ledger.listExternalPayouts()) {
      if (ext.status === 'broadcasting' && ext.payoutTxHash) {
        const fin = await fetchConcordiumTransactionFinality(this.network, ext.payoutTxHash, this.readerOpts);
        if (fin.status === 'finalized' && fin.actualFeeAtomic !== undefined) {
          this.ledger.finalizeExternalPayout(ext.payoutId, ext.payoutTxHash, fin.actualFeeAtomic);
          externalPayoutsFinalized += 1;
        } else if (fin.status === 'rejected' && fin.actualFeeAtomic !== undefined) {
          this.ledger.reconcileRejectedExternalPayout(ext.payoutId, fin.actualFeeAtomic);
          externalPayoutsRejected += 1;
        }
      }
    }
    return {
      withdrawalsFinalized,
      withdrawalsRejected,
      sellerPayoutsFinalized,
      sellerPayoutsRejected,
      externalPayoutsFinalized,
      externalPayoutsRejected,
    };
  }

  /**
   * Executes an owner-authorized withdrawal to the owner's pinned originating Concordium account.
   * Persists deterministic `txHash` + `nonce` BEFORE gRPC broadcast for deterministic crash recovery!
   */
  async executeWithdrawalPayout(withdrawalId: string): Promise<HostedWithdrawalRecord> {
    if (!this.signerClient) {
      throw new Error('Isolated treasury signer is not configured in this process; withdrawal remains queued for agentos-payout.');
    }
    if (!this.isReadinessFresh()) {
      const check = await this.verifyReadiness(true);
      if (!check.verified) throw new Error(`Treasury signer readiness check failed: ${check.reason}`);
    }

    const existing = this.ledger.listWithdrawals().find((w) => w.withdrawalId === withdrawalId);
    if (!existing) throw new Error(`Withdrawal "${withdrawalId}" not found.`);
    if (existing.status === 'settled' || existing.status === 'rejected') return existing;
    if (existing.status === 'broadcasting' && existing.payoutTxHash) {
      const fin = await fetchConcordiumTransactionFinality(this.network, existing.payoutTxHash, {
        ...this.readerOpts,
        pollTimeoutMs: 30_000,
      });
      if (fin.status === 'finalized' && fin.actualFeeAtomic !== undefined) {
        return this.ledger.finalizeWithdrawal(existing.withdrawalId, existing.payoutTxHash, fin.actualFeeAtomic);
      }
      if (fin.status === 'rejected' && fin.actualFeeAtomic !== undefined) {
        return this.ledger.reconcileRejectedWithdrawal(existing.withdrawalId, fin.actualFeeAtomic);
      }
      return existing;
    }

    const estFee = await this.estimateSimpleTransferFeeAtomic();
    const { result: txHash } = await this.nonceAllocator.withAllocatedNonce(
      this.network,
      this.treasuryAddress,
      async () => (await fetchConcordiumNextAccountNonce(this.network, this.treasuryAddress, this.readerOpts)).nonce,
      async (allocatedNonce) => {
        const signed = await this.signerClient!.signAuthorizedPayout({
          payoutId: existing.withdrawalId,
          sourceRecordId: existing.withdrawalId,
          purpose: 'owner_withdrawal',
          network: this.network,
          treasuryAddress: this.treasuryAddress,
          destination: existing.pinnedDestinationAddress,
          amountAtomic: existing.amountAtomic,
          feePayer: existing.feePayer,
          estimatedFeeAtomic: estFee,
          nonce: allocatedNonce,
        });
        // Persist deterministic txHash + nonce BEFORE gRPC send so even a missing-response crash reconciles cleanly!
        this.ledger.markWithdrawalBroadcast(existing.withdrawalId, {
          nonce: allocatedNonce.toString(),
          payoutTxHash: signed.txHash,
        });
        const hash = await this.broadcastSignedTx(signed.transaction, signed.signature);
        if (hash && hash.toLowerCase() !== signed.txHash.toLowerCase()) {
          this.ledger.markWithdrawalBroadcast(existing.withdrawalId, {
            nonce: allocatedNonce.toString(),
            payoutTxHash: hash,
          });
        }
        return hash || signed.txHash;
      },
    );

    const finality = await fetchConcordiumTransactionFinality(this.network, txHash, {
      ...this.readerOpts,
      pollTimeoutMs: 45_000,
    });
    if (finality.status === 'finalized' && finality.actualFeeAtomic !== undefined) {
      return this.ledger.finalizeWithdrawal(existing.withdrawalId, txHash, finality.actualFeeAtomic);
    }
    if (finality.status === 'rejected' && finality.actualFeeAtomic !== undefined) {
      return this.ledger.reconcileRejectedWithdrawal(existing.withdrawalId, finality.actualFeeAtomic);
    }
    return this.ledger.listWithdrawals().find((w) => w.withdrawalId === existing.withdrawalId)!;
  }

  /** Executes a seller payable payout through the isolated treasury signer. */
  async executeSellerPayout(payoutId: string): Promise<HostedSellerPayoutRecord> {
    if (!this.signerClient) {
      throw new Error('Isolated treasury signer is not configured in this process; seller payout remains queued for agentos-payout.');
    }
    if (!this.isReadinessFresh()) {
      const check = await this.verifyReadiness(true);
      if (!check.verified) throw new Error(`Treasury signer readiness check failed: ${check.reason}`);
    }
    const existing = this.ledger.listSellerPayouts().find((p) => p.payoutId === payoutId);
    if (!existing) throw new Error(`Seller payout "${payoutId}" not found.`);
    if (existing.status === 'settled' || existing.status === 'rejected') return existing;
    if (existing.status === 'broadcasting' && existing.payoutTxHash) {
      const fin = await fetchConcordiumTransactionFinality(this.network, existing.payoutTxHash, {
        ...this.readerOpts,
        pollTimeoutMs: 30_000,
      });
      if (fin.status === 'finalized' && fin.actualFeeAtomic !== undefined) {
        return this.ledger.finalizeSellerPayout(existing.payoutId, existing.payoutTxHash, fin.actualFeeAtomic);
      }
      if (fin.status === 'rejected' && fin.actualFeeAtomic !== undefined) {
        return this.ledger.reconcileRejectedSellerPayout(existing.payoutId, fin.actualFeeAtomic);
      }
      return existing;
    }

    const estFee = await this.estimateSimpleTransferFeeAtomic();
    const { result: txHash } = await this.nonceAllocator.withAllocatedNonce(
      this.network,
      this.treasuryAddress,
      async () => (await fetchConcordiumNextAccountNonce(this.network, this.treasuryAddress, this.readerOpts)).nonce,
      async (allocatedNonce) => {
        const signed = await this.signerClient!.signAuthorizedPayout({
          payoutId: existing.payoutId,
          sourceRecordId: existing.payoutId,
          purpose: 'seller_settlement',
          network: this.network,
          treasuryAddress: this.treasuryAddress,
          destination: existing.destinationAddress,
          amountAtomic: existing.amountAtomic,
          feePayer: existing.feePayer,
          estimatedFeeAtomic: estFee,
          nonce: allocatedNonce,
        });
        this.ledger.markSellerPayoutBroadcast(existing.payoutId, {
          nonce: allocatedNonce.toString(),
          payoutTxHash: signed.txHash,
        });
        const hash = await this.broadcastSignedTx(signed.transaction, signed.signature);
        if (hash && hash.toLowerCase() !== signed.txHash.toLowerCase()) {
          this.ledger.markSellerPayoutBroadcast(existing.payoutId, {
            nonce: allocatedNonce.toString(),
            payoutTxHash: hash,
          });
        }
        return hash || signed.txHash;
      },
    );

    const finality = await fetchConcordiumTransactionFinality(this.network, txHash, {
      ...this.readerOpts,
      pollTimeoutMs: 45_000,
    });
    if (finality.status === 'finalized' && finality.actualFeeAtomic !== undefined) {
      return this.ledger.finalizeSellerPayout(existing.payoutId, txHash, finality.actualFeeAtomic);
    }
    if (finality.status === 'rejected' && finality.actualFeeAtomic !== undefined) {
      return this.ledger.reconcileRejectedSellerPayout(existing.payoutId, finality.actualFeeAtomic);
    }
    return this.ledger.listSellerPayouts().find((p) => p.payoutId === existing.payoutId)!;
  }

  /**
   * Pays an external on-chain merchant from the hosted treasury (after Spend Control reserved the order).
   * Enforces the owner's signed `maxBuyerFeeAtomic` ceiling BEFORE signing/broadcasting!
   * Persists the external payout record and deterministic `txHash` BEFORE gRPC broadcast!
   */
  async executeExternalMerchantPayout(input: {
    orderId: string;
    ownerDid: string;
    destinationAddress: string;
    amountAtomic: string;
    feePayer: HostedFeePayer;
    maxBuyerFeeAtomic?: string;
  }): Promise<{ txHash: string; actualFeeAtomic?: string; blockHash?: string; record: HostedExternalPayoutRecord }> {
    if (!this.signerClient) {
      throw new Error('Isolated treasury signer is not configured in this process; external payout remains queued for agentos-payout.');
    }
    if (!this.isReadinessFresh()) {
      const check = await this.verifyReadiness(true);
      if (!check.verified) throw new Error(`Treasury signer readiness check failed: ${check.reason}`);
    }
    const estFee = await this.estimateSimpleTransferFeeAtomic();
    const queued = this.ledger.queueExternalMerchantPayout({
      orderId: input.orderId,
      ownerDid: input.ownerDid,
      destinationAddress: input.destinationAddress,
      amountAtomic: input.amountAtomic,
      feePayer: input.feePayer,
      reservedFeeAtomic: input.feePayer === 'buyer' ? estFee : '0',
      maxBuyerFeeAtomic: input.maxBuyerFeeAtomic,
    });

    if (queued.status === 'settled' && queued.payoutTxHash) {
      return { txHash: queued.payoutTxHash, actualFeeAtomic: queued.actualFeeAtomic, record: queued };
    }
    if (queued.status === 'broadcasting' && queued.payoutTxHash) {
      const fin = await fetchConcordiumTransactionFinality(this.network, queued.payoutTxHash, {
        ...this.readerOpts,
        pollTimeoutMs: 30_000,
      });
      if (fin.status === 'finalized' && fin.actualFeeAtomic !== undefined) {
        const rec = this.ledger.finalizeExternalPayout(queued.payoutId, queued.payoutTxHash, fin.actualFeeAtomic);
        return { txHash: queued.payoutTxHash, actualFeeAtomic: fin.actualFeeAtomic, blockHash: fin.blockHash, record: rec };
      }
      if (fin.status === 'rejected' && fin.actualFeeAtomic !== undefined) {
        const rec = this.ledger.reconcileRejectedExternalPayout(queued.payoutId, fin.actualFeeAtomic);
        throw new Error(`External merchant payout rejected on-chain (actualFeeAtomic=${rec.actualFeeAtomic}).`);
      }
      return { txHash: queued.payoutTxHash, record: queued };
    }

    // H3: Enforce signed owner fee ceiling BEFORE signing/broadcasting!
    const effectiveMaxBuyerFee = input.maxBuyerFeeAtomic ?? queued.maxBuyerFeeAtomic;
    if (
      input.feePayer === 'buyer' &&
      effectiveMaxBuyerFee !== undefined &&
      /^\d+$/.test(effectiveMaxBuyerFee) &&
      BigInt(estFee) > BigInt(effectiveMaxBuyerFee)
    ) {
      throw new Error(
        `HOSTED_FEE_EXCEEDS_SIGNED_CEILING: Live Concordium fee (${estFee} microCCD) exceeds signed max buyer fee ceiling (${effectiveMaxBuyerFee} microCCD). Stopped before signing.`,
      );
    }

    const { result: txHash } = await this.nonceAllocator.withAllocatedNonce(
      this.network,
      this.treasuryAddress,
      async () => (await fetchConcordiumNextAccountNonce(this.network, this.treasuryAddress, this.readerOpts)).nonce,
      async (allocatedNonce) => {
        const signed = await this.signerClient!.signAuthorizedPayout({
          payoutId: queued.payoutId,
          sourceRecordId: input.orderId,
          purpose: 'external_merchant_order',
          network: this.network,
          treasuryAddress: this.treasuryAddress,
          destination: input.destinationAddress,
          amountAtomic: input.amountAtomic,
          feePayer: input.feePayer,
          estimatedFeeAtomic: estFee,
          nonce: allocatedNonce,
        });
        // Persist deterministic txHash + nonce BEFORE gRPC send!
        this.ledger.markExternalPayoutBroadcast(queued.payoutId, {
          nonce: allocatedNonce.toString(),
          payoutTxHash: signed.txHash,
        });
        const hash = await this.broadcastSignedTx(signed.transaction, signed.signature);
        if (hash && hash.toLowerCase() !== signed.txHash.toLowerCase()) {
          this.ledger.markExternalPayoutBroadcast(queued.payoutId, {
            nonce: allocatedNonce.toString(),
            payoutTxHash: hash,
          });
        }
        return hash || signed.txHash;
      },
    );

    const finality = await fetchConcordiumTransactionFinality(this.network, txHash, {
      ...this.readerOpts,
      pollTimeoutMs: 45_000,
    });
    if (finality.status === 'finalized' && finality.actualFeeAtomic !== undefined) {
      const rec = this.ledger.finalizeExternalPayout(queued.payoutId, txHash, finality.actualFeeAtomic);
      return {
        txHash,
        actualFeeAtomic: finality.actualFeeAtomic,
        blockHash: finality.blockHash,
        record: rec,
      };
    }
    if (finality.status === 'rejected' && finality.actualFeeAtomic !== undefined) {
      this.ledger.reconcileRejectedExternalPayout(queued.payoutId, finality.actualFeeAtomic);
      throw new Error(`External merchant payout rejected on-chain (tx=${txHash}, fee=${finality.actualFeeAtomic}).`);
    }
    const latest = this.ledger.listExternalPayouts().find((p) => p.payoutId === queued.payoutId)!;
    return { txHash, record: latest };
  }

  close(): void {
    this.stopBackgroundDepositScanner();
    this.ledger.close();
  }
}
