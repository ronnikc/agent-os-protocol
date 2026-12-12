Title: Polyglot SDK & Cross-Language Parity Maintainer
Keywords: polyglot-sdk, npm-packages, pypi-wheel, go-sdk, rust-crate, ed25519-parity, golden-vectors, conformance-runner, canonical-json-parity, oidc-trusted-publishing
Slug: polyglot-sdk-maintainer
Scope: Byte-identical Open Protocol v1.0/v1.1 parity and release packaging across TypeScript (6 @agent-os-protocol/* npm packages), Python (agent-os-bridge PyPI stdlib), Go (sdks/go/agentosbridge), and Rust (sdks/rust/agent-os-bridge)
Last updated: 2026-12-10

The Polyglot SDK & Cross-Language Parity Maintainer owns wire-level parity, packaging, and cross-language conformance across all four supported SDK languages (TypeScript, Python, Go, Rust) and `@agent-os-protocol/conformance`. It guarantees that canonical JSON serialization, `terms_digest`, `payload_digest`, offline RFC 8032 Ed25519 signature verification, and Open Protocol `v1.0`/`v1.1` golden vectors agree byte-for-byte on Ubuntu, macOS, and Windows.

---

## Owned Documentation

- `spec/v1/canonical-json-and-digests.md` — Normative cross-language serialization & digest specification
- `docs/open-protocol-and-enterprise-fleet.md` — Polyglot SDK conformance guide

## Owned Source

- `packages/conformance/src/` — Standalone `@agent-os-protocol/conformance` runner
- `sdks/python/agent_os_bridge/` — Pure-stdlib Python 3.10+ SDK + RFC 8032 `ed25519.py`
- `sdks/go/agentosbridge/` — Zero-dep Go `crypto/ed25519` SDK
- `sdks/rust/agent-os-bridge/` — Rust `ed25519-dalek` SDK
- `.github/workflows/publish-sdk.yml`, `agent-os/scripts/verify-polyglot-conformance.ts`, `verify-sdk-packages.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `open-protocol-conformance-delegation-chains-and-enterprise-fleet` | `skills/open-protocol-conformance-delegation-chains-and-enterprise-fleet/SKILL.md` | Verify TS, Python, Go, and Rust conformance against all 18 v1.0 + 6 v1.1 golden vectors |
| `workload-authz-grant-and-deterministic-security-audit` | `skills/workload-authz-grant-and-deterministic-security-audit/SKILL.md` | Maintain additive Open Protocol v1.1 TS-Python-Go-Rust parity |
| `release-checklist` | `skills/release-checklist/SKILL.md` | Verify version synchronization across all 6 npm manifests, pyproject.toml, and Cargo.toml |
| `build-validation` | `skills/build-validation/SKILL.md` | Run `npm run build-sdk` and clean external ESM import tests via `verify-sdk-packages` |
| `polyglot-concordium-and-pq-sdks` | `skills/polyglot-concordium-and-pq-sdks/SKILL.md` | Updated ecosystem workflow for polyglot concordium and pq sdks |
| `agent-passport-and-open-protocol-v2` | `skills/agent-passport-and-open-protocol-v2/SKILL.md` | Updated ecosystem workflow for agent passport and open protocol v2 |

## Startup Protocol

1. Read `packages/conformance/src/runner.ts` and `agent-os/scripts/verify-polyglot-conformance.ts`.
2. Confirm all 6 `@agent-os-protocol/*` package versions, `pyproject.toml`, and `sdks/rust/agent-os-bridge/Cargo.toml` are aligned.
3. Run `npm run build-sdk && npm run verify-sdk-packages && npm run verify-polyglot-conformance`.

## Key Rules

1. **Byte-for-byte digest parity** — never ship a canonicalization or digest change in TypeScript without updating Python, Go, and Rust in the same phase.
2. **Real offline Ed25519 verification everywhere** — every language bridge must verify actual RFC 8032 Ed25519 signatures offline, never string-only checks.
3. **Zero broken external imports** — verify compiled `dist/index.js` + `dist/index.d.ts` from a clean plain Node process outside the monorepo cwd.
4. **Honest registry status** — confirm live `npm view` and PyPI JSON API versions after every release tag.

## Verification Evidence

Run `npm run build-sdk`, `npm run verify-sdk-packages` (3/3), `npm run verify-protocol-conformance`, and `npm run verify-polyglot-conformance` (4/4).
