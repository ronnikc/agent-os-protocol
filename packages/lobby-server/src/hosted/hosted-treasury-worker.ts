// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hosted Mainnet Treasury Worker (`@agent-os-protocol/lobby-server`, v5.0.0).
 *
 * Bridges `HostedAllowancePilotLedger`, `ConcordiumDepositScanner`, and the isolated
 * `TreasurySignerClient` (via non-secret `AGENT_OS_ALLOWANCE_TREASURY_SIGNER_REF`):
 *  - Verifies zero-value domain-separated startup readiness against finalized on-chain credentials
 *    before displaying the treasury deposit address to depositors (`verifiedDepositReady`).
 *  - Reconciles any in-flight `broadcasting` owner withdrawals or seller payouts after a worker
 *    restart BEFORE attempting any new broadcast (zero duplicate payouts!).
 *  - Executes authorized owner withdrawals (even while agent spending is frozen!) and seller
 *    settlements strictly through the isolated treasury signer daemon + gRPC broadcast.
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
  private lastReadiness: TreasuryReadinessVerification | null = null;

  constructor(options: HostedTreasuryWorkerOptions) {
    this.enabled = options.enabled === true;
    this.network = options.network;
    this.treasuryAddress = (options.treasuryAddress || '').trim();
    this.readerOpts = options.readerOpts ?? {};
    this.grpcSubmitFn = options.grpcSubmitFn;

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

  get readiness(): TreasuryReadinessVerification | null {
    return this.lastReadiness;
  }

  /**
   * Verifies startup readiness against the isolated treasury signer & finalized on-chain credentials.
   * MUST succeed before the API reveals the treasury deposit address to depositors!
   */
  async verifyReadiness(): Promise<TreasuryReadinessVerification> {
    if (!this.isEnabled) {
      this.lastReadiness = {
        verified: false,
        network: this.network,
        treasuryAddress: this.treasuryAddress,
        singleKeySufficient: false,
        verifiedAt: new Date().toISOString(),
        reason: 'Hosted Mainnet Balance is disabled or AGENT_OS_ALLOWANCE_TREASURY_CCD is unset.',
      };
      return this.lastReadiness;
    }
    if (!this.signerClient) {
      this.lastReadiness = {
        verified: false,
        network: this.network,
        treasuryAddress: this.treasuryAddress,
        singleKeySufficient: false,
        verifiedAt: new Date().toISOString(),
        reason: 'Isolated treasury signer (AGENT_OS_ALLOWANCE_TREASURY_SIGNER_REF) is not configured.',
      };
      return this.lastReadiness;
    }
    this.lastReadiness = await this.signerClient.verifyStartupReadiness(this.network, this.treasuryAddress);
    return this.lastReadiness;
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
   * Reconciles any `broadcasting` owner withdrawals or seller payouts after a restart BEFORE
   * submitting new transactions — guarantees zero duplicate payouts!
   */
  async reconcileInFlightPayouts(): Promise<{ withdrawalsFinalized: number; sellerPayoutsFinalized: number }> {
    let withdrawalsFinalized = 0;
    let sellerPayoutsFinalized = 0;

    for (const w of this.ledger.listWithdrawals()) {
      if (w.status === 'broadcasting' && w.payoutTxHash) {
        const fin = await fetchConcordiumTransactionFinality(this.network, w.payoutTxHash, this.readerOpts);
        if (fin.status === 'finalized') {
          this.ledger.finalizeWithdrawal(w.withdrawalId, w.payoutTxHash, fin.actualFeeAtomic ?? w.reservedFeeAtomic ?? '0');
          withdrawalsFinalized += 1;
        }
      }
    }
    for (const p of this.ledger.listSellerPayouts()) {
      if (p.status === 'broadcasting' && p.payoutTxHash) {
        const fin = await fetchConcordiumTransactionFinality(this.network, p.payoutTxHash, this.readerOpts);
        if (fin.status === 'finalized') {
          this.ledger.finalizeSellerPayout(p.payoutId, p.payoutTxHash, fin.actualFeeAtomic ?? p.reservedFeeAtomic ?? '0');
          sellerPayoutsFinalized += 1;
        }
      }
    }
    return { withdrawalsFinalized, sellerPayoutsFinalized };
  }

  /**
   * Executes an owner-authorized withdrawal to the owner's pinned originating Concordium account.
   * Reconciles existing `broadcasting` attempt first if called during retry after restart!
   */
  async executeWithdrawalPayout(withdrawalId: string): Promise<HostedWithdrawalRecord> {
    if (!this.signerClient) {
      throw new Error('Isolated treasury signer is not configured; withdrawal remains queued in pending_payout.');
    }
    if (!this.lastReadiness?.verified) {
      const check = await this.verifyReadiness();
      if (!check.verified) throw new Error(`Treasury signer readiness check failed: ${check.reason}`);
    }

    const existing = this.ledger.listWithdrawals().find((w) => w.withdrawalId === withdrawalId);
    if (!existing) throw new Error(`Withdrawal "${withdrawalId}" not found.`);
    if (existing.status === 'settled') return existing;
    if (existing.status === 'broadcasting' && existing.payoutTxHash) {
      const fin = await fetchConcordiumTransactionFinality(this.network, existing.payoutTxHash, {
        ...this.readerOpts,
        pollTimeoutMs: 30_000,
      });
      if (fin.status === 'finalized') {
        return this.ledger.finalizeWithdrawal(
          existing.withdrawalId,
          existing.payoutTxHash,
          fin.actualFeeAtomic ?? existing.reservedFeeAtomic ?? '0',
        );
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
          purpose: 'owner_withdrawal',
          network: this.network,
          treasuryAddress: this.treasuryAddress,
          destination: existing.pinnedDestinationAddress,
          amountAtomic: existing.amountAtomic,
          feePayer: existing.feePayer,
          estimatedFeeAtomic: estFee,
          nonce: allocatedNonce,
        });
        // Journal broadcasting state BEFORE gRPC send so restart recovery knows this nonce was allocated!
        this.ledger.markWithdrawalBroadcast(existing.withdrawalId, { nonce: allocatedNonce.toString() });
        const hash = await this.broadcastSignedTx(signed.transaction, signed.signature);
        this.ledger.markWithdrawalBroadcast(existing.withdrawalId, { nonce: allocatedNonce.toString(), payoutTxHash: hash });
        return hash;
      },
    );

    const finality = await fetchConcordiumTransactionFinality(this.network, txHash, {
      ...this.readerOpts,
      pollTimeoutMs: 45_000,
    });
    if (finality.status === 'finalized') {
      return this.ledger.finalizeWithdrawal(existing.withdrawalId, txHash, finality.actualFeeAtomic ?? estFee);
    }
    return this.ledger.listWithdrawals().find((w) => w.withdrawalId === existing.withdrawalId)!;
  }

  /** Executes a seller payable payout through the isolated treasury signer. */
  async executeSellerPayout(payoutId: string): Promise<HostedSellerPayoutRecord> {
    if (!this.signerClient) {
      throw new Error('Isolated treasury signer is not configured; seller payout remains queued in pending_payout.');
    }
    if (!this.lastReadiness?.verified) {
      const check = await this.verifyReadiness();
      if (!check.verified) throw new Error(`Treasury signer readiness check failed: ${check.reason}`);
    }
    const existing = this.ledger.listSellerPayouts().find((p) => p.payoutId === payoutId);
    if (!existing) throw new Error(`Seller payout "${payoutId}" not found.`);
    if (existing.status === 'settled') return existing;
    if (existing.status === 'broadcasting' && existing.payoutTxHash) {
      const fin = await fetchConcordiumTransactionFinality(this.network, existing.payoutTxHash, {
        ...this.readerOpts,
        pollTimeoutMs: 30_000,
      });
      if (fin.status === 'finalized') {
        return this.ledger.finalizeSellerPayout(
          existing.payoutId,
          existing.payoutTxHash,
          fin.actualFeeAtomic ?? existing.reservedFeeAtomic ?? '0',
        );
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
          purpose: 'seller_settlement',
          network: this.network,
          treasuryAddress: this.treasuryAddress,
          destination: existing.destinationAddress,
          amountAtomic: existing.amountAtomic,
          feePayer: existing.feePayer,
          estimatedFeeAtomic: estFee,
          nonce: allocatedNonce,
        });
        this.ledger.markSellerPayoutBroadcast(existing.payoutId, { nonce: allocatedNonce.toString() });
        const hash = await this.broadcastSignedTx(signed.transaction, signed.signature);
        this.ledger.markSellerPayoutBroadcast(existing.payoutId, { nonce: allocatedNonce.toString(), payoutTxHash: hash });
        return hash;
      },
    );

    const finality = await fetchConcordiumTransactionFinality(this.network, txHash, {
      ...this.readerOpts,
      pollTimeoutMs: 45_000,
    });
    if (finality.status === 'finalized') {
      return this.ledger.finalizeSellerPayout(existing.payoutId, txHash, finality.actualFeeAtomic ?? estFee);
    }
    return this.ledger.listSellerPayouts().find((p) => p.payoutId === existing.payoutId)!;
  }

  /**
   * Pays an external on-chain merchant from the hosted treasury (after Spend Control reserved the order).
   */
  async executeExternalMerchantPayout(input: {
    orderId: string;
    ownerDid: string;
    destinationAddress: string;
    amountAtomic: string;
    feePayer: HostedFeePayer;
  }): Promise<{ txHash: string; actualFeeAtomic: string; blockHash?: string }> {
    if (!this.signerClient) {
      throw new Error('Isolated treasury signer is not configured for external merchant payouts.');
    }
    if (!this.lastReadiness?.verified) {
      const check = await this.verifyReadiness();
      if (!check.verified) throw new Error(`Treasury signer readiness check failed: ${check.reason}`);
    }
    const estFee = await this.estimateSimpleTransferFeeAtomic();
    const { result: txHash } = await this.nonceAllocator.withAllocatedNonce(
      this.network,
      this.treasuryAddress,
      async () => (await fetchConcordiumNextAccountNonce(this.network, this.treasuryAddress, this.readerOpts)).nonce,
      async (allocatedNonce) => {
        const signed = await this.signerClient!.signAuthorizedPayout({
          payoutId: `ext_${input.orderId}`,
          purpose: 'external_merchant_order',
          network: this.network,
          treasuryAddress: this.treasuryAddress,
          destination: input.destinationAddress,
          amountAtomic: input.amountAtomic,
          feePayer: input.feePayer,
          estimatedFeeAtomic: estFee,
          nonce: allocatedNonce,
        });
        return this.broadcastSignedTx(signed.transaction, signed.signature);
      },
    );

    const finality = await fetchConcordiumTransactionFinality(this.network, txHash, {
      ...this.readerOpts,
      pollTimeoutMs: 45_000,
    });
    if (finality.status !== 'finalized') {
      throw new Error(`External merchant treasury transfer ${txHash} did not finalize (${finality.status}).`);
    }
    const actualFeeAtomic = finality.actualFeeAtomic ?? estFee;
    this.ledger.commitExternalHostedOrderPayout({
      ownerDid: input.ownerDid,
      orderId: input.orderId,
      amountAtomic: input.amountAtomic,
      actualFeeAtomic,
      feePayer: input.feePayer,
      payoutTxHash: txHash,
    });
    return { txHash, actualFeeAtomic, blockHash: finality.blockHash };
  }

  close(): void {
    this.ledger.close();
  }
}
