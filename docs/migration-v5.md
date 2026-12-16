# Migrating from Agent OS Protocol v4.x to v5.0.0

Agent OS Protocol v5.0.0 introduces **Autonomous Agent Payments** backed by a **100% Non-Custodial Dedicated Owner-Controlled Payer** and **Spend Control as the single source of authority**. To make autonomous spending production-grade and fail-closed, v5.0.0 intentionally removes several legacy v4.x convenience fallbacks.

## Breaking Security Upgrades (Action Required for Existing v4.x Users & Integrators)

### 1. Fresh Profiles Open in Browse Only (Spending Off)
- **v4.x:** `/launch/`, Panel Tab 5, `lockAgentWallet()`, and `commerce-mcp-cli.ts` defaulted to `$5/order`, `$25/day`, `$2 auto-approve` (`standard-commerce` / `power-commerce` presets).
- **v5.0.0:** All built-in paid presets and numeric defaults are removed. Fresh profiles open in **Browse Only (Spending Off — `0`)**. Owners explicitly enter their own caps and sign a Spend Control policy (`agent-os-spend-control-policy/v1`) before any autonomous spending can occur.

### 2. Dedicated Agent Payer Distinct from Main Owner Account (and Aliases)
- **v4.x:** Agent wallet locks could bind the owner's primary personal wallet account directly.
- **v5.0.0:** Dedicated autonomous spending requires a **separate owner-controlled payer account** funded only with the agent's allowance. Passing the owner's main Concordium account or any of its 29-byte Concordium account aliases fails closed with `SPEND_PAYER_IS_OWNER_ACCOUNT` / `PAYER_IS_OWNER_ACCOUNT`.

### 3. Out-of-Band Owner Approval Only (No Model Self-Approval)
- **v4.x:** `AgentWalletMcpServer` exposed `wallet_approve_spend` and `wallet_revoke_session`, and `resolveSpendApproval()` could auto-mint a `confirmationToken`.
- **v5.0.0:** `wallet_approve_spend` and `wallet_revoke_session` are removed from LLM-callable MCP tools (calls fail closed with `MODEL_APPROVAL_FORBIDDEN`). Approvals require an explicit `'approve' | 'reject'` decision plus a fresh owner-issued cryptographic `confirmationToken` / signature from an authenticated owner UI (`/launch/?approve=<orderId>` or Desktop UI). Voice, chat, and model origins are rejected fail-closed.

### 4. Strict Lifecycle Separation (`authorized` ≠ `settled` ≠ `delivered`)
- **v4.x:** `proposeAgentSpend()` returned `status: 'executed'` and `bin/wallet-agent-os.mjs` could synthesize local signatures or fake tx hashes when no vault/broadcaster was attached.
- **v5.0.0:**
  - `proposeAgentSpend()` returns `status: 'authorized'` (never `'executed'`).
  - `bin/wallet-agent-os.mjs` fails closed with `SIGNER_UNAVAILABLE` / `BROADCAST_UNAVAILABLE` if no real unlocked vault or chain broadcaster is present.
  - `AuthoritativeOrderEngine` tracks `quoted → approval_pending → authorized → reserved → submitted → recovery_pending → paid_delivery_pending → settled → delivered` so dropped HTTP responses or post-finality errors never forfeit finalized payments or trigger duplicate charges.

### 5. Unauthenticated Hosted `/mcp/commerce` URL Params Locked Read-Only
- **v4.x:** Query parameters like `?maxTx=5&maxDay=25` on `/mcp/commerce` were echoed as active caps.
- **v5.0.0:** Unauthenticated URL parameters carry discovery hints only (`chains`, `agentDid`) and are locked strictly read-only (`spendingAuthorized: false`, `authorityState: 'read_only_unapproved_draft'`). Autonomous payments via MCP require a paired local signer (`AgentOsCommerceMcpServer` with `orderEngine` + `autonomousPayer` + `budgetId`) or the new CLI command:
  ```bash
  agent-os pay <slug-or-url> --budget <budgetId> --chain ccd:mainnet --asset CCD --prompt "..."
  ```

### 6. Private-by-Default Paid Delivery & Clean Public Agent Cards
- **v4.x:** Paid x402 artifacts were immediately served on public unauthenticated URLs and private guardrails were included in public CIS-8004 Agent Cards.
- **v5.0.0:**
  - Paid x402 deliverables are stored private by default with expiring SHA-256-hashed access tokens (`Cache-Control: private, no-store`).
  - Raw buyer prompts are scrubbed from Lobby tasks (replaced by SHA-256 `inputDigest`).
  - To display a purchased AI avatar on your public CIS-8004 Agent Card, click **Publish Public Copy & Use on `/launch/` Agent Card** (calls `POST /api/v1/marketplace/artifacts/:id/publish-public` to create a separate public copy).
  - Public CIS-8004 Agent Cards omit private Spend Control limits, seller allowlists, and private `?token=` links.

### 7. Exact Selected Offer & Connected Payer Matching
- **v4.x:** Browser checkout fell back to `quote.accepts[0]` if a selected rail was missing.
- **v5.0.0:** Both browser checkout (`x402-wallet-pay.js`) and autonomous adapters (`ConcordiumAutonomousPayer`, `X402V2ClientAdapter`) fail closed with `QUOTE_OFFER_MISMATCH` if the exact selected `network` + `asset` is absent, and verify connected wallet matches `expectedPayer` (`PAYER_MISMATCH`).
