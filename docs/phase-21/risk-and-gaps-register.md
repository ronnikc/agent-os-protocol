<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 21 Risk & Gaps Register (`v3.1.0`)

| ID | Risk / Gap | Severity | Mitigation in Phase 21 |
| :--- | :--- | :---: | :--- |
| **R21-01** | **Reactive rules bypassing governance gates or entering infinite trigger loops** | Critical | `ReactiveEngine` executes strictly *after* Stage 1 Mandate/Policy/OPA/Delegation checks and *before* LLM calls; mutating actions still require verified `DecisionReceipt`s, and every evaluation enforces hard `maxTicksPerEvent` + cycle detection (`REACTIVE_TICK_LIMIT_EXCEEDED`). |
| **R21-02** | **Self-compiled skills or self-improvement patches introducing regressions or silent privilege creep** | Critical | Fail-closed **Test-Before-Admit** gate requires 100% pass across extracted positive + regression fixtures, `TaskVerifierContract`, and static safety lint (`validateSkillRecord`); candidates are NEVER auto-activated without explicit human approval (and signed `DecisionReceipt` under `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`). |
| **R21-03** | **External ACP coding agents escaping workspace or spend bounds** | High | `AcpClientRuntimeAdapter` wraps every delegated ACP session in an attenuated `DelegationChain` (`maxDelegationDepth`, tool/origin subsets, `maxSpendUsd`), scrubs child env secrets via `buildSanitizedToolEnv()`, and sanitizes untrusted outputs through `InboundPromptFirewall`. |
| **R21-04** | **Mid-turn steering abused to widen agent scope without a new human signature** | High | `steerTaskRun` allows narrowing scope (`narrow_scope`) and safe redirection within the existing mandate; any attempt to widen tools, origins, or spend cap fails closed with `STEERING_SCOPE_WIDENING_FORBIDDEN` and demands a new signed `DecisionReceipt`. |
| **R21-05** | **Race condition during `HUMAN_INPUT_YIELD` corrupting workspace files or browser state** | High | Yield signals flip an atomic abort token checked before every commit/write boundary (`LocalSnapshotSandbox` / `CdpBrowserTransport`), cleanly rolling back uncommitted step mutations and checkpointing state within `< 100 ms`. |
| **R21-06** | **Local Model Service Manager SSRF or untrusted capability pack tampering** | High | `LocalModelServiceManager` restricts endpoints strictly to loopback hosts (`127.0.0.1`, `localhost`, `::1`); `agent-os install <pack>` verifies `agent-os-package/v1` SHA-256 digests and Ed25519 signatures offline before activating any pack. |
| **R21-07** | **Parked external dependencies (Concordium PLL & Concordium Website ID)** | Low (Parked) | Zero custom smart contracts written (stays PLL-ready via `PllEscrowTransport`); Website ID remains parked awaiting Concordium's official specification. |
