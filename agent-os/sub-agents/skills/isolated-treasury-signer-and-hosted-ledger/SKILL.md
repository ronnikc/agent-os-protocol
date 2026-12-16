Title: Isolated Treasury Signer & Hosted Double-Entry Ledger
Keywords: hosted-allowance-ledger, isolated-treasury-signer, payout-authority-ed25519, payout-journal-replay, unix-socket-signer, operator-fee-excess, pinned-origin-withdrawal, deposit-conflict-quarantine, chain-solvency-reconciliation, vps-treasury-runbook
Agents: hosted-treasury-and-payout-security-engineer, spend-control-and-order-engine-architect, infrastructure, security
When to use: Deploy, audit, or operate the website-only Hosted Mainnet Balance double-entry ledger, isolated Unix-socket treasury signer, Ed25519 Payout Authority, payout worker, and VPS host-loss recovery runbook.
Version: 1.0.0
Last updated: 2026-12-17

# Isolated Treasury Signer & Hosted Double-Entry Ledger

## Overview

Operate and audit Agent OS Protocol's website-only Hosted Mainnet Balance stack (`hosted-pilot-ledger.ts`, `treasury-signer.ts`, `bin/agent-os-treasury-signer.mjs`, `bin/agent-os-payout-worker.mjs`, and `docs/vps-treasury-runbook.md`), separating treasury key custody onto an isolated Unix-socket daemon gated by an independent Ed25519 Payout Authority while maintaining strict per-owner double-entry accounting and solvency verification.

## Workflow

1. **Maintain Isolated Double-Entry Ledger Conservation (`HostedAllowancePilotLedger`):**
   - Keep hosted mode OFF by default with zero fallback treasury addresses; isolate each owner's `user_available`, `user_held`, and `seller_payable` balances strictly from pooled treasury funds (`verifyLedgerConservation().balanced === true`).
   - Run resumable finalized deposit scanning (`ConcordiumDepositScanner`), quarantine mismatched/ambiguous deposits (`unmatched`), and allow pinned-origin owner withdrawals even while an agent's Spend Control budget is frozen (strictly forbidding paired agent devices from withdrawing).
2. **Enforce Out-of-Process Treasury Signing & Payout Authority Isolation:**
   - Run `agent-os-treasury-signer.mjs` under dedicated `agentos-signer` user on a `0660` Unix socket (refusing non-loopback network bindings), verifying independent Ed25519 Payout Authority signatures that neither PM2 nor the deploy user can forge.
   - Persist every signed `(payoutId, nonce, txHash)` to durable `payout-journal.json` before returning so restarts or dropped socket responses never double-sign.
3. **Gate Payouts, Absorb Fee Spikes & Reconcile Unsent Cancels:**
   - Gate seller payouts strictly on verified `order.status === 'delivered'`; charge buyers at most their signed `maxBuyerFeeAtomic` and absorb any excess network fee into `operator_fee_expense`.
   - When cancelling an unsent external payout (strictly forbidden if `txHash` or `nonce` exists), atomically release both the hosted ledger hold and Spend Control reservation (`releaseUnsentHostedExternalOrder`).
4. **Operate & Rehearse VPS Host-Loss Recovery (`docs/vps-treasury-runbook.md`):**
   - Never invoke `agent-os-payout-worker.mjs --once` as a read-only health check; inspect `/run/agent-os-payout/readiness.json` (`0640`).
   - Back up `/etc/agent-os-treasury/` keystore + passphrase (offline), `/var/lib/agent-os-treasury/payout-journal.json`, `/var/lib/agent-os-hosted-ledger/*.sqlite`, and the lobby user's `~/.agent-os-lobby/` (`hosted-tasks.json`, `.pre-migration-backup`, `hosted-tasks-store/`, `hosted-artifacts/`) as one consistent snapshot.

## Quality Gate

- `AO-36T`, `AO-36U`, `AO-36AB`, `AO-36AC`, and `AO-36AD` pass with real spawned signer daemon restarts
- Zero treasury addresses, keystores, or passphrases appear anywhere in git, CI, or PM2 configs
- `verifyLedgerConservation().balanced === true` holds after every deposit, purchase, refund, fee spike, cancel, and withdrawal

## Chain Metadata

```yaml
slug: isolated-treasury-signer-and-hosted-ledger
stage: S3
suggested_next:
  - x402-delivery-recovery-and-crash-reconciliation
  - deployment-verification
```
