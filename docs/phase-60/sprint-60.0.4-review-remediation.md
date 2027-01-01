<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 60.0.4 — Independent Astra Review, Consolidated Remediation & Separately Authorized `v8.5.0` Release

- **Gate:** Begins only after Sprints `60.0.0`–`60.0.3` pass 100% of GitHub Actions CI checks (Ubuntu/Windows `verify`, Rust/Tauri `rust-check`, `macos-port-check`, `postgres-governance`, `projects-chromium`, `ci-policy`, and all 4 security audits).
- **Review:** Astra performs independent security, protocol, and honesty audit across the full Phase 60 stack and opens one consolidated remediation PR (`60.0.4`).
- **Release:** Version bump (`8.4.0` → `8.5.0`), tagging `v8.5.0`, publication, and post-publication manifest sync proceed strictly after separate Owner authorization.

## Independent review findings

The implementation stack ends at `36df9488`. Integration includes the mainline website updates through `98f791bb`. The cumulative review PR records the tested commit, remote checks and deployment outcome.

- A schema-valid draft previously reached a downstream action without target confirmation. The default router compares all text, structured output and tool proposals with the target. The target also has to meet the requested schema and tool policy. Private errors are redacted.
- Revocation during generation could leave a stale slot available to the target. Lookup now runs at dispatch against the isolated input snapshot. Prefix diagnostics use only live bounded entries.
- Discovery could replace a configured endpoint by ID. Probes retain pinned enrollment settings, preserve concurrent drains and revocations, and check configured endpoints. The gateway pins resolved loopback destinations and rejects endpoint path changes outside the allowed form.
- A truncated JSON reply could be replayed. A split SSE marker or a completed Responses stream could be misclassified. Tests cover partial output, cancellation, split terminal frames and literal marker text.
- Desktop and an external client now exercise the same authenticated CLI process. The browser suite reads a live ephemeral gateway port and its healthy enrollment count. The tray receives the same status. Fixture timings are explicitly labeled. A schema test checks actual CLI telemetry including rollback data.

## Evidence boundaries

Automated inference tests use controlled local HTTP engines. Hardware qualification, external provider checks and release signing remain on the separate V9-24 track. Production web deployment verifies the shared sites. It provides no evidence of native model throughput. Version, tag and registry publication remain separate owner-authorized operations.
