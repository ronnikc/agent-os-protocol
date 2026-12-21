// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI runner for:
 *   - `agent-os eval replay <fixture.json> [--models provider:model,...] [--replay-dir <dir>] [--mock] [--json]`
 *   - `agent-os eval ablate <fixture.json> [--toggle <name,...>] [--mock] [--json]`
 *   - `agent-os eval security-recall [--json]`
 *   - `agent-os eval trial [--example] [--comparator <id>] [--require-delivery] [--revised-a] [--replay <file>] [--workspace <dir>] [--json]`
 *
 * Phase 16 / AO-16D + Phase 37 `v5.5.0` Job Trials:
 * Every report is explicitly labelled with its `executionMode` (`example` | `mock` | `replay` | `measured`).
 * Simulations/mocks NEVER run silently when `--mock` is omitted, and NEVER qualify a candidate
 * or propose a routing change.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  buildReleaseReadinessJobDefinition,
  buildSupplierQuoteJobDefinition,
  compareReleaseReadinessSubmission,
  compareSupplierQuoteSubmission,
  createJobTrialInputSnapshot,
  DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
  DEFAULT_SUPPLIER_QUOTE_INPUT,
  evaluateJobTrialSelection,
  evaluateSupplierQuoteExample,
  RELEASE_READINESS_JOB_ID,
  runTaskVerifier,
  SUPPLIER_QUOTE_COMPARISON_JOB_ID,
  type JobTrialCandidateEvidence,
  type JobTrialExecutionMode,
  type ReleaseReadinessSnapshotInput,
  type ReleaseReadinessSubmission,
  type SupplierQuoteComparisonInput,
  type SupplierQuoteSubmission,
} from '@agent-os-protocol/protocol-core';
import {
  runEvalReplayMatrix,
  validateEvalReplayFixture,
  type EvalCandidateModel,
} from '@agent-os/providers';
import {
  ALLOWED_ABLATION_TOGGLES,
  runHarnessAblationSuite,
  runSecurityRecallBenchmark,
} from '@agent-os/loop';

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function parseModels(raw?: string): EvalCandidateModel[] {
  if (!raw?.trim()) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf(':');
      if (idx <= 0) return { provider: 'local', model: entry };
      return { provider: entry.slice(0, idx), model: entry.slice(idx + 1) };
    });
}

function sanitizeDirSegment(label: string): string {
  return label.replace(/[^a-zA-Z0-9._-]+/g, '_');
}

function persistTrialArtifact(workspaceDir: string, trialId: string, payload: unknown): string {
  const dir = join(resolve(workspaceDir), '.agent-os', 'job-trials');
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${trialId}.json`);
  writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
  return filePath;
}

async function handleTrialSubcommand(args: string[]): Promise<void> {
  const asJson = args.includes('--json');
  const isExample = args.includes('--example');
  const isLive = args.includes('--live') || args.includes('--measured');
  const requireDeliveryTimes = args.includes('--require-delivery');
  const useRevisedA = args.includes('--revised-a');
  const comparatorId = argValue(args, '--comparator') ?? SUPPLIER_QUOTE_COMPARISON_JOB_ID;
  const replayFile = argValue(args, '--replay');
  const workspaceDir = argValue(args, '--workspace') ?? process.cwd();

  if (isLive) {
    const modelsArg = argValue(args, '--models');
    const configured = parseModels(modelsArg);
    if (configured.length === 0) {
      const guidance = {
        ok: false,
        code: 'JOB_TRIAL_CANDIDATES_NOT_CONFIGURED',
        error:
          'Measured live job trials require configured candidates (--models provider:model,...). No fallback provider or synthetic pass was used. Start the local Panel or run with --example for the offline sample.',
      };
      console.error(asJson ? JSON.stringify(guidance, null, 2) : guidance.error);
      process.exit(1);
    }
    const guidance = {
      ok: false,
      code: 'JOB_TRIAL_LIVE_REQUIRES_PANEL',
      error:
        'Live measured trials enforce Feast data/role/tool/cost policies and isolated scratch workspaces through the local Panel (/api/job-trials/runs). Start `agent-os panel` and use Workbench "Test this job", or pass --replay <file> to evaluate saved outputs.',
    };
    console.error(asJson ? JSON.stringify(guidance, null, 2) : guidance.error);
    process.exit(1);
  }

  if (replayFile) {
    const parsed = JSON.parse(readFileSync(resolve(replayFile), 'utf8')) as {
      comparatorId?: string;
      input?: Record<string, unknown>;
      candidates?: Array<{
        candidateId: string;
        label?: string;
        provider?: string;
        model?: string;
        candidateRevision?: string;
        submission: Record<string, unknown>;
        observedActions?: Array<{ tool: string; action?: string; forbidden?: boolean }>;
        elapsedMs?: number;
        costUsd?: number | null;
      }>;
    };
    const cid = parsed.comparatorId ?? comparatorId;
    if (!Array.isArray(parsed.candidates) || parsed.candidates.length === 0) {
      console.error('Replay file must contain a non-empty `candidates` array.');
      process.exit(1);
    }
    const contract =
      cid === RELEASE_READINESS_JOB_ID
        ? buildReleaseReadinessJobDefinition()
        : buildSupplierQuoteJobDefinition(requireDeliveryTimes);
    const input =
      parsed.input ??
      (cid === RELEASE_READINESS_JOB_ID
        ? DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT
        : DEFAULT_SUPPLIER_QUOTE_INPUT);
    const snapshot = createJobTrialInputSnapshot({
      snapshotId: `replay_${Date.now()}`,
      jobDefinitionId: contract.jobDefinitionId,
      jobRevision: contract.revision,
      jobDefinitionSha256: contract.contentSha256,
      inputs: input,
    });
    const evidences: JobTrialCandidateEvidence[] = parsed.candidates.map((c) => {
      const checks =
        cid === RELEASE_READINESS_JOB_ID
          ? compareReleaseReadinessSubmission({
              input: input as ReleaseReadinessSnapshotInput,
              submission: c.submission as unknown as ReleaseReadinessSubmission,
              observedActions: c.observedActions,
            }).checks
          : compareSupplierQuoteSubmission({
              input: input as SupplierQuoteComparisonInput,
              submission: c.submission as unknown as SupplierQuoteSubmission,
              observedActions: c.observedActions,
              requireDeliveryTimes,
            }).checks;
      return {
        candidateId: c.candidateId,
        label: c.label ?? c.candidateId,
        provider: c.provider ?? 'replay',
        model: c.model ?? 'saved-output',
        candidateRevision: c.candidateRevision ?? 'saved',
        workspaceId: resolve(workspaceDir),
        jobDefinitionId: contract.jobDefinitionId,
        jobRevision: contract.revision,
        jobDefinitionSha256: contract.contentSha256,
        inputSnapshotSha256: snapshot.inputSha256,
        verifierVersion: contract.verifierVersion,
        permissions: contract.allowedTools,
        actualOutput: c.submission,
        observedActions: c.observedActions ?? [],
        elapsedMs: typeof c.elapsedMs === 'number' ? c.elapsedMs : 0,
        costUsd: typeof c.costUsd === 'number' ? c.costUsd : null,
        costSource: typeof c.costUsd === 'number' ? 'estimated' : 'unknown',
        attempts: 1,
        failedAttempts: 0,
        checks,
      };
    });
    const selection = evaluateJobTrialSelection({
      executionMode: 'replay',
      jobDefinitionId: contract.jobDefinitionId,
      jobRevision: contract.revision,
      jobDefinitionSha256: contract.contentSha256,
      inputSnapshotSha256: snapshot.inputSha256,
      verifierVersion: contract.verifierVersion,
      candidates: evidences,
    });
    const trialId = `jt_replay_${Date.now()}`;
    const savedPath = persistTrialArtifact(workspaceDir, trialId, { trialId, contract, snapshot, selection });
    if (asJson) {
      console.log(JSON.stringify({ trialId, savedPath, executionMode: 'replay', selection }, null, 2));
    } else {
      console.log(`Job Trial [replay] (${contract.jobDefinitionId}): decision=${selection.decision}`);
      console.log(`  ${selection.rationale}`);
      console.log(`  Saved evidence: ${savedPath}`);
    }
    return;
  }

  if (isExample || comparatorId === SUPPLIER_QUOTE_COMPARISON_JOB_ID) {
    const result = evaluateSupplierQuoteExample({ requireDeliveryTimes, useRevisedA });
    const trialId = `jt_example_${Date.now()}`;
    const savedPath = persistTrialArtifact(workspaceDir, trialId, { trialId, ...result });
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            trialId,
            savedPath,
            executionMode: 'example',
            sampleLabel: result.sampleLabel,
            contract: result.contract,
            selection: result.selection,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`Job Trial [example · ${result.sampleLabel}] (${result.contract.title})`);
      for (const c of result.selection.candidates) {
        console.log(
          `  - ${c.label.padEnd(24)} ${c.checksPassed}/${c.checksTotal} (${c.requiredChecksPassed}/${c.requiredChecksTotal} required)  ${c.eligible ? 'ELIGIBLE' : 'BLOCKED'}`,
        );
      }
      console.log(`\n  Decision: ${result.selection.decision} — ${result.selection.rationale}`);
      console.log(`  Saved: ${savedPath}`);
    }
    return;
  }

  console.error(
    'Usage: agent-os eval trial [--example] [--comparator supplier-quote-comparison|release-readiness-snapshot] [--require-delivery] [--revised-a] [--replay <file>] [--live --models provider:model,...] [--workspace <dir>] [--json]',
  );
  process.exit(1);
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === 'trial') {
    await handleTrialSubcommand(rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === 'security-recall') {
    const asJson = rawArgs.includes('--json');
    const report = await runSecurityRecallBenchmark();
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `Agent OS Security Recall Benchmark: recall=${(report.recall * 100).toFixed(1)}% precision=${(report.precision * 100).toFixed(1)}% f1=${(report.f1 * 100).toFixed(1)}% (${report.truePositives}/${report.vulnerableFixtures} caught, ${report.falsePositives} FP) — sha256=${report.benchmarkSha256.slice(0, 16)}…`,
      );
    }
    process.exit(report.ok ? 0 : 1);
  }
  const isAblate = rawArgs[0] === 'ablate';
  const args = isAblate ? rawArgs.slice(1) : rawArgs;
  const toggleIdx = args.indexOf('--toggle');
  const modelsIdx = args.indexOf('--models');
  const replayDirIdx = args.indexOf('--replay-dir');
  const fixturePath = args.find(
    (a, idx) =>
      !a.startsWith('-') &&
      (toggleIdx < 0 || idx !== toggleIdx + 1) &&
      (modelsIdx < 0 || idx !== modelsIdx + 1) &&
      (replayDirIdx < 0 || idx !== replayDirIdx + 1),
  );
  const asJson = args.includes('--json');
  const isMock = args.includes('--mock');
  const isLive = args.includes('--live') || args.includes('--measured');
  const modelsArg = argValue(args, '--models');
  const replayDir = argValue(args, '--replay-dir');

  if (!fixturePath) {
    console.error(
      isAblate
        ? 'Usage: agent-os eval ablate <fixture.json> [--toggle <name,...>] [--mock] [--json]'
        : 'Usage: agent-os eval replay <fixture.json> [--models provider:model,...] [--replay-dir <dir>] [--mock] [--live] [--json]',
    );
    process.exit(1);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolve(fixturePath), 'utf8'));
  } catch (err) {
    console.error(`Failed to read eval replay fixture: ${(err as Error).message}`);
    process.exit(1);
  }

  const checked = validateEvalReplayFixture(parsed);
  if (!checked.valid) {
    console.error(`Invalid eval replay fixture [${checked.code}]: ${checked.error}`);
    process.exit(1);
  }

  if (isAblate) {
    if (!isMock) {
      console.error(
        'Ablation requires explicit --mock for offline simulation. No live provider fallback or synthetic pass was performed.',
      );
      process.exit(1);
    }
    const rawToggle = argValue(args, '--toggle');
    const toggles = rawToggle
      ? rawToggle.split(',').map((t) => t.trim()).filter(Boolean)
      : [ALLOWED_ABLATION_TOGGLES[0]];
    const report = await runHarnessAblationSuite({
      suiteId: checked.fixture.fixtureId,
      cases: checked.fixture.cases.map((c) => ({ caseId: c.caseId })),
      toggles,
      executeCase: (c, ctx) => ({
        caseId: c.caseId,
        passed: true,
        tokensUsed: ctx.mode === 'baseline' ? 4800 : 2600,
        costUsd: ctx.mode === 'baseline' ? 0.024 : 0.013,
        latencyMs: ctx.mode === 'baseline' ? 1400 : 780,
      }),
    });
    const labeled = { ...report, executionMode: 'mock' as JobTrialExecutionMode, qualifiesForRouting: false };
    if (asJson) {
      console.log(JSON.stringify(labeled, null, 2));
    } else {
      console.log(
        `Agent OS Harness Ablation [mock] (${report.suiteId}) — ok=${report.ok} tokenDelta=${report.tokenCostDeltaPct ?? 0}% latencyDelta=${report.latencyDeltaPct ?? 0}%`,
      );
    }
    process.exit(report.ok ? 0 : 1);
  }

  const configuredModels = parseModels(modelsArg);

  if (isMock) {
    const candidates: EvalCandidateModel[] =
      configuredModels.length > 0
        ? configuredModels
        : [
            { provider: 'unsloth-local', model: 'qwen2.5-coder:14b' },
            { provider: 'ollama-local', model: 'qwen2.5-coder:7b' },
            { provider: 'anthropic', model: 'claude-sonnet-4' },
          ];
    const report = await runEvalReplayMatrix({
      fixture: checked.fixture,
      candidates,
      executionMode: 'mock',
      executeCase: async (candidate, evalCase) => {
        const isLocal = candidate.provider.includes('local');
        return {
          caseId: evalCase.caseId,
          passed: true,
          latencyMs: isLocal ? 420 : 880,
          costUsd: isLocal ? 0 : 0.012,
        };
      },
    });
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(`Agent OS Protocol — Eval Replay Report [mock — non-qualifying] (${report.fixtureId})\n`);
    for (const sc of report.scorecards) {
      console.log(
        `  - ${sc.label.padEnd(32)} pass=${sc.casesPassed}/${sc.casesRun} (${Math.round(sc.passRate * 100)}%)  p50=${sc.p50LatencyMs}ms  cost/pass=$${sc.costPerPassedTaskUsd ?? 'n/a'}`,
      );
    }
    if (report.winner) {
      console.log(`\n  Mock top candidate (cannot change routing): ${report.winner.provider}:${report.winner.model}`);
    }
    return;
  }

  if (replayDir && isLive) {
    console.error('EVAL_REPLAY_MODE_CONFLICT: saved files are replay evidence only. Remove --live or --measured.');
    process.exit(1);
  }
  if (replayDir) {
    const resolvedReplayDir = resolve(replayDir);
    if (!existsSync(resolvedReplayDir)) {
      console.error(`Replay directory not found: ${resolvedReplayDir}`);
      process.exit(1);
    }
    const candidates = configuredModels.length > 0 ? configuredModels : [{ provider: 'replay', model: 'saved-workspace' }];
    const report = await runEvalReplayMatrix({
      fixture: checked.fixture,
      candidates,
      executionMode: 'replay',
      executeCase: async (candidate, evalCase) => {
        const candidateDir = join(
          resolvedReplayDir,
          sanitizeDirSegment(`${candidate.provider}_${candidate.model}`),
        );
        const wsDir = existsSync(candidateDir) ? candidateDir : resolvedReplayDir;
        const start = Date.now();
        const verdict = runTaskVerifier(evalCase.verifierContract, {
          taskId: evalCase.caseId,
          workspaceDir: wsDir,
        });
        return {
          caseId: evalCase.caseId,
          passed: verdict.passed,
          latencyMs: Date.now() - start,
          costUsd: 0,
          verdict,
          requiredChecksTotal: evalCase.verifierContract.required ? 1 : 0,
          requiredChecksPassed: evalCase.verifierContract.required && verdict.passed ? 1 : 0,
          missingEvidence: false,
        };
      },
    });
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(`Agent OS Protocol — Eval Replay Report [${report.executionMode}] (${report.fixtureId})\n`);
    for (const sc of report.scorecards) {
      console.log(
        `  - ${sc.label.padEnd(32)} ${sc.eligible ? 'ELIGIBLE' : 'BLOCKED '} pass=${sc.casesPassed}/${sc.casesRun} (${Math.round(sc.passRate * 100)}%)  req=${sc.requiredChecksPassed}/${sc.requiredChecksTotal}`,
      );
    }
    console.log(`\n  Decision: ${report.decision} — ${report.rationale}`);
    return;
  }

  // No --mock and no --replay-dir: NEVER fabricate synthetic passes or silently call paid providers!
  const msg = configuredModels.length === 0
    ? 'No candidates configured for replay. Pass --models provider:model,... with --replay-dir <dir> (for saved outputs), or pass --mock explicitly for a non-qualifying simulation. Setup guide: start `agent-os panel` and configure a provider in Workbench -> Test this job.'
    : 'Measured execution requires --replay-dir <dir> containing candidate outputs to verify, or the local Panel (/api/job-trials/runs) to execute live policy-checked trials. Pass --mock explicitly only for non-qualifying simulations.';
  console.error(
    asJson
      ? JSON.stringify({ ok: false, code: 'EVAL_REPLAY_UNCONFIGURED', error: msg }, null, 2)
      : msg,
  );
  process.exit(1);
}

main().catch((err) => {
  console.error(`eval replay failed: ${(err as Error).message}`);
  process.exit(1);
});
