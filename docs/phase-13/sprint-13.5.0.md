<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 13.5.0 — Phase 13 E2E Gate, Live Testnet Smoke Suite, npm OIDC & `v2.1.0` Release (`AO-13F`)

## Goal
Prove the entire Phase 13 stack end-to-end offline and against live Concordium Testnet, enable **npm OIDC Trusted Publishing** (alongside `NPM_TOKEN` fallback) for all 4 public `@agent-os/*` SDKs, ship the 84th bundled skill and updated specialist agents, sync all docs & website, and release **`v2.1.0`**.

## Deliverables
1. **Integrated Phase 13 E2E Gate (`agent-os/scripts/verify-phase13-e2e.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Runs deterministically offline on Ubuntu & Windows CI:
     - Import `.agent-os-setup.json` blueprint → verify live transport wrapper (mocked Mainnet/Testnet `/v1/global`, balances, Testnet faucet + Mainnet faucet fail-closed) → test configurable signer resolution (Desktop embedded wallet, explicit Chrome fallback, Remote Lobby Chrome default) → sign `DecisionReceipt` in-app with single-use confirmation token → run `TaskVerifierContract` (block `done` on fail → pass `done` on verified artifact) → verify recomputed revoked mandate logs `capability_refused` → export & verify `.agent-os-audit.json` containing receipts, verdicts, and refusals with zero leaked secrets → verify Ed25519-signed `latest.json` update feed.
2. **Opt-In Live Concordium Testnet Smoke Suite (`agent-os/scripts/verify-testnet-live.ts`, manual / `workflow_dispatch`):**
   - Strictly targets **Concordium Testnet** (`wallet-proxy.testnet.concordium.com` + `grpc.testnet.concordium.com:20000`), verifying live `/v1/ip_info`, `/v1/global`, live gRPC cryptographic parameters, and read-only account query health (never runs in offline `verify-all` so PR CI stays 100% deterministic).
3. **npm OIDC Trusted Publishing (`.github/workflows/publish-sdk.yml`):**
   - Enable npm Trusted Publishing via GitHub OIDC (`id-token: write`, `--provenance --access public`) with automatic fallback to `NPM_TOKEN` when configured, while continuing to attach all 4 `.tgz` tarballs (`@agent-os-protocol/protocol-core`, `@agent-os-protocol/lobby-client`, `@agent-os-protocol/concordium-commerce`, `@agent-os-protocol/local-wallet`) to every GitHub Release.
4. **84th Bundled Skill, Specialist Agent Upgrades & Docs/Website Sync:**
   - Add v1.1.0 skill `agent-os/sub-agents/skills/live-wallet-and-verifier-gated-execution/SKILL.md` (**84 bundled skills** total), registered in `agent-os/sub-agents/skills/README.md` and `apps/website/index.html`.
   - Upgrade specialist agents (`identity.md`, `security.md`, `frontend.md`, `developer-experience-engineer.md`, `lobby-architect.md`, `boss-agent.md`, `test.md`).
   - Publish `docs/phase-13/release-evidence.md`, update `docs/desktop-identity-wallet.md`, `README.md`, `docs/README.md`, `docs/security.md`, `CLAUDE.md`, `agent-os/STATE.md`, `apps/website/index.html`, and `CHANGELOG.md` → `chore/release-v2.1.0` PR → tag **`v2.1.0`** upon explicit operator approval.
