<!-- SPDX-License-Identifier: Apache-2.0 -->

# Compliant Agentic Consent Negotiation & Legal-Tech Specification

[Phase 4 plan](README.md) · [Cross-repo delivery](delivery.md) · [Risk register](risk-and-gaps-register.md)

## 1. Standards & ecosystem assessment

Phase 4 evaluates two prominent European/global models for automated privacy negotiation alongside hard statutory requirements under **ePrivacy Directive Art. 5(3)**, **GDPR Arts. 4(11), 6 & 7**, **CCPA / CPRA**, and **W3C Global Privacy Control (GPC)**:

### A. Consenter.eu (PIMS / TDDDG §26 & EinwV)

- **What it gets right:** Germany's TDDDG §26 (*Einwilligungsverwaltungsverordnung* — EinwV) and BfDI recognition demonstrate that EU regulators explicitly support **software Consent Agents / Personal Information Management Systems (PIMS)** communicating structured user privacy preferences ("Handover Notices") to website CMPs to eliminate cookie banner fatigue.
- **Where naive agent automation breaks compliance:** Under ePrivacy Directive Art. 5(3) and EDPB Guidelines 05/2020, **a blanket generic opt-in ("allow analytics everywhere") is invalid consent** if the user (or their agent acting within user-approved rules) was never informed of the **specific** controller identity, **exact** terminal-equipment storage/access operations, **exact** named recipients/third parties, **exact** purposes, and **retention duration**.
- **Phase 4 adoption decision:** Adopt the structured machine-to-machine Handover / Negotiation pattern and PIMS interoperability boundaries, while **strictly forbidding blanket generic auto-accept**. Automated acceptance is permitted *only* when the site publishes a complete, cryptographically hashed **ePD 5(3) Disclosure Manifest** that falls strictly within pre-authorized, specific user bounds (or an accepted IEEE 7012 standard agreement); otherwise the engine **fails closed and escalates to explicit human approval**.

### B. IEEE 7012-2025 ("MyTerms" — Machine-Readable Personal Privacy Terms)

- **What it brings:** Published as **IEEE 7012-2025**, MyTerms inverts the web from site-dictated clickwrap to **person-as-first-party** machine-readable privacy agreements built on three synchronized layers:
  1. **Plain-language summary** (concise human-readable terms),
  2. **Machine-readable protocol representation** (proffered over HTTP/CMP negotiation by a user's browser or AI agent starting from a privacy-first "Off" baseline), and
  3. **Canonical legal agreement text** (standardized agreement IDs maintained in an independent registry, e.g., zero-tracking / strictly-necessary / first-party-only / intent-based personalization agreements).
- **Bilateral auditable records:** When an agent and a website CMP reach agreement, **both parties cryptographically sign and retain an identical Bilateral Agreement Receipt**.
- **Phase 4 adoption decision:** Support IEEE 7012-2025 standard agreement identifiers natively inside the negotiation handshake alongside site-specific ePD 5(3) Disclosure Manifests, producing signed bilateral receipts stored privately by both sides (zero PII on-chain).

### C. CCPA / CPRA, US State Opt-Out Laws & W3C Global Privacy Control (GPC)

- **Existing AesirX CMP foundation:** AesirX CMP already supports browser Global Privacy Control (`navigator.globalPrivacyControl` / `Sec-GPC: 1`).
- **Phase 4 agentic extension:** Carry GPC and US opt-out preferences natively into agent-to-CMP HTTP/JSON exchanges:
  - Honor `Sec-GPC: 1` (HTTP header) and `globalPrivacyControl: true` (negotiation payload).
  - Support explicit US opt-out flags: `doNotSellOrShare` (CCPA/CPRA), `limitSensitivePersonalInfo` (CPRA), and `optOutTargetedAdvertising` / `optOutProfiling` (US state privacy laws).
  - **Strict GPC Precedence Invariant:** When GPC or an opt-out preference is active, automated negotiation **MUST NOT** silently override it with an opt-in. Overriding GPC for a specific controller requires an explicit, site-specific, human-confirmed opt-in action.

---

## 2. Hard compliance invariants (ePD 5(3), GDPR, CCPA/GPC)

Every compliant negotiation between an Agent OS agent and an AesirX CMP endpoint MUST satisfy all seven invariants:

| # | Invariant | Legal basis | Technical enforcement |
| --- | --- | --- | --- |
| **1** | **Pre-storage blocking (fail-closed)** | ePD Art. 5(3) | Zero non-strictly-necessary cookies, `localStorage`, SDK beacons, or device reads may execute before a validated `allow` decision or applicable opt-out regime rule is recorded. |
| **2** | **ePD 5(3) Disclosure Specificity** | ePD Art. 5(3); GDPR Art. 4(11) & 13 | Before any non-essential `allow` decision, the site MUST publish a signed/hashed **Disclosure Manifest** containing: `controllerName`, `controllerOrigin`, `controllerContact`, `policyVersion`, `policyUrl`, `purposes[]` (each with exact `dataCollected[]`, `terminalStorageItems[]`, `namedRecipients[]` with role/jurisdiction, `retentionDays`), and canonical `disclosureHash`. Missing or vague fields (`"partners"`, `"various"`) MUST be rejected fail-closed. |
| **3** | **No silent blanket opt-in** | GDPR Art. 4(11); EDPB 05/2020 | An agent MAY auto-reject/opt-out globally, and MAY auto-accept ONLY when (a) the site accepts the user's proffered IEEE 7012 standard agreement ID AND supplies a complete ePD 5(3) manifest with zero unauthorized third-party recipients, OR (b) the exact `controllerOrigin`, `purposes`, and `namedRecipients` match an explicit user-approved allowlist rule. Everything else escalates to human approval. |
| **4** | **Granular & freely given choices** | GDPR Art. 7(4) | Each purpose is negotiated independently. Accepting service terms, x402 payment, or silence MUST NOT manufacture privacy consent. |
| **5** | **GPC & CCPA/CPRA opt-out precedence** | CCPA/CPRA; W3C GPC | `Sec-GPC: 1` / opt-out flags automatically suppress sale/sharing/targeted advertising on arrival and cannot be overridden without explicit site-specific human confirmation. |
| **6** | **Bilateral cryptographic receipts** | IEEE 7012-2025; GDPR Art. 7(1) | Both agent/user signer and site CMP sign the exact canonical negotiation transcript (`receiptId`, `disclosureHash`, `agreementId`, `regime`, `decisions`, `gpcActive`, `issuedAt`, `expiresAt`, `actorType`). No raw PII enters public chains or logs. |
| **7** | **Frictionless withdrawal & propagation** | GDPR Art. 7(3) | Human or explicitly delegated agent can withdraw any decision with a single authenticated call; CMP immediately flips the fail-closed gate, invalidates dependent agent grants, and dispatches downstream outbox/webhook revocation signals. |

---

## 3. Deterministic negotiation decision matrix

When an agent visits a site supporting Phase 4 negotiation:

| User policy / signal | Site Disclosure Manifest / Offer | Engine outcome | Human prompt? |
| --- | --- | --- | --- |
| `defaultAction: 'reject-all'` | Any non-essential purposes | **`auto-reject`** (strictly necessary only; signed receipt issued) | No |
| `gpc: true` or `doNotSellOrShare: true` (US opt-out regime) | Site requests sale/sharing/targeted ads | **`auto-opt-out`** (CCPA/GPC honored; sale/sharing disabled; signed receipt issued) | No |
| User proffers IEEE 7012 ID (e.g., `IEEE-7012:SD-BASE` or `IEEE-7012:FIRST-PARTY-ANALYTICS`) | Site accepts exact agreement ID AND manifest proves `namedRecipients` = `[]` (or strictly allowlisted first-party processor) with valid ePD 5(3) fields | **`bounded-auto-accept`** (bilateral signed agreement receipt) | No |
| User policy allows specific `(controllerOrigin, purpose, maxRetentionDays, allowedRecipients)` | Site manifest matches all bounds + valid `disclosureHash` | **`bounded-auto-accept`** (bilateral signed receipt bound to `disclosureHash`) | No |
| Any site manifest missing required ePD 5(3) fields, using unnamed recipients, adding a new vendor, increasing retention, or changing `disclosureHash` | Non-compliant or expanded scope | **`escalate-to-human`** (fail-closed; strictly necessary only until human explicitly approves or rejects) | **Yes (mandatory)** |

---

## 4. Portable user preferences & coarse interest profiles

To preserve responsible publisher monetization and relevant experiences *without* cross-site surveillance cookies (Deck Slides 2, 9, 10 & 11):

- **User-owned, signed JSON document** stored locally in the user's wallet/Agent OS profile (never on a centralized ad-tech broker).
- **Schema fields:**
  - `profileVersion`, `regimeDefaults` (`eu-opt-in`, `us-opt-out`), `gpcEnabled: boolean`, `ccpaOptOut: { doNotSellOrShare, limitSensitivePersonalInfo, optOutTargetedAdvertising }`.
  - `ieee7012AcceptedTerms[]` (ordered list of user-proffered MyTerms agreement IDs).
  - `purposeBounds` (per-purpose `autoReject | boundedAutoAccept | askHuman`, `maxRetentionDays`, `allowThirdPartyRecipients: boolean`, `allowedRecipientIds[]`).
  - `coarseInterests[]` (optional high-level IAB-style coarse categories, e.g., `["developer-tools", "renewable-energy", "european-news"]` — strictly non-identifying, revocable, shared only when the site signs a no-cross-site-tracking IEEE 7012 / first-party commitment).
  - `x402MicropaymentPolicyRef` (reference to Phase 2 spending cap for pay-for-access articles/APIs — kept strictly separate from consent authority).

---

## 5. References

- EU ePrivacy Directive 2002/58/EC, Article 5(3) (as amended by Directive 2009/136/EC).
- Regulation (EU) 2016/679 (GDPR), Articles 4(11), 6, 7, 13; [EDPB Guidelines 05/2020 on consent](https://www.edpb.europa.eu/documents/guideline/guidelines-052020-on-consent-under-regulation-2016679_en).
- Germany TDDDG §25–26 & *Einwilligungsverwaltungsverordnung* (EinwV) (recognized consent management services / PIMS, e.g. Consenter.eu).
- [IEEE 7012-2025 ("MyTerms")](https://standards.ieee.org/ieee/7012/7192/) — Standard for Machine Readable Personal Privacy Terms.
- [W3C Global Privacy Control (GPC)](https://www.w3.org/TR/gpc/) & California Consumer Privacy Act / CPRA (§1798.135 opt-out preference signals).
