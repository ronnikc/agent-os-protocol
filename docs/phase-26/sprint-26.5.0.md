<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 26.5.0 — Interactive `/try/#pqc` Playground, 4-Language `v1.2` Conformance Matrix & Phase 26 E2E Gate (`AO-26F`)

[Phase 26 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Complete Phase 26 with an interactive browser demo of Hybrid Post-Quantum governance on `/try/#pqc`, an integrated end-to-end verification gate across all Phase 26 deliverables, complete user & auditor documentation, and `v3.7.0` release evidence.

## Deliverables

1. **Interactive `/try/#pqc` Playground Tab (`apps/website/try/index.html`):**
   - Add Tab 5 (**Hybrid Post-Quantum v1.2 — ML-DSA-65 + ML-KEM-768**) with `#pqc` deep-linking demonstrating:
     - Hybrid `Ed25519 + ML-DSA-65` receipt co-signing & tamper rejection.
     - `PQ_DOWNGRADE_REJECTED` when `requirePostQuantum: true` encounters a classical-only receipt.
     - Concordium `pqKeySha256` compact memo commitment + zero-PII HNDL check.
     - Honest side-by-side table showing what is quantum-resistant today vs. Concordium L1 consensus scope.
2. **Integrated Phase 26 E2E Gate (`agent-os/scripts/verify-phase26-e2e.ts`, wired into `npm run verify-all`):**
   - Runs end-to-end verification covering: (1) Open Protocol `v1.2` schemas & golden vectors; (2) real FIPS-204 `ML-DSA-65` & FIPS-205 `SLH-DSA-SHA2-128s` hybrid receipt/delegation/audit-bundle verification; (3) real FIPS-203 `X25519 + ML-KEM-768` hybrid key exchange + downgrade rejection; (4) hybrid `concordium-account + ML-DSA-65` verification + `ONCHAIN_PII_REJECTED`; (5) dynamic `getRuntimeVersion()` parity + `/try/#pqc` static checks.
3. **Documentation & Release Evidence:**
   - `docs/post-quantum-hybrid-governance.md`: Operator & auditor guide covering FIPS-203/204/205 migration, TLS `X25519MLKEM768` setup, Concordium L1 boundaries, and 4-language SDK snippets.
   - `docs/phase-26/release-evidence.md`: Exact CI logs, 4-language `v1.2` conformance matrix, and security audit results.
   - Update `apps/website/llms.txt` and `apps/website/news-posts.mjs` when cutting `v3.7.0`.

## Exit Criteria

- `npm run verify-phase26-e2e`, `npm run verify-all`, `npm run verify-ui`, `npm run verify-launch`, dual-OS Go/Rust checks, and all 4 security audits pass 100% green.
