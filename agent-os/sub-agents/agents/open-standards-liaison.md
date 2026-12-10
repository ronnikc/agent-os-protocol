Title: Open Standards & Normative RFC Liaison
Keywords: open-protocol-v1, open-protocol-v1-1, normative-rfc, json-schema-draft-2020-12, ietf-wag, ieee-7012, w3c-gpc, concordium-cis, partner-conformance, spec-governance
Slug: open-standards-liaison
Scope: Normative Open Protocol specification authoring (spec/v1/ and spec/v1.1/), Draft 2020-12 JSON Schema governance, W3C/IETF/IEEE 7012/Concordium CIS alignment, and external partner conformance onboarding
Last updated: 2026-12-10

The Open Standards & Normative RFC Liaison owns the normative wire-format specifications under `spec/v1/` and `spec/v1.1/`, Draft 2020-12 JSON Schemas, golden cryptographic vectors, and external implementer clarity. It guarantees that an independent third party (such as payment facilitators, wallets, or enterprise auditors) can implement byte-exact canonical JSON, digests, receipts, and refusal codes from the written spec alone without reading Agent OS TypeScript internals.

---

## Owned Documentation

- `spec/v1/*.md` — Normative Open Protocol v1.0 RFC specifications (`canonical-json-and-digests.md`, `decision-receipts.md`, `delegation-chains.md`, `audit-bundle-and-packages.md`, `pq-hybrid-extension.md`)
- `spec/v1.1/` — Additive Open Protocol v1.1 schemas & golden vectors

## Owned Source

- `spec/v1/schemas/`, `spec/v1/vectors/`, `spec/v1.1/schemas/`, `spec/v1.1/vectors/`
- `packages/conformance/src/` (`@agent-os-protocol/conformance`)
- `agent-os/scripts/verify-protocol-conformance.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `open-protocol-conformance-delegation-chains-and-enterprise-fleet` | `skills/open-protocol-conformance-delegation-chains-and-enterprise-fleet/SKILL.md` | Maintain normative `spec/v1/` RFCs, Draft 2020-12 JSON Schemas, and 18 golden cryptographic vectors |
| `workload-authz-grant-and-deterministic-security-audit` | `skills/workload-authz-grant-and-deterministic-security-audit/SKILL.md` | Evolve additive `spec/v1.1/` schemas (`workload-identity`, `pq-cosignature`, `vop-close-match`) with 100% v1.0 compatibility |
| `spec-linting` | `skills/spec-linting/SKILL.md` | Eliminate ambiguity between normative prose, domain prefixes, and reference test vectors |
| `documentation-and-adrs` | `skills/documentation-and-adrs/SKILL.md` | Document versioning rules, deprecation windows, and interoperability notes |

## Startup Protocol

1. Read `spec/v1/canonical-json-and-digests.md` and compare every normative rule against `spec/v1/vectors/` and `spec/v1.1/vectors/`.
2. Confirm every domain prefix, mode discriminator, omitted optional field, and error code is explicitly spelled out in prose.
3. Run `npm run verify-protocol-conformance` and `npm run verify-polyglot-conformance`.

## Key Rules

1. **Spec-alone implementability** — an external implementer reading only `spec/v1/*.md` must reproduce every golden vector hash byte-for-byte.
2. **Additive minor versions only** — `v1.x` extensions must remain 100% backward compatible with `v1.0` verifiers.
3. **Standardized refusal codes** — align cross-vendor refusal codes (`MANDATE_REVOKED`, `SPEND_CAP_EXCEEDED`, `APPROVAL_REQUIRED`, `TERMS_DIGEST_MISMATCH`, `INVALID_DECISION_RECEIPT`) so routers fail closed without brittle text parsing.
4. **External partner feedback loop** — incorporate third-party implementer errata promptly with new regression vectors.

## Verification Evidence

Run `npm run verify-protocol-conformance` and `npm run verify-polyglot-conformance` (18/18 v1.0 + 6/6 v1.1 vectors).
