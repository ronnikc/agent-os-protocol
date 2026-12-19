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

Reference run (`2026-12-19T18:44:40Z` · `linux/x64 6.18.44-fc-v3140` · `Intel(R) Xeon(R) Processor @ 2.10GHz` × 4 · `15.7 GB` RAM · Node.js `v22.23.5`, 200 iterations per row, operator paired via cookie):

| Controller | Metric | n | p50 | p95 | p99 | Max | Budget Gate |
|---|---|---:|---:|---:|---:|---:|---:|
| **Computer** | — | — | — | — | — | — | not measurable on this host: `501 COMPUTER_DRIVER_UNAVAILABLE` (no graphical session, `DISPLAY` not set) |
| **Browser** | (a) request → suspension acknowledged | 200 | **2.685 ms** | **5.104 ms** | **8.059 ms** | 19.901 ms | `< 100 ms` (pass) |
| **Browser** | (b) request → in-flight action aborted and settled | 200 | **4.457 ms** | **7.279 ms** | **16.068 ms** | 20.821 ms | `< 100 ms` (pass) |
| **Browser** | (b′) request → CDP target receives `Page.stopLoading` | 200 | **0.850 ms** | **1.471 ms** | **3.054 ms** | 3.509 ms | `< 100 ms` (pass) |
| **Terminal** | (a) request → suspension acknowledged | 200 | **5.504 ms** | **8.958 ms** | **9.719 ms** | 12.090 ms | `< 100 ms` (pass) |
| **Terminal** | (b) request → in-flight process killed and settled | 200 | **9.486 ms** | **13.583 ms** | **16.226 ms** | 19.251 ms | `< 100 ms` (pass) |

### In-process state flip with simulated 15 ms drivers (diagnostic only)

This row calls `manager.takeOver()` directly while a simulated 15 ms driver action is pending. It measures only the in-memory state flip. It includes no HTTP, no real driver and no process kill, so it is not an end-to-end number.

Same host and run, 200 iterations per controller:

| Controller | Iterations | p50 Latency | p95 Latency | p99 Latency | Max Latency | Budget Gate |
|---|---:|---:|---:|---:|---:|---:|
| **Computer** | 200 | **1.360 ms** | **3.239 ms** | **4.243 ms** | 6.583 ms | `< 100 ms` |
| **Browser** | 200 | **1.322 ms** | **2.668 ms** | **4.269 ms** | 6.081 ms | `< 100 ms` |
| **Terminal** | 200 | **1.361 ms** | **5.136 ms** | **6.041 ms** | 47.879 ms | `< 100 ms` |

An earlier in-process state-flip run (`2026-12-19T16:09:02Z` · `win32/x64 10.0.26300` · `AMD Ryzen 5 5600H with Radeon Graphics` · Node.js `v24.14.0`) used only 10 iterations, so its p95, p99 and max were the same sample. It measured 1.2–1.6 ms for all three controllers.

```bash
npm run benchmark-takeover                      # 200 iterations, real Panel + in-process, gate p95 < 100 ms
npm run benchmark-takeover -- --report-only     # print only
npm run benchmark-takeover -- --iterations 500 --json
```
