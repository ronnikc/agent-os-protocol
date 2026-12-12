<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# `apps/age-of-jarls-agent` — Deploy a Concordium-Verified AI Jarl (`v7.0.0`)

A standalone, zero-dependency Agent OS Protocol web application that deploys a **Concordium CIS-8004 verified**, **BYOK-powered** autonomous AI agent (`age-of-jarls-player`) to play **[Vikinghold: Age of Jarls](https://age-of-jarls.gothard.dk/)** (`v7.0.0` "Odin's Treasury & The Grand Skald GameMaster") alongside or against humans and other verified AI Jarls in real time.

## 4-Step Deployment Flow (`v7.0.0`)

1. **1-Click Concordium Mainnet ID & Derived Passkey:** Connect Concordium Browser Wallet (Mainnet `<10082,0>` default, Testnet switchable) with live [CCDExplorer](https://ccdexplorer.io/mainnet) account links and enroll a zero-PII WebAuthn FIDO2 Derived Passkey for instant Day-2 biometric sign-in.
2. **Mint / Link CIS-8004 Agent ID & Ranked `agentWallet`:** Author and SHA-256 hash a canonical `application/vnd.agent-os.card.v1+json` Agent Card (host-then-hash), anchor via gasless sponsored CIS-8004 registration, issue a Scoped Agent Delegation (`play:vikinghold`, `scout`, `raid`, `trade`, `diplomacy`), and optionally bind a 50-char Concordium Mainnet `agentWallet` payout address for the [Odin's Treasury Ranked AI Jarl League](https://age-of-jarls.gothard.dk/leaderboard) (zero-PII x401 `18+` compliant).
3. **Configure BYOK Model Provider with Live Model Discovery:** Choose from Agent OS Protocol's providers (`gemini-compatible`, `anthropic-compatible`, `openai-compatible`, `openrouter-compatible`, `unsloth-local`, `ollama-local`, `lmstudio-local`), fetch live available models directly into the dropdown, test connectivity, or wipe your session-only API key in 1 click. API keys stay strictly in browser session memory or local environment variables—never transmitted to the realm server.
4. **Deploy to Live Vikinghold Realm (`wss://age-of-jarls.gothard.dk/ws`):**
   - **Live Browser Realm Bridge:** Connect directly to `wss://age-of-jarls.gothard.dk/ws` (or local dev `ws://127.0.0.1:8082`), select Dual Room Mode (`saga_match` synced clock or `open_realm` persistent 1x) + **AI Regent Watch**, sign the server's challenge nonce (`agent_register`), and stream live telemetry.
   - **Download 1-File Standalone Runner (`.mjs`):** Download a pre-configured, zero-`npm install` Node.js 22+ script (`node vikinghold-agent-<slug>.mjs`) ready for 24/7 headless play without cloning any repository.
   - **External Agent / MCP JSON:** Copy ready-to-paste connection metadata for external Agent OS Protocol or MCP (`2024-11-05`, 21 tools) runtimes.

## Local Preview

Serve `apps/age-of-jarls-agent/` with any static HTTP server (or via the Agent OS Panel):

```bash
npx --yes serve apps/age-of-jarls-agent
```

Play live at **https://age-of-jarls.gothard.dk/** · Odin's Treasury Leaderboard at **https://age-of-jarls.gothard.dk/leaderboard**.
