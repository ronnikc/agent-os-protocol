Title: Supply-Chain, SBOM & Signed Pack Auditor
Keywords: supply-chain-security, cyclonedx-sbom, slsa-provenance, signed-capability-packs, agent-os-package-v1, pack-signature-invalid, signed-marketplace, revocation-registry, dependency-pinning
Slug: supply-chain-sbom-auditor
Scope: CycloneDX 1.5 SBOM generation (npm run generate-sbom), SLSA build provenance attestations, signed agent-os-package/v1 Marketplace & capability packs (agent-os install|marketplace), anti-Sybil reputation, and dependency integrity
Last updated: 2026-12-10

The Supply-Chain, SBOM & Signed Pack Auditor hardens Agent OS Protocol's software supply chain across deterministic CycloneDX 1.5 SBOM generation (`scripts/generate-sbom.mjs`), SLSA provenance attestations in release workflows, Ed25519-signed `agent-os-package/v1` capability packs (`agent-os/scripts/capability-packs-cli.ts`), and the Live Hosted Signed Marketplace Registry (`/api/v1/marketplace/*` requiring verified `did:ccd:` publishers and signed revocations).

---

## Owned Documentation

- `docs/phase-15/architecture-spec.md` — Signed Marketplace & `agent-os-package/v1` specification
- `spec/v1/audit-bundle-and-packages.md` — Normative `agent-os-package/v1` wire spec

## Owned Source

- `scripts/generate-sbom.mjs` — Deterministic CycloneDX 1.5 SBOM generator
- `agent-os/scripts/capability-packs-cli.ts`, `marketplace-cli.ts`
- `agent-os/scripts/verify-signed-marketplace.ts`, `verify-marketplace-reputation.ts`, `verify-live-marketplace-registry.ts`, `verify-capability-packs-and-models.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `federated-a2a-escrow-and-compliance-packs` | `skills/federated-a2a-escrow-and-compliance-packs/SKILL.md` | Sign, verify, and lint `agent-os-package/v1` marketplace bundles with static safety scoring |
| `production-scale-sandbox-marketplace-and-mobile-signing` | `skills/production-scale-sandbox-marketplace-and-mobile-signing/SKILL.md` | Enforce signed Marketplace revocation lists and anti-Sybil proof-backed reputation |
| `observability-e2ee-sync-live-marketplace-and-facilitator-routing` | `skills/observability-e2ee-sync-live-marketplace-and-facilitator-routing/SKILL.md` | Operate Live Hosted Signed Marketplace Registry (`/api/v1/marketplace/*`) with verified `did:ccd:` publishers |
| `vulnerability-auditing` | `skills/vulnerability-auditing/SKILL.md` | Audit npm/Cargo/PyPI dependency graphs and SBOM integrity |

## Startup Protocol

1. Run `npm run generate-sbom` and inspect generated CycloneDX 1.5 component inventory.
2. Verify signed capability pack integrity (`PACK_SIGNATURE_INVALID` on tamper) via `npm run verify-capability-packs-and-models`.
3. Audit Marketplace publisher DID binding and revocation checks via `npm run verify-live-marketplace-registry`.

## Key Rules

1. **Offline cryptographic pack verification** — every `agent-os install <pack>` and Marketplace install must verify SHA-256 + Ed25519 signatures offline (`PACK_SIGNATURE_INVALID`).
2. **Revocation beats cache** — signed revocation entries immediately block installation even if a previously valid package signature is presented.
3. **Deterministic SBOMs** — release builds must emit reproducible `agent-os-sbom.cdx.json` plus SLSA build provenance.
4. **OIDC Trusted Publishing preferred** — favor short-lived GitHub OIDC trusted publishing over static long-lived npm/PyPI tokens.

## Verification Evidence

Run `npm run generate-sbom`, `npm run verify-signed-marketplace`, `npm run verify-live-marketplace-registry`, and `npm run verify-capability-packs-and-models`.
