# Agent OS Protocol v5.0.0 — Client Qualification Matrix

Every client surface in Agent OS Protocol is qualified individually so users and integrators know **exactly** which transport, Spend Control authority, autonomous payment capability, and out-of-band approval path each host supports.

> **Core Invariant:** Spend Control (`agent-os-spend-control-policy/v1`) is the single source of authority across all clients. Fresh profiles always open in **Browse Only (Spending Off)**. Unauthenticated URL-parameter connectors are strictly read-only.

| Client Host | Transport & Auth | Discovery & Quotes | Autonomous Dedicated-Payer Spend | Out-of-Band Owner Approval | Qualification Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Claude Desktop** | Local paired stdio MCP (`agent-os commerce mcp`) + `.mcpb.json` (zero embedded limits/keys) | Full (`discover_x402_services`, `get_state_of_x402`, `inspect_storefront_quote`, `prove_buyer_eligibility`) | **Qualified** when paired to local `AuthoritativeOrderEngine` + Dedicated Concordium Payer (`pay_x402_service`, `check_agent_allowance`) | Opens `/launch/?approve=<orderId>` or Desktop Approval UI (model/chat cannot sign) | **Qualified (Primary)** |
| **Claude Code CLI** | Local stdio MCP or `agent-os pay` CLI | Full (6 read-only tools preserved) | **Qualified** via paired local MCP or `agent-os pay <slug-or-url>` | Out-of-band `/launch/?approve=<orderId>` or Desktop UI | **Qualified (Primary)** |
| **Codex CLI** | Local stdio MCP (`codex mcp add`) or `agent-os pay` CLI | Full (6 read-only tools preserved) | **Qualified** via paired local MCP or `agent-os pay <slug-or-url>` | Out-of-band `/launch/?approve=<orderId>` or Desktop UI | **Qualified (Primary)** |
| **Claude.ai Web** | Hosted Streamable-HTTP `/mcp/commerce` (RFC 9728 `/.well-known/oauth-protected-resource` published) | **Qualified (Read-Only)** — unauthenticated URL params locked to `$0` / `read_only_unapproved_draft` | Read-only until OAuth 2.1 bearer pairing + gated authority is enabled | Redirects owner to `/launch/?approve=<orderId>` (chat cannot sign) | **Read-Only Qualified (OAuth Pairing Staged)** |
| **ChatGPT / Codex Web Apps** | Hosted Streamable-HTTP `/mcp/commerce` (Custom Plugin / App) | **Qualified (Read-Only)** + Dual-Rail policy router (tokenised card vs x402) | Read-only on unauthenticated hosted endpoint; autonomous crypto requires paired signer | Redirects owner to `/launch/?approve=<orderId>` | **Read-Only Qualified (OAuth Pairing Staged)** |
| **`/launch/` & `/services/` Web Portals** | Direct browser wallet (`Concordium Browser Wallet`, MetaMask/EIP-1193, Phantom/Solflare, WalletConnect v2) + WebAuthn Passkey | Full live catalog, HTTP 402 quote preflight, factual live USD spot pricing | Direct wallet-approved on-chain settlement (exact selected offer & `PAYER_MISMATCH` enforced) + Spend Control policy signing & Instant Freeze | Native authenticated `/launch/?approve=<orderId>` Out-of-Band Approval modal | **Qualified (Primary)** |
| **Agent OS Desktop App** | Embedded non-custodial Concordium Vault sealed in OS Keychain + local loopback signer | Full | **Qualified** (single authoritative budget engine + crash-safe order recovery) | Native Desktop approval modal (voice/chat blocked fail-closed) | **Qualified (Primary)** |

## Security & Interoperability Verification Gates

1. **Zero Hidden Defaults:** No client pre-populates paid limits (`5`, `25`, `2`) or wildcard seller allowlists.
2. **Exact Offer Matching:** No browser wallet or autonomous adapter silently falls back to `accepts[0]`.
3. **Private Paid Delivery:** Paid x402 deliverables require an expiring SHA-256-verified retrieval token by default (`Cache-Control: private, no-store`); publishing an avatar onto a public CIS-8004 Agent Card requires explicit owner opt-in (`POST /api/v1/marketplace/artifacts/:id/publish-public`) creating a separate public copy.
4. **Standard x402 v2 Interop:** `X402V2ClientAdapter` supports standard `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE` headers across independent external x402 v2 merchants (Concordium, Base USDC `exact`, Fizzl).
5. **Hosted Pooled Allowance Pilot:** Strictly OFF by default (`AGENT_OS_HOSTED_ALLOWANCE_PILOT_ENABLED=1` + explicit `AGENT_OS_ALLOWANCE_TREASURY_CCD` with zero fallback address).
