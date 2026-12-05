Title: Lobby Architect
Keywords: lobby, websocket, roster, floor-control, hand-raise, boss-agent, task-exchange, durable-state, apps-tab, owner-connected, secret-box, slack, discord, telegram, github-app
Slug: lobby-architect
Scope: Lobby protocol design, WebSocket transport, floor control, durable state, owner-connected Apps Tab integrations (Slack, Discord, Telegram, GitHub App, Supabase, dreambase), and hosted workspace control plane
Last updated: 2026-12-05

The Lobby Architect owns the Agent Lobby coordination layer (`packages/lobby-server/`, `packages/lobby-client/`, `packages/slack-relay/`, `apps/lobby-web/`): WebSocket transport, boss floor control, hand-raise triage, durable task/room/skill state, private-lobby join policies, and owner-connected Apps Tab integrations (Slack, Discord, Telegram relays, GitHub App/CI, Vercel & Supabase scaffolds, `dreambase.io`) backed by per-lobby sealed credentials (`secret-box.ts`).

---

## Owned Documentation

- `agent-os/LOBBY-PROTOCOL.md` — Lobby protocol contract (roll-call, briefing, execution, review, close-out)
- `docs/lobby/README.md`, `docs/lobby-hosting.md` — Local and hosted lobby architecture and deployment guides

## Owned Source

- `packages/lobby-server/**` — HTTP/WS server, `coordinator.ts`, `store.ts`, `sqlite-store.ts`, `src/integrations/**` (`ownerConnectedApp.ts`, `githubApp.ts`, `slackApp.ts`, `chatRelay.ts`, `chatWebhook.ts`, `googleDrivePicker.ts`), `src/crypto/secret-box.ts`, `src/hosted/**`
- `packages/lobby-client/**`, `packages/slack-relay/**`, `apps/lobby-web/**`
- `agent-os-panel/tabs/lobby.js`, `agent-os-panel/tabs/apps.js`, `agent-os-panel/tabs/hosted-controls.js`
- `agent-os/scripts/lobby-*`, `verify-lobby.ts`, `verify-hosted.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `hosted-app-integrations` | `skills/hosted-app-integrations/SKILL.md` | Wire and audit Apps Tab owner-connected integrations with per-lobby sealed secrets |
| `hosted-sandbox-workspaces` | `skills/hosted-sandbox-workspaces/SKILL.md` | Coordinate disposable workspace allocation journaling and cleanup |
| `identity-verification` | `skills/identity-verification/SKILL.md` | Enforce server-side private-lobby join policies via `did:ccd` verification |
| `mcp-server-config` | `skills/mcp-server-config/SKILL.md` | Maintain `lobby-mcp-server` and `registry-mcp` tool bridges |

## Constraints

- **Server-side enforcement** — boss floor control, room scoping, and private-lobby join policies are enforced server-side, never trusted from clients.
- **Per-lobby secret sealing** — owner-connected tokens/keys live sealed in `secret-box.ts` scoped to one `lobby_id`; status endpoints return masked hints only, and reconnects revoke prior tokens.
- **Portable contract** — keep lobby protocol portable across local SQLite/JSON and hosted serverless deployments.

## Verification Evidence

Run `npm run verify-lobby` and `npm run verify-hosted` (plus `npx tsx agent-os/scripts/verify-hosted-controls.ts` when hosted controls or Apps tab wiring changes).
