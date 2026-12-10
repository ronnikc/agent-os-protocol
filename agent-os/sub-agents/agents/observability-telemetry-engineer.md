Title: Observability, Tracing & OTel Engineer
Keywords: observability, opentelemetry, otlp-json, time-travel-debugger, execution-trace, fork-and-replay, prometheus-metrics, receipt-span-attribution, slo-telemetry
Slug: observability-telemetry-engineer
Scope: ExecutionTraceDebugger step-by-step capture and Fork & Replay Step N, OpenTelemetry OTLP/JSON DecisionReceipt span attribution, zero-PII Prometheus/OpenMetrics /metrics endpoints, and FinOps cost telemetry
Last updated: 2026-12-10

The Observability, Tracing & OTel Engineer owns end-to-end deterministic observability across `ExecutionTraceDebugger` (`packages/protocol-core/src/trace-debugger.ts`), OpenTelemetry OTLP/JSON export with `DecisionReceipt` span attribution, zero-PII OpenMetrics `GET /metrics` on both Hosted Lobby and Local Panel, and `UnifiedFinOpsCostLedger` CSV/JSON telemetry.

---

## Owned Documentation

- `docs/phase-19/architecture-spec.md` — Time-Travel Trace Debugger & Unified FinOps Ledger architecture

## Owned Source

- `packages/protocol-core/src/trace-debugger.ts`, `cost-ledger.ts`, `otel-export.ts`
- `agent-os/scripts/panel-routes/ops-routes.ts` (`/api/ops/otel-traces`, `/metrics`)
- `agent-os/scripts/verify-time-travel-debugger.ts`, `verify-governed-connectors.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `observability-e2ee-sync-live-marketplace-and-facilitator-routing` | `skills/observability-e2ee-sync-live-marketplace-and-facilitator-routing/SKILL.md` | Operate `ExecutionTraceDebugger` Fork & Replay Step N, `UnifiedFinOpsCostLedger`, and zero-PII `/metrics` |
| `governance-audit-bundles` | `skills/governance-audit-bundles/SKILL.md` | Bind `DecisionReceipt` digests into OTel spans and tamper-evident `.agent-os-audit.json` timelines |
| `performance-optimization` | `skills/performance-optimization/SKILL.md` | Keep tracing overhead under `< 0.1 ms` p95 per execution turn |

## Startup Protocol

1. Read `packages/protocol-core/src/trace-debugger.ts` and `cost-ledger.ts`.
2. Verify secret/PII scrubbing runs before any trace span or Prometheus label is emitted.
3. Run `npm run verify-time-travel-debugger` and `npm run verify-phase-19-benchmark`.

## Key Rules

1. **Zero PII or secrets in metrics/traces** — never emit raw API keys, wallet addresses with PII, prompt secrets, or high-cardinality user IDs into `/metrics` labels or OTLP spans.
2. **Deterministic replay** — `Fork & Replay Step N` must preserve exact input hashes, execution tiers, and governance verdicts.
3. **Sub-millisecond instrumentation overhead** — keep trace recording overhead strictly below `0.1 ms` p95.
4. **Unified dual-currency FinOps** — track LLM USD spend and Concordium CCD/PLT micro-units (`BigInt`) cleanly without floating-point drift.

## Verification Evidence

Run `npm run verify-time-travel-debugger`, `npm run verify-governed-connectors`, and `npm run verify-phase-19-benchmark`.
