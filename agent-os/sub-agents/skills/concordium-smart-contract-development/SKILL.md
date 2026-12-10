Title: Concordium Smart Contract Development
Keywords: concordium-std, wasm-smart-contract, cis-2, cis-4, cis-8, cargo-concordium, serial-abi, payable-registry, pll-boundary, concordium-contract-init
Agents: concordium-smart-contract-engineer, concordium-contract-auditor, commerce-payments, backend
When to use: Scaffolding, designing, testing, or integrating Rust/WASM Concordium smart contracts (`concordium-std` v10/v11, CIS-2 tokens, CIS-4 verifiable credentials, CIS-8 external keys, or guarded on-chain registries) and matching TypeScript `Serial` binary parameter encoders while preserving Agent OS Protocol's zero-contract PLL escrow boundary.
Version: 1.1.0
Last updated: 2026-12-10

# Concordium Smart Contract Development

## Overview

Empowers Concordium builders to scaffold, build, test, and integrate Rust/WASM smart contracts (`concordium-std`) with deterministic TypeScript `Serial` binary parameter encoders via `agent-os concordium contract init|verify-abi`. Strictly preserves Agent OS Protocol's own core escrow boundary (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`, awaiting Concordium Protocol-Level Logic).

## Workflow

1. **Confirm Zero-Contract Core Boundary:**
   - Verify whether the task builds a developer/partner Concordium smart contract vs. Agent OS Core escrow. Never introduce custom on-chain escrow contracts into Agent OS Core while `PROTOCOL_LEVEL_ESCROW_MODE === 'pll-ready-no-custom-contract'`.
2. **Scaffold `concordium-std` Starter Project:**
   - Run `npx agent-os concordium contract init <cis2-token|cis4-credential|guarded-registry> --name <crate> --out <dir>`.
   - Inspect generated `Cargo.toml`, `src/lib.rs`, `abi-encoders.ts`, and `README.md`.
3. **Design State & `Serial` Binary Parameter Schemas:**
   - Use `StateMap` / `StateSet` via `StateBuilder` for O(1) lookups; avoid unbounded `Vec` storage in contract state.
   - Define typed `#[derive(Serialize, SchemaType)]` parameter structs and matching TypeScript little-endian `Serial` encoders (`encodeConcordiumU64Le`, `encodeConcordiumStringU16`, `encodeConcordiumContractAddress`, `encodeConcordiumAccountAddressBase58`).
4. **Enforce Concordium Safety Patterns During Authoring:**
   - Update all `host.state_mut()` state strictly BEFORE `host.invoke_contract*` / `invoke_transfer` (Checks-Effects-Interactions).
   - Authorize privileged entrypoints with `ctx.sender()`, never `ctx.invoker()`.
   - Use `checked_add` / `checked_sub` / `checked_mul` and typed `ContractError` `Reject` enums (never `.unwrap()` / `panic!()`).
   - Implement CIS-0 `supports()` whenever declaring CIS-2 or CIS-4 methods.
5. **Verify ABI & Optional Rust Compilation:**
   - Run `npx agent-os concordium contract audit <dir>` and `npx agent-os concordium contract verify-abi`.
   - When `cargo-concordium` is installed locally, run `cargo concordium build --schema-embed` and `cargo concordium test` (never fabricate live chain dry-run results when `cargo-concordium` is absent).

## Input Schema

```yaml
template: cis2-token | cis4-credential | guarded-registry
crateName: string
outDir: string
network: ccd:testnet | ccd:mainnet
```

## Output Schema

```yaml
ok: boolean
crateName: string
files: list<string>
abiVerified: boolean
staticAuditPassed: boolean
auditSha256: string
```

## Quality Gate

- `npx agent-os concordium contract audit <dir>` returns `0` findings (`summary.passed === true`)
- `npx agent-os concordium contract verify-abi` passes 100% of golden `Serial` vectors
- `npm run verify-concordium-contract-toolkit` passes (4/4)
- Zero custodial private keys or wallet seeds embedded in contract code or config

## Chain Metadata

```yaml
slug: concordium-smart-contract-development
stage: S4
suggested_next:
  - concordium-contract-security-and-abi-verification
  - concordium-wallet-integration
  - x402-concordium-commerce
```

## Error Handling

- If `crateName` or `author` contains secret/key material, fail closed immediately (`CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS`).
- If `cargo-concordium` is not installed, complete static auditing and `Serial` ABI golden-vector checks and explicitly flag Rust WASM compilation as skipped/local-toolchain-required.
