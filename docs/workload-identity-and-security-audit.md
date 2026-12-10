<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Workload Identity Federation (WAG) & Deterministic Multi-Pass Security Auditing (`v3.3.0`)

Agent OS Protocol Phase 23 (`v3.3.0`) adds bidirectional **IETF / MCP Workload Authorization Grant (`oauth-wag+jwt`)** interop, a **deterministic 6-stage multi-pass security code audit harness (`agent-os audit code`)**, empirical **security recall benchmarking (`agent-os eval security-recall`)**, and **Open Protocol v1.1** additive conformance.

---

## 1. IETF / MCP Workload Authorization Grant (`AO-23A` & `AO-23B`)

* **Accept external workloads into Agent OS Governance (`WagTokenEndpointService` + `McpGovernanceProxy`):**
  * Exposes RFC 8414 `/.well-known/oauth-authorization-server` advertising `urn:ietf:params:oauth:grant-type:jwt-bearer` and `urn:ietf:params:oauth:grant-profile:wag`, plus `POST /oauth/token`.
  * Enforces exact `typ === "oauth-wag+jwt"`, allowlisted `ES256`/`EdDSA`, operator-allowlisted `trustedIssuers[]`, SSRF-guarded JWKS discovery (`WAG_SSRF_BLOCKED`), exact `aud`, bounded TTL, atomic `jti` anti-replay (`WAG_REPLAY_DETECTED`), and instant revocation.
  * **Non-custodial invariant (`WAG_CANNOT_REPLACE_HUMAN_RECEIPT`):** WAG authenticates and attributes the calling agent (`workloadIssuer`, `workloadSubject`, `workloadTenant`), while destructive mutations and financial spend still require a human-signed `DecisionReceipt`.
* **Call remote WAG MCP servers keyless (`AgentOsWagIssuerService` + `WagKeylessMcpClient`):**
  * Publishes public-only `/.well-known/jwks.json` with online `rotateKey()`, mints short-lived assertions bound to `agentDid` + optional `delegation_digest`/`receipt_digest`, and caches audience-restricted Bearer tokens per `(agentDid, resource)`.
  * Diagnostics CLI: `npx agent-os doctor --wag <https-url> [--json]`.

---

## 2. Deterministic Multi-Pass Security Code Audit Harness (`AO-23C`)

```bash
npx agent-os audit code --diff main --json
npx agent-os audit code --full --dry-run
npx agent-os audit code --full --out code-audit.json
```

* Driven by deterministic code across 6 stages (`packages/protocol-core/src/security-audit-harness.ts`) against root [`THREAT_MODEL.md`](../THREAT_MODEL.md):
  1. **Planner:** chunks files, matches only relevant bug classes per unit, estimates tokens/USD upfront (`AUDIT_BUDGET_EXCEEDED`).
  2. **Context-Matched Bug-Class Router:** 8 domains (SSRF, AuthZ/RBAC, Injection/Traversal, Crypto/Signature/Replay, Sandbox Escape, Secret Leakage, Commerce/VoP/TOCTOU, Prompt Injection).
  3. **2-Pass Unit Review:** Pass A (`present-code-flow`) + Pass B (`missing-invariants`).
  4. **Cross-Unit Lead Stitcher:** connects unauthenticated routes to downstream sinks across files.
  5. **Independent Falsifier:** re-reads cited files/lines from disk, rejecting fabricated citations (`UNVERIFIED_EVIDENCE_REJECTED`) and preserving `unclear`.
  6. **Primitive Chainer & Signed Report:** synthesizes multi-step exploit chains pointing to the single cheapest sink invariant and signs canonical `agent-os-code-audit/v1` SHA-256 verifiable offline in `apps/auditor-portal/`.

---

## 3. Empirical Security Recall Benchmark & Governed Invariant Patch Verifier (`AO-23D`)

```bash
npx agent-os eval security-recall --json
```

* Benchmarks security skills/reviewers against a 9-fixture regression corpus (`BUILTIN_SECURITY_RECALL_FIXTURES`, 8 vulnerable + 1 clean control) and blocks recall drops (`SECURITY_RECALL_REGRESSION_BLOCKED`).
* `verifyInvariantPatchProposal()` rejects security-weakening patches (`PATCH_WEAKENS_SECURITY_GATE`), proves `red -> green` in an isolated sandbox with 0 remaining audit findings, and requires a signed human `DecisionReceipt` (`APPROVAL_REQUIRED`).

---

## 4. Open Protocol v1.1 Additive Conformance & Panel Controls (`AO-23E`)

* `spec/v1.1/` adds strictly backward-compatible Draft 2020-12 schemas & 6 golden vectors for `workload-identity-v1.1`, `pq-cosignature-v1.1`, and `vop-close-match-v1.1`, verified via `npm run verify-polyglot-conformance`.
* Panel Control Plane routes: `GET /api/ops/wag-identities`, `GET /api/ops/code-audit/latest`, `POST /api/ops/payonce/vop`, and `POST /api/ops/payonce/prepare-update`.
* Schema-ready SSRF-guarded `fetchDeliveryProofFromFeed()` hook in `@agent-os-protocol/concordium-commerce` ready for live upstream `GET /delivery/:tx` Merkle proof endpoints.
