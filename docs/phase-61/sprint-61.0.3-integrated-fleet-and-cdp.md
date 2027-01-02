<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 61.0.3 — Integrated Cross-Project Fleet Suite, Chrome CDP & `verify-all` Gate

**Branch:** `sprint/61.0.3-integrated-fleet-and-cdp` (stacked on `61.0.2`)

## Deliverables
- Ship `agent-os/scripts/verify-phase61-fleet-and-cdp.ts`:
  - Concurrent **Software Adversarial Debate** project (approved request → checkpoint → hibernation → paired-node migration with node-local `serve-local` receiving zero migration credentials → adversarial debate → trimmed-hunk exact retest → `Delivery Record v1.1` export) AND **Non-Code Peer-to-Peer** project running simultaneously.
  - Mid-flight Project A policy change leaves Project B executing independently with zero cross-project leakage of grants, prompts, or worker caches (`0`-leak recycled-slot canary).
  - Verify exported `Delivery Record v1.1` (full + redacted) offline across TypeScript, Python, Go, Rust, and air-gapped browser `/verify/`.
  - Run real Headless Chrome CDP at `1440×900` & `390×844` on converged Process Flow Canvas + air-gapped `/verify/` `v1.1` (`0px` overflow, `0` CSP/console errors, `0` inline `style=` attributes).
- Wire unified `agent-os/scripts/verify-phase61.ts` at the front of `verify-all` in root `package.json` (keeping `"version": "8.5.0"`).
- Update `docs/phase-61/{evidence-register,traceability-matrix}.csv` honestly (`E61-05`, `E61-06`, and `V9-24` remain `Pending`).
