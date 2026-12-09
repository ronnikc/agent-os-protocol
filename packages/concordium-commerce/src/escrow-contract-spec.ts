// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Concordium Protocol-Level Escrow Commitment & Memo Schema (PLL-Ready — Zero Custom Smart Contracts)
 * (`@agent-os-protocol/concordium-commerce` — Phase 17 / AO-17D).
 *
 * Architectural stance:
 *  Agent OS Protocol intentionally avoids writing or deploying custom Rust/WASM smart contracts
 *  and is waiting for Concordium's Protocol-Level Locking (PLL) upgrade for native on-chain locks.
 *  Today, this module standardizes the deterministic 32-byte commitment hash, 34-byte `a0e5`
 *  Concordium transfer memo, and canonical JSON/hex parameter payloads paired with
 *  `VerifierGatedEscrowEngine` (`CCD`, `PLT`, `CIS2`) so commitments bind cleanly onto native
 *  transfers today and drop directly into Concordium PLL once released.
 *
 * Non-custodial & offline-verifiable: builds canonical deterministic payloads and 32-byte
 * commitment hashes locally without touching private keys or submitting on-chain transactions.
 */

import { createHash } from 'node:crypto';
import { canonicalDecisionJson } from '@agent-os-protocol/protocol-core';

export const PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract';
export const CONCORDIUM_ESCROW_SCHEMA_VERSION = 'agent-os-ccd-escrow-v1';
export const CONCORDIUM_ESCROW_CONTRACT_NAME = 'agent_os_escrow';

export type ConcordiumEscrowAssetKind = 'CCD' | 'PLT' | 'CIS2';
export type ConcordiumEscrowNetwork = 'ccd:mainnet' | 'ccd:testnet';

export interface ConcordiumEscrowCommitmentInput {
  escrowId: string;
  network: ConcordiumEscrowNetwork;
  buyerAddress: string;
  sellerAddress: string;
  assetKind: ConcordiumEscrowAssetKind;
  /** Atomic units string (microCCD for CCD, smallest unit for PLT/CIS2). */
  amount: string;
  /** Required for `PLT` (token symbol/ID e.g. `EURR`) or `CIS2` (`<index>,<subindex>:<tokenId>`). */
  tokenId?: string;
  verifierContractSha256: string;
  buyerDecisionReceiptDigest: string;
  arbitrators: string[];
  arbitratorQuorumM: number;
  expiresAtUnix: number;
}

export interface ConcordiumEscrowCommitment {
  schemaVersion: string;
  /** 64-char lowercase hex (32-byte SHA-256 commitment). */
  commitmentHex: string;
  /** Concordium transfer memo hex (`a0e5` domain tag + 32-byte commitment = 34 bytes <= 256-byte limit). */
  memoHex: string;
  canonicalPreimage: string;
}

export type ConcordiumEscrowEntrypoint =
  | 'agent_os_escrow.lock'
  | 'agent_os_escrow.release_with_verdict'
  | 'agent_os_escrow.open_dispute'
  | 'agent_os_escrow.settle_arbitration';

export interface ConcordiumEscrowCallPayload {
  schemaVersion: string;
  contractName: string;
  entrypoint: ConcordiumEscrowEntrypoint;
  assetKind?: ConcordiumEscrowAssetKind;
  commitmentHex: string;
  memoHex?: string;
  canonicalJson: string;
  /** UTF-8 hex encoding of the canonical contract parameter JSON. */
  parameterHex: string;
  parameterByteLength: number;
}

export interface EncodeEscrowReleaseInput {
  escrowId: string;
  commitmentHex: string;
  verdictId: string;
  verdictPassed: boolean;
  verifierContractSha256: string;
  artifactSha256: string;
  executedAtUnix: number;
}

export interface EncodeEscrowOpenDisputeInput {
  escrowId: string;
  commitmentHex: string;
  openedByAddress: string;
  disputeAuditSha256: string;
  reason: string;
  openedAtUnix: number;
}

export interface EncodeEscrowArbitrationInput {
  escrowId: string;
  commitmentHex: string;
  disputeAuditSha256: string;
  /** Basis points (0..10000) paid to seller; `sellerShareBps + buyerRefundBps` MUST equal 10000. */
  sellerShareBps: number;
  buyerRefundBps: number;
  arbitratorQuorumM: number;
  arbitratorAddresses: string[];
  arbitratorReceiptDigests: string[];
  settledAtUnix: number;
}

const CONCORDIUM_BASE58_ADDR_RE = /^[34][1-9A-HJ-NP-Za-km-z]{49}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const POSITIVE_INT_RE = /^[1-9]\d*$/;

export function isValidConcordiumAddress(address: string): boolean {
  return CONCORDIUM_BASE58_ADDR_RE.test(String(address ?? '').trim());
}

function assertSha256(value: string, label: string): string {
  const norm = String(value ?? '').trim().toLowerCase();
  if (!SHA256_HEX_RE.test(norm)) {
    throw new Error(`${label} must be a 64-character hex SHA-256 digest.`);
  }
  return norm;
}

function assertConcordiumAddress(value: string, label: string): string {
  const norm = String(value ?? '').trim();
  if (!isValidConcordiumAddress(norm)) {
    throw new Error(`${label} must be a valid 50-char Concordium Base58Check account address.`);
  }
  return norm;
}

function assertPositiveUnix(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer Unix timestamp (seconds).`);
  }
  return value;
}

/**
 * Compute the deterministic 32-byte on-chain escrow commitment matching `VerifierGatedEscrowEngine`.
 */
export function computeEscrowOnChainCommitment(
  input: ConcordiumEscrowCommitmentInput,
): ConcordiumEscrowCommitment {
  const escrowId = String(input.escrowId ?? '').trim();
  if (!escrowId || escrowId.length > 64) {
    throw new Error('escrowId must be a non-empty string (<= 64 chars).');
  }
  if (input.network !== 'ccd:mainnet' && input.network !== 'ccd:testnet') {
    throw new Error(`Unsupported Concordium network: ${String(input.network)}`);
  }
  const buyerAddress = assertConcordiumAddress(input.buyerAddress, 'buyerAddress');
  const sellerAddress = assertConcordiumAddress(input.sellerAddress, 'sellerAddress');
  if (buyerAddress === sellerAddress) {
    throw new Error('buyerAddress and sellerAddress must be distinct Concordium accounts.');
  }
  if (input.assetKind !== 'CCD' && input.assetKind !== 'PLT' && input.assetKind !== 'CIS2') {
    throw new Error(`Unsupported escrow assetKind: ${String(input.assetKind)}`);
  }
  const amount = String(input.amount ?? '').trim();
  if (!POSITIVE_INT_RE.test(amount)) {
    throw new Error('amount must be a positive integer string in atomic units.');
  }
  const tokenId = input.tokenId?.trim();
  if ((input.assetKind === 'PLT' || input.assetKind === 'CIS2') && !tokenId) {
    throw new Error(`tokenId is required when assetKind is ${input.assetKind}.`);
  }
  const verifierContractSha256 = assertSha256(input.verifierContractSha256, 'verifierContractSha256');
  const buyerDecisionReceiptDigest = assertSha256(
    input.buyerDecisionReceiptDigest,
    'buyerDecisionReceiptDigest',
  );

  const normalizedArbitrators = [...new Set(input.arbitrators.map((a) => assertConcordiumAddress(a, 'arbitrator')))].sort();
  if (normalizedArbitrators.length === 0) {
    throw new Error('At least one designated arbitrator Concordium address is required.');
  }
  if (
    !Number.isInteger(input.arbitratorQuorumM) ||
    input.arbitratorQuorumM < 1 ||
    input.arbitratorQuorumM > normalizedArbitrators.length
  ) {
    throw new Error(
      `arbitratorQuorumM (${input.arbitratorQuorumM}) must be between 1 and arbitrator count (${normalizedArbitrators.length}).`,
    );
  }
  const expiresAtUnix = assertPositiveUnix(input.expiresAtUnix, 'expiresAtUnix');

  const preimageObj = {
    escrowId,
    network: input.network,
    buyerAddress,
    sellerAddress,
    assetKind: input.assetKind,
    amount,
    ...(tokenId ? { tokenId } : {}),
    verifierContractSha256,
    buyerDecisionReceiptDigest,
    arbitrators: normalizedArbitrators,
    arbitratorQuorumM: input.arbitratorQuorumM,
    expiresAtUnix,
  };
  const canonicalPreimage = `${CONCORDIUM_ESCROW_SCHEMA_VERSION}:${canonicalDecisionJson(preimageObj)}`;
  const commitmentHex = createHash('sha256').update(canonicalPreimage, 'utf8').digest('hex');

  return {
    schemaVersion: CONCORDIUM_ESCROW_SCHEMA_VERSION,
    commitmentHex,
    memoHex: `a0e5${commitmentHex}`,
    canonicalPreimage,
  };
}

function buildPayload(
  entrypoint: ConcordiumEscrowEntrypoint,
  commitmentHex: string,
  paramsObj: Record<string, unknown>,
  extra?: { assetKind?: ConcordiumEscrowAssetKind; memoHex?: string },
): ConcordiumEscrowCallPayload {
  const canonicalJson = canonicalDecisionJson(paramsObj);
  const buf = Buffer.from(canonicalJson, 'utf8');
  return {
    schemaVersion: CONCORDIUM_ESCROW_SCHEMA_VERSION,
    contractName: CONCORDIUM_ESCROW_CONTRACT_NAME,
    entrypoint,
    ...(extra?.assetKind ? { assetKind: extra.assetKind } : {}),
    commitmentHex,
    ...(extra?.memoHex ? { memoHex: extra.memoHex } : {}),
    canonicalJson,
    parameterHex: buf.toString('hex'),
    parameterByteLength: buf.byteLength,
  };
}

export function encodeEscrowLockParams(
  input: ConcordiumEscrowCommitmentInput,
): ConcordiumEscrowCallPayload {
  const commitment = computeEscrowOnChainCommitment(input);
  const paramsObj = {
    schema_version: CONCORDIUM_ESCROW_SCHEMA_VERSION,
    escrow_id: input.escrowId.trim(),
    network: input.network,
    buyer: input.buyerAddress.trim(),
    seller: input.sellerAddress.trim(),
    asset_kind: input.assetKind,
    amount: input.amount.trim(),
    ...(input.tokenId?.trim() ? { token_id: input.tokenId.trim() } : {}),
    verifier_contract_sha256: input.verifierContractSha256.trim().toLowerCase(),
    buyer_decision_receipt_digest: input.buyerDecisionReceiptDigest.trim().toLowerCase(),
    arbitrators: [...new Set(input.arbitrators.map((a) => a.trim()))].sort(),
    arbitrator_quorum_m: input.arbitratorQuorumM,
    expires_at_unix: input.expiresAtUnix,
    commitment_hex: commitment.commitmentHex,
  };
  return buildPayload('agent_os_escrow.lock', commitment.commitmentHex, paramsObj, {
    assetKind: input.assetKind,
    memoHex: commitment.memoHex,
  });
}

export function encodeEscrowReleaseParams(
  input: EncodeEscrowReleaseInput,
): ConcordiumEscrowCallPayload {
  if (input.verdictPassed !== true) {
    throw new Error('escrow.release_with_verdict refuses non-passing verification verdicts.');
  }
  const escrowId = String(input.escrowId ?? '').trim();
  if (!escrowId) throw new Error('escrowId is required.');
  const verdictId = String(input.verdictId ?? '').trim();
  if (!verdictId) throw new Error('verdictId is required.');

  const commitmentHex = assertSha256(input.commitmentHex, 'commitmentHex');
  const verifierContractSha256 = assertSha256(input.verifierContractSha256, 'verifierContractSha256');
  const artifactSha256 = assertSha256(input.artifactSha256, 'artifactSha256');
  const executedAtUnix = assertPositiveUnix(input.executedAtUnix, 'executedAtUnix');

  return buildPayload('agent_os_escrow.release_with_verdict', commitmentHex, {
    schema_version: CONCORDIUM_ESCROW_SCHEMA_VERSION,
    escrow_id: escrowId,
    commitment_hex: commitmentHex,
    verdict_id: verdictId,
    verdict_passed: true,
    verifier_contract_sha256: verifierContractSha256,
    artifact_sha256: artifactSha256,
    executed_at_unix: executedAtUnix,
  });
}

export function encodeEscrowOpenDisputeParams(
  input: EncodeEscrowOpenDisputeInput,
): ConcordiumEscrowCallPayload {
  const escrowId = String(input.escrowId ?? '').trim();
  if (!escrowId) throw new Error('escrowId is required.');
  const commitmentHex = assertSha256(input.commitmentHex, 'commitmentHex');
  const openedByAddress = assertConcordiumAddress(input.openedByAddress, 'openedByAddress');
  const disputeAuditSha256 = assertSha256(input.disputeAuditSha256, 'disputeAuditSha256');
  const reason = String(input.reason ?? '').trim();
  if (!reason || reason.length > 256) {
    throw new Error('reason must be a non-empty string (<= 256 chars).');
  }
  const openedAtUnix = assertPositiveUnix(input.openedAtUnix, 'openedAtUnix');

  return buildPayload('agent_os_escrow.open_dispute', commitmentHex, {
    schema_version: CONCORDIUM_ESCROW_SCHEMA_VERSION,
    escrow_id: escrowId,
    commitment_hex: commitmentHex,
    opened_by: openedByAddress,
    dispute_audit_sha256: disputeAuditSha256,
    reason,
    opened_at_unix: openedAtUnix,
  });
}

export function encodeEscrowArbitrationParams(
  input: EncodeEscrowArbitrationInput,
): ConcordiumEscrowCallPayload {
  const escrowId = String(input.escrowId ?? '').trim();
  if (!escrowId) throw new Error('escrowId is required.');
  const commitmentHex = assertSha256(input.commitmentHex, 'commitmentHex');
  const disputeAuditSha256 = assertSha256(input.disputeAuditSha256, 'disputeAuditSha256');

  if (
    !Number.isInteger(input.sellerShareBps) ||
    !Number.isInteger(input.buyerRefundBps) ||
    input.sellerShareBps < 0 ||
    input.buyerRefundBps < 0 ||
    input.sellerShareBps + input.buyerRefundBps !== 10_000
  ) {
    throw new Error('sellerShareBps and buyerRefundBps must be non-negative integers summing to 10000.');
  }

  const uniqueArbitrators = [...new Set(input.arbitratorAddresses.map((a) => assertConcordiumAddress(a, 'arbitrator')))];
  const uniqueReceipts = [...new Set(input.arbitratorReceiptDigests.map((d) => assertSha256(d, 'arbitratorReceiptDigest')))];
  if (
    !Number.isInteger(input.arbitratorQuorumM) ||
    input.arbitratorQuorumM < 1 ||
    uniqueArbitrators.length < input.arbitratorQuorumM ||
    uniqueReceipts.length < input.arbitratorQuorumM
  ) {
    throw new Error(
      `Arbitration requires at least M=${input.arbitratorQuorumM} unique arbitrator addresses and receipt digests.`,
    );
  }
  const settledAtUnix = assertPositiveUnix(input.settledAtUnix, 'settledAtUnix');

  return buildPayload('agent_os_escrow.settle_arbitration', commitmentHex, {
    schema_version: CONCORDIUM_ESCROW_SCHEMA_VERSION,
    escrow_id: escrowId,
    commitment_hex: commitmentHex,
    dispute_audit_sha256: disputeAuditSha256,
    seller_share_bps: input.sellerShareBps,
    buyer_refund_bps: input.buyerRefundBps,
    arbitrator_quorum_m: input.arbitratorQuorumM,
    arbitrators: uniqueArbitrators.sort(),
    arbitrator_receipt_digests: uniqueReceipts.sort(),
    settled_at_unix: settledAtUnix,
  });
}
