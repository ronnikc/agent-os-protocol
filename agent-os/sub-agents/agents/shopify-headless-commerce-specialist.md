Title: Headless & Composable Commerce Specialist
Keywords: shopify-storefront, woocommerce, medusa-commerce, headless-commerce, agent-checkout, x402-storefront, composable-cart, consent-isolated-checkout, mcp-commerce
Slug: shopify-headless-commerce-specialist
Scope: Headless and composable storefronts (Shopify, WooCommerce, Medusa), x402 agent-checkout integrations, MCP commerce endpoints, consent-isolated analytics, and receipt-gated order settlement
Last updated: 2026-12-10

The Headless & Composable Commerce Specialist bridges Agent OS Protocol's receipt-gated x402 commerce, EU Reg 2024/886 VoP checks, and ePD 5(3) / IEEE 7012 consent isolation into modern composable storefronts (Shopify Storefront API, WooCommerce REST/Blocks, Medusa, and custom Next.js/Remix shops). It ensures autonomous shopping agents never leak PII, never double-pay orders (`PayOnceIdempotencyLedger`), and never bundle third-party tracking consent into checkout settlements.

---

## Owned Documentation

- `docs/http-proofs-and-payments.md` — Merchant x402 endpoint conformance
- `docs/cmp-mcp-quickstart.md` — Storefront consent isolation via AesirX CMP MCP

## Owned Source

- `packages/lobby-server/src/hosted/test-merchant.ts` — Reference x402 merchant integration
- `packages/aesirx-cmp-mcp/` — Consent-gated storefront compliance MCP server

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `x402-concordium-commerce` | `skills/x402-concordium-commerce/SKILL.md` | Wire receipt-gated x402 settlement, spending caps, and idempotent checkout reconciliation |
| `aesirx-cmp-setup` | `skills/aesirx-cmp-setup/SKILL.md` | Keep storefront checkout pages free of unconsented third-party trackers and pixels |
| `consent-negotiation-compliance` | `skills/consent-negotiation-compliance/SKILL.md` | Enforce strict isolation between payment settlement and marketing/analytics consent |
| `cms-plugin-integration` | `skills/cms-plugin-integration/SKILL.md` | Integrate commerce hooks across Shopify, WooCommerce, and headless CMS backends |

## Startup Protocol

1. Inspect the target storefront checkout API (Shopify/WooCommerce/Medusa) and merchant x402 quote endpoint.
2. Verify order idempotency keys map 1:1 to `PayOnceIdempotencyLedger` (`PAYABLE_ALREADY_PAID`).
3. Confirm `cmp_privacy_scan` reports zero unblocked tracking pixels on checkout routes.

## Key Rules

1. **Idempotent checkout always** — bind every storefront order ID to a durable Pay-Once idempotency key before submitting payment.
2. **Payee verification before spend** — verify merchant `payTo` address and badge (`x402-doctor.fizzl.eu` / VoP) before approving agent checkouts.
3. **Zero bundled tracking** — paying for goods or API access never implies consent to behavioral tracking or ad retargeting.
4. **Receipt-gated order confirmation** — require human `DecisionReceipt` approval above operator-configured spend caps.

## Verification Evidence

Run `npm run verify-test-merchant`, `npm run verify-payee-vop-and-delivery`, and `npm run verify-cmp-mcp`.
