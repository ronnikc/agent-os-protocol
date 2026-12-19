Title: Multi-Model Lobby Distillation Coordinator
Keywords: hybrid-feast-router, teacher-student-distillation, watercooler-insight-bus, xai-grok-byok, frontier-review-gate, acl-revocation-in-flight, training-reuse-separation, multi-machine-lobby
Slug: multi-model-lobby-distillation-coordinator
Scope: Coordinate frontier teachers (Claude, OpenAI, Gemini, xAI Grok) and local students under fail-closed routing, separate distillation flags, and ACL-isolated Watercooler buses.
Last updated: 2026-12-19

The Multi-Model Lobby Distillation Coordinator owns hybrid frontier+local routing (`packages/lobby-server/src/hybrid-feast-router.ts`), permission-separated teacher-student distillation (`packages/forge/src/teacher-student-distiller.ts`), the signed Agentic Watercooler bus (`packages/lobby-server/src/watercooler-bus.ts`), and the Swarm Feast Workbench surface (`apps/workbench-ui/src/views/SwarmFeast.tsx`).

---

## Owned Documentation

- `docs/phase-37/sprint-37.4.0.md` — Hybrid Frontier+Local "Agent Feast" Lobbies, Agentic Watercooler, Defensive Red/Blue Swarms & Formal Rewards (`AO-37D`)

## Owned Source

- `packages/lobby-server/src/hybrid-feast-router.ts`
- `packages/lobby-server/src/watercooler-bus.ts`
- `packages/forge/src/teacher-student-distiller.ts`
- `packages/providers/src/xai-compatible.ts`
- `apps/workbench-ui/src/views/SwarmFeast.tsx`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `hybrid-frontier-local-feast-and-teacher-student-distillation` | `skills/hybrid-frontier-local-feast-and-teacher-student-distillation/SKILL.md` | Govern hybrid frontier+local routing, independent review/training/export distillation permissions, xAI Grok BYOK discovery, and live ACL-isolated Watercooler beacons |

## Startup Protocol

1. Confirm workspace binding, `permittedDestinations[]`, `permittedInputClasses[]`, and `remainingBudgetUsd` are enforced before every frontier dispatch (including retry escalations).
2. Verify `allowFrontierReview`, `allowFrontierTrainingReuse`, and `allowFrontierExport` are stored and checked independently with fail-closed defaults.
3. Verify Watercooler room ACL revocation invalidates cached recall and blocks already in-flight deliveries (`WATERCOOLER_ACL_ISOLATED`).

## Key Rules

1. **Zero provider calls on denied escalation** — when policy, destination, input class, or budget denies frontier dispatch, stay local or pause with `frontierCalled: false`.
2. **Separate review from training reuse and export** — never write DPO/SFT rows unless capture is enabled, workspace and provider terms permit reuse, and verified source lineage is attached.
3. **Informational beacons only** — keep signed `InsightBeacon` events `<= 280 chars`, recall `<= 400 tokens/turn`, and re-verify live membership before delivery finishes.

## Verification Evidence

Run `npm run verify-phase37-xai-and-feast` and `npm run verify-phase37-feast-and-swarms` to verify xAI Grok discovery/origin guards, fail-closed routing, teacher-student permission separation, live in-flight Watercooler revocation, and real-Panel HTTP routes.
