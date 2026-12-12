Title: Policy Simulation, Team Composer & SARIF CI Gates
Keywords: policy-impact-simulator, risk-tiered-approval-router, dynamic-team-composer, sarif-210-junit, agent-os-gate-action, ide-connect-cli, doctor-fix-compact
Agents: fleet-safety-and-killswitch-operator, sprint-gate-enforcer, security, release
When to use: Simulate policy diffs before activation, compose acyclic maker-checker agent teams, emit OASIS SARIF 2.1.0 CI reports, and wire zero-config IDE connectors.
Version: 1.1.0
Last updated: 2026-12-12

# Policy Simulation, Team Composer & SARIF CI Gates

## Overview

Simulate policy diffs before activation, compose acyclic maker-checker agent teams, emit OASIS SARIF 2.1.0 CI reports, and wire zero-config IDE connectors.

## Workflow

1. **Validate Security & Protocol Preconditions:** Confirm pinned trusted signers or Concordium on-chain root of trust, zero-PII guards, and non-custodial key boundaries.
2. **Implement Against Normative Schemas:** Use canonical JSON serialization, domain-separated digests, and strict fail-closed error codes.
3. **Verify End-to-End Offline & Cross-Language:** Run deterministic positive and negative vectors across all targeted runtimes and SDKs.

## Quality Gate

- `npm run verify-policy-simulator && npm run verify-team-composer && npm run verify-sarif-and-connect` passes 100% cleanly
- Zero secret material or raw PII persisted in bundles, logs, or on-chain commitments
- Zero dependency security advisories across npm, Cargo, Go, and Python

## Chain Metadata

```yaml
slug: policy-simulation-team-composer-and-sarif-gates
stage: S4
suggested_next:
  - verification-gate
```
