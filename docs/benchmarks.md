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

Reference run (`2026-12-19T16:09:02Z` · `win32/x64 10.0.26300` · `AMD Ryzen 5 5600H with Radeon Graphics` · `7.3 GB` RAM · Node.js `v24.14.0`, 10 iterations per controller, simulated in-flight driver abort):

| Controller | Iterations | p50 Latency | p95 Latency | p99 Latency | Max Latency | Budget Gate |
|---|---:|---:|---:|---:|---:|---:|
| **Computer** | 10 | **1.414 ms** | **1.550 ms** | **1.550 ms** | 1.550 ms | `< 100 ms` |
| **Browser** | 10 | **1.395 ms** | **1.552 ms** | **1.552 ms** | 1.552 ms | `< 100 ms` |
| **Terminal** | 10 | **1.211 ms** | **1.397 ms** | **1.397 ms** | 1.397 ms | `< 100 ms` |

```bash
npm run benchmark-takeover
```
