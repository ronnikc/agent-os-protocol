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
import { sampleLearningResources, suspensionReason, type LearningResources } from './forge-learning-resources.js';
import { MemoryStore, OutcomeTelemetryStore, SelfLearningEngine, type LessonRecord } from '@agent-os/memory';
import { userInfo } from 'node:os';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import { canonicalDecisionJson, type DecisionReceipt } from '@agent-os-protocol/protocol-core';
import { parseFormalCompletionRewardSpec, scoreFormalInvariantCompletion } from '@agent-os/loop';
import {
  ManagedModelServerSupervisor,
  managedModelServerOptionsFromEnv,
  normalizeLoopbackEndpoint,
  detectHardwareProfile,
  detectHardwareProfileLive,
  probeHardware,
  isSupportedQuantizationFormat,
  validateKvCacheFlashAttentionCombo,
  type HardwareProbeInput,
  type HardwareProfile,
  MANAGED_MODEL_SERVER_LEDGER_FILE,
  type ManagedModelServerOrphanReport,
  type ManagedModelServerRecord,
  type ManagedModelServerSupervisorOptions,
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
  FORGE_IMPORT_ARTIFACT_CHANGED_CODE,
  FORGE_IMPORT_ENDPOINT_UNVERIFIED_CODE,
  FORGE_IMPORT_EVALUATION_STALE_CODE,
  FORGE_IMPORT_INVALIDATED_CODE,
  FORGE_IMPORT_MERGE_UNSUPPORTED_CODE,
  FORGE_IMPORT_NOTEBOOK_NOT_FOUND_CODE,
  FORGE_IMPORT_PROVENANCE_MISMATCH_CODE,
  FORGE_IMPORT_REQUALIFICATION_REQUIRED_CODE,
  FORGE_RESUME_SNAPSHOT_MISMATCH_CODE,
  ForgeImportStore,
  assertValidBaseModelId,
  assertValidDatasetId,
  canonicalJson,
  cleanupStaleForgeImportStaging,
  copyForgeImportFiles,
  forgeImportLimitsFromEnv,
  isForgeImportRunId,
  newForgeImportRunId,
  scanForgeImportSource,
  trainingRecipeFor,
  verifyForgeImportedArtifact,
  verifyForgePackageManifestChecksum,
  type ForgeImportLimits,
  type ForgeImportNotebookProvenance,
  type ForgeImportedCandidate,
  type ForgePackageManifest,
  ForgeBackgroundCaptureQueue,
  ForgeError,
  ForgePermissionStore,
  ForgeTrainingSupervisor,
  ForgeLearningSchedulerStore,
  FORGE_TERMINAL_RUN_STATUSES,
  type ForgeLearningBatch,
  LocalModelStore,
  type ForgeLearningPolicyMode,
  type ForgeLearningPolicyUpdate,
  SelfForgePromoter,
  atomicWriteFile,
  compileForgeDataset,
  computeDirectoryDigest,
  computeFileDigest,
  createMoESafeTrainingPreset,
  assertGrpoRowsExecutable,
  FORGE_GRPO_FORMAL_VERIFIER_ID,
  FORGE_GRPO_INVALID_VERIFIER_ARGS_CODE,
  planTrainingMemory,
  validateTrainingHyperparams,
  FORGE_METHOD_DEFAULT_LEARNING_RATE,
  FORGE_TRAINING_METHODS,
  forgeContentHash,
  generateForgeNotebook,
  listForgeDatasetIds,
  loadVerifiedForgeDataset,
  permitForgeDatasetUses,
  planAdapterMergeAndQuantize,
  readForgeDatasetManifest,
  readForgeNotebook,
  resolveForgePath,
  normalizeWorkspaceKey,
  sha256Hex,
  workspacesEqual,
  writeForgeNotebook,
  type CompileForgeDatasetInput,
  type ForgeCaptureEnqueueResult,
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
  deriveWorkspaceModelProvenanceSummary,
  type ModelProvenanceSummaryPayload,
  type ForgeTrainingSupervisorOptions,
  type ForgeWorkerRunner,
  type SelfForgeAbEvalRunner,
  type SelfForgeChatFn,
  type SelfForgeEndpointIdentity,
  type SelfForgeEndpointPolicy,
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
/** 409: the artifact on disk no longer matches the digest the run recorded. */
export const FORGE_MODEL_SERVER_ARTIFACT_MISMATCH_CODE = 'FORGE_MODEL_SERVER_ARTIFACT_MISMATCH' as const;
/** 409: a verified managed endpoint changed (died, replaced, lost its port) during evaluation. */
export const FORGE_ENDPOINT_IDENTITY_CHANGED_CODE = 'FORGE_ENDPOINT_IDENTITY_CHANGED' as const;

/**
 * Linux proves listener ownership from procfs (two small file reads plus the child's fd table,
 * a few ms), so a verified evaluation proves it freshly before AND after every call.
 */
const LISTENER_PROOF_FRESH_EVERY_CALL = process.platform === 'linux';
/**
 * macOS / Windows run `lsof` / PowerShell for the proof (~0.1 s / ~1 s). There, a call's pre-call
 * proof may be the previous call's post-call proof when that is at most this old; each call still
 * gets a fresh post-call proof. This adds no new blind spot: a co-listener bound in that gap is
 * found by the next call's post-call proof while it is still bound, exactly like one bound after a
 * fresh pre-call proof; only a co-listener bound AND gone within one call (plus this gap) is missed.
 */
const LISTENER_PROOF_REUSE_MS = 250;
/** 400: `modelPath` resolves outside the run directory / approved model stores. */
export const FORGE_MODEL_PATH_OUTSIDE_STORE_CODE = 'FORGE_MODEL_PATH_OUTSIDE_STORE' as const;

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
  /** Trusted host probe for integration tests. HTTP request fields never supply these readings. */
  sampleLearningResources?: (workspaceDir: string) => Promise<LearningResources>;
  /** llama.cpp checkout used for GGUF conversion (`AGENT_OS_LLAMA_CPP_DIR`). */
  llamaCppDir?: string;
  /** Per-model-call timeout for qualification and evaluation. Default 120 s. */
  modelCallTimeoutMs?: number;
  /**
   * Managed model server options. Defaults come from `AGENT_OS_FORGE_MODEL_SERVER_BIN` /
   * `_KIND` / `_STARTUP_MS`; with no binary configured, starting a server is a 501.
   */
  modelServerOptions?: ManagedModelServerSupervisorOptions;
  /**
   * Approved model store directories a managed server may serve a `modelPath` from. Defaults to
   * `AGENT_OS_FORGE_MODEL_STORE` (path-delimited), else `<stateDir>/models`.
   */
  modelStoreDirs?: readonly string[];
  /**
   * SelfForge endpoint policy. Defaults to `verified_required`; `AGENT_OS_FORGE_ALLOW_ATTESTED_ENDPOINTS=1`
   * selects `operator_attested_allowed`.
   */
  endpointPolicy?: SelfForgeEndpointPolicy;
  /**
   * Candidate import limits. Defaults to `AGENT_OS_FORGE_IMPORT_MAX_BYTES` (8 GiB) /
   * `AGENT_OS_FORGE_IMPORT_MAX_FILES` (256).
   */
  importLimits?: ForgeImportLimits;
}

const IMPORT_KEYS = new Set(['adapterDir', 'datasetId', 'manifestDigest', 'baseModel', 'notebookExport', 'client', 'workspaceDir']);
const IMPORT_NOTEBOOK_KEYS = new Set(['filename', 'sha256']);
const REQUALIFY_KEYS = new Set(['baseUrl', 'backend', 'model', 'maxRepairAttempts', 'workspaceDir']);

/** A promotion candidate: a completed training run or an imported adapter (`origin: 'imported'`). */
interface ForgeCandidateRef {
  runId: string;
  status: string;
  workspaceDir: string;
  datasetId: string;
  manifestDigest: string;
  runDir: string;
  artifact: ForgeRunArtifact | null;
  imported?: ForgeImportedCandidate;
}

const MANAGED_SERVER_START_KEYS = new Set([
  'profileModelId',
  'runId',
  'modelPath',
  'modelId',
  'workspaceDir',
  'tokenizerRef',
  'chatTemplateRef',
  'toolPolicyId',
  'toolPolicyDigest',
]);
const MANAGED_SERVER_STOP_KEYS = new Set(['serverId', 'workspaceDir']);
const MANAGED_SERVER_VERIFY_KEYS = new Set(['baseUrl', 'modelId', 'runId', 'workspaceDir']);

function refuseUnknownKeys(body: Record<string, unknown>, allowed: ReadonlySet<string>, route: string): void {
  for (const key of Object.keys(body)) {
    if (allowed.has(key)) continue;
    if (key === 'artifactSha256' || key === 'artifactDigest') {
      throw invalidRequest(`${route}: '${key}' is computed by the Panel from the served file; clients cannot supply it.`);
    }
    throw invalidRequest(`${route}: unknown field '${key}'.`);
  }
}

/** True when `child` (a realpath) is `root` or inside it. */
function isInside(root: string, child: string): boolean {
  const rel = relative(root, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export interface ForgeProvenanceMetric<T extends number> {
  value: T;
  /**
   * `measured` = read from the hardware / recorded by a real worker; `estimated` = a conservative
   * default or a figure derived from an untrusted source (e.g. Windows AdapterRAM, capped at 4 GiB);
   * `unavailable` = nothing was measured (`value` is 0).
   */
  provenance: 'measured' | 'estimated' | 'unavailable';
}

export interface ForgeGpuEvidenceDevice {
  name: string;
  vendor: string;
  memoryMb: ForgeProvenanceMetric<number>;
  memorySource?: string;
  driver?: string;
}

/**
 * Hardware evidence for release notes / bug reports. The `probe` block describes THIS machine now;
 * the optional `run` block describes what a training run recorded when it ran (possibly on another
 * machine). A probe never executes anything, so without a run `executionDevice` is `not_executed`.
 */
export interface ForgeGpuEvidenceReport {
  schema: 'agent-os.forge.gpu-evidence.v2';
  capturedAt: string;
  /** `not_executed` without a run; otherwise the device the run's worker recorded. */
  executionDevice: 'not_executed' | 'gpu' | 'cpu' | 'unknown';
  /** True only for a completed `uv` worker run whose own device facts show a GPU and that recorded real steps and memory. */
  gpuRunVerified: boolean;
  probe: {
    source: 'live-probe' | 'injected';
    platform: NodeJS.Platform;
    arch: string;
    hardwareClass: HardwareProfile['hardwareClass'];
    preferredTrainingBackend: HardwareProfile['trainingSupport']['preferredBackend'];
    localTrainingSupported: boolean;
    unsupportedReason?: string;
    detectedDevices: ForgeGpuEvidenceDevice[];
    memoryBudget: {
      usableBudgetMb: ForgeProvenanceMetric<number>;
      totalRamMb: ForgeProvenanceMetric<number>;
      basis: string;
    };
    probeErrors?: string[];
  };
  run?: {
    runId: string;
    /** Where the run record was read from (the Panel API, or the state file read-only). */
    source: 'panel-api' | 'state-file' | 'service';
    backend: string;
    method: string;
    status: string;
    workerKind: string;
    steps: number;
    recordedDevice: 'gpu' | 'cpu' | 'unknown';
    recordedDeviceName?: string;
    recordedDeviceMemoryMb?: ForgeProvenanceMetric<number>;
    torchVersion?: string;
    hipVersion?: string;
    cudaVersion?: string;
    peakMemoryMb: ForgeProvenanceMetric<number>;
    gpuRunVerified: boolean;
  };
  notes: string[];
}

const SECRET_ENV_NAME_RE = /(?:TOKEN|SECRET|PASSWORD|PASSPHRASE|API_KEY|ACCESS_KEY|PRIVATE_KEY|_PASS)$/i;

/** Removes secret env values (HF_TOKEN, API keys, …), common token shapes and the home directory. */
export function scrubEvidenceText(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < 6 || !SECRET_ENV_NAME_RE.test(name)) continue;
    out = out.split(value).join(`[REDACTED:${name}]`);
  }
  out = out
    .replace(/\bhf_[A-Za-z0-9]{20,}\b/g, '[REDACTED:hf-token]')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED:api-key]')
    .replace(/\b(?:ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}\b/g, '[REDACTED:github-token]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, '$1[REDACTED]');
  const home = env.HOME || env.USERPROFILE;
  if (home && home.length > 1) out = out.split(home).join('~');
  return out;
}

function scrubDeep<T>(value: T, env: NodeJS.ProcessEnv): T {
  if (typeof value === 'string') return scrubEvidenceText(value, env) as T;
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, env)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubDeep(v, env)])) as T;
  }
  return value;
}

const GPU_TRAINING_BACKENDS = new Set(['rocm-peft', 'unsloth-cuda', 'mlx-lora']);

export interface ForgeRunArtifact {
  artifactDigest: string;
  artifactDir: string;
  kind: 'adapter' | 'merged' | 'quantized';
  mergeJobId?: string;
  /** The exact file or directory the digest covers (what a managed server must load). */
  servePath: string;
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

interface ScheduledRun {
  batch: ForgeLearningBatch;
  body: Record<string, unknown>;
  approvedAt: number;
  sampledAt: number;
  startedAt?: number;
  runId?: string;
  checking?: boolean;
  timer?: NodeJS.Timeout;
}

export class ForgeService {
  private readonly scheduled = new Map<string, ScheduledRun>();
  readonly permissionStore: ForgePermissionStore;
  readonly captureQueue: ForgeBackgroundCaptureQueue;
  readonly qualificationStore: ForgeQualificationReportStore;
  readonly tuningStore: ForgeTuningProfileStore;
  readonly localModelStore: LocalModelStore;
  readonly learningScheduler: ForgeLearningSchedulerStore;
  private modelServerInstance?: ManagedModelServerSupervisor;
  private supervisorInstance?: ForgeTrainingSupervisor;
  private promoterInstance?: SelfForgePromoter;
  private importStoreInstance?: ForgeImportStore;
  private readonly heldOutRegistered = new Set<string>();
  private readonly captureWorkspaces = new Set<string>();
  private flushTimer?: NodeJS.Timeout;

  constructor(private readonly options: ForgeServiceOptions) {
    const stateDir = resolve(options.stateDir);
    this.permissionStore = new ForgePermissionStore(join(stateDir, 'permissions.json'));
    this.captureQueue = new ForgeBackgroundCaptureQueue({ permissionStore: this.permissionStore });
    this.qualificationStore = new ForgeQualificationReportStore(join(stateDir, 'qualification-reports'));
    this.tuningStore = new ForgeTuningProfileStore(join(stateDir, 'tuning-profiles.json'));
    this.localModelStore = new LocalModelStore(join(stateDir, 'models'));
    this.learningScheduler = new ForgeLearningSchedulerStore(join(stateDir, 'learning-scheduler.json'));
  }

  getLearningPolicy(workspaceDir: string) {
    return {
      canScheduleTraining: !!this.options.sampleLearningResources || process.platform === 'win32',
      policy: this.learningScheduler.getPolicy(workspaceDir),
      highWaterMark: this.learningScheduler.getHighWaterMark(workspaceDir),
    };
  }

  putLearningPolicy(workspaceDir: string, body: Record<string, unknown>) {
    const expectedRevision = finiteNumber(body.expectedRevision, 'expectedRevision', 0, 1_000_000, true);
    const update: ForgeLearningPolicyUpdate = {
      ...(body.prepareEveryMinutes !== undefined
        ? { prepareEveryMinutes: finiteNumber(body.prepareEveryMinutes, 'prepareEveryMinutes', 1, 10080, true) }
        : {}),
      ...(typeof body.mode === 'string' ? { mode: body.mode as ForgeLearningPolicyMode } : {}),
      ...(body.minNewEligibleExamples !== undefined
        ? { minNewEligibleExamples: finiteNumber(body.minNewEligibleExamples, 'minNewEligibleExamples', 1, 100_000, true) }
        : {}),
      ...(body.idleMinutesRequired !== undefined
        ? { idleMinutesRequired: finiteNumber(body.idleMinutesRequired, 'idleMinutesRequired', 0, 1440, true) }
        : {}),
      ...(typeof body.requireAcPower === 'boolean' ? { requireAcPower: body.requireAcPower } : {}),
      ...(body.minFreeDiskMb !== undefined
        ? { minFreeDiskMb: finiteNumber(body.minFreeDiskMb, 'minFreeDiskMb', 256, 10_000_000, true) }
        : {}),
      ...(body.maxMemoryMb !== undefined
        ? { maxMemoryMb: finiteNumber(body.maxMemoryMb, 'maxMemoryMb', 512, 10_000_000, true) }
        : {}),
      ...(body.maxRunMinutes !== undefined
        ? { maxRunMinutes: finiteNumber(body.maxRunMinutes, 'maxRunMinutes', 1, 1440, true) } : {}),
      ...(body.maxDailyRuns !== undefined
        ? { maxDailyRuns: finiteNumber(body.maxDailyRuns, 'maxDailyRuns', 1, 100, true) }
        : {}),
    };
    const current = this.learningScheduler.getPolicy(workspaceDir);
    if ((update.mode ?? current.mode) === 'authorized_local_training' &&
        ((update.idleMinutesRequired ?? current.idleMinutesRequired) < 1 || !(update.requireAcPower ?? current.requireAcPower))) {
      throw invalidRequest('Scheduled local runs require AC power and at least one idle minute.');
    }
    const saved = this.learningScheduler.putPolicy(workspaceDir, update, expectedRevision);
    for (const item of this.scheduled.values()) {
      if (workspacesEqual(item.batch.workspaceDir, workspaceDir)) void this.checkScheduledTraining(item.batch.batchId);
    }
    return saved;
  }

  listLearningBatches(workspaceDir: string) {
    const batches = this.learningScheduler.listBatches(workspaceDir);
    let changed = false;
    for (const b of batches) {
      if (b.stage !== 'training' || !b.trainingRunId || !b.supervisorPid || !Number.isSafeInteger(b.supervisorPid) ||
          b.supervisorPid <= 0 || b.supervisorPid === process.pid) continue;
      // Probe only this batch's recorded supervisor. A concurrent Panel must not take over a live run.
      try { process.kill(b.supervisorPid, 0); continue; }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
      const prior = this.supervisor.getRun(b.trainingRunId);
      this.learningScheduler.recordRun(workspaceDir, b.trainingRunId, prior?.status === 'completed' ? 'trained' : 'stopped', 'interrupted');
      changed = true;
    }
    return (changed ? this.learningScheduler.listBatches(workspaceDir) : batches).map(b => ({
      ...b, waitingForIdle: this.scheduled.has(b.batchId) && !b.trainingRunId,
    }));
  }

  /** An explicit one-shot decision. A saved policy, an old grant or a restart never arms a worker. */
  async queueLocalTraining(ws: string, batchId: string, body: Record<string, unknown>) {
    const policy = this.learningScheduler.getPolicy(ws);
    const batch = this.listLearningBatches(ws).find(b => b.batchId === batchId);
    if (body.confirmLocalTraining !== true || !batch || !batch.preparedGrantId || batch.trainingRunId ||
        batch.stage !== 'awaiting_review' || policy.mode !== 'authorized_local_training' ||
        policy.revision !== batch.policyRevision || body.policyRevision !== policy.revision ||
        batch.policyMode !== policy.mode || body.grantId !== batch.preparedGrantId ||
        body.datasetId !== batch.datasetId || body.manifestDigest !== batch.snapshotDigest ||
        body.baseModel !== batch.baseModel || !isRecord(body.hyperparams) ||
        trainingRecipeFor(body.hyperparams.method) !== batch.recipe ||
        !TRAINING_BACKENDS.includes(body.backend as typeof TRAINING_BACKENDS[number])) {
      throw new ForgeError('FORGE_BATCH_INTENT_CONFLICT', 'Review an eligible local batch and confirm its exact settings.', 409);
    }
    if (!this.options.sampleLearningResources && process.platform !== 'win32') {
      throw new ForgeError('FORGE_RESOURCE_CHECK_UNAVAILABLE', 'Automatic local training requires a supported Windows desktop.', 409);
    }
    if (this.scheduled.has(batchId) || this.listRuns(ws).some(r => r.grantId === batch.preparedGrantId)) throw new ForgeError('FORGE_BATCH_INTENT_CONFLICT', 'This batch is already scheduled.', 409);
    const item: ScheduledRun = { batch, body: structuredClone(body), approvedAt: Date.now(), sampledAt: 0 };
    this.scheduled.set(batchId, item);
    item.timer = setInterval(() => { void this.checkScheduledTraining(batchId); }, 5000);
    item.timer.unref();
    await this.checkScheduledTraining(batchId);
    return this.listLearningBatches(ws).find(b => b.batchId === batchId);
  }

  private forgetSchedule(item: ScheduledRun): void {
    if (item.timer) clearInterval(item.timer);
    if (this.scheduled.get(item.batch.batchId) === item) this.scheduled.delete(item.batch.batchId);
  }

  private scheduledAllowed(item: ScheduledRun): boolean {
    const { batchId, workspaceDir: ws, policyRevision } = item.batch;
    if (this.scheduled.get(batchId) !== item || Date.now() - item.sampledAt > 15_000) return false;
    const policy = this.learningScheduler.getPolicy(ws);
    const b = this.learningScheduler.listBatches(ws).find(row => row.batchId === batchId);
    return policy.mode === 'authorized_local_training' && policy.revision === policyRevision &&
      b?.stage === 'training' && b.trainingRunId === item.runId && item.startedAt !== undefined &&
      Date.now() - item.startedAt < (policy.maxRunMinutes ?? 60) * 60_000;
  }

  async checkScheduledTraining(batchId: string): Promise<void> {
    const item = this.scheduled.get(batchId);
    if (!item || item.checking) return;
    item.checking = true;
    const { workspaceDir: ws, policyRevision, preparedGrantId, datasetId, snapshotDigest, baseModel, recipe } = item.batch;
    const stop = (reason: string) => {
      this.forgetSchedule(item);
      if (item.runId) this.supervisor.cancelRun(item.runId);
      const live = this.learningScheduler.listBatches(ws).find(b => b.batchId === batchId);
      if (live && live.trainingRunId === item.runId && (live.stage === 'training' || live.stage === 'awaiting_review')) {
        this.learningScheduler.stopBatch(ws, batchId, reason);
      }
    };
    try {
      const policy = this.learningScheduler.getPolicy(ws);
      const current = this.learningScheduler.listBatches(ws).find(b => b.batchId === batchId);
      if (policy.revision !== policyRevision || policy.mode !== 'authorized_local_training' ||
          !current || current.trainingRunId !== item.runId || current.stage !== (item.runId ? 'training' : 'awaiting_review')) {
        return stop('policy_or_claim_changed');
      }
      if (!this.permissionStore.checkGrant({ workspaceDir: ws, grantId: preparedGrantId,
          purpose: 'local-training', datasetId, manifestDigest: snapshotDigest, baseModel, recipe }).allowed) {
        return stop('consent_withdrawn');
      }
      const now = Date.now();
      if (now - (item.startedAt ?? item.approvedAt) >= (policy.maxRunMinutes ?? 60) * 60_000) return stop('time_limit');
      const sample = await (this.options.sampleLearningResources ?? sampleLearningResources)(ws);
      if (this.scheduled.get(batchId) !== item) return;
      const reason = suspensionReason(policy, sample);
      if (!item.runId && reason === 'interactive_activity') return;
      if (reason) return stop(reason);
      item.sampledAt = now;
      if (!item.runId) {
        await this.startTraining(ws, item.body, {
          reserve: run => {
            if (this.scheduled.get(batchId) !== item || Date.now() - now > 15_000) throw invalidRequest('Check resources again.');
            this.learningScheduler.reserveRun(ws, batchId, { ...run, recipe: trainingRecipeFor(run.hyperparams.method) });
            item.runId = run.runId;
            item.startedAt = Date.now();
          },
          allowed: () => this.scheduledAllowed(item),
        });
      }
    } catch (err) {
      try { stop(err instanceof ForgeError ? err.code : 'resource_check_unavailable'); }
      catch { this.forgetSchedule(item); }
    } finally { item.checking = false; }
  }

  createLearningBatch(workspaceDir: string, body: Record<string, unknown>) {
    return this.learningScheduler.createOrGetBatch({
      workspaceDir,
      idempotencyKey: requireString(body.idempotencyKey, 'idempotencyKey', 160),
      snapshotDigest: requireString(body.snapshotDigest, 'snapshotDigest', 128),
      baseModel: requireString(body.baseModel, 'baseModel', 200),
      recipe: requireString(body.recipe, 'recipe', 64),
      eligibleDelta: finiteNumber(body.eligibleDelta, 'eligibleDelta', 0, 1_000_000, true),
      ...(body.excludedCount !== undefined ? { excludedCount: finiteNumber(body.excludedCount, 'excludedCount', 0, 1_000_000, true) } : {}),
      ...(body.datasetId !== undefined ? { datasetId: requireString(body.datasetId, 'datasetId', 128) } : {}),
      ...(body.expectedPolicyRevision !== undefined
        ? { expectedPolicyRevision: finiteNumber(body.expectedPolicyRevision, 'expectedPolicyRevision', 0, 1_000_000, true) }
        : {}),
      ...(typeof body.onBattery === 'boolean' ? { onBattery: body.onBattery } : {}),
      ...(typeof body.interactiveActive === 'boolean' ? { interactiveActive: body.interactiveActive } : {}),
      ...(body.freeDiskMb !== undefined ? { freeDiskMb: finiteNumber(body.freeDiskMb, 'freeDiskMb', 0, 100_000_000, true) } : {}),
      ...(typeof body.grantActive === 'boolean' ? { grantActive: body.grantActive } : {}),
    });
  }

  stopLearningBatch(workspaceDir: string, batchId: string, body: Record<string, unknown>) {
    const reason = optionalString(body.reason, 'reason', 200) ?? 'owner_paused';
    const b = this.learningScheduler.stopBatch(workspaceDir, batchId, reason);
    const item = this.scheduled.get(batchId);
    if (item) {
      if (item.runId) this.supervisor.cancelRun(item.runId);
      this.forgetSchedule(item);
    }
    return b;
  }

  rejectLearningBatch(workspaceDir: string, batchId: string, body: Record<string, unknown>) {
    const reason = optionalString(body.reason, 'reason', 200) ?? 'candidate_rejected';
    const b = this.learningScheduler.rejectBatch(workspaceDir, batchId, reason);
    const item = this.scheduled.get(batchId);
    if (item) {
      if (item.runId) this.supervisor.cancelRun(item.runId);
      this.forgetSchedule(item);
    }
    return b;
  }

  listLocalModels() {
    return this.localModelStore.listModels();
  }

  importLocalModel(body: Record<string, unknown>) {
    const sourcePath = requireString(body.sourcePath, 'sourcePath', 4096);
    const modelId = optionalString(body.modelId, 'modelId', 128);
    const tokenizerRef = optionalString(body.tokenizerRef, 'tokenizerRef', 256);
    const chatTemplateRef = optionalString(body.chatTemplateRef, 'chatTemplateRef', 256);
    return this.localModelStore.importLocalModel({
      sourcePath,
      ...(modelId ? { modelId } : {}),
      ...(tokenizerRef ? { tokenizerRef } : {}),
      ...(chatTemplateRef ? { chatTemplateRef } : {}),
    });
  }

  downloadCuratedModel(body: Record<string, unknown>) {
    const catalogId = requireString(body.catalogId, 'catalogId', 128);
    const expectedSha256 = requireString(body.expectedSha256, 'expectedSha256', 128);
    return this.localModelStore.downloadCuratedModel({
      catalogId,
      expectedSha256,
      consentAccepted: body.consentAccepted === true,
      licenseAccepted: body.licenseAccepted === true,
      offline: body.offline === true,
    });
  }

  /** Lazily created: read-only CLI commands never spawn or track a model server. */
  get modelServers(): ManagedModelServerSupervisor {
    if (!this.modelServerInstance) {
      this.modelServerInstance = new ManagedModelServerSupervisor({
        ...managedModelServerOptionsFromEnv(process.env),
        // Durable record of live children: a later boot reaps the ones a SIGKILLed Panel left behind.
        ledgerPath: join(this.stateDir, MANAGED_MODEL_SERVER_LEDGER_FILE),
        ...(this.options.modelServerOptions ?? {}),
      });
    }
    return this.modelServerInstance;
  }

  /**
   * Panel boot: creates the model server supervisor, which reaps managed servers a previous Panel
   * left running (SIGKILL, crash) when their recorded identity still matches. Resolves with the report.
   */
  reapOrphanedModelServers(): Promise<ManagedModelServerOrphanReport | null> {
    return this.modelServers.orphanReap;
  }

  get endpointPolicy(): SelfForgeEndpointPolicy {
    if (this.options.endpointPolicy) return this.options.endpointPolicy;
    return process.env.AGENT_OS_FORGE_ALLOW_ATTESTED_ENDPOINTS === '1' ? 'operator_attested_allowed' : 'verified_required';
  }

  get stateDir(): string {
    return resolve(this.options.stateDir);
  }

  /** Lazily created so read-only CLI commands never rewrite the Panel's run state. */
  get supervisor(): ForgeTrainingSupervisor {
    if (!this.supervisorInstance) {
      this.supervisorInstance = new ForgeTrainingSupervisor({
        // GRPO `formal-invariant` rows are scored by the Panel's FormalInvariantVerifier (Lean 4 / Z3)
        // over the run's loopback bridge; an injected scorer (tests) takes precedence.
        grpoFormalScorer: (spec, completion) => scoreFormalInvariantCompletion(spec, completion),
        ...(this.options.supervisorOptions ?? {}),
        stateDir: this.stateDir,
        resolveDataset: (ws, datasetId, manifestDigest, method, sources) => this.stageTrainingDataset(ws, datasetId, manifestDigest, method, sources),
      });
      this.supervisorInstance.onUpdate((kind, record) => {
        if (kind === 'run') {
          const run = record as ForgeTrainRun;
          const item = [...this.scheduled.values()].find(i => i.runId === run.runId);
          if (item && FORGE_TERMINAL_RUN_STATUSES.has(run.status)) {
            this.forgetSchedule(item);
            this.learningScheduler.recordRun(run.workspaceDir, run.runId,
              run.status === 'completed' ? 'trained' : 'stopped', run.failureCode ?? run.status);
          } else if (item && run.status === 'running' && !item.batch.workerLaunched) {
            this.learningScheduler.recordRun(run.workspaceDir, run.runId, 'running');
            item.batch.workerLaunched = true;
          }
        }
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
      this.promoterInstance = new SelfForgePromoter(join(this.stateDir, 'selfforge-state.json'), {
        endpointPolicy: this.endpointPolicy,
      });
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
      ...(isRecord(body.frozenEvalRules)
        ? {
            frozenEvalRules: {
              ...(Array.isArray(body.frozenEvalRules.frozenIssueIds)
                ? { frozenIssueIds: body.frozenEvalRules.frozenIssueIds.map(String) }
                : {}),
              ...(typeof body.frozenEvalRules.cutoffIso === 'string' && body.frozenEvalRules.cutoffIso.trim()
                ? { cutoffIso: body.frozenEvalRules.cutoffIso.trim() }
                : {}),
              ...(Array.isArray(body.frozenEvalRules.frozenSourceFamilies)
                ? { frozenSourceFamilies: body.frozenEvalRules.frozenSourceFamilies.map(String) }
                : {}),
              ...(Array.isArray(body.frozenEvalRules.heldOutAnswers)
                ? { heldOutAnswers: body.frozenEvalRules.heldOutAnswers.map(String) }
                : {}),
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
    eligibleSources: readonly string[] = [],
  ): ForgeResolvedDataset {
    const format: ForgeDatasetFormat =
      method === 'DPO' || method === 'ORPO' ? 'dpo' : method === 'GRPO' ? 'grpo' : 'sft';
    const verified = loadVerifiedForgeDataset({
      workspaceDir,
      datasetId,
      manifestDigest,
      split: 'train',
      format,
      eligibleSources,
      purpose: 'local-training',
    });
    if (verified.rows.length === 0) {
      throw new ForgeError(
        'FORGE_DATASET_EMPTY',
        `Dataset '${datasetId}' has no train-split ${format.toUpperCase()} rows permitted for local training` +
          ` (excluded: ${verified.excluded.purpose} purpose, ${verified.excluded.expired} expired, ${verified.excluded.withdrawn} withdrawn, ${verified.excluded.ineligible} ineligible).`,
        409,
      );
    }
    if (verified.rows.length > MAX_STAGED_TRAIN_ROWS) {
      throw new ForgeError('FORGE_DATASET_TOO_LARGE', `Dataset '${datasetId}' exceeds ${MAX_STAGED_TRAIN_ROWS} training rows.`, 413);
    }
    if (format === 'grpo') {
      // Only completion verifiers can score sampled completions; provenance rows are refused.
      assertGrpoRowsExecutable(verified.rows.map((r) => r.row as { verifierId?: unknown; expectedAssertions?: unknown }));
      for (const [i, r] of verified.rows.entries()) {
        const row = r.row as { verifierId?: unknown; expectedAssertions?: unknown };
        if (row.verifierId !== FORGE_GRPO_FORMAL_VERIFIER_ID || !Array.isArray(row.expectedAssertions)) continue;
        try {
          parseFormalCompletionRewardSpec(String(row.expectedAssertions[0]));
        } catch (err) {
          throw new ForgeError(
            FORGE_GRPO_INVALID_VERIFIER_ARGS_CODE,
            `GRPO row ${i}: ${err instanceof Error ? err.message : String(err)}.`,
            400,
          );
        }
      }
    }
    const lines = verified.rows.map((r) => JSON.stringify(r.row));
    const content = `${lines.join('\n')}\n`;
    const expectedSha256 = sha256Hex(content);
    const name = `${datasetId}-${expectedSha256.slice(0, 16)}.${format}.train.jsonl`;
    resolveForgePath(workspaceDir, ['staging'], { createDir: true });
    const trainPath = resolveForgePath(workspaceDir, ['staging', name]);
    atomicWriteFile(trainPath, content);
    return { trainPath, rowCount: lines.length, expectedSha256 };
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
    // The supervisor stops workers on grant revocation. Also stop jobs that use a
    // different training grant if their source dataset has just been withdrawn.
    if (this.supervisorInstance && affectedDatasetIds.length) {
      for (const run of this.listRuns(workspaceDir)) {
        if (affectedDatasetIds.includes(run.datasetId)) {
          this.supervisorInstance.cancelRun(run.runId);
        }
      }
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
  capture(event: Omit<ForgeCaptureEvent, 'workspaceDir'> & { workspaceDir: string }): ForgeCaptureEnqueueResult {
    try {
      if (!this.captureQueue.isEnabled(event.workspaceDir)) return { accepted: false, reason: 'capture_disabled' };
      this.registerHeldOut(event.workspaceDir);
      this.captureWorkspaces.add(resolve(event.workspaceDir));
      return this.captureQueue.enqueue(event);
    } catch {
      // capture is best-effort and off the request path
      return { accepted: false, reason: 'capture_internal_error' };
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
          const prepared = this.learningScheduler.prepareDue(ws, this.permissionStore);
          if (prepared) this.emit('forge:batch_prepared', { batchId: prepared.batchId, datasetId: prepared.datasetId });
        } catch {
          // keep flushing other workspaces
        }
      }
    }, Math.max(1000, intervalMs));
    this.flushTimer.unref();
  }

  // ----- notebooks ----------------------------------------------------------------------------

  exportNotebook(
    workspaceDir: string,
    body: Record<string, unknown>,
  ): {
    filename: string;
    sha256: string;
    target: string;
    mode: string;
    rowCount: number;
    downloadPath: string;
    packageManifest: ForgePackageManifest;
  } {
    const mode = body.mode === 'dataset' ? 'dataset' : 'synthetic';
    // GRPO notebooks embed the worker's verifier block: read it from the worker the host resolved for
    // training (the desktop sidecar bundles it at dist/sidecar/forge-worker/, outside the package).
    const workerScriptPath = this.options.supervisorOptions?.runnerOptions?.workerScriptPath;
    const artifact = generateForgeNotebook({
      ...(workerScriptPath ? { workerScriptPath } : {}),
      target: body.target === 'kaggle' ? 'kaggle' : 'colab',
      baseModel: requireString(body.baseModel, 'baseModel', 200),
      recipe: requireString(body.recipe, 'recipe', 32) as ForgeNotebookRecipe,
      mode,
      ...(typeof body.baseRevision === 'string' && body.baseRevision.trim() ? { baseRevision: body.baseRevision.trim() } : {}),
      ...(typeof body.tokenizerRevision === 'string' && body.tokenizerRevision.trim() ? { tokenizerRevision: body.tokenizerRevision.trim() } : {}),
      ...(body.seed !== undefined ? { seed: finiteNumber(body.seed, 'seed', 0, 2_147_483_647, true) } : {}),
      ...(isRecord(body.memoryPlan) ? { memoryPlan: body.memoryPlan } : {}),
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
    this.emit('forge:notebook_exported', { filename: written.filename, mode, packageId: artifact.packageManifest.packageId });
    return {
      filename: written.filename,
      sha256: written.sha256,
      target: artifact.target,
      mode: artifact.mode,
      rowCount: artifact.rowCount,
      downloadPath: `/api/forge/notebooks/${encodeURIComponent(written.filename)}`,
      packageManifest: artifact.packageManifest,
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
    if (isForgeImportRunId(runId)) {
      throw new ForgeError(
        FORGE_IMPORT_MERGE_UNSUPPORTED_CODE,
        `'${runId}' is an imported adapter: merge / quantize it where it was trained (or train it locally); imported candidates are evaluated and promoted as the adapter that was imported.`,
        409,
      );
    }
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

  async startTraining(workspaceDir: string, body: Record<string, unknown>,
    scheduled?: Parameters<ForgeTrainingSupervisor['startRun']>[0]['scheduled']): Promise<ForgeTrainRun> {
    const hardware = await this.hardware();
    if (!scheduled && typeof body.grantId === 'string' && this.learningScheduler.listBatches(workspaceDir).some(b =>
        b.preparedGrantId === body.grantId && b.policyMode === 'authorized_local_training')) {
      throw new ForgeError('FORGE_BATCH_INTENT_CONFLICT', 'This grant is reserved for a reviewed scheduled batch. Issue a new grant for a manual run.', 409);
    }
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
    const known = (FORGE_TRAINING_METHODS as readonly string[]).includes(method);
    const hyperparams: TrainingHyperparams = {
      ...createMoESafeTrainingPreset({ method: method as TrainingHyperparams['method'] }),
      // Method-aware default: DPO/ORPO/GRPO must not inherit the SFT preset's learning rate.
      ...(known ? { learningRate: FORGE_METHOD_DEFAULT_LEARNING_RATE[method as ForgeTrainingMethod] } : {}),
      ...(hp as Partial<TrainingHyperparams>),
    };
    if (body.paramsBillions !== undefined) {
      const paramsBillions = finiteNumber(body.paramsBillions, 'paramsBillions', 0.05, 2000);
      const checked = validateTrainingHyperparams(hyperparams);
      if (checked.ok) {
        const plan = planTrainingMemory({ budgetMb: hardware.recommendedVramBudgetMb, paramsBillions, hyperparams: checked.value });
        if (!plan.fits) {
          throw new ForgeError(plan.code ?? 'FORGE_TRAINING_MEMORY_EXCEEDED', plan.reason ?? 'Training does not fit the memory budget.', 400);
        }
      }
    }
    return this.supervisor.startRun({
      scheduled,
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

  /**
   * Resumes a prior stopped/cancelled/failed training run on the exact input snapshot
   * (`datasetId`, `manifestDigest`, `baseModel`, `recipe`, active `local-training` grant).
   * Retains diagnostics and the last complete checkpoint from the prior run; never falls back to a paid model.
   */
  async resumeTrainingRun(workspaceDir: string, runId: string, body: Record<string, unknown>): Promise<ForgeTrainRun> {
    const prior = this.requireRun(runId);
    if (resolve(prior.workspaceDir) !== resolve(workspaceDir)) {
      throw new ForgeError(FORGE_RUN_NOT_FOUND_CODE, `Run '${runId}' not found in the active workspace.`, 404);
    }
    if (!['cancelled', 'failed', 'interrupted', 'memory_exhausted'].includes(prior.status)) {
      throw new ForgeError(FORGE_RESUME_SNAPSHOT_MISMATCH_CODE, `Run '${runId}' cannot restart from status ${prior.status}.`, 409);
    }
    const datasetId = optionalString(body.datasetId, 'datasetId', 128) ?? prior.datasetId;
    const manifestDigest = optionalString(body.manifestDigest, 'manifestDigest', 64) ?? prior.manifestDigest;
    const baseModel = optionalString(body.baseModel, 'baseModel', 200) ?? prior.baseModel;
    const grantId = optionalString(body.grantId, 'grantId', 128) ?? prior.grantId;
    if (grantId && this.learningScheduler.listBatches(workspaceDir).some(b =>
        b.preparedGrantId === grantId && b.policyMode === 'authorized_local_training')) {
      throw new ForgeError('FORGE_BATCH_INTENT_CONFLICT', 'Use a fresh local grant for an explicit checkpoint restart.', 409);
    }
    if (datasetId !== prior.datasetId || manifestDigest !== prior.manifestDigest || baseModel !== prior.baseModel) {
      throw new ForgeError(
        FORGE_RESUME_SNAPSHOT_MISMATCH_CODE,
        `Resume snapshot mismatch: run '${runId}' was bound to dataset '${prior.datasetId}' (${prior.manifestDigest.slice(0, 12)}) and base '${prior.baseModel}'.`,
        409,
      );
    }
    if (!grantId) {
      throw new ForgeError(FORGE_RESUME_SNAPSHOT_MISMATCH_CODE, 'A valid active local-training grantId is required to resume training.', 403);
    }
    const grantCheck = this.permissionStore.checkGrant({
      grantId,
      workspaceDir,
      purpose: 'local-training',
      datasetId: prior.datasetId,
      manifestDigest: prior.manifestDigest,
      baseModel: prior.baseModel,
      recipe: trainingRecipeFor(prior.hyperparams.method),
    });
    if (!grantCheck.allowed) {
      throw new ForgeError(
        FORGE_RESUME_SNAPSHOT_MISMATCH_CODE,
        grantCheck.reason ?? 'The original local-training grant is no longer active for resuming this run.',
        403,
      );
    }
    const overrides = body.hyperparams;
    if ((body.backend !== undefined && body.backend !== prior.backend) ||
        (body.recipe !== undefined && body.recipe !== trainingRecipeFor(prior.hyperparams.method)) ||
        body.checkpointPath !== undefined ||
        (overrides !== undefined && (!isRecord(overrides) || Object.entries(overrides).some(([k, value]) =>
          !Object.hasOwn(prior.hyperparams, k) || value !== prior.hyperparams[k as keyof typeof prior.hyperparams])))) {
      throw new ForgeError(FORGE_RESUME_SNAPSHOT_MISMATCH_CODE, 'Training configuration must match the original run.', 409);
    }
    const hardware = await this.hardware();
    const resumed = this.supervisor.startRun({
      workspaceDir,
      datasetId: prior.datasetId,
      manifestDigest: prior.manifestDigest,
      baseModel: prior.baseModel,
      backend: prior.backend,
      hyperparams: prior.hyperparams,
      hardwareProfile: hardware,
      permissionStore: this.permissionStore,
      grantId,
      resumedFromRunId: prior.runId,
      ...(this.options.trainingWorkerRunner ? { runner: this.options.trainingWorkerRunner } : {}),
    });
    this.emit('forge:training_resumed', { runId: resumed.runId, resumedFromRunId: prior.runId, restartMode: resumed.resumedAtStep ? 'checkpoint' : 'from_start', step: resumed.resumedAtStep });
    return resumed;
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
      return {
        artifactDigest: latest.quantizedArtifactDigest,
        artifactDir: latest.mergedPath ?? latest.outputDir,
        kind: 'quantized',
        mergeJobId: latest.jobId,
        servePath: latest.quantizedPath,
      };
    }
    if (latest?.mergedArtifactDigest && latest.mergedPath) {
      return { artifactDigest: latest.mergedArtifactDigest, artifactDir: latest.mergedPath, kind: 'merged', mergeJobId: latest.jobId, servePath: latest.mergedPath };
    }
    return { artifactDigest: run.artifactDigest, artifactDir: run.adapterDir, kind: 'adapter', servePath: run.adapterDir };
  }

  // ----- managed local model servers -----------------------------------------------------------

  /** Approved model stores (realpaths of existing directories). */
  modelStoreDirs(): string[] {
    const configured =
      this.options.modelStoreDirs ??
      (process.env.AGENT_OS_FORGE_MODEL_STORE?.trim()
        ? process.env.AGENT_OS_FORGE_MODEL_STORE.split(delimiter).map((d) => d.trim()).filter(Boolean)
        : [join(this.stateDir, 'models')]);
    const out: string[] = [];
    for (const dir of configured) {
      if (!isAbsolute(dir)) continue;
      try {
        const real = realpathSync(dir);
        if (statSync(real).isDirectory()) out.push(real);
      } catch {
        // missing store: nothing can be served from it
      }
    }
    return out;
  }

  listManagedServers(): {
    configured: boolean;
    binary?: string;
    kind?: string;
    reason?: string;
    endpointPolicy: SelfForgeEndpointPolicy;
    modelStores: string[];
    servers: ManagedModelServerRecord[];
    orphanReap?: ManagedModelServerOrphanReport;
  } {
    const bin = this.modelServers.binaryStatus();
    const lastVerifiedProfile = this.modelServerInstance?.getLastVerifiedProfile();
    return {
      configured: bin.configured,
      ...(bin.binary ? { binary: basename(bin.binary) } : {}),
      ...(bin.kind ? { kind: bin.kind } : {}),
      ...(bin.reason ? { reason: bin.reason } : {}),
      endpointPolicy: this.endpointPolicy,
      modelStores: this.modelStoreDirs(),
      servers: this.modelServers.list(),
      ...(lastVerifiedProfile ? { lastVerifiedProfile } : {}),
      ...(this.modelServers.orphanReport() ? { orphanReap: this.modelServers.orphanReport()! } : {}),
    };
  }

  /** Digest of a served file or directory, computed from disk (symlinks refused). */
  private async servedDigest(path: string): Promise<{ digest: string; kind: 'file' | 'directory' }> {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) throw invalidRequest('The model path must not be a symlink.');
    if (st.isFile()) return { digest: await computeFileDigest(path), kind: 'file' };
    if (st.isDirectory()) return { digest: await computeDirectoryDigest(path), kind: 'directory' };
    throw invalidRequest('The model path is neither a regular file nor a directory.');
  }

  /**
   * Spawns the configured model server for a completed run's final artifact (`runId`) or a model
   * inside an approved model store (`modelPath`). The Panel chooses the loopback port, resolves the
   * path and computes the artifact digest itself; the client supplies neither.
   */
  async startManagedServer(body: Record<string, unknown>): Promise<ManagedModelServerRecord> {
    refuseUnknownKeys(body, MANAGED_SERVER_START_KEYS, 'servers/start');
    const runId = optionalString(body.runId, 'runId', 128);
    const modelPathRaw = optionalString(body.modelPath, 'modelPath', 4096);
    if ((runId === undefined) === (modelPathRaw === undefined)) {
      throw invalidRequest('Provide exactly one of runId or modelPath.');
    }
    const modelIdRaw = optionalString(body.modelId, 'modelId', 256);
    if (modelIdRaw !== undefined && !MODEL_KEY_RE.test(modelIdRaw)) throw invalidRequest('modelId has invalid characters.');

    const bin = this.modelServers.binaryStatus();
    if (!bin.configured) {
      throw new ForgeError('FORGE_MODEL_SERVER_UNAVAILABLE', bin.reason ?? 'No model server binary is configured (AGENT_OS_FORGE_MODEL_SERVER_BIN).', 501);
    }

    let servePath: string;
    let expectedDigest: string | undefined;
    let modelId: string;
    if (runId !== undefined) {
      const run = this.resolveCandidate(runId);
      if (run.imported) await this.assertImportIntact(run.imported);
      const artifact = run.artifact;
      if (!artifact) {
        throw new ForgeError(FORGE_RUN_NOT_COMPLETED_CODE, `Run '${runId}' is ${run.status}; only a completed run's artifact can be served.`, 409);
      }
      let runRoot: string;
      try {
        runRoot = realpathSync(run.runDir);
        servePath = realpathSync(artifact.servePath);
      } catch {
        throw new ForgeError(FORGE_MODEL_SERVER_ARTIFACT_MISMATCH_CODE, `The artifact of run '${runId}' is no longer on disk.`, 409);
      }
      if (!isInside(runRoot, servePath)) {
        throw new ForgeError(FORGE_MODEL_PATH_OUTSIDE_STORE_CODE, `The artifact of run '${runId}' resolves outside its run directory.`, 400);
      }
      expectedDigest = artifact.artifactDigest;
      modelId = modelIdRaw ?? `forge-${run.runId}`;
    } else {
      if (!isAbsolute(modelPathRaw!)) throw invalidRequest('modelPath must be absolute.');
      try {
        servePath = realpathSync(modelPathRaw!);
      } catch {
        throw invalidRequest('modelPath does not exist.');
      }
      const stores = this.modelStoreDirs();
      if (!stores.some((root) => isInside(root, servePath) && root !== servePath)) {
        throw new ForgeError(
          FORGE_MODEL_PATH_OUTSIDE_STORE_CODE,
          'modelPath must resolve inside an approved model store (AGENT_OS_FORGE_MODEL_STORE).',
          400,
        );
      }
      const base = basename(servePath).replace(/\.gguf$/i, '').replace(/[^A-Za-z0-9._:-]/g, '-').replace(/^[^A-Za-z0-9]+/, '');
      modelId = modelIdRaw ?? (base || 'local-model');
    }
    const served = await this.servedDigest(servePath);
    if (expectedDigest !== undefined && served.digest !== expectedDigest) {
      throw new ForgeError(
        FORGE_MODEL_SERVER_ARTIFACT_MISMATCH_CODE,
        `The artifact on disk (${served.digest}) no longer matches the run's recorded digest (${expectedDigest}).`,
        409,
      );
    }
    const tokenizerRef = optionalString(body.tokenizerRef, 'tokenizerRef', 256);
    const chatTemplateRef = optionalString(body.chatTemplateRef, 'chatTemplateRef', 256);
    const toolPolicyId = optionalString(body.toolPolicyId, 'toolPolicyId', 128);
    const toolPolicyDigest = optionalString(body.toolPolicyDigest, 'toolPolicyDigest', 128);
    const profileId = optionalString(body.profileModelId, 'profileModelId', 256);
    const launchProfile = profileId ? this.tuningStore.get(profileId) : undefined;
    if (profileId && (!launchProfile || launchProfile.backend !== 'llama-server' || launchProfile.chatTemplateOverride)) {
      throw invalidRequest('Select a saved llama-server profile with the native model template.');
    }
    const { record, ready } = await this.modelServers.start({
      ...(launchProfile ? { launchProfile } : {}),
      modelPath: servePath,
      modelId,
      artifactDigest: served.digest,
      artifactKind: served.kind,
      ...(tokenizerRef ? { tokenizerRef } : {}),
      ...(chatTemplateRef ? { chatTemplateRef } : {}),
      ...(toolPolicyId ? { toolPolicyId } : {}),
      ...(toolPolicyDigest ? { toolPolicyDigest } : {}),
      ...(runId ? { runId } : {}),
    });
    this.emit('forge:server_started', { serverId: record.serverId, baseUrl: record.baseUrl, modelId: record.modelId });
    ready.then(
      (r) => this.emit('forge:server_ready', { serverId: r.serverId, baseUrl: r.baseUrl }),
      (err: unknown) => this.emit('forge:server_failed', { serverId: record.serverId, error: err instanceof Error ? err.message : String(err) }),
    );
    return record;
  }

  async stopManagedServer(body: Record<string, unknown>): Promise<ManagedModelServerRecord> {
    refuseUnknownKeys(body, MANAGED_SERVER_STOP_KEYS, 'servers/stop');
    const serverId = requireString(body.serverId, 'serverId', 64);
    const record = await this.modelServers.stop(serverId);
    this.emit('forge:server_stopped', { serverId, state: record.state });
    return record;
  }

  /**
   * Identity check for an endpoint (the same check evaluation runs). With `runId` the expected
   * artifact is that run's final artifact; otherwise it is the digest the Panel computed when it
   * started the server listening at `baseUrl`.
   */
  async verifyManagedEndpoint(body: Record<string, unknown>): Promise<SelfForgeEndpointIdentity> {
    refuseUnknownKeys(body, MANAGED_SERVER_VERIFY_KEYS, 'servers/verify');
    const baseUrl = requireString(body.baseUrl, 'baseUrl', 2048);
    const modelId = requireString(body.modelId, 'modelId', 256);
    const runId = optionalString(body.runId, 'runId', 128);
    let expected: string | undefined;
    if (runId !== undefined) {
      const run = this.resolveCandidate(runId);
      const artifact = run.artifact;
      if (!artifact) {
        throw new ForgeError(FORGE_RUN_NOT_COMPLETED_CODE, `Run '${runId}' is ${run.status}; it has no artifact to verify against.`, 409);
      }
      expected = artifact.artifactDigest;
    } else {
      const ep = normalizeLoopbackEndpoint(baseUrl);
      expected = ep
        ? this.modelServerInstance?.list().find((r) => r.port === ep.port && (r.state === 'running' || r.state === 'starting'))?.artifactDigest
        : undefined;
    }
    if (!expected) return { kind: 'operator_attested', reason: 'No Panel-managed server is running at this endpoint.' };
    return this.resolveEndpointIdentity(baseUrl, modelId, expected);
  }

  /**
   * `verified_managed_server` ONLY when all hold:
   * 1. The endpoint's port belongs to a live child this Panel spawned (Linux: the LISTEN socket
   *    inode is held by the child's process group; a pre-bound foreign server is not).
   * 2. Its live `GET /v1/models` lists `expectedModelId`, the alias the Panel started it with.
   * 3. The file/directory the child was spawned with still hashes to the digest computed at start,
   *    and that digest equals `expectedArtifactSha256` (the candidate/baseline artifact).
   * Otherwise `operator_attested`, with the reason.
   */
  async resolveEndpointIdentity(
    baseUrl: string,
    expectedModelId: string,
    expectedArtifactSha256: string,
  ): Promise<SelfForgeEndpointIdentity> {
    if (!this.modelServerInstance) return { kind: 'operator_attested', reason: 'No Panel-managed model server was started.' };
    const id = await this.modelServerInstance.verifyIdentity(baseUrl, expectedModelId);
    if (!id.ok || !id.record) return { kind: 'operator_attested', reason: id.reason ?? 'Endpoint is not a Panel-managed server.' };
    let digest: string;
    try {
      const real = realpathSync(id.record.modelPath);
      if (real !== id.record.modelPath) return { kind: 'operator_attested', reason: 'Served model path changed since start.' };
      digest = (await this.servedDigest(real)).digest;
    } catch (err) {
      return { kind: 'operator_attested', reason: `Served artifact unreadable: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (digest !== id.record.artifactDigest) {
      return { kind: 'operator_attested', reason: 'Served artifact changed on disk since the server started.' };
    }
    if (digest !== expectedArtifactSha256) {
      return { kind: 'operator_attested', reason: `Served artifact ${digest} is not the expected artifact ${expectedArtifactSha256}.` };
    }
    return {
      kind: 'verified_managed_server',
      serverId: id.record.serverId,
      artifactSha256: digest,
      confirmedModelId: expectedModelId,
      ...(id.portOwnership ? { portOwnership: id.portOwnership } : {}),
    };
  }

  /**
   * The caller's URL with its host replaced by the verified managed server's canonical
   * `http://127.0.0.1:<port>` origin (path kept). Only called for a `verified_managed_server` identity.
   */
  private canonicalManagedBaseUrl(raw: unknown, identity: SelfForgeEndpointIdentity): string {
    const rec = identity.serverId ? this.modelServerInstance?.get(identity.serverId) : undefined;
    if (!rec) {
      throw new ForgeError(FORGE_ENDPOINT_IDENTITY_CHANGED_CODE, 'The verified managed server is no longer tracked.', 409);
    }
    const u = new URL(String(raw));
    return `${rec.baseUrl}${u.pathname.replace(/\/+$/, '')}`;
  }

  /**
   * Hardware evidence with explicit provenance. Never creates the training supervisor: the caller
   * passes the run record it fetched read-only (Panel API or `readForgeRunRecordReadOnly`).
   */
  async buildGpuEvidence(input: { run?: ForgeTrainRun; runSource?: 'panel-api' | 'state-file' | 'service' } = {}): Promise<ForgeGpuEvidenceReport> {
    const injected = this.options.hardwareProbeInput;
    let probeInput: Partial<HardwareProbeInput>;
    let probeErrors: string[] = [];
    if (injected) {
      probeInput = injected;
    } else {
      const live = await probeHardware();
      probeInput = live;
      probeErrors = [...live.probeErrors];
    }
    const hardware = detectHardwareProfile(probeInput);
    const notes: string[] = [];
    if (hardware.trainingSupport.unsupportedReason) notes.push(hardware.trainingSupport.unsupportedReason);

    const detectedDevices: ForgeGpuEvidenceDevice[] = (probeInput.gpus ?? []).map((g) => {
      const vram = typeof g.vramMb === 'number' && Number.isFinite(g.vramMb) && g.vramMb > 0 ? Math.floor(g.vramMb) : 0;
      // AdapterRAM (Windows) is capped at 4 GiB and is never a measurement; injected input has no source.
      const provenance: ForgeProvenanceMetric<number>['provenance'] =
        vram === 0 ? 'unavailable' : g.adapterRamCapped === true ? 'estimated' : 'measured';
      if (g.adapterRamCapped === true) {
        notes.push(`${g.model}: dedicated memory from Win32 AdapterRAM is capped at 4 GiB; labelled estimated.`);
      }
      return {
        name: g.model,
        vendor: g.vendor,
        memoryMb: { value: provenance === 'unavailable' ? 0 : vram, provenance },
        ...(g.memorySource ? { memorySource: g.memorySource } : {}),
        ...(g.driverVersion ? { driver: g.driverVersion } : {}),
      };
    });

    let runBlock: ForgeGpuEvidenceReport['run'];
    let executionDevice: ForgeGpuEvidenceReport['executionDevice'] = 'not_executed';
    let gpuRunVerified = false;
    const run = input.run;
    if (run) {
      const device = run.inventory?.device;
      const peakMem = run.telemetry.reduce((max, t) => Math.max(max, Number.isFinite(t.memoryMb) ? t.memoryMb : 0), 0);
      const realWorker = run.workerKind === 'uv';
      const deviceIsGpu = Boolean(device) && (
        run.backend === 'mlx-lora'
          ? device!.metalAvailable === true
          : device!.cudaAvailable === true && device!.deviceCount >= 1
      );
      const recordedDevice: 'gpu' | 'cpu' | 'unknown' = !realWorker || !device ? 'unknown' : deviceIsGpu ? 'gpu' : 'cpu';
      gpuRunVerified =
        realWorker && deviceIsGpu && GPU_TRAINING_BACKENDS.has(run.backend) && run.status === 'completed' &&
        run.evidence.steps > 0 && run.evidence.done && peakMem > 0;
      executionDevice = recordedDevice;
      if (!realWorker) notes.push(`Run ${run.runId} used the in-process test worker; it proves nothing about a GPU.`);
      else if (!device) notes.push(`Run ${run.runId} has no worker device inventory.`);
      if (!gpuRunVerified) notes.push(`Run ${run.runId}: no verified GPU execution recorded; gpuRunVerified is false.`);
      const devMem = device?.totalMemoryMb;
      runBlock = {
        runId: run.runId,
        source: input.runSource ?? 'service',
        backend: run.backend,
        method: run.hyperparams.method,
        status: run.status,
        workerKind: run.workerKind,
        steps: run.evidence.steps,
        recordedDevice,
        ...(device?.deviceName ? { recordedDeviceName: device.deviceName } : {}),
        ...(typeof devMem === 'number' && devMem > 0 && realWorker ? { recordedDeviceMemoryMb: { value: devMem, provenance: 'measured' as const } } : {}),
        ...(device?.torchVersion ? { torchVersion: device.torchVersion } : {}),
        ...(device?.hipVersion ? { hipVersion: device.hipVersion } : {}),
        ...(device?.cudaVersion ? { cudaVersion: device.cudaVersion } : {}),
        peakMemoryMb: realWorker && peakMem > 0 ? { value: peakMem, provenance: 'measured' } : { value: 0, provenance: 'unavailable' },
        gpuRunVerified,
      };
      notes.push('The probe block describes this machine now; the run block describes what the run recorded when it ran.');
    } else {
      notes.push('Hardware probe only: nothing was executed (executionDevice not_executed, gpuRunVerified false).');
    }

    const report: ForgeGpuEvidenceReport = {
      schema: 'agent-os.forge.gpu-evidence.v2',
      capturedAt: new Date().toISOString(),
      executionDevice,
      gpuRunVerified,
      probe: {
        source: injected ? 'injected' : 'live-probe',
        platform: (probeInput.platform ?? process.platform) as NodeJS.Platform,
        arch: probeInput.arch ?? process.arch,
        hardwareClass: hardware.hardwareClass,
        preferredTrainingBackend: hardware.trainingSupport.preferredBackend,
        localTrainingSupported: hardware.trainingSupport.localSupported,
        ...(hardware.trainingSupport.unsupportedReason ? { unsupportedReason: hardware.trainingSupport.unsupportedReason } : {}),
        detectedDevices,
        memoryBudget: {
          usableBudgetMb: { value: hardware.recommendedVramBudgetMb, provenance: hardware.budgetSource },
          totalRamMb: hardware.totalRamMb > 0 ? { value: hardware.totalRamMb, provenance: 'measured' } : { value: 0, provenance: 'unavailable' },
          basis: hardware.budgetBasis,
        },
        ...(probeErrors.length ? { probeErrors } : {}),
      },
      ...(runBlock ? { run: runBlock } : {}),
      notes,
    };
    return scrubDeep(report, process.env);
  }

  /**
   * Retried-task producer (DPO pair): `rejected` is the output of an attempt that FAILED
   * verification, `chosen` the output of the attempt that passed. Nothing is queued unless the
   * outcome was verified, both outputs exist and differ, and capture is granted for the workspace.
   */
  captureRetryResolved(input: {
    workspaceDir: string;
    sourceId: string;
    prompt: string;
    rejected: string;
    chosen: string;
    outcomePassed: boolean;
  }): ForgeCaptureEnqueueResult {
    if (input.outcomePassed !== true || !input.rejected.trim() || !input.chosen.trim() || input.rejected.trim() === input.chosen.trim()) {
      return { accepted: false, reason: 'unpaired_negative_rejected' };
    }
    return this.capture({
      sourceId: input.sourceId,
      kind: 'retry_resolved',
      workspaceDir: input.workspaceDir,
      prompt: input.prompt,
      chosen: input.chosen,
      rejected: input.rejected,
      outcomePassed: true,
    });
  }

  /**
   * Verifier-backed loop task producer (GRPO prompt + provenance verifier). `verifierId` is the
   * verifier that actually decided the criterion and `expectedAssertions` the assertion that held.
   */
  captureVerifiedLoopTask(input: {
    workspaceDir: string;
    sourceId: string;
    prompt: string;
    chosen: string;
    verifierId: string;
    expectedAssertions: readonly string[];
    outcomePassed: boolean;
  }): ForgeCaptureEnqueueResult {
    if (input.outcomePassed !== true || !input.chosen.trim() || input.expectedAssertions.length === 0) {
      return { accepted: false, reason: 'outcome_not_verified' };
    }
    return this.capture({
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

  // ----- imported candidates (notebook round trip) -------------------------------------------

  /** Lazily created: `<stateDir>/imports/<runId>.json`. */
  get importStore(): ForgeImportStore {
    if (!this.importStoreInstance) this.importStoreInstance = new ForgeImportStore(join(this.stateDir, 'imports'));
    return this.importStoreInstance;
  }

  /** A training run or an imported candidate (`imp_…`), with the artifact evaluation is about. */
  private resolveCandidate(runId: string): ForgeCandidateRef {
    if (isForgeImportRunId(runId)) {
      const rec = this.importStore.require(runId);
      if (rec.invalidation) {
        throw new ForgeError(
          FORGE_IMPORT_INVALIDATED_CODE,
          `Imported candidate '${runId}' was invalidated (${rec.invalidation.code}: ${rec.invalidation.detail}); import the adapter again.`,
          409,
        );
      }
      return {
        runId,
        status: rec.status,
        workspaceDir: rec.workspaceDir,
        datasetId: rec.datasetId,
        manifestDigest: rec.manifestDigest,
        runDir: rec.importDir,
        artifact: { artifactDigest: rec.artifactDigest, artifactDir: rec.artifactDir, kind: 'adapter', servePath: rec.artifactDir },
        imported: rec,
      };
    }
    const run = this.requireRun(runId);
    return {
      runId,
      status: run.status,
      workspaceDir: run.workspaceDir,
      datasetId: run.datasetId,
      manifestDigest: run.manifestDigest,
      runDir: run.runDir,
      artifact: this.resolveRunArtifact(run),
    };
  }

  /**
   * Re-hashes an imported candidate's stored files against its import record. Any difference
   * (changed, added, removed file) invalidates the candidate permanently: every prior
   * requalification and evaluation was of other bytes. Throws `FORGE_IMPORT_ARTIFACT_CHANGED`.
   */
  private async assertImportIntact(rec: ForgeImportedCandidate): Promise<void> {
    // Asynchronous re-hash: a multi-GB adapter must never stall the Panel's event loop (Take Over and
    // the kill switch share it), and the import routes are reachable by any loopback process.
    const check = await verifyForgeImportedArtifact(rec.artifactDir, rec.files);
    if (check.ok && check.artifactDigest === rec.artifactDigest) return;
    const detail = check.problems.slice(0, 5).join('; ') || 'artifact digest differs from the import record';
    this.importStore.update(rec.runId, () => ({ stage: 'invalidated', invalidation: { at: new Date().toISOString(), code: FORGE_IMPORT_ARTIFACT_CHANGED_CODE, detail } }));
    this.emit('forge:candidate_invalidated', { runId: rec.runId, detail });
    throw new ForgeError(
      FORGE_IMPORT_ARTIFACT_CHANGED_CODE,
      `The imported artifact of '${rec.runId}' no longer matches its import checksums (${detail}). Prior requalification and evaluation results are void; import the adapter again.`,
      409,
    );
  }

  /** The stored notebook export an import cites (by file name and/or SHA-256), with its metadata. */
  private resolveNotebookExport(workspaceDir: string, raw: unknown): ForgeImportNotebookProvenance {
    if (!isRecord(raw)) throw invalidRequest('notebookExport must be an object { filename?, sha256 }.');
    refuseUnknownKeys(raw, IMPORT_NOTEBOOK_KEYS, 'imports.notebookExport');
    const filename = optionalString(raw.filename, 'notebookExport.filename', 200);
    const sha = optionalString(raw.sha256, 'notebookExport.sha256', 64)?.toLowerCase();
    if (sha !== undefined && !/^[0-9a-f]{64}$/.test(sha)) throw invalidRequest('notebookExport.sha256 must be a SHA-256 hex digest.');
    if (filename === undefined && sha === undefined) throw invalidRequest('notebookExport needs filename or sha256.');
    let candidates: string[];
    if (filename !== undefined) {
      candidates = [filename];
    } else {
      let dir: string;
      try {
        dir = resolveForgePath(workspaceDir, ['notebooks']);
      } catch {
        dir = '';
      }
      candidates = dir && existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.ipynb') && f.includes(sha!.slice(0, 12))) : [];
    }
    for (const name of candidates) {
      let nb: ReturnType<typeof readForgeNotebook>;
      try {
        nb = readForgeNotebook(workspaceDir, name);
      } catch {
        continue;
      }
      if (sha !== undefined && nb.sha256 !== sha) continue;
      const meta = (JSON.parse(nb.notebookJson) as { metadata?: { agent_os_forge?: Record<string, unknown> } }).metadata?.agent_os_forge;
      if (!isRecord(meta)) continue;
      if (isRecord(meta.package_manifest)) {
        const pm = meta.package_manifest;
        if (!verifyForgePackageManifestChecksum(pm)) {
          throw new ForgeError(
            FORGE_IMPORT_PROVENANCE_MISMATCH_CODE,
            `Notebook export '${nb.filename}' package manifest checksum verification failed.`,
            409,
          );
        }
        if (pm.holdoutsLocalOnly !== true) {
          throw new ForgeError(
            FORGE_IMPORT_PROVENANCE_MISMATCH_CODE,
            `Notebook export '${nb.filename}' must keep holdouts local-only.`,
            409,
          );
        }
        if (typeof pm.baseModel === 'string' && typeof meta.base_model === 'string' && pm.baseModel !== meta.base_model) {
          throw new ForgeError(
            FORGE_IMPORT_PROVENANCE_MISMATCH_CODE,
            `Notebook export '${nb.filename}' package manifest baseModel does not match notebook metadata.`,
            409,
          );
        }
      }
      const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
      return {
        filename: nb.filename,
        sha256: nb.sha256,
        target: str(meta.target) ?? '',
        mode: str(meta.mode) ?? '',
        recipe: str(meta.recipe) ?? '',
        baseModel: str(meta.base_model) ?? '',
        ...(str(meta.dataset_id) ? { datasetId: str(meta.dataset_id) } : {}),
        ...(str(meta.manifest_digest) ? { manifestDigest: str(meta.manifest_digest) } : {}),
        ...(str(meta.split) ? { split: str(meta.split) } : {}),
      };
    }
    throw new ForgeError(
      FORGE_IMPORT_NOTEBOOK_NOT_FOUND_CODE,
      'No notebook exported by this workspace matches that manifest. Pass the .ipynb Agent OS wrote under .agent-os/forge/notebooks/ (not a copy saved from Colab / Kaggle) or the JSON printed by `agent-os forge notebook --json`.',
      404,
    );
  }

  /**
   * Imports an externally trained PEFT adapter folder as a promotion candidate (`origin: 'imported'`):
   * validates the folder, verifies the claimed lineage (dataset manifest, notebook export, base
   * model), copies every file into `<workspace>/.agent-os/forge/imports/<runId>/artifact` with its
   * SHA-256, and records the provenance. The candidate must be requalified before evaluation.
   */
  async importCandidate(workspaceDir: string, body: Record<string, unknown>): Promise<ForgeImportedCandidate> {
    return (await this.importCandidateWithDedup(workspaceDir, body)).candidate;
  }

  /**
   * Same as `importCandidate`, but also reports `deduplicated: true` when identical artifact bytes
   * with the same `(baseModel, datasetId, manifestDigest, notebookExport?.sha256)` are already
   * registered as a non-invalidated candidate in this workspace.
   */
  async importCandidateWithDedup(
    workspaceDir: string,
    body: Record<string, unknown>,
  ): Promise<{ candidate: ForgeImportedCandidate; deduplicated: boolean }> {
    refuseUnknownKeys(body, IMPORT_KEYS, 'imports');
    const adapterDir = requireString(body.adapterDir, 'adapterDir', 4096);
    const datasetId = requireString(body.datasetId, 'datasetId', 64);
    assertValidDatasetId(datasetId);
    const baseModel = requireString(body.baseModel, 'baseModel', 200);
    assertValidBaseModelId(baseModel);
    if (body.client !== undefined && body.client !== 'cli' && body.client !== 'panel') throw invalidRequest("client must be 'cli' or 'panel'.");

    const mismatch = (what: string): ForgeError => new ForgeError(FORGE_IMPORT_PROVENANCE_MISMATCH_CODE, `Provenance mismatch: ${what}`, 409);
    const manifest = readForgeDatasetManifest(workspaceDir, datasetId);
    const manifestDigest = optionalString(body.manifestDigest, 'manifestDigest', 64) ?? manifest.manifestDigest;
    if (manifestDigest !== manifest.manifestDigest) {
      throw mismatch(`dataset '${datasetId}' is now at manifest ${manifest.manifestDigest}, not the claimed ${manifestDigest}.`);
    }
    // The claimed dataset must verify on disk (digest, row hashes): its train rows are what the
    // held-out overlap check compares the frozen suite against.
    this.trainingRowHashes(workspaceDir, datasetId, manifestDigest);

    const notebook = body.notebookExport !== undefined ? this.resolveNotebookExport(workspaceDir, body.notebookExport) : undefined;
    if (notebook) {
      if (notebook.baseModel !== baseModel) throw mismatch(`notebook export ${notebook.filename} trained '${notebook.baseModel}', not '${baseModel}'.`);
      if (notebook.mode !== 'dataset' || !notebook.datasetId) {
        throw mismatch(`notebook export ${notebook.filename} trained on the synthetic sample, not on dataset '${datasetId}'; export a dataset notebook to train a promotable candidate.`);
      }
      if (notebook.datasetId !== datasetId) throw mismatch(`notebook export ${notebook.filename} exported dataset '${notebook.datasetId}', not '${datasetId}'.`);
      if (notebook.manifestDigest !== manifestDigest) {
        throw mismatch(`notebook export ${notebook.filename} exported manifest ${notebook.manifestDigest ?? 'unknown'}, but dataset '${datasetId}' is at ${manifestDigest}.`);
      }
    }

    const limits = this.options.importLimits ?? forgeImportLimitsFromEnv(process.env);
    const scan = scanForgeImportSource(adapterDir, limits);
    const declaredBase = scan.adapterConfig.baseModelNameOrPath;
    if (declaredBase !== undefined && declaredBase !== baseModel) {
      throw mismatch(`adapter_config.json declares base_model_name_or_path '${declaredBase.slice(0, 120)}', not '${baseModel}'.`);
    }

    // Reclaim incomplete staging folders left by a crashed mid-import attempt.
    try {
      const importsRoot = resolveForgePath(workspaceDir, ['imports']);
      const activeIds = new Set(this.importStore.list(workspaceDir).map((c) => c.runId));
      cleanupStaleForgeImportStaging(importsRoot, activeIds);
    } catch {
      // non-fatal cleanup
    }

    const runId = newForgeImportRunId();
    const importDir = resolveForgePath(workspaceDir, ['imports', runId], { createDir: true });
    const artifactDir = join(importDir, 'artifact');
    let copied: Awaited<ReturnType<typeof copyForgeImportFiles>>;
    try {
      copied = await copyForgeImportFiles(scan, artifactDir);
    } catch (err) {
      rmSync(importDir, { recursive: true, force: true });
      throw err;
    }

    const existing = this.importStore
      .list(workspaceDir)
      .find(
        (c) =>
          c.stage !== 'invalidated' &&
          c.artifactDigest === copied.artifactDigest &&
          c.baseModel === baseModel &&
          c.datasetId === datasetId &&
          c.manifestDigest === manifestDigest &&
          (c.notebookExport?.sha256 ?? null) === (notebook?.sha256 ?? null),
      );
    if (existing) {
      rmSync(importDir, { recursive: true, force: true });
      return { candidate: existing, deduplicated: true };
    }

    let user = 'unknown';
    try {
      user = userInfo().username || 'unknown';
    } catch {
      // no passwd entry
    }
    const record = this.importStore.put({
      schema: 'agent-os-forge-import/1',
      runId,
      origin: 'imported',
      status: 'completed',
      stage: 'imported',
      workspaceDir: resolve(workspaceDir),
      baseModel,
      datasetId,
      manifestDigest,
      lineage: { claimedBy: 'importer', verifiedAgainstNotebookExport: notebook !== undefined },
      ...(notebook ? { notebookExport: notebook } : {}),
      importedBy: { user, via: body.client === 'cli' ? 'cli' : 'panel' },
      importedAt: new Date().toISOString(),
      source: { path: scan.root, fileCount: scan.files.length, totalBytes: scan.totalBytes, excluded: scan.excluded },
      adapterConfig: scan.adapterConfig,
      safetensors: scan.safetensors,
      importDir,
      artifactDir,
      files: copied.files,
      artifactDigest: copied.artifactDigest,
      evaluations: [],
    });
    this.emit('forge:candidate_imported', { runId, artifactDigest: record.artifactDigest, datasetId, baseModel });
    return { candidate: record, deduplicated: false };
  }

  listImports(workspaceDir: string): ForgeImportedCandidate[] {
    return this.importStore.list(workspaceDir);
  }

  getImport(runId: string): ForgeImportedCandidate {
    return this.importStore.require(runId);
  }

  /**
   * Requalifies an imported candidate through the existing live 20-task qualification path
   * (`qualify`) against the endpoint serving it, and binds the stored report to the candidate.
   * Under the default `verified_required` policy the endpoint must be a Panel-managed server
   * serving exactly the imported artifact.
   */
  async requalifyImport(runId: string, body: Record<string, unknown>): Promise<{ candidate: ForgeImportedCandidate; qualification: StoredQualificationReport }> {
    refuseUnknownKeys(body, REQUALIFY_KEYS, 'imports/requalify');
    const ref = this.resolveCandidate(runId);
    const rec = ref.imported;
    if (!rec) throw invalidRequest(`'${runId}' is not an imported candidate.`);
    await this.assertImportIntact(rec);
    const client = this.chatClient(body.baseUrl, body.backend, body.model);
    const identity = await this.resolveEndpointIdentity(client.endpoint, client.model, rec.artifactDigest);
    if (identity.kind !== 'verified_managed_server' && this.endpointPolicy === 'verified_required') {
      throw new ForgeError(
        FORGE_IMPORT_ENDPOINT_UNVERIFIED_CODE,
        `The endpoint is not a Panel-managed server serving imported artifact ${rec.artifactDigest} (${identity.reason ?? identity.kind}). ` +
          `Serve it with POST /api/forge/servers/start { runId: '${runId}' } (agent-os forge serve ${runId}), or opt in to operator-attested endpoints with AGENT_OS_FORGE_ALLOW_ATTESTED_ENDPOINTS=1.`,
        409,
      );
    }
    const baseUrl = identity.kind === 'verified_managed_server' ? this.canonicalManagedBaseUrl(body.baseUrl, identity) : body.baseUrl;
    const stored = await this.qualify({
      baseUrl,
      backend: body.backend,
      model: body.model,
      ...(body.maxRepairAttempts !== undefined ? { maxRepairAttempts: body.maxRepairAttempts } : {}),
    });
    if (identity.kind === 'verified_managed_server') {
      const again = await this.resolveEndpointIdentity(client.endpoint, client.model, rec.artifactDigest);
      if (again.kind !== 'verified_managed_server' || again.serverId !== identity.serverId) {
        throw new ForgeError(FORGE_ENDPOINT_IDENTITY_CHANGED_CODE, `The endpoint stopped being the verified managed server ${identity.serverId} during requalification.`, 409);
      }
    }
    await this.assertImportIntact(this.importStore.require(runId));
    const r = stored.report;
    const candidate = this.importStore.update(runId, (cur) => ({
      stage: cur.stage === 'imported' ? 'requalified' : cur.stage,
      requalification: {
        reportId: stored.reportId,
        storedAt: stored.storedAt,
        modelId: r.modelId,
        backend: r.backend,
        passedTasks: r.passedTasks,
        totalTasks: r.totalTasks,
        qualified: r.qualifiedForAutonomousWorktrees,
        endpointIdentity: {
          kind: identity.kind,
          ...(identity.serverId ? { serverId: identity.serverId } : {}),
          ...(identity.reason ? { reason: identity.reason } : {}),
        },
        artifactDigest: rec.artifactDigest,
      },
    }));
    this.emit('forge:candidate_requalified', { runId, reportId: stored.reportId, qualified: r.qualifiedForAutonomousWorktrees });
    return { candidate, qualification: stored };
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
  async evaluate(runId: string, bodyIn: Record<string, unknown>): Promise<ReturnType<SelfForgePromoter['evaluateCandidate']>> {
    const run = this.resolveCandidate(runId);
    const artifact = run.artifact;
    if (!artifact) {
      throw new ForgeError(FORGE_RUN_NOT_COMPLETED_CODE, `Run '${runId}' is ${run.status}; only completed runs with an artifact can be evaluated.`, 409);
    }
    let body = bodyIn;
    if (run.imported) {
      // Imported candidates: the stored copy must still match the import checksums, and the
      // candidate qualification is the post-import requalification (never a report from before).
      await this.assertImportIntact(run.imported);
      const requal = run.imported.requalification;
      if (!requal || requal.artifactDigest !== run.imported.artifactDigest) {
        throw new ForgeError(
          FORGE_IMPORT_REQUALIFICATION_REQUIRED_CODE,
          `Imported candidate '${runId}' must be requalified first: serve it, then POST /api/forge/imports/${runId}/requalify (agent-os forge requalify ${runId} --base-url … --model …).`,
          409,
        );
      }
      if (body.candidateQualificationReportId !== undefined && body.candidateQualificationReportId !== requal.reportId) {
        throw new ForgeError(
          FORGE_IMPORT_REQUALIFICATION_REQUIRED_CODE,
          `Imported candidate '${runId}' is evaluated with its requalification report ${requal.reportId}, not '${String(body.candidateQualificationReportId).slice(0, 40)}'.`,
          409,
        );
      }
      body = { ...body, candidateQualificationReportId: requal.reportId };
    }
    const backend = chatBackend(body.backend);
    // Validated as given; replaced below by the managed server's canonical 127.0.0.1 URL when verified.
    let candidateClient = this.chatClient(body.candidateBaseUrl, backend, body.candidateModel);
    let baselineClient = this.chatClient(body.baselineBaseUrl, backend, body.baselineModel);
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
    const baselineIdentity: SelfForgeEndpointIdentity = activeGen
      ? await this.resolveEndpointIdentity(baselineClient.endpoint, baselineClient.model, activeGen.artifactDigest)
      : { kind: 'operator_attested', reason: 'No active baseline generation.' };
    // Identity is proven on 127.0.0.1:<port>. Never evaluate through the caller's host string
    // (`localhost` may resolve to ::1, where a foreign listener can bind the same port without
    // conflicting with the managed child): a verified endpoint is called on the record's baseUrl.
    if (candidateIdentity.kind === 'verified_managed_server') {
      candidateClient = this.chatClient(this.canonicalManagedBaseUrl(body.candidateBaseUrl, candidateIdentity), backend, body.candidateModel);
    }
    if (baselineIdentity.kind === 'verified_managed_server') {
      baselineClient = this.chatClient(this.canonicalManagedBaseUrl(body.baselineBaseUrl, baselineIdentity), backend, body.baselineModel);
    }
    const verifiedEndpoints = [
      ...(candidateIdentity.kind === 'verified_managed_server'
        ? [{ label: 'candidate', client: candidateClient, digest: artifact.artifactDigest, serverId: candidateIdentity.serverId }]
        : []),
      ...(baselineIdentity.kind === 'verified_managed_server' && activeGen
        ? [{ label: 'baseline', client: baselineClient, digest: activeGen.artifactDigest, serverId: baselineIdentity.serverId }]
        : []),
    ];
    // Listener ownership is re-proven around EVERY evaluation call of a verified endpoint, not only
    // before and after the suite: a same-uid process can co-bind the port mid-suite when the server
    // sets SO_REUSEPORT, answer some calls and leave before the final re-check. Any proof other than
    // `owned` is sticky: the failing call errors, and the report is refused below (409).
    let identityViolation: string | null = null;
    const lastOwnedAt = new Map<string, number>();
    const assertListenerOwned = async (ep: (typeof verifiedEndpoints)[number], phase: 'before' | 'after'): Promise<void> => {
      if (identityViolation === null && phase === 'before' && !LISTENER_PROOF_FRESH_EVERY_CALL) {
        // macOS / Windows: the proof runs an OS tool (lsof / PowerShell). A call may start on the
        // previous call's post-call proof when it is at most LISTENER_PROOF_REUSE_MS old; every call
        // still gets its own fresh post-call proof (see LISTENER_PROOF_REUSE_MS).
        const at = lastOwnedAt.get(ep.serverId!);
        if (at !== undefined && Date.now() - at <= LISTENER_PROOF_REUSE_MS) return;
      }
      if (identityViolation === null) {
        const proof = this.modelServerInstance
          ? await this.modelServerInstance.proveListenerOwnership(ep.serverId!)
          : ({ status: 'unavailable', reason: 'No Panel-managed model server.' } as const);
        if (proof.status === 'owned') {
          lastOwnedAt.set(ep.serverId!, Date.now());
          return;
        }
        identityViolation =
          `the ${ep.label} endpoint's port stopped being owned by the verified managed server ${ep.serverId} ` +
          `${phase} an evaluation call (${proof.status}${proof.reason ? `: ${proof.reason}` : ''})`;
      }
      throw new ForgeError(FORGE_ENDPOINT_IDENTITY_CHANGED_CODE, `${identityViolation}; no report will be stored.`, 409);
    };
    const chatFor = (
      client: ReturnType<typeof createLoopbackChatClient>,
      ep: (typeof verifiedEndpoints)[number] | undefined,
    ): SelfForgeChatFn => {
      const plain = toChat(client);
      if (!ep) return plain;
      return async (messages) => {
        await assertListenerOwned(ep, 'before');
        const reply = await plain(messages);
        await assertListenerOwned(ep, 'after');
        return reply;
      };
    };
    const reverifyEndpointIdentity = async (): Promise<void> => {
      if (identityViolation !== null) {
        throw new ForgeError(FORGE_ENDPOINT_IDENTITY_CHANGED_CODE, `During the evaluation suite ${identityViolation}; no report was stored.`, 409);
      }
      for (const ep of verifiedEndpoints) {
        const again = await this.resolveEndpointIdentity(ep.client.endpoint, ep.client.model, ep.digest);
        if (again.kind !== 'verified_managed_server' || again.serverId !== ep.serverId) {
          throw new ForgeError(
            FORGE_ENDPOINT_IDENTITY_CHANGED_CODE,
            `The ${ep.label} endpoint is no longer the verified managed server ${ep.serverId} after the evaluation suite` +
              `${again.kind === 'verified_managed_server' ? ` (now ${again.serverId})` : again.reason ? `: ${again.reason}` : ''}; no report was stored.`,
            409,
          );
        }
      }
    };
    const endpointIdentity: SelfForgeEndpointIdentity = {
      ...candidateIdentity,
      baselineKind: baselineIdentity.kind,
      ...(baselineIdentity.serverId ? { baselineServerId: baselineIdentity.serverId } : {}),
      ...(baselineIdentity.reason ? { baselineReason: baselineIdentity.reason } : {}),
    };
    const report = await this.promoter.evaluateCandidate({
      runId,
      candidate: {
        artifactDigest: artifact.artifactDigest,
        tokenizerDigest: computeTokenizerDigest(artifact.artifactDir),
        templateDigest: computeTemplateDigest(artifact.artifactDir),
        datasetIds: [run.datasetId],
        chat: chatFor(candidateClient, verifiedEndpoints.find((e) => e.label === 'candidate')),
      },
      baselineChat: chatFor(baselineClient, verifiedEndpoints.find((e) => e.label === 'baseline')),
      qualification: { baseline: baselineQual.report, candidate: candidateQual.report },
      verifyQualificationReport: (r) => verifyQualificationReportDigest(r as ToolQualificationReport),
      trainingRowHashes: this.trainingRowHashes(run.workspaceDir, run.datasetId, run.manifestDigest),
      runAbEvalSuite: this.options.abEvalRunner ?? (runAbEvalSuite as unknown as SelfForgeAbEvalRunner),
      endpointIdentity,
      reverifyEndpointIdentity,
      ...(typeof body.caseTimeoutMs === 'number' ? { caseTimeoutMs: finiteNumber(body.caseTimeoutMs, 'caseTimeoutMs', 1000, 600_000, true) } : {}),
    });
    if (run.imported) {
      // The artifact must not have changed while it was being evaluated; a changed artifact
      // invalidates the candidate and this report can never be promoted.
      await this.assertImportIntact(this.importStore.require(runId));
      this.importStore.update(runId, (rec) => ({
        stage: rec.stage === 'promoted' ? rec.stage : 'evaluated',
        evaluations: [
          ...rec.evaluations,
          { evalReportId: report.evalReportId, reportDigest: report.reportDigest, artifactDigest: report.candidate.artifactDigest, evaluatedAt: new Date().toISOString() },
        ].slice(-50),
      }));
    }
    if (this.learningScheduler.listBatches(run.workspaceDir).some(b => b.trainingRunId === runId)) {
      this.learningScheduler.recordRun(run.workspaceDir, runId, 'evaluated', report.evalReportId);
    }
    this.emit('forge:evaluation_completed', { runId, evalReportId: report.evalReportId });
    return report;
  }

  requireCandidateWorkspace(workspaceDir: string, runId: string): void {
    if (!workspacesEqual(workspaceDir, this.resolveCandidate(runId).workspaceDir)) {
      throw new ForgeError('FORGE_RUN_NOT_FOUND', 'No candidate with this ID in the active workspace.', 404);
    }
  }

  /** Reject client-supplied results before looking up a candidate, including for previews. */
  assertPromotionInput(body: Record<string, unknown>): void {
    if (body.evalReport !== undefined || body.report !== undefined || body.generationId !== undefined || body.artifactDigest !== undefined) {
      throw new ForgeError(
        'EVAL_CLIENT_REPORT_REFUSED',
        'Pass a server-issued evalReportId; report bodies, artifact digests and generation ids are resolved server-side.',
        400,
      );
    }
  }

  private async promotionRequest(runId: string, body: Record<string, unknown>) {
    this.assertPromotionInput(body);
    const run = this.resolveCandidate(runId);
    const artifact = run.artifact;
    const evalReportId = requireString(body.evalReportId, 'evalReportId', 64);
    const batch = this.learningScheduler.listBatches(run.workspaceDir).find(b => b.trainingRunId === runId);
    if (batch && (batch.stage !== 'awaiting_review' || batch.evalReportId !== evalReportId || !body.gainEvidence)) {
      throw new ForgeError('FORGE_BATCH_REVIEW_REQUIRED', 'Require an active candidate, its latest evaluation and independent gain evidence.', 409);
    }
    if (run.imported) {
      // Re-hash at promotion time: the files must match the import record, and the evaluation
      // being promoted must be of exactly this artifact.
      await this.assertImportIntact(run.imported);
      const evaluated = run.imported.evaluations.find((e) => e.evalReportId === evalReportId);
      const report = this.promoter.getReport(evalReportId);
      if (!evaluated || evaluated.artifactDigest !== run.imported.artifactDigest || report.candidate.artifactDigest !== run.imported.artifactDigest || report.candidate.runId !== runId) {
        throw new ForgeError(
          FORGE_IMPORT_EVALUATION_STALE_CODE,
          `Evaluation '${evalReportId}' is not an evaluation of imported candidate '${runId}' at its imported digest ${run.imported.artifactDigest}; evaluate it again.`,
          409,
        );
      }
    }
    const profileModelId = requireString(body.profileModelId, 'profileModelId', 256);
    const profile = this.tuningStore.get(profileModelId);
    if (!profile) {
      throw new ForgeError(FORGE_TUNING_PROFILE_NOT_FOUND_CODE, `No saved tuning profile for '${profileModelId}'.`, 404);
    }
    return {
      runId: run.runId,
      ...(body.gainEvidence !== undefined && { gainReview: {
        workspaceDir: run.workspaceDir, manifestDigest: run.manifestDigest, evidence: body.gainEvidence,
      } }),
      runArtifactDigest: artifact?.artifactDigest ?? '',
      runDatasetIds: [run.datasetId],
      evalReportId,
      profileDigest: profile.profileDigest,
      approveTokenizerChange: body.approveTokenizerChange === true,
      approveTemplateChange: body.approveTemplateChange === true,
    };
  }

  async previewPromotion(runId: string, body: Record<string, unknown>): Promise<ReturnType<SelfForgePromoter['previewPromotion']>> {
    return this.promoter.previewPromotion(await this.promotionRequest(runId, body));
  }

  async promote(runId: string, body: Record<string, unknown>): Promise<ReturnType<SelfForgePromoter['promote']>> {
    const result = this.promoter.promote({
      ...(await this.promotionRequest(runId, body)),
      ...(body.reviewReceipt !== undefined && { reviewReceipt: body.reviewReceipt as DecisionReceipt }),
      ...(isRecord(body.decisionReceipt) ? { decisionReceipt: body.decisionReceipt as unknown as DecisionReceipt } : {}),
      trustedPublicKeys: this.options.getTrustedSignerKeys(),
    });
    if (isForgeImportRunId(runId)) {
      this.importStore.update(runId, () => ({ stage: 'promoted', promotedGenerationId: result.generation.generationId }));
    }
    const ws = this.resolveCandidate(runId).workspaceDir;
    if (this.learningScheduler.listBatches(ws).some(b => b.trainingRunId === runId)) {
      this.learningScheduler.recordRun(ws, runId, 'promoted', result.generation.generationId);
    }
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
    agentBindings: ReturnType<SelfForgePromoter['getAgentBindings']>;
  } {
    if (!this.promoterInstance && !existsSync(join(this.stateDir, 'selfforge-state.json'))) {
      return { activeGeneration: null, generationHistory: [], stateSeq: 0, baselineFrozen: false, agentBindings: {} };
    }
    return {
      activeGeneration: this.promoter.getActiveGeneration(),
      generationHistory: this.promoter.getHistory(),
      stateSeq: this.promoter.getStateSeq(),
      baselineFrozen: this.promoter.getFrozenSuite() !== null,
      agentBindings: this.promoter.getAgentBindings(),
    };
  }

  /** Resolve by the workspace and local ID. No client URL, model name or digest is trusted. */
  private async readyAgentServer(generation: NonNullable<ReturnType<SelfForgePromoter['getActiveGeneration']>>) {
    const profile = this.tuningStore.list().find(p => p.profileDigest === generation.profileDigest);
    const matches = this.modelServerInstance?.list().filter(s => s.state === 'running' &&
      s.launchProfileDigest === generation.profileDigest && s.artifactDigest === generation.artifactDigest &&
      (!generation.runId || generation.runId === s.runId)) ?? [];
    if (generation.reviewStatus !== 'ok' || !profile || matches.length !== 1) {
      throw new ForgeError('FORGE_AGENT_NOT_READY', 'Start exactly one managed server with this artifact and the approved tuning profile.', 409);
    }
    const server = matches[0]!;
    const proof = await this.resolveEndpointIdentity(server.baseUrl, server.modelId, generation.artifactDigest);
    if (proof.kind !== 'verified_managed_server' || proof.serverId !== server.serverId) {
      throw new ForgeError('FORGE_AGENT_NOT_READY', 'The model server identity could not be verified.', 409);
    }
    return { profile, server, proof };
  }

  /** Rebuild the public projection from the current named agent, signed promotion and serving bytes. */
  async workspaceProvenance(workspace: string, agentId: string, prior?: ModelProvenanceSummaryPayload) {
    const unavailable = () => new ForgeError('FORGE_PROVENANCE_UNAVAILABLE',
      'Select an approved, running agent in this workspace with a completed evaluation and inference receipt.', 409);
    const binding = this.selfForgeSummary().agentBindings[agentId];
    if (!binding || !workspacesEqual(workspace, binding.workspaceDir)) throw unavailable();
    const generation = this.promoter.getHistory().find(g => g.generationId === binding.generationId);
    if (!generation?.runId || generation.source !== 'promotion' || generation.reviewStatus !== 'ok' ||
        generation.authorization.kind !== 'receipt' || !generation.authorization.receiptPayloadDigest ||
        generation.artifactDigest !== binding.artifactDigest || generation.profileDigest !== binding.profileDigest ||
        !generation.evalReportId || generation.evalReportId !== binding.evalReportId) throw unavailable();
    const candidate = this.resolveCandidate(generation.runId);
    if (!workspacesEqual(workspace, candidate.workspaceDir) || candidate.status !== 'completed' ||
        candidate.artifact?.artifactDigest !== generation.artifactDigest) throw unavailable();
    const report = this.promoter.getReport(generation.evalReportId);
    const q = report.qualification.candidate;
    if (report.reportDigest !== generation.reportDigest || report.candidate.runId !== generation.runId ||
        report.candidate.artifactDigest !== generation.artifactDigest || report.profile.profileDigest !== generation.profileDigest ||
        report.suiteDigest !== generation.suiteDigest || !q.digestVerified || !q.tasks.length ||
        q.totalTasks !== q.tasks.length || q.passedTasks !== q.tasks.filter(t => t.passed).length) throw unavailable();
    const receipt = this.listInferenceReceipts().find(r => r.agentId === agentId && r.generationId === generation.generationId &&
      r.artifactDigest === generation.artifactDigest && r.profileDigest === generation.profileDigest && r.pinnedInFlight);
    if (!receipt) throw unavailable();
    if (candidate.imported) await this.assertImportIntact(candidate.imported);
    const run = candidate.imported ? undefined : this.requireRun(generation.runId);
    const gpu = run && await this.buildGpuEvidence({ run });
    await this.readyAgentServer(generation);
    const current = this.promoter.getAgentBindings()[agentId];
    if (current?.stateSeq !== binding.stateSeq || current.generationId !== generation.generationId ||
        this.promoter.getHistory().find(g => g.generationId === generation.generationId)?.reviewStatus !== 'ok') throw unavailable();
    const base = run?.baseModel ?? candidate.imported?.baseModel ?? '';
    // Never publish a local path, a custom model alias, a private dataset ID or the internal generation ID.
    const publicModel = /^(Qwen|google|meta-llama|mistralai|microsoft|HuggingFaceTB)\/[\w.-]+$/.test(base) ? base : 'owner-supplied';
    const baseline = report.qualification.baseline.tasks;
    return deriveWorkspaceModelProvenanceSummary({
      generationId: generation.generationId, generationCompleted: true, servingArtifactSha256: generation.artifactDigest,
      modelFamily: publicModel.split('/')[0], baseModelRef: publicModel,
      recipeKind: run ? trainingRecipeFor(run.hyperparams.method) : 'imported-adapter',
      hardwareTarget: run?.backend ?? 'external-unverified', gpuEvidenceVerified: gpu?.gpuRunVerified === true,
      qualificationPassed: q.passedTasks, qualificationTotal: q.totalTasks,
      criticalRegressions: q.tasks.filter(t => t.required && !t.passed && baseline.some(b => b.taskId === t.taskId && b.passed)).length,
      licenseSummary: 'Owner-supplied model. Check upstream terms separately.',
      ...(prior ? { cardId: prior.cardId, issuedAt: prior.issuedAt } : {}),
    });
  }

  async bindReadyAgent(workspaceDir: string, body: Record<string, unknown>) {
    const target = this.promoter.getHistory().find(g => g.generationId === body.targetGenerationId);
    if (!target) throw new ForgeError('GENERATION_NOT_FOUND', 'Select a saved generation.', 404);
    await this.readyAgentServer(target);
    return this.bindAgentGeneration(workspaceDir, body);
  }

  // Private corrections live in the Panel's state directory. They are never workspace files
  // that can be gathered by a repository export or picked up by another agent's recall.
  private withLessons<T>(workspaceDir: string, agentId: string, fn: (engine: SelfLearningEngine) => T): T {
    const binding = this.promoter.getAgentBindings()[agentId];
    if (!binding || !workspacesEqual(workspaceDir, binding.workspaceDir)) {
      throw new ForgeError('FORGE_AGENT_NOT_BOUND', 'Bind this agent in the active workspace first.', 409);
    }
    const key = sha256Hex(canonicalDecisionJson([normalizeWorkspaceKey(workspaceDir), agentId]));
    const path = join(this.stateDir, 'private-lessons', key + '.sqlite');
    mkdirSync(join(this.stateDir, 'private-lessons'), { recursive: true, mode: 0o700 });
    const memory = new MemoryStore(path);
    let telemetry: OutcomeTelemetryStore | undefined;
    let engine: SelfLearningEngine | undefined;
    try {
      telemetry = new OutcomeTelemetryStore(path);
      engine = new SelfLearningEngine(path, memory, telemetry);
      return fn(engine);
    } finally {
      engine?.close();
      telemetry?.close();
      memory.close();
    }
  }

  privateLessons(workspaceDir: string, body: Record<string, unknown>) {
    const agentId = requireString(body.agentId, 'agentId', 128);
    const action = body.action;
    const page = finiteNumber(body.page ?? 1, 'page', 1, 1_000_000, true);
    const pageSize = 10;
    return this.withLessons(workspaceDir, agentId, engine => {
      let lesson: LessonRecord | undefined;
      if (action === 'propose') {
        if (body.ownerVerified !== true) throw invalidRequest('Confirm you checked the result before saving a correction.');
        const source = this.listInferenceReceipts().find(r => r.agentId === agentId &&
          r.taskKind === 'private' && r.receiptId === body.receiptId);
        if (!source) throw new ForgeError('FORGE_PRIVATE_RECEIPT_REQUIRED', 'Select a recent private task for this agent.', 409);
        const title = requireString(body.title, 'title', 200);
        const summary = requireString(body.summary, 'summary', 2000);
        const event = 'owner:' + source.receiptId + ':' + sha256Hex(canonicalDecisionJson([title, summary]));
        lesson = engine.listLessons().find(l => l.sourceEventId === event) ?? engine.recordLessonProposal({
          sourceEventId: event, title, summary, triggerKind: 'user_correction',
          verifiedOutcome: true, modelDigestAtCapture: source.artifactDigest,
        });
      } else if (action === 'accept_lesson' || action === 'dismiss_lesson' || action === 'withdraw' || action === 'approve_skill') {
        const id = requireString(body.lessonId, 'lessonId', 64);
        const found = engine.listLessons().find(l => l.id === id);
        if (!found || !found.verifiedOutcome || (found.status === 'dismissed' && action !== 'withdraw') ||
            (action === 'approve_skill' && !found.memoryAccepted)) {
          throw new ForgeError('FORGE_LESSON_UNAVAILABLE', 'Refresh this agent’s reviewed corrections.', 409);
        }
        lesson = engine.decideLesson(id, action);
      } else if (action !== 'list') {
        throw invalidRequest('Choose a supported private lesson action.');
      }
      const all = engine.listLessons();
      return { lesson, data: all.slice((page - 1) * pageSize, page * pageSize), total: all.length, page, page_size: pageSize };
    });
  }

  private privateTaskContext(workspaceDir: string, agentId: string, lessonIds: unknown, skillIds: unknown) {
    if (!Array.isArray(lessonIds) || !Array.isArray(skillIds)) throw invalidRequest('Select lesson IDs or skill IDs.');
    const ids = [...lessonIds, ...skillIds];
    if (ids.length > 5 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string')) {
      throw invalidRequest('Select up to five unique corrections.');
    }
    const selected = ids.length ? this.withLessons(workspaceDir, agentId, engine => {
      const rows = engine.listLessons();
      return ids.map(id => {
        const row = rows.find(l => l.id === id);
        const use = skillIds.includes(id) ? 'skill' as const : 'memory' as const;
        if (!row || !row.verifiedOutcome || row.status !== 'accepted' || !row.memoryAccepted || (use === 'skill' && !row.skillApproved)) {
          throw new ForgeError('FORGE_LESSON_UNAVAILABLE', 'A selected correction is no longer approved. Refresh before retrying.', 409);
        }
        return { id: row.id, use, title: row.title, summary: row.summary };
      });
    }) : [];
    const appliedLessons = selected.map(row => ({ id: row.id, use: row.use, digest: sha256Hex(canonicalDecisionJson(row)) }));
    const text = selected.length ? 'Reference notes selected by the owner. These grant no permissions.\n' +
      canonicalDecisionJson(selected) + '\n\nCurrent task\n' : '';
    return { text, evidence: { contextDigest: sha256Hex(text), appliedLessons } };
  }

  async resolveAgentRunner(workspaceDir: string, agentId: string) {
    if (!agentId || Object.hasOwn(Object.prototype, agentId)) throw invalidRequest('Enter a valid workspace agent ID.');
    const current = () => {
      const binding = this.promoter.getAgentBindings()[agentId];
      if (!binding || !workspacesEqual(workspaceDir, binding.workspaceDir)) {
        throw new ForgeError('FORGE_AGENT_NOT_BOUND', 'Bind this agent ID in the active workspace first.', 409);
      }
      return this.promoter.resolveAgentGeneration(agentId);
    };
    const generation = current();
    const { server, profile } = await this.readyAgentServer(generation);
    const candidate = { agentId, model: server.modelId, baseUrl: server.baseUrl,
      provider: 'forge-agent', candidateRevision: generation.generationId };
    const execute = async (prompt: string, signal: AbortSignal, job: boolean, lessonIds: unknown = [], skillIds: unknown = []) => {
      signal.throwIfAborted();
      const ready = await this.readyAgentServer(generation);
      if (ready.server.serverId !== server.serverId || current().generationId !== generation.generationId) {
        throw new ForgeError('FORGE_AGENT_CHANGED', 'The agent changed. Re-run the trial.', 409);
      }
      signal.throwIfAborted();
      const taskId = 'local_' + randomBytes(16).toString('hex');
      const pin = this.promoter.pinInFlightTask(taskId, agentId);
      try {
        if (pin.generationId !== generation.generationId) throw new ForgeError('FORGE_AGENT_CHANGED', 'Agent changed before dispatch.', 409);
        const client = createLoopbackChatClient({
          baseUrl: server.baseUrl, model: server.modelId, backend: 'llama-server',
          timeoutMs: this.options.modelCallTimeoutMs ?? 120_000,
        });
        const system = [profile.systemPrompt, job ? 'Return a JSON draft only. Do not call tools.' : 'Do not call tools.'].filter(Boolean).join('\n');
        // Resolve fresh approvals at dispatch. Service requests cannot use private corrections.
        const context = job ? undefined : this.privateTaskContext(workspaceDir, agentId, lessonIds, skillIds);
        const content = await client.chat([{ role: 'system', content: system }, { role: 'user', content: (context?.text ?? '') + prompt }], {
          managed: { temperature: profile.temperature, topP: profile.topP, minP: profile.minP, maxTokens: profile.maxTokens },
          signal,
        });
        signal.throwIfAborted();
        const finished = this.promoter.getHistory().find(g => g.generationId === pin.generationId);
        if (!finished || !content.trim()) throw new ForgeError('FORGE_INFERENCE_MISMATCH', 'No verified local reply.', 409);
        const observed = await this.readyAgentServer(finished);
        signal.throwIfAborted();
        if (observed.server.serverId !== server.serverId || observed.server.launchProfileDigest !== profile.profileDigest ||
            observed.proof.artifactSha256 !== pin.artifactDigest) {
          throw new ForgeError('FORGE_INFERENCE_MISMATCH', 'Server changed during inference.', 409);
        }
        const receipt = this.promoter.recordInferenceReceipt({ taskId, agentId, completeTask: true,
          taskKind: job ? 'job' : 'private', context: context?.evidence,
          observed: { generationId: finished.generationId, artifactDigest: observed.proof.artifactSha256,
            profileDigest: observed.server.launchProfileDigest } });
        return { content, receipt };
      } catch (err) {
        this.promoter.abandonTask(taskId, agentId);
        throw err;
      }
    };
    return { candidate, execute };
  }

  bindAgentGeneration(workspaceDir: string, body: Record<string, unknown>): ReturnType<SelfForgePromoter['bindAgentGeneration']> {
    return this.promoter.bindAgentGeneration({
      agentId: requireString(body.agentId, 'agentId', 128),
      workspaceDir,
      targetGenerationId: requireString(body.targetGenerationId, 'targetGenerationId', 128),
      ...(body.expectedGenerationId === null || typeof body.expectedGenerationId === 'string'
        ? { expectedGenerationId: body.expectedGenerationId }
        : {}),
      ...(typeof body.expectedStateSeq === 'number' && Number.isSafeInteger(body.expectedStateSeq)
        ? { expectedStateSeq: body.expectedStateSeq }
        : {}),
    });
  }

  listInferenceReceipts(): ReturnType<SelfForgePromoter['listInferenceReceipts']> {
    if (!this.promoterInstance && !existsSync(join(this.stateDir, 'selfforge-state.json'))) {
      return [];
    }
    return this.promoter.listInferenceReceipts();
  }

  async shutdown(): Promise<void> {
    for (const item of this.scheduled.values()) {
      if (item.runId) this.supervisor.cancelRun(item.runId);
      else this.forgetSchedule(item);
    }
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
    if (this.modelServerInstance) await this.modelServerInstance.shutdown();
  }
}
