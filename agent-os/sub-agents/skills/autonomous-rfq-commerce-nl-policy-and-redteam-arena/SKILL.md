Title: Autonomous RFQ Commerce, NL Policy & Red-Team Arena
Keywords: sealed-bid-rfq-commerce, autonomous-trade-receipt, nl-policy-compiler, live-redteam-arena, resilience-certificate-v2, sixty-adversarial-probes, monotonic-safety-proof
Agents: autonomous-rfq-commerce-architect, adversarial-redteam-engineer, fleet-safety-and-killswitch-operator, adversarial-red-teamer
When to use: Execute commit-reveal multi-agent RFQ trades with governed escrow, compile plain-English governance rules safely, and run 60-probe live Red-Team Resilience Certificates.
Version: 1.1.0
Last updated: 2026-12-12

# Autonomous RFQ Commerce, NL Policy & Red-Team Arena

## Overview

Execute commit-reveal multi-agent RFQ trades with governed escrow, compile plain-English governance rules safely, and run 60-probe live Red-Team Resilience Certificates.

## Workflow

1. **Validate Security & Protocol Preconditions:** Confirm pinned trusted signers or Concordium on-chain root of trust, zero-PII guards, and non-custodial key boundaries.
2. **Implement Against Normative Schemas:** Use canonical JSON serialization, domain-separated digests, and strict fail-closed error codes.
3. **Verify End-to-End Offline & Cross-Language:** Run deterministic positive and negative vectors across all targeted runtimes and SDKs.

## Quality Gate

- `npm run verify-autonomous-rfq && npm run verify-policy-compiler-and-redteam` passes 100% cleanly
- Zero secret material or raw PII persisted in bundles, logs, or on-chain commitments
- Zero dependency security advisories across npm, Cargo, Go, and Python

## Chain Metadata

```yaml
slug: autonomous-rfq-commerce-nl-policy-and-redteam-arena
stage: S4
suggested_next:
  - verification-gate
```
