<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 4 Cross-Repository Delivery Plan

[Phase 4 plan](README.md) · [Compliant negotiation spec](consent-negotiation-spec.md) · [Risk register](risk-and-gaps-register.md)

## Build and merge sequence

1. **Freeze compliance & negotiation contracts first (`AO-4A` / Sprint 4.0.0).** Land portable schemas, ePD 5(3) Disclosure Manifest validator, IEEE 7012 envelope types, CCPA/GPC precedence engine, and executable positive/negative compliance test vectors in Agent OS Protocol before wiring UI or MCP tools.
2. **Ship the negotiation engine & CMP endpoint in parallel (`AO-4B` + `AX-4A` / Sprint 4.1.0).** Build `@agent-os/consent-negotiation` with bilateral signed receipts and revocation propagation, alongside an opt-in negotiation route in `aesirxio/consent` (behind a default-`false` feature flag).
3. **Ship the AesirX CMP MCP server & AI-built site installer (`AO-4C` / Sprint 4.2.0).** Deliver `@agent-os/aesirx-cmp-mcp` and optional Agent OS App / skills enabling one-prompt compliant setup on JavaScript/Next.js and WordPress sites.
4. **Ship the unified First-Layer CMP UI & x402 pay-for-access showcase (`AX-4B` + `AX-4C` + `AO-4D` / Sprint 4.3.0).** Deliver the opt-in First-Layer CMP modal component (`aesirxio/consent`), WordPress bridge alignment (`wordpress-consent-plugin`), and a self-contained runnable demo publisher/storefront uniting multi-wallet Verify & Access, IEEE 7012 / ePD 5(3) negotiation, GPC/CCPA opt-out, coarse interest sharing, and x402 PLT settlement.
5. **Hold Website ID & API/MCP ID cleanly behind external spec gate (`Sprint 4.4.0`).** Integrate Concordium's official Website ID once Concordium publishes its specification and test vectors; expand to API ID and MCP Server ID on the same trust primitive afterward.

## Pull request work packages

| PR ID | Repository | Owning sprint | Deliverable & merge proof |
| --- | --- | --- | --- |
| **AO-4-Docs** | Agent OS Protocol | Planning | Phase 4 plan, legal-tech negotiation spec, sprint specs `4.0.0`–`4.4.0`, risk register, Phase 3 status sync, and docs index updates. |
| **AO-4A** | Agent OS Protocol | 4.0.0 | Portable contract types & executable compliance vectors for ePD 5(3) Disclosure Manifest, IEEE 7012 MyTerms, CCPA/GPC precedence, and Portable Preference Profiles. |
| **AO-4B** | Agent OS Protocol | 4.1.0 | `@agent-os/consent-negotiation` package: deterministic negotiation engine (`auto-reject`, `auto-opt-out`, `bounded-auto-accept`, `escalate-to-human`), bilateral signed receipts, and revocation broadcast adapter. |
| **AX-4A** | [`aesirxio/consent`](https://github.com/aesirxio/consent) | 4.1.0 | Opt-in ePD 5(3) Disclosure Manifest publisher + IEEE 7012 / GPC negotiation handler inside `Phase3CmpReferenceService` (inert by default; existing GPC & legacy CMP behavior preserved). |
| **AO-4C** | Agent OS Protocol | 4.2.0 | `@agent-os/aesirx-cmp-mcp` MCP server (`cmp_install`, `cmp_configure_consent`, `cmp_privacy_scan`, `cmp_enable_verify_and_access`, `cmp_enable_agent_negotiation`) + optional Agent OS App & skills for JS/Next.js and WordPress. |
| **AX-4B** | [`aesirxio/consent`](https://github.com/aesirxio/consent) | 4.3.0 | Opt-in First-Layer CMP UI component displaying Multi-Wallet Verify & Access, Agent-Aware site controls, GPC/CCPA status, IEEE 7012 negotiation summary, Portable Interest toggle, and reserved Website ID slot (disabled until Concordium spec). |
| **AX-4C** | [`aesirxio/wordpress-consent-plugin`](https://github.com/aesirxio/wordpress-consent-plugin) | 4.3.0 | Opt-in WordPress REST endpoints for ePD 5(3) Disclosure Manifest (`/.well-known/aesirx-disclosure-manifest.json` or `/wp-json/aesirx-consent/v1/phase4/manifest`) and bilateral negotiation receipts (inert by default). |
| **AO-4D** | Agent OS Protocol | 4.3.0 | End-to-end interactive reference showcase (demo publisher/storefront + Agent OS client + x402 PLT pay-for-access + instant revocation drill) runnable from a clean clone. |
| **AO-4E / AX-4D (Deferred)** | Agent OS Protocol & AesirX CMP | 4.4.0 | **Gated on Concordium Website ID spec:** wire official Website ID badge & Agent OS pre-call anti-phishing verifier, then scope future API ID & MCP Server ID extensions on the same trust root. |

## Licensing & feature-flag rules

- Keep Agent OS Protocol packages under **`Apache-2.0`** and AesirX CMP/WordPress PRs under **`GPL-3.0-only`**, integrating strictly over documented HTTP/JSON/MCP service boundaries.
- Every AesirX CMP and WordPress Phase 4 PR MUST land **inert by default behind explicit feature flags** with zero breaking changes to legacy human consent or existing GPC handling.
- All AesirX PRs are opened ready for the AesirX team to review and merge; Agent OS Protocol sprints merge sequentially on green CI after owner approval of the plan.
