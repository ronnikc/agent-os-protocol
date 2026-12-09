<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 17 Risk & Gaps Register (`v2.5.0`)

| ID | Risk / Gap | Severity | Mitigation in Phase 17 |
| :--- | :--- | :---: | :--- |
| **R17-01** | **Prompt injection inside live web pages hijacking Agent Browser Tool** | High | `@agent-os/browser-tools` wraps extracted DOM text through `InboundPromptFirewall`, enforces strict per-mandate origin allowlists, blocks `file://`/`javascript:`/private IPs, and requires verified human `DecisionReceipt`s before any form submit, checkout click, or mutation. |
| **R17-02** | **External Python/TS agent frameworks bypassing Agent OS approval or audit invariants** | High | `@agent-os-protocol/governance-bridge` and `agent_os_bridge` route every high-risk call through canonical `terms_digest` + verified `DecisionReceipt` checks on the Lobby/Panel server (server-side enforcement, never client-trusted). |
| **R17-03** | **5th public SDK breaking existing `verify-sdk-packages` or release tarball matrix** | Medium | Update `verify-sdk-packages.ts`, `tsconfig.json`, `publish-sdk.yml`, and `verify-launch` atomically in Sprint 17.1 so all 5 public SDKs compile, import in clean plain Node ESM, and pack `.tgz` cleanly. |
| **R17-04** | **Live Testnet/Fizzl network flakiness breaking CI** | Medium | Keep `verify-escrow-contract-spec` 100% deterministic and offline in `verify-all`; keep `verify-testnet-escrow-live` and `probe-public-services.mjs fizzl-*` strictly opt-in operator scripts. |
| **R17-05** | **Transitive `npm audit` upgrade introducing breaking changes** | Medium | Use targeted `overrides` / minor upgrades, run full `npm run build-sdk && npm run typecheck-scripts && npm run verify-all` across Ubuntu & Windows to confirm zero regressions. |
| **R17-06** | **Parked Concordium Website ID specification** | Low (Parked) | Kept cleanly parked until Concordium publishes its official Website ID specification. |
