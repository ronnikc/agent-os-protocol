# `agent-os-protocol-concordium` — Optional Rust Concordium On-Chain Verifier

Optional companion crate for [`agent-os-protocol-bridge`](../agent-os-bridge) built on Concordium's official Rust SDK (`concordium-rust-sdk`).

Keeps the core `agent-os-protocol-bridge` crate minimal (0 RustSec advisories) while giving Rust integrators **one-line strict fail-closed verification with Concordium as the cryptographic root of trust**.

> **Note on upstream transitive advisory:** `concordium-rust-sdk = "10"` currently depends on `ed25519-dalek ^2` (pulling `curve25519-dalek 4.1.3`, `RUSTSEC-2026-0620`). Isolating this verifier in an optional companion crate ensures the core `agent-os-protocol-bridge` crate stays cleanly on `ed25519-dalek = "3"` with zero advisories until `concordium-rust-sdk` upgrades upstream.

## Usage

### Async

```rust
use agent_os_protocol_concordium::ConcordiumOnChainVerifier;

let verifier = ConcordiumOnChainVerifier::mainnet(); // or ::testnet()
verifier.verify_decision_receipt(&receipt, Some(&terms_digest)).await?;
```

### One-Line `LocalGovernanceBridge` Integration (Sync / `spawn_blocking`)

```rust
use agent_os_protocol_bridge::LocalGovernanceBridge;
use agent_os_protocol_concordium::ConcordiumOnChainVerifier;

let mut bridge = LocalGovernanceBridge::new("lobby-prod", "rust-agent-1", Some(50.0))
    .with_trusted_concordium_accounts(vec!["3XSLuJcXg6xEua6iBPnWacc3iWh93yEDMCqX8FbE3RDSbEnT9P".into()]);

let verifier = ConcordiumOnChainVerifier::mainnet().into_sync_verifier();
bridge.guard_mutating_tool_with_concordium_verifier(
    "transfer",
    "x402://vendor",
    &request,
    Some(&receipt),
    Some(verifier),
)?;
```
