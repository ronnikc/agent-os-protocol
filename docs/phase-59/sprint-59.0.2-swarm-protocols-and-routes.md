<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 59.0.2 — Declarative Swarm Protocols, Verified Consensus & Desktop/Hosted Routes

**Branch:** `sprint/59.0.2-swarm-protocols-and-routes` (stacked on `59.0.1`)  
**Traceability:** `V9-17`, `E59-03`

## Scope
- `packages/protocol-core/src/swarm-protocols.ts` (exported via `packages/protocol-core/src/index.ts`):
  - Zero-eval bounded data-only YAML parser (`parseSwarmProtocolYaml`) enforcing `swarm-protocol/v1` closed allowlist and rejecting unknown fields, duplicate keys, anchors/aliases/merge keys, custom tags, and unbounded expansion.
  - Declarative protocol runners over `SwarmMessageBus` for all 4 topologies: `hierarchical`, `peer_to_peer`, `adversarial_debate` (`PRO` vs `CON` + independent judge), and `self_organizing`.
  - Per-round frozen canonical decision tuple `(question, evidenceRevision, roster, distinctPrincipals, judgeEligibility, quorum, tieRule, timeoutRule)` bound cryptographically into every authenticated vote (`403 FORGED_VOTE_REJECTED`, `403 SELF_VOTE_FORBIDDEN`, `403 ALIAS_VOTE_FORBIDDEN`, `409 VOTE_ROUND_REPLAY`, `409 VOTE_STALE_EVIDENCE`, `403 JUDGE_CONFLICT_FORBIDDEN`).
  - Explicit unresolved outcomes (missing quorum, ties, timeouts) and preserved dissent lists; delivery log messages never count as votes; topology switching never widens permissions or resets spent budgets.
  - Zero-key deterministic 3-protocol comparison runner (`scripted_offline_fixture` strictly separated from `live_model_run`).
- Desktop routes `agent-os/scripts/panel-routes/phase59-swarm-protocols-routes.ts` mounted in `agent-os-panel-server.ts` (paired operator auth, `$0` default, `Cache-Control: private, no-store`).
- Hosted routes `packages/lobby-server/src/routes/swarm-protocols-routes.ts` mounted in `packages/lobby-server/src/server.ts` (live 6-role RBAC before and after `readBody`, SQLite WAL v3 & v4 compatibility).
- `agent-os/scripts/verify-phase59-swarm-protocols.ts` verifying every protocol, attack vector, route, SQLite v3/v4 store, and restart continuity case.
