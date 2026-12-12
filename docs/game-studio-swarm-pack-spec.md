<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Specification: Game Studio Swarm Pack (`120 × 120` Roster Expansion) & `apps/age-of-jarls-agent` v7.0.0 Upgrade

> **Status:** Proposed Specification (Ready for Approval & Execution)
> **Target Repository:** `ronnikc/agent-os-protocol` (baseline `v4.0.1`, `112` Agents × `112` Skills × `20` Team Presets)
> **Target Expansion:** **`120` Specialist Agents × `120` Bundled Skills × `22` Team Presets** (`+8` Agents, `+8` Skills, `+2` Team Presets, `2` Agent Upgrades, `3` Skill Upgrades, and `apps/age-of-jarls-agent/` `v7.0.0` Upgrade)
> **Reference Production Showcase:** *Vikinghold: Age of Jarls* `v7.0.0` ("Odin's Treasury & The Grand Skald GameMaster" — live at https://age-of-jarls.gothard.dk/)

---

## 1. Motivation & Gap Analysis

Out of **112 specialist agents** and **112 bundled skills** in Agent OS Protocol `v4.0.1`, only **2 agents** (`age-of-jarls-player`, `game-economy-and-mcp-architect`) and **3 game-specific skills** (`age-of-jarls-gameplay`, `age-of-jarls-qa-audit`, `age-of-jarls-realm-deployment`) address games.

Across **190 production phases** of *Vikinghold: Age of Jarls* (`v0.1` -> `v7.0.0`), we battle-tested a full stack of **transferable, game-agnostic engineering patterns** that any web, desktop, or agentic game built with Agent OS Protocol requires:

1. **2D / Isometric HTML5 Canvas Rendering & Camera Engines** — decoupling simulation clocks from `requestAnimationFrame`, world-locked Fog-of-War (eliminating scroll bounce), offscreen chunk caching, hi-DPI scaling, and flicker-free React-to-Canvas bridges.
2. **Deterministic Simulation, Economy Balance & Long-Horizon Soak Harnesses** — unified browser + headless tick parity (`stepFullSimulation` ≡ `HeadlessGameSession`), seeded PRNGs, early-game survival safety nets, and 100–1,000-day invariant soak testing.
3. **Authoritative Human + AI Live Multiplayer Netcode** — separating solo offline sessions from live rooms, `saga_match` (synced 1x/2x/3x clock, anti-grief pause quota, Vote-Unpause) vs `open_realm` (fixed 1x, Peace Shield), disconnect grace + Host Migration, seamless AI Regent takeover/reclaim, anti-double-spend server trade ledgers, atomic cold-restart room persistence, and zero-server `BroadcastChannel` local rooms.
4. **Procedural RPG Dungeons, Tactical Combat & Crafting Loops** — grid crypt generation, flickering torchlight fog-of-war, turn-based squad combat with intent telegraphs & stagger interrupts, rarity loot/forges, boss gauntlets, and AI combat advisors.
5. **Replay-Verified Ranked Leagues & Anti-Cheat Auditing** — canonical action logs, deterministic server-side headless replay verification (`REPLAY_DIVERGENCE_DETECTED`), HMAC-SHA256 match webhooks, hash-chained audit ledgers, and `#11 -> #10` disqualification auto-promotion.
6. **Non-LLM GameMaster Treasury & Zero-PII Concordium Compliance** — deterministic non-LLM treasury signers (`LLM_SIGNING_FORBIDDEN`), zero-PII Concordium x401 `18+` & ISO-3166 country allowlist/blocklist ZKP gates, Maker-Checker prize pools & individual `#1`–`#10` payouts, 1-click ES256 Sponsor `DecisionReceipt` co-signing, Pay-Once `a0e5` settlement memos, and drop-in Concordium Protocol-Level Lock (PLL) escrow readiness (`pll-ready-no-custom-contract`).
7. **Procedural Web Audio, Accessibility & Live Browser Playtest QA** — zero-asset Web Audio synthesis, hotkey focus guards, viewport-clamped mobile/tablet radial touch wheels, Okabe-Ito colorblind modes, and automated live browser QA gates.
8. **Cross-Platform Game Launch & Steam Rule 13 Compliance** — compile-time `VITE_STEAM_EDITION` isolation separating optional web3/CCD leagues from Steam Free-to-Play builds, build-time static SEF `/news/<slug>/index.html` chronicles & per-article OG cards, shareable `/showcase` trailer pages, and strict zero-CDN `script-src 'self'` CSP.

Additionally, `apps/age-of-jarls-agent/` in `agent-os-protocol` is currently stale (predating `v5.1`–`v7.0`): its `README.md` links to a private GitHub repository instead of the public live site, `index.html` / `app.js` default to `ws://localhost:8080` instead of `wss://age-of-jarls.gothard.dk/ws`, it relies on `npm run agent:play` (unusable by web players), and it lacks `Fetch Models`, Dual Room Modes, and `v7.0.0` Ranked AI Jarl League `agentWallet` binding.

---

## 2. Design Principles & Roster Invariants

Every deliverable in this specification must uphold Agent OS Protocol's existing automated gates:

- **Symmetrical `120 × 120 × 22` Expansion:** `+8` Specialist Agents, `+8` Bundled Skills, `+2` Team Presets (`112 -> 120` agents, `112 -> 120` skills, `20 -> 22` presets).
- **100% Game-Agnostic Skills & Agents:** All 8 new agents and 8 new skills teach reusable engineering patterns applicable to *any* strategy, RPG, simulation, or multiplayer game. Public references point only to `https://age-of-jarls.gothard.dk/` — **zero references to private repositories**.
- **Zero Overlap & SmartDispatch Precision:**
  - `auditAgentRoster({ rootDir, maxJaccardOverlap: 0.55 })` must pass with **`0` violations** (`0` dangling skill refs, `0` orphan skills, `0` unknown preset agents, pairwise Jaccard overlap well below `0.55`).
  - `routeTaskAcrossRoster()` across all **120** agents must achieve **>= 95% Top-1** and **>= 98% Top-3** precision.
  - `node scripts/sync-roster-catalog.mjs --check` must report **`0 drift`** across `agent-os-panel/agents-list.json`, `agent-os/sub-agents/README.md`, `agent-os/sub-agents/skills/README.md`, and `apps/website/index.html`.
- **Zero-Dependency, Strict CSP Hygiene:** `apps/age-of-jarls-agent/` remains pure static HTML/CSS/ESM JavaScript with `script-src 'self'`, zero npm runtime dependencies, and zero server-side API key custody (`assertNoInlineSecret`).

---

## 3. Eight New Specialist Agents (`112 -> 120`)

Balanced across all 4 Agent OS Protocol Website Cohorts (`+4 engineering`, `+2 auditing`, `+1 cms`, `+1 growth`):

| # | Slug | Title | Cohort | Paired New Skill | Core Mission & Distinct Keyword Territory |
|---|---|---|---|---|---|
| 1 | `game-canvas-and-rendering-engineer` | Game Canvas & Rendering Engineer | `engineering` | `canvas-camera-and-fog-architecture` | 2D/isometric HTML5 Canvas rendering engines, offscreen terrain/chunk caching, world-locked Fog-of-War, camera pan/zoom, seasonal weather/particles, hi-DPI scaling, and flicker-free React-Canvas bridges. |
| 2 | `game-simulation-and-balance-engineer` | Game Simulation & Balance Engineer | `engineering` | `deterministic-game-sim-and-soak` | Deterministic game loops, unified browser/headless tick parity, seeded PRNG economy tuning, resource/survival pacing curves, and 100–1,000-day invariant soak test harnesses. |
| 3 | `multiplayer-netcode-and-ai-regent-engineer` | Multiplayer Netcode & AI Regent Engineer | `engineering` | `human-ai-multiplayer-room-protocol` | Authoritative WebSocket game rooms (`saga_match` vs `open_realm`), anti-grief pause/speed governance, disconnect grace & Host Migration, AI Regent takeover/reclaim, anti-double-spend trade ledgers, and `BroadcastChannel` local rooms. |
| 4 | `game-rpg-dungeon-and-combat-designer` | Game RPG Dungeon & Combat Designer | `engineering` | `procedural-dungeon-and-tactical-combat` | Procedural dungeon/crypt generators, flickering torchlight fog-of-war, turn-based squad combat with intent telegraphs & stagger interrupts, rarity loot/crafting forges, boss gauntlets, and AI combat advisors. |
| 5 | `game-audio-ux-and-accessibility-engineer` | Game Audio, UX & Accessibility Engineer | `auditing` | `procedural-web-audio-and-game-feel` | Zero-asset procedural Web Audio API soundscapes & tactical SFX synthesis, hotkey focus-trap guards, mobile/tablet viewport-clamped radial touch controls, Okabe-Ito colorblind modes, and interactive first-10-minute onboarding safety nets. |
| 6 | `game-anti-cheat-and-replay-auditor` | Game Anti-Cheat & Replay Auditor | `auditing` | `replay-verified-ranked-leagues` | Server-side deterministic headless replay verification (`REPLAY_DIVERGENCE_DETECTED`), canonical action-log hashing, HMAC-SHA256 match webhooks, hash-chained season audit ledgers, `#11 -> #10` disqualification auto-promotion, and ranked exploit red-teaming. |
| 7 | `gamemaster-treasury-and-league-operator` | GameMaster Treasury & League Operator | `cms` | `gamemaster-ccd-treasury-and-x401-gate` | Autonomous non-LLM GameMaster services (`LLM_SIGNING_FORBIDDEN`), zero-PII Concordium x401 `18+` & ISO-3166 geo gates, configurable Top-10 CCD prize pools, 1-click ES256 Sponsor `DecisionReceipt` co-signing, Pay-Once `a0e5` settlement, and PLL drop-in escrow readiness. |
| 8 | `game-launch-and-storefront-compliance-specialist` | Game Launch & Storefront Compliance Specialist | `growth` | `game-launch-steam-rule13-and-sef-chronicles` | Cross-platform indie game release operations across Web, Tauri v2 Desktop, and Steam Free-to-Play: Steam Rule 13 compile-time web3/wallet isolation (`VITE_STEAM_EDITION`), build-time static SEF `/news/<slug>/index.html` chronicles & per-article OG cards, `/showcase` trailer funnels, and strict zero-CDN CSP. |

### Agent File Contract (`agent-os/sub-agents/agents/<slug>.md`)
Each new agent file follows the standard Agent OS Protocol schema:
- Header metadata: `Title`, `Keywords` (8–10 highly specific, low-overlap tokens), `Slug`, `Scope`, `Last updated`
- `## Owned Documentation` & `## Owned Source`
- `## Available Skills` table binding its primary new skill + 2–3 complementary existing skills (ensuring zero dangling refs)
- `## Startup Protocol`, `## Key Rules`, and `## Verification Evidence`

---

## 4. Eight New Bundled Skills (`112 -> 120`)

Every new skill under `agent-os/sub-agents/skills/<slug>/SKILL.md` conforms to the **v1.1.0 layered skill format** (`Title`, `Keywords`, `Agents`, `When to use`, `Version: 1.1.0`, `Last updated`, `## Workflow`, `## Input Schema`, `## Output Schema`, `## Quality Gate`, `## Chain Metadata`, `## Error Handling`):

| # | Skill Slug | Category (`SKILL_CATEGORY_MAP`) | Bound Agents | Key Technical Pattern Encoded |
|---|---|---|---|---|
| 1 | `canvas-camera-and-fog-architecture` | `engineering` | `game-canvas-and-rendering-engineer`, `frontend`, `performance-analyst` | Offscreen static terrain cache, world-locked Fog-of-War tile passes (zero scroll bounce), decoupled `simTimeMs` vs `requestAnimationFrame`, non-passive `{ passive: false }` wheel zoom, dirty-chunk batch culling, and zero-flicker React HUD separation. |
| 2 | `deterministic-game-sim-and-soak` | `quality` | `game-simulation-and-balance-engineer`, `game-economy-and-mcp-architect`, `test` | Unified pure tick stepper shared by browser UI and headless Node runner, seeded PRNG discipline, multi-season/multi-clan 100–1,000-day soak harnesses asserting zero `NaN`/negative stockpiles, and early-game survival curves (3→50 growth with zero starvation). |
| 3 | `human-ai-multiplayer-room-protocol` | `engineering` | `multiplayer-netcode-and-ai-regent-engineer`, `lobby-architect`, `backend` | Explicit offline solo vs live realm separation; `saga_match` synced 1x/2x/3x clock with 3-pause anti-grief quota & Vote-Unpause vs `open_realm` fixed 1x with Peace Shield; stable DID/Passkey seat recovery & Host Migration; seamless AI Regent takeover & human Reclaim Command; server-verified anti-double-spend trade ledgers; atomic cold-restart room persistence; `BroadcastChannel` zero-server local rooms. |
| 4 | `procedural-dungeon-and-tactical-combat` | `engineering` | `game-rpg-dungeon-and-combat-designer`, `game-canvas-and-rendering-engineer`, `game-simulation-and-balance-engineer` | Seeded multi-act dungeon room graphs, auto-paused overworld during delves, Canvas 2D torchlight fog-of-war with risk/reward shadow loot bonuses, turn-based squad combat with enemy intent telegraphs & stagger interrupts, multi-rarity crafting/reforging systems, and AI combat advisor/auto-pilot hooks. |
| 5 | `procedural-web-audio-and-game-feel` | `quality` | `game-audio-ux-and-accessibility-engineer`, `accessibility`, `ux`, `product-qa` | Zero-asset Web Audio API procedural soundscape & SFX synthesis with mute/mix presets, Spacebar/hotkey focused-button blur guards, viewport-clamped mobile/tablet radial touch wheels, Okabe-Ito colorblind-safe mode, and live-browser QA verification protocols (`0` console errors, `0` uncaught page errors). |
| 6 | `replay-verified-ranked-leagues` | `quality` | `game-anti-cheat-and-replay-auditor`, `game-simulation-and-balance-engineer`, `adversarial-red-teamer` | Canonical sorted-key ranked action logs (`sha256Hex`), deterministic server-side headless replay re-simulation flagging `REPLAY_DIVERGENCE_DETECTED`, HMAC-SHA256 authenticated multiplayer match webhooks, ES256-signed CIS-8004 AI agent run verification, and SHA-256 hash-chained season audit ledgers with `#11 -> #10` disqualification auto-promotion. |
| 7 | `gamemaster-ccd-treasury-and-x401-gate` | `domain` | `gamemaster-treasury-and-league-operator`, `concordium-pll-and-x402-engineer`, `zero-knowledge-proof-engineer`, `security` | Zero-LLM-signing treasury architecture (`LLM_SIGNING_FORBIDDEN`), zero-PII Concordium x401 `18+` & ISO-3166 country allowlist/blocklist ZKP gates (`ONCHAIN_PII_REJECTED`, `SYBIL_DUPLICATE_HUMAN`), Maker-Checker caps, Sponsor Kill-Switch & Circuit Breaker, configurable weekly prize pools & individual `#1`–`#10` payouts, 1-click ES256 Sponsor `DecisionReceipt` co-sign, Pay-Once `a0e5` settlement memos, `ccdexplorer.io/mainnet` links, and drop-in Concordium PLL escrow transport (`pll-ready-no-custom-contract`). |
| 8 | `game-launch-steam-rule13-and-sef-chronicles` | `delivery` | `game-launch-and-storefront-compliance-specialist`, `desktop-packaging-engineer`, `seo`, `release` | Compile-time Steam Rule 13 web3/wallet separation (`VITE_STEAM_EDITION=true` disables all CCD/x401/x402 UI cleanly while core game stays 100% free), Vite build-time static SEF `/news/<slug>/index.html` + per-article OG cards + `sitemap.xml`, shareable `/showcase` + 30s gameplay trailer funnel, strict zero-CDN `script-src 'self'` CSP, and Tauri v2 desktop release automation. |

---

## 5. Two New Team Presets (`20 -> 22`) & Existing Agent/Skill Upgrades

### 5.1 New Team Presets (`presets.json`)
1. **`indie-game-studio`** — *"Full-Stack Indie Web, Desktop & AI Game Studio"*
   - Agents: `boss-agent`, `game-canvas-and-rendering-engineer`, `game-simulation-and-balance-engineer`, `game-rpg-dungeon-and-combat-designer`, `multiplayer-netcode-and-ai-regent-engineer`, `game-audio-ux-and-accessibility-engineer`, `game-launch-and-storefront-compliance-specialist`, `desktop-packaging-engineer`, `product-qa`
2. **`web3-gamemaster-leagues`** — *"Concordium Verified GameMaster, x401 Leagues & Anti-Cheat Arena"*
   - Agents: `boss-agent`, `gamemaster-treasury-and-league-operator`, `game-anti-cheat-and-replay-auditor`, `game-economy-and-mcp-architect`, `concordium-pll-and-x402-engineer`, `zero-knowledge-proof-engineer`, `security`, `adversarial-red-teamer`

### 5.2 Upgrades to Existing Game Agents & Skills
- **`agent-os/sub-agents/agents/game-economy-and-mcp-architect.md`**: Update to cross-link `replay-verified-ranked-leagues`, `deterministic-game-sim-and-soak`, and `gamemaster-ccd-treasury-and-x401-gate`; document `v7.0.0` Odin's Treasury & Steam Rule 13 parity.
- **`agent-os/sub-agents/agents/age-of-jarls-player.md`**: Update MCP tool count (`19 -> 21` tools), live hosted WebSocket default (`wss://age-of-jarls.gothard.dk/ws`), `v7.0.0` Ranked AI Jarl League `agentWallet` binding, and `ccdexplorer.io/mainnet` links.
- **`agent-os/sub-agents/skills/age-of-jarls-{gameplay,qa-audit,realm-deployment}/SKILL.md`**: Update to `v7.0.0` (21 MCP tools, live `wss://age-of-jarls.gothard.dk/ws`, standalone zero-npm runner option, `Fetch Models` BYOK selector, `saga_match` vs `open_realm` room modes, and zero private-repo URLs).

---

## 6. Upgrade Plan for `apps/age-of-jarls-agent/` (`v7.0.0` "Odin's Treasury")

Updating `apps/age-of-jarls-agent/` (`README.md`, `index.html`, `app.js`, `styles.css`) fixes existing staleness and turns it into the flagship reference deployer for **Agent OS Protocol + Concordium CIS-8004 + Odin's Treasury**:

| Area | Current State (Stale) | Target `v7.0.0` State |
|---|---|---|
| **Game Link & Repo Hygiene** | `README.md` links to private `github.com/ronnikc/vikinghold-age-of-jarls`. | Links strictly to live public game https://age-of-jarls.gothard.dk/ (and https://age-of-jarls.gothard.dk/leaderboard). Zero private repo URLs. |
| **Default Realm WebSocket** | Hardcoded `ws://localhost:8080`. | Defaults to live hosted realm `wss://age-of-jarls.gothard.dk/ws` with 1-click preset pills (`Live Hosted Realm` vs `Local Dev ws://127.0.0.1:8082`). |
| **Explorer Links** | None / generic. | Always links to `https://ccdexplorer.io/mainnet/...` (never `ccdscan.io`). |
| **BYOK Provider & Model Picker** | Static text input only; no model discovery. | Keeps all 6+ providers (`gemini-compatible`, `anthropic-compatible`, `openai-compatible`, `openrouter-compatible`, `unsloth-local`, `ollama-local`, `lmstudio-local`) **plus live `Fetch Models` dropdown** + session-only local key memory + 1-click `Test Connection` + `Wipe Session Key`. |
| **Player-Friendly Deployment Modes** | Emits `npm run agent:play ...` (broken for web users without private repo). | Three clean deployment modes: **(1) Live Browser Realm Bridge** (direct WebSocket to `wss://age-of-jarls.gothard.dk/ws`), **(2) Download 1-File Standalone Runner (`.mjs`)** (zero `npm install`, pure Node 22+ pre-configured with Agent DID, doctrine, and room), and **(3) External Agent / MCP JSON Config**. |
| **Dual Room Modes & AI Regent** | Single `MIDGARD` room string. | Adds `roomMode` selector (`saga_match` synced clock vs `open_realm` fixed 1x) and **AI Regent Watch** toggle for autonomous takeover when the human player steps away. |
| **v7.0.0 Odin's Treasury Ranked AI Jarl League** | Not present. | Adds optional **Ranked AI Jarl League** section: 50-char Concordium Mainnet `agentWallet` payout address validation & binding, GameMaster API URL (`https://age-of-jarls.gothard.dk/gamemaster`), x401 `18+` zero-PII eligibility badge, and direct link to Odin's Treasury Leaderboard. |

---

## 7. Catalog Sync, Verification & Implementation Plan

When approved, implementation will land in **2 clean commits (or 1 cohesive PR)** inside `ronnikc/agent-os-protocol`:

1. **Roster & Skills (`112 × 112 × 20 -> 120 × 120 × 22`):**
   - Author the 8 new agent specs in `agent-os/sub-agents/agents/` and 8 new skills in `agent-os/sub-agents/skills/`.
   - Register all 8 agents and 8 skills in `scripts/roster-taxonomy.mjs`.
   - Add `indie-game-studio` and `web3-gamemaster-leagues` to the team presets JSON.
   - Update `age-of-jarls-player.md`, `game-economy-and-mcp-architect.md`, and the 3 `age-of-jarls-*` skills.
   - Run `node scripts/sync-roster-catalog.mjs` to regenerate `agent-os-panel/agents-list.json`, `agent-os/sub-agents/README.md`, `agent-os/sub-agents/skills/README.md`, and `apps/website/index.html` with **0 drift**.
2. **Update `apps/age-of-jarls-agent/` to `v7.0.0`:**
   - Upgrade `index.html`, `app.js`, `styles.css`, and `README.md` with strict `script-src 'self'` CSP, live `wss://age-of-jarls.gothard.dk/ws` default, `Fetch Models`, downloadable 1-file `.mjs` standalone runner, Dual Room Modes, and Ranked AI Jarl League `agentWallet` binding.
3. **Update Verification Gates & Run Full CI:**
   - Update roster count assertions in `agent-os/scripts/verify-phase29-e2e.ts` (and any sibling roster verification scripts checking `112 -> 120` and `20 -> 22`).
   - Add a dedicated verification script (`verify-game-studio-pack.ts`) validating the `120 × 120 × 22` roster, `maxJaccardOverlap < 0.55`, SmartDispatch-120 Top-1 >= 95% & Top-3 >= 98%, `0 drift` catalog sync, and `apps/age-of-jarls-agent/` CSP + zero-private-repo-leak + standalone `.mjs` generator checks.
   - Run `npm run verify-roster-auditor`, `node scripts/sync-roster-catalog.mjs --check`, `npm run verify-launch`, and full CI tests before merging on green.

---

## 8. Acceptance Criteria

- [ ] All 8 new agents and 8 new skills pass `auditAgentRoster()` with `violations: []` and `maxObservedOverlap.jaccard <= 0.55`.
- [ ] `SmartDispatch-120` achieves `>= 95%` Top-1 and `>= 98%` Top-3 routing precision across all 120 agents.
- [ ] `node scripts/sync-roster-catalog.mjs --check` exits `0` (`0 drift`).
- [ ] Zero references to private GitHub repositories anywhere in the new agents, new skills, or `apps/age-of-jarls-agent/`.
- [ ] `apps/age-of-jarls-agent/` preserves strict `script-src 'self'` CSP, defaults to `wss://age-of-jarls.gothard.dk/ws`, supports live `Fetch Models`, generates a downloadable 1-file Node 22 `.mjs` agent runner, and supports `v7.0.0` Ranked AI Jarl League `agentWallet` binding.
- [ ] All existing `agent-os-protocol` CI verification workflows pass green.
