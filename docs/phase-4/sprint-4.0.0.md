<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 4.0.0 — Compliance & Negotiation Contract Freeze

**Status** — Proposed. [Phase 4 plan](README.md) · [Compliant negotiation spec](consent-negotiation-spec.md).

## Goal

Freeze the versioned schemas, canonical hashing rules, legal-compliance invariants, and executable positive/negative test vectors for **ePrivacy Directive Art. 5(3) Disclosure Manifests**, **IEEE 7012-2025 ("MyTerms") envelopes**, **CCPA / CPRA + W3C GPC precedence**, and **Portable User Preference & Coarse Interest Profiles** before writing runtime or UI code.

## Dependencies and affected modules

Depends on Phase 3 `@agent-os/identity-derived` (`agent-delegations.ts`) and `aesirxio/consent#56` (`Phase3CmpReferenceService`). Candidate surfaces: new portable contract module under `packages/consent-negotiation/src/contracts.ts` (or `@agent-os/identity-derived` extension) plus an executable fixture runner wired into `npm run verify-identity` or `npm run verify-consent`.

## Work breakdown

1. **ePD 5(3) Disclosure Manifest schema & validator:** Define canonical JSON + SHA-256 `disclosureHash` over `controllerName`, `controllerOrigin`, `controllerContact`, `policyVersion`, `policyUrl`, `purposes[]` (`id`, `legalBasis`, `description`, `dataCollected[]`, `terminalStorageItems[]`, `namedRecipients[]` with `{ id, name, role, country }`, `retentionDays`). Reject missing fields, empty data lists, vague `"partners"` catch-alls, or negative/unbounded retention.
2. **IEEE 7012-2025 ("MyTerms") agreement contract:** Define standard agreement ID references (e.g., `IEEE-7012:SD-BASE`, `IEEE-7012:FIRST-PARTY-ONLY`, `IEEE-7012:INTENT-PERSONALIZATION`), plain-language summary hash, legal-text URI, and bilateral signature envelope.
3. **CCPA / CPRA & W3C GPC signal model:** Define `GlobalPrivacyControlSignal` (`secGpcHeader: boolean`, `navigatorGpc: boolean`, `agentAssertedGpc: boolean`) and `UsOptOutPreferences` (`doNotSellOrShare`, `limitSensitivePersonalInfo`, `optOutTargetedAdvertising`, `optOutProfiling`) with hard precedence rules preventing silent override.
4. **Portable Preference & Coarse Interest Profile schema:** Define user-owned preference rules (`regimeDefaults`, `ieee7012AcceptedTerms[]`, `purposeBounds`, bounded `coarseInterests[]` from a fixed low-cardinality taxonomy with max 5 items and zero PII).
5. **Executable positive & negative test vectors:** Freeze at least 15 deterministic vectors covering valid ePD 5(3) manifests, vague/incomplete manifests, GPC precedence, MyTerms match vs mismatch, altered `disclosureHash`, added third-party recipient escalation, and revocation propagation.

## Acceptance criteria

- [ ] Canonical `disclosureHash` is deterministic across key orderings and changes on any modification to controller, data collected, named recipients, purpose, or retention.
- [ ] Incomplete or vague ePD 5(3) Disclosure Manifests fail validation deterministically with stable machine-readable error codes.
- [ ] Active `Sec-GPC: 1` or CCPA opt-out prevents automated sale/sharing/targeted-ad opt-in in every negative test vector.
- [ ] Coarse interest profile validator rejects free-text PII, identifiers, or excessive cardinality (>5 categories).
- [ ] All contract fixtures execute standalone with zero network calls and exit 0.

## Out of scope

- Live HTTP server endpoints or browser UI (`4.1.0` and `4.3.0`).
- Concordium Website ID schema (`4.4.0`, parked pending Concordium specification).
