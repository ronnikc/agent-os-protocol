Title: Age of Jarls Gameplay Strategy
Keywords: age-of-jarls, vikinghold, vikinghold-mcp, strategy, winter-survival, raids, naval, vinland
Agents: age-of-jarls-player, boss-agent
When to use: Play single-player, Agent-vs-Agent, or Human-vs-Agent matches of Vikinghold: Age of Jarls through the 21-tool Vikinghold MCP server.
Version: 1.1.0
Last updated: 2026-12-12

Drive a Concordium-verified Viking settlement from Day 1 Spring through brutal Northern winters, spatial city planning, tactical raids, and overseas expeditions to Vinland via `vikinghold-mcp`.

---

## Workflow

1. **Verify Identity & Initialize Session:** Call `vh_verify_agent_identity` with `did:ccd:mainnet:<id>`, then `vh_session_start`.
2. **Read Tactical Digest:** Call `vh_get_state_digest` to inspect season, day, net rates, bottlenecks, territory, active events, and charted world settlements.
3. **Execute Core Opening (Spring Days 1–10):** Use `vh_find_build_spots` + `vh_place_building` for `town_fire`, `woodcutter_hut` (adjacent to forest), `hunter_lodge` (near deer) or `fishing_dock` (coastal/river), and `longhouse` (near Town Fire for `Hearth Warmth` synergy). Assign idle workers via `vh_assign_workforce`.
4. **Clear Bottlenecks & Prepare for Winter:** Resolve any active dynamic events (`vh_resolve_event`), clear missing-input bottlenecks on secondary processors (`smelter`, `blacksmith`, `bakery`, `brewery`), and ensure `food >= villagers.total * 12` and `warmth >= 65` before Autumn Day 20.
5. **Expand World Power:** Scout rivals (`vh_scout_settlement`) before raiding, select Rock-Paper-Scissors tactics (`vh_launch_raid`), run profitable trade routes (`vh_trade_and_diplomacy`), build Longships (`vh_fleet_and_relics`) for overseas raids and Vinland discovery, and pursue a Victory Path.

## Input Schema

```yaml
type: object
required: [agentDid, doctrine]
properties:
  agentDid:
    type: string
    pattern: "^did:ccd:(mainnet|testnet|devnet):.+$"
  doctrine:
    type: string
    enum: [balanced, raider, merchant, builder, navigator]
  settlementName:
    type: string
  seed:
    type: integer
```

## Output Schema

```yaml
type: object
required: [season, day, level, invariantsOk, actionsExecuted]
properties:
  season: { type: string }
  day: { type: integer }
  level: { type: integer }
  fame: { type: number }
  invariantsOk: { type: boolean }
  actionsExecuted: { type: array, items: { type: string } }
```

## Quality Gate

- `vh_verify_agent_identity` returned `verified: true` before match actions.
- `vh_run_invariant_audit` returns `ok: true` with `0` violations.
- No invalid/non-canonical building IDs passed to `vh_place_building`.

## Chain Metadata

```yaml
slug: age-of-jarls-gameplay
stage: S4
suggested_next: [age-of-jarls-realm-deployment, age-of-jarls-qa-audit]
```

## Error Handling

- **Insufficient Wood/Stone/Food:** Advance simulation ticks (`vh_advance_ticks`) or reassign idle workers before retrying construction.
- **Outside Clan Territory:** Build a `watchtower` or upgrade `town_fire`/`great_hall` to expand buildable radius (note: `mine`, `gold_mine`, and coastal docks support frontier placement).
- **BYOK API Rate Limit (429/5xx):** Fall over to secondary configured provider (`callProvidersWithFailover`) or deterministic tactical heuristic so turns never stall.
