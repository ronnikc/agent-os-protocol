<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 59 (`v8.4.0`) — Declarative Swarm Protocols & Budgeted Multi-Topology Message Bus

**Target Release:** `v8.4.0` (fourth of seven releases on the [`v8.1.0 → v9.0.0` Roadmap](../roadmap-v8.1-to-v9.0.md))  
**Released Baseline:** `v8.3.0` @ `356ae056` (Release `53083417868` `13/13` PASS, Tag Deploy `53083417772` PASS) + `main` @ `b1353f23` (PR `#926` post-publication download manifest & `SHA256SUMS.txt` sync, `13/13` CI PASS)  
**Version Freeze:** Root `package.json` remains **`8.3.0`** throughout Sprints `59.0.0`–`59.0.3` and Astra independent review (`59.0.4`) until separate explicit Owner release authorization.  
**Traceability:** `V9-16`, `V9-17`, `V9-24`, `E59-01`–`E59-06`

---

## 1. Product Goal & Core Invariants

Elevate multi-agent coordination beyond `boss-led` and `self-organizing` with four declarative, side-by-side comparable **Swarm Communication Protocols** (**Hierarchical**, **Peer-to-Peer Mesh**, **Adversarial Structured Debate**, and **Self-Organizing Blackboard**) running over a high-integrity, send-budgeted **Swarm Message Bus**:

1. **Budgeted, Recipient-Checked Swarm Message Bus (`V9-16`, `59.0.1`):**
   - Provides private inboxes (`dm`) and topical boards (`board`) backed by an authoritative server principal/ACL registry (`403 RECIPIENT_FORBIDDEN`, `403 CHANNEL_FORBIDDEN`, `403 SENDER_REVOKED`).
   - Enforces hard per-agent and per-run budgets across all 8 dimensions: message count, payload & cumulative bytes, fan-out width, round count, queue depth, wall-clock duration, bounded in-flight inference concurrency slots, and metered cost (Browse-Only **`$0`** default; explicit operator opt-in required for any positive cap) — failing closed with `429 AGENT_SEND_BUDGET_EXCEEDED` / typed `429` codes.
   - Atomically reserves budgets, verifies ACLs, records a unique hash-chained message entry, and commits delivery intents together in out-of-checkout private storage (`0o700`/`0o600`, refusing symlinks/hardlinks, authenticated with HMAC-SHA256 on restart so tampered logs fail closed and spent budgets never reset).
   - Enforces stable `messageId` idempotency (identical canonical retry returns original committed receipt even across restart after commit before acknowledgement; conflicting payload fails closed with `409 MESSAGE_ID_CONFLICT`).
   - Re-evaluates live sender and recipient ACLs on **delivery** and **log replay** (revoking a recipient immediately blocks reading queued or historical messages).
   - Fences interrupted in-flight metered calls across restart (`uncertain_fenced`, `409 RESERVATION_RECONCILIATION_REQUIRED`) until an authorized operator explicitly reconciles whether external billing occurred.
   - Keeps every bus message strictly `authorityBoundary: 'informational-only'` — a delivery log alone confers zero voting, execution, merge, or spend authority.
2. **Declarative Multi-Topology Protocol Runners & Verified Consensus (`V9-17`, `59.0.2`):**
   - Parses bounded data-only `swarm-protocol.yaml` (`swarm-protocol/v1`) via a zero-eval, zero-third-party strict parser with a versioned closed allowlist rejecting unknown fields, duplicate keys, anchors/aliases/merge keys, custom tags, and unbounded expansion.
   - Executes all four protocols (**`hierarchical`**, **`peer_to_peer`**, **`adversarial_debate`** `PRO` vs `CON` + independent judge, **`self_organizing`**) through real runners over `SwarmMessageBus`.
   - Freezes `(runId, roundNumber, protocol, question, evidenceRevision, roster, distinctPrincipals, judgeEligibility, quorum, tieRule, timeoutRule)` per round and binds every cryptographically authenticated vote to that exact canonical digest.
   - Fails closed on forged/untrusted votes (`403 FORGED_VOTE_REJECTED`), self-votes (`403 SELF_VOTE_FORBIDDEN`), alias voting by two agents mapped to one principal (`403 ALIAS_VOTE_FORBIDDEN`), cross-round replay (`409 VOTE_ROUND_REPLAY`), stale evidence (`409 VOTE_STALE_EVIDENCE`), and conflicted judges (`403 JUDGE_CONFLICT_FORBIDDEN`).
   - Explicitly surfaces missing quorum (`unresolved_no_quorum`), ties (`unresolved_tie` / `escalate_human`), timeouts (`unresolved_timeout`), and dissenting votes (`dissent[]`).
   - Enforces that switching topology (`switchProtocol`) **never** extends permissions and **never** resets spent bus budgets or reservations.
   - Exposes Desktop Workbench routes (`/api/workbench/phase59/*`) and Hosted Lobby routes (`/api/v1/agent-lobby/lobbies/:lobbyId/swarm-protocols/*` with live 6-role RBAC across SQLite WAL v3 & v4) plus a zero-key deterministic 3-protocol comparison runner clearly separating `scripted_offline_fixture` from `live_model_run`.
3. **Protocol Picker, Live Message-Flow & Consensus Comparison UI (`V9-17`, `59.0.3`):**
   - Ships a strict-CSP Protocol Picker, Live Message-Flow & Verified 3-Protocol Consensus Comparison surface inside Desktop Workbench (`ProcessFlowCanvas` / `SwarmProtocolComparisonPanel.tsx`), Hosted Panel (`hosted-process-flow.js` with `0` Guest console/401/403 errors), and a standalone `connect-src 'none'` offline replay (`/proof-pack/swarm-protocol-replay.html`) — zero inline scripts, zero inline `style=` attributes, zero external CDNs.
   - Verifies Desktop, Hosted, and offline replay via real Headless Chrome CDP at `1440×900` and `390×844` (`0px` overflow, `0` CSP/console errors) and wires `npm run verify-phase59` at the front of `verify-all`.

## 2. Linear R-35 Sprint Stack
- `59.0.0` (`sprint/59.0.0-baseline-and-spec`): Baseline contract, `swarm-protocol/v1` JSON schema, traceability matrix, and 6-class evidence register.
- `59.0.1` (`sprint/59.0.1-swarm-message-bus`): `packages/protocol-core/src/swarm-message-bus.ts` + `agent-os/scripts/verify-phase59-swarm-message-bus.ts`.
- `59.0.2` (`sprint/59.0.2-swarm-protocols-and-routes`): `packages/protocol-core/src/swarm-protocols.ts`, Desktop & Hosted routes + `agent-os/scripts/verify-phase59-swarm-protocols.ts`.
- `59.0.3` (`sprint/59.0.3-protocol-ui-and-cdp-gates`): Protocol Picker, Live Message-Flow & 3-Protocol Comparison UI (Desktop, Hosted, `/proof-pack/swarm-protocol-replay.html`), `verify-phase59-protocol-ui.ts`, and unified `verify-phase59.ts` at front of `verify-all`.
- `59.0.4` (`sprint/59.0.4-review-remediation`): Independent Astra audit, consolidated remediation PR, and separately authorized `release/v8.4.0`.

## 3. Preserved Boundaries
- Locked `docs/phase-38/`–`docs/phase-42/` and Draft PRs `#647` & `#781` remain untouched.
- Parallel signing tracks and physical AMD hardware checks (`O1`–`O8`, `V9-24`) remain honestly `Pending`.
