# x402 Delivery Recovery Conformance v6 (`#4774`)

**Status:** Proposed optional conformance profile and offline verification harness in draft PR `#647`, pending x402 Foundation maintainer review. No Foundation approval, live counterparty conformance, or live payment execution is claimed.

This companion guide documents [x402-delivery-recovery-4774-v6.json](./x402-delivery-recovery-4774-v6.json), extending the byte-for-byte preserved v4 ([x402-delivery-recovery-4774-vectors.json](./x402-delivery-recovery-4774-vectors.json), LF SHA-256 `d487591b3855b1f7be1516ab142a023ca0c52913402afc4556c26e34292ade2e`) and v5 ([x402-delivery-recovery-4774-v5.json](./x402-delivery-recovery-4774-v5.json), LF SHA-256 `840bf470fd312721dbf5fc087167d2f1e50d997743c487917709d53105118aab`) corpora for [x402-foundation/x402#4774](https://github.com/x402-foundation/x402/issues/4774).

## 1. Layer Boundaries & Scheme-Independent Invariant

- **Settlement recovery (`#3848`, draft 0.11 §5.1(7)):** owns in-flight settlement reconciliation, `503 payment_unresolved` (no `Retry-After`), and chain validity vs lookup coverage.
- **Payment identifier extension (`specs/extensions/payment_identifier.md`):** owns identifier scoping, request fingerprint binding, and the declared strict-conflict vs stored-answer branch.
- **Delivery recovery (`#4774`):** owns post-finality replay, buyer entitlement isolation, the proposed Agent OS `202 reconciliationRequired` artifact-recovery response, and pre-settled transfer-first reconciliation.
- **Scheme-independent reservation invariant (Frits `#8004265155` & Selliksss `#8004611813`):** An identifier reservation may be released **only** when authoritative payment-network evidence establishes that the authorization was not used and can no longer be used. Handler errors, TCP disconnects, timeouts, response-cache expiry, and elapsed 24-hour wall clocks alone never free an uncertain reservation. Durable local request bindings, buyer entitlement, and delivery records are preserved independently of rail-derived settlement reconciliation.

## 2. Declared Profiles & Request Binding

Every endpoint, scheme, and payment flow declares its response contract ahead of execution via a sealed `profileDigest` (`sha256` over `agent-os-x402-profile-v6:` + canonical JSON). Malformed or undeclared profiles fail closed before any case executes.

| Profile ID | Flow | New Auth + Same Request | Changed Request | Pre-Settled / Resolution Policy |
| --- | --- | --- | --- | --- |
| `profile-strict-conflict-v6` | `facilitator-submitted` | `409 payment_identifier_conflict` (0 new settlement) | `409 request_mismatch` | Facilitator-submitted |
| `profile-stored-answer-v6` | `facilitator-submitted` | `200` original answer, ignore new auth (0 new settlement) | `409 request_mismatch` | Facilitator-submitted |
| `profile-transfer-first-ccd-v6` | `transfer-first-pre-settled` | `409 payment_identifier_conflict` | `409 request_mismatch` | Resolve distinct pre-settled `txHash` via `PAYMENT-RESPONSE`; block reuse |
| `profile-refund-deadline-v6` | `transfer-first-pre-settled` | `409 payment_identifier_conflict` | `409 request_mismatch` | Declared `refundDueAt` (`300s`); overdue uncompleted refund fails |
| `profile-accepted-credit-fresh-op-v6` | `transfer-first-pre-settled` | `409 payment_identifier_conflict` | `409 request_mismatch` | Buyer-accepted credit under fresh operation ID; zero extra debit |

**Canonical request binding (`agent-os-x402-request-binding-v6:`):** binds `merchantScope`, `tenantScope`, `operationId`, `settlementStep`, normalized `method` (ASCII trim + uppercase), `normalizedPath` (collapsed slashes, leading slash, stripped trailing slash except `/`), `normalizedQuery` (percent-decoded, sorted by `(key, value)`, RFC-3986 re-encoded), `rawBodySha256` (exact original UTF-8/octet bytes — never trusting caller-supplied retry digests), `scheme`, `network`, `asset`, `amount`, `payee`, and optional `sealingKey`.

## 3. Twenty Conformance Cases (`V6-01` – `V6-20`)

Rows `V6-01` through `V6-06` form the proposed initial upstream interoperability subset.

| Case | Category | Key Verification Scope |
| --- | --- | --- |
| `V6-01` | Identifier binding & replay | Dropped paid response + two exact retries over loopback HTTP; identical bytes & receipt; 1 settlement, 1 execution (`dropped-original-uncaptured` vs captured). |
| `V6-02` | Dual-profile replay | Same request + freshly signed v4 alternate authorization after completion; `strict-conflict` (`409`) vs `stored-answer` (`200`), 0 extra settlement, original retry succeeds. |
| `V6-03` | Request binding | Same identifier + changed raw body with old auth, new auth, and caller-supplied spoofed old digest -> `409 request_mismatch`, immutable stored digest. |
| `V6-04` | Request binding | Canonical equivalence positive control + 10 single-field mutations (`method`, `path`, `query`, `amount`, `asset`, `payee`, `network`, `scheme`, `operationId`, `sealingKey`). |
| `V6-05` | Authorization identity | Reuse of same authorization under another identifier -> `402` (`doNotAutoRepay: true`) vs legitimate separate `settlementStep` with own ID and authority. |
| `V6-06` | Entitlement & privacy | Loopback HTTP opaque `404 recovery_not_found` parity across sponsor, unrelated buyer, different tenant, absent purchase, and public `txHash`-only probe; entitled buyer recovers. |
| `V6-07` | Concurrency | Async barrier before settlement; parallel original (`409 operation_in_flight`, `Retry-After: 3`) and re-signed retries under both profiles; 1 reservation & 1 settlement. |
| `V6-08` | Disconnect & handler error | Real loopback TCP socket `.destroy()` during handler execution (original & fresh-auth retries) + handler error retaining uncertain reservation (`503`). |
| `V6-09` | Retry schedule | Controlled clock (`3s` min, `10s` limit): retries at `t=3, 6`, longer server `Retry-After` precedence, missing/invalid `Retry-After` rejected. |
| `V6-10` | Retry deadline | Retries strictly at `t=0, 3, 6, 9`; stops before `t=12 > 10`; grades `undecided` (never passes required pass gate); persisted deadline survives restart. |
| `V6-11` | Settlement uncertainty | Independent child-process restarts covering crash between submit & record, third-party authorization submission, uncertain handler error, and proven non-submission contrast; `503` with no `Retry-After`; unknown counts stay `null`. |
| `V6-12` | Artifact reconciliation | Settled order with missing, corrupted, wrong-order, or expired artifact -> `202 reconciliationRequired` (no `Retry-After`), paid binding preserved, 0 extra executions; also verifies flag-free disk-reload SHA-256 recomputation (`artifact_digest_mismatch`) and bound `operationId`/`executionId` verification (`artifact_order_mismatch`) even when boolean fault flags are `false`. |
| `V6-13` | Restart durability | Independent child-process restarts at pre-dispatch reservation, post-settlement/pre-store (`202`), and post-store/pre-return (`200` exact bytes) boundaries. |
| `V6-14` | Retention & 24h expiry | Cache expiry & 25h elapsed wall clock preserve paid bindings across restart and never release uncertain reservations without authoritative rail proof. |
| `V6-15` | Network lookup, EIP-3009 & `#4774` policy scenarios | Short lookup vs `validBefore`, Hedera `DUPLICATE_TRANSACTION` beside `SUCCESS`, **10 EIP-3009 fixtures** (6 uncertainty + **`V6-15.eip3009-false-match`** + **`V6-15.eip3009-missing-evidence`** + contradictory state + **`eip3009-used-outside-validity-window`**), **`V6-15.eip3009-event-window-and-position`** (strict ERC-3009 `validAfter < eventTime < validBefore`, event height/time `<=` observed read, required `observedBlockHeight` & `txHash`, strict boolean `finalized`), **`V6-15.eip3009-settlement-association`** (unrelated internally consistent rail fixture cannot settle or release durable reservation), **`V6-15.eip3009-no-auto-repay-on-release`** (confirmed expiry/cancellation stops reconciliation at `402` with `0` settlement attempts, `0` handler runs, and `1` reservation), **`V6-15.restart-merchant-scope-and-history-preservation`** (merchant-scoped restart lookup; stale rechecks preserve `paid`; payment re-observation preserves `refund_pending` & `refunded`), **`V6-15.policy-finality-28-scenarios`** (3 sealed illustrative rail policies + all **28 proposed `#4774` scenarios**), and **`V6-15.policy-negative-controls-and-provisional-history`** (**10 shared portable policy negative controls** across TS/Go/Rust + factual immutable provisional history across deadline shifts and disk journal reload). |
| `V6-16` | Input validation | Missing, too-short, invalid-char, and too-long identifiers refused with `400` before settlement (`0` attempts/executions) + valid control. |
| `V6-17` | Pre-settlement mismatch | Changed request under existing identifier before settlement (`409 request_mismatch`), including concurrent in-flight barrier and changed `sealingKey`. |
| `V6-18` | Transfer-first CCD | Distinct pre-settled transfer resolved via `PAYMENT-RESPONSE` `txHash` (explicitly marked `preSettledTransferProofAssumed: true` unless separately verified); original binding preserved with durable reconciliation record; third-request `txHash` reuse rejected (`409`); monotonic journal-persisted `nextOperationSeq` guarantees distinct `operationId` / `executionId` across independent restarts. |
| `V6-19` | Refund lifecycle | Declared `refundDueAt` (`300s`): pending (`undecided`), exact `300s` deadline equality & pre-deadline completion (`pass`), overdue without completion (`fail`), late completion at `301s` preserving deadline `fail` alongside `eventualResolution: 'refunded'` across disk reload, direct `completeRefund` refused without pending refund or on delivered `paid` orders, duplicate refund prevented, and **`V6-19.delivery-refund-mutual-exclusion-and-merchant-scope`** (durable `deliveryOutcome` refuses refunds even after cache TTL expiry + reload, concurrent refund during handler pause excludes delivery in both confirmation schedules, `drop-after-store` stays `attempted_unconfirmed`, and explicit `merchantScope` / `refundId` scoping works across both insertion orders while failing closed on ambiguous unscoped multi-pending calls). |
| `V6-20` | Accepted credit / fresh op | Unaccepted credit & same-ID reuse refused; buyer-accepted credit under fresh operation ID executes once with `0` extra buyer debit; credit double-spend prevented. |

## 4. Proposed `#4774` Policy, Finality-Margin, Provisional-Recheck & Mirror Scenarios (`policyAndFinalityScenarios`)

**Status:** Private proposed acceptance examples (`status: "proposed-private-acceptance-examples-no-vendor-claim"`), independent of the 20-case `V6-01`–`V6-20` structure and carrying **zero vendor conformance or protocol-finality claims**.

Responding to `#4774` comments `#8006453573`–`#8016367101`, `x402-delivery-recovery-4774-v6.json` includes 3 illustrative versioned rail policies sealed under `agent-os-x402-policy-v6:` (`demo-evm-v1`, `demo-evm-v2`, `demo-hedera-v1`) and **28 synthetic scenarios**:

- **Branch-margin finality (`12` scenarios):** `cancelled`, `used_for_other_transfer`, and `unused_expiry` at `15s`, `59s`, `60s` (`pending_finality`, strict `>` comparator) and `61s` (`eligible_under_policy`, `provesProtocolFinality: false`, `deliverOriginal: false`).
- **Policy versioning, header recomputation & wall-clock drift (`3` scenarios):** `profile-change` (`demo-evm-v1` vs `demo-evm-v2` without regrading older decisions), `inconsistent-observed-seconds` (recomputed from chain block timestamps, reporting header disagreement), and `wall-clock-drift` (local wall clock ignored for chain margin).
- **Provisional head-block delivery & bounded recheck (`3` scenarios + missed-recheck & factual-history controls):** `provisional-confirmed` -> appends `paid_confirmed`, `provisional-vanished_with_evidence` -> appends `settlement_vanished`, `provisional-unreadable` -> appends `unresolved` while retaining `paid_provisional`, served fact, actual `servedObservedAtSec` (or explicit `null` when unknown — never inferred from `recheckDue`), both block positions (supporting `recheckBlock >= servedAtBlock` is required before superseding), `profileId`/`profileDigest`/`recheckDue`, `buyerFault: false`, and `newExecution: false`.
- **Unreadable policy bound (`1` scenario + journal reload):** `unreadable-past-bound` expires as `expired_unknown` (`provenFree: false`) while preserving prior `held_until` metadata across restart.
- **409 transaction-pointer resolution deadline (`5` scenarios):** `referral_only` at `0s` (`undecided`) and `301s` (`fail`), `verified_redelivery` at `90s` (`pass`), and `verified_refund` at `90s` (`pass`) and `301s` (`fail`, preserving `retainResolutionHistory: true`); missing or unknown resolution classifications never grade `pass`.
- **Hedera mirror coverage & multi-record grouping (`4` scenarios):** `mirror-short`, `mirror-gap-at-start` (`incomplete_coverage`), `mirror-past` (`complete_coverage` only when explicit `coverageStart <= validStart`, `coverageThrough > validStart + validDuration`, and `matchingSuccess === false`), and `mirror-duplicate-and-success` (`successObserved: true`, `absenceEstablished: false`).
- **10 shared portable policy negative controls (`policyNegativeControls`, enforced identically in TS, Go, and Rust):** `cancelled` without authorization evidence, `cancelled` with `eventBlock > observedBlock`, `cancelled` with explicit wrong nonce (`matchesNetworkTokenAuthorizerNonce: false`), mirror missing `coverageStart`, mirror missing `matchingSuccess`, missing resolution at `90s` (`undecided`), unknown resolution at `301s` (`fail`), provisional confirmation/disappearance with `recheckBlock: null` (`unresolved`), and provisional deadline shift preserving factual `servedObservedAtSec`.

## 5. Grading, Negative Controls & Evidence Separation

- **Three-valued grading:** `pass`, `fail`, `undecided`. Unobserved counters MUST remain JSON `null`, never `0`. `undecided` rows never satisfy a required `pass` gate.
- **19 injected-fault negative controls:** The TypeScript runner injects 19 distinct merchant/client defects (including identifier-only acceptance, digest overwrite, cross-buyer disclosure, settling a fresh signature, premature retry, deadline reset on restart, `Retry-After` on stuck outcomes, releasing on disconnect/handler error or 24h wall clock, double execution despite one debit, coercing `null` to `0`, promoting `undecided` to `pass`, transfer-first `txHash` reuse, overdue/duplicate refund approval, double debit on accepted credit, EIP-3009 payer+amount false-matching, releasing on missing/contradictory evidence, skipping reservation-to-fixture authorization association, and auto-repaying after release-eligible reconciliation) and asserts every fault is deterministically caught.
- **Separate historical FZDL v2 evidence:** See [evidence/fzdl-v2-2026-12-22/README.md](./evidence/fzdl-v2-2026-12-22/README.md). Verified offline with zero recovery, settlement, buyer-receipt, entitlement, or execution credit.

## 6. Honest Per-Language Coverage

| Language | Executable Scope | What It Does NOT Execute |
| --- | --- | --- |
| **TypeScript** (`verify-x402-recovery-v6.ts`, `verify-x402-fzdl-v2-evidence.ts`) | Full `V6-01`–`V6-20` (105 variants: 93 pass, 12 undecided, 0 fail; 39 initial upstream passing variants), loopback HTTP, real TCP socket destroy, concurrency barriers, real child-process restarts (including merchant-scope isolation, paid/refund history preservation, delivery/refund mutual exclusion across cache expiry & concurrent execution, merchant-scoped refunds in both insertion orders, flag-free stored-artifact integrity, and transfer-first monotonic IDs), controlled clocks, all 10 EIP-3009 fixtures + event-window/position/association/no-auto-repay regressions, all 3 sealed illustrative rail policies & 28 proposed `#4774` scenarios + 10 shared portable policy negative controls, all 19 injected-fault negative controls, full FZDL v2 offline replay incl. ML-DSA-65. | No live network calls, no live testnet/mainnet spending, no live counterparty HTTP endpoints. |
| **Go** (`sdks/go/agentosbridge-concordium/delivery_recovery_v6_test.go`, `sdks/go/agentosbridge-pq/pq_test.go`) | Preserved v4/v5 SHA-256, 5 profile digests + negative controls, canonical request-binding SHA-256 across base + equiv + 11 mutations, 20-case & 19-fault inventory, `null` counter preservation, ID & bounded-retry math, all 10 EIP-3009 fixtures + all 7 event-window/position/strict-boolean-finality/txHash/height mutations + missing/null/contradictory & reservation association checks, all 3 sealed illustrative rail policies + tampered digest control + all 28 proposed `#4774` scenarios + all 10 shared portable policy negative controls, full FZDL v2 CBOR/Merkle/continuity/commitment + real FIPS-204 ML-DSA-65 signature verification via `cloudflare/circl`. | Does not run loopback HTTP servers, TCP socket destruction, or cross-process disk journal restarts (covered in TS). |
| **Rust** (`sdks/rust/agent-os-protocol-concordium/src/delivery_recovery_v6.rs`, `sdks/rust/agent-os-protocol-pq/src/lib.rs`) | Independent Rust mirror of every portable v6 check above (v4/v5 SHA-256, 5 profile digests, canonical request-binding + 11 mutations, 20-case/19-fault inventory, `null` counter checks, ID & retry math, all 10 EIP-3009 fixtures + all 7 event-window/position/strict-boolean-finality/txHash/height mutations + missing/null/contradictory & reservation association checks, all 3 sealed illustrative rail policies + tampered digest control + all 28 proposed `#4774` scenarios + all 10 shared portable policy negative controls, FZDL v2 CBOR/wire-order Merkle/continuity/commitment + real FIPS-204 ML-DSA-65 signature verification via `fips204`). | Does not run loopback HTTP servers, TCP socket destruction, or cross-process disk journal restarts (covered in TS). |

## 7. Offline Reproduction Commands

Zero network calls, zero wallet keys, zero payments required:

```sh
# TypeScript: full preserved v4 + v5 + FZDL v2 + v6 conformance suite
npm run verify-x402-delivery-recovery-vectors

# TypeScript: v6 and FZDL v2 individually
node --import tsx agent-os/scripts/verify-x402-fzdl-v2-evidence.ts
node --import tsx agent-os/scripts/verify-x402-recovery-v6.ts

# Go: portable v6 + EIP-3009 + FZDL v2 structural & ML-DSA-65 cryptographic verification
(cd sdks/go/agentosbridge-concordium && go test -v -run TestX402DeliveryRecoveryV6AndFzdlV2 ./...)
(cd sdks/go/agentosbridge-pq && go test -v -run TestFZDLv2HistoricalMLDSA65Verification ./...)

# Rust: portable v6 + EIP-3009 + FZDL v2 structural & ML-DSA-65 cryptographic verification
(cd sdks/rust/agent-os-protocol-concordium && cargo test --lib verifies_x402_delivery_recovery_v6_and_fzdl_v2_offline -- --nocapture)
(cd sdks/rust/agent-os-protocol-pq && cargo test --lib verifies_fzdl_v2_historical_ml_dsa_65_cosignature -- --nocapture)
```
