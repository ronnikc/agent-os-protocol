<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 16 Release Evidence (`v2.4.0`)

**Release Target:** `v2.4.0`  
**Status:** Verified across Sprints `16.0.0`–`16.5.0` (Dual-OS Ubuntu + Windows CI + Dual-OS Tauri Rust Check including live Win32 `CreateJobObjectW` kernel test).

---

## Sprint Merge & CI Matrix

| Sprint | Scope | PR | Merge Commit | Verification Gate |
| :--- | :--- | :---: | :---: | :--- |
| **16.0.0 (`AO-16A`)** | Live Kernel OS Sandbox Execution (`execConfinedProcess`, Win32 `CreateJobObjectW` FFI) & Per-Mandate Egress Refusal Ledger | [#436](https://github.com/ronnikc/agent-os-protocol/pull/436) | `834dec1` | `verify-live-os-sandbox` (4/4), `verify-os-sandbox` (4/4), `verify-local-sandbox-security` (6/6), dual-OS `rust-check` |
| **16.1.0 (`AO-16B`)** | Federated Marketplace Revocation, Proof-Backed Reputation & Pluggable x402 Facilitator Registry (incl. Opt-In Fizzl Mainnet/Testnet Presets) | [#437](https://github.com/ronnikc/agent-os-protocol/pull/437) | `021a355` | `verify-marketplace-reputation` (4/4), `verify-signed-marketplace` (4/4), `verify-receipt-commerce` (5/5) |
| **16.2.0 (`AO-16C`)** | HA Multi-Instance Postgres Lobby (`PostgresStateCoordinator` Advisory Fence + OCC), Pub/Sub Fanout & Enterprise OIDC/SAML SSO | [#438](https://github.com/ronnikc/agent-os-protocol/pull/438) | `4d8c54f` | `verify-ha-lobby-sso` (4/4), `verify-multi-user-lobby` (4/4) |
| **16.3.0 (`AO-16D`)** | Deterministic Trace-to-Eval Replay Lab (`agent-os eval replay`) & Evidence-Based Model Router | [#439](https://github.com/ronnikc/agent-os-protocol/pull/439) | `f6bc758` | `verify-eval-replay` (4/4), `verify-self-learning` (4/4), `verify-adaptive-harness` (5/5) |
| **16.4.0 (`AO-16E`)** | Built-In Mobile Companion PWA (`apps/lobby-web`), Short-Lived QR Pairing & Remote M-of-N Push-to-Sign Approvals | [#440](https://github.com/ronnikc/agent-os-protocol/pull/440) | `812938f` | `verify-mobile-companion` (4/4), `verify-ui` (24/24), `verify-in-app-signing` (4/4) |
| **16.5.0 (`AO-16F`)** | Integrated `verify-phase16-e2e`, 87th Bundled Skill, 7 Specialist Agent Upgrades & Website/Docs Catalog Sync | [#441](https://github.com/ronnikc/agent-os-protocol/pull/441) | `5fb7375` | `verify-phase16-e2e` (5/5), `verify-launch` (58/58), `verify-ui` (24/24), `verify-sdk-packages` (3/3) |

---

## Security & Non-Custodial Invariants Verified

1. **Kernel-Level Confinement & Egress Auditability:** Confined child processes strip host secrets (`OPENAI_API_KEY`, `CONCORDIUM_SEED`, `AWS_SECRET_ACCESS_KEY`); Win32 `CreateJobObjectW` + `SetInformationJobObject` verified live on `windows-latest`; blocked egress domains emit `SANDBOX_EGRESS_DENIED` into verified `.agent-os-audit.json` bundles.
2. **Protocol-Neutral Pluggable Facilitators:** `self-hosted` remains default; community presets (`fizzl-mainnet-sponsored` at `https://checkout.fizzl.eu`, `fizzl-testnet-sponsored` at `https://ccd-facilitator.fizzl.eu`) are strictly opt-in, SSRF-guarded, and support `/supported` `operator` metadata, `/transactions.json` memo reconciliation, and `429` cap fallback advice.
3. **Non-Custodial SSO & Mobile Co-Signing:** Bare Enterprise OIDC/SAML SSO tokens cannot approve signed actions (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`); Mobile Companion QR tokens are single-use (`409`) and time-bounded (`410`), enforcing `403 VOICE_CANNOT_SIGN`, `403 REMOTE_EXECUTION_DISABLED`, and zero `/api/` service-worker caching.
4. **Anti-Sybil Reputation & Secret-Free Evals:** Marketplace reputation counts at most one verified cryptographic buyer receipt per DID; `.agent-os-eval.json` exports fail closed (`SECRET_LEAK_BLOCKED`) on raw secrets and require explicit human approval before updating routing tables.
5. **Parked Dependency Preserved:** Concordium Website ID remains cleanly parked awaiting Concordium's official specification.
