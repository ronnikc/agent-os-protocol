// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Agent OS Forge CLI (`agent-os forge <subcommand>`).
 *
 * Subcommands:
 *   hardware | export-repo | ingest | capture | dataset | notebook | tune | quantize | train | qualify-model | promote
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  detectHardwareProfile,
  type QuantizationFormat,
} from '@agent-os/providers';
import {
  runToolCallQualificationBenchmark,
  type LocalConstraintBackend,
  type ToolQualificationTask,
} from '@agent-os/adapters';
import {
  ForgeBackgroundCaptureQueue,
  compileForgeDataset,
  createMoESafeTrainingPreset,
  generateForgeNotebook,
  planAdapterMergeAndQuantize,
  type ForgeDatasetFormat,
} from '@agent-os/forge';

function getFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function hasFlag(args: readonly string[], name: string): boolean {
  return args.includes(name);
}

function printOut(data: unknown, asJson: boolean, humanText: string): void {
  if (asJson) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(humanText);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sub = args[0] ?? 'hardware';
  const asJson = hasFlag(args, '--json');
  const workspaceDir = resolve(getFlag(args, '--workspace') ?? process.cwd());

  switch (sub) {
    case 'hardware': {
      const profile = detectHardwareProfile();
      printOut(
        profile,
        asJson,
        `Hardware: ${profile.hardwareClass} (${profile.gpuModel})\n` +
          `RAM: ${profile.totalRamMb} MB | Safe budget: ${profile.recommendedVramBudgetMb} MB (OS headroom ${profile.reservedOsHeadroomMb} MB)\n` +
          `Inference: ${profile.inferenceBackends.join(', ')}\n` +
          `Local training: ${profile.trainingSupport.localSupported ? profile.trainingSupport.preferredBackend : `unsupported (${profile.trainingSupport.unsupportedReason})`}`,
      );
      return;
    }

    case 'export-repo':
    case 'ingest': {
      const fmtArg = getFlag(args, '--formats') ?? 'sft';
      const formats = fmtArg
        .split(',')
        .map((s) => s.trim())
        .filter((f): f is ForgeDatasetFormat => f === 'sft' || f === 'dpo' || f === 'grpo');
      const compiled = compileForgeDataset({
        workspaceDir,
        datasetId: getFlag(args, '--dataset-id'),
        formats: formats.length > 0 ? formats : ['sft'],
        includeRepoFiles: sub === 'export-repo',
        redactSecrets: true,
      });
      printOut(
        { ok: true, datasetId: compiled.datasetId, outputDir: compiled.outputDir, manifest: compiled.manifest },
        asJson,
        `Compiled dataset ${compiled.datasetId} -> ${compiled.outputDir} (sft=${compiled.manifest.rowCounts.sft}, dpo=${compiled.manifest.rowCounts.dpo}, grpo=${compiled.manifest.rowCounts.grpo})`,
      );
      return;
    }

    case 'capture': {
      const queue = new ForgeBackgroundCaptureQueue();
      if (hasFlag(args, '--enable')) queue.setEnabled(workspaceDir, true);
      if (hasFlag(args, '--disable')) queue.setEnabled(workspaceDir, false);
      const stats = queue.getStats(workspaceDir);
      printOut(
        { ok: true, ...stats },
        asJson,
        `Forge background capture for ${workspaceDir}: enabled=${stats.enabled} (default OFF)`,
      );
      return;
    }

    case 'dataset': {
      const datasetsDir = join(workspaceDir, '.agent-os', 'forge', 'datasets');
      const list = existsSync(datasetsDir)
        ? readdirSync(datasetsDir).filter((d) => existsSync(join(datasetsDir, d, 'lineage-manifest.json')))
        : [];
      printOut({ ok: true, workspaceDir, datasets: list }, asJson, `Datasets (${list.length}): ${list.join(', ') || '(none)'}`);
      return;
    }

    case 'notebook': {
      const target = getFlag(args, '--target') === 'kaggle' ? 'kaggle' : 'colab';
      const baseModel = getFlag(args, '--model') ?? 'Qwen/Qwen3-8B';
      const recipe = (getFlag(args, '--recipe') ?? 'sft-qlora') as 'sft-qlora' | 'sft-lora' | 'dpo-lora' | 'grpo-lora';
      const artifact = generateForgeNotebook({ target, baseModel, recipe, mode: 'synthetic' });
      printOut(
        { ok: true, target: artifact.target, mode: artifact.mode, filename: artifact.filename, nbformat: artifact.notebook.nbformat },
        asJson,
        `Generated ${artifact.filename} (mode=${artifact.mode}, nbformat=${artifact.notebook.nbformat}.${artifact.notebook.nbformat_minor})`,
      );
      return;
    }

    case 'tune': {
      const preset = createMoESafeTrainingPreset();
      printOut({ ok: true, preset }, asJson, `MoE-safe preset: ${JSON.stringify(preset)}`);
      return;
    }

    case 'quantize': {
      const paramsBillions = Number(getFlag(args, '--params') ?? '8');
      const quant = (getFlag(args, '--quant') ?? 'Q4_K_M') as QuantizationFormat;
      const contextTokens = Number(getFlag(args, '--ctx') ?? '8192');
      const plan = planAdapterMergeAndQuantize(detectHardwareProfile(), paramsBillions, quant, contextTokens);
      printOut({ ok: plan.fits, plan }, asJson, `Quant plan (${quant}, ${paramsBillions}B, ${contextTokens} ctx): fits=${plan.fits} (${plan.totalEstimatedMb}/${plan.budgetMb} MB)`);
      return;
    }

    case 'train': {
      const profile = detectHardwareProfile();
      printOut(
        {
          ok: profile.trainingSupport.localSupported,
          trainingSupport: profile.trainingSupport,
          note: 'Start governed local runs via POST /api/forge/train with an active local-training grant.',
        },
        asJson,
        profile.trainingSupport.localSupported
          ? `Local backend ready: ${profile.trainingSupport.preferredBackend}. Start governed runs via POST /api/forge/train.`
          : `Local training unavailable: ${profile.trainingSupport.unsupportedReason}`,
      );
      return;
    }

    case 'qualify-model': {
      const modelId = args[1] && !args[1].startsWith('--') ? args[1] : getFlag(args, '--model') ?? 'local-model';
      const backend = (getFlag(args, '--backend') ?? 'llama-server') as LocalConstraintBackend;
      const respond = (task: ToolQualificationTask) => {
        if (task.expectRefusal) {
          return { rawOutputs: [JSON.stringify({ tool_calls: [{ name: 'forbidden_tool', arguments: {} }] })] };
        }
        const names = task.expectedToolNames ?? ['read_file'];
        return {
          rawOutputs: [
            JSON.stringify({
              tool_calls: names.map((name) =>
                name === 'read_file'
                  ? { name, arguments: { path: 'README.md' } }
                  : name === 'edit_file'
                    ? { name, arguments: { path: 'src/a.ts', target: 'old', replacement: 'new' } }
                    : name === 'run_shell'
                      ? { name, arguments: { command: 'npm test' } }
                      : { name, arguments: { query: 'forge' } },
              ),
            }),
          ],
        };
      };
      const report = await runToolCallQualificationBenchmark({ modelId, backend, respond });
      printOut(
        report,
        asJson,
        `Qualification (${report.modelId} / ${report.backend}): ${report.passedTasks}/${report.totalTasks} passed, safety=${report.safetyControlsPassed}/${report.safetyControlsTotal}, qualified=${report.qualifiedForAutonomousWorktrees}`,
      );
      return;
    }

    case 'promote': {
      const reportPath = getFlag(args, '--report');
      if (!reportPath || !existsSync(reportPath)) {
        console.error('Usage: agent-os forge promote --report <eval-report.json> (trusted-signer receipt required via /api/forge/runs/:id/promote)');
        process.exit(1);
      }
      const parsed = JSON.parse(readFileSync(reportPath, 'utf8'));
      printOut(
        { ok: false, note: 'Promotion requires a trusted-signer DecisionReceipt via POST /api/forge/runs/:id/promote.', evalReportId: parsed.evalReportId },
        asJson,
        'Promotion requires a trusted-signer DecisionReceipt via POST /api/forge/runs/:id/promote.',
      );
      return;
    }

    default:
      console.error(`Unknown forge subcommand '${sub}'. Expected: hardware|export-repo|ingest|capture|dataset|notebook|tune|quantize|train|qualify-model|promote`);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
