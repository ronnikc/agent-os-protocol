// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Finalized Agent ID Operation Reconciliation, Exact Agent Card Byte-Hash
 * Verification, Ownership-Transfer Invalidation, and Cross-Chain Key Proofs
 * (Solana Ed25519 & Ethereum EIP-191 / Safe / ERC-8004 seams).
 */

import {
  createHash,
  createPublicKey,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { validateGenesisNetworkRef } from './contracts.js';

export interface CanonicalRegistryCoordinates {
  networkCaip2: string;
  genesisPrefix: string;
  contractIndex: string;
  contractSubindex: string;
  tokenId: string;
  canonicalAddress: string;
}

export function createCanonicalRegistryCoordinates(params: {
  network: string;
  expectedGenesisHash?: string;
  contractIndex: string | number | bigint;
  contractSubindex?: string | number | bigint;
  tokenId: string | number | bigint;
}): CanonicalRegistryCoordinates {
  const net = validateGenesisNetworkRef(params.network, params.expectedGenesisHash);
  const idx = String(params.contractIndex).trim();
  const sub = String(params.contractSubindex ?? 0).trim();
  const tok = String(params.tokenId).trim();
  if (!/^\d+$/.test(idx) || !/^\d+$/.test(sub) || !/^[0-9a-fA-F]+$/.test(tok)) {
    throw new Error('Invalid Concordium contract index, subindex, or tokenId');
  }
  return {
    networkCaip2: net.canonicalCaip2,
    genesisPrefix: net.genesisPrefix,
    contractIndex: idx,
    contractSubindex: sub,
    tokenId: tok.toLowerCase(),
    canonicalAddress: `${net.canonicalCaip2}:contract:${idx},${sub}:token:${tok.toLowerCase()}`,
  };
}

// ── Immutable Agent Card Exact Byte-Hash Verification ─────────────────────

const INLINE_SECRET_RE = /sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

export interface CardByteVerificationResult {
  valid: boolean;
  actualHashHex?: string;
  byteLength?: number;
  reason?: string;
}

export function verifyAgentCardExactBytes(
  rawBytes: Buffer | Uint8Array | string,
  expectedHashHex: string,
  maxBytes = 65_536,
): CardByteVerificationResult {
  if (!/^[0-9a-f]{64}$/i.test(expectedHashHex)) {
    return { valid: false, reason: 'invalid_expected_hash_hex' };
  }
  const buf = typeof rawBytes === 'string' ? Buffer.from(rawBytes, 'utf8') : Buffer.from(rawBytes);
  if (buf.byteLength === 0 || buf.byteLength > maxBytes) {
    return { valid: false, byteLength: buf.byteLength, reason: 'card_byte_size_out_of_bounds' };
  }
  const text = buf.toString('utf8');
  if (INLINE_SECRET_RE.test(text)) {
    return { valid: false, byteLength: buf.byteLength, reason: 'card_contains_inline_secret' };
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { valid: false, byteLength: buf.byteLength, reason: 'card_not_json_object' };
    }
  } catch {
    return { valid: false, byteLength: buf.byteLength, reason: 'card_invalid_json' };
  }

  const actualHashHex = createHash('sha256').update(buf).digest('hex');
  if (actualHashHex !== expectedHashHex.toLowerCase()) {
    return { valid: false, actualHashHex, byteLength: buf.byteLength, reason: 'card_hash_mismatch' };
  }
  return { valid: true, actualHashHex, byteLength: buf.byteLength };
}

export async function fetchAndVerifyAgentCardUrl(
  cardUrl: string,
  expectedHashHex: string,
  options: { fetchFn?: typeof fetch; allowLoopbackHttp?: boolean; maxBytes?: number } = {},
): Promise<CardByteVerificationResult> {
  let parsed: URL;
  try {
    parsed = new URL(cardUrl);
  } catch {
    return { valid: false, reason: 'invalid_card_url' };
  }
  const isLoopback =
    Boolean(options.allowLoopbackHttp) &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  if (parsed.protocol !== 'https:' && !isLoopback) {
    return { valid: false, reason: 'https_required_for_card_url' };
  }
  const fetchImpl = options.fetchFn ?? fetch;
  try {
    const res = await fetchImpl(parsed, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { valid: false, reason: `card_http_${res.status}` };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return verifyAgentCardExactBytes(buf, expectedHashHex, options.maxBytes ?? 65_536);
  } catch {
    return { valid: false, reason: 'card_fetch_failed' };
  }
}

// ── Owner-Scoped Idempotent Registry Operation Tracker ────────────────────

export type RegistryOperationKind = 'mint' | 'badge-update';
export type RegistryOperationStatus = 'prepared' | 'submitted' | 'finalized' | 'rejected' | 'uncertain';

export interface RegistryOperationRecord {
  operationId: string;
  tenant: string;
  ownerId: string;
  idempotencyKey: string;
  kind: RegistryOperationKind;
  networkCaip2: string;
  genesisPrefix: string;
  cardUrl: string;
  cardHashHex: string;
  status: RegistryOperationStatus;
  txHash?: string;
  coordinates?: CanonicalRegistryCoordinates;
  externalLinksCleared?: boolean;
  reason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FinalizedRegistryChainRecord {
  status: 'finalized' | 'pending' | 'rejected';
  ownerId?: string;
  contractIndex?: string;
  contractSubindex?: string;
  tokenId?: string;
  cardHashHex?: string;
  cardBytes?: Buffer | string;
  reason?: string;
}

export interface RegistryOperationTrackerOptions {
  /** Invoked when a finalized ownership transfer or revocation invalidates a previous owner's authority. */
  onAuthorityInvalidated?: (previousOwnerId: string, tenant: string, reason: string) => void;
  nowMs?: () => number;
}

export class RegistryOperationTracker {
  private readonly ops = new Map<string, RegistryOperationRecord>();
  private readonly idemIndex = new Map<string, string>(); // `${tenant}:${ownerId}:${idempotencyKey}` -> operationId
  private readonly tokenOwners = new Map<string, { tenant: string; ownerId: string; active: boolean; externalLinks: string[] }>();
  private readonly onAuthorityInvalidated?: RegistryOperationTrackerOptions['onAuthorityInvalidated'];
  private readonly nowMs: () => number;

  constructor(options: RegistryOperationTrackerOptions = {}) {
    this.onAuthorityInvalidated = options.onAuthorityInvalidated;
    this.nowMs = options.nowMs ?? Date.now;
  }

  /**
   * Prepares a new mint or badge-update operation idempotently. Repeating the same
   * `(tenant, ownerId, idempotencyKey)` returns the existing operation without creating a duplicate mint.
   */
  prepare(params: {
    tenant: string;
    ownerId: string;
    idempotencyKey: string;
    kind: RegistryOperationKind;
    network: string;
    expectedGenesisHash?: string;
    cardUrl: string;
    cardHashHex: string;
  }): { operation: RegistryOperationRecord; deduplicated: boolean } {
    const net = validateGenesisNetworkRef(params.network, params.expectedGenesisHash);
    if (!/^[0-9a-f]{64}$/i.test(params.cardHashHex)) {
      throw new Error('cardHashHex must be a 64-character hex SHA-256 digest');
    }
    if (!params.ownerId.trim() || !params.idempotencyKey.trim()) {
      throw new Error('ownerId and idempotencyKey are required');
    }

    const key = `${params.tenant}:${params.ownerId}:${params.idempotencyKey}`;
    const existingId = this.idemIndex.get(key);
    if (existingId) {
      const existing = this.ops.get(existingId)!;
      if (existing.cardHashHex !== params.cardHashHex.toLowerCase() || existing.networkCaip2 !== net.canonicalCaip2) {
        throw new Error('Idempotency key already bound to a different card hash or network');
      }
      return { operation: { ...existing }, deduplicated: true };
    }

    const nowIso = new Date(this.nowMs()).toISOString();
    const record: RegistryOperationRecord = {
      operationId: randomUUID(),
      tenant: params.tenant,
      ownerId: params.ownerId.trim(),
      idempotencyKey: params.idempotencyKey.trim(),
      kind: params.kind,
      networkCaip2: net.canonicalCaip2,
      genesisPrefix: net.genesisPrefix,
      cardUrl: params.cardUrl,
      cardHashHex: params.cardHashHex.toLowerCase(),
      status: 'prepared',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.ops.set(record.operationId, record);
    this.idemIndex.set(key, record.operationId);
    return { operation: { ...record }, deduplicated: false };
  }

  markSubmitted(operationId: string, ownerId: string, txHash?: string): RegistryOperationRecord {
    const op = this.ops.get(operationId);
    if (!op || op.ownerId !== ownerId) throw new Error('Registry operation not found for owner');
    if (op.status === 'finalized') return { ...op };
    if (txHash) {
      if (!/^[0-9a-f]{64}$/i.test(txHash)) throw new Error('Invalid 64-hex transaction hash');
      op.txHash = txHash.toLowerCase();
      op.status = 'submitted';
    } else {
      op.status = 'uncertain';
      op.reason = 'broadcast_response_lost_reconcile_on_chain';
    }
    op.updatedAt = new Date(this.nowMs()).toISOString();
    return { ...op };
  }

  get(operationId: string, tenant: string): RegistryOperationRecord | undefined {
    const op = this.ops.get(operationId);
    if (!op || op.tenant !== tenant) return undefined;
    return { ...op };
  }

  /**
   * Reconciles a submitted/uncertain operation against finalized on-chain state
   * and exact immutable Agent Card bytes. Never marks finalized if pending, wrong
   * owner, or card byte-hash mismatch.
   */
  async reconcile(
    operationId: string,
    tenant: string,
    readFinalized: (op: Readonly<RegistryOperationRecord>) => Promise<FinalizedRegistryChainRecord>,
  ): Promise<RegistryOperationRecord> {
    const op = this.ops.get(operationId);
    if (!op || op.tenant !== tenant) throw new Error('Registry operation not found');
    if (op.status === 'finalized') return { ...op };

    const chain = await readFinalized({ ...op });
    const nowIso = new Date(this.nowMs()).toISOString();

    if (chain.status === 'pending') {
      op.status = op.txHash ? 'submitted' : 'uncertain';
      op.reason = chain.reason ?? 'awaiting_chain_finalization';
      op.updatedAt = nowIso;
      return { ...op };
    }

    if (chain.status === 'rejected') {
      op.status = 'rejected';
      op.reason = chain.reason ?? 'transaction_rejected_on_chain';
      op.updatedAt = nowIso;
      return { ...op };
    }

    if (!chain.ownerId || chain.ownerId !== op.ownerId) {
      op.status = 'rejected';
      op.reason = 'finalized_owner_mismatch';
      op.updatedAt = nowIso;
      return { ...op };
    }

    if (chain.cardHashHex && chain.cardHashHex.toLowerCase() !== op.cardHashHex) {
      op.status = 'rejected';
      op.reason = 'finalized_card_hash_mismatch';
      op.updatedAt = nowIso;
      return { ...op };
    }

    if (chain.cardBytes !== undefined) {
      const byteCheck = verifyAgentCardExactBytes(chain.cardBytes, op.cardHashHex);
      if (!byteCheck.valid) {
        op.status = 'rejected';
        op.reason = byteCheck.reason ?? 'card_bytes_verification_failed';
        op.updatedAt = nowIso;
        return { ...op };
      }
    }

    if (!chain.contractIndex || !chain.tokenId) {
      op.status = 'rejected';
      op.reason = 'missing_finalized_token_coordinates';
      op.updatedAt = nowIso;
      return { ...op };
    }

    const coordinates = createCanonicalRegistryCoordinates({
      network: op.networkCaip2,
      contractIndex: chain.contractIndex,
      contractSubindex: chain.contractSubindex ?? '0',
      tokenId: chain.tokenId,
    });

    op.coordinates = coordinates;
    op.status = 'finalized';
    op.reason = undefined;
    op.updatedAt = nowIso;

    this.tokenOwners.set(coordinates.canonicalAddress, {
      tenant: op.tenant,
      ownerId: op.ownerId,
      active: true,
      externalLinks: [],
    });

    return { ...op };
  }

  /**
   * Records a finalized CIS-8004 ownership transfer: clears prior external references
   * and triggers `onAuthorityInvalidated` for the previous owner.
   */
  recordOwnershipTransfer(
    coordinates: CanonicalRegistryCoordinates,
    newOwnerId: string,
  ): { previousOwnerId?: string; externalLinksCleared: boolean } {
    const entry = this.tokenOwners.get(coordinates.canonicalAddress);
    const previousOwnerId = entry?.ownerId;
    const hadLinks = Boolean(entry && entry.externalLinks.length > 0);
    if (entry) {
      entry.ownerId = newOwnerId;
      entry.externalLinks = [];
      if (previousOwnerId && previousOwnerId !== newOwnerId) {
        this.onAuthorityInvalidated?.(previousOwnerId, entry.tenant, 'agent_id_ownership_transferred');
      }
    }
    return { previousOwnerId, externalLinksCleared: hadLinks || Boolean(entry) };
  }

  recordRevocation(coordinates: CanonicalRegistryCoordinates): boolean {
    const entry = this.tokenOwners.get(coordinates.canonicalAddress);
    if (!entry) return false;
    entry.active = false;
    entry.externalLinks = [];
    this.onAuthorityInvalidated?.(entry.ownerId, entry.tenant, 'agent_id_revoked');
    return true;
  }

  getTokenState(coordinates: CanonicalRegistryCoordinates) {
    const entry = this.tokenOwners.get(coordinates.canonicalAddress);
    return entry ? { ...entry, externalLinks: [...entry.externalLinks] } : undefined;
  }
}

// ── Cross-Chain Key-Control Proof Verification (Solana Ed25519 & EVM EIP-191 / Safe) ──

export type ExternalChainKind = 'solana' | 'ethereum';

export interface CrossChainKeyProofRequest {
  concordiumOwner: string;
  network: string;
  expectedGenesisHash?: string;
  externalChain: ExternalChainKind;
  externalAddress: string;
  nonce: string;
  /** Base64url or hex signature over `buildCrossChainBindingMessage(...)`. */
  signature: string;
  /** For Solana Ed25519: raw 32-byte public key hex or SPKI PEM/DER. */
  solanaPublicKeyHex?: string;
  /** Optional smart-wallet (e.g. Safe) owner address claiming threshold authority. */
  smartWalletSigner?: string;
}

export interface CrossChainKeyProofResult {
  verified: boolean;
  chain: ExternalChainKind;
  externalAddress: string;
  canonicalMessage?: string;
  reason?: string;
}

export interface CrossChainVerifierHooks {
  /** Recovers the 0x-prefixed 20-byte Ethereum address from an EIP-191 message + 65-byte hex signature. */
  recoverEthereumAddress?: (eip191Message: string, signatureHex: string) => Promise<string | null> | string | null;
  /** Optional live external-chain authority check for Safe / ERC-8004 smart wallets. */
  verifySmartWalletAuthority?: (params: {
    walletAddress: string;
    signerAddress: string;
    network: string;
  }) => Promise<boolean>;
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function buildCrossChainBindingMessage(params: {
  concordiumOwner: string;
  genesisPrefix: string;
  externalChain: ExternalChainKind;
  externalAddress: string;
  nonce: string;
}): string {
  return [
    'Agent OS Protocol CIS-8 Cross-Chain Key Proof',
    `concordium_owner:${params.concordiumOwner}`,
    `genesis:${params.genesisPrefix}`,
    `chain:${params.externalChain}`,
    `external_address:${params.externalAddress}`,
    `nonce:${params.nonce}`,
  ].join('\n');
}

export function signSolanaCrossChainProof(
  message: string,
  privateKey: KeyObject,
): string {
  return cryptoSign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64url');
}

/**
 * Verifies a cross-chain key-control proof linking an Ethereum or Solana account
 * to a Concordium owner on a validated genesis chain.
 */
export async function verifyCrossChainKeyProof(
  req: CrossChainKeyProofRequest,
  hooks: CrossChainVerifierHooks = {},
): Promise<CrossChainKeyProofResult> {
  let net;
  try {
    net = validateGenesisNetworkRef(req.network, req.expectedGenesisHash);
  } catch (err) {
    return { verified: false, chain: req.externalChain, externalAddress: req.externalAddress, reason: (err as Error).message };
  }

  const message = buildCrossChainBindingMessage({
    concordiumOwner: req.concordiumOwner.trim(),
    genesisPrefix: net.genesisPrefix,
    externalChain: req.externalChain,
    externalAddress: req.externalAddress.trim(),
    nonce: req.nonce.trim(),
  });

  if (req.externalChain === 'solana') {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(req.externalAddress.trim())) {
      return { verified: false, chain: 'solana', externalAddress: req.externalAddress, reason: 'invalid_solana_address' };
    }
    if (!req.solanaPublicKeyHex || !/^[0-9a-f]{64}$/i.test(req.solanaPublicKeyHex)) {
      return { verified: false, chain: 'solana', externalAddress: req.externalAddress, reason: 'missing_solana_ed25519_pubkey_hex' };
    }
    try {
      const der = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(req.solanaPublicKeyHex, 'hex')]);
      const pubKey = createPublicKey({ key: der, format: 'der', type: 'spki' });
      const sigBuf = /^[0-9a-f]{128}$/i.test(req.signature)
        ? Buffer.from(req.signature, 'hex')
        : Buffer.from(req.signature, 'base64url');
      const ok = cryptoVerify(null, Buffer.from(message, 'utf8'), pubKey, sigBuf);
      return ok
        ? { verified: true, chain: 'solana', externalAddress: req.externalAddress.trim(), canonicalMessage: message }
        : { verified: false, chain: 'solana', externalAddress: req.externalAddress, reason: 'invalid_solana_signature' };
    } catch {
      return { verified: false, chain: 'solana', externalAddress: req.externalAddress, reason: 'solana_verification_error' };
    }
  }

  // Ethereum / EVM (EIP-191 + optional Safe smart-wallet live authority check)
  if (!/^0x[0-9a-f]{40}$/i.test(req.externalAddress.trim())) {
    return { verified: false, chain: 'ethereum', externalAddress: req.externalAddress, reason: 'invalid_ethereum_address' };
  }
  if (!/^0x[0-9a-f]{130}$/i.test(req.signature.trim())) {
    return { verified: false, chain: 'ethereum', externalAddress: req.externalAddress, reason: 'invalid_eip191_signature_format' };
  }
  if (!hooks.recoverEthereumAddress) {
    return { verified: false, chain: 'ethereum', externalAddress: req.externalAddress, reason: 'ethereum_recovery_hook_unconfigured' };
  }

  const recovered = await hooks.recoverEthereumAddress(message, req.signature.trim());
  if (!recovered || !/^0x[0-9a-f]{40}$/i.test(recovered)) {
    return { verified: false, chain: 'ethereum', externalAddress: req.externalAddress, reason: 'ethereum_signature_recovery_failed' };
  }

  if (req.smartWalletSigner) {
    // Safe / smart wallet model: signature must come from smartWalletSigner AND live external check must confirm authority.
    if (recovered.toLowerCase() !== req.smartWalletSigner.toLowerCase()) {
      return { verified: false, chain: 'ethereum', externalAddress: req.externalAddress, reason: 'smart_wallet_signer_mismatch' };
    }
    if (!hooks.verifySmartWalletAuthority) {
      return { verified: false, chain: 'ethereum', externalAddress: req.externalAddress, reason: 'smart_wallet_authority_verifier_unconfigured' };
    }
    const authorized = await hooks.verifySmartWalletAuthority({
      walletAddress: req.externalAddress.trim(),
      signerAddress: recovered,
      network: net.canonicalCaip2,
    });
    if (!authorized) {
      return { verified: false, chain: 'ethereum', externalAddress: req.externalAddress, reason: 'smart_wallet_owner_not_authorized' };
    }
    return { verified: true, chain: 'ethereum', externalAddress: req.externalAddress.trim(), canonicalMessage: message };
  }

  if (recovered.toLowerCase() !== req.externalAddress.trim().toLowerCase()) {
    return { verified: false, chain: 'ethereum', externalAddress: req.externalAddress, reason: 'ethereum_address_mismatch' };
  }
  return { verified: true, chain: 'ethereum', externalAddress: req.externalAddress.trim(), canonicalMessage: message };
}
