# Draft Upstream Tests-Only Proposal: `V6-01`–`V6-06` Interoperability Subset (`x402#4774` × `#3848`)

> **STATUS: LOCAL DRAFT STAGING ONLY — NOT SUBMITTED UPSTREAM.**
> Prepared inside Agent OS draft PR `#647` for maintainer and contributor review in [x402-foundation/x402#4774](https://github.com/x402-foundation/x402/issues/4774) (following feedback in `#8034249613` and `#8036056302`). Do not open an upstream PR until Foundation maintainers agree on the extension scope and profile declarations.

## Scope & Alignment with `#3848`

- **Tests-only subset (`V6-01`–`V6-06`):** Exercises only the six portable, scheme-independent interoperability cases from [x402-delivery-recovery-4774-v6.json](../x402-delivery-recovery-4774-v6.json), using `synthetic-model` and `simulated-facilitator` execution modes (no live conformance claim, no mainnet spend, no wallet keys).
- **Strict layer boundary with `#3848` (settlement recovery draft 0.11 §5.1(7)):** In-flight settlement reconciliation, `503 payment_unresolved` (without `Retry-After`), and chain validity vs lookup coverage remain owned by `#3848`. Identifier scoping, request-binding normalization, and strict-conflict vs stored-answer profiles align with `specs/extensions/payment_identifier.md`.
- **No Agent OS-only `202 reconciliationRequired` requirement in this subset:** Agent OS's proposed `202 reconciliationRequired` artifact-recovery response remains in the broader optional v6 suite (`V6-12`–`V6-20`) rather than this initial upstream core.

## Six Cases (`V6-01`–`V6-06`)

| Case | Summary | Primary Invariant | Profile-Declared Dimensions |
| --- | --- | --- | --- |
| `V6-01` | Dropped paid response + 2 exact retries | `1` settlement, `1` execution, identical receipt & artifact bytes | — |
| `V6-02` | Same request + new authorization after completion | `0` additional settlements; original retry preserved | `strict-conflict` (`409`) vs `stored-answer` (`200`, ignore new auth) |
| `V6-03` | Same identifier + changed raw body (incl. spoofed digest) | `409 request_mismatch`, immutable stored digest, `0` extra settlements | — |
| `V6-04` | Canonical equivalence + 10 single-field mutations | Canonical equivalence replays; every single-field mutation returns `409 request_mismatch` | — |
| `V6-05` | Same authorization under another identifier vs legitimate separate step | `0` additional settlements graded **independently** from HTTP status/reason/repay hints | Pre-settlement (`409 payment_in_use`) and post-settlement (`verify402` bare `402` flagged for fresh-signing risk; `Fizzl` `409 payment_already_used`; `Agent OS` `402` + `doNotAutoRepay: true`) |
| `V6-06` | Entitlement isolation & opaque `404` parity | Sponsor, unrelated buyer, different tenant, absent purchase, and public `txHash`-only probes receive identical opaque `404` status, normalized headers, and body (timing ungraded) | — |

## Offline Reproduction Against This Draft Pack

```sh
node --import tsx agent-os/scripts/verify-x402-recovery-v6.ts
(cd sdks/go/agentosbridge-concordium && go test -v -run TestX402DeliveryRecoveryV6AndFzdlV2 ./...)
(cd sdks/rust/agent-os-protocol-concordium && cargo test --lib verifies_x402_delivery_recovery_v6_and_fzdl_v2_offline -- --nocapture)
```
