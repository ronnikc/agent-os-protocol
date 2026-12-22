<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 42 | Acceptance Criteria & Cross-Product Testing Matrix (`v6.5.0`)

[Phase overview](README.md) · [Execution Order](execution.md) · [Capability Register (`104` checks)](capability-register.md) · [Permissions & Recovery](permissions-and-recovery.md) · [Cross-Surface Journeys CSV](cross-surface-journeys.csv) · [Release Evidence Ledger](release-evidence-ledger.md)

## 1. Non-Negotiable Acceptance Principles

1. **No unexplained disappearance:** Every supported workflow in the 104-item register (and any newly discovered workflow from `42.0.0`) must be closed as `Preserved`, `Replaced`, `Retired` (with explicit decision reference + passing retirement check), or `Conditional` (with proof that unavailable paths stay closed).
2. **Never infer success from a toast or prototype:** Exercise both a successful action and at least one realistic denial or interruption per row, verifying authoritative post-resume/post-restart state. Lab runs (`3,852` prototype checks in `Review_Validation.txt`) verify prototype behavior only and never substitute for candidate build, installed, deployed, or human evidence.
3. **Never promote simulated checks to live evidence:** Simulated settlement, identity, delivery, or acceptance checks stay strictly labeled `simulated` / `ci_verified` and are never reported as `deployed_verified`, `installed_verified`, or live partner acceptance.
4. **Independent review + dedicated fix sprint required:** No candidate can be recommended for `6.5.0` release until `42.0.9` completes independent review, resolves all confirmed blockers in the supported modern interface with regression tests, and verifies exact-head CI.

---

## 2. The 30 Additional Acceptance Cases ("Add a Case" Priority Matrix)

These 30 rows (`14` in `6.1.0`, `12` in `6.2.0`, `4` in `6.3.0`) are included within the 104 capability checks and represent the highest-priority targeted tests added by the `6.5.0` lab-vs-source parity review:

| ID | Scope | Sprint | Priority | Destination | Targeted Acceptance Case |
|---|---|---|---|---|---|
| `A07` | `6.1.0` | `42.0.1` | Critical | Wallet / Add account | Keep existing-account import distinct from new-account deployment; resume after cancelled provider callback; pending deployment cannot appear funded or ready. |
| `A08` | `6.1.0` | `42.0.1` | Critical | Wallet / Return funds | Show pinned owner, available balance, amount, fee, maximum debit, and finality; cancel safely; reconcile uncertain status before offering another attempt. |
| `A12` | `6.1.0` | `42.0.1` | Standard | Launch / Wallet connections | Test a second EVM account, Base, Solana, and passkey session independently; show only supported connection and payment options for the selected account. |
| `A13` | `6.1.0` | `42.0.1` | Critical | Launch / Funding source | Distinguish wallet-held funds from hosted balance; rehearse deposit, scan, withdrawal, and dedicated funding with fixtures; preserve pending records when switching sources. |
| `A18` | `6.1.0` | `42.0.1` | Standard | Launch / Run and schedule | Filter by budget and network; add/remove cart item, inspect service brief, and schedule/cancel sample task; never turn a search or timer into spending authority. |
| `A19` | `6.1.0` | `42.0.2` | Critical | Marketplace / Workspaces | Create and select public and private workspaces; distinguish wallet-only access vs authorized workspace session; switching rooms clears drafts without publishing. |
| `A21` | `6.1.0` | `42.0.2` | Standard | Marketplace / Specialists | Search by skill and runtime, load a Launch agent, review identity/samples/availability; save once and verify right workspace and visible profile. |
| `A23` | `6.1.0` | `42.0.2` | Critical | Marketplace / Moderation | Use authorized moderator fixture; distinguish hiding a listing from revoking the artifact; confirm scope, cancellation, and audit evidence; visitors see no moderation action. |
| `A25` | `6.1.0` | `42.0.2` | Standard | Services / Seller Studio | Clone a template or start blank; bind user-trained agent, job, and tested revision; editing requires review before publication; leave original listing intact. |
| `A26` | `6.1.0` | `42.0.2` | Critical | Services / Seller workspace | Create scoped Lobby, inspect provider status, test provider/key/model/MCP tool binding with simulator values; public views reveal zero provider secrets. |
| `A27` | `6.1.0` | `42.0.2` | Critical | Services / Terms | Review CCD, Ethereum, BNB, Base, and Solana options independently; validate enabled payees, units, assets, and policy conditions; explain eligibility before checkout. |
| `A28` | `6.1.0` | `42.0.2` | Critical | Services / Manage offers | Distinguish editing, pausing, unlisting, deleting, and admin quarantine; require correct scope, cancellation, and confirmation; retain buyer access to already-paid orders. |
| `A31` | `6.1.0` | `42.0.2` | Critical | Orders / History | Export sanitized receipt; distinguish support request from confirmed credit; reopen same case without duplicate claim; keep completed delivery separate from settlement. |
| `A35` | `6.1.0` | `42.0.2` | Critical | Marketplace & Services / Security inbox | Review affected items, acknowledge, investigate, set preservation hold, and resolve sample case; case resolution must not lift publisher suspension; permitted role only. |
| `B04` | `6.2.0` | `42.0.3` | Critical | Lobby / My rooms | Create private test room with admission rule; confirm visibility, allowed accounts, private discovery, and expired invite; public visitor sees zero private names. |
| `B05` | `6.2.0` | `42.0.3` | Critical | Lobby / Sign in | Use wallet and passkey fixtures; revoke membership while management page is open; clear private data and stop in-flight privileged actions before re-entry. |
| `B08` | `6.2.0` | `42.0.3` | Critical | Panel / Connections | Choose provider and allowed agents, show masked state, revoke and refresh; hidden administrator fields stay out of visitor, member, and presenter responses. |
| `B10` | `6.2.0` | `42.0.3` | Critical | Panel / GitHub | Choose installation, repository, and branch; reconnect after revocation, discard stale selection, and confirm source revision before launch. |
| `B12` | `6.2.0` | `42.0.3` | Critical | Lobby / Management | Compare reversible quarantine with irreversible deletion; show affected room, authority, and consequences; test dismissal, lack of permission, restoration, and audit history. |
| `B13` | `6.2.0` | `42.0.3` | Critical | Panel / Linked accounts | Identify scoped agent, chain, and active lock; refresh after account change or expiry; visible balance or connected account does not authorize payment. |
| `B14` | `6.2.0` | `42.0.3` | Standard | Lobby / Agent details | Inspect agent card, owner, network, and registry status; keep hosted issuance, pending mint, and finalized registration distinct; hide private identifiers in presentation. |
| `B18` | `6.2.0` | `42.0.4` | Standard | Lobby / Marketplace | Enter from a specific room, filter provider list, open a service, and return preserving scope; keep guest discovery separate from publishing a specialist profile. |
| `B19` | `6.2.0` | `42.0.4` | Critical | Marketplace / Active bids | Save listing, inspect bid, withdraw or accept matching revision and terms digest; reject stale terms, preserve pagination, and verify exactly one hire record. |
| `B20` | `6.2.0` | `42.0.4` | Critical | Marketplace / History | Retain attributable history without reactivating old preview form; historical reference or off-chain preview signature is never a new payment or escrow receipt. |
| `B21` | `6.2.0` | `42.0.4` | Critical | Companion / Pending decisions | Show device scope and pending terms with expiry; paired inspection session cannot sign; disconnect clears private data and stops refresh; hand off to authorized client. |
| `B22` | `6.2.0` | `42.0.4` | Critical | Companion / Offline | Start offline, reopen after software update, and change accounts; cache public shell assets only; never replay private screen, queued signature, or stale membership. |
| `C14` | `6.3.0` | `42.0.5` | Standard | Teams / Messages | Stage a file, preview audience, cancel or complete, and restore after interruption; switching organizations cannot carry a staged attachment forward. |
| `C21` | `6.3.0` | `42.0.6` | Critical | Approvals / Recurring work | Prepare paused delegation, review limits, activate deliberately; route exception to inbox; reject duplicate occurrences and stop future runs after revocation (surviving restart). |
| `C24` | `6.3.0` | `42.0.6` | Critical | Marketplace / Contracts | Bind commitment and hire to correct parties, job, and terms; distinguish draft, approved, and supported funding states; keep unavailable settlement paths closed. |
| `C25` | `6.3.0` | `42.0.6` | Critical | Marketplace / Cases | Require real evidence references; preserve case state through dispute, resolution, and recovery; unavailable result stays pending; zero fabricated evidence or settlement success. |

---

## 3. Twelve Cross-Product Journeys (`X01`–`X12`, Sprint `42.0.8`)

All 12 connected journeys cover all 104 capability IDs by reference (see [`cross-surface-journeys.csv`](cross-surface-journeys.csv)):

| ID | Journey | Earlier Acceptance | Related Review IDs | Route | Interruption / Denial Exercised | Observable Evidence |
|---|---|---|---|---|---|---|
| `X01` | Discover and try a service | `J01` · Phase 41 | `A19 A21 A24 B18` | Website -> roster -> Services -> free preview -> return | Unsupported rail & disconnected provider; zero credential prompts for preview | First-step observation, visible example status, zero writes, preserved filters |
| `X02` | Open the wallet directly | `J02`–`J04` | `A01 A02 A03 A04 A05 A06 A07 A09 A10 A11` | Wallet -> Launch -> Wallet -> Launch | Cancel handoff, wrong passphrase, same vs different replacement, stale tab, unverified backup | One ordinary unlock prompt, restored public identity, unchanged vault on failure |
| `X03` | Understand spending and return funds | `J05` · `D09` | `A08 A12 A13 A14 A15 A27 A32 A33 C28 C30` | Launch -> funding -> signer -> history | Change recipient/network before approval; lost reply after dispatch; block retry before lookup | Zero debit on declines, one original lookup, masked source, owner destination, updated status |
| `X04` | Recover one order | `J06` | `A18 A24 A28 A29 A30 A31 A34 A35 B17` | Services -> Orders -> delivery -> support | Double-tap order, close tab on reply loss, sponsor/other-buyer attempt, unavailable artifact, listing removed | Original order, 1 charge/1 execution in fixture, distinct support vs refund, denial trace |
| `X05` | Create an original service | `J07` · `D04`–`D08` | `A10 A20 A21 A25 A26 A27 C07 C18 C19 C20 C22 C23 C26 C43` | Desktop -> Learning Studio -> My Services -> Marketplace -> second device | Edit revision after passing trial (retest required), revoke access, roll back effective revision | Agent/job/test/revision binding, 2-device denial, earlier order continuity |
| `X06` | Demonstrate a live public room | Phase 39 · Phase 41 | `B01 B02 B03 B06 B15 B16 B22 B23 B24 B25 C39` | Website -> public Lobby -> `/panel` -> task -> Presenter Mode -> exit | Delay roster, switch rooms, expire session, Escape; zero private first frame or restricted exit | URL & asset trace, timing (`< 60s` walkthrough), masked role-safe recording, separate deployed probe |
| `X07` | Change roles safely | Phase 39 | `B04 B05 B06 B07 B08 B09 B10 B11 B12 B13 B14 B17` | Lobby -> private invite -> Panel -> manage -> leave | Expire membership with form + delayed response open; reject stale write; zero private names for visitor | Server authorization results, zero private data in public payloads, refreshed scope, cancellation outcome |
| `X08` | Hire against the intended terms | Phase 39 · `D08` | `A19 A20 A21 A22 A23 B18 B19 B20 C24 C25 C27` | Marketplace -> listing -> bid -> commitment -> evidence | Change terms before acceptance, hide listing vs revoke artifact separately, keep unsupported settlement closed | Terms revision, successful withdrawal, denial of stale hire, dispute evidence or documented read-only limit |
| `X09` | Install, migrate and restore | `D01`–`D06` · `D10` · `D12`–`D14` | `C01 C02 C03 C04 C05 C06 C08 C09 C10 C11 C12 C13 C14 C15 C16 C17 C18` | Website -> installer -> desktop -> work -> recovery | Interrupt migration and restart offline; zero duplicate runtime/work, broadened grants, silent training, or stale attachment | Installer & OS details, before/after record comparisons, rollback, separate physical hardware results |
| `X10` | Control active work | `J08` · `D09`–`D11` | `A32 A33 B21 C21 C29 C30 C31 C34 C35 C36 C37 C38 C39 C42` | Tray -> Approvals -> controller -> companion -> relaunch | Deny OS store & microphone, reconnect revoked device, open expired approval link, relaunch | Native menu state per OS, operation counts, persistent revocation, redacted diagnostics, a11y alternatives |
| `X11` | Recover a developer workflow | `D12`–`D14` · Phase 41 | `A16 A17 A36 C03 C32 C33 C34 C38 C40 C41` | Website -> GitHub -> CLI -> desktop -> workspace -> recovery | Change revision, lose publication reply (block duplicate push), cancel gateway update, stale bookmarks without old bundles | Working prerequisites, isolated CLI transcript, restored config, existing publication, 6 native destinations |
| `X12` | Verify the public product and retirement | Phase 41 · `D14` | `A09 B01 B02 B23 C03 C40 C41` | Website -> product pages -> resources -> hosted & installed clients | Deleted paths, legacy query parameters (`?legacy=1`), stale caches, public deep links | Source-to-route & destination-to-source report (453 rows), retired asset manifest, metadata/link/a11y/visual review |

---

## 4. Inherited & Separated Acceptance Suites (Preserved Without Modification)

Phase 42 reuses earlier acceptance suites without rewriting or collapsing their distinct evidence boundaries:

| Suite | Origin Phase | Preserved Thresholds & Separation Rules |
|---|---|---|
| `J01`–`J08` | Phase 38 (`6.1.0`) | Moderated `>= 9/10` unaided completion of each applicable web journey, with first-step discovery measured separately, single passphrase field on ordinary unlock, zero lost vaults or duplicate charges in controlled tests. Automated tests never substitute for moderated human pass rates. |
| Phase 39 Hosted Goals | Phase 39 (`6.2.0`) | Cold first meaningful content `<= 2.5s` at p75 on meeting laptop, `< 10s` stall recovery, `< 60s` meeting demonstration, accurate room vs global counts, all 6 server-enforced roles, and separate post-deployment read-only probe (`B24`). |
| `D01`–`D14` | Phase 40 (`6.3.0`) | Clean & upgraded Windows/macOS/Linux installs, measured installed evidence (never browser simulation), user-supplied models, opt-in learning, and separate dated hardware runs — explicitly including the owner's **Windows Radeon 8060S with 64 GB** when tested. |
| `W01`–`W15` & `W64-01`–`W64-20` | Owner Hardware & Phase 41 (`6.4.0`) | Keep `W01`–`W15` thresholds and owner hardware evidence strictly separate from `D01`–`D14` and CI runs. Reconcile all 453 entries of [`docs/phase-41/website-coverage-ledger.csv`](../phase-41/website-coverage-ledger.csv) in `X12`. Preserve the stronger standard if any later plan raises a target. |

---

See [release handoffs](release-handoffs.md) for the website journey mapping, connected acceptance cases and separate pre-merge, candidate and deployment evidence.

## 5. Responsive, Accessibility & Degraded-State Matrix

Every changed or verified surface in `42.0.1`–`42.0.9` must be checked across:
- **Web CSS widths:** `320`, `390`, `768`, `1366`, and `1440` CSS pixels (zero horizontal overflow; GitHub & primary action reachable at `320px`; `>= 44×44px` touch targets; `>= 52px` desktop / `>= 48px` mobile main action buttons per root [`DESIGN.md`](../../DESIGN.md)).
- **Native desktop:** Supported Windows, macOS, and Linux minimum window sizes (`960×640` minimum) and OS display scaling.
- **Accessibility (`WCAG 2.1 AA`):**
  - Full keyboard-only operation, visible focus ring (`3px solid #83d4ff`, `4px` offset in dark mode), modal focus containment, `Escape`, and focus restoration.
  - Actual human screen-reader verification (NVDA on Windows, VoiceOver on macOS) recorded separately from automated axe/DOM checks.
  - Clear plain-language copy, `200%` browser zoom without overlapping or clipped actions, `prefers-reduced-motion` respect, and Dark / Light / System theme parity where theme selection exists.
- **Degraded & recovery states:** Slow network, offline, expired session/quote, aborted write, interrupted checkout/migration/publication, and restored post-restart state.

---

## 6. Legacy Retirement Verification (`6.3.0` & `6.4.0` Schedule Preserved)

Phase 42 **does not alter** the locked legacy retirement schedule:
- **Desktop legacy retirement** remains in `6.3.0` (Phase 40, `DEL-01`–`DEL-06`).
- **Final cross-surface retirement** remains in `6.4.0` (Phase 41, `DEL-07`–`DEL-08`).

During `42.0.7` and `42.0.8` (`C40`, `C41`, `X11`, `X12`), verify with classic files absent:
1. Installed desktop packages contain zero classic UI assets and default startup never mounts classic Panel.
2. Hosted responses, bookmarks, service-worker caches, and old legacy query switches (`?legacy=1`) never load a legacy renderer.
3. Prior bookmarks resolve safely into their supported modern successor or clear retirement notice.
4. Zero old runtimes, legacy-only actions, or new compatibility switches ship in `6.5.0`.
