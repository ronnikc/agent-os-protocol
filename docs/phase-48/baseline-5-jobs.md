<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `48.0.0` — Released `v7.0.0` Baseline, Hardware Environment & 5-Job KPI Ledger

**Phase:** 48 (`v7.1.0`)  
**Evidence Policy:** Strict 6-class separation (`[CI-FIXTURE]`, `[CANDIDATE-BROWSER]`, `[NATIVE-CANDIDATE]`, `[AUTH-PROVIDER-LIVE]`, `[DEPLOYED-PROBE]`, `[OWNER-HARDWARE]`). Unrun checks remain explicitly `Pending` — zero fabricated measurements and zero synthetic-as-real substitution.  
**Released Baseline Pin:** [`v7.0.0`](https://github.com/ronnikc/agent-os-protocol/releases/tag/v7.0.0) (`9dfbf59d844d7e1e592c14c41830b109868e214f`) + post-release website updates through `2a0fb99f0e101587e69901422a79ecd35127b476` (`#832`) + roadmap specifications through `2abaa5252a63c69da644fa76fe4e7e24b2369a99` (`#834`).

---

## 1. Observed Local Host & Toolchain Baseline (`2026-12-27`, Physical AMD Windows Laptop)

Captured directly from the target Owner machine prior to any Phase 48 product code changes:

| Dimension | Observed Value | Notes |
|---|---|---|
| **Operating System** | Microsoft Windows 11 Home Single Language, Version `10.0.26300` (Build `26300`) | Native Windows 11 host |
| **Processor** | `AMD RYZEN AI MAX+ 392 w/ Radeon 8060S` (12 physical cores / 24 logical processors) | Unified APU platform |
| **Unified System Memory** | `64 GB` total installed physical RAM (`Win32_PhysicalMemory`); `~31.65 GiB` (`33,185,604 KB`) OS-visible (`Win32_OperatingSystem`) | Shared memory counted once — never double-counted as separate VRAM + system RAM |
| **GPU & Driver** | `AMD Radeon(TM) 8060S Graphics`, Driver `32.0.22032.16001` (`2026-05-11`) | Integrated RDNA 3.5 graphics |
| **Local ROCm PyTorch Runtime** | `torch 2.11.0+rocm7.14.0`, `torch.cuda.is_available() == True`, device `AMD Radeon(TM) 8060S Graphics` | Presence of ROCm PyTorch does **not** by itself qualify GPU training (`O6d`); real training run remains `Pending` until executed |
| **Node.js / npm / Git** | Node `v26.15.0`, npm `11.21.3`, Git `2.56.1.windows.2` | `npm ci`, `npx tsc -b`, `npm run typecheck-scripts`, `npm run build-workbench-ui`, and `npm run verify-phase47` all pass (`0` failures) |
| **Browser Engines** | Chrome, Edge, and Playwright Chromium cache present | Used for `[CANDIDATE-BROWSER]` verification |
| **Other Local CLIs on PATH** | `python` (`C:\Python315\python.exe`), `gh` (authenticated); `rustc`, `cargo`, `go`, `docker`, `ollama`, `claude`, `codex` not present on default PATH | Recorded honestly; missing CLIs remain unexecuted locally |
| **Pre-existing Installed Desktop Profile** | None detected in `%USERPROFILE%\.agent-os`, `%APPDATA%\com.agent-os-protocol.desktop`, or `%LOCALAPPDATA%\com.agent-os-protocol.desktop` | `O1` physical `v7.0.0` installer execution remains `Pending` |

---

## 2. Released `v7.0.0` Distribution Asset Checksums (`SHA256SUMS.txt`)

Pinned against [`docs/phase-43/evidence/v7.0.0-SHA256SUMS.txt`](../phase-43/evidence/v7.0.0-SHA256SUMS.txt) and verified present on GitHub Release `v7.0.0` (published `2026-12-26T20:10:28Z`, 20 release assets including SDK tarballs, crate, SBOM, package manifests, `latest.json`, and 6 installers):

| Asset | Size (bytes) | Recorded SHA-256 | Live Channel Signing Status |
|---|---|---|---|
| `AgentOS_7.0.0_x64-setup.exe` | `29,767,829` | `32dbc67a33c46542e5b7b03e9d60bae346153bbe58b0b818f238fdbe16defbba` | Pending Windows Authenticode certificate |
| `AgentOS_7.0.0_x64_en-US.msi` | `43,459,095` | `4ef521f6db0197988af6669041844892ce7ba72cda52bf679951a88246c37a32` | Pending Windows Authenticode certificate |
| `AgentOS_7.0.0_aarch64.dmg` | `53,298,405` | `585318674832697062affd278c4ffd4e94c9d8fb486ea6f6aa585729f2e0c3f3` | Pending Apple Developer ID / notarization |
| `AgentOS_7.0.0_x64.dmg` | `56,293,043` | `4d804744e2a6d4c712cb69816ed39f4ffbd1227aab535d843474b0e9286a73fe` | Pending Apple Developer ID / notarization |
| `AgentOS_7.0.0_amd64.AppImage` | `135,424,504` | `4e20cded41c00e233e0aa31d8eee2a60abc41cc65e0e144240a6e490e9cce459` | Unsigned AppImage + SHA-256 published |
| `AgentOS_7.0.0_amd64.deb` | `57,516,590` | `0554982b13a1e45da74e1989c746d84a59176f2965f83f5920f5280675ebe2da` | Unsigned `.deb` + SHA-256 published |

**Parallel Channel Gates:**
- Windows Authenticode: SignPath Foundation declined; public-trust publisher cert / Microsoft Store MSIX remains a separate Owner track (`AGENT_OS_REQUIRE_RELEASE_SIGNING` not yet enabled).
- macOS Developer ID & Notarization: Pending Apple Developer Program enrollment & Mac execution (`O8`).
- Production Deploy Host-Key Pinning: Tracked separately in `.github/workflows/deploy.yml` with infrastructure owner.

---

## 3. Physical Hardware `O1`–`O8` Status Summary (`[OWNER-HARDWARE]`)

All physical `O1`–`O8` checks and physical two-device / native wallet recovery checks remain **`Pending` Owner physical execution** in [`docs/phase-48/evidence-register.csv`](evidence-register.csv) until the released `v7.0.0` Windows installer is installed and exercised with real authorized profiles:
- `O1`–`O5`, `O6a`–`O6d`, `O7`, `O8`, `E48-00-TWODEV`: `Pending` (zero fabricated pass states).
- Urgent `v7.0.x` P0 defect triage rule remains active: any data-loss, trust-boundary, or startup defect uncovered when running `O1`–`O8` routes immediately to a minimal `v7.0.1` hotfix PR.

---

## 4. Five-Job Baseline Intervention Ledger (`v7.0.0` Starting Reference)

### Intervention Taxonomy (Canonical Across Phases 48–55)
- **Unplanned Rescue / Context Reconstruction:** Copying summaries between agents, manually reconciling stale CI tabs, re-explaining prior decisions, rescuing stalled/crashed runs. *(Target: halve median count per accepted job by `v8.0.0` vs. this baseline.)*
- **Required Human Governance Decisions:** Approving scope, spend, draft PR, merge, or data export. *(Counted separately — never hidden or treated as waste.)*

### Recorded Baseline Jobs (`Pending Owner Capture`)

| Job ID | Cohort (`code` / `document` · `local_$0` / `metered`) | Starting Commit / Artifact | Total Elapsed | Time to First Reviewable Artifact | Unplanned Rescue Count | Required Governance Approvals | Rework Cycles | Outcome (`accepted` / `failed` / `abandoned`) | Incurred Cost / Quota | Notes |
|---|---|---|---|---|---|---|---|---|---|---|
| `JOB-01` | Pending | Pending | Pending | Pending | Pending | Pending | Pending | Pending | Pending | Populate with real recent job prior to `v7.1.0` exit sign-off |
| `JOB-02` | Pending | Pending | Pending | Pending | Pending | Pending | Pending | Pending | Pending | Populate with real recent job prior to `v7.1.0` exit sign-off |
| `JOB-03` | Pending | Pending | Pending | Pending | Pending | Pending | Pending | Pending | Pending | Populate with real recent job prior to `v7.1.0` exit sign-off |
| `JOB-04` | Pending | Pending | Pending | Pending | Pending | Pending | Pending | Pending | Pending | Populate with real recent job prior to `v7.1.0` exit sign-off |
| `JOB-05` | Pending | Pending | Pending | Pending | Pending | Pending | Pending | Pending | Pending | Populate with real recent job prior to `v7.1.0` exit sign-off |

**Baseline Medians:** `Pending` (will be computed directly from `JOB-01`–`JOB-05` once real Owner job entries are recorded; never estimated or backfilled synthetically).
