Title: PQC TLS, PKI & Crypto-Agility Migration
Keywords: pqc-tls-13, x25519mlkem768, hybrid-x509, catalyst-certificates, ssh-pqc-kex, mtls-migration, hsm-key-rotation, crypto-agility
Agents: pqc-pki-and-tls-migration-architect, post-quantum-cryptography-engineer, kubernetes-fleet-architect, infrastructure, security
When to use: Migrate TLS 1.3, mTLS, SSH key exchange, hybrid Catalyst or Composite X.509 certificates, and HSM key rotation to post-quantum hybrid standards safely.
Version: 1.0.0
Last updated: 2026-12-13

# PQC TLS, PKI & Crypto-Agility Migration

## Overview

Migrate TLS 1.3, mTLS, SSH key exchange, hybrid Catalyst or Composite X.509 certificates, and HSM key rotation to post-quantum hybrid standards safely.

## Workflow

1. **Establish CBOM Baseline:** Run `node bin/agent-os.mjs cbom --json` to inventory every TLS/SSH endpoint, X.509 certificate chain, ingress manifest, and KMS/HSM key policy in scope.
2. **Prioritize HNDL Transport Upgrades:** Enable TLS 1.3 hybrid key exchange (`X25519MLKEM768`) on external gateways and SSH hybrid KEX (`sntrup761` / `mlkem768x25519`) while disabling TLS 1.0/1.1, RC4, 3DES, MD5, and SHA-1.
3. **Plan Hybrid PKI & Size Budgets:** Roll out dual/hybrid X.509 certificate chains (Catalyst or Composite) across internal mTLS and public edge proxies after verifying TLS ClientHello fragmentation, load-balancer buffer limits, and OCSP/CRL payload ceilings.
4. **Verify Rollback & Re-Measure:** Test deterministic classical fallback for legacy clients where policy permits, then re-run `node bin/agent-os.mjs cbom --json` to confirm reduced critical/high findings and higher `quantumReadinessScore`.

## Quality Gate

- `npm run verify-cbom-and-pqc-pack` and `npm run verify-enterprise-fleet` pass cleanly
- Zero deprecated TLS 1.0/1.1 or SHA-1/MD5 primitives remain in staging/production configs
- Hybrid key exchange and certificate rotation runbooks include tested zero-downtime rollback steps

## Chain Metadata

```yaml
slug: pqc-tls-pki-and-crypto-agility-migration
stage: S4
suggested_next:
  - hybrid-post-quantum-open-protocol
  - verification-gate
```
