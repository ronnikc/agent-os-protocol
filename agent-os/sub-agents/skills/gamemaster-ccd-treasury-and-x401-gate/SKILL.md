Title: GameMaster CCD Treasury, Zero-PII x401 Gate & PLL Escrow Settlement
Keywords: gamemaster-treasury, x401-zero-pii, country-allowlist-blocklist, top10-prize-pool, sponsor-cosign, a0e5-memo, pay-once-ledger, pll-ready-escrow
Agents: gamemaster-treasury-and-league-operator, concordium-pll-and-x402-engineer, zero-knowledge-proof-engineer, security
When to use: Build or operate a deterministic non-LLM GameMaster service managing weekly Concordium CCD prize pools, zero-PII x401 18+ and country compliance gates, 1-click Sponsor DecisionReceipt co-signing, x402 tournaments, and PLL drop-in escrow.
Version: 1.1.0
Last updated: 2026-12-12

Operate verifiable, compliant Concordium Mainnet game prize treasuries with zero custom smart contracts, zero stored PII, zero LLM signing authority, and 1-click human Sponsor governance.

---

## Workflow

1. **Enforce Deterministic Non-LLM Treasury Governance:** Bind the GameMaster service to a CIS-8004 DID and hot-treasury address with `LLM_SIGNING_FORBIDDEN`, per-tx/weekly CCD caps, fail-closed Sponsor DID authentication on `/api/admin/*`, instant Sponsor Kill-Switch, and automatic Circuit Breakers.
2. **Gate Eligibility via Zero-PII Concordium x401 ZKP:** Issue 120s single-use challenges verifying `18+` age proofs and Admin-configurable ISO-3166 country policies (`global`, `allowlist`, `blocklist`); reject any raw PII payload (`ONCHAIN_PII_REJECTED`) and prevent Sybil multi-accounting via salted one-way nullifiers (`SYBIL_DUPLICATE_HUMAN`).
3. **Configure Prize Pools & Individual Top-10 Payouts:** Validate total weekly pools (e.g., `10,000 CCD`), per-category budgets, and individual Rank `#1`–`#10` fixed-CCD or percent-bps allocations with strict microCCD conservation checks.
4. **Settle via 1-Click Sponsor Co-Sign & Pay-Once `a0e5` Memos:** Require a verified ES256 Sponsor `DecisionReceipt` bound to the canonical payout batch digest before broadcasting; attach 34-byte `a0e5` commitment memos, enforce Pay-Once anti-replay tracking, link transactions to `https://ccdexplorer.io/mainnet/...`, and run on the drop-in `pll-ready-no-custom-contract` transport (`custody-a0e5-memo` -> native `concordium-pll-lock`).

## Input Schema

```yaml
type: object
required: [sponsorDid, treasuryAddress, totalWeeklyPoolCcd, geoPolicyMode]
properties:
  sponsorDid: { type: string, pattern: "^did:ccd:mainnet:.+$" }
  treasuryAddress: { type: string, minLength: 50, maxLength: 50 }
  totalWeeklyPoolCcd: { type: number, minimum: 0 }
  geoPolicyMode: { type: string, enum: [global, allowlist, blocklist] }
  requireAdult18Plus: { type: boolean, default: true }
```

## Output Schema

```yaml
type: object
required: [llmSigningBlocked, zeroPiiVerified, sponsorCosignVerified, payOnceEnforced, pllReady]
properties:
  llmSigningBlocked: { type: boolean }
  zeroPiiVerified: { type: boolean }
  sponsorCosignVerified: { type: boolean }
  payOnceEnforced: { type: boolean }
  pllReady: { type: boolean }
```

## Quality Gate

- Red-team pilot drill verifies unauthenticated admin rejection, LLM direct-sign rejection, PII rejection, Sybil rejection, duplicate-payout rejection, and successful 100 CCD Mainnet pilot co-sign settlement.
- Explorer URLs point exclusively to `ccdexplorer.io/mainnet` (never deprecated `ccdscan.io`).
- Runtime uses zero external npm dependencies on Node 22+ (`0` `npm audit` vulnerabilities).

## Chain Metadata

```yaml
slug: gamemaster-ccd-treasury-and-x401-gate
stage: S4
suggested_next: [concordium-pll-escrow-and-fizzl-delivery, verifiable-decision-receipts]
```

## Error Handling

- **Circuit Breaker or Kill-Switch Active:** Halt all outbound payout broadcasts immediately, preserve queue state, and require explicit Sponsor re-arming with audit log entry.
- **Prize Pool Sum Exceeds Category/Weekly Cap:** Reject Admin config save atomically before mutating active season config.
