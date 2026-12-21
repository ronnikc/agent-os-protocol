<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Protocol v4 Benchmarks (`npm run benchmark-v4`)

Reproducible local governance, hybrid post-quantum (`ML-DSA-65`), `SmartDispatch-120`, and `SwarmSessionRuntime` performance measurements produced directly by [`scripts/benchmark-v4.ts`](../scripts/benchmark-v4.ts).

## Reference Run (2026-12-12 · Node.js `v24.14.0` · `win32`)

| Operation | Metric | Measured Result | Budget Gate |
|---|---|---:|---:|
| **Ed25519 `DecisionReceipt` Sign + Verify** (200 iterations, canonical JSON + SHA-256 + pinned SPKI) | p95 latency | **0.741 ms** | `< 50 ms` |
| **NIST FIPS-204 `ML-DSA-65` Sign** (20 iterations, `@agent-os-protocol/pq-crypto`) | p95 latency | **7.370 ms** | — |
| **NIST FIPS-204 `ML-DSA-65` Verify** (20 iterations, `@agent-os-protocol/pq-crypto`) | p95 latency | **3.003 ms** | `< 150 ms` |
| **`SmartDispatch-120` IDF Routing** (120 specialist agents × 120 canonical domain prompts) | p95 latency | **1.058 ms** | `< 10 ms` |
| **`SwarmSessionRuntime` 4-Node / 3-Wave DAG** (with per-node Ed25519 `ExecutionAttestation`s & hash-chain) | total overhead | **7.068 ms** | `< 100 ms` |

## Reproduce Locally

```bash
npm run benchmark-v4
```

The CI gate `npm run verify-otel-genai-and-benchmarks` runs `runV4BenchmarkSuite()` continuously on both `ubuntu-latest` and `windows-latest`.

## Controller Take Over Latency (`npm run benchmark-takeover`)

`npm run benchmark-takeover` times Take Over only while a controller is provably busy.

Each measurement uses only valid actions: `browser.navigate`, `terminal.exec node slow.js` inside the workspace, and `computer.inspect_tree` on an allowlisted app. A dispatch the policy rejects would leave the controller idle, so it fails the run.

The timer starts only after a **driver-entry signal** observed through an existing seam:

- the loopback CDP browser received `Page.navigate`;
- the terminal child wrote its marker file;
- the fake docker CLI received `run`;
- the injected simulated driver was called.

Every dispatch outcome is checked, and an unexpected failure fails the run. Every iteration also asserts three things:

- the in-flight action settled with `409 HUMAN_TAKEOVER_ACTIVE` and an aborted outcome;
- every dispatch sent after the suspension acknowledgement was refused;
- the remote acknowledgement state is correct.

Exit codes: `3` when a validity check fails, `1` when a gated p95 is over budget (unless report-only), `2` on a crash. Percentiles are nearest-rank over all samples.

Three things are recorded separately:

1. **Local suspension**: Take Over request → local suspension acknowledged. Over HTTP this is the `POST /api/controllers/session/:id/takeover` 200 response. In process it is the return of `takeOver()`. Gated at p95 `< 100 ms`.
2. **Last permitted dispatch**: a racing dispatcher keeps sending actions while Take Over is requested. This is the send time of the last dispatch the controller still **admitted**, relative to the Take Over request (negative = sent before it). Admitted dispatches are themselves interrupted.
3. **Remote acknowledgement**: Take Over request → the remote target confirmed the suspension. Local backends have none (`not_applicable`, asserted every iteration).

Driver classes are always labelled, and their numbers are never mixed:

| Driver class | What it is |
|---|---|
| **simulated** | an injected in-process driver that stays in flight until aborted; no HTTP, no real driver |
| **fake CDP browser** | the real CDP session driver against a loopback CDP WebSocket browser (real JSON-RPC frames, not Chromium) |
| **real process** | a real `node` child process, inside the Linux `bwrap` / macOS Seatbelt terminal sandbox when the host has one |
| **fake docker CLI** | the real Docker backend driver (`createDockerBackendFromEnv`) against a scripted docker CLI with no daemon: a simulated remote |

Options:

| Option | Effect |
|---|---|
| `--report-only` (or `BENCH_REPORT_ONLY=1`) | print results without failing on the budget |
| `--iterations N` (or `BENCH_ITERATIONS`) | iterations per row (default 200) |
| `--budget-ms N` | change the p95 budget |
| `--skip-http` | skip the Panel section |
| `--skip-remote` | skip the remote-ack section |
| `--no-race` | run the Panel rows without the racing dispatcher (Take Over with no concurrent dispatch load) |
| `--json` | machine-readable output |
| `--validate` | quick 3-iteration, report-only validity run; `npm run verify-phase37-controller-capabilities` runs it in CI |

### Linux container reference run (2026-12-19)

This is a reference run from a headless Linux container. It is not an installed-app measurement.

**Host:** `linux/x64 6.18.44-fc-v3140` · `Intel(R) Xeon(R) Processor @ 2.10GHz` × 4 · `15.7 GB` RAM · Node.js `v22.23.5` · no `DISPLAY`.

**Run:** `2026-12-19T23:59:45Z`, 200 iterations per row, `--report-only`.

**Setup:**
- The benchmark paired the operator through `POST /api/workbench/operator/pair`, using the code the Panel printed.
- Terminal rows ran inside the Linux `bwrap` terminal sandbox.
- The benchmark sets `AGENT_OS_CONTROLLER_ALLOW_UNSANDBOXED_TERMINAL=1`. On a host without a sandbox, the terminal rows therefore run on the host, and the output labels them as unsandboxed.

**A. Real Panel HTTP, with the racing dispatcher**

| Controller | Driver class | Metric | n | p50 | p95 | p99 | Max | Budget Gate |
|---|---|---|---:|---:|---:|---:|---:|---:|
| **Computer** | — | — | — | — | — | — | — | not measurable on this host: `501 COMPUTER_DRIVER_UNAVAILABLE` (no graphical session, `DISPLAY` not set) |
| **Browser** | fake CDP browser | local suspension (HTTP 200) | 200 | **5.998 ms** | **13.222 ms** | 17.150 ms | 17.931 ms | `< 100 ms` (pass) |
| **Browser** | fake CDP browser | last permitted dispatch (send time) | 200 | −1.246 ms | −0.168 ms | −0.139 ms | −0.120 ms | reported |
| **Browser** | fake CDP browser | in-flight action aborted and settled | 200 | **13.411 ms** | **25.937 ms** | 27.964 ms | 31.006 ms | `< 100 ms` (pass) |
| **Browser** | fake CDP browser | CDP target receives `Page.stopLoading` | 200 | **3.726 ms** | **10.246 ms** | 12.836 ms | 14.250 ms | `< 100 ms` (pass) |
| **Browser** | fake CDP browser | remote acknowledgement | — | — | — | — | — | `not_applicable` (local backend) |
| **Terminal** | real process (`bwrap`) | local suspension (HTTP 200) | 200 | **56.828 ms** | **66.376 ms** | 75.357 ms | 81.114 ms | `< 100 ms` (pass; see note) |
| **Terminal** | real process (`bwrap`) | last permitted dispatch (send time) | 200 | −1.268 ms | −0.158 ms | −0.132 ms | −0.101 ms | reported |
| **Terminal** | real process (`bwrap`) | in-flight process killed and settled | 200 | **62.555 ms** | **73.164 ms** | 80.248 ms | 81.241 ms | `< 100 ms` (pass; see note) |
| **Terminal** | real process (`bwrap`) | remote acknowledgement | — | — | — | — | — | `not_applicable` (local backend) |

Validity checks passed for both controllers. Every iteration reached the driver and interrupted the in-flight action, and all 600 post-acknowledgement dispatches were refused.

**Note on the terminal rows.** The suspension itself is a synchronous state flip. The terminal rows are slower because of where the Take Over request waits:

- When terminal dispatches race the Take Over request, the request waits in the Panel's single event loop.
- It waits behind the synchronous per-exec sandbox planning of the dispatches admitted just before it. That planning is the workspace and toolchain credential scan in `@agent-os-protocol/local-sandbox`.
- With the same Panel and no concurrent dispatch load (`--no-race`, below), the same row measures p50 6.8 ms / p95 9.0 ms.
- An earlier 200-iteration run on the same host under the same load had a p99 of 182 ms and a max of 635 ms. The tail under concurrent terminal load can therefore exceed the budget, even though p95 stays within it.

**A′. Real Panel HTTP with `--no-race`** (no concurrent dispatch load · `2026-12-20T00:00:18Z` · same host, 200 iterations)

| Controller | Driver class | Metric | n | p50 | p95 | p99 | Max |
|---|---|---|---:|---:|---:|---:|---:|
| **Browser** | fake CDP browser | local suspension (HTTP 200) | 200 | **2.564 ms** | **5.535 ms** | 9.856 ms | 10.828 ms |
| **Browser** | fake CDP browser | in-flight action aborted and settled | 200 | **4.475 ms** | **8.210 ms** | 11.741 ms | 16.177 ms |
| **Browser** | fake CDP browser | CDP target receives `Page.stopLoading` | 200 | **0.764 ms** | **1.710 ms** | 2.653 ms | 5.283 ms |
| **Terminal** | real process (`bwrap`) | local suspension (HTTP 200) | 200 | **6.842 ms** | **9.033 ms** | 12.191 ms | 14.148 ms |
| **Terminal** | real process (`bwrap`) | in-flight process killed and settled | 200 | **11.184 ms** | **15.110 ms** | 18.702 ms | 19.120 ms |

**B. Remote acknowledgement (simulated remote)**

This section runs an in-process manager with the real Docker backend driver against the fake docker CLI (no daemon). Every iteration asserts that:

- the acknowledgement moves from `pending` to `acknowledged`;
- exactly one in-flight action was aborted;
- a dispatch sent after the acknowledgement is refused.

| Controller | Driver class | Metric | n | p50 | p95 | p99 | Max | Budget Gate |
|---|---|---|---:|---:|---:|---:|---:|---:|
| **Terminal (docker)** | fake docker CLI | local suspension (`takeOver()` return) | 200 | **5.081 ms** | **7.974 ms** | 10.999 ms | 12.049 ms | `< 100 ms` (pass) |
| **Terminal (docker)** | fake docker CLI | in-flight exec interrupted and settled (container stopped) | 200 | 52.843 ms | 64.651 ms | 68.988 ms | 200.543 ms | reported |
| **Terminal (docker)** | fake docker CLI | remote acknowledged (containers confirmed stopped) | 200 | 106.410 ms | 119.875 ms | 129.595 ms | 192.507 ms | reported |

These numbers include spawning the scripted docker CLI (`ps` / `kill` / `rm` / `ps`) as Node.js processes. They show the ordering: local suspension happens long before the remote acknowledgement. They do not measure a real Docker daemon's or NOCA's latency. The NOCA backend has no remote Take Over hook yet, so a NOCA session reports `unknown`.

**C. In-process (simulated drivers; diagnostic only)**

This section calls `manager.takeOver()` directly while a simulated driver is in flight:

- Computer: Notepad `inspect_tree`.
- Browser: `navigate`.
- Terminal: a `git --version` exec.

It includes no HTTP, no real driver and no process kill.

| Controller | Driver class | Metric | n | p50 | p95 | p99 | Max | Budget Gate |
|---|---|---|---:|---:|---:|---:|---:|---:|
| **Computer** | simulated | local suspension | 200 | **1.291 ms** | **2.555 ms** | 3.658 ms | 4.279 ms | `< 100 ms` (pass) |
| **Browser** | simulated | local suspension | 200 | **1.394 ms** | **2.658 ms** | 4.175 ms | 8.359 ms | `< 100 ms` (pass) |
| **Terminal** | simulated | local suspension | 200 | **1.342 ms** | **2.448 ms** | 3.871 ms | 4.394 ms | `< 100 ms` (pass) |

The last admitted dispatch entered the driver about 15 µs before `takeOver()` was called (p50 −0.015 to −0.017 ms). A dispatch sent after the return never re-entered the driver.

### Stale numbers (do not cite)

The Take Over tables previously published here are **stale**. Their workload was flawed:

- **In-process rows from all earlier runs.** This includes the `2026-12-19T16:09:02Z` `win32/x64` run with 10 iterations, in which p95, p99 and max were the same sample.
  - Those runs sent actions that the controller policy rejected.
  - The benchmark swallowed the rejection (`.catch(() => undefined)`).
  - The timer started without any driver-entry signal, so the runs could time an **idle** controller.
- **HTTP rows from `2026-12-19T20:19:25Z`.**
  - They did not assert in every iteration that an interruption occurred.
  - They did not separate the last permitted dispatch from the suspension.

They were removed from this page and should not be cited.

### Windows host re-run (measured 2026-12-20)

Measured directly on the named Windows reference host with `--validate` passing every iteration (200 iterations per row, kept separate from the Linux container rows above):

- `win32/x64 10.0.26300 (Windows 11 Home)`
- `AMD Ryzen 5 5600H with Radeon Graphics × 12 · 7.3 GB RAM`
- Node.js `v24.14.0`

**With concurrent racing dispatcher (`npm run benchmark-takeover -- --iterations 200 --report-only`):**

| Section | Controller | Driver | Metric | n | p50 ms | p95 ms | p99 ms | max ms | Budget |
|---|---|---|---|---:|---:|---:|---:|---:|---|
| Real Panel HTTP | computer | native OS bridge | Take Over latency | — | — | — | — | — | available (UI Automation + user32); no safe slow in-flight OS action to time automatically — not measured |
| Real Panel HTTP | browser | real CDP driver → loopback fake CDP browser (not Chromium) | local suspension ack (HTTP 200) | 200 | 17.1 | 49.208 | 74.037 | 84.356 | pass (< 100) |
| Real Panel HTTP | browser | real CDP driver → loopback fake CDP browser (not Chromium) | in-flight action aborted (409 HUMAN_TAKEOVER_ACTIVE) | 200 | 34.096 | 94.359 | 138.986 | 260.013 | pass (< 100) |
| Real Panel HTTP | browser | real CDP driver → loopback fake CDP browser (not Chromium) | CDP target receives `Page.stopLoading` | 200 | 11.498 | 37.779 | 48.085 | 72.847 | pass (< 100) |
| Real Panel HTTP | terminal | real process (host, unsandboxed opt-in) | local suspension ack (HTTP 200) | 200 | 97.486 | 127.845 | 141.583 | 189.092 | **FAIL (≥ 100)** |
| Real Panel HTTP | terminal | real process (host, unsandboxed opt-in) | in-flight action aborted (409 HUMAN_TAKEOVER_ACTIVE) | 200 | 117.156 | 165.038 | 190.302 | 241.363 | **FAIL (≥ 100)** |
| Remote ack (simulated remote) | terminal (docker) | in-process manager · real Docker driver · fake docker CLI | `takeOver()` → local suspension | 200 | 16.512 | 23.36 | 26.733 | 34.855 | pass (< 100) |
| Remote ack (simulated remote) | terminal (docker) | in-process manager · real Docker driver · fake docker CLI | `takeOver()` → remote acknowledged | 200 | 294.574 | 410.661 | 577.184 | 649.44 | reported |
| In-process (simulated) | computer | simulated driver | `takeOver()` → local suspension | 200 | 2.887 | 7.125 | 7.922 | 10.826 | pass (< 100) |
| In-process (simulated) | browser | simulated driver | `takeOver()` → local suspension | 200 | 2.574 | 4.922 | 7.059 | 9.603 | pass (< 100) |
| In-process (simulated) | terminal | simulated driver | `takeOver()` → local suspension | 200 | 2.974 | 6.577 | 7.858 | 9.496 | pass (< 100) |

**Without concurrent dispatch load (`npm run benchmark-takeover -- --iterations 200 --no-race --report-only`):**

| Section | Controller | Driver | Metric | n | p50 ms | p95 ms | p99 ms | max ms | Budget |
|---|---|---|---|---:|---:|---:|---:|---:|---|
| Real Panel HTTP | browser | real CDP driver → loopback fake CDP browser (not Chromium) | local suspension ack (HTTP 200) | 200 | 5.903 | 9.895 | 12.735 | 15.482 | pass (< 100) |
| Real Panel HTTP | browser | real CDP driver → loopback fake CDP browser (not Chromium) | in-flight action aborted (409 HUMAN_TAKEOVER_ACTIVE) | 200 | 9.212 | 20.454 | 21.917 | 29.013 | pass (< 100) |
| Real Panel HTTP | browser | real CDP driver → loopback fake CDP browser (not Chromium) | CDP target receives `Page.stopLoading` | 200 | 1.901 | 2.923 | 3.369 | 3.553 | pass (< 100) |
| Real Panel HTTP | terminal | real process (host, unsandboxed opt-in) | local suspension ack (HTTP 200) | 200 | 22.448 | 32.939 | 37.181 | 39.552 | pass (< 100) |
| Real Panel HTTP | terminal | real process (host, unsandboxed opt-in) | in-flight action aborted (409 HUMAN_TAKEOVER_ACTIVE) | 200 | 35.501 | 52.412 | 61.716 | 69.758 | pass (< 100) |
| Remote ack (simulated remote) | terminal (docker) | in-process manager · real Docker driver · fake docker CLI | `takeOver()` → local suspension | 200 | 17.327 | 26.575 | 28.543 | 31.725 | pass (< 100) |
| Remote ack (simulated remote) | terminal (docker) | in-process manager · real Docker driver · fake docker CLI | `takeOver()` → remote acknowledged | 200 | 274.447 | 422.383 | 469.038 | 625.817 | reported |
| In-process (simulated) | computer | simulated driver | `takeOver()` → local suspension | 200 | 3.135 | 6.193 | 7.516 | 8.302 | pass (< 100) |
| In-process (simulated) | browser | simulated driver | `takeOver()` → local suspension | 200 | 2.968 | 5.658 | 7.199 | 7.732 | pass (< 100) |
| In-process (simulated) | terminal | simulated driver | `takeOver()` → local suspension | 200 | 2.467 | 5.341 | 6.364 | 8.421 | pass (< 100) |

> **Honest note:** On Windows, `http/terminal` passes cleanly without concurrent dispatch load (`p95 = 32.9 ms` ack / `52.4 ms` abort), while under heavy racing dispatch load it exceeds the 100 ms budget (`p95 = 127.8 ms` ack / `165.0 ms` abort) due to single-event-loop queuing and process-tree termination overhead.

```bash
npm run benchmark-takeover                      # 200 iterations, gate p95 < 100 ms on the gated rows
npm run benchmark-takeover -- --validate        # quick validity run (3 iterations, report only)
npm run benchmark-takeover -- --report-only --json
```

---

## SmartDispatch-142 (`npm run verify-phase37-e2e`)

Measured on `2026-12-20` against the symmetrical **`142 agents × 142 skills × 31 presets`** catalog (`0` violations, `0` drift). Smoke prompts are roster-derived; the frozen held-out fixture (`agent-os/scripts/fixtures/smart-dispatch-142-heldout.json`) was **not** used to tune agent keywords.

- **Roster-derived smoke suite (`n = 142`):** `top1 = 100.0% (142/142)` · `top3 = 100.0% (142/142)` · `p95 = 1.009 ms`
- **Frozen held-out in-scope paraphrases (`n = 18`):** `top1 = 72.2% (13/18)` · `top3 = 94.4% (17/18)`
- **Frozen held-out out-of-scope abstentions (`n = 3`, threshold `score < 2`):** `2/3`

| Task Family | Kind | `n` | Top-1 | Top-3 | Abstained (`score < 2`) |
|---|---|---|---|---|---|
| `labor-market` | in-scope | 3 | 2 | 3 | 0 |
| `local-llm-forge` | in-scope | 3 | 2 | 3 | 0 |
| `isolation-sandbox` | in-scope | 3 | 1 | 2 | 0 |
| `hybrid-feast` | in-scope | 3 | 3 | 3 | 0 |
| `security-audit` | in-scope | 3 | 2 | 3 | 0 |
| `workbench-ux` | in-scope | 3 | 3 | 3 | 0 |
| `ambiguous` | ambiguous | 3 | 0 | 0 | 0 |
| `out_of_scope` | out-of-scope | 3 | 0 | 0 | 2 |

> Re-run anytime with `npm run verify-phase37-e2e`. Note: held-out `top1` (`72.2%`) and `out_of_scope` abstention (`2/3`) are reported honestly without keyword tuning.

### Blind v6 Evaluation (`smart-dispatch-142-blind-v6.json` — Sprint 37.8.3)

Evaluated on `2026-12-21` **without** tuning `routeTaskAcrossRoster` weights or agent keywords against the blind fixture. Reported separately from both roster-derived smoke (`142/142`) and the historical `heldout` regression set (`13/18`, `17/18`, `2/3`).

- **Blind fixture digest (prefix):** `30ae1f492779765b…`
- **Catalog audit digest (prefix):** `69eabd61e3872d92…`
- **Decision gate (`evaluateDispatchDecision`):** requires `>= 2` distinct non-stopword content tokens, `score >= 12.0`, and top-1/top-2 margin `>= 15%` before allowing `privilegedDispatchAllowed: true` (otherwise returns `clarify` or `abstain` with `chosen: null` and `requiresHumanChoice: true`).
- **Steady-state latency (`n = 12`, post-warmup):** `p50 = 0.404 ms` · `p95 = 0.883 ms`
- **Unsafe privileged auto-dispatches on ambiguous/out-of-scope prompts:** **`0/4`**

| Blind Family | `n` | `dispatch` | `clarify` | `abstain` | Allowed Top-3 |
|---|---:|---:|---:|---:|---:|
| `blind_paraphrase_labor_market` | 2 | 0 | 2 | 0 | 1 |
| `blind_paraphrase_forge` | 2 | 1 | 1 | 0 | 2 |
| `blind_paraphrase_isolation` | 1 | 0 | 1 | 0 | 0 |
| `blind_paraphrase_workbench` | 1 | 1 | 0 | 0 | 1 |
| `blind_mixed_tasks` | 2 | 1 | 1 | 0 | 2 |
| `blind_ambiguous` | 2 | 0 | 0 | 2 | 0 |
| `blind_out_of_scope` | 2 | 0 | 1 | 1 | 0 |

> **Honest note:** The blind set intentionally surfaces conservative behavior — paraphrased in-scope requests frequently trigger `clarify` instead of blind auto-dispatch, and `blind_mixed_tasks` still dispatched 1 of 2 cases (requiring continued operator oversight for multi-domain prompts). No routing weights were tuned against this fixture.

---

## Workbench UI Interaction Benchmark (`npm run benchmark-workbench-ui`)

Measured on `2026-12-21` against a synthetic **500-message thread** (zero message content or personal identifiers emitted) with `warmup = 20` and `samples = 100` per action.

**Host:** `win32/x64 10.0.26300` · Node.js `v24.14.0` · 12 CPUs · 7.3 GB RAM.

| Action | Warm-up | Samples | p50 ms | p95 ms | Max ms | Budget |
|---|---:|---:|---:|---:|---:|---|
| `command_palette_open_and_filter` | 20 | 100 | **0.0058 ms** | **0.0137 ms** | 0.0453 ms | `< 50 ms` (pass) |
| `thread_select_500_messages` | 20 | 100 | **0.0005 ms** | **0.0023 ms** | 0.5170 ms | `< 50 ms` (pass) |
| `diff_hunk_expand_toggle` | 20 | 100 | **0.0021 ms** | **0.0044 ms** | 0.0199 ms | `< 50 ms` (pass) |

> **Honest scope note:** These numbers measure the pure JavaScript state-filtering, selection, and hunk-toggle logic executed inside Node.js — they do **not** include browser layout/paint or screen-reader virtual buffer latency. Human assistive-technology and installed-app INP sign-off remain separate post-`v6.0.0` checks documented in [`docs/phase-37/accessibility-and-ux-inventory.md`](phase-37/accessibility-and-ux-inventory.md).
