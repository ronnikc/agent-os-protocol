Title: Identity Verification
Keywords: agent-identity, concordium, agent-card, verification, accountability, lobby-policy, did-ccd, registry-identity, proof-of-possession
Agents: identity, security, backend, lobby-architect, commerce-payments
When to use: When authoring or validating an Agent Card, verifying a `did:ccd` registry reference read-only via `@agent-os/identity-concordium` or `@agent-os/registry-identity`, or configuring private-lobby join policies.
Version: 1.1.0
Last updated: 2026-12-05

Owns the rules for accountable agent identity: authoring a public Agent Card, linking a local profile to a non-secret `did:ccd` registry reference, verifying that reference read-only through `@agent-os/identity-concordium` and `@agent-os/registry-identity`, and enforcing private-lobby join policies. Accountability without doxxing — prove the anchor without exposing raw human PII.

---

## Workflow

### Step 1 — Draft, validate, and hash the Agent Card
- Use `draftAgentCard(input)` and `validateAgentCard(card)` from `@agent-os/identity-concordium`.
- Confirm the card carries zero secrets, private keys, or wallet seeds.
- Compute the deterministic hash with `hashAgentCard(card)` over the exact canonical shape to be hosted.

### Step 2 — Verify registry references read-only (fail closed)
- Use `IdentityVerifier` with an injectable read-only transport (`HttpIndexerTransport` or `concordiumRegistryClient` from `@agent-os/registry-identity`).
- Enforce the status ladder (`unverified` → `pending` → `registry_verified` → `human_linked` [VCK] → `org_linked` [VCDC]; `failed` = not found / revoked / malformed).
- Treat `pending` (unreachable indexer) as indeterminate — NEVER grant verified access on `pending`.

### Step 3 — Verify proof-of-possession & lobby join policy
- When binding an agent session or wallet, verify `proofOfPossession.ts` challenges (issuer, audience, single-use nonce, expiry).
- Enforce lobby `join_policy` server-side in `lobby-server/src/auth/joinPolicy.ts`: `none` · `registered` · `allowlisted` · `verified_human_link`. A display name is never a trust anchor.

### Step 4 — Prepare wallet-side registration (never submit server-side)
- Use `prepareRegistration(card)` to emit wallet-side steps, or hand off to `agent-registry-minting` for CIS-8004 sponsored registration.
- For EUDI PID SD-JWT VCs, Derived Passkeys, and human-to-agent delegations, chain to `derived-identity-and-delegation`.

### Step 5 — Run identity verification
Run `npm run verify-identity` and confirm all checks pass.

---

## Input Schema

```yaml
input:
  operation:
    type: string
    required: true
    enum: [draft_card, verify_ref, verify_pop, configure_join_policy, prepare_registration]
  did_ref:
    type: string
    required: false
    description: "Non-secret Concordium DID reference (did:ccd:<network>:<id>)"
  join_policy:
    type: string
    required: false
    enum: [none, registered, allowlisted, verified_human_link]
```

## Output Schema

```yaml
output:
  card_valid: { type: boolean }
  card_hash: { type: string }
  verification_status:
    type: string
    enum: [unverified, pending, registry_verified, human_linked, org_linked, failed]
  verify_identity_passed: { type: boolean }
```

## Quality Gate

- Zero private keys, wallet seeds, or signed transactions handled or persisted.
- `validateAgentCard` passes and `hashAgentCard` is deterministic (key-order independent).
- Unknown refs resolve to `failed`; unreachable indexer resolves to `pending` (fails closed).
- `prepareRegistration` returns a non-submitting wallet-side plan only.
- `npm run verify-identity` passes cleanly.

## Chain Metadata

```yaml
chain_metadata:
  skill_slug: "identity-verification"
  stage: "S4"
  suggested_next:
    - slug: "agent-registry-minting"
      stage: "S1"
      reason: "Anchor the validated Agent Card on-chain via CIS-8004 sponsored registration"
    - slug: "derived-identity-and-delegation"
      stage: "S4"
      reason: "Bind EUDI PID SD-JWT VCs, Derived Passkeys, and scoped human-to-agent delegations"
```

## Error Handling

- Card contains secret-like values → fail validation immediately and redact before logging.
- Indexer/registry endpoint unreachable → return `pending` and deny privileged lobby joins (fail closed).
- Proof-of-possession nonce expired or replayed → reject authentication and emit sanitized audit log.
