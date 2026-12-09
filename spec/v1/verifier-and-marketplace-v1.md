<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Open Protocol v1.0 — Verifier Contracts, Signed Marketplace & Federated Agent Cards

**Specification ID:** `agent-os/spec/v1/verifier-and-marketplace-v1`  
**Schemas:**
- `spec/v1/schemas/task-verifier-contract-v1.schema.json`
- `spec/v1/schemas/marketplace-package-v1.schema.json`
- `spec/v1/schemas/federated-agent-card-v1.schema.json`

**Status:** Normative (`v1.0.0`)

---

## 1. `TaskVerifierContract` & `VerificationVerdict`

Prevents autonomous agents or sellers from unilaterally declaring task completion or releasing escrowed funds.

- Every verifier contract carries a deterministic `id`, `kind` (`json-schema` | `file-exists` | `regex-match` | `command-exit` | `browser-assert`), and `required: boolean`.
- `computeVerifierContractSha256(contract)` binds the immutable contract into escrow locks (`verifierContractSha256`) and audit verdicts.
- Escrows and verifier-gated tasks release/close ONLY when an independent verifier produces `VerificationVerdict.passed === true` matching `verifierContractSha256`.

## 2. Signed Marketplace Package (`agent-os-package/v1`)

Covers Skill Packs (`skill`), Agent Templates (`agent`), Verifier Packs (`verifier`), and Setup Blueprints (`blueprint`).

- `artifactSha256` MUST equal the lowercase hex SHA-256 of the exact UTF-8 artifact content.
- `signature.value` signs `UTF8("agent-os-package-v1:" + canonicalDecisionJson(manifestWithoutSignature))` using `ed25519`, `es256`, or `concordium-account`.
- Hosted registry publishing requires a verified Concordium `did:ccd:` publisher (`403 PUBLISHER_IDENTITY_REQUIRED`).
- Clients MUST re-verify signature, `artifactSha256`, Ed25519-signed revocation list (`PublisherRevocationList`), and static safety analysis (`analyzeMarketplaceArtifactSafety`) **locally offline** before installing.

## 3. `FederatedAgentCard` v1

Signed cross-organization discovery & A2A handoff descriptor anchored to a verified `did:ccd:` identity.

- `endpointUrl` MUST be HTTPS (plain HTTP and private/link-local/metadata hosts blocked by SSRF guard).
- Advertises capabilities, supported payment schemes (`x402-ccd`, `x402-plt`), consent protocols (`ieee-7012-myterms`, `epd-5-3`), and Ed25519/ES256 signature for offline verification before cross-org task handoff.
