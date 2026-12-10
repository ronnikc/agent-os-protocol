<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 25 Risk & Gaps Register (`v3.5.0`)

[Phase 25 README](README.md) · [Architecture Spec](architecture-spec.md)

---

| ID | Risk / Gap | Severity | Mitigation in Phase 25 | Verification Gate |
|---|---|---|---|---|
| `R25-01` | **Premature wiring against Fizzl's unlaunched `/delivery/:tx` & daily anchor** — Fizzl goes live Saturday, Dec 12; guessing live fields or node endpoints early risks rework or broken probes. | Medium | Explicitly park Fizzl live `/delivery/:tx` smoke test and daily mainnet anchor verification for a subsequent phase once Frits confirms a real production tx. Keep Phase 24's offline `fizzl-fzdl-v1` vector lock intact. | `npm run verify-payee-vop-and-delivery` |
| `R25-02` | **Policy Simulator false confidence (missing attack regressions)** — replaying only benign traces could mark a dangerously permissive policy as "safe". | Critical | Include Phase 22's adversarial attack fixtures by default in `simulatePolicyImpact()`, hard-code `POLICY_SIMULATION_WEAKENS_SECURITY` and `POLICY_CANNOT_BYPASS_HUMAN_RECEIPT` fail-closed guards, and require a signed `DecisionReceipt` before promoting any policy. | `npm run verify-policy-simulator` |
| `R25-03` | **Dynamic Team Composer over-provisioning agents or creating circular/unreviewed DAGs** — assembling too many agents wastes tokens and blurs accountability. | High | Cap default team size (`2..6` specialists), enforce pairwise Jaccard non-overlap among builders, run Kahn topological cycle check (`COMPOSER_DAG_CYCLE_DETECTED`), enforce budget conservation (`COMPOSER_BUDGET_OVERFLOW`), and require an independent `auditing` reviewer on high/critical goals (`COMPOSER_MISSING_REVIEWER`). | `npm run verify-team-composer` |
| `R25-04` | **`agent-os connect` corrupting user IDE configs or leaking secrets** — overwriting `.mcp.json` or `.claude/settings.local.json` carelessly can break developer setups or expose tokens. | High | Default to read-only `--dry-run` unified diff preview; create timestamped backups before `--apply` with instant `--restore`; scan generated payloads and fail closed on any secret/token literal (`CONNECT_SECRET_EXPOSURE_BLOCKED`). | `npm run verify-sarif-and-connect` |
| `R25-05` | **Cross-language drift in Open Protocol `v1.1` & `DelegationChain` (Go / Rust vs. TS / Python)** — subtle canonical JSON, timestamp, or attenuation differences break external verifiers. | Critical | Run identical `spec/v1/` and `spec/v1.1/` positive + negative golden vectors across all 4 languages in `verify-polyglot-conformance` on dual-OS CI and emit a machine-verified 4-Language Conformance Matrix. | `npm run verify-polyglot-conformance` · `npm run verify-delegation-chains` |
| `R25-06` | **`crates.io` publish job failing releases before team sets up `CARGO_REGISTRY_TOKEN`** — breaking the tag workflow when a new registry secret isn't configured yet. | Medium | Model `publish-rust` after `publish-sdks`: always run `cargo test --locked` + `cargo package --locked` and attach `.crate` to GitHub Release, check `crates.io` version idempotency, and skip live `cargo publish` gracefully with a clear warning if `CARGO_REGISTRY_TOKEN` is unset. | `.github/workflows/publish-sdk.yml` dry-run + `cargo package --locked` |
| `R25-07` | **`doctor --fix` or `memory compact` damaging vaults, mandates, or audit chains** — automated cleanup tools can accidentally delete sensitive state or break cryptographic hash chains. | Critical | Hard-code `DOCTOR_FIX_FORBIDDEN_TARGET` (never touch keys/vaults/env/mandates/receipts/audit bundles), default to `--dry-run`, and wrap `memory compact` in an atomic pre/post SHA-256 chain continuity check (`COMPACT_CHAIN_BREAK_PREVENTED`). | `npm run verify-self-healing-ops` |
| `R25-08` | **Website `/try/` v2 bundle bloat or mobile layout regressions** — embedding 100 agents + auditor + simulator in `/try/` could bloat page size or break mobile responsiveness. | Medium | Generate a compact JSON index (`< 25 KB`) for the 100-agent client-side router, keep all logic pure dependency-free ES modules + W3C WebCrypto (`connect-src 'none'`), and run mandatory Chromium visual QA at `1440×900` and `390×844`. | `npm run verify-ui` · `npm run verify-phase25-e2e` |

---

## Explicit Non-Goals for Phase 25
- No live Fizzl `/delivery/:tx` or Concordium mainnet daily anchor memo verification (parked until post-Saturday production launch).
- No custom Agent OS escrow smart contracts deployed on Concordium (core escrow stays `pll-ready-no-custom-contract`).
- No automatic pushing or modifying of user git remotes or external SaaS credentials from `agent-os connect` or `actions/agent-os-gate/`.
