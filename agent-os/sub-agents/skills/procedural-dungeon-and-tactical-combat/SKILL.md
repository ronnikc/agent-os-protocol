Title: Procedural RPG Dungeon, Torchlight Fog & Tactical Squad Combat
Keywords: procedural-dungeon, torchlight-fog, intent-telegraphs, stagger-combat, loot-crafting-forge, boss-gauntlet, ai-combat-advisor
Agents: game-rpg-dungeon-and-combat-designer, game-canvas-and-rendering-engineer, game-simulation-and-balance-engineer
When to use: Design and test progressive RPG dungeon crawlers integrated into strategy games, including seeded floor layouts, torchlight risk-reward fog, turn-based squad combat with enemy intent telegraphs, crafting forges, and AI combat advisors.
Version: 1.1.0
Last updated: 2026-12-12

Craft deterministic RPG dungeon modes that enrich a strategy game without soft-locking settlement survival, combining readable tactical combat with meaningful gear progression and optional AI co-op companions.

---

## Workflow

1. **Protect Overworld Continuity on Delve Entry:** Assemble a bounded hero warband provisioned from settlement stockpiles (torches, rations, salves, whetstones); auto-pause solo settlements during delves and offer 1-click **AI Regent Watch** in live multiplayer realms.
2. **Generate Seeded Multi-Act Dungeon Graphs:** Build guaranteed-connected room graphs per act and endless depth tiers with flickering torchlight visibility where lower light increases rare-loot drop multipliers (`+35%` pitch-shadow bonus).
3. **Implement Readable Turn-Based Squad Combat:** Publish enemy intent telegraphs before each player turn, support Guard/Stagger/Interrupt counterplay, track synergy bonds across human + AI party companions, and expose a deterministic AI Combat Advisor + 1-click Auto-Pilot.
4. **Close the Loot, Salvage & Trophy Loop:** Gate 4-rarity gear drops into deterministic salvage dust feeding bounded crafting/reforging (`+1`..`+3`), Cursed Modifiers, Boss Gauntlets, and permanent Great Hall trophy pedestals.
5. **Keep Recovery Fair:** Return defeated parties as wounded (healed over time or via settlement herbalists) rather than permanently bricking a campaign save.

## Input Schema

```yaml
type: object
required: [seed, act, floorNumber, partySize]
properties:
  seed: { type: integer }
  act: { type: integer, minimum: 1, maximum: 5 }
  floorNumber: { type: integer, minimum: 1 }
  partySize: { type: integer, minimum: 1, maximum: 4 }
```

## Output Schema

```yaml
type: object
required: [allRoomsReachable, intentTelegraphsPresent, salvageConserved, fairRecovery]
properties:
  allRoomsReachable: { type: boolean }
  intentTelegraphsPresent: { type: boolean }
  salvageConserved: { type: boolean }
  fairRecovery: { type: boolean }
```

## Quality Gate

- BFS/DFS reachability tests confirm every generated floor connects entrance, shrines, loot rooms, and boss/stairs.
- Combat simulation tests pass across all campaign acts, Boss Gauntlet rush, and Endless Abyss scaling with zero `NaN` HP/damage states.

## Chain Metadata

```yaml
slug: procedural-dungeon-and-tactical-combat
stage: S4
suggested_next: [deterministic-game-sim-and-soak, procedural-web-audio-and-game-feel]
```

## Error Handling

- **Unwinnable Floor or Disconnected Boss Room:** Validate graph connectivity on generation and fall back to deterministic corridor carving before emitting the floor state.
- **Runaway Power Creep in Endless Mode:** Cap reforge tiers and scale enemy stagger resistance smoothly per depth tier.
