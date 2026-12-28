// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 53 (Sprint 53.0.3 / P15 + P16) Verification Suite:
 * Transactional Multi-Worker PostgreSQL 16+ Governance Plane alongside SQLite WAL parity:
 * - `403 model_unpriced` fail-closed pricing lookup
 * - Real 2-worker atomic `429 budget_exceeded` race for last `$0.50` of `$1.00` cap (`BT-01`)
 * - Unknown-outcome lock (`409 RECONCILIATION_REQUIRED`) & single settlement (`BT-02`, `BT-03`)
 * - Concurrent single-use `DecisionReceipt` race (`409 RECEIPT_REPLAYED`, `RT-01`)
 * - End-to-end prompt & OTLP trace regional residency (`403 RESIDENCY_VIOLATION`) + redaction
 *
 * Honesty Rule:
 * - When `AGENT_OS_TEST_POSTGRES_URL` is set, connects via real `pg.Pool` to a live PostgreSQL 16+ server.
 * - When `AGENT_OS_REQUIRE_LIVE_POSTGRES=1` (mandatory in `.github/workflows/verify.yml` `postgres-governance`),
 *   missing or unreachable Postgres FAILS CLOSED.
 * - On local machines without a Postgres daemon, executes full SQLite WAL parity and explicitly logs
 *   `[SKIP-NO-PG-DAEMON]` without fabricating live PostgreSQL evidence.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import {
  exportResidencyCheckedOtlpTraces,
  PostgresGovernancePlane,
  SqliteGovernancePlane,
  type GovernancePlane,
} from '@agent-os/lobby-server';

const ROOT = resolve(process.cwd());

async function runGovernanceSuite(plane: GovernancePlane, tag: string): Promise<void> {
  await plane.initializeSchema();

  const tenantId = `tenant-eu-${plane.backend}`;
  const budgetId = `budget-race-${plane.backend}`;
  const residency = {
    tenantId,
    allowedRegions: ['eu-central-1', 'eu-west-1'],
    requirePromptRedactionInTraces: true,
    allowedCollectorHosts: ['otel.eu.example.internal'],
  };
  await plane.setTenantResidencyPolicy(residency);

  // Register priced EU model ($0.50 per 1k input, $0 per output -> 1000 input tokens = 500,000 micro-USD = $0.50)
  await plane.upsertModelPricing({
    modelId: 'eu-reasoning-v1',
    inputMicroUsdPer1k: 500_000,
    outputMicroUsdPer1k: 0,
    providerRegion: 'eu-central-1',
  });
  await plane.upsertModelPricing({
    modelId: 'us-only-model-v1',
    inputMicroUsdPer1k: 100_000,
    outputMicroUsdPer1k: 0,
    providerRegion: 'us-east-1',
  });

  // 1. Fail-closed `403 model_unpriced`
  await plane.createOrResetBudget({ budgetId, tenantId, capMicroUsd: 1_000_000 });
  const unpriced = await plane.reserveModelCall({
    budgetId,
    tenantId,
    workerId: 'worker-a',
    operationId: `${plane.backend}-op-unpriced`,
    modelId: 'mystery-unpriced-model-999',
    estimatedInputTokens: 1000,
    estimatedOutputTokens: 0,
    promptRegion: 'eu-central-1',
  });
  assert.equal(unpriced.ok, false);
  assert.equal(unpriced.status, 403);
  assert.equal(unpriced.code, 'model_unpriced');
  const snapAfterUnpriced = await plane.getBudgetSnapshot(budgetId);
  assert.equal(snapAfterUnpriced?.reservedMicroUsd, 0);

  // 2. Formal trace BT-01: Two concurrent workers racing for the last $0.50 of $1.00!
  const tracesDoc = JSON.parse(
    readFileSync(join(ROOT, 'spec', 'formal', 'policy-kernel-v1.1-traces.json'), 'utf8'),
  ) as {
    budgetTraces: Array<{ id: string; capMicroUsd: number; expectRaceWinners: number; expectRaceBudgetExceeded: number; expectFinalCommittedMicroUsd: number }>;
  };
  const bt01 = tracesDoc.budgetTraces.find((t) => t.id === 'BT-01-last-dollar-mutual-exclusion')!;
  await plane.createOrResetBudget({ budgetId, tenantId, capMicroUsd: bt01.capMicroUsd });

  const initRes = await plane.reserveModelCall({
    budgetId,
    tenantId,
    workerId: 'worker-0',
    operationId: `${plane.backend}-bt01-init`,
    modelId: 'eu-reasoning-v1',
    estimatedInputTokens: 1000, // $0.50
    estimatedOutputTokens: 0,
    promptRegion: 'eu-central-1',
  });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.status, 201);
  assert.equal(initRes.remainingMicroUsd, 500_000);

  // Launch TWO concurrent workers racing for the remaining $0.50 simultaneously
  const [race1, race2] = await Promise.all([
    plane.reserveModelCall({
      budgetId,
      tenantId,
      workerId: 'worker-1',
      operationId: `${plane.backend}-bt01-w1`,
      modelId: 'eu-reasoning-v1',
      estimatedInputTokens: 1000, // $0.50
      estimatedOutputTokens: 0,
      promptRegion: 'eu-central-1',
      lockHoldMsForTest: plane.backend === 'postgres' ? 40 : 0,
    }),
    plane.reserveModelCall({
      budgetId,
      tenantId,
      workerId: 'worker-2',
      operationId: `${plane.backend}-bt01-w2`,
      modelId: 'eu-reasoning-v1',
      estimatedInputTokens: 1000, // $0.50
      estimatedOutputTokens: 0,
      promptRegion: 'eu-central-1',
      lockHoldMsForTest: plane.backend === 'postgres' ? 40 : 0,
    }),
  ]);

  const winners = [race1, race2].filter((r) => r.ok);
  const losers = [race1, race2].filter((r) => !r.ok);
  assert.equal(winners.length, bt01.expectRaceWinners, `${tag}: strictly 1 concurrent worker may win last $0.50`);
  assert.equal(losers.length, bt01.expectRaceBudgetExceeded, `${tag}: strictly 1 concurrent worker must get 429 budget_exceeded`);
  assert.equal(losers[0]!.ok, false);
  if (!losers[0]!.ok) {
    assert.equal(losers[0]!.status, 429);
    assert.equal(losers[0]!.code, 'budget_exceeded');
  }
  const snapRace = await plane.getBudgetSnapshot(budgetId);
  assert.equal((snapRace?.spentMicroUsd ?? 0) + (snapRace?.reservedMicroUsd ?? 0), bt01.expectFinalCommittedMicroUsd);

  // 3. Formal traces BT-02 & BT-03: single-settlement + unknown-outcome lock & reconciliation
  const bt2Budget = `budget-bt02-${plane.backend}`;
  await plane.createOrResetBudget({ budgetId: bt2Budget, tenantId, capMicroUsd: 1_000_000 });
  const rHold = await plane.reserveModelCall({
    budgetId: bt2Budget,
    tenantId,
    workerId: 'worker-1',
    operationId: `${plane.backend}-bt02-op1`,
    modelId: 'eu-reasoning-v1',
    estimatedInputTokens: 1500, // $0.75
    estimatedOutputTokens: 0,
    promptRegion: 'eu-central-1',
  });
  assert.equal(rHold.ok, true);

  const mkUnk = await plane.markUnknownOutcome({
    budgetId: bt2Budget,
    operationId: `${plane.backend}-bt02-op1`,
    reason: 'Lost provider HTTP response after TCP disconnect',
  });
  assert.equal(mkUnk.ok, true);
  assert.equal(mkUnk.reservedMicroUsd, 750_000);

  // Retrying same op fails closed (`409 RECONCILIATION_REQUIRED`)
  const retryUnk = await plane.reserveModelCall({
    budgetId: bt2Budget,
    tenantId,
    workerId: 'worker-1',
    operationId: `${plane.backend}-bt02-op1`,
    modelId: 'eu-reasoning-v1',
    estimatedInputTokens: 1500,
    estimatedOutputTokens: 0,
    promptRegion: 'eu-central-1',
  });
  assert.equal(retryUnk.ok, false);
  assert.equal(retryUnk.status, 409);
  assert.equal(retryUnk.code, 'RECONCILIATION_REQUIRED');

  // Competing worker cannot spend funds locked by unknown_outcome (`429 budget_exceeded`)
  const otherDuringUnk = await plane.reserveModelCall({
    budgetId: bt2Budget,
    tenantId,
    workerId: 'worker-2',
    operationId: `${plane.backend}-bt02-op2`,
    modelId: 'eu-reasoning-v1',
    estimatedInputTokens: 1000, // $0.50 (> $0.25 remaining)
    estimatedOutputTokens: 0,
    promptRegion: 'eu-central-1',
  });
  assert.equal(otherDuringUnk.ok, false);
  assert.equal(otherDuringUnk.status, 429);
  assert.equal(otherDuringUnk.code, 'budget_exceeded');

  // Reconcile as released -> capacity frees cleanly and worker-2 succeeds, settles once, rejects double settle!
  const recRel = await plane.reconcileUnknownOutcome({
    budgetId: bt2Budget,
    operationId: `${plane.backend}-bt02-op1`,
    outcome: 'released',
  });
  assert.equal(recRel.ok, true);
  assert.equal(recRel.reservedMicroUsd, 0);

  const w2After = await plane.reserveModelCall({
    budgetId: bt2Budget,
    tenantId,
    workerId: 'worker-2',
    operationId: `${plane.backend}-bt02-op2`,
    modelId: 'eu-reasoning-v1',
    estimatedInputTokens: 1000, // $0.50
    estimatedOutputTokens: 0,
    promptRegion: 'eu-central-1',
  });
  assert.equal(w2After.ok, true);

  const s1 = await plane.settleReservation({ budgetId: bt2Budget, operationId: `${plane.backend}-bt02-op2` });
  assert.equal(s1.ok, true);
  assert.equal(s1.spentMicroUsd, 500_000);
  const sDup = await plane.settleReservation({ budgetId: bt2Budget, operationId: `${plane.backend}-bt02-op2` });
  assert.equal(sDup.ok, false);
  assert.equal(sDup.status, 409);
  assert.equal(sDup.code, 'ALREADY_SETTLED');

  // 4. Formal trace RT-01: Two concurrent workers racing to consume identical single-use DecisionReceipt
  const rcptDigest = `${plane.backend === 'postgres' ? 'a' : 'b'}`.repeat(64);
  const [rc1, rc2] = await Promise.all([
    plane.consumeDecisionReceipt({ payloadDigest: rcptDigest, requestId: 'req-rt01', signerId: 'owner', workerId: 'worker-1' }),
    plane.consumeDecisionReceipt({ payloadDigest: rcptDigest, requestId: 'req-rt01', signerId: 'owner', workerId: 'worker-2' }),
  ]);
  const rcWin = [rc1, rc2].filter((x) => x.ok);
  const rcLose = [rc1, rc2].filter((x) => !x.ok);
  assert.equal(rcWin.length, 1, `${tag}: strictly 1 worker may consume a single-use DecisionReceipt`);
  assert.equal(rcLose.length, 1);
  if (!rcLose[0]!.ok) {
    assert.equal(rcLose[0]!.status, 409);
    assert.equal(rcLose[0]!.code, 'RECEIPT_REPLAYED');
  }

  // 5. End-to-end prompt + OTLP trace regional residency (`403 RESIDENCY_VIOLATION` + redaction)
  const crossRegionPrompt = await plane.reserveModelCall({
    budgetId: bt2Budget,
    tenantId,
    workerId: 'worker-1',
    operationId: `${plane.backend}-residency-bad-prompt`,
    modelId: 'eu-reasoning-v1',
    estimatedInputTokens: 100,
    estimatedOutputTokens: 0,
    promptRegion: 'us-east-1',
  });
  assert.equal(crossRegionPrompt.ok, false);
  assert.equal(crossRegionPrompt.status, 403);
  assert.equal(crossRegionPrompt.code, 'RESIDENCY_VIOLATION');

  const crossRegionModel = await plane.reserveModelCall({
    budgetId: bt2Budget,
    tenantId,
    workerId: 'worker-1',
    operationId: `${plane.backend}-residency-bad-model`,
    modelId: 'us-only-model-v1',
    estimatedInputTokens: 100,
    estimatedOutputTokens: 0,
    promptRegion: 'eu-central-1',
  });
  assert.equal(crossRegionModel.ok, false);
  assert.equal(crossRegionModel.status, 403);
  assert.equal(crossRegionModel.code, 'RESIDENCY_VIOLATION');

  const loadedPolicy = await plane.getTenantResidencyPolicy(tenantId);
  assert.ok(loadedPolicy, `${tag}: persisted tenant residency policy must be readable`);
  const sampleAutomations = [
    {
      execId: 'exec-1',
      ruleId: 'rule-1',
      ruleName: 'EU Compliance Audit',
      triggerKind: 'cron' as const,
      targetAgent: 'auditor',
      status: 'dispatched' as const,
      at: '2026-12-29T12:00:00Z',
      renderedPrompt: 'Confidential EU prompt with secret sk-live1234567890abcdef1234',
    },
  ];
  const badOtlpRegion = exportResidencyCheckedOtlpTraces({
    exportInput: { workspaceName: 'eu-ws', automations: sampleAutomations },
    residencyPolicy: loadedPolicy,
    collectorUrl: 'https://otel.eu.example.internal/v1/traces',
    collectorRegion: 'us-east-1',
  });
  assert.equal(badOtlpRegion.ok, false);
  assert.equal(badOtlpRegion.status, 403);
  assert.equal(badOtlpRegion.code, 'RESIDENCY_VIOLATION');

  const badOtlpHost = exportResidencyCheckedOtlpTraces({
    exportInput: { workspaceName: 'eu-ws', automations: sampleAutomations },
    residencyPolicy: loadedPolicy,
    collectorUrl: 'https://rogue-collector.example.com/v1/traces',
    collectorRegion: 'eu-central-1',
  });
  assert.equal(badOtlpHost.ok, false);
  assert.equal(badOtlpHost.status, 403);
  assert.equal(badOtlpHost.code, 'RESIDENCY_VIOLATION');

  const goodOtlp = exportResidencyCheckedOtlpTraces({
    exportInput: { workspaceName: 'eu-ws', automations: sampleAutomations },
    residencyPolicy: loadedPolicy,
    collectorUrl: 'https://otel.eu.example.internal/v1/traces',
    collectorRegion: 'eu-central-1',
  });
  assert.equal(goodOtlp.ok, true);
  assert.equal(goodOtlp.promptsRedacted, true);
  const serialized = JSON.stringify(goodOtlp.payload);
  assert.equal(serialized.includes('sk-live1234567890abcdef1234'), false, 'OTLP export must redact secrets');
  assert.equal(serialized.includes('Confidential EU prompt'), false, 'OTLP export must redact raw prompts under residency policy');
  assert.ok(serialized.includes('[PROMPT_REDACTED_BY_RESIDENCY_POLICY]'));
}

async function main(): Promise<void> {
  console.log('\n=== Phase 53 (Sprint 53.0.3 / P15) — Multi-Worker PostgreSQL 16+ & SQLite WAL Governance Plane ===');

  // 1. Always verify real SQLite WAL governance plane parity
  const workDir = mkdtempSync(join(tmpdir(), 'aos-phase53-sqlite-gov-'));
  const sqlitePlane = new SqliteGovernancePlane(join(workDir, 'gov.sqlite'));
  try {
    await runGovernanceSuite(sqlitePlane, 'SQLite WAL');
    console.log('  PASS 1 [NATIVE-CANDIDATE] SQLite WAL GovernancePlane: 403 model_unpriced, atomic 429 budget_exceeded, unknown-outcome lock, receipt replay & EU prompt/OTLP residency');
  } finally {
    sqlitePlane.close();
    rmSync(workDir, { recursive: true, force: true });
  }

  // 2. Real PostgreSQL 16+ two-worker transactional verification when AGENT_OS_TEST_POSTGRES_URL is configured
  const pgUrl = process.env.AGENT_OS_TEST_POSTGRES_URL?.trim() || '';
  const requirePg = process.env.AGENT_OS_REQUIRE_LIVE_POSTGRES === '1';

  if (!pgUrl) {
    if (requirePg) {
      throw new Error('AGENT_OS_REQUIRE_LIVE_POSTGRES=1 is set, but AGENT_OS_TEST_POSTGRES_URL is missing.');
    }
    console.log('  INFO 2 [SKIP-NO-PG-DAEMON] Live PostgreSQL 16+ container test skipped locally (AGENT_OS_TEST_POSTGRES_URL unset; enforced mandatory in CI postgres-governance job)');
    console.log('\nPhase 53 (Sprint 53.0.3 — Postgres/SQLite Governance) — SQLITE PARITY PASSED.\n');
    return;
  }

  const pool = new Pool({ connectionString: pgUrl, max: 6 });
  try {
    // Verify real server version is PostgreSQL 16+
    const verRes = await pool.query<{ version: string; num: string }>(
      "SELECT version(), current_setting('server_version_num') AS num",
    );
    const serverVersionNum = Number(verRes.rows[0]?.num ?? 0);
    assert.ok(serverVersionNum >= 160000, `Expected PostgreSQL 16+ (>=160000), got ${serverVersionNum} (${verRes.rows[0]?.version})`);

    // Clean any leftover test rows from prior runs on shared CI DB
    const pgPlane = new PostgresGovernancePlane(pool);
    await pgPlane.initializeSchema();
    await pool.query("DELETE FROM agent_os_gov_consumed_receipts WHERE request_id = 'req-rt01'");

    await runGovernanceSuite(pgPlane, 'PostgreSQL 16+');
    console.log(`  PASS 2 [CI-FIXTURE] Real PostgreSQL 16+ (${verRes.rows[0]?.version.split(' ').slice(0, 2).join(' ')}) 2-worker concurrent transactions: 403 model_unpriced, atomic 429 budget_exceeded (1/1 race), 409 RECONCILIATION_REQUIRED, 409 RECEIPT_REPLAYED & EU residency/OTLP`);
  } finally {
    await pool.end();
  }

  console.log('\nPhase 53 (Sprint 53.0.3 — Postgres/SQLite Governance) — ALL CHECKS PASSED.\n');
}

main().catch((err) => {
  console.error('[verify-phase53-postgres-governance] FAILED:', err);
  process.exit(1);
});
