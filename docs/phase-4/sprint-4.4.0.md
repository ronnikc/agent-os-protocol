<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 4.4.0 — Deferred Concordium Website ID & Future API / MCP Server ID Expansion

**Status** — **Parked / Externally Gated** on Concordium's official Website ID specification. [Phase 4 plan](README.md) · [Risk register](risk-and-gaps-register.md).

## Goal

Preserve clean architectural seams for **Concordium Website ID** (currently in active development at Concordium) so Agent OS Protocol and AesirX CMP can adopt Concordium's official format on day one without schema drift—and outline how **API ID** and **MCP Server ID** can expand on top of that exact same trust root as future ecosystem capabilities.

## Why this sprint is parked

- **Website ID:** Concordium is already building its official Website ID specification and tooling. Implementing an ad-hoc custom `/.well-known` Website ID schema today would create incompatible formats and throwaway migration work.
- **API ID & MCP Server ID:** Not yet scheduled on Concordium's roadmap. Defining them *after* Concordium finalizes Website ID ensures that Websites, REST/GraphQL APIs, and MCP servers all share **one unified Concordium cryptographic ownership, CIS-4 / registry revocation, and verification model**.

## Activation prerequisites (entry gate)

Do **not** begin implementation of this sprint until:
1. Concordium publishes its official **Website ID** specification (or partner pre-release draft with pinned SDK/verifier revision and test vectors).
2. The owner explicitly authorizes activating Sprint 4.4.0 against the pinned Concordium specification.

## Planned integration scope (once unblocked)

### Part 1 — Concordium Website ID integration
1. **Agent OS pre-call anti-phishing guard (`@agent-os/identity-derived`):** Implement an adapter consuming Concordium's official Website ID verifier so agents verify domain ownership, organization/owner identity, and live revocation status *before* negotiating consent, sharing coarse interests, or signing x402 payments.
2. **AesirX CMP First-Layer shield (`aesirxio/consent` & `wordpress-consent-plugin`):** Wire the reserved Website ID slot from [Sprint 4.3.0](sprint-4.3.0.md) to render Concordium-verified domain/owner metadata and live status directly in the CMP header (protecting human visitors against spoofed/phishing sites).
3. **MCP installer extension (`@agent-os/aesirx-cmp-mcp`):** Enable the reserved `cmp_enable_website_id` helper to guide site owners through official Concordium Website ID enrollment and DNS/origin verification.

### Part 2 — Future expansion potentials: API ID & MCP Server ID
Once Concordium Website ID is live and battle-tested, evaluate proposing a unified extension (jointly with Concordium if there is partner interest):
- **API ID:** Bind an API base URL, endpoint scope policy, rate limits, x402 pricing metadata, and compliance/revocation status to the same Concordium owner identity primitive used by Website ID.
- **MCP Server ID:** Bind an MCP server manifest (tool names, permission scopes, data-handling policy, and Concordium owner/CIS-4 revocation status) so AI coding agents and Agent OS lobbies cryptographically verify any third-party MCP server *before* granting tool execution or credential access.

## Acceptance criteria (post-activation)

- [ ] Agent OS pre-call guard verifies official Concordium Website ID test vectors and rejects spoofed origins, mismatched domains, and revoked Website IDs.
- [ ] First-Layer CMP UI renders verified Website ID metadata only after server/SDK verification against Concordium's pinned verifier.
- [ ] API ID and MCP Server ID proposals explicitly reuse Concordium's Website ID trust root rather than introducing a separate incompatible identity scheme.
