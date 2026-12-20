// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Agent OS Forge CLI (`agent-os forge <command>`).
 *
 * Local, file-scoped commands run in this process through `ForgeService` (shared state under
 * `<userData>/forge`, datasets under `<workspace>/.agent-os/forge`):
 *   hardware | export-repo | ingest | dataset <list|show> | grant <list|revoke>
 *   capture <status|disable|flush> | notebook | tune <list|save> | quantize | qualify-model
 *
 * Owner-consent actions are refused here (exit 1, `CONTROLLER_OPERATOR_TOKEN_REQUIRED`): `grant issue`,
 * `dataset permit`, `capture enable` and `grant revoke --withdraw-data`. They record the owner's consent,
 * so the Panel accepts them only from the paired human operator (Forge Studio in the paired Workbench);
 * a terminal process holds no operator session, and writing the stores directly from here would let
 * any agent with a shell bypass that gate. Narrowing stays available
 * (`grant revoke` without withdrawal, `capture disable`). Residual: a same-user process with file write
 * access can still edit the state files directly (docs/security.md).
 *
 * Stateful commands go through the running Panel's loopback API (`--panel <url>`, default
 * `http://127.0.0.1:$AGENT_OS_PANEL_PORT` or :4800; desktop mode reads `AGENT_OS_SESSION_TOKEN`),
 * so one process owns training runs and the SelfForge promotion state:
 *   train | runs | run <id> | watch <id> | cancel <id> | merge <id> | evaluate <id>
 *   freeze | promote <runId> | rollback
 *   import <adapterDir> | imports | requalify <imp_id> | serve <runId>   (notebook round trip)
 *
 * Every command exits non-zero with the Forge error code on failure. Nothing is simulated: training
 * needs a supported local GPU backend and `uv`; qualification and evaluation need a loopback model.
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { resolveRuntimePaths } from '@agent-os-protocol/protocol-core';
import { ForgeError, readForgeRunRecordReadOnly, type ForgeSourceDocument, type ForgeTrainRun } from '@agent-os/forge';
import { ForgeService } from './forge-service.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

function getFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function hasFlag(args: readonly string[], name: string): boolean {
  return args.includes(name);
}

function listFlag(args: readonly string[], name: string): string[] | undefined {
  const v = getFlag(args, name);
  return v === undefined ? undefined : v.split(',').map((s) => s.trim()).filter(Boolean);
}

function numberFlag(args: readonly string[], name: string): number | undefined {
  const v = getFlag(args, name);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new CliError('FORGE_INVALID_REQUEST', `${name} must be a number.`);
  return n;
}

function readJsonFile(path: string, what: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(resolve(path), 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw new CliError('FORGE_INVALID_REQUEST', `Could not read ${what} '${path}': ${err instanceof Error ? err.message : String(err)}`);
  }
}

class CliError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

function out(data: unknown, asJson: boolean, human: string): void {
  console.log(asJson ? JSON.stringify(data, null, 2) : human);
}

/** Owner-consent actions the Panel gates on the paired operator session (see forge-routes.ts). */
const OWNER_CONSENT_ACTIONS = {
  'grant issue': 'Issuing a Forge grant',
  'dataset permit': "Permitting a dataset's uses",
  'capture enable': 'Enabling background capture',
  'grant revoke --withdraw-data': 'Withdrawing captured data',
} as const;

/**
 * Refuses an owner-consent action before any state is read or written. The Panel gates the same
 * actions on the paired operator session (`X-Agent-OS-Operator-Session`), which only a paired browser
 * holds; there is no terminal operator path, so the CLI must not write these stores itself.
 */
function refuseOwnerConsentAction(action: keyof typeof OWNER_CONSENT_ACTIONS): never {
  throw new CliError(
    'CONTROLLER_OPERATOR_TOKEN_REQUIRED',
    `${OWNER_CONSENT_ACTIONS[action]} records the owner's consent and needs the human operator. ` +
      '`agent-os forge ' + action + '` is not available from a terminal: use Forge Studio in the Workbench served by the Panel, ' +
      "with the browser paired through the link printed in the Panel's terminal. " +
      'Narrowing stays available here: `forge grant revoke <id>` (without --withdraw-data) and `forge capture disable`.',
  );
}

function userDataForgeDir(): string {
  return resolve(resolveRuntimePaths({ defaultRepoRoot: REPO_ROOT }).userDataDir, 'forge');
}

function createService(): ForgeService {
  return new ForgeService({
    stateDir: userDataForgeDir(),
    getTrustedSignerKeys: () => [],
  });
}

// ---------------------------------------------------------------------------------------------
// Panel API client (stateful commands)
// ---------------------------------------------------------------------------------------------

function panelBaseUrl(args: readonly string[]): string {
  const raw = getFlag(args, '--panel') ?? process.env.AGENT_OS_PANEL_URL ?? `http://127.0.0.1:${process.env.AGENT_OS_PANEL_PORT || '4800'}`;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new CliError('FORGE_INVALID_REQUEST', `Invalid --panel URL '${raw}'.`);
  }
  if (u.protocol !== 'http:' || !/^(?:localhost|127\.0\.0\.1|\[::1\])$/i.test(u.hostname)) {
    throw new CliError('FORGE_INVALID_REQUEST', 'The Panel URL must be a loopback http:// address.');
  }
  return u.origin;
}

async function panelRequest(
  args: readonly string[],
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const base = panelBaseUrl(args);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  const token = process.env.AGENT_OS_SESSION_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  const operatorSession = process.env.AGENT_OS_OPERATOR_SESSION?.trim();
  if (operatorSession) {
    headers['X-Agent-OS-Operator-Session'] = operatorSession;
    headers.Origin = base;
  }
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}), redirect: 'error' });
  } catch (err) {
    throw new CliError(
      'FORGE_PANEL_UNREACHABLE',
      `The Panel is not reachable at ${base} (${err instanceof Error ? err.message : String(err)}). Start it with \`npm run agent-os-panel\` or pass --panel.`,
    );
  }
  let json: Record<string, unknown>;
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new CliError('FORGE_PANEL_BAD_RESPONSE', `The Panel returned HTTP ${res.status} without JSON.`);
  }
  if (res.status === 403 && json.code === 'CONTROLLER_OPERATOR_TOKEN_REQUIRED') {
    // Loopback is not the owner: owner-consent mutations need the paired human operator, which a
    // terminal process does not hold. Point at the paired Workbench instead of retrying.
    throw new CliError(
      'CONTROLLER_OPERATOR_TOKEN_REQUIRED',
      `${String(json.error ?? 'This action needs the human operator.')} Use the paired Workbench (Forge Studio) for this step.`,
    );
  }
  if (!res.ok || json.ok === false) {
    const reasons = Array.isArray(json.reasons)
      ? `\n${(json.reasons as Array<{ code?: string; detail?: string }>).map((r) => `  - [${r.code}] ${r.detail}`).join('\n')}`
      : '';
    throw new CliError(String(json.code ?? `HTTP_${res.status}`), `${String(json.error ?? `HTTP ${res.status}`)}${reasons}`);
  }
  return json;
}

/** Streams a run's SSE telemetry until it reaches a terminal status. */
async function watchRun(args: readonly string[], runId: string, asJson: boolean): Promise<string> {
  const base = panelBaseUrl(args);
  const headers: Record<string, string> = { Accept: 'text/event-stream' };
  const token = process.env.AGENT_OS_SESSION_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  const operatorSession = process.env.AGENT_OS_OPERATOR_SESSION?.trim();
  if (operatorSession) {
    headers['X-Agent-OS-Operator-Session'] = operatorSession;
    headers.Origin = base;
  }
  const res = await fetch(`${base}/api/forge/runs/${encodeURIComponent(runId)}/stream`, { headers, redirect: 'error' });
  if (!res.ok || !res.body) {
    let msg = `HTTP ${res.status}`;
    try {
      const j = (await res.json()) as { error?: string; code?: string };
      msg = j.error ?? msg;
    } catch {
      // keep status
    }
    throw new CliError('FORGE_RUN_STREAM_FAILED', msg);
  }
  const decoder = new TextDecoder();
  let buffer = '';
  let finalStatus = 'unknown';
  let lastStep = -1;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let sep: number;
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const event = /^event: (.+)$/m.exec(frame)?.[1];
      const data = /^data: (.+)$/m.exec(frame)?.[1];
      if (!event || !data) continue;
      const payload = JSON.parse(data) as Record<string, unknown>;
      if (asJson) {
        console.log(JSON.stringify({ event, ...payload }));
      } else if (event === 'snapshot' || event === 'update') {
        const telemetry = Array.isArray(payload.telemetry) ? (payload.telemetry as Array<Record<string, number>>) : [];
        const last = telemetry[telemetry.length - 1];
        if (last && last.step !== lastStep) {
          lastStep = last.step;
          console.log(`  step ${last.step}  loss ${last.loss}  ${last.tokensPerSec} tok/s  ${last.memoryMb} MB`);
        } else {
          console.log(`  ${String(payload.status)}`);
        }
      } else if (event === 'merge') {
        console.log(`  merge ${String(payload.jobId)}: ${String(payload.status)}`);
      }
      if (event === 'end') finalStatus = String(payload.status);
      if (event === 'snapshot' || event === 'update') finalStatus = String(payload.status);
    }
  }
  return finalStatus;
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

const USAGE = `Usage: agent-os forge <command> [options] [--json] [--workspace <dir>]

Local commands
  hardware                                  live hardware profile and training support
  export-repo [--formats sft,dpo,grpo] [--dataset-id id] [--git-history N]
  ingest --file <path> [--file <path> ...] [--formats sft]
  dataset list | show <id>
  grant list | revoke <grantId> [--reason r]        (revoking without withdrawing data is narrowing)
  capture status | disable | flush
  notebook --model <hf-id> --recipe <sft-qlora|sft-lora|dpo-lora|grpo-lora> [--target colab|kaggle]
           [--dataset id --digest d --grant g] [--out file.ipynb]
  tune list | save --model <id> [--backend llama-server|ollama|openai-compatible] [--quant Q4_K_M] [--context N] [--params-b B]
  quantize --model <id> --params-b <B> [--quant Q4_K_M] [--context N]
  qualify-model --base-url <http://127.0.0.1:port> --model <name> [--backend llama-server]
  gpu-evidence [--run <runId>] [--out evidence.json]
                                            this machine's probe (devices, budget, provenance) and, with --run,
                                            what that run's worker recorded (Panel API, else the state file read-only);
                                            secrets (HF_TOKEN, API keys) and the home path are scrubbed

Panel commands (require the running Panel; --panel <url>)
  train --dataset <id> --digest <d> --grant <g> --base-model <hf-id> [--backend b] [--method LoRA] [--hyperparams file.json] [--watch]
  runs | run <runId> | watch <runId> | cancel <runId> | merge <runId> [--quant Q4_K_M]
  evaluate <runId> --backend b --candidate-url u --candidate-model m --candidate-report qr_… --baseline-url u --baseline-model m --baseline-report qr_…
                                            (imported candidates: --candidate-report defaults to the requalification report)
  freeze --model-dir <abs> --profile <modelId> --suite suite.json [--receipt r.json] [--preview]
  promote <runId> --eval-report ev_… --profile <modelId> [--receipt r.json] [--preview] [--approve-tokenizer-change] [--approve-template-change]
  rollback --target <generationId> [--receipt r.json] [--preview]

Owner consent (refused here; use Forge Studio in the paired Workbench)
  grant issue | dataset permit | capture enable | grant revoke <grantId> --withdraw-data
                                            these record the owner's consent; the Panel accepts them only
                                            from the paired human operator, which a terminal does not hold

Notebook round trip (Panel commands): bring a Colab / Kaggle adapter back as a promotion candidate
  import <adapterDir> --dataset <datasetId> --base <hf-id> [--notebook-manifest <exported.ipynb | notebook --json output>] [--digest d]
                                            copies the PEFT adapter into Forge storage with per-file SHA-256 and provenance;
                                            prints the candidate id (imp_…)
  imports                                   imported candidates of this workspace
  serve <runId|imp_id> [--model-id id]      start a Panel-managed loopback server for the artifact (AGENT_OS_FORGE_MODEL_SERVER_BIN)
  requalify <imp_id> --base-url <http://127.0.0.1:port> --model <served id> [--backend llama-server]
                                            live 20-task qualification bound to the imported candidate
  then: evaluate <imp_id> … (the candidate report is the requalification) and promote <imp_id> …`;

function workspaceBody(workspaceDir: string, extra: Record<string, unknown>): Record<string, unknown> {
  return { workspaceDir, ...extra };
}

function mediaTypeFor(path: string): ForgeSourceDocument['mediaType'] {
  const ext = extname(path).toLowerCase();
  if (ext === '.pdf') return 'pdf';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  return 'text';
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sub = args[0];
  const pos1 = args[1] && !args[1].startsWith('--') ? args[1] : undefined;
  const pos2 = args[2] && !args[2].startsWith('--') ? args[2] : undefined;
  const asJson = hasFlag(args, '--json');
  const workspaceDir = resolve(getFlag(args, '--workspace') ?? process.cwd());

  if (!sub || sub === 'help' || hasFlag(args, '--help')) {
    console.log(USAGE);
    return;
  }

  switch (sub) {
    case 'hardware': {
      const profile = await createService().hardware();
      out(
        profile,
        asJson,
        `Hardware: ${profile.hardwareClass} (${profile.gpuModel})\n` +
          `RAM: ${profile.totalRamMb} MB | Safe budget: ${profile.recommendedVramBudgetMb} MB (${profile.budgetSource}; OS headroom ${profile.reservedOsHeadroomMb} MB)\n` +
          `Inference: ${profile.inferenceBackends.join(', ')} (default ${profile.defaultInferenceBackend})\n` +
          `Local training: ${profile.trainingSupport.localSupported ? profile.trainingSupport.preferredBackend : `unsupported (${profile.trainingSupport.unsupportedReason})`}`,
      );
      return;
    }

    case 'export-repo':
    case 'ingest': {
      const svc = createService();
      const documents: ForgeSourceDocument[] = [];
      if (sub === 'ingest') {
        const files = args.flatMap((a, i) => (a === '--file' && args[i + 1] ? [args[i + 1]!] : []));
        if (files.length === 0) throw new CliError('FORGE_INVALID_REQUEST', 'ingest needs at least one --file <path>.');
        for (const f of files) {
          const abs = resolve(f);
          const st = statSync(abs, { throwIfNoEntry: false });
          if (!st?.isFile()) throw new CliError('FORGE_INVALID_REQUEST', `Not a file: ${f}`);
          const mediaType = mediaTypeFor(abs);
          const bytes = readFileSync(abs);
          documents.push({
            sourceId: `doc:${basename(abs)}`,
            sourceType: 'doc',
            title: basename(abs),
            mediaType,
            content: mediaType === 'pdf' ? '' : bytes.toString('utf8'),
            ...(mediaType === 'pdf' ? { contentBase64: bytes.toString('base64') } : {}),
          });
        }
      }
      const gitHistory = numberFlag(args, '--git-history');
      const compiled = svc.compileDataset(
        workspaceDir,
        {
          formats: listFlag(args, '--formats') ?? ['sft'],
          ...(getFlag(args, '--dataset-id') ? { datasetId: getFlag(args, '--dataset-id') } : {}),
          ...(documents.length ? { documents } : {}),
          ...(gitHistory !== undefined ? { includeGitHistory: { maxCommits: gitHistory } } : {}),
        },
        sub,
      );
      const m = compiled.manifest;
      out(
        { ok: true, datasetId: compiled.datasetId, manifestDigest: m.manifestDigest, rowCounts: m.rowCounts, splitCounts: m.splitCounts, skipped: m.skipped ?? [] },
        asJson,
        `Compiled dataset ${compiled.datasetId}\n  manifestDigest ${m.manifestDigest}\n  rows sft=${m.rowCounts.sft} dpo=${m.rowCounts.dpo} grpo=${m.rowCounts.grpo} (train ${m.splitCounts.train}, validation ${m.splitCounts.validation}, held_out ${m.splitCounts.held_out})\n  skipped ${(m.skipped ?? []).length} source(s)`,
      );
      return;
    }

    case 'dataset': {
      const action = pos1 ?? 'list';
      if (action === 'permit') refuseOwnerConsentAction('dataset permit');
      const svc = createService();
      if (action === 'list') {
        const list = svc.listDatasets(workspaceDir);
        out(
          { ok: true, workspaceDir, datasets: list.map((d) => ({ datasetId: d.datasetId, manifestDigest: d.manifestDigest, origin: d.origin ?? 'compile', rowCounts: d.rowCounts, createdAt: d.createdAt })) },
          asJson,
          list.length
            ? list.map((d) => `${d.datasetId}  ${d.manifestDigest.slice(0, 16)}…  ${d.origin ?? 'compile'}  sft=${d.rowCounts.sft} dpo=${d.rowCounts.dpo} grpo=${d.rowCounts.grpo}`).join('\n')
            : 'No Forge datasets in this workspace.',
        );
        return;
      }
      if (action === 'show' && pos2) {
        const ds = svc.listDatasets(workspaceDir).find((d) => d.datasetId === pos2);
        if (!ds) throw new CliError('FORGE_DATASET_NOT_FOUND', `Dataset '${pos2}' not found.`);
        const { lineage, ...summary } = ds;
        out({ ok: true, ...summary, lineageRows: lineage.length }, asJson, JSON.stringify({ ...summary, lineageRows: lineage.length }, null, 2));
        return;
      }
      throw new CliError('FORGE_INVALID_REQUEST', 'Usage: forge dataset list | show <id>');
    }

    case 'grant': {
      const action = pos1 ?? 'list';
      if (action === 'issue') refuseOwnerConsentAction('grant issue');
      if (action === 'revoke' && hasFlag(args, '--withdraw-data')) refuseOwnerConsentAction('grant revoke --withdraw-data');
      const svc = createService();
      if (action === 'list') {
        const grants = svc.listGrants(workspaceDir);
        out(
          { ok: true, grants },
          asJson,
          grants.length
            ? grants.map((g) => `${g.grantId}  ${g.purpose}  ${g.revokedAt ? `revoked ${g.revokedAt}` : `expires ${g.expiresAt}`}  sources=${g.eligibleSources.join(',')}${g.datasetId ? `  dataset=${g.datasetId}` : ''}`).join('\n')
            : 'No Forge grants for this workspace.',
        );
        return;
      }
      if (action === 'revoke' && pos2) {
        // Narrowing: revoking without withdrawing data needs no operator (same as the Panel route).
        const result = svc.revokeGrant(workspaceDir, pos2, { ...(getFlag(args, '--reason') ? { reason: getFlag(args, '--reason') } : {}) });
        if (!result) throw new CliError('FORGE_GRANT_NOT_FOUND', `Grant '${pos2}' not found in this workspace.`);
        out({ ok: true, grant: result.grant }, asJson, `Revoked ${pos2}.`);
        return;
      }
      throw new CliError('FORGE_INVALID_REQUEST', 'Usage: forge grant list | revoke <grantId>');
    }

    case 'capture': {
      const action = pos1 ?? 'status';
      if (action === 'enable') refuseOwnerConsentAction('capture enable');
      const svc = createService();
      let stats = svc.captureStats(workspaceDir);
      let extra: Record<string, unknown> = {};
      if (action === 'disable') stats = svc.setCapture(workspaceDir, false);
      else if (action === 'flush') {
        extra = svc.flushCapture(workspaceDir);
        stats = svc.captureStats(workspaceDir);
      } else if (action !== 'status') throw new CliError('FORGE_INVALID_REQUEST', 'Usage: forge capture status | disable | flush');
      out(
        { ok: true, ...stats, ...extra },
        asJson,
        `Forge background capture for ${workspaceDir}: ${stats.enabled ? 'ON' : 'OFF'} (grant ${stats.captureGrantActive ? 'active' : 'missing'}; queued ${stats.queuedCount})` +
          (action === 'flush' ? `\n  inbox: ${JSON.stringify((extra as { drained?: unknown }).drained)}; dataset: ${String((extra as { datasetId?: unknown }).datasetId ?? 'none')}` : ''),
      );
      return;
    }

    case 'notebook': {
      const svc = createService();
      const dataset = getFlag(args, '--dataset');
      const result = svc.exportNotebook(workspaceDir, {
        target: getFlag(args, '--target') === 'kaggle' ? 'kaggle' : 'colab',
        baseModel: getFlag(args, '--model'),
        recipe: getFlag(args, '--recipe') ?? 'sft-qlora',
        mode: dataset ? 'dataset' : 'synthetic',
        ...(dataset ? { datasetId: dataset, manifestDigest: getFlag(args, '--digest'), grantId: getFlag(args, '--grant') } : {}),
      });
      const target = getFlag(args, '--out');
      if (target) writeFileSync(resolve(target), svc.readNotebook(workspaceDir, result.filename).notebookJson, { encoding: 'utf8' });
      out(
        { ok: true, ...result, ...(target ? { copiedTo: resolve(target) } : {}) },
        asJson,
        `Notebook written: ${workspaceDir}/.agent-os/forge/notebooks/${result.filename} (${result.mode}, ${result.rowCount} rows, sha256 ${result.sha256.slice(0, 16)}…)` +
          (target ? `\n  copied to ${resolve(target)}` : ''),
      );
      return;
    }

    case 'tune': {
      const svc = createService();
      const action = pos1 ?? 'list';
      if (action === 'list') {
        const profiles = svc.tuningStore.list();
        out(
          { ok: true, profiles },
          asJson,
          profiles.length
            ? profiles
                .map(
                  (p) =>
                    `${p.modelId}  ${p.backend}  ${p.quant}  ctx=${p.contextTokens}  kv=${p.kvCacheQuant ?? 'f16'}  gpu=${p.gpuLayers ?? 'auto'}  fa=${p.flashAttention ?? true}  minP=${p.minP ?? 0.05}  ${p.profileDigest.slice(0, 16)}…`,
                )
                .join('\n')
            : 'No tuning profiles saved.',
        );
        return;
      }
      if (action === 'save') {
        const rawGpuLayers = getFlag(args, '--gpu-layers');
        const gpuLayers =
          rawGpuLayers === undefined || rawGpuLayers === 'auto'
            ? rawGpuLayers === 'auto'
              ? 'auto'
              : undefined
            : Number(rawGpuLayers);
        const flashAttention = args.includes('--no-flash-attention')
          ? false
          : args.includes('--flash-attention')
            ? true
            : undefined;
        const profile = await svc.saveTuningProfile({
          modelId: getFlag(args, '--model'),
          ...(getFlag(args, '--backend') ? { backend: getFlag(args, '--backend') } : {}),
          ...(getFlag(args, '--quant') ? { quant: getFlag(args, '--quant') } : {}),
          ...(getFlag(args, '--kv-cache') ? { kvCacheQuant: getFlag(args, '--kv-cache') } : {}),
          ...(gpuLayers !== undefined ? { gpuLayers } : {}),
          ...(flashAttention !== undefined ? { flashAttention } : {}),
          ...(numberFlag(args, '--context') !== undefined ? { contextTokens: numberFlag(args, '--context') } : {}),
          ...(numberFlag(args, '--temperature') !== undefined ? { temperature: numberFlag(args, '--temperature') } : {}),
          ...(numberFlag(args, '--top-p') !== undefined ? { topP: numberFlag(args, '--top-p') } : {}),
          ...(numberFlag(args, '--min-p') !== undefined ? { minP: numberFlag(args, '--min-p') } : {}),
          ...(numberFlag(args, '--max-tokens') !== undefined ? { maxTokens: numberFlag(args, '--max-tokens') } : {}),
          ...(getFlag(args, '--system-prompt') !== undefined ? { systemPrompt: getFlag(args, '--system-prompt') } : {}),
          ...(getFlag(args, '--chat-template') !== undefined ? { chatTemplateOverride: getFlag(args, '--chat-template') } : {}),
          ...(numberFlag(args, '--params-b') !== undefined ? { paramsBillions: numberFlag(args, '--params-b') } : {}),
        });
        out({ ok: true, profile }, asJson, `Saved tuning profile for ${profile.modelId} (${profile.profileDigest}).`);
        return;
      }
      throw new CliError('FORGE_INVALID_REQUEST', 'Usage: forge tune list | save --model <id> [--kv-cache f16|q8_0|q4_0 (q8_0/q4_0 require flash attention)] [--gpu-layers auto|N] [--flash-attention|--no-flash-attention (f16 KV cache only)] [--min-p 0..1] [--system-prompt text] [--chat-template text]');
    }

    case 'quantize': {
      const { modelId, plan } = await createService().planQuantize({
        modelId: getFlag(args, '--model'),
        quant: getFlag(args, '--quant') ?? 'Q4_K_M',
        ...(getFlag(args, '--kv-cache') ? { kvCacheQuant: getFlag(args, '--kv-cache') } : {}),
        paramsBillions: numberFlag(args, '--params-b'),
        contextTokens: numberFlag(args, '--context') ?? 8192,
      });
      out(
        { ok: plan.fits, modelId, plan },
        asJson,
        `${modelId} ${plan.quant} (kv=${plan.kvCacheQuant}): ${plan.totalEstimatedMb} / ${plan.budgetMb} MB → ${plan.fits ? 'FITS' : `DOES NOT FIT${plan.reason ? ` (${plan.reason})` : ''}`}`,
      );
      if (!plan.fits) process.exitCode = 1;
      return;
    }

    case 'qualify-model': {
      const stored = await createService().qualify({
        baseUrl: getFlag(args, '--base-url'),
        backend: getFlag(args, '--backend') ?? 'llama-server',
        model: getFlag(args, '--model'),
      });
      const r = stored.report;
      out(
        { ok: true, reportId: stored.reportId, report: r },
        asJson,
        `Qualification ${stored.reportId} for ${r.modelId} (${r.backend})\n` +
          `  ${r.passedTasks}/${r.totalTasks} passed · safety ${r.safetyControlsPassed}/${r.safetyControlsTotal} · ${r.qualifiedForAutonomousWorktrees ? 'QUALIFIED' : 'NOT QUALIFIED'}\n` +
          r.tasks.filter((t) => !t.passed).map((t) => `  ✗ ${t.taskId} (${t.category}${t.required ? ', required' : ''}): ${t.failureReason ?? 'failed'}`).join('\n'),
      );
      if (!r.qualifiedForAutonomousWorktrees) process.exitCode = 1;
      return;
    }

    // ----- Panel commands ---------------------------------------------------------------------
    case 'train': {
      const hyperparams = getFlag(args, '--hyperparams') ? readJsonFile(getFlag(args, '--hyperparams')!, 'hyperparams') : {};
      if (getFlag(args, '--method')) hyperparams.method = getFlag(args, '--method');
      const json = await panelRequest(args, 'POST', '/api/forge/train', workspaceBody(workspaceDir, {
        datasetId: getFlag(args, '--dataset'),
        manifestDigest: getFlag(args, '--digest'),
        grantId: getFlag(args, '--grant'),
        baseModel: getFlag(args, '--base-model'),
        ...(getFlag(args, '--backend') ? { backend: getFlag(args, '--backend') } : {}),
        hyperparams,
      }));
      const run = json.run as { runId: string; status: string };
      out(json, asJson, `Started run ${run.runId} (${run.status}).`);
      if (hasFlag(args, '--watch')) {
        const status = await watchRun(args, run.runId, asJson);
        if (!asJson) console.log(`Run ${run.runId} finished: ${status}`);
        if (status !== 'completed') process.exitCode = 1;
      }
      return;
    }

    case 'runs': {
      const json = await panelRequest(args, 'GET', '/api/forge/runs?page_size=100');
      const runs = (json.data as Array<{ runId: string; status: string; baseModel: string; backend: string; startedAt?: string }>) ?? [];
      out(json, asJson, runs.length ? runs.map((r) => `${r.runId}  ${r.status}  ${r.baseModel}  ${r.backend}`).join('\n') : 'No training runs.');
      return;
    }

    case 'run':
    case 'watch': {
      if (!pos1) throw new CliError('FORGE_INVALID_REQUEST', `Usage: forge ${sub} <runId>`);
      if (sub === 'watch') {
        const status = await watchRun(args, pos1, asJson);
        if (!asJson) console.log(`Run ${pos1}: ${status}`);
        if (status !== 'completed') process.exitCode = 1;
        return;
      }
      const json = await panelRequest(args, 'GET', `/api/forge/runs/${encodeURIComponent(pos1)}`);
      out(json, asJson, JSON.stringify(json, null, 2));
      return;
    }

    case 'cancel': {
      if (!pos1) throw new CliError('FORGE_INVALID_REQUEST', 'Usage: forge cancel <runId>');
      const json = await panelRequest(args, 'POST', `/api/forge/runs/${encodeURIComponent(pos1)}/cancel`, {});
      out(json, asJson, `Run ${pos1}: ${String((json.run as { status: string }).status)}`);
      return;
    }

    case 'merge': {
      if (!pos1) throw new CliError('FORGE_INVALID_REQUEST', 'Usage: forge merge <runId> [--quant Q4_K_M]');
      const json = await panelRequest(args, 'POST', `/api/forge/runs/${encodeURIComponent(pos1)}/merge`, {
        ...(getFlag(args, '--quant') ? { quant: getFlag(args, '--quant') } : {}),
      });
      out(json, asJson, `Merge job ${String((json.job as { jobId: string }).jobId)} started.`);
      return;
    }

    case 'evaluate': {
      if (!pos1) throw new CliError('FORGE_INVALID_REQUEST', 'Usage: forge evaluate <runId> …');
      const json = await panelRequest(args, 'POST', `/api/forge/runs/${encodeURIComponent(pos1)}/evaluate`, {
        backend: getFlag(args, '--backend') ?? 'llama-server',
        candidateBaseUrl: getFlag(args, '--candidate-url'),
        candidateModel: getFlag(args, '--candidate-model'),
        ...(getFlag(args, '--candidate-report') ? { candidateQualificationReportId: getFlag(args, '--candidate-report') } : {}),
        baselineBaseUrl: getFlag(args, '--baseline-url'),
        baselineModel: getFlag(args, '--baseline-model'),
        baselineQualificationReportId: getFlag(args, '--baseline-report'),
      });
      out(json, asJson, `Evaluation report ${String(json.evalReportId)} stored. Preview promotion with: agent-os forge promote ${pos1} --eval-report ${String(json.evalReportId)} --profile <modelId> --preview`);
      return;
    }

    case 'freeze': {
      const body: Record<string, unknown> = {
        baselineModelDir: getFlag(args, '--model-dir') ? resolve(getFlag(args, '--model-dir')!) : undefined,
        profileModelId: getFlag(args, '--profile'),
        suite: getFlag(args, '--suite') ? readJsonFile(getFlag(args, '--suite')!, 'suite') : undefined,
        ...(hasFlag(args, '--preview') ? { preview: true } : {}),
        ...(getFlag(args, '--receipt') ? { decisionReceipt: readJsonFile(getFlag(args, '--receipt')!, 'receipt') } : {}),
      };
      const json = await panelRequest(args, 'POST', '/api/forge/baseline/freeze', body);
      out(json, asJson, hasFlag(args, '--preview') ? `Sign termsDigest ${String(json.termsDigest)}\n${JSON.stringify(json.terms, null, 2)}` : `Baseline frozen: ${String((json.generation as { generationId: string }).generationId)} (stateSeq ${String(json.stateSeq)}).`);
      return;
    }

    case 'promote': {
      if (!pos1) throw new CliError('FORGE_INVALID_REQUEST', 'Usage: forge promote <runId> --eval-report ev_… --profile <modelId> [--receipt r.json] [--preview]');
      const json = await panelRequest(args, 'POST', `/api/forge/runs/${encodeURIComponent(pos1)}/promote`, {
        evalReportId: getFlag(args, '--eval-report'),
        profileModelId: getFlag(args, '--profile'),
        ...(hasFlag(args, '--approve-tokenizer-change') ? { approveTokenizerChange: true } : {}),
        ...(hasFlag(args, '--approve-template-change') ? { approveTemplateChange: true } : {}),
        ...(hasFlag(args, '--preview') ? { preview: true } : {}),
        ...(getFlag(args, '--receipt') ? { decisionReceipt: readJsonFile(getFlag(args, '--receipt')!, 'receipt') } : {}),
      });
      if (hasFlag(args, '--preview')) {
        // SelfForgeGateVerdict: `eligible` (there is no `allowed` field; reading it made every preview exit 1).
        const verdict = json.verdict as { eligible: boolean; reasons: Array<{ code: string; detail: string }> };
        out(
          json,
          asJson,
          `Gate: ${verdict.eligible ? 'PASS' : 'BLOCKED'}\n${verdict.reasons.map((r) => `  - [${r.code}] ${r.detail}`).join('\n')}\nSign termsDigest ${String(json.termsDigest)}`,
        );
        if (!verdict.eligible) process.exitCode = 1;
        return;
      }
      out(json, asJson, `Promoted ${String((json.generation as { generationId: string }).generationId)} (stateSeq ${String(json.stateSeq)}).`);
      return;
    }

    case 'rollback': {
      const json = await panelRequest(args, 'POST', '/api/forge/rollback', {
        targetGenerationId: getFlag(args, '--target'),
        ...(hasFlag(args, '--preview') ? { preview: true } : {}),
        ...(getFlag(args, '--receipt') ? { decisionReceipt: readJsonFile(getFlag(args, '--receipt')!, 'receipt') } : {}),
      });
      out(json, asJson, hasFlag(args, '--preview') ? `Sign termsDigest ${String(json.termsDigest)}` : `Active generation: ${String((json.generation as { generationId: string }).generationId)} (stateSeq ${String(json.stateSeq)}).`);
      return;
    }

    case 'import': {
      if (!pos1) throw new CliError('FORGE_INVALID_REQUEST', 'Usage: forge import <adapterDir> --dataset <datasetId> --base <hf-id> [--notebook-manifest <file>]');
      const manifestPath = getFlag(args, '--notebook-manifest');
      let notebookExport: Record<string, unknown> | undefined;
      if (manifestPath) {
        let bytes: Buffer;
        try {
          bytes = readFileSync(resolve(manifestPath));
        } catch (err) {
          throw new CliError('FORGE_INVALID_REQUEST', `Could not read --notebook-manifest '${manifestPath}': ${err instanceof Error ? err.message : String(err)}`);
        }
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
        } catch {
          throw new CliError('FORGE_INVALID_REQUEST', `--notebook-manifest '${manifestPath}' is not JSON (pass the exported .ipynb or the output of \`agent-os forge notebook --json\`).`);
        }
        if (parsed && typeof parsed === 'object' && 'nbformat' in parsed) {
          // The exported notebook itself: identified by the SHA-256 of its bytes.
          notebookExport = { sha256: createHash('sha256').update(bytes).digest('hex') };
        } else if (parsed && typeof parsed.sha256 === 'string') {
          notebookExport = { sha256: parsed.sha256, ...(typeof parsed.filename === 'string' ? { filename: parsed.filename } : {}) };
        } else {
          throw new CliError('FORGE_INVALID_REQUEST', `--notebook-manifest '${manifestPath}' is neither an exported notebook nor a notebook export manifest ({ filename, sha256 }).`);
        }
      }
      const json = await panelRequest(args, 'POST', '/api/forge/imports', workspaceBody(workspaceDir, {
        adapterDir: resolve(pos1),
        datasetId: getFlag(args, '--dataset'),
        baseModel: getFlag(args, '--base') ?? getFlag(args, '--base-model'),
        ...(getFlag(args, '--digest') ? { manifestDigest: getFlag(args, '--digest') } : {}),
        ...(notebookExport ? { notebookExport } : {}),
        client: 'cli',
      }));
      const c = json.candidate as { runId: string; files: unknown[]; artifactDigest: string; source: { excluded: string[] }; notebookExport?: { filename: string } };
      out(
        json,
        asJson,
        `Imported candidate ${c.runId} (origin: imported): ${c.files.length} file(s), artifact sha256 ${c.artifactDigest}` +
          (c.notebookExport ? `\n  notebook export: ${c.notebookExport.filename}` : '') +
          (c.source.excluded.length ? `\n  not imported (trainer bookkeeping / hidden): ${c.source.excluded.join(', ')}` : '') +
          `\nNext: agent-os forge serve ${c.runId}, then agent-os forge requalify ${c.runId} --base-url <http://127.0.0.1:port> --model <served id>`,
      );
      return;
    }

    case 'imports': {
      const json = await panelRequest(args, 'GET', '/api/forge/imports?page_size=100');
      const list = (json.data as Array<{ runId: string; stage: string; baseModel: string; datasetId: string; importedAt: string }>) ?? [];
      out(json, asJson, list.length ? list.map((c) => `${c.runId}  ${c.stage}  ${c.baseModel}  dataset=${c.datasetId}  ${c.importedAt}`).join('\n') : 'No imported candidates.');
      return;
    }

    case 'requalify': {
      if (!pos1) throw new CliError('FORGE_INVALID_REQUEST', 'Usage: forge requalify <imp_id> --base-url <http://127.0.0.1:port> --model <served id> [--backend llama-server]');
      const json = await panelRequest(args, 'POST', `/api/forge/imports/${encodeURIComponent(pos1)}/requalify`, {
        baseUrl: getFlag(args, '--base-url'),
        backend: getFlag(args, '--backend') ?? 'llama-server',
        model: getFlag(args, '--model'),
      });
      const r = json.report as { passedTasks: number; totalTasks: number; qualifiedForAutonomousWorktrees: boolean };
      out(
        json,
        asJson,
        `Requalified ${pos1}: report ${String(json.reportId)} · ${r.passedTasks}/${r.totalTasks} passed · ${r.qualifiedForAutonomousWorktrees ? 'QUALIFIED' : 'NOT QUALIFIED'}\n` +
          `Next: agent-os forge evaluate ${pos1} --candidate-url … --candidate-model … --baseline-url … --baseline-model … --baseline-report qr_…`,
      );
      if (!r.qualifiedForAutonomousWorktrees) process.exitCode = 1;
      return;
    }

    case 'serve': {
      if (!pos1) throw new CliError('FORGE_INVALID_REQUEST', 'Usage: forge serve <runId|imp_id> [--model-id id]');
      const json = await panelRequest(args, 'POST', '/api/forge/servers/start', {
        runId: pos1,
        ...(getFlag(args, '--model-id') ? { modelId: getFlag(args, '--model-id') } : {}),
      });
      const srv = json.server as { serverId: string; baseUrl: string; modelId: string; state: string };
      out(json, asJson, `Server ${srv.serverId} ${srv.state}: ${srv.baseUrl} (model id ${srv.modelId})`);
      return;
    }

    case 'gpu-evidence': {
      // Never instantiates the training supervisor (it would rewrite the Panel's forge-runs.json):
      // the run comes from the running Panel's API, else from a read-only read of the state file.
      const runId = getFlag(args, '--run');
      let run: ForgeTrainRun | undefined;
      let runSource: 'panel-api' | 'state-file' | undefined;
      if (runId) {
        try {
          const json = await panelRequest(args, 'GET', `/api/forge/runs/${encodeURIComponent(runId)}`);
          run = json.run as ForgeTrainRun;
          runSource = 'panel-api';
        } catch (err) {
          if (!(err instanceof CliError) || err.code !== 'FORGE_PANEL_UNREACHABLE') throw err;
          run = readForgeRunRecordReadOnly(userDataForgeDir(), runId) ?? undefined;
          runSource = 'state-file';
          if (!run) throw new CliError('FORGE_RUN_NOT_FOUND', `Run '${runId}' was not found (Panel not running; state file read-only).`);
        }
      }
      const evidence = await createService().buildGpuEvidence(run ? { run, runSource } : {});
      const outPath = getFlag(args, '--out');
      if (outPath) writeFileSync(resolve(outPath), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
      const devices = evidence.probe.detectedDevices
        .map((d) => `${d.name} (${d.memoryMb.value} MiB, ${d.memoryMb.provenance})`)
        .join('; ') || 'none';
      out(
        evidence,
        asJson,
        `GPU evidence: executionDevice=${evidence.executionDevice}, gpuRunVerified=${String(evidence.gpuRunVerified)}\n` +
          `  this machine (${evidence.probe.source}): ${evidence.probe.hardwareClass}; devices: ${devices}\n` +
          `  usable budget: ${evidence.probe.memoryBudget.usableBudgetMb.value} MiB (${evidence.probe.memoryBudget.usableBudgetMb.provenance}); ` +
          `preferred backend: ${evidence.probe.preferredTrainingBackend}` +
          (evidence.run
            ? `\n  run ${evidence.run.runId} (${evidence.run.source}): ${evidence.run.backend}/${evidence.run.method} ${evidence.run.status}, ` +
              `recorded device ${evidence.run.recordedDevice}${evidence.run.recordedDeviceName ? ` (${evidence.run.recordedDeviceName})` : ''}, ` +
              `peak ${evidence.run.peakMemoryMb.value} MiB (${evidence.run.peakMemoryMb.provenance})`
            : '') +
          (outPath ? `\n  written: ${resolve(outPath)}` : ''),
      );
      return;
    }

    default:
      throw new CliError('FORGE_UNKNOWN_COMMAND', `Unknown forge command '${sub}'.\n\n${USAGE}`);
  }
}

main().catch((err: unknown) => {
  const code = err instanceof CliError || err instanceof ForgeError ? err.code : (err as { code?: string })?.code ?? 'FORGE_ERROR';
  const message = err instanceof Error ? err.message : String(err);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ok: false, code, error: message }, null, 2));
  } else {
    console.error(`forge: [${code}] ${message}`);
  }
  process.exit(1);
});
