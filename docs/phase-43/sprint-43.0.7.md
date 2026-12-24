<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `43.0.7` — Astra Independent Review, Remediation PR & Separately Authorized `v6.6.0` Release

**Release:** `v6.6.0` (Phase 43)  
**Traceability:** All Phase 43 items (`T01`–`T05`, `E43-00`–`E43-07`)

---

## 1. Mandatory Pre-Release Sequence

1. **Candidate Handover to Astra (Version Frozen at `6.5.0`):**
   - After Sprints `43.0.1`–`43.0.6` merge cleanly onto `main` with all CI checks green, prepare a complete handover containing:
     - Exact candidate `main` commit SHA and merged PR list.
     - Full CI run links (`verify (ubuntu-latest)`, `verify (windows-latest)`, `macos-port-check`, security audits, Go/Rust/Python SDK suites).
     - Complete [`evidence-register.csv`](evidence-register.csv) with separated `[CI-FIXTURE]`, `[CANDIDATE-BROWSER]`, and `[NATIVE-CANDIDATE]` entries + exact `25,000+` and `5,000`-event `p50`/`p95` measurements.
     - Explicit list of known limitations, carry-forward items, and unexecuted `[OWNER-POST-V7]` checks.
2. **Independent Review & Consolidated Fix Sprint:**
   - **Astra** independently audits the candidate commit across security, 6-role RBAC, thread isolation, state/Git boundaries, CSP, desktop parity, and UX quality.
   - All confirmed findings are consolidated into **one dedicated remediation PR** with permanent failing-first regression tests.
   - Verify exact-head full CI green after the remediation PR merges.
3. **Deployment & Staging Boundary Check (Before Cut):**
   - Confirm exact automatic deployment triggers in `.github/workflows/deploy.yml` (website, lobby backend, isolated wallet signer) and verify no unintended production deploy occurs before Owner authorization.
4. **Separately Authorized `v6.6.0` Release Cut:**
   - **HOLD** `package.json` version bump (`6.5.0 → 6.6.0`), `CHANGELOG.md` release entry, git tag `v6.6.0`, GitHub Release publication, and production rollout until **explicit separate Owner authorization**.
   - Once authorized and deployed, execute **`[DEPLOYED-PROBE]`** directly in real Chromium against live `https://lobby.agent-os-protocol.com/` and `https://lobby.agent-os-protocol.com/panel/` confirming exact deployed revisions, fast bounded loads, scrolling, 6-role auth, Threads, Plan & Sprints, Files & Code, and Memory & KB with zero console or CSP errors.
   - Record post-deploy evidence in [`evidence-register.csv`](evidence-register.csv) before beginning Phase 44 (`v6.7.0`).
