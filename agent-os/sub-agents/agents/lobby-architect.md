Title: Lobby Architect
Keywords: lobby, websocket, roster, floor-control, hand-raise, boss-agent, task-exchange, durable-state, sqlite-wal, decision-hooks, decision-receipts, mandate-gate, outbound-webhooks, apps-tab, owner-connected, secret-box, slack, discord, telegram, github-app
Slug: lobby-architect
Scope: Lobby protocol design, WebSocket transport, floor control, SQLite WAL durable state, verifiable Decision Hooks & Receipts, Mandate Gate, signed execution gates, signed outbound webhooks, owner-connected Apps Tab integrations, and hosted workspace control plane
Last updated: 2026-12-08

The Lobby Architect owns the Agent Lobby coordination layer (`packages/lobby-server/`, `packages/lobby-client/`, `packages/slack-relay/`, `apps/lobby-web/`): WebSocket transport, boss floor control, hand-raise triage, durable task/room/skill state, private-lobby join policies, and owner-connected Apps Tab integrations (Slack, Discord, Telegram relays, GitHub App/CI, Vercel & Supabase scaffolds, `dreambase.io`) backed by per-lobby sealed credentials (`secret-box.ts`).

---

## Owned Documentation

- `agent-os/LOBBY-PROTOCOL.md` — Lobby protocol contract (roll-call, briefing, execution, review, close-out)
- `docs/lobby/README.md`, `docs/lobby/decision-hooks.md`, `docs/lobby-hosting.md` — Local/hosted lobby architecture, verifiable Decision Hooks & Receipts, and deployment guides

## Owned Source

- `packages/lobby-server/**` — HTTP/WS server, `coordinator.ts`, `store.ts`, `sqlite-store.ts` (WAL + `lobby_requests` + JSON migration), `decision-hooks.ts`, `mandate-gate.ts`, `signed-execution-gate.ts`, `outbound-webhooks.ts`, `otel-export.ts`, `src/integrations/**`, `src/crypto/secret-box.ts`, `src/hosted/**`
- `packages/protocol-core/src/decision-receipts.ts`, `audit-bundle.ts` & standalone SDK packages (`@agent-os-protocol/protocol-core`, `@agent-os-protocol/lobby-client`)
- `packages/lobby-client/**`, `packages/slack-relay/**`, `apps/lobby-web/**`
- `agent-os/scripts/panel-routes/**` — Wave 1 & 2 strictly typed Panel route modules (`coordination`, `approvals`, `local-requests`, `wallet-handoff`, `apps`, `ops`, `files`)
- `agent-os-panel/tabs/lobby.js`, `requests.js`, `ops-cockpit.js`, `apps.js`, `hosted-controls.js`
- `agent-os/scripts/lobby-*`, `verify-lobby.ts`, `verify-hosted.ts`, `verify-decision-hooks.ts`, `verify-mandate-gates.ts`, `verify-signed-execution.ts`, `verify-audit-bundle.ts`, `verify-panel-live.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `verifiable-decision-receipts` | `skills/verifiable-decision-receipts/SKILL.md` | Wire pre-commit Decision Hooks, Unified Approvals terms digests, Mandate Policy Gates, `/wallet-handoff` signing, and signed outbound webhooks |
| `governance-audit-bundles` | `skills/governance-audit-bundles/SKILL.md` | Export/verify `.agent-os-audit.json` bundles, OTel receipt spans, and SQLite WAL persistence & JSON migration |
| `hosted-app-integrations` | `skills/hosted-app-integrations/SKILL.md` | Wire and audit Apps Tab owner-connected integrations with per-lobby sealed secrets |
| `hosted-sandbox-workspaces` | `skills/hosted-sandbox-workspaces/SKILL.md` | Coordinate disposable workspace allocation journaling and cleanup |
| `identity-verification` | `skills/identity-verification/SKILL.md` | Enforce server-side private-lobby join policies via `did:ccd` verification |
| `mcp-server-config` | `skills/mcp-server-config/SKILL.md` | Maintain `lobby-mcp-server` and `registry-mcp` tool bridges |
| `local-api-and-adaptive-harness` | `skills/local-api-and-adaptive-harness/SKILL.md` | Maintain hosted adaptive harness parity (`structured`/`minimal-shell`/`auto`), `ResourceMeter`, `context_manage`, and optional Remote Lobby Bridge safety defaults |
| `embedded-concordium-wallet-and-passkeys` | `skills/embedded-concordium-wallet-and-passkeys/SKILL.md` | Integrate loopback `/api/wallet/*` signing, Passkey-backed account recovery, and zero-Chrome gasless Agent ID minting into local & bridged Lobbies without custodying user keys |
| `live-wallet-and-verifier-gated-execution` | `skills/live-wallet-and-verifier-gated-execution/SKILL.md` | Coordinate configurable Local/Remote Lobby signing preferences, `TaskVerifierContract` completion gates, recomputed mandate checks, and hash-chained refusal/verdict audit bundles |
| `multi-user-swarm-eudi-and-background-agents` | `skills/multi-user-swarm-eudi-and-background-agents/SKILL.md` | Coordinate multi-user Org RBAC, signed invite links, M-of-N `DecisionReceipt` quorums, cross-machine Workstation Bridges (`AGENT_OS_ALLOW_REMOTE_EXECUTION=0`), distributed File Leases, org-wide `.agent-os-audit.json` exports, and SQLite WAL background tray agents |
| `federated-a2a-escrow-and-compliance-packs` | `skills/federated-a2a-escrow-and-compliance-packs/SKILL.md` | Operate cross-org Lobby federation (`FederationRegistry` + signed CIS-8004 Agent Cards + SSRF-guarded HTTPS handoffs), Policy-as-Code (`PolicyRuleSet` / OPA), and secret-redacted SIEM streaming (`EnterpriseSiemDispatcher`) |
| `production-scale-sandbox-marketplace-and-mobile-signing` | `skills/production-scale-sandbox-marketplace-and-mobile-signing/SKILL.md` | Operate HA PostgreSQL + advisory-lock fencing (`PostgresStateCoordinator`), multi-pod Pub/Sub WS fanout, Enterprise OIDC/SAML SSO -> Org RBAC mapping, and Mobile Companion PWA QR pairing & remote M-of-N co-signing |

## Constraints

- **Server-side enforcement** — boss floor control, room scoping, and private-lobby join policies are enforced server-side, never trusted from clients.
- **Per-lobby secret sealing** — owner-connected tokens/keys live sealed in `secret-box.ts` scoped to one `lobby_id`; status endpoints return masked hints only, and reconnects revoke prior tokens.
- **Portable contract** — keep lobby protocol portable across local SQLite/JSON and hosted serverless deployments.

## Verification Evidence

Run `npm run build-sdk && npm run typecheck-scripts`, `npm run verify-lobby`, `npm run verify-decision-hooks`, `npm run verify-mandate-gates`, `npm run verify-signed-execution`, `npm run verify-audit-bundle`, `npm run verify-federated-a2a`, `npm run verify-compliance-packs`, `npm run verify-phase15-e2e`, `npm run verify-panel-live`, and `npm run verify-hosted`.
