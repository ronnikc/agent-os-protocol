<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 38 | System Architecture

[Phase overview](README.md) · [Execution order](execution.md) · [UX & Design System](ux-and-design-system.md) · [Security & Threat Model](security-and-threat-model.md)

## 1. High-Level Surface Architecture

Phase 38 unifies four user-facing web surfaces, one native desktop shell, and the commerce/interoperability backend around a shared design language and strict trust boundaries.

```mermaid
flowchart LR
  subgraph Web["Browser Surfaces (Zero Server Custody)"]
    W["wallet.agent-os-protocol.com\n(Isolated Origin, Strict CSP)"]
    L["/launch/\nOnboarding & Agent Control"]
    M["/marketplace/\nDiscovery & Creator Studio"]
    S["/services/\nCatalog, Preview & Checkout"]
  end

  subgraph Shared["Shared Browser Primitives"]
    DS["Design System CSS\n(Synced Self-Hosted Copy in Wallet)"]
    SH["surface-shell.js\n4-Surface Nav + Context Sidebar"]
    OC["orders-client.js\nShared Orders & Recovery View"]
    WS["wallet-session.js + x402-wallet-pay.js"]
  end

  subgraph Desktop["Native Tauri v2 Desktop Wallet"]
    TW["Tray / Menu Bar / Status Menu\n+ Lightweight Wallet Mode"]
    PA["Private Approval Window\n(1 Operation per Unlock)"]
    KC["OS Keychain + Device Auth\n(Windows Hello / Touch ID)"]
  end

  subgraph Backend["Commerce, Recovery & Interop"]
    LO["Lobby Server\n/x402/services/* & /artifacts/*"]
    CC["concordium-commerce\nOrder Engine + External Adapter"]
    CLI["agent-os pay CLI\n(pay-cli.ts)"]
    FP["External x402 Adapter\nFizzl Pay POST /v1/pay -> Forge"]
  end

  L & M & S --> DS & SH & OC & WS
  W --> DS
  W -. "Strict origin/nonce/expiry\npostMessage + tab resume" .-> L
  TW --> KC & PA
  WS --> LO
  OC --> LO
  LO --> CC
  CLI --> CC --> FP
```

## 2. Component Boundaries

### 2.1 Shared Design System & CSP Parity
- Storefront canonical CSS: `apps/website/shared/phase38-design-system.css`
- Storefront shared shell & orders client: `apps/website/shared/surface-shell.js`, `apps/website/shared/orders-client.js`
- Isolated Wallet synced self-hosted copy: `apps/wallet-signer/public/design-system.css`
- **Invariant:** `apps/wallet-signer/server.ts` continues serving ONLY self-hosted assets with `script-src 'self' 'wasm-unsafe-eval'`, `frame-ancestors 'none'`, `X-Frame-Options: DENY`, zero analytics, and zero third-party CDNs. A build/verification check confirms the wallet design-system copy stays synchronized without adding external font or script URLs.

### 2.2 Isolated Web Wallet (`apps/wallet-signer/`)
- **Entry modes (`38.0.1`):** Standalone First Visit (`newWallet`), Returning Local Mode (`wallet`), Launch-initiated handoff (`connect` → `handoff` → `pair`). Return destinations are restricted to allowlisted Launch origins with strict `nonce`, `expiry`, and `window.opener` checks; mobile tab resume and popup-blocked fallback are first-class.
- **Passphrase & backup verification (`38.0.2`):** Single-purpose unlock/restore prompts (`autocomplete="current-password"`, no confirm input on unlock/restore, paste/reveal/password-manager enabled). One-file backup verification records a local verification record keyed by exact SHA-256 content hash of the `.aos-vault.json` bytes, allowing legacy `backupVerified: false` backups to be verified locally without mutating the exported file.
- **Multi-wallet IndexedDB schema (`38.0.3`):** Upgrade `agent_os_isolated_wallet_db` cleanly from v1 (`primary_v1` single slot) to v2 supporting named wallet records (`wallets` store) + active wallet pointer + per-file verification ledger (`backup_verifications` store), while keeping read-compatible fallback for v1 records during migration. Cross-tab `BroadcastChannel('agent-os-wallet-vault-v1')` revokes affected grants only after a confirmed switch commits.
- **CAIP-2 mapping invariant:** Vault metadata keeps `ccd:mainnet` / `ccd:testnet`; any interaction with `@x402/concordium` or payment verification maps explicitly through `toSpecCaip2Network()` and enforces the approved genesis hash.

### 2.3 Storefront Surfaces (`apps/website/{launch,marketplace,services}/`)
- **`/launch/` (`38.0.4`):** Task-first 4-tile hub (`Try a service`, `Create an agent`, `Connect/Manage wallet`, `Explore Marketplace`), persistent `Browse only` (`$0`) status, guided 3-step owner → payer → confirm flow, last-unfinished-task resume, and Desktop Wallet entry.
- **`/marketplace/` (`38.0.5`):** 4 discovery tiles (`Find a specialist`, `Run a service`, `Post a task`, `Browse skill packs`) plus the 4-step Creator flow (`Create` bind trained Agent ID → `Publish` custom inputs/deliverable/price → `Test` disconnected free dry run → `Published` verified preview). Existing predefined jobs remain editable examples.
- **`/services/` (`38.0.6`):** Service catalog including Forge via Fizzl Pay pilot card, free pre-rendered sample preview strictly separated from live orders, unified checkout review (payer, recipient, service price, network fee cap, sponsor, quote expiry, max total, double-tap lock), and mobile draft preservation across wallet app switches.

### 2.4 Shared Orders, Payment Status & Delivery Recovery (`38.0.7`)
- Rendered consistently inside Launch, Marketplace, Services, and Wallet via `apps/website/shared/orders-client.js`.
- **Three orthogonal state axes:**
  - `paymentStatus`: `quote_reviewed` | `awaiting_confirmation` | `submitted_uncertain` | `finalized` | `failed_before_submit` | `rejected_onchain`
  - `deliveryStatus`: `not_started` | `pending` | `delayed_hold` | `delivered`
  - `recoveryStatus`: `none` | `available_buyer_only` | `recovering` | `recovered_original` | `manual_review_required`
- **Pre-dispatch journal & dual-signer readiness:** Carrying forward `#647` lessons, both buyer and sponsor (when applicable) are validated/unlocked *before* either signs. The opaque order reference and deterministic `txHash` (computed pre-broadcast) are persisted atomically before dispatch.
- **Buyer-only retrieval:** `GET /x402/artifacts/:id` requires authenticated buyer proof (`0 CCD` additional cost, zero provider re-run). Sponsor or unrelated callers receive `404`. Missing artifacts after confirmed finality return `202` (`delayed_hold`) with a support reference and zero automatic re-charge.

### 2.5 Native Desktop Agent Wallet (`apps/desktop/`)
- **Lightweight Wallet Mode (`38.0.8`):** Extend existing Tauri v2 app (`src-tauri/src/{lib.rs,tray.rs,keychain.rs}`) with `--wallet-only` mode (independent of the full Workbench sidecar). Provides Windows system tray, macOS menu bar, and Linux status menu plus normal window/keyboard access when tray icons are hidden. Features opt-in start-locked-at-login (`tauri-plugin-autostart`), close-to-tray when enabled, emergency pause-all, spending controls summary, transaction history, and clean quit. Modularize resources/entrypoints to prepare for a separate standalone lightweight wallet installer.
- **Device Auth & Approval Lifecycle (`38.0.9`):** Extend `keychain.rs` with enrollment state and biometric/device-auth gating (`device_auth.rs`). Keys never enter agent processes, environment variables, or webview state. Incoming `agent-os://` deep links open a dedicated **private approval window** (`approval_window.rs`) in review-only mode validating origin, agent, recipient, payer, amount, network, limits, and expiry. **Never approve from an OS notification.** Each approval unlocks signing for exactly one operation and immediately re-locks; also re-locks on device lock, sleep, idle timeout, and restart. Web ↔ desktop vault migration is validated strictly with disposable copies.

### 2.6 Reusable External x402 Adapter & Fizzl Pay + Forge (`38.0.10`)
- **Problem verified in baseline:** `agent-os/scripts/pay-cli.ts` lines 593–594 rebuild quote URLs as `?format=quote` and lines 521/557 append `/invoke`. Fizzl Pay requires `POST https://buy.fizzl.eu/v1/pay` with encoded target URL and HTTP method, followed by a paid request for the same bound operation.
- **Adapter architecture (`packages/concordium-commerce/src/`):**
  - `external-x402-adapter.ts`: Reusable interface for third-party x402 gateways (endpoint & HTTP method allowlist, reject redirects, bind request body digest / network / recipient / sponsor / quote expiry / price, surface exact buyer debit, dual-leg receipt reconciliation).
  - `fizzl-pay-adapter.ts`: Narrow implementation for Fizzl Pay (`POST /v1/pay`) targeting allowlisted `https://forge.fizzl.eu` tools (starting with the CCD amount converter: `1 CCD` → `1,000,000 microCCD`).
  - **Dual-leg receipt correlation:** Track Leg 1 (Buyer → Fizzl Pay in CCD on Concordium) and Leg 2 (Fizzl Pay → Forge in USDC on Base) as linked fields on one order record without treating an unpaid quote or single leg as complete delivery.
  - **Skill boundary:** Any external open-source `SKILL.md` (such as Frits' forthcoming Forge skill) supplies *tool selection guidance only*; it can never auto-approve spend, alter destination allowlists, or bypass Spend Control.

## 3. Data & Migration Strategy

- Existing `v6.0.0` `.aos-vault.json` files remain readable without modification.
- Existing `primary_v1` IndexedDB vaults migrate lazily and non-destructively into the v2 named-wallets store on first read, keeping a rollback snapshot until transaction `oncomplete`.
- Existing `orders` records default safely to orthogonal display states when optional new fields are absent.
- Root `package.json` stays `6.0.0` throughout Phase 38; schema versions live inside individual envelope/store descriptors (`agent-os-isolated-web-wallet/v1`, IndexedDB v2).
