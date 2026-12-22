<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 41 | Execution Sequence & Release Gates (`v6.4.0`)

[Phase overview](README.md) · [Design Standard Migration](design-standard-migration.md) · [Testing Matrix](testing-matrix.md) · [Retirement Ledger](retirement-ledger.md)

## 1. Sequential Release Discipline

- `6.1.0` (Phase 38), `6.2.0` (Phase 39), and `6.3.0` (Phase 40) execute, undergo independent review, fix sprints, and publish independently in order.
- Phase 41 (`6.4.0`) implementation begins only after this planning PR is reviewed and upstream `6.1.0`–`6.3.0` releases/artifacts provide verified tokens, hosted Lobby/Panel endpoints, and desktop release metadata.
- Every implementation PR updates root [`DESIGN.md`](../../DESIGN.md) in the same PR whenever a reusable visual or interaction rule changes.

## 2. Sprint Dependency Graph & Checkpoints

```text
41.0.0 Route Inventory & Baseline (453-row ledger refreshed against repo + live deploy)
  └─> 41.0.1 Foundations & Navigation (apply DESIGN.md, 11-item nav, 320px GitHub, skip link, no-JS HTML)
        └─> 41.0.2 Homepage & Canonical Catalog Discovery (142 agents / 142 skills / 31 teams generator)
              └─> [CHECKPOINT A]
                    ├─> 41.0.3 Public Lobby & Panel Continuity (6.2.0 gap reconciliation + return paths)
                    ├─> 41.0.4 Meeting & Demonstration Experience (<60s demo + isolated W64-06 what-if)
                    └─> 41.0.5 Creation & Commerce Continuity (/launch/, /services/, /marketplace/, /wallet)
                          └─> [CHECKPOINT B]
                                ├─> 41.0.6 Concordium & Evidence (/verify/, /mainnet-proof, partner demos)
                                └─> 41.0.7 Desktop Acquisition, Quickstart (Node 22.19.0+), Resources & News (53)
                                      └─> 41.0.8 Indexing, Accessibility & Final 6.x Legacy Deletion
                                            └─> [CHECKPOINT C]
                                                  └─> 41.0.9 Independent Review, Fix Sprint & Delivery Handoff
```

### Checkpoint A {#checkpoint-a}
**After Sprint `41.0.2`:** Walk from a search result, the homepage, and a direct bookmark to the intended task (`W64-01`, `W64-15`, `W64-18`, `W64-19`). Confirm every old destination in `website-coverage-ledger.csv` has an explicit owner and automated test. Independent visual review against root `DESIGN.md`.

### Checkpoint B {#checkpoint-b}
**After Sprint `41.0.5`:** Demonstrate one public journey (`W64-02`), one creator journey (`W64-07`), and one recovery journey (`W64-04`/`W64-08`) at both laptop (`1366×768`) and phone (`390×844`) sizes. Recheck `/panel` and `/panel/` with cold caches (`W64-03`). Independent visual review against root `DESIGN.md`.

### Checkpoint C {#checkpoint-c}
**After Sprint `41.0.8`:** Independently compare the redesigned website and hosted continuity against the live deployment and both `6.4.0` Experience Labs. Verify complete installed and hosted legacy retirement evidence (`W64-14`) and review every public claim (`W64-20`).

## 3. Delivery & Authorization Stop Gate

Sprint `41.0.9` consolidates all independent review findings into a focused fix sprint, retests every issue, verifies exact-head CI, artifact integrity, and post-deployment read-only browser journeys, and **STOPS** for explicit owner authorization before `v6.4.0` versioning, publication, or announcement.
