// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Forge service (Sprint 37.2.0 / `AO-37B`): the one place the Panel routes and the
 * `agent-os forge` CLI turn requests into `@agent-os/forge` operations.
 *
 * Every value that decides what is trained, evaluated or promoted is resolved here, server-side:
 * - Datasets are loaded through `loadVerifiedForgeDataset` (recomputed digest, file and row hashes);
 *   training reads only the verified `train` split of rows whose lineage permits `local-training`.
 * - Qualification reports come only from live runs against a loopback model endpoint and are kept
 *   in a server-side store; evaluation refers to them by id, never by client-supplied body.
 * - Artifact, tokenizer, chat-template and runtime-profile digests are computed from files on disk
 *   (the run's adapter or merged/quantized model, the saved tuning profile).
 * - Promotion and rollback go through `SelfForgePromoter` with a trusted-signer `DecisionReceipt`
 *   over the server-built terms.
 *
 * State lives under `<userData>/forge/`. The training supervisor and promoter are created lazily so
 * a short-lived CLI process that only reads hardware, compiles a dataset or exports a notebook never
 * touches the Panel's run or promotion state (stateful CLI commands go through the Panel's HTTP API).
 */

import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { canonicalDecisionJson, type DecisionReceipt } from '@agent-os-protocol/protocol-core';
import {
  LocalModelServiceManager,
  assertLoopbackModelUrl,
  detectHardwareProfile,
  detectHardwareProfileLive,
  isSupportedQuantizationFormat,
  validateKvCacheFlashAttentionCombo,
  type HardwareProbeInput,
  type HardwareProfile,
  type LocalModelActionResult,
  type LocalModelManagerSummary,
  type QuantizationFormat,
  type TrainingBackend,
} from '@agent-os/providers';
import {
  LOCAL_TOOL_QUALIFICATION_TASKS,
  createLoopbackChatClient,
  runToolCallQualificationBenchmark,
  verifyQualificationReportDigest,
  type LocalConstraintBackend,
  type ToolQualificationReport,
} from '@agent-os/adapters';
import {
  ForgeBackgroundCaptureQueue,
  ForgeError,
  ForgePermissionStore,
  ForgeTrainingSupervisor,
  SelfForgePromoter,
  atomicWriteFile,
  compileForgeDataset,
  computeDirectoryDigest,
  createMoESafeTrainingPreset,
  forgeContentHash,
  generateForgeNotebook,
  listForgeDatasetIds,
  loadVerifiedForgeDataset,
  permitForgeDatasetUses,
  planAdapterMergeAndQuantize,
  readForgeDatasetManifest,
  readForgeNotebook,
  resolveForgePath,
  sha256Hex,
  writeForgeNotebook,
  type CompileForgeDatasetInput,
  type ForgeCaptureEvent,
  type ForgeDatasetFormat,
  type ForgeDatasetManifest,
  type ForgeMergeJob,
  type ForgeNotebookRecipe,
  type ForgePermissionGrant,
  type ForgePermissionPurpose,
  type ForgeResolvedDataset,
  type ForgeTrainRun,
  type ForgeTrainingMethod,
  type ForgeTrainingSupervisorOptions,
  type ForgeWorkerRunner,
  type SelfForgeAbEvalRunner,
  type SelfForgeChatFn,
  type SelfForgeEndpointIdentity,
  type SelfForgeScorer,
  type SelfForgeTolerances,
  type TrainingHyperparams,
} from '@agent-os/forge';
import { runAbEvalSuite } from '../../packages/relay/src/eval-harness.js';

export const FORGE_CAPTURE_GRANT_REQUIRED_CODE = 'FORGE_CAPTURE_GRANT_REQUIRED' as const;
export const FORGE_QUALIFICATION_REPORT_NOT_FOUND_CODE = 'FORGE_QUALIFICATION_REPORT_NOT_FOUND' as const;
export const FORGE_QUALIFICATION_REPORT_MISMATCH_CODE = 'FORGE_QUALIFICATION_REPORT_MISMATCH' as const;
export const FORGE_RUN_NOT_FOUND_CODE = 'FORGE_RUN_NOT_FOUND' as const;
export const FORGE_RUN_NOT_COMPLETED_CODE = 'FORGE_RUN_NOT_COMPLETED' as const;
export const FORGE_INVALID_REQUEST_CODE = 'FORGE_INVALID_REQUEST' as const;
export const FORGE_TUNING_PROFILE_NOT_FOUND_CODE = 'FORGE_TUNING_PROFILE_NOT_FOUND' as const;
export const FORGE_QUANT_UNSUPPORTED_CODE = 'FORGE_QUANT_UNSUPPORTED' as const;
/** 400: a quantized KV cache (q8_0 / q4_0) was requested with flashAttention: false. */
export const FORGE_KV_CACHE_REQUIRES_FLASH_ATTENTION_CODE = 'FORGE_KV_CACHE_REQUIRES_FLASH_ATTENTION' as const;

const QUALIFICATION_REPORT_ID_RE = /^qr_[0-9a-f]{24}$/;
const MODEL_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const CHAT_BACKENDS: readonly LocalConstraintBackend[] = ['llama-server', 'ollama', 'openai-compatible'];
const TRAINING_BACKENDS: readonly Exclude<TrainingBackend, 'notebook-only'>[] = ['rocm-peft', 'unsloth-cuda', 'mlx-lora'];
const PERMISSION_PURPOSES: readonly ForgePermissionPurpose[] = [
  'background-capture',
  'local-training',
  'provider-reuse',
  'notebook-export',
];
const MAX_STAGED_TRAIN_ROWS = 2_000_000;

function invalidRequest(message: string): ForgeError {
  return new ForgeError(FORGE_INVALID_REQUEST_CODE, message, 400);
}

function requireString(value: unknown, name: string, max = 512): string {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v || v.length > max || /[\0\r\n]/.test(v)) throw invalidRequest(`${name} is required (single line, max ${max} characters).`);
  return v;
}

function optionalString(value: unknown, name: string, max = 512): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return requireString(value, name, max);
}

function finiteNumber(value: unknown, name: string, min: number, max: number, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw invalidRequest(`${name} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max}.`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function chatBackend(value: unknown): LocalConstraintBackend {
  if (typeof value === 'string' && (CHAT_BACKENDS as readonly string[]).includes(value)) return value as LocalConstraintBackend;
  throw invalidRequest(`backend must be one of ${CHAT_BACKENDS.join(', ')}.`);
}

// ---------------------------------------------------------------------------------------------
// Model-file digests (tokenizer, chat template)
// ---------------------------------------------------------------------------------------------

function readJsonFile(path: string, maxBytes = 64 * 1024 * 1024): unknown {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.size > maxBytes) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Tokenizer digest of a model / adapter directory: canonical JSON of `tokenizer.json` (vocab, merges,
 * added tokens; formatting-independent), else the bytes of `tokenizer.model`. Directories without a
 * tokenizer get a fixed "absent" digest, which never equals a real tokenizer's digest.
 */
export function computeTokenizerDigest(dir: string): string {
  const tokJson = readJsonFile(join(dir, 'tokenizer.json'));
  if (tokJson !== undefined) return sha256Hex(`agent-os-forge-tokenizer-json-v1:${canonicalDecisionJson(tokJson)}`);
  const spm = join(dir, 'tokenizer.model');
  const st = lstatSync(spm, { throwIfNoEntry: false });
  if (st && st.isFile()) return sha256Hex(Buffer.concat([Buffer.from('agent-os-forge-tokenizer-spm-v1:'), readFileSync(spm)]));
  return sha256Hex('agent-os-forge-tokenizer-absent-v1');
}

/** Chat-template digest: `chat_template.jinja`, else `chat_template` in `tokenizer_config.json`. */
export function computeTemplateDigest(dir: string): string {
  const jinja = join(dir, 'chat_template.jinja');
  const st = lstatSync(jinja, { throwIfNoEntry: false });
  if (st && st.isFile() && st.size <= 4 * 1024 * 1024) {
    return sha256Hex(`agent-os-forge-template-v1:${readFileSync(jinja, 'utf8')}`);
  }
  const cfg = readJsonFile(join(dir, 'tokenizer_config.json'));
  const tpl = isRecord(cfg) ? cfg.chat_template : undefined;
  if (tpl !== undefined && tpl !== null) {
    return sha256Hex(`agent-os-forge-template-v1:${typeof tpl === 'string' ? tpl : canonicalDecisionJson(tpl)}`);
  }
  return sha256Hex('agent-os-forge-template-absent-v1');
}

// ---------------------------------------------------------------------------------------------
// Qualification report store (server-run reports only)
// ---------------------------------------------------------------------------------------------

export interface StoredQualificationReport {
  reportId: string;
  storedAt: string;
  endpoint: { host: string; backend: LocalConstraintBackend; model: string };
  report: ToolQualificationReport;
}

export class ForgeQualificationReportStore {
  constructor(private readonly dir: string) {}

  put(entry: Omit<StoredQualificationReport, 'reportId' | 'storedAt'>): StoredQualificationReport {
    if (!verifyQualificationReportDigest(entry.report)) {
      throw new ForgeError(FORGE_QUALIFICATION_REPORT_MISMATCH_CODE, 'Refusing to store a qualification report whose digest does not verify.', 500);
    }
    const stored: StoredQualificationReport = {
      reportId: `qr_${randomBytes(12).toString('hex')}`,
      storedAt: new Date().toISOString(),
      ...entry,
    };
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    atomicWriteFile(join(this.dir, `${stored.reportId}.json`), JSON.stringify(stored, null, 2));
    return stored;
  }

  get(reportId: unknown): StoredQualificationReport {
    if (typeof reportId !== 'string' || !QUALIFICATION_REPORT_ID_RE.test(reportId)) {
      throw new ForgeError(FORGE_QUALIFICATION_REPORT_NOT_FOUND_CODE, 'A server-issued qualification reportId (qr_…) is required.', 400);
    }
    const parsed = readJsonFile(join(this.dir, `${reportId}.json`), 8 * 1024 * 1024);
    if (!isRecord(parsed) || parsed.reportId !== reportId || !isRecord(parsed.report)) {
      throw new ForgeError(FORGE_QUALIFICATION_REPORT_NOT_FOUND_CODE, `Qualification report '${reportId}' not found.`, 404);
    }
    const stored = parsed as unknown as StoredQualificationReport;
    if (!verifyQualificationReportDigest(stored.report)) {
      throw new ForgeError(FORGE_QUALIFICATION_REPORT_MISMATCH_CODE, `Qualification report '${reportId}' failed digest verification.`, 409);
    }
    return stored;
  }

  list(): StoredQualificationReport[] {
    if (!existsSync(this.dir)) return [];
    const out: StoredQualificationReport[] = [];
    for (const name of readdirSync(this.dir)) {
      const m = /^(qr_[0-9a-f]{24})\.json$/.exec(name);
      if (!m) continue;
      try {
        out.push(this.get(m[1]));
      } catch {
        // skip unreadable / tampered entries
      }
    }
    return out.sort((a, b) => b.storedAt.localeCompare(a.storedAt));
  }
}

// ---------------------------------------------------------------------------------------------
// Inference tuning profiles (the frozen runtime profile SelfForge binds to)
// ---------------------------------------------------------------------------------------------

export type KvCacheQuantOption = 'f16' | 'q8_0' | 'q4_0';
const KV_CACHE_QUANTS: readonly KvCacheQuantOption[] = ['f16', 'q8_0', 'q4_0'];

export interface ForgeTuningProfile {
  modelId: string;
  backend: LocalConstraintBackend;
  quant: QuantizationFormat;
  contextTokens: number;
  temperature: number;
  topP: number;
  maxTokens: number;
  paramsBillions?: number;
  kvCacheQuant?: KvCacheQuantOption;
  gpuLayers?: number | 'auto';
  flashAttention?: boolean;
  minP?: number;
  systemPrompt?: string;
  chatTemplateOverride?: string;
  profileDigest: string;
  savedAt: string;
}

/**
 * Defaults of the inference-tuning fields added after profiles were first frozen into SelfForge
 * baselines. A field at its default value is omitted from the digest so re-saving an unchanged
 * pre-upgrade profile keeps the exact same `profileDigest` (no spurious PROFILE_MISMATCH).
 */
const TUNING_FIELD_DEFAULTS: Readonly<Record<'kvCacheQuant' | 'gpuLayers' | 'flashAttention' | 'minP', unknown>> = {
  kvCacheQuant: 'f16',
  gpuLayers: 'auto',
  flashAttention: true,
  minP: 0.05,
};

function digestBodyOmittingDefaults(p: Omit<ForgeTuningProfile, 'profileDigest' | 'savedAt'>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...p };
  for (const [k, def] of Object.entries(TUNING_FIELD_DEFAULTS)) {
    if (out[k] === def) delete out[k];
  }
  return out;
}

export function computeTuningProfileDigest(p: Omit<ForgeTuningProfile, 'profileDigest' | 'savedAt'>): string {
  return sha256Hex(`agent-os-forge-tuning-profile-v1:${canonicalDecisionJson(digestBodyOmittingDefaults(p))}`);
}

/** Digest as computed by the short-lived build that hashed explicit defaults (accepted on read only). */
function computeLegacyExplicitDefaultsDigest(p: Omit<ForgeTuningProfile, 'profileDigest' | 'savedAt'>): string {
  return sha256Hex(`agent-os-forge-tuning-profile-v1:${canonicalDecisionJson(p)}`);
}

export class ForgeTuningProfileStore {
  constructor(private readonly file: string) {}

  private readAll(): Record<string, ForgeTuningProfile> {
    const parsed = readJsonFile(this.file, 4 * 1024 * 1024);
    const profiles = isRecord(parsed) && isRecord(parsed.profiles) ? parsed.profiles : {};
    const out: Record<string, ForgeTuningProfile> = {};
    for (const [k, v] of Object.entries(profiles)) {
      if (!isRecord(v) || typeof v.profileDigest !== 'string') continue;
      const p = v as unknown as ForgeTuningProfile;
      const { profileDigest, savedAt: _savedAt, ...body } = p;
      void _savedAt;
      if (computeTuningProfileDigest(body) === profileDigest) {
        out[k] = p;
      } else if (computeLegacyExplicitDefaultsDigest(body) === profileDigest) {
        // Saved by an unreleased build that hashed explicit defaults: keep it verbatim (its digest
        // may already be frozen into a baseline). A later re-save moves it to the stable digest.
        out[k] = p;
      }
    }
    return out;
  }

  list(): ForgeTuningProfile[] {
    return Object.values(this.readAll()).sort((a, b) => a.modelId.localeCompare(b.modelId));
  }

  get(modelId: string): ForgeTuningProfile | null {
    return this.readAll()[modelId] ?? null;
  }

  save(body: Omit<ForgeTuningProfile, 'profileDigest' | 'savedAt'>): ForgeTuningProfile {
    const all = this.readAll();
    const profile: ForgeTuningProfile = {
      ...body,
      profileDigest: computeTuningProfileDigest(body),
      savedAt: new Date().toISOString(),
    };
    all[body.modelId] = profile;
    atomicWriteFile(this.file, JSON.stringify({ schemaVersion: '1.0', profiles: all }, null, 2));
    return profile;
  }
}

// ---------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------

export interface ForgeServiceOptions {
  /** `<userData>/forge`. */
  stateDir: string;
  getTrustedSignerKeys: () => string[];
  /** Fixed probe input (tests). Without it the live hardware probe runs. */
  hardwareProbeInput?: Partial<HardwareProbeInput>;
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
  /** Extra supervisor options (tests: in-process runner, uv binary). */
  supervisorOptions?: Omit<ForgeTrainingSupervisorOptions, 'stateDir' | 'resolveDataset'>;
  /** Loopback fetch for model endpoints (tests). */
  chatFetchImpl?: typeof fetch;
  /** Defaults to `runAbEvalSuite` from packages/relay/src/eval-harness.ts. */
  abEvalRunner?: SelfForgeAbEvalRunner;
  /**
   * In-process training worker (tests only). Every gate (grant, dataset verification, hardware
   * backend, license/dependency set) still runs; only the uv worker process is replaced.
   */
  trainingWorkerRunner?: ForgeWorkerRunner;
  /** llama.cpp checkout used for GGUF conversion (`AGENT_OS_LLAMA_CPP_DIR`). */
  llamaCppDir?: string;
  /** Per-model-call timeout for qualification and evaluation. Default 120 s. */
  modelCallTimeoutMs?: number;
  /** Optional managed local model server manager (tests / desktop wiring). */
  modelServiceManager?: LocalModelServiceManager;
}

export interface ManagedForgeServerOwnership {
  serverId: string;
  baseUrl: string;
  modelId: string;
  artifactSha256?: string;
  startedAt: string;
  startedByPanel: true;
}

export interface ForgeProvenanceMetric<T extends number> {
  value: T;
  provenance: 'measured' | 'estimated';
}

export interface ForgeGpuEvidenceReport {
  schema: 'agent-os.forge.gpu-evidence.v1';
  capturedAt: string;
  platform: NodeJS.Platform;
  arch: NodeJS.Architecture;
  hardwareClass: HardwareProfile['hardwareClass'];
  executionDevice: 'gpu' | 'cpu-fallback' | 'none';
  gpuRunVerified: boolean;
  preferredTrainingBackend: HardwareProfile['trainingSupport']['preferredBackend'];
  localTrainingSupported: boolean;
  unsupportedReason?: string;
  memoryBudget: {
    usableBudgetMb: ForgeProvenanceMetric<number>;
    totalRamMb: ForgeProvenanceMetric<number>;
  };
  devices: Array<{
    name: string;
    vendor: string;
    memoryMb: ForgeProvenanceMetric<number>;
    driver?: string;
  }>;
  run?: {
    runId: string;
    backend: string;
    method: string;
    status: string;
    steps: number;
    peakMemoryMb: ForgeProvenanceMetric<number>;
  };
  notes: string[];
}

export interface ForgeRunArtifact {
  artifactDigest: string;
  artifactDir: string;
  kind: 'adapter' | 'merged' | 'quantized';
  mergeJobId?: string;
}

export interface ForgeSuiteCaseInput {
  caseId: string;
  required: boolean;
  prompt: string;
  systemPrompt?: string;
  scorer: SelfForgeScorer;
}

const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'memory_exhausted', 'cancelled', 'unsupported', 'interrupted']);

export function isTerminalForgeStatus(status: string): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

export class ForgeService {
  readonly permissionStore: ForgePermissionStore;
  readonly captureQueue: ForgeBackgroundCaptureQueue;
  readonly qualificationStore: ForgeQualificationReportStore;
  readonly tuningStore: ForgeTuningProfileStore;
  readonly modelServers: LocalModelServiceManager;
  private readonly ownedManagedServers = new Map<string, ManagedForgeServerOwnership>();
  private supervisorInstance?: ForgeTrainingSupervisor;
  private promoterInstance?: SelfForgePromoter;
  private readonly heldOutRegistered = new Set<string>();
  private readonly captureWorkspaces = new Set<string>();
  private flushTimer?: NodeJS.Timeout;

  constructor(private readonly options: ForgeServiceOptions) {
    const stateDir = resolve(options.stateDir);
    this.permissionStore = new ForgePermissionStore(join(stateDir, 'permissions.json'));
    this.captureQueue = new ForgeBackgroundCaptureQueue({ permissionStore: this.permissionStore });
    this.qualificationStore = new ForgeQualificationReportStore(join(stateDir, 'qualification-reports'));
    this.tuningStore = new ForgeTuningProfileStore(join(stateDir, 'tuning-profiles.json'));
    this.modelServers = options.modelServiceManager ?? new LocalModelServiceManager();
  }

  get stateDir(): string {
    return resolve(this.options.stateDir);
  }

  /** Lazily created so read-only CLI commands never rewrite the Panel's run state. */
  get supervisor(): ForgeTrainingSupervisor {
    if (!this.supervisorInstance) {
      this.supervisorInstance = new ForgeTrainingSupervisor({
        ...(this.options.supervisorOptions ?? {}),
        stateDir: this.stateDir,
        resolveDataset: (ws, datasetId, manifestDigest, method) => this.stageTrainingDataset(ws, datasetId, manifestDigest, method),
      });
      this.supervisorInstance.onUpdate((kind, record) => {
        this.emit(kind === 'run' ? 'forge:run_update' : 'forge:merge_update', {
          id: kind === 'run' ? (record as ForgeTrainRun).runId : (record as ForgeMergeJob).jobId,
          status: record.status,
        });
      });
    }
    return this.supervisorInstance;
  }

  /** Lazily created (see `supervisor`). */
  get promoter(): SelfForgePromoter {
    if (!this.promoterInstance) {
      this.promoterInstance = new SelfForgePromoter(join(this.stateDir, 'selfforge-state.json'));
    }
    return this.promoterInstance;
  }

  private emit(type: string, payload: Record<string, unknown>): void {
    try {
      this.options.onEvent?.(type, payload);
    } catch {
      // event sinks never break Forge operations
    }
  }

  // ----- hardware -----------------------------------------------------------------------------

  async hardware(): Promise<HardwareProfile> {
    if (this.options.hardwareProbeInput) return detectHardwareProfile(this.options.hardwareProbeInput);
    return detectHardwareProfileLive();
  }

  // ----- datasets -----------------------------------------------------------------------------

  listDatasets(workspaceDir: string): ForgeDatasetManifest[] {
    const out: ForgeDatasetManifest[] = [];
    for (const id of listForgeDatasetIds(workspaceDir)) {
      try {
        out.push(readForgeDatasetManifest(workspaceDir, id));
      } catch {
        // unreadable / corrupt manifests are skipped
      }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  compileDataset(
    workspaceDir: string,
    body: Record<string, unknown>,
    mode: 'export-repo' | 'ingest',
  ): ReturnType<typeof compileForgeDataset> {
    const formatsRaw = Array.isArray(body.formats) ? body.formats : ['sft'];
    const formats = [...new Set(formatsRaw.map(String))].filter(
      (f): f is ForgeDatasetFormat => f === 'sft' || f === 'dpo' || f === 'grpo',
    );
    if (formats.length === 0 || formats.length !== formatsRaw.length) {
      throw invalidRequest('formats must be a non-empty list of sft | dpo | grpo.');
    }
    const input: CompileForgeDatasetInput = {
      workspaceDir,
      formats,
      includeRepoFiles: mode === 'export-repo' ? body.includeRepoFiles !== false : body.includeRepoFiles === true,
      redactSecrets: true,
      ...(typeof body.datasetId === 'string' && body.datasetId.trim() ? { datasetId: body.datasetId.trim() } : {}),
      ...(Array.isArray(body.documents) ? { documents: body.documents as CompileForgeDatasetInput['documents'] } : {}),
      ...(Array.isArray(body.diffPairs) ? { diffPairs: body.diffPairs as CompileForgeDatasetInput['diffPairs'] } : {}),
      ...(Array.isArray(body.grpoItems) ? { grpoItems: body.grpoItems as CompileForgeDatasetInput['grpoItems'] } : {}),
      ...(typeof body.systemPrompt === 'string' ? { systemPrompt: body.systemPrompt } : {}),
      ...(body.includeGitHistory === true
        ? { includeGitHistory: { maxCommits: 200 } }
        : isRecord(body.includeGitHistory)
          ? {
              includeGitHistory: {
                maxCommits: finiteNumber(body.includeGitHistory.maxCommits ?? 200, 'includeGitHistory.maxCommits', 1, 5000, true),
              },
            }
          : {}),
      onSplitLeakage: body.onSplitLeakage === 'throw' ? 'throw' : 'drop-train',
    };
    const compiled = compileForgeDataset(input);
    this.emit('forge:dataset_compiled', {
      datasetId: compiled.datasetId,
      manifestDigest: compiled.manifest.manifestDigest,
      rowCounts: compiled.manifest.rowCounts,
    });
    return compiled;
  }

  /** Explicit owner approval widening a dataset's permitted uses (re-digests the manifest). */
  permitDatasetUses(workspaceDir: string, datasetId: string, body: Record<string, unknown>): ReturnType<typeof permitForgeDatasetUses> {
    const result = permitForgeDatasetUses({
      workspaceDir,
      datasetId,
      manifestDigest: requireString(body.manifestDigest, 'manifestDigest', 64),
      uses: Array.isArray(body.uses) ? body.uses.map(String) : [],
      approvedBy: requireString(body.approvedBy ?? 'local-operator', 'approvedBy', 200),
    });
    this.emit('forge:dataset_uses_permitted', { ...result });
    return result;
  }

  /**
   * Resolver for the training supervisor: verifies the dataset, keeps only `train`-split rows of the
   * format matching `method` (`sft` for LoRA/QLoRA, `dpo` for DPO/ORPO, `grpo` for GRPO) whose
   * lineage permits `local-training`, and stages them as the worker's JSONL input.
   */
  stageTrainingDataset(
    workspaceDir: string,
    datasetId: string,
    manifestDigest: string,
    method: ForgeTrainingMethod = 'LoRA',
  ): ForgeResolvedDataset {
    const format: ForgeDatasetFormat =
      method === 'DPO' || method === 'ORPO' ? 'dpo' : method === 'GRPO' ? 'grpo' : 'sft';
    const verified = loadVerifiedForgeDataset({
      workspaceDir,
      datasetId,
      manifestDigest,
      split: 'train',
      format,
      purpose: 'local-training',
    });
    if (verified.rows.length === 0) {
      throw new ForgeError(
        'FORGE_DATASET_EMPTY',
        `Dataset '${datasetId}' has no train-split ${format.toUpperCase()} rows permitted for local training` +
          ` (excluded: ${verified.excluded.purpose} purpose, ${verified.excluded.expired} expired, ${verified.excluded.withdrawn} withdrawn).`,
        409,
      );
    }
    if (verified.rows.length > MAX_STAGED_TRAIN_ROWS) {
      throw new ForgeError('FORGE_DATASET_TOO_LARGE', `Dataset '${datasetId}' exceeds ${MAX_STAGED_TRAIN_ROWS} training rows.`, 413);
    }
    const lines = verified.rows.map((r) => JSON.stringify(r.row));
    const content = `${lines.join('\n')}\n`;
    const name = `${datasetId}-${manifestDigest.slice(0, 16)}.${format}.train.jsonl`;
    resolveForgePath(workspaceDir, ['staging'], { createDir: true });
    const trainPath = resolveForgePath(workspaceDir, ['staging', name]);
    atomicWriteFile(trainPath, content);
    return { trainPath, rowCount: lines.length };
  }

  /**
   * Normalized hashes of the dataset's training rows for SelfForge's held-out overlap check: the
   * manifest's `train` split hashes plus every message / prompt / completion text of each row.
   */
  trainingRowHashes(workspaceDir: string, datasetId: string, manifestDigest: string): Set<string> {
    const verified = loadVerifiedForgeDataset({ workspaceDir, datasetId, manifestDigest, split: 'train' });
    const hashes = new Set<string>(verified.manifest.splitHashes?.train ?? []);
    const addText = (v: unknown): void => {
      if (typeof v === 'string' && v.trim()) hashes.add(forgeContentHash(v));
    };
    for (const r of verified.rows) {
      const row = r.row;
      if (Array.isArray(row.messages)) {
        for (const m of row.messages) if (isRecord(m)) addText(m.content);
      }
      addText(row.prompt);
      addText(row.completion);
      addText(row.chosen);
      addText(row.rejected);
      addText(row.text);
    }
    return hashes;
  }

  // ----- grants -------------------------------------------------------------------------------

  listGrants(workspaceDir: string): ForgePermissionGrant[] {
    return this.permissionStore.listGrants(workspaceDir);
  }

  issueGrant(workspaceDir: string, body: Record<string, unknown>): ForgePermissionGrant {
    const purpose = String(body.purpose ?? '') as ForgePermissionPurpose;
    if (!PERMISSION_PURPOSES.includes(purpose)) {
      throw invalidRequest(`purpose must be one of ${PERMISSION_PURPOSES.join(', ')}.`);
    }
    if (!Array.isArray(body.eligibleSources) || body.eligibleSources.length === 0) {
      throw invalidRequest('eligibleSources must list the sources this grant covers explicitly (use ["*"] only to mean every source).');
    }
    const grant = this.permissionStore.issueGrant({
      workspaceDir,
      purpose,
      ownerPrincipal: requireString(body.ownerPrincipal ?? 'local-operator', 'ownerPrincipal', 200),
      eligibleSources: body.eligibleSources.map(String),
      ...(optionalString(body.datasetId, 'datasetId', 128) ? { datasetId: optionalString(body.datasetId, 'datasetId', 128) } : {}),
      ...(optionalString(body.manifestDigest, 'manifestDigest', 64) ? { manifestDigest: optionalString(body.manifestDigest, 'manifestDigest', 64) } : {}),
      ...(optionalString(body.providerId, 'providerId', 200) ? { providerId: optionalString(body.providerId, 'providerId', 200) } : {}),
      ...(optionalString(body.destination, 'destination', 256) ? { destination: optionalString(body.destination, 'destination', 256) } : {}),
      ...(optionalString(body.baseModel, 'baseModel', 200) ? { baseModel: optionalString(body.baseModel, 'baseModel', 200) } : {}),
      ...(optionalString(body.recipe, 'recipe', 64) ? { recipe: optionalString(body.recipe, 'recipe', 64) } : {}),
      ...(typeof body.ttlMs === 'number' ? { ttlMs: body.ttlMs } : {}),
    });
    this.emit('forge:grant_issued', { grantId: grant.grantId, purpose: grant.purpose });
    return grant;
  }

  /**
   * Revokes a grant of this workspace. With `withdrawData`, rows ingested under the grant are also
   * deleted from on-disk datasets and generations trained on affected datasets are flagged for review.
   */
  revokeGrant(
    workspaceDir: string,
    grantId: string,
    opts: { reason?: string; withdrawData?: boolean } = {},
  ): { grant: ForgePermissionGrant; affectedDatasetIds: string[]; flaggedGenerationIds: string[] } | null {
    const existing = this.permissionStore.getGrant(grantId);
    if (!existing || !this.permissionStore.listGrants(workspaceDir).some((g) => g.grantId === grantId)) return null;
    const reason = typeof opts.reason === 'string' && opts.reason.trim() ? opts.reason.trim().slice(0, 200) : 'owner_revoked';
    let affectedDatasetIds: string[] = [];
    let flaggedGenerationIds: string[] = [];
    if (opts.withdrawData) {
      const report = this.permissionStore.withdrawByGrantOrSource({ grantId, reason, workspaceDir });
      affectedDatasetIds = report.affectedDatasetIds;
      if (affectedDatasetIds.length > 0) {
        flaggedGenerationIds = this.promoter.flagGenerationsForDatasets(affectedDatasetIds, reason).flaggedGenerationIds;
      }
    } else {
      this.permissionStore.revokeGrant(grantId, reason);
    }
    const grant = this.permissionStore.getGrant(grantId)!;
    this.emit('forge:grant_revoked', { grantId, withdrawData: Boolean(opts.withdrawData), affectedDatasetIds });
    return { grant, affectedDatasetIds, flaggedGenerationIds };
  }

  // ----- background capture ---------------------------------------------------------------------

  /**
   * Turns capture on or off for a workspace. Turning it on requires an active `background-capture`
   * grant (an explicit `grantId`, or the workspace's active one), so the toggle can never be ON
   * while every event is silently rejected.
   */
  setCapture(workspaceDir: string, enabled: boolean, grantId?: string): ReturnType<ForgeBackgroundCaptureQueue['getStats']> {
    if (enabled) {
      const grant = grantId
        ? this.permissionStore.getGrant(grantId)
        : this.permissionStore.findActiveGrant(workspaceDir, 'background-capture');
      const check = grant
        ? this.permissionStore.checkGrant({ grantId: grant.grantId, workspaceDir, purpose: 'background-capture' })
        : { allowed: false, reason: 'No active background-capture grant for this workspace.' };
      if (!grant || !check.allowed) {
        throw new ForgeError(
          FORGE_CAPTURE_GRANT_REQUIRED_CODE,
          `${check.reason ?? 'A background-capture grant is required.'} Issue one with purpose "background-capture" first.`,
          403,
        );
      }
      this.captureQueue.setEnabled(workspaceDir, true, { grantId: grant.grantId });
      this.registerHeldOut(workspaceDir);
    } else {
      this.captureQueue.setEnabled(workspaceDir, false);
    }
    this.emit('forge:capture_toggled', { workspaceDir, enabled });
    return this.captureQueue.getStats(workspaceDir);
  }

  captureStats(workspaceDir: string): ReturnType<ForgeBackgroundCaptureQueue['getStats']> {
    return this.captureQueue.getStats(workspaceDir);
  }

  /** Registers the frozen SelfForge suite prompts as held-out content for a workspace (once). */
  private registerHeldOut(workspaceDir: string): void {
    const key = resolve(workspaceDir);
    if (this.heldOutRegistered.has(key)) return;
    this.heldOutRegistered.add(key);
    try {
      const suite = existsSync(join(this.stateDir, 'selfforge-state.json')) ? this.promoter.getFrozenSuite() : null;
      if (suite) this.captureQueue.registerHeldOutContent(key, suite.cases.map((c) => c.prompt));
    } catch {
      // a corrupt promoter state must not break capture registration
    }
  }

  /**
   * Hot-path capture hook (never throws, never blocks): a cheap enabled check, then the bounded
   * synchronous enqueue. Redaction, hashing and disk writes happen at flush.
   */
  capture(event: Omit<ForgeCaptureEvent, 'workspaceDir'> & { workspaceDir: string }): void {
    try {
      if (!this.captureQueue.isEnabled(event.workspaceDir)) return;
      this.registerHeldOut(event.workspaceDir);
      this.captureWorkspaces.add(resolve(event.workspaceDir));
      this.captureQueue.enqueue(event);
    } catch {
      // capture is best-effort and off the request path
    }
  }

  /** Drains the out-of-process inbox, then flushes queued events into a capture dataset. */
  flushCapture(workspaceDir: string): { drained: ReturnType<ForgeBackgroundCaptureQueue['drainCaptureInbox']>; datasetId: string | null } {
    this.registerHeldOut(workspaceDir);
    const drained = this.captureQueue.drainCaptureInbox(workspaceDir);
    const flushed = this.captureQueue.flushToDataset(workspaceDir);
    if (flushed) {
      this.emit('forge:capture_flushed', { workspaceDir, datasetId: flushed.datasetId, rowCounts: flushed.manifest.rowCounts });
    }
    return { drained, datasetId: flushed?.datasetId ?? null };
  }

  /** Periodic, unref'd background flush for workspaces that have capture enabled. */
  startBackgroundFlush(getWorkspaces: () => string[], intervalMs = 60_000): void {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => {
      const all = new Set<string>([...getWorkspaces().map((w) => resolve(w)), ...this.captureWorkspaces]);
      for (const ws of all) {
        try {
          if (this.captureQueue.isEnabled(ws)) this.flushCapture(ws);
        } catch {
          // keep flushing other workspaces
        }
      }
    }, Math.max(1000, intervalMs));
    this.flushTimer.unref();
  }

  // ----- notebooks ----------------------------------------------------------------------------

  exportNotebook(workspaceDir: string, body: Record<string, unknown>): { filename: string; sha256: string; target: string; mode: string; rowCount: number; downloadPath: string } {
    const mode = body.mode === 'dataset' ? 'dataset' : 'synthetic';
    const artifact = generateForgeNotebook({
      target: body.target === 'kaggle' ? 'kaggle' : 'colab',
      baseModel: requireString(body.baseModel, 'baseModel', 200),
      recipe: requireString(body.recipe, 'recipe', 32) as ForgeNotebookRecipe,
      mode,
      ...(mode === 'dataset'
        ? {
            datasetId: requireString(body.datasetId, 'datasetId', 128),
            manifestDigest: requireString(body.manifestDigest, 'manifestDigest', 64),
            grantId: requireString(body.grantId, 'grantId', 128),
            workspaceDir,
            permissionStore: this.permissionStore,
            ...(body.split === 'validation' ? { split: 'validation' as const } : {}),
            ...(typeof body.maxRows === 'number' ? { maxRows: body.maxRows } : {}),
          }
        : {}),
    });
    const written = writeForgeNotebook(workspaceDir, artifact);
    this.emit('forge:notebook_exported', { filename: written.filename, mode });
    return {
      filename: written.filename,
      sha256: written.sha256,
      target: artifact.target,
      mode: artifact.mode,
      rowCount: artifact.rowCount,
      downloadPath: `/api/forge/notebooks/${encodeURIComponent(written.filename)}`,
    };
  }

  readNotebook(workspaceDir: string, filename: string): ReturnType<typeof readForgeNotebook> {
    return readForgeNotebook(workspaceDir, filename);
  }

  // ----- tuning & quantization ----------------------------------------------------------------

  async saveTuningProfile(body: Record<string, unknown>): Promise<ForgeTuningProfile> {
    const modelId = requireString(body.modelId, 'modelId', 256);
    if (!MODEL_KEY_RE.test(modelId)) throw invalidRequest('modelId contains unsupported characters.');
    const quant = body.quant ?? 'Q4_K_M';
    if (!isSupportedQuantizationFormat(quant)) {
      throw new ForgeError(FORGE_QUANT_UNSUPPORTED_CODE, `Unsupported quantization '${String(quant).slice(0, 32)}'.`, 400);
    }
    const kvCacheRaw = body.kvCacheQuant ?? 'f16';
    if (typeof kvCacheRaw !== 'string' || !(KV_CACHE_QUANTS as readonly string[]).includes(kvCacheRaw)) {
      throw invalidRequest(`kvCacheQuant must be one of ${KV_CACHE_QUANTS.join(', ')}.`);
    }
    const kvCacheQuant = kvCacheRaw as KvCacheQuantOption;

    let gpuLayers: number | 'auto' = 'auto';
    if (body.gpuLayers !== undefined && body.gpuLayers !== 'auto') {
      gpuLayers = finiteNumber(body.gpuLayers, 'gpuLayers', 0, 1024, true);
    }

    let flashAttention = true;
    if (body.flashAttention !== undefined) {
      if (typeof body.flashAttention !== 'boolean') {
        throw invalidRequest('flashAttention must be a boolean.');
      }
      flashAttention = body.flashAttention;
    }

    const comboError = validateKvCacheFlashAttentionCombo(kvCacheQuant, flashAttention);
    if (comboError) {
      throw new ForgeError(FORGE_KV_CACHE_REQUIRES_FLASH_ATTENTION_CODE, comboError, 400);
    }

    const minP = finiteNumber(body.minP ?? 0.05, 'minP', 0, 1);

    let systemPrompt: string | undefined;
    if (body.systemPrompt !== undefined && body.systemPrompt !== null && body.systemPrompt !== '') {
      if (typeof body.systemPrompt !== 'string' || body.systemPrompt.length > 8192 || body.systemPrompt.includes('\0')) {
        throw invalidRequest('systemPrompt must be a string (max 8192 characters, no null bytes).');
      }
      systemPrompt = body.systemPrompt;
    }

    let chatTemplateOverride: string | undefined;
    if (body.chatTemplateOverride !== undefined && body.chatTemplateOverride !== null && body.chatTemplateOverride !== '') {
      if (typeof body.chatTemplateOverride !== 'string' || body.chatTemplateOverride.length > 16384 || body.chatTemplateOverride.includes('\0')) {
        throw invalidRequest('chatTemplateOverride must be a string (max 16384 characters, no null bytes).');
      }
      chatTemplateOverride = body.chatTemplateOverride;
    }

    const profile: Omit<ForgeTuningProfile, 'profileDigest' | 'savedAt'> = {
      modelId,
      backend: chatBackend(body.backend ?? 'llama-server'),
      quant,
      contextTokens: finiteNumber(body.contextTokens ?? 8192, 'contextTokens', 512, 262_144, true),
      temperature: finiteNumber(body.temperature ?? 0.2, 'temperature', 0, 2),
      topP: finiteNumber(body.topP ?? 0.95, 'topP', 0.01, 1),
      maxTokens: finiteNumber(body.maxTokens ?? 1024, 'maxTokens', 16, 32_768, true),
      kvCacheQuant,
      gpuLayers,
      flashAttention,
      minP,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(chatTemplateOverride !== undefined ? { chatTemplateOverride } : {}),
      ...(body.paramsBillions !== undefined
        ? { paramsBillions: finiteNumber(body.paramsBillions, 'paramsBillions', 0.05, 2000) }
        : {}),
    };
    if (profile.paramsBillions !== undefined) {
      const plan = planAdapterMergeAndQuantize(await this.hardware(), profile.paramsBillions, quant, profile.contextTokens, kvCacheQuant);
      if (!plan.fits) {
        throw new ForgeError(
          'LOCAL_MODEL_MEMORY_BUDGET_EXCEEDED',
          `Profile does not fit the safe memory budget: ${plan.totalEstimatedMb} MB needed of ${plan.budgetMb} MB.`,
          400,
        );
      }
    }
    const saved = this.tuningStore.save(profile);
    this.emit('forge:tuning_saved', { modelId, profileDigest: saved.profileDigest });
    return saved;
  }

  async planQuantize(body: Record<string, unknown>): Promise<{ modelId: string; plan: ReturnType<typeof planAdapterMergeAndQuantize> }> {
    const modelId = requireString(body.modelId, 'modelId', 256);
    const quant = body.quant ?? 'Q4_K_M';
    if (!isSupportedQuantizationFormat(quant)) {
      throw new ForgeError(FORGE_QUANT_UNSUPPORTED_CODE, `Unsupported quantization '${String(quant).slice(0, 32)}'.`, 400);
    }
    const kvCacheRaw = body.kvCacheQuant ?? 'f16';
    if (typeof kvCacheRaw !== 'string' || !(KV_CACHE_QUANTS as readonly string[]).includes(kvCacheRaw)) {
      throw invalidRequest(`kvCacheQuant must be one of ${KV_CACHE_QUANTS.join(', ')}.`);
    }
    const paramsBillions = finiteNumber(body.paramsBillions, 'paramsBillions', 0.05, 2000);
    const contextTokens = finiteNumber(body.contextTokens ?? 8192, 'contextTokens', 512, 262_144, true);
    return { modelId, plan: planAdapterMergeAndQuantize(await this.hardware(), paramsBillions, quant, contextTokens, kvCacheRaw as KvCacheQuantOption) };
  }

  startMerge(runId: string, body: Record<string, unknown>): ForgeMergeJob {
    const run = this.requireRun(runId);
    if (run.status !== 'completed') {
      throw new ForgeError(FORGE_RUN_NOT_COMPLETED_CODE, `Run '${runId}' is ${run.status}; only completed runs can be merged.`, 409);
    }
    const quant = body.quant;
    if (quant !== undefined && !isSupportedQuantizationFormat(quant)) {
      throw new ForgeError(FORGE_QUANT_UNSUPPORTED_CODE, `Unsupported quantization '${String(quant).slice(0, 32)}'.`, 400);
    }
    return this.supervisor.startMergeJob({
      runId,
      ...(quant !== undefined ? { quant: quant as QuantizationFormat } : {}),
      ...(this.options.llamaCppDir ? { llamaCppDir: this.options.llamaCppDir } : {}),
    });
  }

  // ----- qualification ------------------------------------------------------------------------

  private chatClient(baseUrl: unknown, backend: unknown, model: unknown): ReturnType<typeof createLoopbackChatClient> {
    return createLoopbackChatClient({
      baseUrl: requireString(baseUrl, 'baseUrl', 512),
      backend: chatBackend(backend),
      model: requireString(model, 'model', 256),
      timeoutMs: this.options.modelCallTimeoutMs ?? 120_000,
      ...(this.options.chatFetchImpl ? { fetchImpl: this.options.chatFetchImpl } : {}),
    });
  }

  /** Runs the 20-task qualification live against a loopback model endpoint and stores the report. */
  async qualify(body: Record<string, unknown>): Promise<StoredQualificationReport> {
    const client = this.chatClient(body.baseUrl, body.backend, body.model);
    const report = await runToolCallQualificationBenchmark({
      modelId: client.model,
      backend: client.backend,
      chat: client,
      ...(typeof body.maxRepairAttempts === 'number' ? { maxRepairAttempts: finiteNumber(body.maxRepairAttempts, 'maxRepairAttempts', 0, 3, true) } : {}),
    });
    const stored = this.qualificationStore.put({
      endpoint: { host: new URL(client.endpoint).host, backend: client.backend, model: client.model },
      report,
    });
    this.emit('forge:qualification_completed', {
      reportId: stored.reportId,
      modelId: report.modelId,
      passed: report.passedTasks,
      qualified: report.qualifiedForAutonomousWorktrees,
    });
    return stored;
  }

  // ----- training -----------------------------------------------------------------------------

  async startTraining(workspaceDir: string, body: Record<string, unknown>): Promise<ForgeTrainRun> {
    const hardware = await this.hardware();
    const backendRaw = body.backend ?? hardware.trainingSupport.preferredBackend;
    if (typeof backendRaw !== 'string' || !(TRAINING_BACKENDS as readonly string[]).includes(backendRaw)) {
      throw new ForgeError(
        'FORGE_UNSUPPORTED_BACKEND',
        hardware.trainingSupport.unsupportedReason ??
          `backend must be one of ${TRAINING_BACKENDS.join(', ')} (this machine: ${hardware.trainingSupport.preferredBackend}). Export a notebook instead.`,
        400,
      );
    }
    const hp = isRecord(body.hyperparams) ? body.hyperparams : {};
    const method = typeof hp.method === 'string' ? hp.method : 'LoRA';
    const hyperparams: TrainingHyperparams = {
      ...createMoESafeTrainingPreset({ method: method as TrainingHyperparams['method'] }),
      ...(hp as Partial<TrainingHyperparams>),
    };
    return this.supervisor.startRun({
      workspaceDir,
      datasetId: requireString(body.datasetId, 'datasetId', 128),
      manifestDigest: requireString(body.manifestDigest, 'manifestDigest', 64),
      baseModel: requireString(body.baseModel, 'baseModel', 200),
      backend: backendRaw as Exclude<TrainingBackend, 'notebook-only'>,
      hyperparams,
      hardwareProfile: hardware,
      permissionStore: this.permissionStore,
      grantId: requireString(body.grantId, 'grantId', 128),
      ...(this.options.trainingWorkerRunner ? { runner: this.options.trainingWorkerRunner } : {}),
    });
  }

  requireRun(runId: string): ForgeTrainRun {
    const run = this.supervisor.getRun(runId);
    if (!run) throw new ForgeError(FORGE_RUN_NOT_FOUND_CODE, `Run '${runId}' not found.`, 404);
    return run;
  }

  listRuns(workspaceDir?: string): ForgeTrainRun[] {
    return this.supervisor.listRuns(workspaceDir);
  }

  cancelRun(runId: string): ForgeTrainRun | null {
    return this.supervisor.cancelRun(runId);
  }

  onRunUpdate(listener: (kind: 'run' | 'merge', record: ForgeTrainRun | ForgeMergeJob) => void): () => void {
    return this.supervisor.onUpdate(listener);
  }

  /**
   * The artifact a run's promotion is about: the newest completed merge job's quantized (else
   * merged) model when one exists, otherwise the trained adapter. Its digest is the one the
   * supervisor computed from disk.
   */
  resolveRunArtifact(run: ForgeTrainRun): ForgeRunArtifact | null {
    if (run.status !== 'completed' || !run.artifactDigest || !run.adapterDir) return null;
    const merges = this.supervisor
      .listMergeJobs(run.runId)
      .filter((j) => j.status === 'completed' && (j.quantizedArtifactDigest || j.mergedArtifactDigest))
      .sort((a, b) => String(b.finishedAt ?? b.startedAt).localeCompare(String(a.finishedAt ?? a.startedAt)));
    const latest = merges[0];
    if (latest?.quantizedArtifactDigest && latest.quantizedPath) {
      return { artifactDigest: latest.quantizedArtifactDigest, artifactDir: latest.mergedPath ?? latest.outputDir, kind: 'quantized', mergeJobId: latest.jobId };
    }
    if (latest?.mergedArtifactDigest && latest.mergedPath) {
      return { artifactDigest: latest.mergedArtifactDigest, artifactDir: latest.mergedPath, kind: 'merged', mergeJobId: latest.jobId };
    }
    return { artifactDigest: run.artifactDigest, artifactDir: run.adapterDir, kind: 'adapter' };
  }

  // ----- managed local model servers -----------------------------------------------------------

  listManagedServers(): LocalModelManagerSummary & { ownedByPanel: ManagedForgeServerOwnership[] } {
    return {
      ...this.modelServers.getSummary(),
      ownedByPanel: [...this.ownedManagedServers.values()],
    };
  }

  async startManagedServer(body: Record<string, unknown>): Promise<LocalModelActionResult & { ownership?: ManagedForgeServerOwnership }> {
    const serviceId = requireString(body.serviceId, 'serviceId', 128);
    const artifactSha256 = optionalString(body.artifactSha256, 'artifactSha256', 64);
    if (artifactSha256 !== undefined && !/^[a-f0-9]{64}$/.test(artifactSha256)) {
      throw invalidRequest('artifactSha256 must be a 64-character lowercase hex SHA-256 digest.');
    }
    const modelId = optionalString(body.modelId, 'modelId', 256);
    const res = await this.modelServers.startService(serviceId);
    if (!res.ok || !res.service) return res;
    const ownership: ManagedForgeServerOwnership = {
      serverId: res.service.id,
      baseUrl: res.service.baseUrl,
      modelId: modelId ?? res.service.models[0] ?? '',
      ...(artifactSha256 ? { artifactSha256 } : {}),
      startedAt: new Date().toISOString(),
      startedByPanel: true,
    };
    this.ownedManagedServers.set(res.service.id, ownership);
    this.emit('forge:server_started', { serverId: res.service.id, baseUrl: res.service.baseUrl });
    return { ...res, ownership };
  }

  async stopManagedServer(body: Record<string, unknown>): Promise<LocalModelActionResult> {
    const serviceId = requireString(body.serviceId, 'serviceId', 128);
    const res = await this.modelServers.stopService(serviceId);
    this.ownedManagedServers.delete(serviceId);
    if (res.ok) this.emit('forge:server_stopped', { serverId: serviceId });
    return res;
  }

  /**
   * Returns `verified_managed_server` ONLY if:
   * 1. This Panel process personally started and still owns a managed server matching `baseUrl`.
   * 2. The server was bound to an `artifactSha256` matching `expectedArtifactSha256`.
   * 3. A live loopback `GET /v1/models` (or `/api/tags` for Ollama) confirms `expectedModelId` is loaded.
   * Otherwise returns `operator_attested`.
   */
  async resolveEndpointIdentity(
    baseUrl: string,
    expectedModelId: string,
    expectedArtifactSha256: string,
  ): Promise<SelfForgeEndpointIdentity> {
    let origin: string;
    try {
      origin = assertLoopbackModelUrl(baseUrl).origin;
    } catch {
      return { kind: 'operator_attested' };
    }
    const owned = [...this.ownedManagedServers.values()].find((s) => {
      try {
        return assertLoopbackModelUrl(s.baseUrl).origin === origin;
      } catch {
        return false;
      }
    });
    if (!owned || !owned.artifactSha256 || owned.artifactSha256 !== expectedArtifactSha256) {
      return { kind: 'operator_attested' };
    }
    const svcStatus = this.modelServers.getServiceStatus(owned.serverId);
    if (!svcStatus || svcStatus.state !== 'running') {
      return { kind: 'operator_attested' };
    }
    const fetchFn = this.options.chatFetchImpl ?? fetch;
    const probePath = svcStatus.healthUrl.endsWith('/api/tags') ? '/api/tags' : '/v1/models';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const resp = await fetchFn(`${origin}${probePath}`, {
        method: 'GET',
        signal: controller.signal,
        redirect: 'error',
        headers: { Accept: 'application/json' },
      });
      if (!resp.ok) return { kind: 'operator_attested' };
      const json = (await resp.json()) as { data?: Array<{ id?: unknown }>; models?: Array<{ name?: unknown; id?: unknown }> };
      const loadedModels = [
        ...(Array.isArray(json.data) ? json.data.map((m) => (typeof m?.id === 'string' ? m.id : '')) : []),
        ...(Array.isArray(json.models) ? json.models.map((m) => (typeof m?.name === 'string' ? m.name : typeof m?.id === 'string' ? m.id : '')) : []),
      ].filter(Boolean);
      if (!loadedModels.includes(expectedModelId)) {
        return { kind: 'operator_attested' };
      }
      return {
        kind: 'verified_managed_server',
        serverId: owned.serverId,
        artifactSha256: owned.artifactSha256,
        confirmedModelId: expectedModelId,
      };
    } catch {
      return { kind: 'operator_attested' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Builds a hardware evidence report with explicit `measured` / `estimated` provenance labels. */
  async buildGpuEvidence(runId?: string): Promise<ForgeGpuEvidenceReport> {
    const hardware = await this.hardware();
    const budgetProvenance: 'measured' | 'estimated' = hardware.budgetSource === 'measured' ? 'measured' : 'estimated';
    const hasGpu = hardware.gpuVendor !== 'none' && hardware.hardwareClass !== 'cpu-only';
    const notes: string[] = [];
    if (hardware.trainingSupport.unsupportedReason) notes.push(hardware.trainingSupport.unsupportedReason);
    let executionDevice: ForgeGpuEvidenceReport['executionDevice'] =
      hasGpu && hardware.trainingSupport.localSupported ? 'gpu' : hasGpu ? 'cpu-fallback' : 'none';
    let gpuRunVerified = false;
    let runBlock: ForgeGpuEvidenceReport['run'];

    if (runId) {
      const run = this.requireRun(runId);
      const peakMem = run.telemetry.reduce((max, t) => Math.max(max, Number.isFinite(t.memoryMb) ? t.memoryMb : 0), 0);
      const isGpuBackend = run.backend === 'rocm-peft' || run.backend === 'unsloth-cuda' || run.backend === 'mlx-lora';
      const hasRealGpuTelemetry = isGpuBackend && run.status === 'completed' && run.evidence.steps > 0 && peakMem > 0;
      gpuRunVerified = hasRealGpuTelemetry;
      executionDevice = hasRealGpuTelemetry ? 'gpu' : hasGpu ? 'cpu-fallback' : 'none';
      if (!hasRealGpuTelemetry) {
        notes.push('No verified GPU execution telemetry recorded for this run; gpuRunVerified remains false.');
      }
      runBlock = {
        runId: run.runId,
        backend: run.backend,
        method: run.hyperparams.method,
        status: run.status,
        steps: run.evidence.steps,
        peakMemoryMb: {
          value: peakMem,
          provenance: hasRealGpuTelemetry ? 'measured' : 'estimated',
        },
      };
    } else {
      notes.push('Hardware probe only — no training run attached; gpuRunVerified is false.');
    }

    return {
      schema: 'agent-os.forge.gpu-evidence.v1',
      capturedAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      hardwareClass: hardware.hardwareClass,
      executionDevice,
      gpuRunVerified,
      preferredTrainingBackend: hardware.trainingSupport.preferredBackend,
      localTrainingSupported: hardware.trainingSupport.localSupported,
      ...(hardware.trainingSupport.unsupportedReason ? { unsupportedReason: hardware.trainingSupport.unsupportedReason } : {}),
      memoryBudget: {
        usableBudgetMb: { value: hardware.recommendedVramBudgetMb, provenance: budgetProvenance },
        totalRamMb: { value: hardware.totalRamMb, provenance: hardware.totalRamMb > 0 ? 'measured' : 'estimated' },
      },
      devices: hasGpu
        ? [
            {
              name: hardware.gpuModel,
              vendor: hardware.gpuVendor,
              memoryMb: {
                value: hardware.dedicatedVramMb > 0 ? hardware.dedicatedVramMb : hardware.recommendedVramBudgetMb,
                provenance: hardware.dedicatedVramMb > 0 ? 'measured' : budgetProvenance,
              },
              ...(hardware.driverVersion ? { driver: hardware.driverVersion } : {}),
            },
          ]
        : [],
      ...(runBlock ? { run: runBlock } : {}),
      notes,
    };
  }

  /** Capture producer helper for retried-task resolutions (off request path, grant-gated, held-out excluded). */
  captureRetryResolved(input: { workspaceDir: string; sourceId: string; prompt: string; rejected: string; chosen: string }): void {
    this.capture({
      sourceId: input.sourceId,
      kind: 'retry_resolved',
      workspaceDir: input.workspaceDir,
      prompt: input.prompt,
      chosen: input.chosen,
      rejected: input.rejected,
      outcomePassed: true,
    });
  }

  /** Capture producer helper for verifier-backed loop tasks (off request path, grant-gated, held-out excluded). */
  captureVerifiedLoopTask(input: {
    workspaceDir: string;
    sourceId: string;
    prompt: string;
    chosen: string;
    verifierId: string;
    expectedAssertions: readonly string[];
  }): void {
    this.capture({
      sourceId: input.sourceId,
      kind: 'verifier_task',
      workspaceDir: input.workspaceDir,
      prompt: input.prompt,
      chosen: input.chosen,
      verifierId: input.verifierId,
      expectedAssertions: input.expectedAssertions,
      outcomePassed: true,
    });
  }

  // ----- SelfForge ----------------------------------------------------------------------------

  /** Server-computed freeze input: digests from the baseline model directory and tuning profile. */
  private async buildFreezeInput(body: Record<string, unknown>) {
    const modelDir = requireString(body.baselineModelDir, 'baselineModelDir', 4096);
    if (!isAbsolute(modelDir)) throw invalidRequest('baselineModelDir must be an absolute path to a local model directory.');
    const st = statSync(modelDir, { throwIfNoEntry: false });
    if (!st || !st.isDirectory()) throw invalidRequest('baselineModelDir is not a directory.');
    const profileModelId = requireString(body.profileModelId, 'profileModelId', 256);
    const profile = this.tuningStore.get(profileModelId);
    if (!profile) {
      throw new ForgeError(FORGE_TUNING_PROFILE_NOT_FOUND_CODE, `No saved tuning profile for '${profileModelId}'. Save one with tune first.`, 404);
    }
    const suite = isRecord(body.suite) ? body.suite : undefined;
    if (!suite || !Array.isArray(suite.cases)) throw invalidRequest('suite.cases is required.');
    const cases = (suite.cases as unknown[]).map((c, i) => {
      if (!isRecord(c)) throw invalidRequest(`suite.cases[${i}] must be an object.`);
      const prompt = requireString(c.prompt, `suite.cases[${i}].prompt`, 65_536);
      return {
        caseId: requireString(c.caseId, `suite.cases[${i}].caseId`, 64),
        required: c.required === true,
        prompt,
        // Held-out identity is server-computed in the dataset compiler's normalized hash space.
        heldOutHash: forgeContentHash(prompt),
        ...(typeof c.systemPrompt === 'string' && c.systemPrompt ? { systemPrompt: c.systemPrompt } : {}),
        scorer: c.scorer as SelfForgeScorer,
      };
    });
    return {
      artifactDigest: await computeDirectoryDigest(modelDir),
      profileDigest: profile.profileDigest,
      tokenizerDigest: computeTokenizerDigest(modelDir),
      templateDigest: computeTemplateDigest(modelDir),
      suite: {
        suiteId: requireString(suite.suiteId, 'suite.suiteId', 64),
        cases,
        qualificationTaskIds: LOCAL_TOOL_QUALIFICATION_TASKS.map((t) => t.id),
        trials: finiteNumber(suite.trials ?? 3, 'suite.trials', 1, 50, true),
        ...(isRecord(suite.tolerances) ? { tolerances: suite.tolerances as Partial<SelfForgeTolerances> } : {}),
      },
    };
  }

  async previewFreeze(body: Record<string, unknown>): Promise<ReturnType<SelfForgePromoter['previewFreeze']>> {
    return this.promoter.previewFreeze(await this.buildFreezeInput(body));
  }

  async freezeBaseline(body: Record<string, unknown>): Promise<ReturnType<SelfForgePromoter['freezeBaseline']>> {
    const input = await this.buildFreezeInput(body);
    const result = this.promoter.freezeBaseline({
      ...input,
      ...(isRecord(body.decisionReceipt) ? { decisionReceipt: body.decisionReceipt as unknown as DecisionReceipt } : {}),
      trustedPublicKeys: this.options.getTrustedSignerKeys(),
    });
    this.heldOutRegistered.clear();
    this.emit('forge:baseline_frozen', { generationId: result.generation.generationId, stateSeq: result.stateSeq });
    return result;
  }

  /**
   * Evaluates a completed run's artifact against the active baseline: the frozen suite through
   * `runAbEvalSuite` on both loopback endpoints, plus the two stored qualification reports.
   */
  async evaluate(runId: string, body: Record<string, unknown>): Promise<ReturnType<SelfForgePromoter['evaluateCandidate']>> {
    const run = this.requireRun(runId);
    const artifact = this.resolveRunArtifact(run);
    if (!artifact) {
      throw new ForgeError(FORGE_RUN_NOT_COMPLETED_CODE, `Run '${runId}' is ${run.status}; only completed runs with an artifact can be evaluated.`, 409);
    }
    const backend = chatBackend(body.backend);
    const candidateClient = this.chatClient(body.candidateBaseUrl, backend, body.candidateModel);
    const baselineClient = this.chatClient(body.baselineBaseUrl, backend, body.baselineModel);
    const candidateQual = this.qualificationStore.get(body.candidateQualificationReportId);
    const baselineQual = this.qualificationStore.get(body.baselineQualificationReportId);
    if (candidateQual.report.modelId !== candidateClient.model || candidateQual.report.backend !== backend) {
      throw new ForgeError(FORGE_QUALIFICATION_REPORT_MISMATCH_CODE, 'The candidate qualification report was produced for a different model or backend.', 409);
    }
    if (baselineQual.report.modelId !== baselineClient.model || baselineQual.report.backend !== backend) {
      throw new ForgeError(FORGE_QUALIFICATION_REPORT_MISMATCH_CODE, 'The baseline qualification report was produced for a different model or backend.', 409);
    }
    const toChat = (client: ReturnType<typeof createLoopbackChatClient>): SelfForgeChatFn =>
      (messages) => client.chat(messages.map((m) => ({ role: m.role, content: m.content })));
    const candidateIdentity = await this.resolveEndpointIdentity(
      candidateClient.endpoint,
      candidateClient.model,
      artifact.artifactDigest,
    );
    const activeGen = this.promoter.getActiveGeneration();
    const baselineIdentity = activeGen
      ? await this.resolveEndpointIdentity(baselineClient.endpoint, baselineClient.model, activeGen.artifactDigest)
      : ({ kind: 'operator_attested' } as const);
    const endpointIdentity: SelfForgeEndpointIdentity = {
      ...candidateIdentity,
      baselineKind: baselineIdentity.kind,
    };
    const report = await this.promoter.evaluateCandidate({
      runId,
      candidate: {
        artifactDigest: artifact.artifactDigest,
        tokenizerDigest: computeTokenizerDigest(artifact.artifactDir),
        templateDigest: computeTemplateDigest(artifact.artifactDir),
        datasetIds: [run.datasetId],
        chat: toChat(candidateClient),
      },
      baselineChat: toChat(baselineClient),
      qualification: { baseline: baselineQual.report, candidate: candidateQual.report },
      verifyQualificationReport: (r) => verifyQualificationReportDigest(r as ToolQualificationReport),
      trainingRowHashes: this.trainingRowHashes(run.workspaceDir, run.datasetId, run.manifestDigest),
      runAbEvalSuite: this.options.abEvalRunner ?? (runAbEvalSuite as unknown as SelfForgeAbEvalRunner),
      endpointIdentity,
      ...(typeof body.caseTimeoutMs === 'number' ? { caseTimeoutMs: finiteNumber(body.caseTimeoutMs, 'caseTimeoutMs', 1000, 600_000, true) } : {}),
    });
    this.emit('forge:evaluation_completed', { runId, evalReportId: report.evalReportId });
    return report;
  }

  private promotionRequest(runId: string, body: Record<string, unknown>) {
    if (body.evalReport !== undefined || body.report !== undefined || body.generationId !== undefined || body.artifactDigest !== undefined) {
      throw new ForgeError(
        'EVAL_CLIENT_REPORT_REFUSED',
        'Pass a server-issued evalReportId; report bodies, artifact digests and generation ids are resolved server-side.',
        400,
      );
    }
    const run = this.requireRun(runId);
    const artifact = this.resolveRunArtifact(run);
    const profileModelId = requireString(body.profileModelId, 'profileModelId', 256);
    const profile = this.tuningStore.get(profileModelId);
    if (!profile) {
      throw new ForgeError(FORGE_TUNING_PROFILE_NOT_FOUND_CODE, `No saved tuning profile for '${profileModelId}'.`, 404);
    }
    return {
      runId: run.runId,
      runArtifactDigest: artifact?.artifactDigest ?? '',
      runDatasetIds: [run.datasetId],
      evalReportId: requireString(body.evalReportId, 'evalReportId', 64),
      profileDigest: profile.profileDigest,
      approveTokenizerChange: body.approveTokenizerChange === true,
      approveTemplateChange: body.approveTemplateChange === true,
    };
  }

  previewPromotion(runId: string, body: Record<string, unknown>): ReturnType<SelfForgePromoter['previewPromotion']> {
    return this.promoter.previewPromotion(this.promotionRequest(runId, body));
  }

  promote(runId: string, body: Record<string, unknown>): ReturnType<SelfForgePromoter['promote']> {
    const result = this.promoter.promote({
      ...this.promotionRequest(runId, body),
      ...(isRecord(body.decisionReceipt) ? { decisionReceipt: body.decisionReceipt as unknown as DecisionReceipt } : {}),
      trustedPublicKeys: this.options.getTrustedSignerKeys(),
    });
    this.emit('forge:generation_promoted', { runId, generationId: result.generation.generationId, stateSeq: result.stateSeq });
    return result;
  }

  previewRollback(body: Record<string, unknown>): ReturnType<SelfForgePromoter['previewRollback']> {
    return this.promoter.previewRollback(requireString(body.targetGenerationId, 'targetGenerationId', 128));
  }

  rollback(body: Record<string, unknown>): ReturnType<SelfForgePromoter['rollback']> {
    const result = this.promoter.rollback({
      targetGenerationId: requireString(body.targetGenerationId, 'targetGenerationId', 128),
      ...(isRecord(body.decisionReceipt) ? { decisionReceipt: body.decisionReceipt as unknown as DecisionReceipt } : {}),
      trustedPublicKeys: this.options.getTrustedSignerKeys(),
    });
    this.emit('forge:generation_rolled_back', { generationId: result.generation.generationId, stateSeq: result.stateSeq });
    return result;
  }

  /** SelfForge summary for listings (no promoter is created when none was ever persisted). */
  selfForgeSummary(): {
    activeGeneration: ReturnType<SelfForgePromoter['getActiveGeneration']>;
    generationHistory: ReturnType<SelfForgePromoter['getHistory']>;
    stateSeq: number;
    baselineFrozen: boolean;
  } {
    if (!this.promoterInstance && !existsSync(join(this.stateDir, 'selfforge-state.json'))) {
      return { activeGeneration: null, generationHistory: [], stateSeq: 0, baselineFrozen: false };
    }
    return {
      activeGeneration: this.promoter.getActiveGeneration(),
      generationHistory: this.promoter.getHistory(),
      stateSeq: this.promoter.getStateSeq(),
      baselineFrozen: this.promoter.getFrozenSuite() !== null,
    };
  }

  async shutdown(): Promise<void> {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = undefined;
    for (const ws of this.captureWorkspaces) {
      try {
        if (this.captureQueue.isEnabled(ws)) this.flushCapture(ws);
      } catch {
        // best effort on shutdown
      }
    }
    if (this.supervisorInstance) await this.supervisorInstance.shutdown();
  }
}
