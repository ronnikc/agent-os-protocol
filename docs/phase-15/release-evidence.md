<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 15 Release Evidence (`v2.3.0`)

**Release Target:** `v2.3.0`  
**Status:** Verified across Sprints `15.0.0`–`15.5.0` (Dual-OS Ubuntu + Windows CI + Dual-OS Tauri Rust Check).

---

## Sprint Merge & CI Matrix

| Sprint | Scope | PR | Merge Commit | Verification Gate |
| :--- | :--- | :---: | :---: | :--- |
| **15.0.0 (`AO-15A`)** | Federated Cross-Org A2A Discovery & Verifiable Handoffs | [#428](https://github.com/ronnikc/agent-os-protocol/pull/428) | `e4a43c3` | `verify-federated-a2a` (4/4), `verify-identity` (34/34), `verify-consent` (22/22) |
| **15.1.0 (`AO-15B`)** | Signed Skill, Agent, Verifier & Blueprint Marketplace (`agent-os-package/v1`) | [#429](https://github.com/ronnikc/agent-os-protocol/pull/429) | `b0205b3` | `verify-signed-marketplace` (4/4), `verify-setup-blueprints` (3/3), `verify-ui` (24/24) |
| **15.2.0 (`AO-15C`)** | Verifier-Gated x402 Escrow & M-of-N Dispute Settlement | [#430](https://github.com/ronnikc/agent-os-protocol/pull/430) | `7756648` | `verify-escrow-settlement` (3/3), `verify-receipt-commerce` (5/5), `verify-verifier-gate` (4/4) |
| **15.3.0 (`AO-15D`)** | Enterprise Compliance Packs (EU AI Act / ISO 27001 / SOC 2), Policy-as-Code & Redacted SIEM | [#431](https://github.com/ronnikc/agent-os-protocol/pull/431) | `c49f87d` | `verify-compliance-packs` (4/4), `verify-audit-bundle` (5/5), `verify-security-firewall` (4/4) |
| **15.4.0 (`AO-15E`)** | Rootless Cross-Platform OS Process Sandbox Tier (Seatbelt, `bubblewrap`, Win32 Job Object + Rust unit tests) | [#432](https://github.com/ronnikc/agent-os-protocol/pull/432) | `13eb9da` | `verify-os-sandbox` (4/4), `verify-local-sandbox-security` (6/6), `verify-onboarding-setup` (6/6), dual-OS `rust-check` |
| **15.5.0 (`AO-15F`)** | Integrated `verify-phase15-e2e`, 86th bundled skill, 7 specialist agent upgrades, docs & website catalog sync | [#433](https://github.com/ronnikc/agent-os-protocol/pull/433) | `a86ba8f` | `verify-phase15-e2e` (5/5), `verify-launch` (58/58), `verify-ui` (24/24), `verify-sdk-packages` (3/3) |

---

## Security & Compliance Invariants Verified

1. **Zero Secret / Zero Raw PII Leakage:** Federation offers, Marketplace packages, Compliance Evidence Packs, and SIEM streams all fail closed or redact raw API keys, wallet seeds, private keys, and raw national ID PII.
2. **Fail-Closed SSRF & Tamper Controls:** Cross-org federation endpoints and external OPA Policy-as-Code endpoints enforce HTTPS-only with private/metadata IP rejection; signed CIS-8004 Agent Cards, Marketplace packages, Escrow `verifierContractSha256`, and Compliance Evidence Packs fail closed on any modification.
3. **Compliance Disclaimer (R15-06):** Every exported Compliance Evidence Pack embeds the explicit `TECHNICAL EVIDENCE ARTIFACT ONLY` disclaimer clarifying that packs support formal audits and do not constitute automated legal certification.
4. **Strict Rootless Confinement:** `os-native-strict` refuses execution with `OS_SANDBOX_BACKEND_UNAVAILABLE` and OS install guidance whenever the native backend (`sandbox-exec`, `bwrap`, or Win32 Job Object host) is absent, never silently downgrading.
5. **Catalog & Packaging Parity:** 86 bundled v1.1.0 skills (Domain 18) synced across `agent-os/sub-agents/skills/README.md`, `apps/website/index.html`, `README.md`, `docs/README.md`, `docs/security.md`, `CLAUDE.md`, and `apps/desktop/src-tauri/tauri.conf.json`.
