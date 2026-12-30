<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `56.0.4` — Independent Astra Audit, Consolidated Remediation & Separately Authorized `v8.1.0` Release

**Phase:** 56 (`v8.1.0`)  
**Branch:** `sprint/56.0.4-review-remediation` (remediation PR), followed by separately authorized `release/v8.1.0`  
**Traceability:** `E56-05`, `E56-06`, `V9-24`

---

## 1. Purpose

Subject the complete Phase 56 implementation (`56.0.1`–`56.0.3`) to independent adversarial review by Astra, resolve every finding in one consolidated remediation PR with permanent failing-first regressions, reconcile parallel signing and hardware status honestly, and execute the `v8.1.0` release ONLY after separate explicit Owner authorization.

---

## 2. Independent Audit & Consolidated Remediation Checklist

1. **Freeze Version Until Authorized:** Keep the root release version at `8.0.0` and preserve the existing independent workspace and SDK version conventions during Sprints `56.0.1`–`56.0.3` and during Astra's audit/remediation pass.
2. **Pre-Audit Verification Pack for Astra:** Deliver exact commit SHA, PR links, `npm run verify-phase56` + full `npm run verify-all` logs, Chrome CDP `1440×900` & `390×844` DOM/CSP/overflow reports for Desktop and Hosted, and honestly populated `docs/phase-56/evidence-register.csv`.
3. **Adversarial Remediation Scope:** For every finding Astra identifies (ACL edge cases, stale-stream race conditions, SVG/keyboard/CSP regressions, `Mark seen` vs. approval boundary flaws, quota freshness drift), add permanent failing-first regressions to `verify-phase56-*.ts`, fix root causes in one consolidated remediation PR, and return the revised head with green CI for Astra re-verification.
4. **Parallel Signing & Hardware Track Recheck (`V9-24`):**
   - Record current factual status of Windows Authenticode publisher certificate (SignPath Foundation declined; no reapplication pending), Apple Developer Program notarization, Tauri updater signing, MSIX, and physical AMD Ryzen AI Max+ 392 / Radeon 8060S (`O1`–`O8`) checks in `docs/phase-56/evidence-register.csv` without fabricating active signing or live hardware passes.
   - Keep Draft PRs `#647` and `#781` completely untouched.

---

## 3. Separately Authorized `v8.1.0` Release Procedure (Hold Until Owner Approves)

Only after Astra clears the final reviewed head, any required fixes have merged and the Owner explicitly authorizes the release:
1. Follow [RELEASING.md](../../RELEASING.md). Prepare a separate release PR with versioned manifests, lockfiles, release notes, public metadata and `apps/website/news/v8.1.0.html`. Verify the actual SDK mapping. A root tag does not publish nested Go modules.
2. Require all applicable checks at the release PR head, including every verification and security job and any path-specific checks. Record names, run links, SHA and results. Ignore old green heads. A fixed job count cannot establish readiness. Confirm the merge commit contains only the reviewed delta and the required release evidence before tagging it.
3. Monitor `publish-sdk.yml` through `verify-publication`. Verify actual npm, PyPI, crates.io, container images, release assets, installer checksums and applicable signing evidence. Preserve unsigned-channel disclosures and keep unprovisioned update paths closed.
4. After publication, follow the separate website handoff in the release guide. Pin the real `SHA256SUMS.txt`, download manifest, download and quickstart pages in a follow-up PR. Run `npm run verify-phase41-downloads-and-news` and verify the six installers. A failed handoff keeps distribution verification open.
5. Check deployed revisions and browser/CSP behavior on the website, lobby and wallet against each deployment run. Distinguish the tag SHA from a later manifest or deploy SHA. Record actual run links and evidence in the register before Phase 57. Never assert three matching tag SHAs when deployment history differs.

## 4. Audit acceptance

| Agent assignment | Responsibility |
|---|---|
| Astra | Independently review the final implementation, regressions and evidence. |
| Accessibility Specialist (lead) | Recheck the operator’s critical journey on both clients after fixes. |

### C.1 API Contract Trace

N/A for release paperwork. For a fix, rerun the affected [projection](sprint-56.0.1-process-flow-projection-and-acl.md) and [action contracts](sprint-56.0.3-live-stream-actions-and-cdp-gates.md), including direct calls, persistence and denial paths.

### C.2 Form Completeness Gate

Review the clarification and approval forms against the exact server requirements. No new release form.

### B5/B6/B7 Accessibility and cross-cutting acceptance

Repeat keyboard traversal, reduced motion, status announcements and focus recovery. Check button loading states and error parsing on malformed, denied and uncertain responses. Pagination unwrap R-23 is N/A for the single-snapshot flow. Preserve the original acceptance cases when adding regressions.

### Out of Scope

| Item | Classification | Action |
|---|---|---|
| Unprovisioned signing or hardware claims | External evidence | Carry `V9-24` forward with actual status. |
| New collaboration features | Scheduled | `57.0.0` scopes the next phase after handoff. |
