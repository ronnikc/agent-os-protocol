<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 42 (`v6.5.0` Target) | Independent Review & Fix Sprint Handover (for Astra)

- **Prepared:** `2026-12-23`
- **Target Release:** `v6.5.0` (Phase 42 — Functional Parity & Final Review)
- **Candidate Code `main` SHA:** `d7e5535f9cbe8c20e0309ad478e5657702546456` (`d7e5535f`)
- **Package Version:** Frozen at **`6.4.0`** — NO version bump, tag, or release publish performed.
- **License & Permanent Principles:** `Apache-2.0`, Browse-Only `$0` default, BYO Models (zero shipped LLMs), zero Mainnet spend, zero OS-bypass advice, zero external partner outreach.
- **Draft PRs Preserved Untouched:** Draft PR `#647` (x402 delivery-recovery conformance) and Draft PR `#781` (Fizzl Testnet integration) remain completely untouched in draft. Mainnet Fizzl Pay remains strictly quote-only and draft recovery integration is not advertised as shipped.
- **Locked Planning Baselines Preserved:** `docs/phase-38/` (`6.1.0`), `docs/phase-39/` (`6.2.0`), `docs/phase-40/` (`6.3.0`), `docs/phase-41/` (`6.4.0`), and all locked sprint specs and CSVs (`capability-review.csv`, `cross-surface-journeys.csv`, `evidence-template.csv`) in `docs/phase-42/` remain untouched (`Check_Alignment.py` passes).

---

## 1. Delivered Phase 42 Implementation PRs (`42.0.0`–`42.0.9`)

| PR | Scope | Merged `main` SHA | CI Result |
|---|---|---|---|
| **PR 1 — `#787`** | Sprints `42.0.0`–`42.0.2` (Checkpoint 1): additive `docs/phase-42/reconciliation-report.md` (18 expanded roots + negative-control unmapped command test); wallet `A07` `deployAccountBusy` & `A08` `returnFundsBusy` + Available Balance / Maximum Debit (`amount + fee`) / Finality notice; Launch `A36` `$0` spending scope reset on agent rename; Marketplace `A19` `clearWorkspaceDraftForms()`, `A22` revoked packages non-installable, `A23` distinct Hide Listing (`?revokeArtifact=0`) vs Revoke Artifact (`?revokeArtifact=1`); Services `A28` confirmation + busy lock + paid-order preservation; Shared Orders `A31` `buildSanitizedOrderReceipt()` & `Export sanitized receipt`; `verify-phase42-reconciliation`, `verify-phase42-wallet-and-launch`, `verify-phase42-commerce-and-orders` | `0797b45b` | 7/7 green |
| **PR 2 — `#788`** | Sprints `42.0.3`–`42.0.4` (Checkpoint 2): Hosted Panel `B05` clears drafts & evicts stale session on 401/403, `B17` displays & binds `terms_digest` on approvals; Companion `B21` cancels `pollTimer` & `expiryTimer` on disconnect/expiry/401 and clears thread grants; Service Worker `B22` bumped to `agent-os-companion-v2` with strict public-asset-only `SHELL_ALLOWLIST`, bypass on `/api/`, `/x402/`, `/panel`, `/ws`, cross-origin & auth headers, plus `CLEAR_PRIVATE_STATE`; `verify-phase42-hosted-rbac-and-rooms`, `verify-phase42-hosted-collab-and-offline` | `a6ecb1ee` | 7/7 green |
| **PR 3 — `#789`** | Sprints `42.0.5`–`42.0.7` (Checkpoint 3): Desktop Workbench `C14` room-scoped attachment staging (`stageScopedAttachment`, `reconcileScopedAttachment`, `buildMessageScopeKey`, 512 KB cap, Audience Preview banner, automatic clear on room or lobby switch) in `workbench-state.ts` & `TeamsLobbyView.tsx`; `verify-phase42-desktop-workspace-and-learning`, `verify-phase42-services-and-contracts`, `verify-phase42-native-wallet-and-controls` | `be5be088` | 7/7 green |
| **PR 4 — `#790`** | Sprint `42.0.8` (Checkpoint 4 + Owner `6.5.0` Website Refresh): retaken all **20 unique dark-mode `6.x` Visual Tour PNGs** (`0` duplicate SHA-256 digests, `0` workstation paths) including new `panel-local-llm.png` & `panel-forge-training.png`; added prominent `#local-ai-forge` coverage (BYO Local LLMs: Ollama, LM Studio, Unsloth, `llama.cpp`, AMD ROCm/Vulkan, NVIDIA CUDA, Apple MLX, honest unified memory, 20-task tool-call harness, loopback SSRF guard, zero silent cloud fallback; Opt-In Forge Training: OFF by default, KB/Memory/Skills/Weights separation, `.forgeignore`, LoRA/QLoRA/DPO/ORPO/GRPO, blind A/B/C/D `EVAL_REGRESSION_BLOCKED`, instant rollback, Hybrid PQ provenance) across `/`, `/features/`, `/resources/` (`47` items), and `llms.txt`; refreshed `#workflows` & `#supported-apps` and removed stale metrics (`6 core tabs`, `120-role`, `120×120×22`); fixed 6 live Desktop Workbench API-contract bugs caught during visual audit (`TeamsLobbyView.tsx` `message_type: 'chat'`; `KnowledgeAndAppsViews.tsx` Living Memory POST `title`, GET `stats.memories`, `{ entry }` unwrap, KB v2 POST `sourcePath`, GET `hits`/`citation`); wired composite `verify-phase42` (all 9 scripts) into `verify-all` and `tsconfig.scripts.json` | `d7e5535f` | 7/7 green (Ubuntu `14m17s`, Windows `22m20s`, macOS `1m46s`, security audits green) |
| **PR 5 (this PR)** | Sprint `42.0.9` Pre-Review Handover: additive `docs/phase-42/candidate-evidence-116.csv` (all `104` capability IDs + `12` connected journeys = `116` rows), updated [Release Evidence Ledger](release-evidence-ledger.md), real Chromium verification log, and this handover document for Astra | Pending merge | Pending CI |

---

## 2. Live Desktop Workbench API-Contract Bugs Caught & Fixed (PR `#790`)

Visual pixel inspection of the newly captured screenshots surfaced 6 real Desktop Workbench client/server payload mismatches that were fixed and locked behind permanent regression guards in `agent-os/scripts/verify-phase42-connected-journeys.ts`:

1. **`TeamsLobbyView.tsx` (`C14`):** `POST /api/messages` previously sent `message_type: 'discussion'`, rejected by the server allowlist (`chat, status_update, handoff, coordination, system`) -> fixed to `message_type: 'chat'`.
2. **`KnowledgeAndAppsViews.tsx` (`C16`):** `POST /api/memory/v3/entries` omitted required `title` -> fixed to derive `title` from the first line (`<= 72` chars) alongside `content`.
3. **`KnowledgeAndAppsViews.tsx` (`C16`):** `GET /api/memory/v3/stats` read top-level `totalEntries` instead of nested `stats.memories` -> fixed to unwrap `stats?.memories`.
4. **`KnowledgeAndAppsViews.tsx` (`C16`):** `GET /api/memory/v3/search` read `entries`/`results` instead of `memories` and did not unwrap `{ entry, score }` wrappers -> fixed to unwrap `searchRes.memories` and `item.entry ?? item` (restoring both entry text and real `m.id` for Forget controls).
5. **`KnowledgeAndAppsViews.tsx` (`C15`):** `POST /api/kb/v2/ingest` omitted required `sourcePath` -> fixed to derive clean `kb/<slug>.md` `sourcePath` alongside `title` and `content`.
6. **`KnowledgeAndAppsViews.tsx` (`C15`):** `GET /api/kb/v2/query` read `results`/`snippet` instead of `hits`/`citation`/`content` -> fixed to unwrap `res.hits` and display `[title#chunk-n]` citations.

---

## 3. Real Chromium Verification Summary (`2026-12-23`, Candidate `d7e5535f`)

Verified in real Chromium across all three local origins (`http://127.0.0.1:4802`, `http://127.0.0.1:4730`, `http://127.0.0.1:4800`) with **zero console/CSP errors** and **`0px` horizontal overflow**:

- **Refreshed Public Website (`4802/` at `1440×900` & `320×844`):**
  - Hero renders `v6.4.0 Released`, `Browse only · $0`, `142 agents`, `142 skills`, `31 teams`; `0px` horizontal overflow (`1425.07px <= 1440px` desktop, `305.07px <= 320px` mobile; GitHub header link visible at `320px`).
  - `#local-ai-forge` renders both **Bring Your Own Local LLMs (Zero Shipped Weights)** and **Opt-In Local Training & Agent OS Forge (OFF by Default)** cleanly.
  - Visual Tour tabs `#tour-tab-local-llm` (`images/panel-local-llm.png`), `#tour-tab-forge-training` (`images/panel-forge-training.png`), `#tour-tab-messages` (`images/panel-messages.png`), and `#tour-tab-kb` (`images/panel-kb.png`) all switched and loaded (`HTTP 200`, full natural dimensions).
  - `#supported-apps` and `#workflows` display refreshed cards with zero stale strings (`6 core tabs`, `120-role`, `120×120×22`).
- **Features, Resources, Verify, Download & Wallet (`4802`):**
  - `/features/#showcase/local-llm` restored the `Local LLMs` tab from URL hash and loaded `/images/panel-local-llm.png`; clicking `Forge Training` loaded `/images/panel-forge-training.png`.
  - `/resources/` filtered `ollama` (`1 of 47`), `forge` (`2 of 47`), and `Clear` restored all `47 of 47` public resources.
  - `/verify/` passed offline WebCrypto Ed25519 verification (`VERIFIED_OFFLINE`) with zero console/CSP errors.
  - `/download/` displayed `v6.4.0` SHA-256 digests; `/wallet/` confirmed `0` secret/passphrase inputs.
- **Hosted Lobby & Modern Hosted Panel (`4730`):**
  - Public Lobby rendered `Browse only · $0`, `Guest · Read-only`, `← Home`, and `Presenter mode`.
  - `/panel/` and `/panel/?legacy=1` both served the modern Hosted Panel (`0` classic `tab-requests` elements) with a dismissible migration notice on `?legacy=1`.
- **Local Desktop Workbench (`4800` at `1440×900`):**
  - **Teams & Lobbies → Rooms & Messages:** `Attach` (`C14`) visible; posted `"Phase 42 Chromium test message"` (`POST HTTP 200`), rendered immediately in `#general` with zero error banners.
  - **Learning Studio → Memory & Knowledge Base:** saved `"Phase 42 Chromium memory check"` (`POST HTTP 200`), rendered full text immediately and incremented `Entries: 12 → 13`; ingested `"Chromium Check"` KB document (`3 → 4 documents`), queried `"Ollama"`, and rendered grounded `[Chromium Check#chunk-1]` citation with zero error banners.
  - **Settings → Device & Model Selection:** confirmed `Shared memory counted once · Zero silent cloud fallback` and `Shipped LLM: None (BYO model)`.

---

## 4. Honest Open Limitations & Separate Release Gates (Do Not Conflate)

The following gates remain honestly separated from automated CI and local Chromium runs in [`candidate-evidence-116.csv`](candidate-evidence-116.csv) and [`release-evidence-ledger.md`](release-evidence-ledger.md):

1. **Independent Review & Dedicated Fix Sprint (`42.0.9`):** Pending Astra's review of all 104 capability checks, `X01`–`X12`, changed code, defensive tests, and any consolidated fix PR.
2. **Moderated Human Usability & Physical Assistive Technology (`human_verified`):** First-time participant sessions (`>= 9/10` target for `J01`–`J08`) and physical NVDA / VoiceOver / TalkBack checks stay separate from DOM/headless checks.
3. **Physical Multi-OS Installer & Hardware Matrix (`installed_verified`):** Clean and upgraded physical installs on Windows (including Radeon 8060S 64 GB), macOS (Apple Silicon & Intel — still ad-hoc signed / unnotarized), and Linux (`AppImage` / `.deb`), plus physical tray/keychain/sidecar checks (`A32`, `C01`, `C02`, `C29`, `C30`, `X09`, `X10`).
4. **Live Partner & External Rail Gates (`Conditional` / `owner_gated`):** `A34` (Fizzl Pay / Forge external partner run) and `C24` (Mainnet PLL escrow `pll-ready-no-custom-contract`) remain visibly Conditional; Draft PRs `#647` and `#781` stay untouched in draft.
5. **Post-Deployment Live Revision Verification (`deployed_verified` — `B24`, `X06`, `X12`):** Re-verified after PR `#790` deployment on `agent-os-protocol.com`, `lobby.agent-os-protocol.com`, and `wallet.agent-os-protocol.com`, and must be repeated separately after Astra's consolidated fix PR merges and again after any authorized `v6.5.0` release.

---

## 5. Next Steps (Release Sequence Agreed with Ronni)

1. Neon merges PR 5 on green CI and verifies the live deployed website revision (`d7e5535f`) across `agent-os-protocol.com`, `lobby.agent-os-protocol.com`, and `wallet.agent-os-protocol.com`, then **STOPS** with `package.json` frozen at `6.4.0`.
2. Ronni instructs **Astra** to perform the independent Phase 42 review and consolidate any required fixes into a single review-and-fix PR.
3. After Astra's fix PR merges and `main` is verified green, Ronni separately authorizes Neon to bump versions, cut/tag **`v6.5.0`**, publish packages/installers/images, and verify post-release live hosts.
