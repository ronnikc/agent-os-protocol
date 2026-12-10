<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 23 — Architecture Specification (`v3.3.0`)

[Phase 23 README](README.md) · [Risk & Gaps Register](risk-and-gaps-register.md)

---

## 1. Workload Authorization Grant (WAG) Architecture (`AO-23A` & `AO-23B`)

### 1.1 Wire Profile (`draft-carleton-workload-authz-grant` + MCP `ext-auth`)

* **Grant Type:** `urn:ietf:params:oauth:grant-type:jwt-bearer` (RFC 7523).
* **Grant Profile (RFC 8414 Metadata):** `authorization_grant_profiles_supported: ["urn:ietf:params:oauth:grant-profile:wag"]`.
* **JWT Header (Mandatory):**
  * `typ`: MUST equal `"oauth-wag+jwt"` (strict exact match; generic `"JWT"` rejected fail-closed with `WAG_INVALID_TYP`).
  * `alg`: Allowlisted asymmetric algorithms only (`ES256`, `EdDSA`); `none`, `HS256`, and unpinned algorithms rejected fail-closed (`WAG_UNSUPPORTED_ALG`).
  * `kid`: Key ID resolved strictly against the pre-registered trusted issuer’s JWKS.
* **JWT Claims (Mandatory):**
  * `iss`: Exact match against operator-configured `trustedIssuers[]` (SSRF-validated HTTPS issuer URL; zero open/wildcard trust).
  * `sub`: Stable, opaque, non-reassigned workload identifier (e.g., `wl_7f3d9a53c1` or Agent OS `did:ccd:` / `agent/<id>`).
  * `aud`: Exact match against our Authorization Server issuer identifier (no array wildcards).
  * `jti`: Unique nonce stored in a bounded TTL anti-replay store (`WAG_REPLAY_DETECTED` on any duplicate before `exp`).
  * `iat`, `exp`: Strict lifetime cap (`exp - iat <= maxAssertionTtlSeconds`, default `300s`, clock skew tolerance `<= 30s`).
  * `tenant` (optional) & `scope` (optional): Mapped to workspace/org policy scopes; Authorization Server always intersects requested scopes with local policy (never elevates).
* **Token Request (`POST /oauth/token`):**
  * `application/x-www-form-urlencoded` with `grant_type`, `assertion`, and mandatory `resource` (canonical URI of the target MCP server).
  * Returns short-lived (`<= 900s`), audience-restricted (`aud === resource`) bearer access token carrying `(iss, sub, tenant, scope, wag_jti)`.

### 1.2 Non-Custodial Governance Binding

Every verified WAG token entering `McpGovernanceProxy` or `ExecutionGovernancePipeline` attaches a `WorkloadIdentityContext`:

```ts
export interface WorkloadIdentityContext {
  scheme: 'oauth-wag+jwt';
  issuer: string;
  subject: string;
  tenant?: string;
  resource: string;
  assertionJti: string;
  scopes: string[];
  verifiedAt: string;
  delegationDigest?: string;
  receiptDigest?: string;
}
```

**Hard Invariant (`WAG_CANNOT_REPLACE_HUMAN_RECEIPT`):** A verified `WorkloadIdentityContext` satisfies *workload authentication* and *policy attribution* (Stage 1) — it **never** satisfies Stage 3 human approval (`DecisionReceipt`). Destructive tool calls, scope escalations, and financial spend still pause fail-closed with `-32001 APPROVAL_REQUIRED` and canonical `termsDigest`.

### 1.3 Agent OS WAG Issuer & Keyless MCP Client

* Exposes `/.well-known/oauth-authorization-server` and `/.well-known/jwks.json` (Ed25519 / P-256 public keys only; zero private keys exposed).
* `mintWorkloadAuthorizationGrant()` signs short-lived (`120s`) `oauth-wag+jwt` assertions with unique UUIDv4 `jti`, stable `agentDid` as `sub`, workspace `tenant`, and optional Agent OS extension claims (`delegation_digest`, `receipt_digest`) when operating under a verified `DelegationChain` or `DecisionReceipt`.
* Outbound MCP client checks remote server RFC 8414 metadata for `urn:ietf:params:oauth:grant-profile:wag`, exchanges the minted assertion at `token_endpoint` with `resource=<mcp-uri>`, caches the resulting audience-restricted access token until `exp - 30s`, and refreshes transparently without storing static API keys.

---

## 2. Deterministic Multi-Pass Security Audit Harness (`AO-23C` & `AO-23D`)

### 2.1 Pipeline Stages (Code Controls Flow; Models Only Analyze & Falsify)

```mermaid
flowchart LR
    PLAN["1. Deterministic Planner\n(git diff / repo tree -> Units + Cost Estimate)"]
    ROUTE["2. Context-Matched Router\n(Only matching bug classes + THREAT_MODEL.md)"]
    PASS12["3. Read-Only 2-Pass Unit Review\n(Pass A: Present Code · Pass B: Missing Checks)"]
    CROSS["4. Cross-Unit Lead Stitcher\n(Boundary mismatches across files)"]
    DISPROVE["5. Independent Falsifier\n(confirmed | disproved | unclear)"]
    CHAIN["6. Primitive Chainer & Report\n(Chains + Cheapest Invariant + SHA-256)"]

    PLAN --> ROUTE --> PASS12 --> CROSS --> DISPROVE --> CHAIN
```

* **Stage 1 — Deterministic Planner:** Builds an immutable manifest of source units (respecting `--diff <base>`, `--incremental` git SHA cache, or `--full`), emits exact unit count, matched vulnerability classes, and FinOps token/USD estimate before any model call.
* **Stage 2 — Context-Matched Bug-Class Routing:** Maps file signals (HTTP/fetch → SSRF; SQL/FS → injection/traversal; crypto/JWT → signature/replay; auth/routes → RBAC/tenant isolation; subprocess/sandbox → command injection/escape; commerce → TOCTOU/VoP/double-pay) so each reviewer only receives relevant bug classes plus `THREAT_MODEL.md`.
* **Stage 3 — Two-Pass Read-Only Unit Review:**
  * *Pass A (Present Flow):* Trace untrusted inputs to sinks in code that exists.
  * *Pass B (Missing Invariants):* Identify security checks expected by `THREAT_MODEL.md` or neighboring code that are absent.
* **Stage 4 — Cross-Unit Lead Stitcher:** Collects unresolved leads referencing symbols/endpoints in other units and runs targeted cross-boundary verification.
* **Stage 5 — Independent Falsification Verifier ("Disprover"):** Re-reads exact file line ranges from disk with zero write tools; must prove (1) attacker control of input, (2) concrete impact, and (3) exact prerequisites — emitting strictly `confirmed`, `disproved`, or `unclear`. Unverified exploit claims or missing file/line citations are automatically rejected (`UNVERIFIED_EVIDENCE_REJECTED`).
* **Stage 6 — Primitive Chaining & Signed Report:** Distinguishes `reachable-now` vs `primitive` findings, joins compatible primitives into unified chains rated by terminal impact, recommends the single cheapest sink-level invariant fix, and emits canonical `agent-os-code-audit/v1` JSON with deterministic `reportSha256` verifiable offline in `apps/auditor-portal/`.

### 2.2 Empirical Security Recall Benchmark (`agent-os eval security-recall`)

* Houses a deterministic fixture set of pre-fix vulnerable code snapshots paired with ground-truth vulnerability IDs (seeded from `agent-os/sub-agents/security/lessons/` plus multi-file SSRF, authz, TOCTOU, signature-bypass, and 2-step chain cases).
* Integrates directly into `runHarnessAblationSuite()` (`agent-os eval ablate`): any prompt/skill modification that lowers recall or increases false-positive rate fails closed with `SECURITY_RECALL_REGRESSION_BLOCKED`.
* **Governed Invariant Patch Proposer:** Runs inside an isolated sandbox (`git worktree` / temp copy), asserts reproduction test fails before patch and passes after patch, blocks any diff that weakens `removable: false` security assertions (`PATCH_WEAKENS_SECURITY_GATE`), and requires a human `DecisionReceipt` before applying/opening a PR.

---

## 3. Open Protocol v1.1 Additive Conformance & Live Commerce UX (`AO-23E`)

* **`spec/v1.1/` (100% Backward-Compatible with `v1.0`):**
  * Additive JSON Schemas + deterministic golden vectors for:
    1. `workload_identity` (`oauth-wag+jwt` attribution block in `AuditBundle` & `DecisionReceipt` metadata),
    2. `pq_cosignature` (`ML-DSA-65` FIPS-204 / `SLH-DSA-SHA2-128s` FIPS-205 binding over `agent-os-pq-cosig-v1:<payload_digest>`),
    3. `vop_close_match` canonical `terms_digest` envelope (`computeVopCloseMatchTermsDigest`).
  * Verified byte-identical across TypeScript (`@agent-os-protocol/conformance`), Python (`agent_os_bridge`), Go (`agentosbridge`), and Rust (`agent-os-bridge`).
* **Non-Custodial PayOnce Panel / Local Vault Signing UX:**
  * Desktop Panel Commerce tab & local Concordium Vault expose a guided non-custodial flow: **Run Live PayOnce VoP (`<10115,0>` / `<13172,0>`) → Review `MATCH` or Sign `DecisionReceipt` on `CLOSE_MATCH` → Sign `acknowledge_payee` & `pay_ccd` locally via Vault or Sponsored Testnet Relay → Record Payment Tx**.
* **Live Delivery-Hash Ready Hook:**
  * Clean typed interface in `packages/concordium-commerce/src/delivery-proof-verifier.ts` ready to plug into live facilitator `/transactions.json` + `GET /delivery/:tx` once upstream schema is live (zero fabricated mocks presented as live).
* **Panel Control Plane Live Cards:**
  * Loopback-only `GET /api/ops/wag-identities` (trusted issuers, active sessions, replay blocks, instant revoke) and `GET /api/ops/code-audit/latest` (latest `agent-os-code-audit/v1` chains, confirmed vs unclear counts, invariant recommendations).
