<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Migration Guide: Agent OS Protocol `v3.x` → `v4.0.0`

**`v4.0.0` is a clean SemVer Major release** designed for frictionless upgrades: all archived `v1.0`, `v1.1`, and `v1.2` `DecisionReceipt`s, `DelegationChain`s, `ExecutionAttestation`s, and `.agent-os-audit.json` bundles remain **100% verifiable** across all four SDKs and the Browser Auditor Portal.

---

## 1. Breaking Security Changes (Action Required Only If Using Deprecated `v3.x` APIs)

### Go SDK (`sdks/go/agentosbridge`)
- **Removed:** Deprecated unpinned `VerifyDecisionReceiptEd25519(receipt, expectedTermsDigest)` (deprecated since `v3.6.0`).
- **Replace with:**
  - Pinned keys: `VerifyDecisionReceiptEd25519WithTrustedKeys(receipt, expectedTermsDigest, trustedKeys)`
  - Concordium on-chain root of trust (1 line): `concordium.NewMainnetVerifier().Verify(...)` via `sdks/go/agentosbridge-concordium`.

### Rust SDK (`agent-os-protocol-bridge`)
- **Removed:** Deprecated unpinned `verify_decision_receipt_ed25519(&receipt, expected_terms_digest)` (deprecated since `v3.6.0`).
- **Replace with:**
  - Pinned keys: `verify_decision_receipt_ed25519_with_trusted_keys(&receipt, expected_terms_digest, &trusted_keys)`
  - Concordium on-chain root of trust (1 line): `ConcordiumOnChainVerifier::mainnet().verify_decision_receipt(...)` via `agent-os-protocol-concordium`.

### Hybrid Post-Quantum Default on Newly Minted Receipts (`v4.0.0`)
- Newly constructed governance bridges default to **Hybrid Ed25519 + NIST FIPS-204 `ML-DSA-65`** when `@agent-os-protocol/pq-crypto` (or language companion) is present.
- Legacy classical-only peers can explicitly pass `{ allowClassicalOnly: true }` during transition; verification continues accepting `v1.0`/`v1.1`/`v1.2` classical receipts unless `requirePq: true` is configured.

### Runtime Baseline
- Node.js **22+ LTS** required for all TypeScript/JavaScript packages and CLI commands.
- Python **3.10+** (still 100% zero core runtime dependencies).
- Go **1.22+** (core `agentosbridge` remains 100% stdlib zero-dependency).
- Rust **2021 edition / 1.80+**.

---

## 2. Additive `v4.0.0` Upgrades (Zero Breaking Changes)

- **Open Protocol `v2.0` Conformance:** Run `npx @agent-os-protocol/conformance --v2.0` (add `--v1.0`, `--v1.1`, or `--v1.2` for historical regression suites).
- **Hardware FIDO2 / Passkey Receipts:** Opt in per policy rule with `requireHardwareUv: true` (`scheme: 'webauthn-fido2-es256'`).
- **`AgentPassport` v2:** Issue passports for existing CIS-8004 agents via `issueAgentPassport(...)` and inspect at `https://agent-os-protocol.com/verify`.
- **112 × 112 Roster:** Existing 100 agent IDs, 100 skill IDs, and 16 team presets remain 100% backward compatible; 12 new agents, 12 new skills, and 4 new presets are purely additive.
