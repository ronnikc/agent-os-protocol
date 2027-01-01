<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 60.0.0 — Baseline Lock, Open Prefix/KV Contract & Phase 60 Specification

- **Branch:** `sprint/60.0.0-baseline-and-spec` (branched off `main` @ `3ff43d27`)
- **Released Baseline:** `v8.4.0` @ `2474caae` (`Release 53118261778` 13/13 PASS) + `main` @ `3ff43d27` (PR `#939` post-publication manifest & `SHA256SUMS.txt` sync, `Deploy sites 53123991639` 10/10 PASS)
- **Scope:** Documentation-only specification locking `docs/phase-60/{README.md,operator-setup.md,local-compositor-v1.schema.json,prefix-kv-adapter-v1.md,sprint-60.0.{0..4}-*.md,traceability-matrix.csv,evidence-register.csv}` with root `package.json` pinned at `8.4.0`.
- **Reused Modules:** `packages/providers/src/{local-model-service-manager,managed-model-server,local-cache-offload-benchmark,hardware-probe,hardware-profiler,evidence-router}.ts`, `apps/workbench-ui/src/views/{DeviceAndModelView,ProcessFlowCanvas}.tsx`, `apps/desktop/src-tauri/src/tray.rs`, `bin/agent-os.mjs`, `agent-os/scripts/setup-cli.ts`.
