<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 4 — Compliant Agentic Consent Negotiation, Portable Preference Profiles, CMP MCP Tools & Unified Trust Layer

**Status** — Sprints `4.0.0`–`4.3.0` **delivered & merged on `main`** (`#333`–`#337`), with matching inert-by-default **AesirX Phase 4 PRs open** (`aesirxio/consent#57`, `aesirxio/wordpress-consent-plugin#59`). **Sprint `4.4.0`** (Concordium Website ID & future API/MCP Server ID expansion) remains **parked pending Concordium's official Website ID specification**.

### Delivery progress snapshot

| Sprint / Work Package | Status | Evidence |
| --- | --- | --- |
| **4.0.0 — Compliance & negotiation contracts (`AO-4A`)** | **Merged** (`#334`) | `@agent-os/consent-negotiation` contracts + 16 compliance vectors (`npm run verify-consent`) |
| **4.1.0 — Negotiation engine & bilateral receipts (`AO-4B`)** | **Merged** (`#335`) | `evaluateConsentNegotiation`, `createBilateralReceipt`, `ConsentNegotiationSessionStore` (22/22 checks pass) |
| **4.2.0 — AesirX CMP MCP server & site installer (`AO-4C`)** | **Merged** (`#336`) | `@agent-os/aesirx-cmp-mcp` (6 MCP tools, Next.js + WordPress fixtures, `npm run verify-cmp-mcp` 6/6 pass) |
| **4.3.0 — Live end-to-end showcase (`AO-4D`)** | **Merged** (`#337`) | `examples/phase4-cmp-showcase/` (6/6 scenarios: EU reject, US GPC/CCPA, EUDI→Derived Passkey→IEEE 7012, third-party escalation, x402 PLT, instant withdrawal; `npm run verify-phase4-showcase`) |
| **AesirX Consent (`AX-4A/B`) & WordPress (`AX-4C`)** | **Open PRs** | [`aesirxio/consent#57`](https://github.com/aesirxio/consent/pull/57) & [`aesirxio/wordpress-consent-plugin#59`](https://github.com/aesirxio/wordpress-consent-plugin/pull/59) (inert by default, ready for AesirX review) |
| **4.4.0 — Concordium Website ID & future API/MCP ID** | **Parked (external gate)** | Reserved `websiteIdSlot: { status: 'parked_pending_concordium_spec' }` across all manifests, MCP config, and UI until Concordium publishes its Website ID spec |

[Compliant Consent Negotiation & Legal-Tech Spec](consent-negotiation-spec.md) · [Cross-repo delivery plan](delivery.md) · [Risk and gaps register](risk-and-gaps-register.md) · [Phase 3 status](../phase-3/README.md)

## Release objective

Phase 3 delivered the identity, derived-passkey, self-hosted x402/PLT commerce, and delegated consent-relay foundation across Agent OS Protocol, three open AesirX CMP PRs, and seven open Concordium upstream PRs. **Phase 4 turns that foundation into a mainstream, legally bulletproof agentic web distribution layer** without waiting on external partner timelines:

1. **Legally compliant automated consent negotiation.** Build a deterministic, fail-closed agentic consent negotiation engine combining **IEEE 7012-2025 ("MyTerms")** person-asserted machine-readable agreements, **ePrivacy Directive Art. 5(3)** disclosure specificity, **GDPR Arts. 4(11) & 7** informed consent and frictionless withdrawal, and **CCPA / CPRA + W3C Global Privacy Control (GPC)** opt-out precedence—informed by European PIMS / TDDDG §26 Consent Agent patterns (`consenter.eu`) while eliminating blanket-consent compliance defects.
2. **Portable user preferences & coarse interest profiles.** Let users hold a signed, privacy-safe preference and coarse interest profile that agents present during negotiation so publishers and stores can personalize responsibly *without* invasive third-party tracking cookies.
3. **MCP tools for AI-built & WordPress sites.** Ship an installable **`@agent-os/aesirx-cmp-mcp`** server and optional Agent OS App / skills so developers and AI coding agents (Antigravity, Claude Code, Codex CLI, Gemini CLI, Cursor) can install, configure, privacy-scan, and enable Verify & Access + Agent-Aware CMP on JavaScript/Next.js and WordPress sites in one reviewable workflow.
4. **Unified First-Layer CMP UX & x402 pay-for-access showcase.** Deliver an opt-in First-Layer CMP UI component (`aesirxio/consent`) and a live end-to-end interactive demo uniting multi-wallet Verify & Access (Concordium ID, EUDI Wallet, Google Wallet, Derived Passkey), IEEE 7012 / ePD 5(3) consent negotiation, GPC/CCPA opt-out badges, portable interest sharing, x402 PLT micropayments, and instant revocation.
5. **Concordium Website ID compatibility seam & future API/MCP ID expansion (explicitly parked).** Concordium is actively developing its official **Website ID** standard. Phase 4 **parks Website ID implementation** until Concordium publishes its specification—designing clean optional verifier slots rather than creating a competing schema. **API ID** and **MCP Server ID** are documented as future expansion potentials built on top of Concordium's Website ID trust primitive once released.

## Architecture and negotiation flow

```mermaid
flowchart LR
    User["Human Principal"] --> Prefs["Portable Preference & Interest Profile\n(IEEE 7012 MyTerms + ePD 5(3) Bounds + GPC/CCPA)"]
    Prefs --> Agent["Authorized Agent\n(CIS-8004 / Derived Passkey / x401)"]
    Site["Website / WordPress / AI-Built App\n(AesirX CMP + ePD 5(3) Disclosure Manifest)"] --> Manifest["Machine-Readable Disclosure Manifest\n(Controller, Storage/Access, Named Recipients, Purposes, Retention, Hash)"]
    Agent -->|Sec-GPC / CCPA Opt-Out or IEEE 7012 Offer| Engine["Compliant Negotiation Engine"]
    Manifest --> Engine
    Engine -->|Auto-Reject / Auto-Opt-Out| Receipt["Bilateral Signed Receipt\n(Zero PII On-Chain)"]
    Engine -->|Exact MyTerms / Allowlist Match| Receipt
    Engine -->|Unmatched Vendor / Broadened Purpose / Missing ePD Field| Human["Mandatory Human Approval\n(Fail-Closed Escalation)"]
    Human --> Receipt
    Receipt -->|Optional Paid Resource| X402["x402 PLT / CCD Settlement\n(Memo-Hash Receipt)"]
    Receipt -->|Instant Withdrawal| Revoke["Revocation Signal & Outbox Propagation"]
    WebID["[Deferred] Concordium Website ID\n& Future API / MCP Server ID"] -.->|Plugs in when Concordium spec ships| Site
```

## Explicit scope boundary: parked & future items

| Capability | Phase 4 posture | Rationale |
| --- | --- | --- |
| **Concordium Website ID** | **Parked (integration seam only)** | Concordium is actively building official Website ID. Defining our own conflicting schema now creates throwaway work and interoperability debt. Phase 4 reserves typed optional `websiteIdAttestation?: unknown` slots in CMP UI and Agent OS pre-call checks (`Sprint 4.4.0`). |
| **API ID & MCP Server ID** | **Future expansion potential** | Not yet scheduled on Concordium's roadmap. Once Concordium's Website ID cryptographic primitive and registry format are published, API ID and MCP Server ID should inherit the exact same trust root and revocation model (`Sprint 4.4.0`). |
| **DTS Production Native Issuance & CC-4 Consensus Recovery** | **Tracked in Phase 3** | Remains gated on DTS production profile approval and Concordium protocol review of `concordium-update-proposals#95`. Phase 4 executes independently with zero blockers. |

## User validation targets

| Persona | Job to complete | Acceptance evidence |
| --- | --- | --- |
| **EU visitor / agent (ePD 5(3) + GDPR)** | Browse or instruct an agent to negotiate consent with a site without dark-pattern banners or illegal blanket opt-in | Site blocks non-essential storage fail-closed; auto-reject executes cleanly; bounded auto-accept succeeds ONLY with complete ePD 5(3) Disclosure Manifest + matching IEEE 7012 / allowlist bounds; any unexpected third-party recipient escalates to explicit human approval; withdrawal propagates immediately. |
| **US visitor / agent (CCPA / CPRA + GPC)** | Signal `Sec-GPC: 1` or CCPA Do-Not-Sell-or-Share automatically via browser or agent | CMP honors GPC/opt-out automatically on arrival, records it in the negotiation receipt, disables sale/sharing/targeted ads, and refuses silent automated override. |
| **AI-built / vibe-coded site builder** | Add compliant first-party CMP, Verify & Access, and agent-aware endpoints via MCP in one prompt | `@agent-os/aesirx-cmp-mcp` scans the repo, detects JS/Next.js or WordPress, generates an owner-reviewable diff, verifies fail-closed consent, and supports clean rollback. |
| **Publisher / e-commerce merchant** | Let verified humans and agents access gated content or pay via x402 PLT while respecting privacy preferences | Unified First-Layer CMP UI renders multi-wallet Verify & Access, agent-aware badge, portable coarse interest signal, and reconciled x402 payment receipt. |
| **Concordium & AesirX partners** | Evaluate live end-to-end distribution without funding speculative slides | Clean-clone runnable showcase demonstrating CMP MCP install → agent consent negotiation → x402 settlement → instant revocation, with Website ID slot clearly marked ready for Concordium's spec. |

## Sprints and dependencies

| Sprint | Reviewable result | Depends on |
| --- | --- | --- |
| [4.0.0 — Compliance & negotiation contract freeze](sprint-4.0.0.md) | Frozen ePD 5(3) Disclosure Manifest, IEEE 7012 (MyTerms) agreement envelope, CCPA/GPC precedence rules, Portable Preference Profile schema, and executable positive/negative compliance test vectors | Phase 3 `@agent-os/identity-derived` & `consent#56` contracts |
| [4.1.0 — Portable preference profiles & compliant negotiation engine](sprint-4.1.0.md) | `@agent-os/consent-negotiation` package, bilateral signed receipts, revocation broadcast outbox, and opt-in `aesirxio/consent` negotiation endpoint | 4.0.0 |
| [4.2.0 — AesirX CMP MCP server & AI-built site installer](sprint-4.2.0.md) | `@agent-os/aesirx-cmp-mcp` server (`cmp_install`, `cmp_configure_consent`, `cmp_privacy_scan`, `cmp_enable_verify_and_access`, `cmp_enable_agent_negotiation`), optional Agent OS App & skills for JS/Next.js and WordPress | 4.0.0, 4.1.0, Phase 3 `consent#56` / `wordpress-consent-plugin#58` |
| [4.3.0 — Unified First-Layer CMP UX & x402 pay-for-access showcase](sprint-4.3.0.md) | Opt-in First-Layer CMP UI component (`aesirxio/consent`), end-to-end live demo publisher/storefront integrating multi-wallet Verify & Access, consent negotiation, coarse interest profile, x402 PLT payment, and instant revocation | 4.1.0, 4.2.0, Phase 2/3 `@agent-os-protocol/concordium-commerce` |
| [4.4.0 — Deferred Concordium Website ID & future API/MCP ID expansion](sprint-4.4.0.md) | Compatibility seam & activation checklist for Concordium's upcoming Website ID, plus future architectural blueprint for API ID and MCP Server ID | Concordium official Website ID specification (external gate) |

## Release gates

1. **Legal-technical compliance gate (4.0.0 / 4.1.0).** Zero tracking or non-essential terminal storage before validated decision; 100% pass on negative ePD 5(3) vectors (missing controller, missing recipient list, vague purpose, altered disclosure hash); 100% pass on GPC/CCPA non-override vectors; deterministic escalation to human approval on every out-of-bounds vendor or purpose; bilateral receipt verification and instant withdrawal propagation.
2. **MCP installer safety gate (4.2.0).** Clean install, repeat idempotency, privacy-scan accuracy, owner-reviewable diffs (never silent unapproved secret injection), and clean rollback on both Next.js/React and WordPress fixtures.
3. **End-to-end showcase gate (4.3.0).** Reproducible local run from a clean clone exercising EU opt-in flow, US GPC opt-out flow, IEEE 7012 MyTerms bounded match, human escalation, x402 PLT settlement with memo-hash receipt, and withdrawal invalidation.
4. **Deferred trust-layer gate (4.4.0).** Website ID badge and pre-call verifier remain explicitly disabled/parked until Concordium publishes its official Website ID specification and test vectors; no proprietary Website ID or API ID claims shipped prematurely.
