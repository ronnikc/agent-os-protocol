Title: Security and Hardening
Keywords: security, owasp, hardening, input-validation, authentication, authorization, secrets, npm-audit, csp, ssrf, wag, decision-receipt, threat-model, audit-code
Agents: security, backend, frontend, api, code-review, infrastructure
When to use: When handling untrusted input, modifying auth/WAG/MCP/ACP/Panel boundaries, touching SQLite/filesystem/subprocess sinks, integrating external HTTP/VoP/facilitator endpoints, modifying CSP/CORS, or auditing PR diffs and releases. Always run as a quality gate on any PR touching an external boundary.
Version: 1.1.0
Last updated: 2026-12-10

Stack-accurate security engineering discipline for **Agent OS Protocol** (TypeScript / Node 22 ESM, `node:sqlite` WAL, Rust/Tauri Desktop shell, pure W3C WebCrypto browser apps, Concordium non-custodial commerce, and IETF WAG / MCP / ACP boundaries). Pairs with `THREAT_MODEL.md` and the deterministic multi-pass audit engine (`agent-os audit code`).

---

## Mandatory Two-Pass + Falsifier Discipline

Never rely on a single skim or unverified guess:
1. **Run `agent-os audit code --diff main`** (for PRs) or **`--full`** (pre-release) to execute deterministic unit planning, context-matched bug-class routing, two-pass unit review, cross-unit lead stitching, independent disk-backed falsification, and primitive chaining.
2. **Pass A (Present Flow):** Trace untrusted inputs from entrypoints (HTTP routes, MCP/ACP JSON-RPC, webhooks, CLI args, external tool outputs) to dangerous sinks (`fetch`, `spawn`/`execFile`, SQLite SQL, filesystem writes, signing/payment calls).
3. **Pass B (Missing Invariants):** Actively hunt for checks that *should* exist and don't (e.g., an SSRF guard, `verifyDecisionReceipt`, or `enforceOrgScope` enforced in file A but omitted in sibling file B).
4. **Independent Falsification:** Never claim a bug or exploit without verifying exact file/line evidence on disk, attacker input control, and prerequisites. If uncertain, mark **`unclear`** instead of guessing.
5. **Fix the Invariant at the Sink:** Patch the rule where the data is used (so new callers or AI-generated features cannot walk around it), and evaluate how "low-severity" primitives chain together.

---

## The Three-Tier Boundary System

### Always Do (No Exceptions)

- **Validate every outbound HTTP/JWKS/VoP/facilitator URL at the sink** with `validateFacilitatorUrl()` or `validateWagEndpointUrl()` — blocking `http:` (unless explicit dev `allowLoopback`), RFC1918, `127.0.0.1`, `169.254.169.254` cloud metadata, IPv6 ULA/link-local, and URL credentials.
- **Parameterize every `node:sqlite` query** (`stmt.get(a, b)`, `stmt.run(a, b)`) — never interpolate untrusted strings into SQL.
- **Spawn subprocesses without `shell: true`** using `execFile`/`spawn` argv arrays and `buildSanitizedToolEnv()`.
- **Enforce fail-closed cryptographic `DecisionReceipt` verification** (`verifyDecisionReceipt`) on every mutating tool, skill promotion, steering action, and `CLOSE_MATCH` payee — rejecting voice-only (`VOICE_CANNOT_SIGN`), bare SSO (`CRYPTOGRAPHIC_RECEIPT_REQUIRED`), and workload-only (`WAG_CANNOT_REPLACE_HUMAN_RECEIPT`) approvals.
- **Validate WAG assertions strictly:** exact `typ === "oauth-wag+jwt"`, allowlisted `alg` (`ES256` | `EdDSA`), explicit `trustedIssuers[]`, exact `aud`, short TTL, and atomic `jti` anti-replay.
- **Enforce strict CSP on all HTML surfaces** (`connect-src 'none'` on offline Auditor Portal; zero untrusted external CDNs on `/try/` and Panel).
- **Scrub secrets and PII before logging, telemetry, or export** via `redactSensitiveText()` and fail-closed secret denylists (`SECRET_MATERIAL_FORBIDDEN`, `SYNC_SCOPE_FORBIDDEN`).
- **Keep governance gates `removable: false`** — never weaken or ablate Stage 1–3 gates to make tests pass or cut tokens.

### Ask First (Requires Human Approval / Signed `DecisionReceipt`)

- Adding new trusted WAG issuers or external OAuth/OIDC trust roots
- Changing signing algorithms, key storage, or `DecisionReceipt` canonicalization rules
- Allowing any new outbound network egress or widening sandbox/CORS/CSP directives
- Executing real on-chain mainnet payments or `CLOSE_MATCH` payee acknowledgments

### Never Do

- **Never commit secrets or local runtime state** (`.env`, `agent-os/.vault-device-key`, `*.pem`, `*.key`)
- **Never use `eval()`, `new Function()`, or `shell: true`** with external input
- **Never accept `alg: "none"` or symmetric `HS256`** for asymmetric JWT/WAG tokens
- **Never log private keys, bearer tokens, API keys, or raw national-ID PII**
- **Never bypass SSRF guards, VoP `payable === true`, or `PayOnceIdempotencyLedger`**
- **Never let an Org Admin sign a `DecisionReceipt` on behalf of an employee (`ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE`)**

---

## Stack-Specific Sink Patterns

### 1. Outbound Fetch / SSRF Defense
```typescript
import { validateWagEndpointUrl } from '@agent-os-protocol/protocol-core';

const checked = validateWagEndpointUrl(userSuppliedUrl);
if (!checked.ok || !checked.normalizedUrl) {
  throw new Error(`WAG_SSRF_BLOCKED: ${checked.error}`);
}
const res = await fetch(checked.normalizedUrl, { signal: AbortSignal.timeout(8_000) });
```

### 2. SQLite WAL Parameterized Queries (`node:sqlite`)
```typescript
// GOOD: bound positional parameters only
const row = db.prepare('SELECT payload FROM lobby_events WHERE lobby_id = ? AND id = ?').get(lobbyId, eventId);
```

### 3. Safe Subprocess Execution
```typescript
import { execFile } from 'node:child_process';
// GOOD: argv array, shell: false (default), sanitized env
execFile('git', ['diff', '--name-only', baseRef], { cwd: workspaceDir, env: sanitizedEnv });
```

### 4. Constant-Time Webhook / Token Verification
```typescript
import { timingSafeEqual } from 'node:crypto';
if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
  throw new Error('INVALID_HMAC_SIGNATURE');
}
```

### 5. Pre-Payment VoP + Pay-Once Gate
```typescript
const vop = await evaluatePayeeVerificationGate({ request, provider: createPayOnceVopProvider() });
if (!vop.allowed) throw new Error(`${vop.code}: ${vop.error}`);
const slot = ledger.reservePayable({ network, invoiceId, payTo, asset, amount });
if (!slot.ok) throw new Error(`${slot.code}: ${slot.error}`);
```

---

## Quality Gate

- `agent-os audit code --diff main` reports **0** confirmed `critical` or `high` findings and **0** confirmed exploit chains.
- `npm run verify-attack-catalogue` reports **42/42** attacks refused and **0/1,000** impostor false greens.
- `THREAT_MODEL.md` updated whenever a new trust boundary, protocol endpoint, or signing surface is added.
