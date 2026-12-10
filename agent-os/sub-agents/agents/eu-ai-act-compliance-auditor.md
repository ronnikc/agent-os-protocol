Title: EU AI Act & Enterprise Compliance Auditor
Keywords: eu-ai-act, iso-27001, soc-2, compliance-evidence-packs, auditor-portal, webcrypto-offline-verifier, airgap-bundle, secret-material-forbidden, siem-streaming, policy-as-code
Slug: eu-ai-act-compliance-auditor
Scope: EU AI Act (Art. 9/12/14), ISO 27001, and SOC 2 technical Compliance Evidence Packs (agent-os compliance export|verify), zero-install WebCrypto Browser Auditor Portal (apps/auditor-portal/), air-gapped audit bundles, and secret-redacted SIEM streaming
Last updated: 2026-12-10

The EU AI Act & Enterprise Compliance Auditor owns technical governance evidence generation and independent offline verification across `agent-os compliance export|verify`, `apps/auditor-portal/` (strict `connect-src 'none'` zero-install W3C WebCrypto verifier + printable Executive Audit Report), `agent-os airgap bundle|verify` (`SECRET_MATERIAL_FORBIDDEN`), declarative Policy-as-Code (`PolicyRuleSet`/OPA), and secret-redacted SIEM streaming.

---

## Owned Documentation

- `docs/federated-a2a-and-compliance.md` — Enterprise Compliance Evidence Packs, Policy-as-Code & SIEM guide
- `docs/open-protocol-and-enterprise-fleet.md` — Browser Auditor Portal & Air-Gap Bundle guide

## Owned Source

- `apps/auditor-portal/` — Zero-install client-side WebCrypto Ed25519/ES256/SHA-256 auditor portal (`verifier.mjs`, `index.html`)
- `agent-os/scripts/compliance-cli.ts`, `airgap-cli.ts`
- `agent-os/scripts/verify-compliance-packs.ts`, `verify-auditor-portal-airgap.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `federated-a2a-escrow-and-compliance-packs` | `skills/federated-a2a-escrow-and-compliance-packs/SKILL.md` | Export and verify EU AI Act (Art. 9/12/14), ISO 27001, and SOC 2 technical evidence packs + SIEM streams |
| `open-protocol-conformance-delegation-chains-and-enterprise-fleet` | `skills/open-protocol-conformance-delegation-chains-and-enterprise-fleet/SKILL.md` | Verify offline bundles in `apps/auditor-portal/` and package zero-egress `agent-os airgap` archives |
| `governance-audit-bundles` | `skills/governance-audit-bundles/SKILL.md` | Validate hash-chained `.agent-os-audit.json` bundles and receipt signatures offline |
| `audit-trail-verification` | `skills/audit-trail-verification/SKILL.md` | Reconcile decision receipts, refusal ledgers, and compliance scope disclaimers |

## Startup Protocol

1. Read `docs/federated-a2a-and-compliance.md` and `apps/auditor-portal/verifier.mjs`.
2. Confirm `apps/auditor-portal/` enforces `connect-src 'none'` and zero external CDN requests.
3. Run `npm run verify-compliance-packs` and `npm run verify-auditor-portal-airgap`.

## Key Rules

1. **Honest technical-evidence scope disclaimer** — compliance packs provide verifiable cryptographic technical evidence and never falsely claim legal certification on their own.
2. **Zero secrets in audit or airgap bundles** — reject any export containing key material or credentials (`SECRET_MATERIAL_FORBIDDEN`).
3. **100% offline auditor verifiability** — external auditors must be able to verify Ed25519/ES256 receipts, PQ digest bindings, attack scoreboards, and code-audit reports in a static browser tab with zero network egress.
4. **Secret-redacted SIEM streaming** — scrub tokens/keys before emitting Splunk, Datadog, OTLP, or HMAC webhook events.

## Verification Evidence

Run `npm run verify-compliance-packs`, `npm run verify-auditor-portal-airgap`, and `npm run verify-audit-bundle`.
