<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 42 Sprint 42.0.0 | Shipped Product Reconciliation Report (`v6.4.0` Baseline -> `v6.5.0` Target)

[Phase overview](README.md) · [Execution Order](execution.md) · [Capability Register](capability-register.md) · [Release Evidence Ledger](release-evidence-ledger.md)

- **Reconciled Baseline Release:** `v6.4.0` (`96480f33a9509af28c41fc2ad1607a7b28012bf0`, post-release published checksums PR `#786` @ `36358bf512331273ff7ee6ed4bee3937416c0622`)
- **Frozen Package Version:** `6.4.0` (unchanged throughout Phase 42 implementation; version bump remains owner-gated after independent review)
- **Preserved Locked Plans:** `docs/phase-38/` (`6.1.0`), `docs/phase-39/` (`6.2.0`), `docs/phase-40/` (`6.3.0`), `docs/phase-41/` (`6.4.0`), and all planning specs/CSVs in `docs/phase-42/` verified untouched (`Check_Alignment.py` green)
- **Preserved External Drafts:** PR `#647` (`feat/x402-delivery-recovery-4774-conformance-vectors`, draft) and PR `#781` (`feat/fizzl-testnet-recovery`, draft) untouched; Mainnet Fizzl Pay remains quote-only
- **License:** Apache-2.0

---

## 1. Expanded Source Inventory (`v6.4.0` Shipped Tree vs `8f9e357f` Planning Reference)

| Root Path | Category | File Count (`v6.4.0` @ `36358bf5`) | Status / Reconciliation Notes |
|---|---|---:|---|
| `apps/wallet-signer/public/` | Original UI root | 7 | Shipped isolated Wallet Signer (`wallet.agent-os-protocol.com`, multi-wallet IDB atomic tx, custom OG visual, `A01`–`A08`) |
| `apps/website/launch/` | Original UI root | 3 | Shipped Personal Agent Launcher (`/launch/`, Browse-Only `$0` default, Spend Control, runner generator, `A09`–`A18`, `A36`) |
| `apps/website/marketplace/` | Original UI root | 2 | Shipped Marketplace (`/marketplace/`, workspaces, bounties, specialists, signed packages, moderation, `A19`–`A23`) |
| `apps/website/services/` | Original UI root | 2 | Shipped x402 Services & Seller Studio (`/services/`, free `$0` preview, multi-rail terms, Seller Studio, `A24`–`A28`) |
| `apps/website/shared/` | Original UI root | 13 | Shared site shell, wallet session, checkout review, orthogonal orders client (`A29`–`A31`), admin security inbox (`A35`) |
| `apps/lobby-web/` | Original UI root + relocated Hosted Panel | 19 | Shipped Swarm Lobby + standalone strict-CSP Hosted Panel (`apps/lobby-web/panel/`, `B01`–`B25`) |
| `apps/workbench-ui/src/` | Original UI root | 40 | Shipped unified 11-workspace Tauri/local Workbench UI (`C01`–`C43`) |
| `apps/desktop/src-tauri/src/` | Original native root | 10 | Shipped Tauri v2 desktop shell, tray/menu, OS keychain, sidecar, migration (`A32`, `C01`–`C02`, `C28`–`C31`) |
| `apps/desktop/src/` | **Expanded Phase 42 root** | 8 | Native desktop IPC bridge & startup shell helpers (`C01`–`C02`, `C29`–`C31`) |
| `apps/website/wallet-callback.html` | **Expanded Phase 42 root** | 1 | Standalone wallet callback & mobile return bridge (`A02`, `A11`) |
| `apps/auditor-portal/` | **Expanded Phase 42 root** | 5 | Offline/air-gapped WebCrypto audit bundle verifier (`apps/website/verify/` parity) |
| `apps/age-of-jarls-agent/` | **Expanded Phase 42 root** | 4 | Live game showcase agent package (`apps/website/apps/age-of-jarls/` companion) |
| `apps/website/apps/age-of-jarls/` | **Expanded Phase 42 root** | 3 | Public Age of Jarls showcase surface (covered in Phase 41 453-row website ledger) |
| `packages/lobby-server/src/` | **Expanded Phase 42 root** | 114 | Authoritative Lobby, RBAC, Watercooler, Marketplace, x402 Services, Spend Control, and moderation backend |
| `bin/agent-os.mjs` | **Expanded Phase 42 root** | 1 | Primary CLI entrypoint (routes, diagnostics, launcher, audit & MCP commands) |
| `agent-os/sub-agents/` | **Relocated from retired `agent-os-panel/`** | 477 | Canonical specialist roster (`agents-list.json`, `presets.json`, `315`-item catalog sources) |
| `packages/ui-assist-embed/` | **Relocated from retired `agent-os-panel/`** | 4 | Standalone `ui-assist-widget.js` embed package (`C42`) |
| `agent-os-panel/` | **Retired (`DEL-08`, PR `#782`)** | 0 (Absent) | Permanently deleted in `v6.4.0`; replaced by `apps/workbench-ui/` (Desktop) and `apps/lobby-web/panel/` (Hosted) |

---

## 2. Explicit Relocation & Retirement Decisions Reconciled

Every removal or path relocation between planning baseline `8f9e357f` and `v6.4.0` (`36358bf5`) maps to an explicit, verified architectural decision:

1. **`DEL-07` — `/panel/?legacy=1` Escape Link Retired (`v6.4.0`, PR `#782`):**
   - Bookmarked `/panel/?legacy=1` renders the modern strict-CSP Hosted Panel (`apps/lobby-web/panel/`) with a dismissible migration notice and zero legacy renderer activation.
2. **`DEL-08` — Classic `agent-os-panel/` Permanently Deleted (`v6.4.0`, PR `#782`):**
   - Classic monolith (`-20,935` lines) deleted; zero runtime or packaging references remain (`verify-phase41-zero-legacy` green).
   - Data and embed files preserved cleanly at `agent-os/sub-agents/{agents-list.json,presets.json}` and `packages/ui-assist-embed/ui-assist-widget.js`.
   - Every classic `agent-os-panel/tabs/*.js` capability (`B02`, `B11`, `B15`–`B17`, `C04`, `C07`–`C08`, `C10`–`C17`, `C33`–`C40`) maps directly to modern routes in `apps/lobby-web/panel/` (hosted) and `apps/workbench-ui/src/` (desktop).
3. **Retired Legacy Hosted Proof Pages (`v6.4.0`, PR `#782`):**
   - `/panel/x401-test.html` -> `301` redirect to `https://agent-os-protocol.com/trust/#proof-identity`
   - `/panel/x402-merchant.html` -> `301` redirect to `https://agent-os-protocol.com/services/`
   - `/panel/mainnet-proof.html` -> `301` redirect to `https://agent-os-protocol.com/trust/#proof-settlement`
4. **Offline Experience Labs Excluded From Shipping Bundles:**
   - Prototype HTML labs remain outside production bundles and are treated strictly as design/UX reference inputs, never product code or product-passing evidence.

---

## 3. Capability & Journey Ownership Crosswalk (`104` Capabilities + `12` Connected Journeys)

| Checkpoint | Sprints | IDs | Automated Verification Suite | Owner |
|---|---|---|---|---|
| **Reconciliation** | `42.0.0` | Baseline + `116` IDs + `7` extra roots | `npm run verify-phase42-reconciliation` | UX Lead & Release QA |
| **Checkpoint 1** | `42.0.1`–`42.0.2` | `A01`–`A31`, `A34`–`A36` (`34` checks, `14` Add a case) | `npm run verify-phase42-wallet-and-launch`, `npm run verify-phase42-commerce-and-orders` | Wallet, Launch, Commerce & Moderation Maintainers |
| **Checkpoint 2** | `42.0.3`–`42.0.4` | `B01`–`B25` (`25` checks, `12` Add a case) | `npm run verify-phase42-hosted-rbac-and-rooms`, `npm run verify-phase42-hosted-collab-and-offline` | Hosted Lobby & Panel Maintainers |
| **Checkpoint 3** | `42.0.5`–`42.0.7` | `A32`–`A33`, `C01`–`C43` (`45` checks, `4` Add a case) | `npm run verify-phase42-desktop-workspace-and-learning`, `npm run verify-phase42-services-and-contracts`, `npm run verify-phase42-native-wallet-and-controls` | Desktop, Learning, Services & Native Controls Maintainers |
| **Checkpoint 4** | `42.0.8` | `X01`–`X12` (`12` connected journeys) + Website Refresh | `npm run verify-phase42-connected-journeys` + `npm run verify-phase41` | Cross-Surface QA & Website Maintainers |
| **Pre-Review Handover** | `42.0.9` | Candidate evidence ledger (`116` IDs) + Chromium evidence | Independent review by Astra + separate owner release authorization | Release QA & Independent Reviewer |

---

## 4. Failure-Mode Comparator Proof

`agent-os/scripts/verify-phase42-reconciliation.ts` includes a permanent negative-control test: injecting a deliberately unmapped dynamic command (`action-unmapped-ghost-command`) into a disposable command-inventory fixture MUST fail reconciliation with `UNMAPPED_DYNAMIC_COMMAND`, proving the comparator detects real regressions instead of rubber-stamping moved files.
