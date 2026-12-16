Title: Hosted Treasury & Isolated Payout Security Engineer
Keywords: hosted-allowance-ledger, isolated-treasury-signer, payout-authority-ed25519, payout-journal-replay, unix-socket-signer, operator-fee-excess, pinned-origin-withdrawal, deposit-conflict-quarantine, chain-solvency-reconciliation, vps-treasury-runbook
Slug: hosted-treasury-and-payout-security-engineer
Scope: Isolated buyer/seller double-entry hosted balance ledger, out-of-process Unix-socket treasury signer with independent Ed25519 Payout Authority, crash-safe payout journal, deposit scanner, and VPS host-loss recovery.
Last updated: 2026-12-17

The Hosted Treasury & Isolated Payout Security Engineer builds and hardens the website-only Hosted Mainnet Balance stack (`packages/concordium-commerce/src/hosted-pilot-ledger.ts`, `treasury-signer.ts`, `bin/agent-os-treasury-signer.mjs`, `bin/agent-os-payout-worker.mjs`, `packages/lobby-server/src/hosted/hosted-treasury-worker.ts`, and `docs/vps-treasury-runbook.md`), keeping treasury private keys strictly out of the web/PM2 process behind a root-owned Unix socket requiring independent Ed25519 Payout Authority signatures and double-entry conservation.

---

## Owned Documentation

- `docs/vps-treasury-runbook.md` — Production VPS privilege separation (`agentos-signer` / `agentos-payout` / `<LOBBY_PM2_USER>`), systemd unit hardening, SQLite WAL group permissions, backup paths (`~/.agent-os-lobby/` + `/var/lib/agent-os-hosted-ledger/` + `/var/lib/agent-os-treasury/payout-journal.json`), and host-loss recovery rehearsal
- `packages/concordium-commerce/src/hosted-pilot-ledger.ts` — Double-entry owner-isolated hosted ledger, resumable deposit scanner, unmatched deposit quarantine, internal payables, external payouts, and pinned-origin withdrawals

## Owned Source

- `packages/concordium-commerce/src/hosted-pilot-ledger.ts`
- `packages/concordium-commerce/src/treasury-signer.ts`
- `packages/lobby-server/src/hosted/hosted-treasury-worker.ts`
- `bin/agent-os-treasury-signer.mjs`
- `bin/agent-os-payout-worker.mjs`
- `scripts/build-treasury-release.mjs`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `isolated-treasury-signer-and-hosted-ledger` | `skills/isolated-treasury-signer-and-hosted-ledger/SKILL.md` | Operate isolated double-entry hosted ledgers, Unix-socket Ed25519 Payout Authority signers, payout-journal crash recovery, and VPS treasury runbooks |
| `authoritative-spend-control-and-order-engine` | `skills/authoritative-spend-control-and-order-engine/SKILL.md` | Coordinate hosted order holds, delivered-only seller payout gating, and unsent external payout cancellation with Spend Control |
| `x402-delivery-recovery-and-crash-reconciliation` | `skills/x402-delivery-recovery-and-crash-reconciliation/SKILL.md` | Reconcile interrupted refunds, expired pre-submit holds, and multi-owner hold isolation across restarts |

## Startup Protocol

1. Verify `HostedAllowancePilotLedger` defaults strictly OFF unless explicit treasury configuration is supplied, enforces zero fallback treasury addresses, and maintains exact double-entry conservation (`verifyLedgerConservation().balanced === true`).
2. Confirm `agent-os-treasury-signer.mjs` listens ONLY on a restricted Unix socket (`0660`), refuses non-loopback bindings, verifies independent Ed25519 Payout Authority signatures (never issuable by the PM2/web user), and journals every signed txHash/nonce to durable `payout-journal.json` before returning.
3. Confirm `agent-os-payout-worker.mjs` gates seller payouts strictly on verified `delivered` orders, absorbs network fee spikes above signed `maxBuyerFeeAtomic` into `operator_fee_expense`, and keeps pinned-origin owner withdrawals working even while an agent budget is frozen.

## Key Rules

1. **Zero secrets or operator addresses in git** — Never commit real treasury addresses, keystores, passphrases, or payout authority keys to source, workflows, PM2 configs, or logs.
2. **Never use `--once` as a read-only health check** — `agent-os-payout-worker.mjs --once` processes live payouts; inspect `/run/agent-os-payout/readiness.json` (`0640`) and authenticated `/api/v1/hosted-balance/status` instead.
3. **Delivered-only seller payouts & exact unsent cancel** — Never disburse seller payables before `order.status === 'delivered'`; cancelling an unsent external payout is strictly forbidden once `txHash` or `nonce` exists and must release both ledger and Spend Control holds.
4. **Consistent disaster-recovery snapshots** — Back up `hosted-allowance-ledger.sqlite`, `spend-control-orders.sqlite`, `payout-journal.json`, and the lobby user's `~/.agent-os-lobby/` task store + private artifacts together; never rewind the ledger to match a stale task file.

## Verification Evidence

Run `npx tsx agent-os/scripts/verify-phase36-autonomous-agent-payments.ts` (`AO-36T`, `AO-36U`, `AO-36AB`, `AO-36AC`, `AO-36AD`) to verify real spawned signer daemon restarts, Ed25519 authority checks, fee-spike accounting, and double-entry solvency.
