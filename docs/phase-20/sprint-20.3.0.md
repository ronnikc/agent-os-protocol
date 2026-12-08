<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 20.3.0 — Zero-Install Browser Auditor Portal & Air-Gapped Enterprise Bundle (`AO-20D`)

## Goal
Let external legal/compliance auditors verify Agent OS cryptographic evidence in any browser with zero CLI install and zero server uploads, and let regulated zero-egress organizations mirror local AI configs, signed packs, schemas, and SBOMs cleanly offline.

## Deliverables
1. **Zero-Install Browser Auditor Portal (`apps/auditor-portal/`):**
   - Self-contained static HTML/CSS/ES-module bundle with strict CSP (`connect-src 'none'; default-src 'self'`; zero external CDNs; works via `file://` or HTTPS).
   - Client-side **WebCrypto (`crypto.subtle`)** verifier for `.agent-os-audit.json`, EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Packs, `DecisionReceipt`s, and CycloneDX 1.5 SBOMs, plus a printable Executive Audit Report view.
2. **Air-Gapped Enterprise Bundle CLI (`agent-os/scripts/airgap-cli.ts`, `agent-os airgap bundle|verify`):**
   - Packages local model configs (Ollama/Unsloth/LM Studio), signed Marketplace packs, `spec/v1` JSON Schemas, and `agent-os-sbom.cdx.json` into a single SHA-256 manifest-verified archive for zero-egress networks, failing closed on any secret or `.env` match (`SECRET_MATERIAL_FORBIDDEN`).
3. **Verification (`agent-os/scripts/verify-auditor-portal-airgap.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies strict `connect-src 'none'` CSP & zero external CDN references in `apps/auditor-portal/`, exercises its WebCrypto verification module against authentic and tampered bundles, and proves `agent-os airgap bundle|verify` round-trip + fail-closed secret rejection.
