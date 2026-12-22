<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 41 | Content & Claim Sources (`v6.4.0`)

[Phase overview](README.md) · [Route Ledger](route-ledger.md) · [Website Coverage CSV](website-coverage-ledger.csv)

## 1. Canonical Data Sources (Zero Static / Hardcoded Drift)

| Domain | Canonical Source of Truth | Public Fields Allowed | Forbidden in Public Build |
|---|---|---|---|
| **142 Specialist Agents** | `agent-os-panel/agents-list.json` cross-checked with `agent-os/sub-agents/agents/` | `slug`, display name, cohort, plain-English role scope, assigned skills, team presets, GitHub source link | Internal system prompts, credentials, local config, fictional Lobby sample agents (`Nordic Shopper`, `Scout`, `Ledger`, `Proof`) |
| **142 Bundled Skills** | `agent-os/sub-agents/skills/README.md` + `SKILL.md` frontmatter/summaries | `slug`, name, category, summary, related roles vs assigned agents, GitHub source link | Unsanitized raw prompt templates or private instructions |
| **31 Curated Team Presets** | `agent-os-panel/presets.json` | Preset ID, name, summary, member agent slugs (validated in CI) | Unverified/missing member references |
| **Developer Quickstart & Engines** | `package.json` (`engines`, `scripts`), `package-lock.json`, `README.md`, `docs/getting-started.md`, `docs/lobby-hosting.md`, `bin/agent-os.mjs`, `apps/website/server.ts`, `packages/lobby-server/src/server.ts`, `deploy/Dockerfile.lobby-all-in-one` | Exact commands, `Node.js 22.19.0+`, `npm ci`, ports (`4800`, `4730`, `4810`, `4802`), pinned Docker tag, stop/recovery steps | Stale `Node 20+` claims; unpinned `:latest` Docker examples; conflating local preview with public deployment |
| **Desktop Downloads & Signing** | Verified GitHub Release publication evidence & SHA-256 manifests | Platform, arch, package type, exact released version, checksum coverage, honest signing/notarization/updater status | Future unshipped release numbers, bundled LLM claims, concealed missing attestations, OS security-bypass instructions |
| **Concordium & Trust Evidence** | `/verify/`, `/mainnet-proof`, `docs/phase-37/` & `docs/phase-38/` evidence ledgers | Scoped, dated, environment-labeled proofs distinguishing registration, delegation, settlement, sponsorship, delivery, entitlement, recovery, availability, and acceptance | Conflating one proof with another; claiming live escrow, unverified device qualification, or third-party endorsement |

## 2. Explicit Discrepancies Identified at Planning Time (Must Resolve Before Shipping)

1. **Stale Node version copy (Sprint `41.0.7`):** Current `apps/website/index.html` states `Node 20+`, whereas `package.json` (`engines`) and setup guides require **`Node.js 22.19.0` or later**. Correct stale copy everywhere and document why fresh clones run `npm ci`.
2. **Catalog source mismatches (Sprint `41.0.2`):**
   - The skill index associates `create-loop` and `train` with roles even though `agent-os-panel/agents-list.json` gives neither a default assignment.
   - Skill tags for `audit-trail-verification` and `review-reception` include `compliance`, which has no matching role slug in the 142-agent roster.
   - **Resolution rule:** Preserve descriptive search terms, explicitly distinguish **Related roles** from **Assigned skills**, resolve canonical labels with maintainers in `41.0.2`, never generate a broken profile link, and never infer runtime authority from a descriptive skill association.
3. **Visual Tour historical screenshots (Sprint `41.0.2` / `41.0.8`):** The 16 product tour screenshots (`panel-*.png`, `lobby-marketplace.png`) + `live-identity.png` in `apps/website/images/` capture historical pre-6.x UI. Production `6.4.0` must replace them with accurate captures of the shipped `6.1.0`–`6.3.0` surfaces and current descriptions — never restoring any retired classic interface.
4. **Skip-to-content link in prototype (Sprint `41.0.1`):** Browser audit of the revised Website Lab found `.skip64` rendered with empty text/href; production Sprint `41.0.1` must ship a complete, keyboard-tested `<a class="p38-skip-link" href="#main-content">Skip to main content</a>`.
