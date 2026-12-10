Title: Workload Authorization Grant (WAG) & Deterministic Multi-Pass Security Auditing
Keywords: wag, oauth-wag-jwt, workload-identity-federation, mcp-ext-auth, keyless-mcp, security-audit-code, falsifier, primitive-chaining, threat-model, security-recall, open-protocol-v1-1, payonce-panel
Agents: security, code-review, backend, infrastructure, commerce-payments, test, boss-agent
When to use: Configuring IETF Workload Authorization Grant (`oauth-wag+jwt`) issuers or verifiers on Governance Bridge / MCP Proxy, connecting keyless to WAG-enabled MCP servers (`agent-os doctor --wag`), running deterministic 6-stage multi-pass security code audits (`agent-os audit code`), benchmarking security skill recall (`agent-os eval security-recall`), verifying governed invariant patches, or validating Open Protocol v1.1 additive conformance vectors.
Version: 1.1.0
Last updated: 2026-12-10

# Workload Authorization Grant (WAG) & Deterministic Multi-Pass Security Auditing

## Overview

Phase 23 (`v3.3.0`) bridges Agent OS Protocol into enterprise OAuth workload identity federation (**IETF WAG / MCP `ext-auth`**), upgrades static security reviews into a **code-orchestrated 6-stage multi-pass audit harness** with independent falsification and primitive chaining, locks **WAG + Hybrid PQ + EU VoP** into **Open Protocol v1.1** additive conformance, and exposes non-custodial PayOnce VoP & control-plane telemetry routes in the Desktop Panel.

## Workflow

1. **Accept Incoming External Workloads via WAG (`AO-23A`):**
   - Configure `WagTokenEndpointService` (`@agent-os-protocol/governance-bridge`) with explicit `trustedIssuers[]`, canonical `allowedResources[]`, and `McpGovernanceProxy({ wagTokenEndpoint, requireWagAuth: true })`.
   - Enforce strict `typ === "oauth-wag+jwt"`, allowlisted `ES256`/`EdDSA`, SSRF-guarded JWKS discovery, exact `aud`, short TTL, and atomic `jti` anti-replay (`WAG_REPLAY_DETECTED`).
   - Preserve non-custodial invariant `WAG_CANNOT_REPLACE_HUMAN_RECEIPT`: workload auth never replaces human-signed `DecisionReceipt` approval for mutations or spend.

2. **Issue Short-Lived WAG Assertions & Call MCP Servers Keylessly (`AO-23B`):**
   - Run `AgentOsWagIssuerService` publishing public-only `/.well-known/jwks.json` (with online `rotateKey()`) and minting short-lived assertions bound to `agentDid`, `tenant`, and optional `delegation_digest` / `receipt_digest`.
   - Connect via `WagKeylessMcpClient` (RFC 8414 discovery + RFC 7523 exchange + in-memory token cache) and verify remote endpoints with `npx agent-os doctor --wag <url>`.

3. **Run Deterministic Multi-Pass Security Audits (`AO-23C`):**
   - Run `npx agent-os audit code --diff main` on every PR (or `--full` pre-release) against root `THREAT_MODEL.md`.
   - Rely on deterministic Planning (`--dry-run` / `--max-budget-usd`), Context-Matched Bug-Class Routing, 2-Pass Unit Review (present flow + missing invariants), Cross-Unit Lead Stitching, Independent Disk-Backed Falsification (`UNVERIFIED_EVIDENCE_REJECTED`, preserving `unclear`), and Primitive Chaining to fix the single cheapest sink invariant.
   - Verify emitted `agent-os-code-audit/v1` SHA-256 reports offline in `apps/auditor-portal/`.

4. **Gate Security Skill Edits & Invariant Patches Empirically (`AO-23D`):**
   - Run `npx agent-os eval security-recall [--json]` before/after any security skill or prompt change (`SECURITY_RECALL_REGRESSION_BLOCKED`).
   - Validate candidate security fixes through `verifyInvariantPatchProposal()` (`PATCH_WEAKENS_SECURITY_GATE`, isolated `red -> green` sandbox, mandatory human `DecisionReceipt`).

5. **Verify Open Protocol v1.1 Conformance & Panel Controls (`AO-23E`):**
   - Run `npm run verify-protocol-conformance` & `npm run verify-polyglot-conformance` confirming 100% `v1.0` backward compatibility + `spec/v1.1/` (`workload-identity`, `pq-cosignature`, `vop-close-match`) parity.
   - Inspect live Panel endpoints `/api/ops/wag-identities`, `/api/ops/code-audit/latest`, and `/api/ops/payonce/{vop,prepare-update}`.

## Input Schema

```yaml
mode: wag-verifier | wag-issuer | code-audit | security-recall | patch-verify | v1.1-conformance
targetUrl: string
workspaceDir: string
auditMode: full | diff | incremental
maxBudgetUsd: number
```

## Output Schema

```yaml
ok: boolean
wagSupported: boolean
confirmedFindings: integer
chainsIdentified: integer
securityRecall: number
falsePositives: integer
v11VectorsPassed: integer
reportSha256: string
```

## Quality Gate

- `npm run verify-wag-verifier` passes (3/3)
- `npm run verify-wag-issuer` passes (3/3)
- `npm run verify-code-audit-harness` passes (4/4)
- `npm run verify-security-recall` passes (4/4: 100% recall, 0 FP)
- `npm run verify-polyglot-conformance` passes (4/4: v1.0 + v1.1)
- `npm run verify-phase23-e2e` passes (5/5)

## Chain Metadata

```yaml
slug: workload-authz-grant-and-deterministic-security-audit
stage: S3
suggested_next:
  - security-and-hardening
  - unhobbled-adaptive-harness-vop-and-adversarial-proof
  - open-protocol-conformance-delegation-chains-and-enterprise-fleet
```

## Error Handling

- If remote WAG discovery or JWKS resolves to private/metadata IPs, fail closed immediately (`WAG_SSRF_BLOCKED`).
- If an audit candidate cites nonexistent lines or mismatched code snippets, reject immediately (`UNVERIFIED_EVIDENCE_REJECTED`) and never elevate `unclear` findings to `confirmed`.
- Never bypass `WAG_CANNOT_REPLACE_HUMAN_RECEIPT` or `PATCH_WEAKENS_SECURITY_GATE`.
