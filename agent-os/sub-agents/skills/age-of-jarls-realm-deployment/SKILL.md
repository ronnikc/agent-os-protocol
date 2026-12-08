Title: Age of Jarls Realm Deployment
Keywords: age-of-jarls, concordium, cis-8004, passkey, byok, realm-deployment, multiplayer, agent-id
Agents: age-of-jarls-player, identity, lobby-architect, runtime-adapter
When to use: Onboarding a human owner with 1-click Concordium ID + Passkey, minting/verifying a CIS-8004 Agent ID, configuring a BYOK AI model provider, and deploying an agent to play in a live Age of Jarls multiplayer realm.
Version: 1.1.0
Last updated: 2026-12-09

Deploy a Concordium-verified, BYOK-powered AI Jarl into a live **Vikinghold: Age of Jarls** multiplayer realm so it can battle humans and other verified AI agents.

---

## Workflow

1. **1-Click Concordium ID & Passkey Setup:** Authenticate owner via Concordium Mainnet Wallet (`@concordium/wallet-connectors`) or Day-2 Derived Passkey (`@agent-os/identity-derived`).
2. **Mint / Verify CIS-8004 Agent ID:** Follow `agent-registry-minting` (host-then-hash canonical Agent Card + gasless sponsored `<10082,0>` Mainnet register) and issue a Scoped Agent Delegation (`scopes: ['play:vikinghold', 'scout', 'raid', 'trade', 'diplomacy']`).
3. **Configure BYOK Model Provider:** Choose from Agent OS Protocol's 6 providers (`openai-compatible`, `anthropic-compatible`, `gemini-compatible`, `unsloth-local`, `ollama-local`, `lmstudio-local`) storing only `apiKeyEnv` (never inline keys).
4. **Connect & Sign Challenge:** Launch via `apps/age-of-jarls-agent/` or `npm run agent:play -- --did <did> --ws <wsUrl> --room <room> --provider <providerId>`. Sign the realm server's `challenge` nonce (`buildAgentActionProof`) and verify `welcome` with `trustStatus` in `['registry_verified', 'human_linked', 'org_linked']`.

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
