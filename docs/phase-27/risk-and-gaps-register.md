<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 27 Risk & Gaps Register (`R27-01`–`R27-08`)

| ID | Risk / Gap | Severity | Mitigation |
|---|---|---|---|
| `R27-01` | Chat/webhook notification adapters accidentally treated as signing authorities | Critical | Enforce `CHAT_NOTIFICATION_CANNOT_SIGN`: webhook/Slack/Discord adapters are strictly outbound notification links; `requestAndWaitForApproval()` accepts ONLY cryptographically verified `DecisionReceipt` objects. |
| `R27-02` | Framework adapter packages pulling heavy optional peer deps into core SDKs | High | Use zero-dependency structural interfaces in TypeScript and duck-typed protocols in Python; core `dependencies` remain minimal/empty (`npm audit` = 0, Python `dependencies = []`). |
| `R27-03` | SSRF via untrusted webhook URLs in `ApprovalChannelDispatcher` or `challenge.url` in `payGovernedX402` | Critical | Reuse strict HTTPS + private-IP/cloud-metadata blocklists (`169.254.169.254`, RFC1918, `localhost` unless opt-in dev) on all outbound URLs. |
| `R27-04` | Secret or PII leakage inside `ExecutionAttestation` tool-call or prompt digests | Critical | Never store raw prompts, tool args, or file contents in `ExecutionAttestation`—commit only SHA-256 digests and Merkle roots; verify zero raw secrets in `verify-execution-attestation`. |
| `R27-05` | Browser bundle bloat or CDN dependency when adding FIPS-204/205 verification to Auditor Portal & `/try/#pqc` | Medium | Bundle only `ml_dsa65` and `slh_dsa_sha2_128s` from `@noble/post-quantum` as a local static ESM asset with zero external CDN requests, verified offline by `verify-ui` and `verify-phase27-e2e`. |
| `R27-06` | Premature coupling to Concordium PLL (Jan 27) or live Fizzl `/delivery/:tx` (Dec 16) | Medium | Wire `payGovernedX402` against the locked `fizzl-fzdl-v1` offline vectors and `PllEscrowTransport` interface; defer live network smoke tests to Phase 28 (`AO-28D`). |
| `R27-07` | Runaway retry loops when a behavioral circuit breaker trips | High | Once `BehavioralCircuitBreaker` trips (`OPEN`), all subsequent calls fail closed immediately with `CIRCUIT_BREAKER_TRIPPED` in `< 1 ms` until explicitly reset. |
| `R27-08` | Unchecked `ExecutionAttestation` signature without PQ key pinning when `requirePostQuantum: true` | High | Reuse `verifyPqArtifactCosignature` with domain prefix `agent-os-pq-attestation-v1:`, `trustedPqKeyHashes`, `PQ_DOWNGRADE_REJECTED`, and `UNTRUSTED_PQ_SIGNER`. |
