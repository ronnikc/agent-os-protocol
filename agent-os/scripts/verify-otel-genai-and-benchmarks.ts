// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * AO-30E Verification Gate — OpenTelemetry GenAI Semantic Conventions,
 * Secret-Redacted OTLP/JSON Export, Prometheus Governance Metrics & v4 Benchmarks.
 */

import assert from 'node:assert/strict';
import {
  AGENT_OS_GOV_ATTR,
  OTEL_GENAI_ATTR,
  OtelGenAiTelemetryRecorder,
} from '@agent-os-protocol/protocol-core';
import { runV4BenchmarkSuite } from '../../scripts/benchmark-v4.js';

async function main() {
  console.log('\n=== AO-30E: OpenTelemetry GenAI Conventions & v4 Benchmark Gate ===');

  // 1. OTel GenAI semantic convention spans & secret redaction
  const rec = new OtelGenAiTelemetryRecorder('agent-os-protocol', '5.5.0');
  rec.recordSpan({
    name: 'governance.verify_receipt',
    system: 'google_gemini',
    operationName: 'governance_gate',
    model: 'gemini-4-neon',
    inputTokens: 420,
    outputTokens: 128,
    durationMs: 1.85,
    agentSlug: 'security',
    sessionId: 'swarm-30e',
    receiptDigest: 'a'.repeat(64),
    pqAlgorithm: 'ML-DSA-65',
    delegationDepth: 2,
    reactiveTokensSaved: 1800,
    note: 'Never leak sk-proj-secret12345678901234567890 or AIzaSyD1234567890123456789012345',
  });
  rec.recordSpan({
    name: 'governance.refusal',
    system: 'anthropic',
    operationName: 'execute_tool',
    model: 'claude-sonnet-4-6',
    durationMs: 0.4,
    refusalCode: 'APPROVAL_REQUIRED',
    killSwitchActive: true,
  });

  const otlp = rec.exportOtlpJson();
  const serialized = JSON.stringify(otlp);
  assert.ok(serialized.includes(OTEL_GENAI_ATTR.SYSTEM), 'Missing gen_ai.system attribute');
  assert.ok(serialized.includes(OTEL_GENAI_ATTR.REQUEST_MODEL), 'Missing gen_ai.request.model attribute');
  assert.ok(serialized.includes(AGENT_OS_GOV_ATTR.RECEIPT_DIGEST), 'Missing agent_os.governance.receipt_digest');
  assert.ok(serialized.includes('[REDACTED_SECRET]'), 'Secret scrubbing must redact inline API keys');
  assert.ok(!serialized.includes('sk-proj-secret12345678901234567890'), 'Raw OpenAI key leaked into OTLP');
  assert.ok(!serialized.includes('AIzaSyD1234567890123456789012345'), 'Raw Google key leaked into OTLP');

  // 2. Prometheus governance metrics rendering
  const prom = rec.renderPrometheusGovernanceMetrics();
  assert.ok(prom.includes('agent_os_receipts_verified_total 1'));
  assert.ok(prom.includes('agent_os_kill_switch_halts_total 1'));
  assert.ok(prom.includes('agent_os_reactive_tokens_saved_total 1800'));
  assert.ok(prom.includes('agent_os_refusals_total{code="APPROVAL_REQUIRED"} 1'));
  assert.ok(prom.includes('agent_os_pq_verify_duration_ms_count 1'));

  // 3. Reproducible v4 Benchmark Suite executes cleanly within latency budgets
  const bench = await runV4BenchmarkSuite();
  assert.ok(bench.rosterSize >= 120, `Expected rosterSize >= 120, got ${bench.rosterSize}`);
  assert.ok(bench.ed25519SignAndVerifyP95Ms < 50, `Ed25519 p95 too slow: ${bench.ed25519SignAndVerifyP95Ms}ms`);
  assert.ok(bench.smartDispatch120P95Ms < 10, `SmartDispatch-120 p95 too slow: ${bench.smartDispatch120P95Ms}ms`);
  assert.ok(bench.mlDsa65VerifyP95Ms < 150, `ML-DSA-65 verify p95 too slow: ${bench.mlDsa65VerifyP95Ms}ms`);

  console.log(
    `  [PASS] OTel GenAI + secret redaction + Prometheus metrics & v4 benchmarks verified (Ed25519=${bench.ed25519SignAndVerifyP95Ms}ms, ML-DSA-65-verify=${bench.mlDsa65VerifyP95Ms}ms, SmartDispatch-120=${bench.smartDispatch120P95Ms}ms)`,
  );
}

main().catch((err) => {
  console.error('[verify-otel-genai-and-benchmarks] FAILED:', err);
  process.exit(1);
});
