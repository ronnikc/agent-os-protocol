<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Concordium Smart Contract Toolkit & 100×100 Century Roster Guide

Agent OS Protocol **Phase 24 (`v3.4.0`)** scales the platform to **100 Specialist Agents**, **100 Bundled v1.1.0 Skills**, and **16 Curated Team Presets**, backed by a deterministic **Concordium Smart Contract Developer Toolkit**, **Roster Quality Auditor**, and **SmartDispatch-100 IDF Router**.

> **Zero-Contract Core Escrow Preserved:** Agent OS Protocol's own escrow runtime remains strictly zero-contract (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`, awaiting Concordium's native Protocol-Level Logic upgrade). The Concordium Smart Contract Toolkit empowers *developers* building, auditing, and integrating their own Concordium Rust/WASM (`concordium-std`) contracts (`CIS-2`, `CIS-4`, `CIS-8`, guarded registries).

---

## 1. Concordium Smart Contract Developer Toolkit (`agent-os concordium contract`)

All commands run deterministically offline with **zero Rust toolchain prerequisite** and **zero custodial key handling** (`CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS`).

### Scaffold a `concordium-std` Contract
```bash
npx agent-os concordium contract init cis2-token --name my_token --out ./contracts/my_token
npx agent-os concordium contract init cis4-credential --name my_creds --out ./contracts/my_creds
npx agent-os concordium contract init guarded-registry --name my_registry --out ./contracts/my_registry
```
Each scaffold emits `Cargo.toml` (`concordium-std = "10"`), `src/lib.rs` (passing all 8 static rules cleanly), `abi-encoders.ts`, and `README.md`.

### Run the 8-Rule Deterministic Static Security Auditor
```bash
npx agent-os concordium contract audit ./contracts/my_token --json
```
Checks 8 Concordium-specific vulnerability classes (`CCD-SC-001`..`CCD-SC-008`):
- `CCD-SC-001` *(Critical)*: Reentrancy / `host.state_mut()` mutated after `invoke_contract*` or `invoke_transfer`
- `CCD-SC-002` *(High)*: `ctx.invoker()` used in authorization instead of `ctx.sender()`
- `CCD-SC-003` *(High)*: Missing sender authorization guard on privileged mutating `#[receive(..., mutable)]`
- `CCD-SC-004` *(High)*: Unchecked arithmetic or lossy narrowing `as u8|u16|u32` cast on amounts/balances
- `CCD-SC-005` *(Medium)*: Unbounded `StateMap`/collection `.iter()` risking Concordium NRG exhaustion DoS
- `CCD-SC-006` *(Medium)*: `.unwrap()` / `.expect()` / `panic!()` inside contract entrypoints
- `CCD-SC-007` *(Medium)*: CIS-2/CIS-4 contract missing CIS-0 `supports()` entrypoint
- `CCD-SC-008` *(Critical)*: Hardcoded private key or custodial secret material (`CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS`)

Also exposed via loopback Panel route `POST /api/ops/concordium-contract/audit` (workspace-jailed with `PATH_TRAVERSAL_BLOCKED`) and the Control Plane **Concordium Smart Contract Static Auditor** card.

### Verify Byte-Exact `Serial` Binary ABI Vectors
```bash
npx agent-os concordium contract verify-abi --json
```
Validates little-endian `u8`/`u16`/`u32`/`u64`/`u128`, length-prefixed UTF-8 strings, `ContractAddress`, and Base58Check 32-byte `AccountAddress` encoding parity with `concordium-std::Serial` (`CONCORDIUM_ABI_VECTOR_MISMATCH` on any 1-byte divergence).

---

## 2. The 100×100 Century Roster & Zero-Overlap Governance (`agent-os roster audit`)

- **100 Specialist Agents** across 4 website/Panel cohorts:
  - **Engineering & Coordination (38)**
  - **Auditing & Resilience (26)**
  - **CMS & Platform (23)**
  - **Growth & Sales (13)**
- **100 Bundled v1.1.0 Skills** across 5 Skill Studio categories (`Engineering & Integrations: 27`, `Domain, Identity & Privacy: 29`, `Quality & Security: 18`, `Process & Swarm: 17`, `Delivery & Growth: 9`).
- **16 Curated Team Presets** (`agent-os-panel/presets.json`), including `concordium-smart-contracts`, `ai-harness-and-red-team`, `enterprise-governance-fleet`, and `polyglot-protocol-sdks`.

### Audit Roster Hygiene & Synchronize Catalogs
```bash
# Enforce schema, 0 dangling skill refs, 0 orphan skills, valid presets & Jaccard non-overlap <= 0.55
npx agent-os roster audit --json

# Deterministically sync Panel agents-list.json, README indexes & website 100x100 catalog
node scripts/sync-roster-catalog.mjs
node scripts/sync-roster-catalog.mjs --check
```

### Benchmark SmartDispatch-100 Routing
```bash
npm run verify-smart-dispatch-100
```
Proves WeakMap-cached IDF-weighted routing (`routeTaskAcrossRoster`) routes 100 canonical domain tasks across all 100 specialists with **100% top-1 / 100% top-3 precision** at **`~0.5 ms` p50 / `< 2 ms` p95** latency.

---

## 3. Verification Gates

```bash
npm run verify-concordium-contract-toolkit
npm run verify-roster-auditor
npm run verify-smart-dispatch-100
npm run verify-phase24-e2e
```
