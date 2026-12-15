Title: CBOM Discovery & Quantum Risk Inventory
Keywords: cbom, cyclonedx-16, cadi, crypto-asset-discovery, hndl-risk, quantum-readiness-score, crypto-sarif, skipped-file-coverage
Agents: crypto-asset-discovery-auditor, post-quantum-cryptography-engineer, supply-chain-sbom-auditor, security
When to use: Discover cryptographic assets offline, generate CycloneDX 1.6 CBOMs with skipped-file coverage accounting, score HNDL quantum risk, and export SARIF reports.
Version: 1.1.0
Last updated: 2026-12-15

# CBOM Discovery & Quantum Risk Inventory

## Overview

Discover cryptographic assets offline, generate CycloneDX 1.6 CBOMs with skipped-file coverage accounting, score HNDL quantum risk, and export SARIF reports.

## Workflow

1. **Run Offline Read-Only Discovery with Noise Filtering:** Execute `node bin/agent-os.mjs cbom [dir] --json --out cbom.json` or call the `cbom_scan_workspace` tool via `node bin/agent-os.mjs cbom --mcp` to scan code, IaC configs, PEM certificates, and manifests without network egress. Lockfiles (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `Cargo.lock`), comment-only mentions (e.g. explaining `secp256k1` decoding), and public-key-only PEM fixtures (`BEGIN PUBLIC KEY`) are automatically excluded from inflated findings.
2. **Apply Explicit Allow-Lists for Non-Security Hashes:** Place `.agent-os-cbom-allowlist.json` (rule + path glob + reason, e.g. Git blob SHA-1 required by the GitHub Contents API or non-security short IDs) so justified suppressions improve the readiness score while remaining auditable under `suppressedFindings`.
3. **Audit Coverage, Blind Spots & Settlement-Path Upgrade Keys:** Inspect `skippedFiles` to verify why any file was unread (`ignored-dir`, `binary-or-unsupported-ext`, `too-large`, `symlink-escape`, or `unreadable`). Pair code CBOM with settlement-path CBOM: flag upgradeable Solana token/payment programs (`Token-2022` / `Token ACL` upgrade keys vs immutable `SPL Token`, plus Squads v4 multisig upgrade authorities via `solana-fizzl-limits-merkle-and-squads-v4`).
4. **Rank HNDL Priority & Export SARIF:** Group findings by `quantumRisk` (`critical` RSA/MD5/SHA-1/TLS 1.0-1.1 first, then `high` classical ECDSA/ECDHE, then `medium` classical-only Ed25519/X.509), emit SARIF 2.1.0 via `node bin/agent-os.mjs cbom --sarif --out cbom.sarif`, and record the deterministic `cbomSha256`.

## Quality Gate

- `npm run verify-cbom-and-pqc-pack` passes cleanly
- Generated CBOM conforms to `bomFormat: "CycloneDX"` and `specVersion: "1.6"` with `cryptographic-asset` components
- Zero private key material, PEM bodies, or raw secrets appear in CBOM or SARIF outputs
- Path traversal or symlink escapes outside workspace root fail closed with `CBOM_PATH_TRAVERSAL_BLOCKED`

## Chain Metadata

```yaml
slug: cbom-discovery-and-quantum-risk-inventory
stage: S3
suggested_next:
  - pqc-tls-pki-and-crypto-agility-migration
  - hybrid-post-quantum-open-protocol
```
