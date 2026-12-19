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

`npm run benchmark-takeover` runs two separately labelled measurements and enforces the `< 100 ms` budget on the p95 of every measured row. It exits non-zero when a p95 is over budget. Use `--report-only` (or `BENCH_REPORT_ONLY=1`) to print without failing, `--iterations N` (default 200, or `BENCH_ITERATIONS`) to change the sample size, `--budget-ms N` to change the budget, `--skip-http` to skip the Panel run, and `--json` for machine-readable output. Percentiles are nearest-rank over all samples.

### End to end through the real Panel HTTP API

The benchmark boots the real Panel server and pairs the operator when session start requires it. It then starts a controller session, launches a slow in-flight action, waits until the action is confirmed running, and sends `POST /api/controllers/session/:id/takeover`. The timer starts when the Take Over request is sent.

- **(a) Suspension acknowledged** is the Take Over HTTP 200 response. Every iteration also checks that a dispatch sent after that response is refused, so no new dispatch is permitted after (a).
- **(b) In-flight action aborted** is the moment the in-flight action's HTTP request settles with `409 HUMAN_TAKEOVER_ACTIVE` and its late result is discarded.
  - Browser: the real CDP session driver talks to a loopback CDP WebSocket browser whose navigation never commits. (b′) is the moment that browser receives `Page.stopLoading`.
  - Terminal: a real `node slow.js` child process in the workspace. Its process group is killed before (b).
- **Computer** is measured only on a host with a native OS bridge. Otherwise the row reports the honest `501 COMPUTER_DRIVER_UNAVAILABLE` probe reason.

Reference run (`2026-12-19T20:19:25Z` · `linux/x64 6.18.44-fc-v3140` · `Intel(R) Xeon(R) Processor @ 2.10GHz` × 4 · `15.7 GB` RAM · Node.js `v22.23.5` · headless container, no `DISPLAY`; 200 iterations per row, `--report-only`). The benchmark paired the operator with the code the Panel printed to its stdout (`POST /api/workbench/operator/pair`) and sent the returned secret in the `X-Agent-OS-Operator-Session` header. Terminal rows ran inside the Linux `bwrap` terminal sandbox (bubblewrap 0.9.0); the benchmark sets `AGENT_OS_CONTROLLER_ALLOW_UNSANDBOXED_TERMINAL=1`, so on a host without a sandbox they run on the host instead.

| Controller | Metric | n | p50 | p95 | p99 | Max | Budget Gate |
|---|---|---:|---:|---:|---:|---:|---:|
| **Computer** | — | — | — | — | — | — | not measurable on this host: `501 COMPUTER_DRIVER_UNAVAILABLE` (no graphical session, `DISPLAY` not set) |
| **Browser** | (a) request → suspension acknowledged | 200 | **2.488 ms** | **4.246 ms** | **5.822 ms** | 7.443 ms | `< 100 ms` (pass) |
| **Browser** | (b) request → in-flight action aborted and settled | 200 | **4.251 ms** | **7.117 ms** | **9.945 ms** | 21.607 ms | `< 100 ms` (pass) |
| **Browser** | (b′) request → CDP target receives `Page.stopLoading` | 200 | **0.884 ms** | **1.650 ms** | **2.514 ms** | 3.684 ms | `< 100 ms` (pass) |
| **Terminal** | (a) request → suspension acknowledged | 200 | **6.194 ms** | **9.544 ms** | **10.456 ms** | 10.854 ms | `< 100 ms` (pass) |
| **Terminal** | (b) request → in-flight process killed and settled | 200 | **10.096 ms** | **14.551 ms** | **15.753 ms** | 16.929 ms | `< 100 ms` (pass) |

The browser rows use a loopback fake CDP browser (real WebSocket JSON-RPC frames), not Chromium, so they measure the Panel and driver path, not a browser's own stop latency.

### In-process state flip with simulated 15 ms drivers (diagnostic only)

This row calls `manager.takeOver()` directly while a simulated 15 ms driver action is pending. It measures only the in-memory state flip. It includes no HTTP, no real driver and no process kill, so it is not an end-to-end number.

Same host and run, 200 iterations per controller:

| Controller | Iterations | p50 Latency | p95 Latency | p99 Latency | Max Latency | Budget Gate |
|---|---:|---:|---:|---:|---:|---:|
| **Computer** | 200 | **1.359 ms** | **2.533 ms** | **3.662 ms** | 4.013 ms | `< 100 ms` |
| **Browser** | 200 | **1.282 ms** | **2.544 ms** | **3.714 ms** | 4.562 ms | `< 100 ms` |
| **Terminal** | 200 | **1.256 ms** | **3.855 ms** | **5.188 ms** | 9.021 ms | `< 100 ms` |

An earlier in-process state-flip run (`2026-12-19T16:09:02Z` · `win32/x64 10.0.26300` · `AMD Ryzen 5 5600H with Radeon Graphics` · Node.js `v24.14.0`) used only 10 iterations, so its p95, p99 and max were the same sample. It measured 1.2–1.6 ms for all three controllers.

```bash
npm run benchmark-takeover                      # 200 iterations, real Panel + in-process, gate p95 < 100 ms
npm run benchmark-takeover -- --report-only     # print only
npm run benchmark-takeover -- --iterations 500 --json
```
