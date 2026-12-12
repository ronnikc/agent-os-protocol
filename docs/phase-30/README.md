<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 30 (`v4.1.0`) — Live Governed Swarms, A2A/x402 Interop & Visual v4 Cockpit

> **Status:** Delivered in `v4.1.0` (`AO-30A` – `AO-30F`, PR #573)
> **Baseline:** `v4.0.1` (`Open Protocol v2.0`, `120 × 120 × 22` Specialist Roster)

## Strategic Goals

1. **Turnkey x402 Buyer-Proof Chain Verification (`AO-30A`):** Ship pluggable on-chain `ConcordiumNodeBuyerProofChainVerifier` adapters across TypeScript, Go, and Rust, plus `agent-os doctor --x402 --delivery <tx>` and a runnable seller/buyer interop starter kit for `x402-foundation/x402#4182`.
2. **Live `SwarmSessionRuntime` & Real-Time Mission Control (`AO-30B`):** Turn Mission Control from a visualization into a checkpoint-resumable parallel-wave DAG runner (`agent-os swarm run|resume|inspect|halt`) with per-node `DelegationChain` attenuation, `< 50 ms` Kill-Switch halts, branch forking, SSE telemetry, and signed `.agent-os-swarm-run.json` bundles.
3. **Google A2A Gateway & MCP Streamable-HTTP v2025 (`AO-30C`):** Bidirectional `A2A ↔ AgentPassport v2` gateway (`/.well-known/agent.json` + JSON-RPC task gating) and Streamable-HTTP session-resumable `McpGovernanceProxy` with WAG (`oauth-wag+jwt`) + per-tool `DelegationChain` attenuation.
4. **Visual v4 Panel Cockpit & Hosted Reference Apps Hub (`AO-30D`):** Expose Red-Team Arena, NL-to-Policy Compiler, AgentPassport v2 Inspector, Autonomous RFQ Monitor, and Live Swarm Controls visually in the Panel via loopback `/api/ops/*` routes, and host `apps/age-of-jarls-agent/` live at `/apps/age-of-jarls/`.
5. **OpenTelemetry GenAI Conventions & Reproducible v4 Benchmarks (`AO-30E`):** Emit official OTel `gen_ai.*` + `agent_os.governance.*` spans, Prometheus governance counters, and a reproducible `npm run benchmark-v4` suite published to `docs/benchmarks.md`.
6. **4-Language `Open Protocol v2.0` Vector Parity & `agent-os demo` (`AO-30F`):** Verify `AgentPassport` v2 and `ExecutionAttestation` v1.2 byte-identically across TypeScript, Go, Rust, and Python with shared `spec/v2/vectors/`, 3 runnable starter kits, and a single-command 60-second `agent-os demo`.

## Sprint Matrix & Verification Gates

| Sprint | Key Modules | Verification Gate |
|---|---|---|
| `AO-30A` | `packages/concordium-commerce/src/x402-buyer-proof-chain-verifier.ts`, Go/Rust adapters, `examples/x402-buyer-proof-interop/` | `npm run verify-x402-chain-verifier` |
| `AO-30B` | `packages/protocol-core/src/swarm-session-runtime.ts`, `agent-os swarm` CLI, `/api/ops/swarm/*` | `npm run verify-swarm-session-runtime` |
| `AO-30C` | `packages/governance-bridge/src/a2a-gateway.ts`, upgraded `mcp-proxy.ts`, `examples/a2a-governed-gateway/` | `npm run verify-a2a-and-mcp-v2025` |
| `AO-30D` | `apps/panel/js/v4-cockpit.js`, `/api/ops/{redteam,policy/compile,passport/inspect,rfq/simulate,swarm/*}`, `apps/website/apps/age-of-jarls/` | `npm run verify-v4-panel-cockpit` |
| `AO-30E` | `packages/protocol-core/src/otel-genai.ts`, `scripts/benchmark-v4.ts`, `docs/benchmarks.md` | `npm run verify-otel-genai-and-benchmarks` |
| `AO-30F` | `spec/v2/vectors/`, Go/Rust/Python `v2_artifacts`, `examples/swarm-mission-control-demo/`, `agent-os demo` | `npm run verify-phase30-e2e` |

## Hard Security Invariants (Non-Negotiable)

- **Fail-Closed Chain Verification:** `ConcordiumNodeBuyerProofChainVerifier` rejects unreachable nodes (`BUYER_PROOF_NODE_UNREACHABLE`), missing accounts (`BUYER_PROOF_ACCOUNT_NOT_FOUND`), inactive credentials (`BUYER_PROOF_CREDENTIAL_INACTIVE`), unaccepted IdPs (`BUYER_PROOF_ISSUER_NOT_ACCEPTED`), unbound keys/CIS-8 registrations (`BUYER_PROOF_BINDING_MISMATCH`), and invalid ZKP presentations (`BUYER_PROOF_PRESENTATION_INVALID`) without ever falling back to structural-only acceptance.
- **Zero-Contract Concordium Core Escrow:** Agent OS Core escrow remains strictly `pll-ready-no-custom-contract` pending Concordium PLL mainnet launch.
- **No Custody & No Secret Leakage:** All OTLP exports, SwarmRun bundles, A2A Agent Cards, and Panel `/api/ops/*` responses redact secrets and never touch custodial private keys.
- **WAG Never Replaces Human Receipts:** Even with Streamable-HTTP MCP sessions and valid `oauth-wag+jwt` workload tokens, mutating tool calls require a human-signed `DecisionReceipt` (`WAG_CANNOT_REPLACE_HUMAN_RECEIPT`).
