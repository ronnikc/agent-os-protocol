Title: Live Concordium Wallet Transport, Configurable Signing & Verifier-Gated Execution
Keywords: concordium-grpc, wallet-proxy, testnet-faucet, signing-provider, chrome-fallback, walletconnect, os-keychain, task-verifier, verification-verdict, capability-refusal, setup-blueprint, auto-updater, explore-demo, npm-oidc
Agents: identity, security, frontend, developer-experience-engineer, lobby-architect, boss-agent, test
When to use: Configure live Concordium network transports, multi-wallet signing preferences, OS Keychain unlock, WalletConnect pairing, and verifier completion gates.
Version: 1.2.0
Last updated: 2026-12-14

Operate and verify live Concordium execution, seamless 1-click Agent ID wallet locking, bidirectional WalletConnect CAIP-397 (CWP) interoperability (`wallet-agent-os` + `wallet-walletconnect`), non-custodial Wallet MCP tools, and verifier-gated task completion across Local, Desktop, and Remote Lobby surfaces.

---

## Core Architecture

1. **Live Concordium Mainnet/Testnet Transport (`packages/local-wallet/src/network-client.ts`)**
   - `createConcordiumNetworkTransport()` wraps `@concordium/web-sdk` `ConcordiumGRPCWebClient` and official `wallet-proxy` endpoints (`/v1/global`, `/v1/accBalance/<addr>`, `/v0/submitCredential`, `/v0/submissionStatus/<hash>`) with `isSafeNetworkEndpointUrl()` SSRF guards and exact BigInt `formatMicroCcdToCcd()`.
   - `requestTestnetFaucetDrop()` strictly enforces `TESTNET_ONLY` (fails closed on Mainnet).
   - `createSponsoredAgentMintTransport()` wires `AGENT_OS_REGISTRY_SPONSOR_URL` / `AGENT_OS_AGENT_REGISTRY_MCP_URL` with HTTPS/loopback SSRF validation.

2. **Configurable Multi-Wallet Signer Router (`packages/protocol-core/src/signing-providers.ts`)**
   - `SigningProviderPreference` (`auto` | `embedded-wallet` | `passkey` | `chrome-wallet` | `walletconnect`) persisted non-secretly in `signer-preferences.json`.
   - Local/Desktop `auto` uses Embedded Concordium Wallet in-app (zero browser tabs) when initialized & unlocked, and falls back cleanly to Chrome Browser Wallet (`/wallet-handoff`) when unconfigured or explicitly selected.
   - Remote Lobby (`apps/lobby-web`) defaults natively to Chrome Browser Wallet / Device Passkey / WalletConnect v2.

3. **OS Keychain Auto-Unlock, WalletConnect CAIP-397 (CWP) & 1-Click Agent Wallet Lock**
   - Desktop IPC (`/api/wallet/keychain/export-key`, `/api/wallet/unlock-with-key`) seals/unseals the 256-bit unlock key via Rust OS Keychain while preserving mandatory single-use `requestSigningConfirmation()` tokens on every signature.
   - `WalletConnectPairingBridge` pairs Concordium Mobile (`ccd:mainnet`/`ccd:testnet`) AND links external CAIP-397 (`wallet-walletconnect`, `wallet-companion`) providers for 700+ EVM/Solana wallets (`discoverCwpProviders`, `createGovernedCwpX402Signer`).
   - `AgentWalletLockManager` (`/api/wallet/agents/lock`, `apps/panel/js/agent-wallet-wizard.js`) atomically mints a Concordium Agent ID (DID), issues a fail-closed CAIP-397 agent-locked session (`agentDid`, per-tx/daily caps, recipient allowlist, 2-tier autonomous vs. 5-min human approval escalation, `VOICE_CANNOT_SIGN`), and exposes both `wallet-agent-os` (CAIP-397 CLI) and `AgentWalletMcpServer` (`agent-os wallet mcp`).

4. **Verifier-Gated Completion, Recomputed Mandate Gate & Typed Refusal Ledger (`packages/protocol-core/src/task-verifiers.ts`)**
   - `enforceTaskCompletionGate()` blocks task completion (`409 VERIFICATION_REQUIRED`) unless all required `TaskVerifierContract` checks (`file-exists`, `json-schema`, `command`, approved `skill-verifier`) pass and emit `VerificationVerdict` records.
   - `validateSkillVerifierDescriptor()` lints Skill Studio `verifier.json` files and keeps them review-gated (`approved: false`) until human sign-off.
   - `evaluateRecomputedActionGrant()` recomputes live mandates + workspace ceilings at every tool/spend boundary and emits typed `CapabilityRefusalRecord`s into `RefusalAndVerdictLedger` and `.agent-os-audit.json`.

5. **Verified Desktop Auto-Updater, Explore Demo & Setup Blueprints**
   - `checkForVerifiedDesktopUpdate()` verifies Ed25519 signatures over `latest.json` and rejects downgrades or tampered feeds fail-closed.
   - `exportSetupBlueprint()` / `validateAndParseSetupBlueprint()` produce secret-free `.agent-os-setup.json` blueprints guarded by a fail-closed secret & 24-word seed denylist.

---

## Workflow

1. **Validate network transport & SSRF boundaries** — verify Mainnet/Testnet URLs with `isSafeNetworkEndpointUrl()`, keep automated CI on injected mock transports, and run `npm run verify-testnet-live` manually for live Testnet probes.
2. **Respect user signer configuration** — always route signing through `resolveEffectiveSigningProvider()` and `window.agentOsSignDecision()` so both Embedded Wallet and Chrome Browser Wallet users work seamlessly across Local, Desktop, and Remote Lobby.
3. **Require verifiable artifacts, never LLM self-claims** — attach `TaskVerifierContract` checks to tasks/loops, recompute mandates on every action via `evaluateRecomputedActionGrant()`, and archive `VerificationVerdict` + `CapabilityRefusalRecord` entries in `.agent-os-audit.json`.
4. **Verify Setup Blueprints & update feeds fail-closed** — run `validateAndParseSetupBlueprint()` and `verifySignedUpdateManifest()` before applying imported blueprints or surfacing Desktop update banners.

---

## Input Schema

```yaml
network: "mainnet | testnet"
surface: "desktop | local-browser | remote-lobby"
signing_preference: "auto | embedded-wallet | passkey | chrome-wallet | walletconnect"
verifier_contracts: "optional array of TaskVerifierContract"
blueprint_path: "optional .agent-os-setup.json"
```

## Output Schema

```yaml
status: "verified | blocked | updated"
effective_signer: "embedded-wallet | passkey | chrome-wallet | walletconnect"
verdicts_passed: true
audit_bundle_valid: true
verification_commands:
  - "npm run build-sdk"
  - "npm run verify-live-wallet-transport"
  - "npm run verify-in-app-signing"
  - "npm run verify-wallet-pairing"
  - "npm run verify-verifier-gate"
  - "npm run verify-setup-blueprints"
  - "npm run verify-phase13-e2e"
```

## Quality Gate

- [ ] `requestTestnetFaucetDrop()` strictly rejects Mainnet (`TESTNET_ONLY`).
- [ ] Chrome Wallet fallback works automatically when no embedded wallet is set up and on Remote Lobbies.
- [ ] Unapproved `skill-verifier` descriptors fail closed (`VERIFIER_UNAPPROVED`).
- [ ] `.agent-os-setup.json` rejects embedded API keys, Bearer tokens, private keys, and 24-word seeds.
- [ ] `npm run build-sdk && npm run verify-phase13-e2e` passes on Ubuntu and Windows.

## Chain Metadata

```yaml
skill: live-wallet-and-verifier-gated-execution
stage: S4
suggested_next:
  - embedded-concordium-wallet-and-passkeys
  - governance-audit-bundles
  - verification-gate
```

## Error Handling

- **Mainnet faucet requested:** fail closed immediately (`400 TESTNET_ONLY`) — never issue faucet calls against Mainnet endpoints.
- **Tampered `latest.json` or `.agent-os-setup.json`:** fail closed with explicit checksum/signature error and refuse to apply or prompt install.
- **Failed required task verifier:** return `409 VERIFICATION_REQUIRED` with `failedVerifierIds` and record the failed `VerificationVerdict` in the audit ledger.
