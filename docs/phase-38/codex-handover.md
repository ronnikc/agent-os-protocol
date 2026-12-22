<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 38 | Independent Review & Fix Sprint Handover (`v6.1.0` Pre-Release)

- **Prepared for:** Astra / Codex Independent Review & Final Fix Sprint
- **Repository Version:** `6.0.0` (**FROZEN** — no `v6.1.0` version bump, git tag, npm/PyPI/crates publish, release cut, or public announcement created)
- **Related Documents:** [Phase 38 README](README.md) · [Release Evidence Ledger](release-evidence-ledger.md) · [Acceptance & Testing](acceptance-and-testing.md) · [Security & Threat Model](security-and-threat-model.md) · [Permanent UX Standard](../ux-standard.md)

---

## 1. Hard Pre-Release Stop Confirmation

This handover stops **strictly at the pre-release boundary (Gate 1)**:
- Root `package.json`, workspace packages, `apps/desktop/src-tauri/Cargo.toml`, and `apps/desktop/src-tauri/tauri.conf.json` remain at **`6.0.0`**.
- **No** `v6.1.0` tag, release PR, npm/PyPI/crates publication, deployment, or public announcement has been executed.
- **Draft PR `#647`** (`x402-foundation/x402#4774`) remains frozen and untouched (`isDraft: true`, `state: OPEN`).
- **Zero** live Concordium Mainnet expenditure occurred, and **zero** external partner messages were sent to Frits (`@Fizzl13`).
- `agent-os/shared-memory/bus.jsonl` is absent / untracked.
- Apache-2.0 SPDX headers are present across all new source and test files.

---

## 2. Complete Phase 38 Delivery Inventory (`38.0.0` – `38.0.12`)

Phase 38 was delivered through cohesive, CI-verified PRs plus foundational planning/UX PRs:

| Delivery Unit | Sprints Covered | PR / Merge SHA | Key Deliverables | Dedicated Verification Suites |
|---|---|---|---|---|
| Planning & Baseline | Phase 38 Plan, `38.0.0`, `/panel` Hotfix, UX Standard | `#752` (`7979b0c3`), `#753` (`8f8a307a`), `#754` (`b0ab0f97`), `#755` (`8f9e357f`) (Merged on `main`, 7/7 CI) | `docs/phase-38/`, byte-synced `phase38-design-system.css` & `wallet-signer/public/design-system.css`, `surface-shell.js`, `/panel` canonical `308`, `docs/ux-standard.md`, `J01`–`J08` | `verify-phase38-design-system`, `verify-hosted-panel-parity`, `verify-launch` |
| **Isolated Browser Agent Wallet** | `38.0.1`, `38.0.2`, `38.0.3` | `#759` (Merged on `main` as `e7e547da`, 7/7 CI; live deployed via `Deploy sites` `51101536512`) | Standalone First Visit & Returning entry cards, popup-blocked & secret-free mobile tab resume, single-purpose 1-field unlock (`current-password`, show/hide), non-mutating raw-byte & UTF-8 BOM SHA-256 verification, chain-authority pending vs confirmed badge rehydration, `credentialPublicKeys.threshold === 1`, IndexedDB v1 → v2 atomic single-tx multi-wallet store with real UI add/import/rename/backup/remove, cancel-during-delay & `ACTIVE_WALLET_SWITCHED` BroadcastChannel grant revocation, canonical `.p38-btn-*` parity, Windows `cmd.exe` `verify-all` split fix | `verify-phase38-wallet-entry`, `verify-phase38-backup-recovery`, `verify-phase38-multi-wallet` (28/28 incl. permanent J04 suite), `verify-pr-d2-isolated-wallet-signer`, `verify-v5-wallet-and-ux-regressions` |
| **Storefront UX & Shared Orders Recovery** | `38.0.4`, `38.0.5`, `38.0.6`, `38.0.7` | `#761` (Merged on `main` as `fc133473`, 7/7 CI; live deployed via `Deploy sites` `51108527903`) | `/launch/` 4-tile goal hub & Browse-Only `$0`, `/marketplace/` discovery + disconnected 4-step Creator dry run (`$0 / 0 network calls`), `/services/` wallet-free Free Sample Preview + transparent 6-field Checkout Review + double-tap idempotency guard + mobile draft preservation + Forge via Fizzl Pay pilot card; live DOM mount (`apps/website/shared/phase38-storefront-mount.js`) with CSS class parity gate (`38.0.4-CSS`); shared `apps/website/shared/orders-client.js` (orthogonal `paymentStatus`/`deliveryStatus`/`recoveryStatus`, `R-23` unwrap), `packages/concordium-commerce/src/order-recovery-guard.ts` (dual-signer pre-validation & pre-dispatch `txHash` journal), Lobby `x402-services-routes.ts` (`404` sponsor denial, `202` delayed-delivery hold with `supportReference`, preserved `403` `?token=` guard) | `verify-phase38-storefront-ux` (4/4), `verify-phase38-orders-recovery` (5/5 incl. real Lobby route test), `verify-personal-agent-launcher`, `verify-phase35-x402-marketplace` |
| **Native Desktop Agent Wallet, Tray, Device Auth & Private Approval** | `38.0.8`, `38.0.9` | `#762` (Merged on `main` as `205ba736`, 9/9 CI incl. Ubuntu & Windows `cargo test --verbose`) | `apps/desktop/src-tauri/src/{wallet_mode.rs,device_auth.rs,approval_window.rs}`, `tray.rs` (`setup_wallet_tray`), `lib.rs` (`--wallet-only` skips Workbench sidecar, close-to-tray + re-lock on close, 9 new fail-closed IPC commands), `keychain.rs` (`get_wallet_keychain_status` masked hint only), `Cargo.toml` (`wallet-only` feature), lightweight desktop UI `apps/desktop/src/{wallet.html,wallet.js,wallet.css,approval.html,approval.js}`, updated `apps/desktop/README.md` with honest owner-dependent signing/notarization/updater status | `verify-phase38-desktop-migration` (4/4), `verify-desktop-shell` (3/3), `verify-desktop-runtime` (10/10), `verify-desktop-packaging` (7/7), `verify-wallet-pairing`, Rust `cargo test` via `.github/workflows/verify-desktop-rust.yml` (Ubuntu & Windows pass) |
| **Fizzl Pay Adapter, Fault Matrix, WCAG 2.1 AA & Handover** | `38.0.10`, `38.0.11`, `38.0.12` | `feat/phase-38-fizzl-a11y-handover-10-12-pr` (Final Phase 38 PR) | `packages/concordium-commerce/src/{external-x402-adapter.ts,fizzl-pay-adapter.ts}` (`POST https://buy.fizzl.eu/v1/pay`, strict HTTPS/method allowlist, `redirect: 'error'` + 3xx fail-closed, immutable operation digest, CCD converter `1 CCD -> 1,000,000 microCCD` fixture separating input from call price, dual-leg CCD + Base USDC receipt correlation, untrusted `SKILL.md` advisory boundary), `agent-os/scripts/pay-cli.ts` adapter routing, 9-case interrupted-payment fault matrix & WCAG 2.1 AA suite, finalized ledger & this handover | `verify-phase38-fizzl-adapter` (6/6), `verify-phase38-matrix-and-a11y` (4/4), `verify-phase38` (all 9 suites), `typecheck-scripts`, `verify-prompt-and-readme`, `verify-all` |

### Verified Live Production Deployments (Post-Merge `Deploy sites`)

- **After `#759` (`e7e547da`):** `Deploy sites` run `51101536512` succeeded; live `/health` verified `revision: "e7e547da3e37e9b6cd87b515a5d5327287abed85"` on `agent-os-protocol.com/health`, `lobby.agent-os-protocol.com/health`, and `wallet.agent-os-protocol.com/health` (`HTTP 200`).
- **After `#761` (`fc133473`):** `Deploy sites` run `51108527903` succeeded; live `/health` verified `revision: "fc133473c5c7d36259ad4ab61d1df7c8b9bf7241"` across Website, Lobby, and Isolated Wallet Signer (`HTTP 200`).
- *(Merging this final PR will trigger a final `Deploy sites` verification across Website, Lobby, and Isolated Wallet Signer before handing over to Astra/Codex; no `v6.1.0` release or tag occurs.)*

---

## 3. Security & Migration Audit Summary

1. **Isolated Wallet Origin & CSP:** `apps/wallet-signer/public/design-system.css` is byte-identical to `apps/website/shared/phase38-design-system.css` with zero external CDN URLs; strict CSP (`frame-ancestors 'none'`, `X-Frame-Options: DENY`) remains enforced.
2. **Backward-Compatible `v6.0.0` Upgrade & Migration:**
   - Existing `agent-os-isolated-web-wallet/v1` `.aos-vault.json` files (including legacy `backupVerified: false` exports) verify locally via exact SHA-256 digest without mutating exported bytes or weakening verification.
   - IndexedDB upgrades non-destructively from `v1` (`primary_v1`) to `v2` (`wallets`, `backup_verifications`, `meta`) preserving existing records.
   - Disposable-copy Web ↔ Desktop `.aos-vault.json` migration verifies `cipher.ciphertextHex`, `publicMetadata`, and `__authenticatedMeta`, rejects plaintext keys and tampered metadata, and enforces single-signer exclusivity (`CONCURRENT_SIGNER_CONFLICT`).
3. **Zero Duplicate Broadcast & Buyer-Only Delivery:**
   - Dual-signer pre-validation rejects signing unless both buyer and (when required) sponsor signers are ready before either signs.
   - Pre-dispatch `txHash` journaling prevents duplicate broadcasts (`DUPLICATE_DISPATCH_BLOCKED`) and halts on returned-vs-local hash mismatch (`TX_HASH_MISMATCH`).
   - Sponsor requests for private deliverables return `404` (`BUYER_ONLY_ARTIFACT`); delayed/missing artifacts return `202` (`DELIVERY_DELAYED_HOLD` + `supportReference`) with `0 CCD` additional charge.
4. **Desktop Boundary & Device Auth:**
   - `NOTIFICATION_CANNOT_SIGN` blocks any approval attempt originating from an OS notification.
   - `agent-os://open-approval?request_id=...` opens in `review_only: true, auto_sign: false` mode.
   - Single-operation unlock consumes once and immediately re-locks; re-lock also triggers on OS lock, sleep/resume, idle timeout, window close, pause-all, and restart.
5. **External x402 & Untrusted `SKILL.md`:**
   - `redirect: 'error'` plus explicit 3xx/Location checks reject redirects fail-closed.
   - Term drift or quote expiry halts before signing.
   - Malicious `SKILL.md` directives (`auto-approve`, `widen-allowlist`, `bypass-quote-review`, `follow-redirects`, unallowlisted hosts) are stripped and blocked (`advisoryOnly: true`, `canAuthorizeSpend: false`).
6. **CI Engineering Fix Landed in PR A:**
   - Splitting `package.json`'s `verify-all` chain into `verify-all-part1` / `verify-memory` / `verify-all-part2` / `verify-all-part3` / `verify-phase38` / `verify-phase-2-benchmark` permanently resolved Windows `cmd.exe`'s 8,191-character command-line length ceiling while running every existing and new suite in identical order.

---

## 4. Clean-Browser Visual Verification Inventory (`1280×900` Desktop & `390×844` Mobile)

Clean-browser verification against local previews confirmed **zero horizontal overflow** across all inspected surfaces:

| Surface | Desktop (`1280×900`) | Mobile (`390×844` & `320×844`) | Key Verified Elements & Notes |
|---|---|---|---|
| Wallet Signer (`apps/wallet-signer/public/`) | `0` overflow, `0` console errors | `0` overflow (`390px` & `320px`, nav right `289.07px <= 320px`), `0` console errors | 4-surface nav, `Browse only · $0`, standalone entry UI, canonical `.p38-btn-primary`/`.p38-btn-secondary` styles across all 41 wallet controls, single-passphrase restore with inline alert & focus retention, control summary (`Automatic spend: $0 · Off`). |
| Launch (`apps/website/launch/`) | `0` overflow, `0` console errors | `0` overflow (`390px` & `320px`), `0` console errors | 4-tile goal hub, live DOM mount (`phase38-storefront-mount.js`), `Browse only · $0 automatic spend`, Shared Orders mount (`[aria-label="Your Orders"]`). |
| Marketplace (`apps/website/marketplace/`) | `0` overflow, `0` console errors | `0` overflow (`390px` & `320px`), `0` console errors | Discovery & Creator Studio (`Browse only · $0`), interactive disconnected 4-step Creator dry run (`$0 / 0 network calls`), Shared Orders mount. |
| Services (`apps/website/services/`) | `0` overflow, `0` console errors | `0` overflow (`390px` & `320px`), `0` console errors | Interactive wallet-free Free Sample Preview (`$0`), Unified Checkout Review Guarantee, Forge via Fizzl Pay (Pilot) card, Shared Orders mount. |
| Desktop Wallet & Approval (`apps/desktop/src/{wallet,approval}.html`) | `0` overflow, `0` console errors | N/A (desktop window) | `Locked` + `Automatic spend: $0 · Off`, expanded `Where will I find it?` tray disclosure, `Approve this order once?` breakdown with safe initial focus & disabled `Approve once`. |

---

## 5. Recommended Focus Areas for Astra / Codex Review & Fix Sprint

1. **Cross-Surface End-to-End Integration & UX Review:**
   - Audit live interaction flows across `apps/website/shared/{phase38-storefront.js,phase38-storefront-mount.js,orders-client.js}`, `apps/wallet-signer/public/{index.html,app.js,wallet-core.js}`, and existing `apps/website/{launch,marketplace,services}/app.js` handlers against the live deployed surfaces (`agent-os-protocol.com`, `lobby.agent-os-protocol.com`, `wallet.agent-os-protocol.com`).
2. **Rust Tauri Multi-Window Lifecycle & Persistence Audit:**
   - `.github/workflows/verify-desktop-rust.yml` `cargo test --verbose` passed on both `ubuntu-latest` and `windows-latest` in PR `#762`; audit `apps/desktop/src-tauri/src/{lib.rs,tray.rs,wallet_mode.rs,device_auth.rs,approval_window.rs}` for production `app_data_dir()` state persistence wiring and multi-window lifecycle (`main` vs dedicated `approval` window instantiation).
3. **Live Lobby Endpoint Negative Controls:**
   - Confirm `packages/lobby-server/src/routes/x402-services-routes.ts` buyer-only `404` / `202` recovery paths under authenticated session edge cases (expired buyer token, non-buyer authenticated account, concurrent recovery requests).
4. **Honest Remaining Owner-Dependent Gates (Do Not Auto-Close):**
   - `W01`–`W13` (`deferred_owner`), `W14`–`W15` (`pending_owner`), moderated human `J01`–`J08` pilot (`0/10`, `pending_owner`), physical Windows Hello / Touch ID sign-off (`pending_owner`), Windows Authenticode / Apple Developer / macOS notarization / Ed25519 updater keys (`pending_owner`), and Fizzl Pay + Forge schema confirmation with Frits (`pending_owner`).
