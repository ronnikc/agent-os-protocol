<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 4.1.0 — Portable Preference Profiles & Compliant Agent Consent Negotiation Engine

**Status** — Proposed. [Phase 4 plan](README.md) · [Compliant negotiation spec](consent-negotiation-spec.md).

## Goal

Implement **`@agent-os/consent-negotiation`** and the matching opt-in negotiation seam in **`aesirxio/consent` (`AX-4A`)** so an authorized agent and a website CMP can negotiate privacy terms automatically where legally valid (`auto-reject`, `auto-opt-out`, `bounded-auto-accept`), fail closed to human approval whenever disclosures exceed user bounds, issue bilateral signed receipts, and propagate revocations immediately.

## Dependencies and affected modules

Requires [Sprint 4.0.0](sprint-4.0.0.md). Candidate surfaces: `packages/consent-negotiation/src/` in Agent OS Protocol, lobby/runtime negotiation helper, and additive opt-in methods on `Phase3CmpReferenceService` in `aesirxio/consent` (gated behind `phase4NegotiationEnabled: false` by default).

## Work breakdown

1. **Deterministic negotiation engine (`evaluateNegotiation`):** Implement the full decision matrix from [consent-negotiation-spec.md](consent-negotiation-spec.md):
   - Always honor `reject-all`, `Sec-GPC: 1`, and CCPA/CPRA opt-out automatically without human friction.
   - Allow `bounded-auto-accept` ONLY when the site's ePD 5(3) Disclosure Manifest passes specificity validation AND matches either a proffered IEEE 7012 standard agreement ID (with zero unauthorized third-party recipients) or explicit per-controller/per-recipient user bounds.
   - Return `escalate-to-human` (fail-closed) for any missing ePD 5(3) field, unlisted recipient, increased retention, changed `disclosureHash`, or GPC override request.
2. **Bilateral cryptographic receipt manager:** Sign canonical negotiation transcripts with both the agent/user holder key and the site CMP key (`Ed25519` / `ES256`), verify signatures independently, and store redacted receipts privately (zero PII on-chain).
3. **Revocation & change-signal outbox:** Provide one-click / single-API withdrawal that immediately flips the site's fail-closed tracking gate, invalidates dependent delegated agent grants, and dispatches signed revocation webhooks/outbox events to downstream processors.
4. **Coarse interest sharing gate:** Transmit user-owned `coarseInterests[]` ONLY when the site signs a binding first-party / no-cross-site-tracking commitment in the bilateral receipt; strip interests automatically on opt-out or revocation.
5. **Opt-in `aesirxio/consent` PR (`AX-4A`):** Expose `publishDisclosureManifest`, `negotiateConsent`, and `revokeNegotiatedAgreement` on `Phase3CmpReferenceService` behind `phase4NegotiationEnabled: false` while preserving 100% of existing GPC and legacy CMP behavior.

## Acceptance criteria

- [ ] `auto-reject` and US `Sec-GPC: 1` / CCPA `auto-opt-out` succeed in a single round trip and emit verifiable bilateral receipts.
- [ ] `bounded-auto-accept` succeeds for an exact IEEE 7012 / zero-third-party-sharing match and fails closed (`escalate-to-human`) if a single extra third-party vendor is added to `namedRecipients`.
- [ ] Changing `policyVersion` or any field in the site's Disclosure Manifest invalidates prior consent and triggers human re-approval.
- [ ] Withdrawal flips `isTrackingAllowed` to `false` atomically and dispatches an idempotent revocation signal to configured downstream adapters.
- [ ] `AX-4A` passes all `aesirxio/consent` CI checks (`yarn format:check`, `CI=false yarn build`, CodeQL) with `phase4NegotiationEnabled` defaulting to `false`.

## C.1 API Contract Trace

| Route (opt-in CMP reference surface) | Contract |
| --- | --- |
| `GET /.well-known/aesirx-disclosure-manifest.json` | Public, immutable-hashed ePD 5(3) Disclosure Manifest + supported IEEE 7012 agreement IDs + capability flags. |
| `POST /phase4/consent/negotiate` | Accepts `Sec-GPC` header, `x401` agent proof (optional for anonymous reject/opt-out), proffered IEEE 7012 IDs / preference bounds, and expected `disclosureHash`. Returns bilateral signed receipt or `escalate-to-human` challenge. |
| `POST /phase4/consent/withdraw` | Authenticated principal or explicitly delegated agent withdraws agreement by `receiptId`; triggers immediate gate flip and outbox broadcast. |

## Out of scope

- Formal statutory BfDI / TDDDG §26 organizational certification (deployment governance step; software implements technical interoperability).
- Concordium Website ID cryptographic validation (`Sprint 4.4.0`).
