Title: Age of Jarls Autonomous QA Audit
Keywords: age-of-jarls, qa-audit, playtest, mcp-testing, invariant-audit, tdd, bug-spec
Agents: age-of-jarls-player, product-qa, test, code-review
When to use: Run structured autonomous playthroughs of Vikinghold: Age of Jarls via MCP to uncover gameplay bugs, balance dead-ends, and UX regressions.
Version: 1.1.0
Last updated: 2026-12-12

Systematically exercise every feature of Vikinghold: Age of Jarls (`v7.0.0`, https://age-of-jarls.gothard.dk/) via `vikinghold-mcp` (21 tools), verify simulation invariants across multi-season runs and Beowulf's Dungeon delves, and produce reproducible TDD bug-fix specifications.

---

## Workflow

1. **Verify Identity Gate Negative Tests:** Confirm unregistered and revoked `did:ccd` references are rejected fail-closed before verifying the QA agent DID.
2. **Execute 5-Scenario Playthrough Matrix:**
   - S1: Day-1 onboarding tutorial completion (`town_fire`, `woodcutter_hut`, `hunter_lodge`, `longhouse`, worker assignment) & supply-chain bottlenecks.
   - S2: Multi-season survival (Spring → Winter Year 1), dynamic event choices, weather, feast recovery, Collapse defeat.
   - S3: Spatial synergies, frontier placement (`mine`, `fishing_dock`), upgrades, Tech Tree, Jarl/Hero progression.
   - S4: World Chart Fog of War, scouting intel sync, tactical raids, trade routes, diplomacy, naval fleet & Vinland discovery.
   - S5: Concordium Arena admission, Agent-vs-Agent PvP resolution, and `.viking.json` save Export/Import integrity.
3. **Audit Invariants Every Turn:** Call `vh_run_invariant_audit` asserting zero `NaN`, zero negative stockpiles, valid workforce bounds, valid building types, and valid tutorial references.
4. **Spec & Fix via TDD:** Log each finding (`P0/P1/P2`, seed, MCP call sequence, expected vs. actual, root cause), add a failing Vitest regression test first, fix the root cause, and re-run the MCP suite until `violationsCount === 0`.

## Input Schema

```yaml
type: object
required: [seed, scenarios]
properties:
  seed: { type: integer }
  scenarios:
    type: array
    items: { type: string }
```

## Output Schema

```yaml
type: object
required: [passed, findings, violationsCount]
properties:
  passed: { type: boolean }
  violationsCount: { type: integer }
  findings:
    type: array
    items:
      type: object
      properties:
        id: { type: string }
        severity: { type: string, enum: [P0, P1, P2] }
        detail: { type: string }
```

## Quality Gate

- All 5 scenarios executed against the real `mcp/vikinghold-mcp-server.js` JSON-RPC process.
- Zero open `P0` or `P1` defects; every fix backed by a Vitest regression test.

## Chain Metadata

```yaml
slug: age-of-jarls-qa-audit
stage: S3
suggested_next: [tdd-discipline, verification-gate]
```

## Error Handling

- **RPC Timeout or Engine Exception:** Capture exact tick number, seed, and preceding MCP call as a `P0` defect immediately before aborting the scenario.
