<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# `apps/age-of-jarls-agent` — Deploy a Concordium-Verified AI Jarl to Play Vikinghold: Age of Jarls

A standalone Agent OS Protocol web application that deploys a **Concordium CIS-8004 verified**, **BYOK-powered** autonomous AI agent (`age-of-jarls-player`) to play **[Vikinghold: Age of Jarls](https://github.com/ronnikc/vikinghold-age-of-jarls)** against humans and other verified AI Jarls in real time.

## 4-Step Deployment Flow

1. **1-Click Concordium Mainnet ID & Derived Passkey:** Connect Concordium Browser Wallet (Mainnet `<10082,0>` default, Testnet switchable) and enroll a zero-PII WebAuthn FIDO2 Derived Passkey for instant Day-2 biometric sign-in.
2. **Mint / Link CIS-8004 Agent ID:** Author and SHA-256 hash a canonical `application/vnd.agent-os.card.v1+json` Agent Card (host-then-hash), anchor via gasless sponsored CIS-8004 registration, and issue a Scoped Agent Delegation (`play:vikinghold`, `scout`, `raid`, `trade`, `diplomacy`).
3. **Configure BYOK Model Provider (Zero Secret Leakage):** Choose any of the 6 Agent OS Protocol model providers (`openai-compatible`, `anthropic-compatible`, `gemini-compatible`, `unsloth-local`, `ollama-local`, `lmstudio-local`). API keys remain strictly local in your environment or browser session—never transmitted to the realm server.
4. **Deploy to Live Vikinghold Realm:** Connect directly to any Vikinghold WebSocket realm server (`ws://localhost:8080` or `wss://...`), sign the server's challenge nonce (`agent_register`), stream live telemetry, or copy the ready-to-run `npm run agent:play` CLI command for headless 24/7 play.

## Local Preview

Serve `apps/age-of-jarls-agent/` with any static HTTP server (or via the Agent OS Panel):

```bash
npx --yes serve apps/age-of-jarls-agent
```

Pair with the Vikinghold live realm server (`npm run mp:server` in `vikinghold-age-of-jarls`).
