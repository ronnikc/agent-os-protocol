<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 60.0.3 — Desktop Local Compositor UI, Tray/Footer Telemetry, `agent-os doctor` & Chrome CDP

- **Branch:** `sprint/60.0.3-compositor-ui-doctor-and-cdp` (stacked on `60.0.2`)
- **Primary Deliverables:**
  - `apps/workbench-ui/src/views/LocalCompositorPanel.tsx` integrated into `DeviceAndModelView.tsx`
  - Compact Local Compositor telemetry badge in `apps/workbench-ui/src/views/ProcessFlowCanvas.tsx` footer
  - `apps/desktop/src-tauri/src/tray.rs` optional `local_compositor_label` (`Local compositor: unavailable` default + Rust unit test)
  - `agent-os doctor` (`agent-os/scripts/setup-cli.ts`) local compositor readiness & supported-engine reporting
  - `agent-os/scripts/verify-phase60-compositor-ui.ts` (real Headless Chrome CDP @ `1440×900` & `390×844`)
  - `agent-os/scripts/verify-phase60.ts` (`60.0.1` + `60.0.2` + `60.0.3`) prepended at front of `verify-all` in `package.json` (keeping `"version": "8.4.0"`!)
- **Mandatory Acceptance & Integration Cases:**
  1. Clearly labels supported engines, actual measured host tuples (`firstVerifiedTokenMs` separate from `draftGenerationMs`), unsupported adapters, and untested devices (`noUniversalChipClaim: true`).
  2. Strict CSP (`0` inline scripts, `0` inline `style=` attributes on new UI, `0` external CDNs), `0px` overflow at `1440×900` and `390×844`, `0` console/network errors.
  3. Rust Tauri tray unit tests pass (`cargo test`), `agent-os doctor --json` exposes `localCompositor`, and `verify-phase60` runs cleanly at the front of `verify-all`.
