# Delivery-based escrow simulator

Production status on 2026-11-13 is pending. Concordium targets January 2027 for Simple PLL and March 2027 for Enhanced PLL. The October update targets January 27, 2027 for the first release. Confirm release and tooling availability independently before activation. [Concordium roadmap](https://www.concordium.com/roadmap) · [October registry update](https://www.concordium.com/article/agent-registry-update-october-2026)

| Capability | Simulation | Evidence required for activation |
| --- | --- | --- |
| Funding | Buyer approval pins an agreement ID, version and digest, testnet PLT, atomic amount, payer, beneficiary, expiry and authorities. | Released protocol, compatible SDK and wallet, supported asset, finalized lock matching those fields. |
| Simple release | Release authority requests release for an explicitly approved submission and finalized lock reference. | Verify exact authority, destination, lock expiry, finality and duplicate rejection on testnet. |
| Return | Explicit simulated return authority handles expiry, cancellation or rejection. | Verify whether return is automatic, when funds become available and which accounts can cancel or recover the lock. |
| Enhanced rules | An application dispute blocks simulated settlement requests until independent review. | Verify released contract-authenticated rules and demonstrate that a hold prevents on-chain release. |
| Recovery | An uncertain operation keeps its reservation and operation ID after snapshot restore. A new attempt requires authoritative absence. | Verify the chain observation used to establish finality or absence, including a lost response and signer rotation. |

Run npm run verify-commerce for lock, release, return, restart and conflict fixtures. The pure simulator accepts a prior snapshot and event and returns a new snapshot. Persist with a version check when exploring concurrent sequences. Production services have no simulator route or signer. Zero-price marketplace work and immediate x402 use separate state.

Before activation, pin released capability and tooling versions, verify the chosen asset and authorities on testnet, retain scrubbed finalized references, test replay and rollback, and obtain separate approval for any capped mainnet pilot.

## Disjoint State Machines & Pinned Local Recovery Profile (`x402-recovery-profile/v1-local`)

- **Immediate x402 vs Escrow Funding**: `immediate_x402` and `escrow_funding` are strictly disjoint paths. Immediate payments never record escrow states (`escrowDispositionObservation` remains `not_applicable`) and never execute a second escrow release.
- **Durable Observation Journal (`lm_observation_journal`)**: Every funding, recovery, and disposition observation is persisted append-only with `(contract_id, operation_id, kind, amount_atomic, provider_ref, observed_at, reason, next_permitted_action)`.
- **Independent Recovery Signals (independent of Draft PR #647)**:
  - `#3848` `409 operation_in_flight`: keeps reservation, retains caller `Retry-After`, sets `paymentObservation = 'pending_finality'`. No hardcoded elapsed-time threshold (e.g., 606 s sets no threshold).
  - `#3848` `503 payment_unresolved`: clears `Retry-After`, holds reservation with no new charge or refund, sets `paymentObservation = 'uncertain'`.
  - `#4774` `202 reconciliationRequired: true`: permitted **only after** `paymentObservation === 'confirmed'`, clears `Retry-After`, sets `fulfillmentObservation = 'reconciliation_required'`, pauses automatic fulfillment (`autoRetryPaused = true`), and performs zero additional provider calls on repeated checks or restarts.
- **Hedera Finality / Absence Rule**: `confirmed_absent` requires expired validity **and** authoritative full-window lookup (plus node-specific `nodeId` evidence when `requireNodeSpecificEvidence: true`). Incomplete evidence stays `unknown`; a fresh transaction requires an explicit new purchase decision ID.
- **Concordium PLL Rail Validation**: `validateConcordiumPllRailSupport()` pins supported network (`ccd:testnet` | `ccd:mainnet`), asset (**`PLT` only** — Simple PLL locks Protocol-Level Tokens, not native `CCD`; `CCD` fails with `UNSUPPORTED_ESCROW_ASSET`), adapter kind (`in-memory-pll-simulator` | `concordium-pll-node`), verifier binding (`verifierContractSha256`), and finality rule (`concordium-finalized-block`). Live `ccd:mainnet` calls with `concordium-pll-node` require explicit `mainnetPllActivated: true` (otherwise failing closed with `PLL_MAINNET_NOT_YET_ACTIVE`, reflecting the January 27, 2027 Concordium Simple PLL mainnet launch target). Simulated references (`sim_*`) are rejected in `verified_live` mode.
