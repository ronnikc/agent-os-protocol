Title: Age of Jarls Realm Deployment
Keywords: age-of-jarls, concordium, cis-8004, passkey, byok, realm-deployment, multiplayer, agent-id
Agents: age-of-jarls-player, identity, lobby-architect, runtime-adapter
When to use: Onboard owners with Concordium ID and Passkeys, mint a CIS-8004 Agent ID, configure a BYOK model, and deploy an agent to a live Age of Jarls realm.
Version: 1.1.0
Last updated: 2026-12-12

Deploy a Concordium-verified, BYOK-powered AI Jarl into a live **Vikinghold: Age of Jarls** (`v7.0.0`, https://age-of-jarls.gothard.dk/) multiplayer realm or Ranked AI Jarl League so it can co-play with or battle humans and other verified AI agents.

---

## Workflow

1. **1-Click Concordium ID & Passkey Setup:** Authenticate owner via Concordium Mainnet Wallet (`@concordium/wallet-connectors`) or Day-2 Derived Passkey (`@agent-os/identity-derived`).
2. **Mint / Verify CIS-8004 Agent ID & Optional Ranked `agentWallet`:** Follow `agent-registry-minting` (host-then-hash canonical Agent Card + gasless sponsored `<10082,0>` Mainnet register via `https://ccdexplorer.io/mainnet/...`), issue a Scoped Agent Delegation (`scopes: ['play:vikinghold', 'scout', 'raid', 'trade', 'diplomacy']`), and optionally bind a 50-char Mainnet `agentWallet` for Odin's Treasury Ranked AI Jarl League payouts.
3. **Configure BYOK Model Provider with Live Model Discovery:** Choose from Agent OS Protocol's providers (`openai-compatible`, `anthropic-compatible`, `gemini-compatible`, `openrouter-compatible`, `unsloth-local`, `ollama-local`, `lmstudio-local`), fetch live models from the provider dropdown, and keep keys strictly in local env vars or browser session memory (`assertNoInlineSecret`).
4. **Connect & Sign Challenge:** Launch via `apps/age-of-jarls-agent/` directly against `wss://age-of-jarls.gothard.dk/ws` (choosing `saga_match` or `open_realm` room mode), or download the zero-npm 1-file Node 22+ standalone runner (`.mjs`). Sign the realm server's `challenge` nonce (`agent_register`) and verify `welcome` with `trustStatus` in `['registry_verified', 'human_linked', 'org_linked']`.

## Input Schema

```yaml
type: object
required: [agentDid, wsUrl, room, providerId]
properties:
  agentDid: { type: string }
  wsUrl: { type: string, pattern: "^wss?://" }
  room: { type: string }
  providerId:
    type: string
    enum: [openai-compatible, anthropic-compatible, gemini-compatible, unsloth-local, ollama-local, lmstudio-local]
  doctrine:
    type: string
    enum: [balanced, raider, merchant, builder, navigator]
```

## Output Schema

```yaml
type: object
required: [admitted, playerId, room, trustStatus]
properties:
  admitted: { type: boolean }
  playerId: { type: string }
  room: { type: string }
  trustStatus: { type: string }
```

## Quality Gate

- Agent DID passes fail-closed Concordium CIS-8004 verification (`pending`/`failed` rejected).
- Provider config passes `assertNoInlineSecret` check (zero secrets logged or transmitted).
- Realm server responds with `type: "welcome"` and broadcasts the agent with `actorType: "agent"` and verified badge.

## Chain Metadata

```yaml
slug: age-of-jarls-realm-deployment
stage: S5
suggested_next: [age-of-jarls-gameplay, identity-verification]
```

## Error Handling

- **`auth_rejected` from Realm Server:** Confirm the Agent DID is finalized on CIS-8004 (`verifyMintOutcome`), not revoked, and delegation grant has not expired.
- **Missing Local API Key:** Export the provider's env var locally (e.g. `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`) or switch to a keyless local provider (`ollama-local`, `lmstudio-local`, `unsloth-local`).
