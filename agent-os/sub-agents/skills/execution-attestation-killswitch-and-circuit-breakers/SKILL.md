Title: Execution Attestations, Kill-Switch & Circuit Breakers
Keywords: execution-attestation-v12, merkle-io-provenance, kill-switch-controller, behavioral-circuit-breaker, agent-os-watch, browser-pq-attestation, fleet-halt-pubsub
Agents: fleet-safety-and-killswitch-operator, visual-mission-control-engineer, incident-responder, security
When to use: Issue Hybrid PQ ExecutionAttestation provenance proofs, enforce sub-second fleet Kill-Switches and zero-token behavioral circuit breakers, and stream live telemetry.
Version: 1.1.0
Last updated: 2026-12-12

# Execution Attestations, Kill-Switch & Circuit Breakers

## Overview

Issue Hybrid PQ ExecutionAttestation provenance proofs, enforce sub-second fleet Kill-Switches and zero-token behavioral circuit breakers, and stream live telemetry.

## Workflow

1. **Validate Security & Protocol Preconditions:** Confirm pinned trusted signers or Concordium on-chain root of trust, zero-PII guards, and non-custodial key boundaries.
2. **Implement Against Normative Schemas:** Use canonical JSON serialization, domain-separated digests, and strict fail-closed error codes.
3. **Verify End-to-End Offline & Cross-Language:** Run deterministic positive and negative vectors across all targeted runtimes and SDKs.

## Quality Gate

- `npm run verify-execution-attestation && npm run verify-kill-switch-and-breakers` passes 100% cleanly
- Zero secret material or raw PII persisted in bundles, logs, or on-chain commitments
- Zero dependency security advisories across npm, Cargo, Go, and Python

## Chain Metadata

```yaml
slug: execution-attestation-killswitch-and-circuit-breakers
stage: S4
suggested_next:
  - verification-gate
```
