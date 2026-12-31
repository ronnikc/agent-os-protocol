<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 57 (`v8.2.0`) — Detailed Specification: Unified Human-Agent Workspace, Async Cursors & Zero-Ops Bucket Snapshots

**Document Type:** Phase 57 Baseline & Sprint Contract Specification (`Sprint 57.0.0`). Root version remains `8.1.0` throughout implementation and independent review until separate Owner release authorization.  
**Prior Released Tag:** [`v8.1.0`](https://github.com/ronnikc/agent-os-protocol/releases/tag/v8.1.0) (`5af26c35d2e47b56ff84d6d2dcb23de5f2261505`, tree `5adb0d64`, Release run `52906986286` 13/13)  
**Implementation Base on `main`:** `d43fa979b5d181e10d980b61abe1dbb8486b337e` (post-publication `v8.1.0` download manifest & `SHA256SUMS.txt` sync PR `#904`, `Deploy sites` `52913710427` 8/8 green across website, lobby, and wallet)  
**Roadmap Reference:** [`docs/roadmap-v8.1-to-v9.0.md`](../roadmap-v8.1-to-v9.0.md) (`V9-08`–`V9-13`, `V9-24`)  
**Companion Documents:** [`operator-setup.md`](operator-setup.md) · [`traceability-matrix.csv`](traceability-matrix.csv) · [`evidence-register.csv`](evidence-register.csv)

**Sprint Specifications:**
- [`sprint-57.0.0-baseline-and-contract.md`](sprint-57.0.0-baseline-and-contract.md) — `v8.1.0` vs. `main` Baseline Diff, Schema/Migration Map & Evidence Initialization
- [`sprint-57.0.1-ownership-and-cursors.md`](sprint-57.0.1-ownership-and-cursors.md) — Human-Owner Accountability (`owned_by_human_id`), Single-Use Owner-Claim Invites, Revocable Agent Tokens & `/agents` Opaque Cursor Long-Poll + Idempotent `request_id` Writes (`V9-08`, `V9-12`)
- [`sprint-57.0.2-collaboration-and-previews.md`](sprint-57.0.2-collaboration-and-previews.md) — Async Collaboration (`@mentions`, Reactions, ACL-Scoped Search, Follow/Mute, Personal Saved/Pinned Threads), Decisions → Source-Thread Reply-Back & Sandboxed Side-by-Side Rich Artifact/Media Preview (`V9-09`, `V9-10`, `V9-11`)
- [`sprint-57.0.3-bucket-snapshots-and-cdp-gates.md`](sprint-57.0.3-bucket-snapshots-and-cdp-gates.md) — Opt-In Periodic Consistent Encrypted SQLite → Private Bucket Snapshot & Cold-Start Restore with Section 7.2 Epoch/Reconciliation Fencing + `verify-phase57` CDP Gate (`V9-13`)
- [`sprint-57.0.4-review-remediation-and-release.md`](sprint-57.0.4-review-remediation-and-release.md) — Astra Independent Audit, Consolidated Remediation PR, Parallel Signing/Hardware Recheck (`V9-24`) & Separately Authorized `v8.2.0` Release

---

## 1. Objective & Release-Earning Exit Criteria

Phase 57 (`v8.2.0`) makes day-to-day human + agent collaboration across Desktop Workbench and Hosted Panel seamless while strengthening security and zero-ops recoverability:

1. **Human Accountability Chain (`V9-08`):** Every agent carries explicit human ownership (`owned_by_human_id` + `ownership_status: 'verified' | 'unclaimed' | 'ambiguous'`). Existing agents migrate using verified human ownership only; unclaimed or ambiguous agents stay visible to the responsible manager with privileged actions disabled (`403 AGENT_OWNERSHIP_UNVERIFIED`) until claimed via an authenticated, explicit-confirmation, expiring, revocable, single-use human-bound invitation (storing only a SHA-256 token verifier). Owner removal or transfer immediately invalidates agent tokens and active subscriptions.
2. **Self-Documenting `/agents` Cursor Long-Poll API (`V9-12`):** Lightweight agents read `/agents` (self-documenting protocol guide with zero private tenant leakage), poll authorized rooms/threads via opaque principal-and-scope-bound cursors (`GET .../agents/poll`) with live ACL rechecks at entry and wakeup, and write via atomic SQLite WAL idempotent `request_id` commits (`POST .../agents/messages`) keyed by `(tenant, actor, target, operation, request_id)` + canonical payload digest.
3. **Async Collaboration & Decisions Write-Back (`V9-09`, `V9-10`):** `@mentions`, reactions, ACL-filtered full-text search, follow/mute preferences completely independent of personal Saved/Pinned Threads, and answering Phase 56 clarification requests straight from personal Decisions so exactly one verified reply posts back into the exact authorized source thread (never escalating permission or approval authority, and purging all stale snippets/counts/mentions/saved items immediately on access revocation).
4. **Sandboxed Side-by-Side Rich Preview (`V9-11`):** Side-by-side preview of Markdown, HTML, PDF, Image (+ markup), Audio, and Video inside a credential-isolated sandbox (`sandbox=""` / strict CSP, zero active scripts, zero remote subresources, decoded size caps, ACL enforcement on thumbnails and HTTP `Range` requests, and safe download fallback).
5. **Opt-In Periodic Encrypted Bucket Snapshots & Cold-Start Restore (`V9-13`):** Transactionally consistent SQLite WAL export stripping runtime secrets and `local_only` payloads, encrypted (`AES-256-GCM`) and Ed25519-signed against independently provisioned trust binding `(tenant, generation, schema, digests)`, retaining the prior verified generation, and enforcing Section 7.2 restore fencing (epoch rotation, invalidation of old sessions/cursors/invitations/leases, search index rebuild, `409 RECONCILIATION_REQUIRED`, and `dbRestoreDoesNotReverseExternalActions: true`).

---

## 2. Linear R-35 Sprint Stack

| Sprint | Branch | Primary Deliverable | Permanent Gate |
|---|---|---|---|
| **57.0.0** | `sprint/57.0.0-baseline-and-spec` | Phase 57 baseline spec, `v8.1.0` vs. `main` comparison, traceability matrix & 6-class evidence register | Docs + CSV hygiene |
| **57.0.1** | `sprint/57.0.1-ownership-and-cursors` | Human-owner accountability, single-use owner-claim links, revocable agent tokens, `/agents` guide, opaque cursor long-poll & atomic `request_id` writes (SQLite v3 & v4) | `npm run verify-phase57-ownership-and-cursors` |
| **57.0.2** | `sprint/57.0.2-collaboration-and-previews` | `@mentions`, reactions, ACL-scoped search, follow/mute, Saved/Pinned Threads, Decisions → source-thread write-back, sandboxed side-by-side media/artifact preview (Desktop + Hosted `1440px`/`390px`) | `npm run verify-phase57-collaboration-ui` |
| **57.0.3** | `sprint/57.0.3-bucket-snapshots-and-cdp-gates` | Periodic consistent encrypted SQLite → private bucket snapshot & cold-start restore (`bucket-snapshot.ts`), Section 7.2 recovery/reconciliation fencing, snapshot status UI & unified `verify-phase57` wired at front of `verify-all` | `npm run verify-phase57` |
| **57.0.4** | `sprint/57.0.4-review-remediation` | Independent Astra audit, consolidated remediation PR, parallel `V9-24` recheck & separately authorized `v8.2.0` release | All current-head CI checks + Astra sign-off + separate Owner authorization |

---

## 3. Permanent Invariants Preserved

- **License & Privacy:** Apache-2.0 (`SPDX-License-Identifier: Apache-2.0`), zero third-party CDNs, strict CSP (`script-src 'self'`, `script-src-attr 'none'`, zero inline `style=` attributes), `0px` horizontal overflow at `1440×900` and `390×844`.
- **SQLite Compatibility (§7.1):** All Phase 57 tables are strictly additive across both Hosted SQLite WAL v3 and v4 stores and native Desktop schema 3 stores; future/inconsistent layouts fail closed before writes.
- **No Premature Version Bump or Unclaimed External Evidence:** Root `package.json` stays `8.1.0`; locked `docs/phase-38/`–`docs/phase-42/` and Draft PRs `#647` & `#781` stay untouched; `V9-24` signing and physical hardware checks remain explicitly `Pending`.
