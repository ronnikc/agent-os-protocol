Title: Deterministic Game Simulation Parity & Long-Horizon Soak Testing
Keywords: deterministic-simulation, headless-parity, seeded-prng, economy-soak, survival-balance, resource-conservation, upgrade-monotonicity
Agents: game-simulation-and-balance-engineer, game-economy-and-mcp-architect, test
When to use: Build a single pure simulation tick engine shared between browser gameplay and headless CI/replay runners, and verify multi-season survival and resource invariants across 100-to-1,000-day soak tests.
Version: 1.1.0
Last updated: 2026-12-12

Guarantee byte-identical browser and headless simulation outcomes, monotonic building upgrades, and starvation-free multi-season economy pacing across long-horizon soak suites.

---

## Workflow

1. **Unify the Simulation Stepper:** Route both browser UI ticks and headless Node/MCP sessions through a single pure `stepFullSimulation(state, world, rng)` module with zero hidden DOM or wall-clock dependencies.
2. **Inject Seeded PRNGs:** Replace unseeded `Math.random()` inside economy, weather, birth, and event transitions with a deterministic seeded PRNG (e.g., Mulberry32/LCG) so identical action logs always yield identical state hashes.
3. **Assert Tick-Level Invariants:** Verify every tick that all stockpiles are finite (`!Number.isNaN`, `>= 0`), population and workforce allocations stay within housing/worker bounds, and building upgrades (`Lv.1 -> Lv.2 -> Lv.3`) strictly increase net production.
4. **Run Multi-Tier Soak Suites:** Execute seeded survival campaigns covering early onboarding (`3 -> 50` population with zero starvation), 60-day multi-clan parity, 120-day 4-season full year, and 500–1,000-day endurance soaks with bounded log/event arrays.

## Input Schema

```yaml
type: object
required: [seed, days, clans]
properties:
  seed: { type: integer }
  days: { type: integer, minimum: 30, maximum: 2000 }
  clans: { type: array, items: { type: string } }
```

## Output Schema

```yaml
type: object
required: [browserHeadlessParity, violationsCount, finalPopulation, starvationDeaths]
properties:
  browserHeadlessParity: { type: boolean }
  violationsCount: { type: integer, maximum: 0 }
  finalPopulation: { type: integer }
  starvationDeaths: { type: integer, maximum: 0 }
```

## Quality Gate

- Browser stepper and `HeadlessGameSession` produce identical state digests across 30+ seeded ticks.
- Every soak test completes with `violationsCount === 0`, zero `NaN`/negative stockpiles, and bounded history arrays.
- Every balance or starvation bug is captured by a failing-first seeded regression test before fixing.

## Chain Metadata

```yaml
slug: deterministic-game-sim-and-soak
stage: S3
suggested_next: [replay-verified-ranked-leagues, tdd-discipline]
```

## Error Handling

- **Flaky Soak Runs Across Machines:** Audit for hidden `Date.now()` or unseeded `Math.random()` calls in event/raid/weather generators and inject explicit seed streams.
- **CPU Timeout During Parallel CI Suites:** Give 500–1,000-day soak tests explicit Vitest timeouts or keep per-tick array copies O(N) without quadratic cloning.
