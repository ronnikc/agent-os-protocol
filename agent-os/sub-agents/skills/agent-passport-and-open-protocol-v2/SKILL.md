Title: AgentPassport v2 & Open Protocol v2.0 Conformance
Keywords: agent-os-passport-v2, open-protocol-v2-spec, conformance-v2-cli, public-verify-portal, embeddable-trust-badge, quickstart-onboarding, track-record-merkle
Agents: open-protocol-v2-standards-architect, autonomous-rfq-commerce-architect, visual-mission-control-engineer, open-standards-liaison
When to use: Issue and verify Hybrid PQ AgentPassport v2 credentials, run Open Protocol v2.0 conformance checks, and publish verifiable public trust badges.
Version: 1.1.0
Last updated: 2026-12-12

# AgentPassport v2 & Open Protocol v2.0 Conformance

## Overview

Issue and verify Hybrid PQ AgentPassport v2 credentials, run Open Protocol v2.0 conformance checks, and publish verifiable public trust badges.

## Workflow

1. **Validate Security & Protocol Preconditions:** Confirm pinned trusted signers or Concordium on-chain root of trust, zero-PII guards, and non-custodial key boundaries.
2. **Implement Against Normative Schemas:** Use canonical JSON serialization, domain-separated digests, and strict fail-closed error codes.
3. **Verify End-to-End Offline & Cross-Language:** Run deterministic positive and negative vectors across all targeted runtimes and SDKs.

## Quality Gate

- `npm run verify-agent-passport && npm run verify-protocol-v2-and-onboarding` passes 100% cleanly
- Zero secret material or raw PII persisted in bundles, logs, or on-chain commitments
- Zero dependency security advisories across npm, Cargo, Go, and Python

## Chain Metadata

```yaml
slug: agent-passport-and-open-protocol-v2
stage: S4
suggested_next:
  - verification-gate
```
