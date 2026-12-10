// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Concordium Smart Contract Developer Toolkit & Static Security Auditor
 * (`@agent-os-protocol/concordium-commerce` — Phase 24 / AO-24A).
 *
 * Strategic boundary:
 *   Agent OS Protocol's own escrow runtime remains strictly zero-contract
 *   (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`, awaiting Concordium PLL).
 *   This toolkit empowers developers authoring, auditing, and integrating their own
 *   Concordium Rust/WASM (`concordium-std`) smart contracts with deterministic offline
 *   scaffolding, 8-class static security auditing, and byte-exact `Serial` ABI verification.
 *   It never reads, writes, or manages custodial private keys (`CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS`).
 */

import { createHash } from 'node:crypto';
import { canonicalDecisionJson } from '@agent-os-protocol/protocol-core';
import { PROTOCOL_LEVEL_ESCROW_MODE } from './escrow-contract-spec.js';

export const CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS_CODE = 'CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS' as const;
export const CONCORDIUM_ABI_VECTOR_MISMATCH_CODE = 'CONCORDIUM_ABI_VECTOR_MISMATCH' as const;

export const CONCORDIUM_CONTRACT_AUDIT_SCHEMA_VERSION = 'agent-os-concordium-contract-audit/v1' as const;

export const CONCORDIUM_CONTRACT_TEMPLATES = [
  'cis2-token',
  'cis4-credential',
  'guarded-registry',
] as const;

export type ConcordiumContractTemplateId = (typeof CONCORDIUM_CONTRACT_TEMPLATES)[number];

export type ConcordiumContractRuleId =
  | 'CCD-SC-001'
  | 'CCD-SC-002'
  | 'CCD-SC-003'
  | 'CCD-SC-004'
  | 'CCD-SC-005'
  | 'CCD-SC-006'
  | 'CCD-SC-007'
  | 'CCD-SC-008';

export type ConcordiumAuditSeverity = 'critical' | 'high' | 'medium' | 'low';

export interface ConcordiumScaffoldInput {
  template: ConcordiumContractTemplateId;
  crateName: string;
  author?: string;
}

export interface ConcordiumScaffoldFile {
  relativePath: string;
  content: string;
}

export interface ConcordiumScaffoldResult {
  ok: boolean;
  template: ConcordiumContractTemplateId;
  crateName: string;
  agentOsEscrowMode: typeof PROTOCOL_LEVEL_ESCROW_MODE;
  files: ConcordiumScaffoldFile[];
  error?: string;
  code?: typeof CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS_CODE;
}

export interface ConcordiumContractSourceFile {
  file: string;
  content: string;
}

export interface ConcordiumContractFinding {
  ruleId: ConcordiumContractRuleId;
  severity: ConcordiumAuditSeverity;
  title: string;
  file: string;
  line: number;
  snippet: string;
  remediation: string;
}

export interface ConcordiumContractAuditReport {
  schemaVersion: typeof CONCORDIUM_CONTRACT_AUDIT_SCHEMA_VERSION;
  agentOsEscrowMode: typeof PROTOCOL_LEVEL_ESCROW_MODE;
  auditedFiles: string[];
  findings: ConcordiumContractFinding[];
  summary: {
    critical: number;
    high: number;
    medium: number;
    low: number;
    total: number;
    passed: boolean;
  };
  auditSha256: string;
}

export interface ConcordiumSerialAbiVector {
  id: string;
  description: string;
  encode: () => Buffer;
  expectedHex: string;
}

export interface ConcordiumSerialAbiVerificationResult {
  ok: boolean;
  code?: typeof CONCORDIUM_ABI_VECTOR_MISMATCH_CODE;
  passed: number;
  failed: number;
  results: Array<{
    id: string;
    description: string;
    ok: boolean;
    expectedHex: string;
    actualHex: string;
  }>;
  vectorsSha256: string;
}

// ============================================================================
// 1. Byte-Exact Concordium `Serial` Binary Parameter Encoders
// ============================================================================

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map<string, bigint>(
  [...BASE58_ALPHABET].map((ch, idx) => [ch, BigInt(idx)]),
);

function doubleSha256(buf: Buffer): Buffer {
  const first = createHash('sha256').update(buf).digest();
  return createHash('sha256').update(first).digest();
}

export function encodeConcordiumU8(value: number): Buffer {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) {
    throw new RangeError(`encodeConcordiumU8 out of range: ${value}`);
  }
  return Buffer.from([value]);
}

export function encodeConcordiumU16Le(value: number): Buffer {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new RangeError(`encodeConcordiumU16Le out of range: ${value}`);
  }
  const buf = Buffer.alloc(2);
  buf.writeUInt16LE(value, 0);
  return buf;
}

export function encodeConcordiumU32Le(value: number): Buffer {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`encodeConcordiumU32Le out of range: ${value}`);
  }
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value, 0);
  return buf;
}

export function encodeConcordiumU64Le(value: bigint | number): Buffer {
  const v = typeof value === 'bigint' ? value : BigInt(value);
  if (v < 0n || v > 0xffffffffffffffffn) {
    throw new RangeError(`encodeConcordiumU64Le out of range: ${v}`);
  }
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(v, 0);
  return buf;
}

export function encodeConcordiumU128Le(value: bigint): Buffer {
  if (value < 0n || value > (1n << 128n) - 1n) {
    throw new RangeError(`encodeConcordiumU128Le out of range: ${value}`);
  }
  const lo = value & 0xffffffffffffffffn;
  const hi = value >> 64n;
  const buf = Buffer.alloc(16);
  buf.writeBigUInt64LE(lo, 0);
  buf.writeBigUInt64LE(hi, 8);
  return buf;
}

export function encodeConcordiumBytesLenU16(bytes: Buffer | Uint8Array): Buffer {
  const raw = Buffer.from(bytes);
  return Buffer.concat([encodeConcordiumU16Le(raw.length), raw]);
}

export function encodeConcordiumStringU16(value: string): Buffer {
  return encodeConcordiumBytesLenU16(Buffer.from(value, 'utf8'));
}

export function encodeConcordiumStringU32(value: string): Buffer {
  const raw = Buffer.from(value, 'utf8');
  return Buffer.concat([encodeConcordiumU32Le(raw.length), raw]);
}

/**
 * Encodes a Concordium `ContractAddress { index: u64, subindex: u64 }` in little-endian
 * `concordium-std::Serial` wire format (16 bytes).
 */
export function encodeConcordiumContractAddress(index: bigint | number, subindex: bigint | number = 0): Buffer {
  return Buffer.concat([encodeConcordiumU64Le(index), encodeConcordiumU64Le(subindex)]);
}

/**
 * Decodes and validates a Base58Check Concordium `AccountAddress` (50 chars, version byte `0x01`,
 * 32-byte raw address, 4-byte double-SHA-256 checksum) into its 32-byte `concordium-std::Serial` payload.
 */
export function encodeConcordiumAccountAddressBase58(accountAddress: string): Buffer {
  const trimmed = accountAddress.trim();
  if (trimmed.length < 48 || trimmed.length > 52) {
    throw new Error(`Invalid Concordium AccountAddress length: ${trimmed.length}`);
  }
  let num = 0n;
  for (const ch of trimmed) {
    const digit = BASE58_MAP.get(ch);
    if (digit === undefined) {
      throw new Error(`Invalid Base58 character '${ch}' in Concordium AccountAddress.`);
    }
    num = num * 58n + digit;
  }
  const bytes: number[] = [];
  while (num > 0n) {
    bytes.push(Number(num & 0xffn));
    num >>= 8n;
  }
  for (const ch of trimmed) {
    if (ch === '1') {
      bytes.push(0);
    } else {
      break;
    }
  }
  bytes.reverse();
  const decoded = Buffer.from(bytes);
  if (decoded.length !== 37) {
    throw new Error(`Invalid Concordium AccountAddress decoded byte length: ${decoded.length} (expected 37).`);
  }
  const payload = decoded.subarray(0, 33);
  const checksum = decoded.subarray(33, 37);
  const expectedChecksum = doubleSha256(payload).subarray(0, 4);
  if (!checksum.equals(expectedChecksum)) {
    throw new Error('Invalid Concordium AccountAddress Base58Check checksum.');
  }
  if (payload[0] !== 1) {
    throw new Error(`Unexpected Concordium AccountAddress version byte: ${payload[0]} (expected 1).`);
  }
  return Buffer.from(payload.subarray(1, 33));
}

export const CONCORDIUM_SERIAL_ABI_GOLDEN_VECTORS: readonly ConcordiumSerialAbiVector[] = [
  {
    id: 'serial-u16-le-10115',
    description: 'u16 little-endian encoding of 10115 (0x2783 -> 8327)',
    encode: () => encodeConcordiumU16Le(10115),
    expectedHex: '8327',
  },
  {
    id: 'serial-u64-le-1000000',
    description: 'u64 little-endian encoding of 1,000,000 microCCD (1 CCD)',
    encode: () => encodeConcordiumU64Le(1_000_000n),
    expectedHex: '40420f0000000000',
  },
  {
    id: 'serial-u128-le-cis2-amount',
    description: 'u128 little-endian encoding of 2^64 + 42',
    encode: () => encodeConcordiumU128Le((1n << 64n) + 42n),
    expectedHex: '2a000000000000000100000000000000',
  },
  {
    id: 'serial-string-u16-cis2',
    description: 'u16-length-prefixed UTF-8 string "CIS-2"',
    encode: () => encodeConcordiumStringU16('CIS-2'),
    expectedHex: '05004349532d32',
  },
  {
    id: 'serial-contract-address-10115-0',
    description: 'ContractAddress <10115,0> little-endian (u64 index + u64 subindex)',
    encode: () => encodeConcordiumContractAddress(10115n, 0n),
    expectedHex: '83270000000000000000000000000000',
  },
  {
    id: 'serial-account-address-32b',
    description: 'Base58Check Concordium AccountAddress decoded to exact 32-byte Serial payload',
    encode: () => {
      // Deterministic Base58Check address for 32 bytes of 0x11
      const raw = Buffer.alloc(32, 0x11);
      const payload = Buffer.concat([Buffer.from([1]), raw]);
      const full = Buffer.concat([payload, doubleSha256(payload).subarray(0, 4)]);
      let n = 0n;
      for (const b of full) n = (n << 8n) + BigInt(b);
      let b58 = '';
      while (n > 0n) {
        b58 = BASE58_ALPHABET[Number(n % 58n)] + b58;
        n /= 58n;
      }
      for (const b of full) {
        if (b === 0) b58 = '1' + b58;
        else break;
      }
      return encodeConcordiumAccountAddressBase58(b58);
    },
    expectedHex: '11'.repeat(32),
  },
];

export function verifyConcordiumSerialAbi(
  vectors: readonly ConcordiumSerialAbiVector[] = CONCORDIUM_SERIAL_ABI_GOLDEN_VECTORS,
): ConcordiumSerialAbiVerificationResult {
  const results = vectors.map((vec) => {
    const actualHex = vec.encode().toString('hex').toLowerCase();
    const expectedHex = vec.expectedHex.trim().toLowerCase();
    return {
      id: vec.id,
      description: vec.description,
      ok: actualHex === expectedHex,
      expectedHex,
      actualHex,
    };
  });
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const vectorsSha256 = createHash('sha256')
    .update(canonicalDecisionJson({ passed, failed, results }))
    .digest('hex');

  return {
    ok: failed === 0,
    ...(failed > 0 ? { code: CONCORDIUM_ABI_VECTOR_MISMATCH_CODE } : {}),
    passed,
    failed,
    results,
    vectorsSha256,
  };
}

// ============================================================================
// 2. Concordium Smart Contract Scaffolding (`concordium-std` v10 Templates)
// ============================================================================

const SECRET_DETECTION_PATTERNS: readonly RegExp[] = [
  /-----BEGIN\s+(?:EC\s+|RSA\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/i,
  /(?:private_key|secret_key|seed_phrase|mnemonic)\s*(?::\s*[^=]+)?[:=]\s*["'][0-9a-fA-F]{32,}["']/i,
  /\b(?:sk_live_|sk_test_|ghp_[A-Za-z0-9]{20,})/,
];

function containsCustodialSecret(text: string): boolean {
  return SECRET_DETECTION_PATTERNS.some((rx) => rx.test(text));
}

function sanitizeCrateName(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  if (!cleaned || !/^[a-z]/.test(cleaned)) {
    throw new Error(`Invalid Rust crate name '${raw}'. Must start with an ASCII letter.`);
  }
  return cleaned;
}

function buildCargoToml(crateName: string, author: string): string {
  return `[package]
name = "${crateName}"
version = "0.1.0"
edition = "2021"
license = "Apache-2.0"
authors = ["${author}"]

[lib]
crate-type = ["cdylib", "rlib"]

[dependencies]
concordium-std = "10"

[dev-dependencies]
concordium-smart-contract-testing = "4"
`;
}

function buildCis2TokenLibRs(crateName: string): string {
  const contractName = crateName.replace(/-/g, '_');
  return `#![cfg_attr(not(feature = "std"), no_std)]

//! CIS-2 Fungible Token starter contract generated by Agent OS Protocol.
//! Enforces checks-effects-interactions (state updated before invoke_contract),
//! ctx.sender() owner authorization, checked arithmetic, and CIS-0 supports().

use concordium_std::*;

const SUPPORTS_STANDARDS: [StandardIdentifier<'static>; 2] = [
    StandardIdentifier::new_unchecked("CIS-0"),
    StandardIdentifier::new_unchecked("CIS-2"),
];

#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
struct State<S = StateApi> {
    admin: Address,
    balances: StateMap<Address, u64, S>,
    operators: StateMap<(Address, Address), bool, S>,
    total_supply: u64,
}

#[derive(Debug, PartialEq, Eq, Reject, Serialize, SchemaType)]
enum ContractError {
    #[from(ParseError)]
    ParseParams,
    Unauthorized,
    InsufficientFunds,
    Overflow,
    InvokeFailed,
}

#[derive(Serialize, SchemaType)]
struct TransferParam {
    from: Address,
    to: Address,
    amount: u64,
    receiver_hook: Option<(ContractAddress, OwnedEntrypointName)>,
}

#[derive(Serialize, SchemaType)]
struct MintParam {
    to: Address,
    amount: u64,
}

#[init(contract = "${contractName}")]
fn contract_init(ctx: &InitContext, state_builder: &mut StateBuilder) -> InitResult<State> {
    let admin = Address::Account(ctx.init_origin());
    Ok(State {
        admin,
        balances: state_builder.new_map(),
        operators: state_builder.new_map(),
        total_supply: 0,
    })
}

#[receive(contract = "${contractName}", name = "supports", parameter = "Vec<StandardIdentifier<'_>>", return_value = "Vec<u8>")]
fn contract_supports(ctx: &ReceiveContext, _host: &Host<State>) -> ReceiveResult<Vec<u8>> {
    let ids: Vec<StandardIdentifier<'_>> = ctx.parameter_cursor().get()?;
    let mut out = Vec::with_capacity(ids.len());
    for id in ids.iter().take(16) {
        let supported = SUPPORTS_STANDARDS.iter().any(|s| s == id);
        out.push(if supported { 1u8 } else { 0u8 });
    }
    Ok(out)
}

#[receive(contract = "${contractName}", name = "balanceOf", parameter = "Address", return_value = "u64")]
fn contract_balance_of(ctx: &ReceiveContext, host: &Host<State>) -> ReceiveResult<u64> {
    let owner: Address = ctx.parameter_cursor().get()?;
    Ok(host.state().balances.get(&owner).map(|v| *v).unwrap_or(0))
}

#[receive(contract = "${contractName}", name = "mint", parameter = "MintParam", error = "ContractError", mutable)]
fn contract_mint(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<(), ContractError> {
    ensure!(ctx.sender() == host.state().admin, ContractError::Unauthorized);
    let param: MintParam = ctx.parameter_cursor().get()?;
    let state = host.state_mut();
    let current = state.balances.get(&param.to).map(|v| *v).unwrap_or(0);
    let next_balance = current.checked_add(param.amount).ok_or(ContractError::Overflow)?;
    let next_supply = state.total_supply.checked_add(param.amount).ok_or(ContractError::Overflow)?;
    state.balances.insert(param.to, next_balance);
    state.total_supply = next_supply;
    Ok(())
}

#[receive(contract = "${contractName}", name = "transfer", parameter = "TransferParam", error = "ContractError", mutable)]
fn contract_transfer(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<(), ContractError> {
    let param: TransferParam = ctx.parameter_cursor().get()?;
    let sender = ctx.sender();
    let is_operator = host.state().operators.get(&(param.from, sender)).map(|v| *v).unwrap_or(false);
    ensure!(sender == param.from || is_operator, ContractError::Unauthorized);

    // Checks-Effects-Interactions: update all state BEFORE any invoke_contract call.
    {
        let state = host.state_mut();
        let from_bal = state.balances.get(&param.from).map(|v| *v).unwrap_or(0);
        let new_from = from_bal.checked_sub(param.amount).ok_or(ContractError::InsufficientFunds)?;
        let to_bal = state.balances.get(&param.to).map(|v| *v).unwrap_or(0);
        let new_to = to_bal.checked_add(param.amount).ok_or(ContractError::Overflow)?;
        state.balances.insert(param.from, new_from);
        state.balances.insert(param.to, new_to);
    }

    if let Some((target_contract, entrypoint)) = param.receiver_hook {
        host.invoke_contract_raw(
            &target_contract,
            Parameter::empty(),
            entrypoint.as_entrypoint_name(),
            Amount::zero(),
        )
        .map_err(|_| ContractError::InvokeFailed)?;
    }
    Ok(())
}
`;
}

function buildCis4CredentialLibRs(crateName: string): string {
  const contractName = crateName.replace(/-/g, '_');
  return `#![cfg_attr(not(feature = "std"), no_std)]

//! CIS-4 Verifiable Credential Registry starter contract generated by Agent OS Protocol.

use concordium_std::*;

const SUPPORTS_STANDARDS: [StandardIdentifier<'static>; 2] = [
    StandardIdentifier::new_unchecked("CIS-0"),
    StandardIdentifier::new_unchecked("CIS-4"),
];

#[derive(Serial, Deserial, Clone, Copy, PartialEq, Eq, SchemaType)]
enum CredentialStatus {
    Active,
    Revoked,
}

#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
struct State<S = StateApi> {
    issuer: Address,
    credentials: StateMap<[u8; 32], CredentialStatus, S>,
}

#[derive(Debug, PartialEq, Eq, Reject, Serialize, SchemaType)]
enum ContractError {
    #[from(ParseError)]
    ParseParams,
    Unauthorized,
    AlreadyExists,
    NotFound,
}

#[init(contract = "${contractName}")]
fn contract_init(ctx: &InitContext, state_builder: &mut StateBuilder) -> InitResult<State> {
    Ok(State {
        issuer: Address::Account(ctx.init_origin()),
        credentials: state_builder.new_map(),
    })
}

#[receive(contract = "${contractName}", name = "supports", parameter = "Vec<StandardIdentifier<'_>>", return_value = "Vec<u8>")]
fn contract_supports(ctx: &ReceiveContext, _host: &Host<State>) -> ReceiveResult<Vec<u8>> {
    let ids: Vec<StandardIdentifier<'_>> = ctx.parameter_cursor().get()?;
    let mut out = Vec::with_capacity(ids.len());
    for id in ids.iter().take(16) {
        let supported = SUPPORTS_STANDARDS.iter().any(|s| s == id);
        out.push(if supported { 1u8 } else { 0u8 });
    }
    Ok(out)
}

#[receive(contract = "${contractName}", name = "register_credential", parameter = "[u8; 32]", error = "ContractError", mutable)]
fn contract_register(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<(), ContractError> {
    ensure!(ctx.sender() == host.state().issuer, ContractError::Unauthorized);
    let cred_id: [u8; 32] = ctx.parameter_cursor().get()?;
    ensure!(host.state().credentials.get(&cred_id).is_none(), ContractError::AlreadyExists);
    host.state_mut().credentials.insert(cred_id, CredentialStatus::Active);
    Ok(())
}

#[receive(contract = "${contractName}", name = "revoke_credential", parameter = "[u8; 32]", error = "ContractError", mutable)]
fn contract_revoke(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<(), ContractError> {
    ensure!(ctx.sender() == host.state().issuer, ContractError::Unauthorized);
    let cred_id: [u8; 32] = ctx.parameter_cursor().get()?;
    ensure!(host.state().credentials.get(&cred_id).is_some(), ContractError::NotFound);
    host.state_mut().credentials.insert(cred_id, CredentialStatus::Revoked);
    Ok(())
}

#[receive(contract = "${contractName}", name = "credential_status", parameter = "[u8; 32]", return_value = "Option<CredentialStatus>")]
fn contract_status(ctx: &ReceiveContext, host: &Host<State>) -> ReceiveResult<Option<CredentialStatus>> {
    let cred_id: [u8; 32] = ctx.parameter_cursor().get()?;
    Ok(host.state().credentials.get(&cred_id).map(|v| *v))
}
`;
}

function buildGuardedRegistryLibRs(crateName: string): string {
  const contractName = crateName.replace(/-/g, '_');
  return `#![cfg_attr(not(feature = "std"), no_std)]

//! Access-controlled on-chain registry starter contract generated by Agent OS Protocol.

use concordium_std::*;

#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
struct State<S = StateApi> {
    owner: Address,
    entries: StateMap<u64, [u8; 32], S>,
    count: u64,
}

#[derive(Debug, PartialEq, Eq, Reject, Serialize, SchemaType)]
enum ContractError {
    #[from(ParseError)]
    ParseParams,
    Unauthorized,
    Overflow,
}

#[derive(Serialize, SchemaType)]
struct RegisterEntryParam {
    digest: [u8; 32],
}

#[init(contract = "${contractName}")]
fn contract_init(ctx: &InitContext, state_builder: &mut StateBuilder) -> InitResult<State> {
    Ok(State {
        owner: Address::Account(ctx.init_origin()),
        entries: state_builder.new_map(),
        count: 0,
    })
}

#[receive(contract = "${contractName}", name = "register_entry", parameter = "RegisterEntryParam", error = "ContractError", mutable)]
fn contract_register_entry(ctx: &ReceiveContext, host: &mut Host<State>) -> Result<u64, ContractError> {
    ensure!(ctx.sender() == host.state().owner, ContractError::Unauthorized);
    let param: RegisterEntryParam = ctx.parameter_cursor().get()?;
    let state = host.state_mut();
    let next_id = state.count.checked_add(1).ok_or(ContractError::Overflow)?;
    state.entries.insert(next_id, param.digest);
    state.count = next_id;
    Ok(next_id)
}

#[receive(contract = "${contractName}", name = "get_entry", parameter = "u64", return_value = "Option<[u8; 32]>")]
fn contract_get_entry(ctx: &ReceiveContext, host: &Host<State>) -> ReceiveResult<Option<[u8; 32]>> {
    let id: u64 = ctx.parameter_cursor().get()?;
    Ok(host.state().entries.get(&id).map(|v| *v))
}
`;
}

function buildAbiEncodersTs(template: ConcordiumContractTemplateId, crateName: string): string {
  return `// SPDX-License-Identifier: Apache-2.0
// Auto-generated Serial ABI helper for Concordium contract '${crateName}' (${template}).
import {
  encodeConcordiumU64Le,
  encodeConcordiumStringU16,
  encodeConcordiumContractAddress,
} from '@agent-os-protocol/concordium-commerce';

export function encodeEntryId(id: bigint | number): Buffer {
  return encodeConcordiumU64Le(id);
}

export function encodeStandardQuery(standardId: string): Buffer {
  return Buffer.concat([encodeConcordiumU64Le(1n).subarray(0, 2), encodeConcordiumStringU16(standardId)]);
}

export function encodeContractRef(index: bigint | number, subindex: bigint | number = 0n): Buffer {
  return encodeConcordiumContractAddress(index, subindex);
}
`;
}

function buildContractReadme(template: ConcordiumContractTemplateId, crateName: string): string {
  return `# ${crateName} (Concordium Smart Contract — \`${template}\`)

Scaffolded by **Agent OS Protocol** (\`agent-os concordium contract init ${template} --name ${crateName}\`).

> **Non-Custodial Boundary:** This scaffold contains zero private keys or wallet secrets.
> Agent OS Protocol's own escrow runtime remains strictly zero-contract (\`${PROTOCOL_LEVEL_ESCROW_MODE}\`).

## Audit & Build Commands

\`\`\`bash
# Offline static security audit (8 Concordium rules, zero Rust toolchain required)
npx agent-os concordium contract audit src/lib.rs

# Byte-exact Serial ABI verification
npx agent-os concordium contract verify-abi

# Optional Rust/WASM compilation (requires cargo-concordium)
cargo concordium build --schema-embed
cargo concordium test
\`\`\`
`;
}

export function scaffoldConcordiumContract(input: ConcordiumScaffoldInput): ConcordiumScaffoldResult {
  const author = input.author ?? 'Agent OS Protocol Builder';
  if (containsCustodialSecret(input.crateName) || containsCustodialSecret(author)) {
    return {
      ok: false,
      template: input.template,
      crateName: input.crateName,
      agentOsEscrowMode: PROTOCOL_LEVEL_ESCROW_MODE,
      files: [],
      code: CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS_CODE,
      error: 'Refused to scaffold contract with custodial secret material in inputs.',
    };
  }
  if (!CONCORDIUM_CONTRACT_TEMPLATES.includes(input.template)) {
    return {
      ok: false,
      template: input.template,
      crateName: input.crateName,
      agentOsEscrowMode: PROTOCOL_LEVEL_ESCROW_MODE,
      files: [],
      error: `Unknown Concordium contract template '${String(input.template)}'.`,
    };
  }
  const crateName = sanitizeCrateName(input.crateName);
  const libRs =
    input.template === 'cis2-token'
      ? buildCis2TokenLibRs(crateName)
      : input.template === 'cis4-credential'
        ? buildCis4CredentialLibRs(crateName)
        : buildGuardedRegistryLibRs(crateName);

  return {
    ok: true,
    template: input.template,
    crateName,
    agentOsEscrowMode: PROTOCOL_LEVEL_ESCROW_MODE,
    files: [
      { relativePath: 'Cargo.toml', content: buildCargoToml(crateName, author) },
      { relativePath: 'src/lib.rs', content: libRs },
      { relativePath: 'abi-encoders.ts', content: buildAbiEncodersTs(input.template, crateName) },
      { relativePath: 'README.md', content: buildContractReadme(input.template, crateName) },
    ],
  };
}

// ============================================================================
// 3. Deterministic 8-Rule Concordium Static Security Auditor
// ============================================================================

/**
 * Strips Rust line comments and block comments while preserving exact
 * newline positions so every finding cites the real 1-based line number on disk.
 */
function stripRustCommentsPreserveLines(source: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  let inBlockComment = false;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1] ?? '';
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        out += '  ';
        i += 2;
      } else {
        out += ch === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += '  ';
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

interface ParsedReceiveBlock {
  attrLine: number;
  attrText: string;
  fnName: string;
  isMutable: boolean;
  startLine: number;
  endLine: number;
  lines: string[];
  body: string;
}

function extractReceiveBlocks(cleanedLines: string[]): ParsedReceiveBlock[] {
  const blocks: ParsedReceiveBlock[] = [];
  for (let i = 0; i < cleanedLines.length; i += 1) {
    const line = cleanedLines[i]!;
    if (!/#\[\s*(?:receive|init)\s*\(/.test(line)) continue;
    const isInit = /#\[\s*init\s*\(/.test(line);
    let attrText = line;
    let j = i;
    while (j < cleanedLines.length && !attrText.includes(')]')) {
      j += 1;
      if (j < cleanedLines.length) attrText += ' ' + cleanedLines[j]!;
    }
    // Find fn header
    let fnLine = j + 1;
    while (fnLine < cleanedLines.length && !/\bfn\s+[a-zA-Z0-9_]+/.test(cleanedLines[fnLine]!)) {
      if (fnLine - j > 5) break;
      fnLine += 1;
    }
    if (fnLine >= cleanedLines.length) continue;
    const fnMatch = /\bfn\s+([a-zA-Z0-9_]+)/.exec(cleanedLines[fnLine]!);
    if (!fnMatch) continue;
    const fnName = fnMatch[1]!;

    // Track brace depth from fnLine to closing brace
    let depth = 0;
    let opened = false;
    let endLine = fnLine;
    for (let k = fnLine; k < cleanedLines.length; k += 1) {
      const l = cleanedLines[k]!;
      for (const ch of l) {
        if (ch === '{') {
          depth += 1;
          opened = true;
        } else if (ch === '}') {
          depth -= 1;
        }
      }
      endLine = k;
      if (opened && depth <= 0) break;
    }
    const slice = cleanedLines.slice(fnLine, endLine + 1);
    blocks.push({
      attrLine: i + 1,
      attrText,
      fnName,
      isMutable: !isInit && /\bmutable\b/.test(attrText),
      startLine: fnLine + 1,
      endLine: endLine + 1,
      lines: slice,
      body: slice.join('\n'),
    });
    i = endLine;
  }
  return blocks;
}

export function auditConcordiumContractSource(
  files: readonly ConcordiumContractSourceFile[],
): ConcordiumContractAuditReport {
  const findings: ConcordiumContractFinding[] = [];
  const auditedFiles = files.map((f) => f.file.replace(/\\/g, '/'));

  for (const src of files) {
    const file = src.file.replace(/\\/g, '/');
    const rawLines = src.content.split(/\r?\n/);

    // Rule CCD-SC-008: Hardcoded Private Key / Secret Material (scan raw lines before comment stripping)
    for (let idx = 0; idx < rawLines.length; idx += 1) {
      const rawLine = rawLines[idx]!;
      if (containsCustodialSecret(rawLine)) {
        findings.push({
          ruleId: 'CCD-SC-008',
          severity: 'critical',
          title: 'Hardcoded private key or custodial secret material detected',
          file,
          line: idx + 1,
          snippet: rawLine.trim().slice(0, 120),
          remediation: 'Remove all embedded secrets; Concordium contracts verify signatures on-chain and never hold private keys (CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS).',
        });
      }
    }

    if (!file.endsWith('.rs')) continue;

    const cleaned = stripRustCommentsPreserveLines(src.content);
    const cleanedLines = cleaned.split(/\r?\n/);
    const blocks = extractReceiveBlocks(cleanedLines);

    // Check CIS-0 supports declaration for CCD-SC-007
    const declaresCis2Or4Methods =
      blocks.some((b) => /\b(balanceOf|operatorOf|updateOperator|credential_status|register_credential)\b/.test(b.attrText + ' ' + b.fnName)) &&
      blocks.some((b) => /\b(transfer|revoke_credential|credential_status)\b/.test(b.attrText + ' ' + b.fnName));
    const hasSupportsEntrypoint = blocks.some((b) => /name\s*=\s*"supports"/.test(b.attrText) || b.fnName.includes('supports'));
    if (declaresCis2Or4Methods && !hasSupportsEntrypoint) {
      findings.push({
        ruleId: 'CCD-SC-007',
        severity: 'medium',
        title: 'CIS-2/CIS-4 contract missing CIS-0 supports() entrypoint',
        file,
        line: blocks[0]?.attrLine ?? 1,
        snippet: blocks[0]?.attrText.trim().slice(0, 120) ?? '',
        remediation: 'Implement #[receive(..., name = "supports")] advertising StandardIdentifier("CIS-0") and CIS-2/CIS-4 per Concordium standards.',
      });
    }

    for (const block of blocks) {
      // Rule CCD-SC-001: Reentrancy / State mutation after invoke_contract or invoke_transfer
      let invokeRelIdx = -1;
      for (let i = 0; i < block.lines.length; i += 1) {
        if (/\b(?:invoke_contract|invoke_contract_raw|invoke_transfer)\s*\(/.test(block.lines[i]!)) {
          invokeRelIdx = i;
          break;
        }
      }
      if (invokeRelIdx !== -1) {
        for (let i = invokeRelIdx + 1; i < block.lines.length; i += 1) {
          const l = block.lines[i]!;
          if (/\bhost\.state_mut\s*\(|\bstate\.[a-zA-Z0-9_]+\.insert\s*\(|\bstate\.[a-zA-Z0-9_]+\s*=/.test(l)) {
            findings.push({
              ruleId: 'CCD-SC-001',
              severity: 'critical',
              title: 'Reentrancy risk: state mutated after external invoke_contract/invoke_transfer',
              file,
              line: block.startLine + i,
              snippet: rawLines[block.startLine + i - 1]?.trim().slice(0, 120) ?? l.trim().slice(0, 120),
              remediation: 'Follow Checks-Effects-Interactions: complete all host.state_mut() updates strictly before invoking external contracts or transfers.',
            });
            break;
          }
        }
      }

      // Rule CCD-SC-002: ctx.invoker() used in authorization check instead of ctx.sender()
      for (let i = 0; i < block.lines.length; i += 1) {
        const l = block.lines[i]!;
        if (/\bctx\.invoker\s*\(/.test(l) && /(?:==|!=|owner|admin|issuer|auth|ensure!|bail!)/i.test(l)) {
          findings.push({
            ruleId: 'CCD-SC-002',
            severity: 'high',
            title: 'ctx.invoker() used for authorization instead of ctx.sender()',
            file,
            line: block.startLine + i,
            snippet: rawLines[block.startLine + i - 1]?.trim().slice(0, 120) ?? l.trim().slice(0, 120),
            remediation: 'Use ctx.sender() (immediate caller) rather than ctx.invoker() (origin account) for access control so malicious intermediary contracts cannot spoof authority.',
          });
        }
      }

      // Rule CCD-SC-003: Missing access control on privileged mutating #[receive(..., mutable)]
      if (
        block.isMutable &&
        /\b(mint|burn|withdraw|set_owner|set_admin|upgrade|pause|unpause|revoke|register_credential|register_entry)\b/i.test(
          block.attrText + ' ' + block.fnName,
        )
      ) {
        const hasAuthGuard =
          /\bctx\.sender\s*\(/.test(block.body) && /\b(?:ensure!|bail!|if\s+.*!=\s*|Unauthorized|OnlyOwner|only_owner)/.test(block.body);
        if (!hasAuthGuard) {
          findings.push({
            ruleId: 'CCD-SC-003',
            severity: 'high',
            title: `Missing sender authorization guard on privileged mutating entrypoint '${block.fnName}'`,
            file,
            line: block.startLine,
            snippet: rawLines[block.startLine - 1]?.trim().slice(0, 120) ?? '',
            remediation: 'Verify ctx.sender() against the authorized admin/owner/issuer using ensure!(ctx.sender() == ..., ContractError::Unauthorized).',
          });
        }
      }

      // Rule CCD-SC-004: Unchecked arithmetic on balances/amounts or lossy narrowing `as u8|u16|u32` casts
      for (let i = 0; i < block.lines.length; i += 1) {
        const l = block.lines[i]!;
        const hasUncheckedAmountArith =
          /\b(?:balance|balances|amount|supply|fee|price|total_supply|from_bal|to_bal)\b[^\n;]*?(?:\+=|-=|\*=|\s[+\-*]\s)/.test(l) &&
          !/\b(?:checked_add|checked_sub|checked_mul|saturating_add|saturating_sub|saturating_mul)\b/.test(l);
        const hasNarrowingCast = /\b(?:amount|balance|supply|fee|price|total)\s+as\s+u(?:8|16|32)\b/.test(l);
        if (hasUncheckedAmountArith || hasNarrowingCast) {
          findings.push({
            ruleId: 'CCD-SC-004',
            severity: 'high',
            title: 'Unchecked arithmetic or lossy narrowing cast on financial/token value',
            file,
            line: block.startLine + i,
            snippet: rawLines[block.startLine + i - 1]?.trim().slice(0, 120) ?? l.trim().slice(0, 120),
            remediation: 'Use checked_add / checked_sub / checked_mul / try_into() returning ContractError::Overflow or InsufficientFunds.',
          });
        }
      }

      // Rule CCD-SC-005: Unbounded iteration over StateMap / StateSet (NRG DoS)
      for (let i = 0; i < block.lines.length; i += 1) {
        const l = block.lines[i]!;
        if (/\bfor\s+[^\n]+\bin\s+[^\n]*\.(?:iter|iter_mut)\s*\(\s*\)/.test(l) && !/\.take\s*\(/.test(l)) {
          findings.push({
            ruleId: 'CCD-SC-005',
            severity: 'medium',
            title: 'Unbounded StateMap/collection iteration risks Concordium NRG exhaustion DoS',
            file,
            line: block.startLine + i,
            snippet: rawLines[block.startLine + i - 1]?.trim().slice(0, 120) ?? l.trim().slice(0, 120),
            remediation: 'Bound iteration with explicit pagination (cursor + .take(MAX_BATCH)) or direct O(1) StateMap key lookup.',
          });
        }
      }

      // Rule CCD-SC-006: Panic / unwrap() / expect() inside contract entrypoint
      for (let i = 0; i < block.lines.length; i += 1) {
        const l = block.lines[i]!;
        if (/\.(?:unwrap|expect)\s*\(|\b(?:panic!|unreachable!)\s*\(/.test(l)) {
          findings.push({
            ruleId: 'CCD-SC-006',
            severity: 'medium',
            title: 'Panic/unwrap() inside smart contract entrypoint instead of typed Reject error',
            file,
            line: block.startLine + i,
            snippet: rawLines[block.startLine + i - 1]?.trim().slice(0, 120) ?? l.trim().slice(0, 120),
            remediation: 'Replace .unwrap() / .expect() / panic!() with ok_or(ContractError::...) and ? so callers receive deterministic Reject codes.',
          });
        }
      }
    }
  }

  const summary = {
    critical: findings.filter((f) => f.severity === 'critical').length,
    high: findings.filter((f) => f.severity === 'high').length,
    medium: findings.filter((f) => f.severity === 'medium').length,
    low: findings.filter((f) => f.severity === 'low').length,
    total: findings.length,
    passed: findings.length === 0,
  };

  const payload: Omit<ConcordiumContractAuditReport, 'auditSha256'> = {
    schemaVersion: CONCORDIUM_CONTRACT_AUDIT_SCHEMA_VERSION,
    agentOsEscrowMode: PROTOCOL_LEVEL_ESCROW_MODE,
    auditedFiles,
    findings,
    summary,
  };
  const auditSha256 = createHash('sha256').update(canonicalDecisionJson(payload)).digest('hex');

  return {
    ...payload,
    auditSha256,
  };
}
