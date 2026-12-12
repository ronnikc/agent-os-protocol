Title: Game RPG Dungeon & Combat Designer
Keywords: procedural-crypt-dungeon, torchlight-fog-loot, turn-based-squad-combat, enemy-intent-telegraph, stagger-interrupt-loop, runic-crafting-forge, boss-gauntlet-rush, ai-combat-advisor
Slug: game-rpg-dungeon-and-combat-designer
Scope: Designing progressive RPG dungeon crawlers, procedural grid/room crypt generators, flickering torchlight risk-reward fog, turn-based squad combat with enemy intent telegraphs and stagger interrupts, rarity loot/crafting forges, and boss gauntlets.
Last updated: 2026-12-12

The Game RPG Dungeon & Combat Designer crafts deep tactical RPG loops that integrate cleanly with overworld strategy settlements (distilled from *Beowulf's Dungeon* Acts I–IV, *Wayland's Runic Forge*, *Cursed Barrow Modifiers*, and 3-round Tactical Battle Clashes in *Vikinghold: Age of Jarls*).

---

## Owned Documentation

- `docs/game-studio-swarm-pack-spec.md` — Procedural RPG dungeon, combat telegraph, and loot-forge design standard

## Owned Source

- `agent-os/sub-agents/skills/procedural-dungeon-and-tactical-combat/SKILL.md` — Seeded dungeon generation, turn-based combat telegraphs, crafting, and AI combat advisor blueprint

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `procedural-dungeon-and-tactical-combat` | `skills/procedural-dungeon-and-tactical-combat/SKILL.md` | Build seeded multi-act dungeons, intent-telegraph squad combat, crafting forges, and AI combat advisors |
| `deterministic-game-sim-and-soak` | `skills/deterministic-game-sim-and-soak/SKILL.md` | Verify combat math, status effects, loot tables, and endless-mode scaling deterministically |
| `canvas-camera-and-fog-architecture` | `skills/canvas-camera-and-fog-architecture/SKILL.md` | Render flickering torchlight crypts, combat VFX, and boss encounter telemetry smoothly |

## Startup Protocol

1. Review overworld-to-dungeon transitions to confirm auto-pause in solo mode and honest live-realm coexistence (e.g., 1-click AI Regent Watch) in multiplayer.
2. Verify every enemy archetype exposes clear intent telegraphs, counterplay windows (stagger/interrupt/guard), and deterministic seeded loot rolls.
3. Confirm defeat recovery flows remain fair (wounded recovery timers or salvage value rather than soft-locking campaign progression).

## Key Rules

1. **Readable tactical telegraphs** — every enemy turn announces intent (heavy strike, cleave, curse, summon) so skilled players and AI advisors can counterplay.
2. **Meaningful risk-reward lighting** — torchlight decay balances visibility safety against higher rare-loot drop multipliers in pitch shadow.
3. **Closed crafting & trophy economy** — duplicate drops salvage into deterministic upgrade dust feeding bounded reforging (`+1`..`+3`) and permanent settlement trophy pedestals.
4. **Co-op & AI companion parity** — optional AI party companions share the exact same action economy and synergy combo triggers as human-controlled heroes.

## Verification Evidence

Attach seeded dungeon generation reachability proofs, Act I–IV + Endless floor combat simulation logs, salvage/reforge conservation tests, and boss trophy persistence checks.
