// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 (WP-C) — Controlled Project → Forge Training Dataset Pipeline
 * & Local Specialist Training Governance (`@agent-os/forge`).
 *
 * Implements:
 * - Default OFF: zero capture, compilation, export, or training during ordinary Project work.
 * - Five strictly separate revocable owner grants (`project:dataset_curate`, `project:dataset_export`,
 *   `project:local_train`, `project:provider_output_reuse`, `project:model_activate`); Boss agents
 *   can NEVER self-approve any grant, and ordinary memory access grants zero Forge authority.
 * - Strict automatic exclusion of frontier cloud provider outputs (Claude, Codex/OpenAI, Gemini/Neon,
 *   Meta Muse, xAI/Grok, etc.) and unknown/restricted rights with explicit per-row exclusion reasons.
 * - Redaction of secrets & hidden chain-of-thought BEFORE preview, hashing, or export.
 * - Frozen leak-free splits grouped by `(source_family, task_id, commit_sha, project_id)` across
 *   SFT JSONL, DPO preference pairs, and GRPO verifier tasks + cross-split digest overlap refusal.
 * - Idempotent portable private archive export (atomic write; Hosted never claims local laptop creds
 *   or runs silent cloud training).
 * - Controlled local specialist training with runtime hardware detection, zero silent cloud GPU
 *   fallback, overseer specialist review linkage, evaluation + Security Lab gate enforcement,
 *   explicit activation, 1-click rollback, and rights-withdrawal descendant quarantine.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { ForgeError } from './forge-errors.js';
import { forgeRedactText } from './forge-redaction.js';
import {
  FORGE_GRANT_REVOKED_CODE,
  FORGE_INVALID_GRANT_CODE,
  FORGE_PERMISSION_DENIED_CODE,
  FORGE_SPLIT_LEAKAGE_CODE,
  type ForgeDatasetSplit,
} from './permissions-and-lineage.js';

export type ProjectForgeGrantPurpose =
  | 'project:dataset_curate'
  | 'project:dataset_export'
  | 'project:local_train'
  | 'project:provider_output_reuse'
  | 'project:model_activate';

export const PROJECT_FORGE_GRANT_PURPOSES: readonly ProjectForgeGrantPurpose[] = [
  'project:dataset_curate',
  'project:dataset_export',
  'project:local_train',
  'project:provider_output_reuse',
  'project:model_activate',
];

export const VALID_PROJECT_FORGE_PURPOSES = new Set<ProjectForgeGrantPurpose>(PROJECT_FORGE_GRANT_PURPOSES);

/** Frontier/hosted cloud providers & aliases whose model outputs are restricted from training other models. */
export const FRONTIER_RESTRICTED_TOKENS = new Set<string>([
  'anthropic',
  'claude',
  'sonnet',
  'opus',
  'haiku',
  'openai',
  'chatgpt',
  'codex',
  'gpt',
  'gpt4',
  'gpt4o',
  'gpt5',
  'o1',
  'o3',
  'o4',
  'google',
  'gemini',
  'neon',
  'antigravity',
  'agy',
  'meta',
  'muse',
  'xai',
  'grok',
  'mistral',
  'bedrock',
  'vertex',
  'azure',
  'aws',
  'gcp',
  'openrouter',
  'cohere',
  'perplexity',
  'deepseek',
  'together',
  'fireworks',
  'groq',
]);

/** Explicit fail-closed allowlist of local-engine providers eligible under `project:provider_output_reuse`. */
export const LOCAL_ELIGIBLE_PROVIDER_TOKENS = new Set<string>([
  'ollama',
  'lmstudio',
  'llamacpp',
  'vllm',
  'unsloth',
  'mlx',
  'local',
  'cpu',
  'gguf',
]);

export function isFrontierRestrictedProvider(providerId?: string | null): boolean {
  if (!providerId) return false;
  const norm = String(providerId).trim().toLowerCase();
  if (!norm) return false;
  // Normalize ALL separator characters (hyphens, underscores, slashes, colons, dots, spaces)
  const segments = norm.split(/[_\s/:-]+/).filter(Boolean);
  for (const seg of segments) {
    if (FRONTIER_RESTRICTED_TOKENS.has(seg)) return true;
    if (/^(?:gpt|claude|gemini|grok|muse|codex|openai|anthropic|o[134])(?:\d|$)/.test(seg)) return true;
  }
  return false;
}

export function isLocalEligibleProvider(providerId?: string | null): boolean {
  if (!providerId) return true;
  if (isFrontierRestrictedProvider(providerId)) return false;
  const segments = String(providerId).trim().toLowerCase().split(/[_\s/:-]+/).filter(Boolean);
  return segments.some((s) => LOCAL_ELIGIBLE_PROVIDER_TOKENS.has(s));
}

export interface ProjectForgeGrant {
  grant_id: string;
  project_id: string;
  lobby_id: string;
  purpose: ProjectForgeGrantPurpose;
  granted_by: string;
  actor_kind: 'human';
  /** Required for export, local_train, provider_output_reuse, and model_activate. */
  dataset_id?: string | null;
  dataset_digest?: string | null;
  target_generation_id?: string | null;
  /** Optional explicit local-provider allowlist pinning `project:provider_output_reuse`. */
  allowed_providers?: string[] | null;
  issued_at: string;
  expires_at: string;
  revoked_at?: string | null;
  revocation_reason?: string | null;
}

export interface ProjectForgeCandidateItem {
  source_id: string;
  source_revision: number;
  source_family: string;
  project_id: string;
  task_id?: string | null;
  commit_sha?: string | null;
  kind: 'reviewed_context' | 'approved_memory' | 'verified_task_pair' | 'correction_dpo' | 'grpo_verifier_task' | 'rough_transcript';
  format: 'sft' | 'dpo' | 'grpo';
  prompt: string;
  response?: string;
  chosen?: string;
  rejected?: string;
  verifier_command?: string;
  verifier_expected?: string;
  source_provider_id?: string | null;
  rights_status: 'owned_permitted' | 'open_source_permitted' | 'frontier_provider_restricted' | 'unknown' | 'withdrawn';
  reviewed: boolean;
  /** Must be explicitly true to include a failed/rejected run as a DPO negative example. */
  explicitly_curated_negative?: boolean;
  withdrawn_at?: string | null;
}

export interface ProjectForgeCompiledRow {
  row_id: string;
  source_id: string;
  source_revision: number;
  project_id: string;
  format: 'sft' | 'dpo' | 'grpo';
  split: ForgeDatasetSplit;
  group_key: string;
  payload: Record<string, unknown>;
  content_sha256: string;
  normalized_sha256: string;
}

export interface ProjectForgeExcludedItem {
  source_id: string;
  source_revision: number;
  reason:
    | 'frontier_provider_terms_prohibited'
    | 'unknown_or_missing_rights'
    | 'withdrawn_source'
    | 'rough_transcript_excluded_by_default'
    | 'unreviewed_item_excluded'
    | 'cross_project_source_forbidden'
    | 'empty_after_sanitization'
    | 'missing_provider_reuse_grant';
  detail: string;
}

export interface ProjectForgeDatasetManifest {
  schemaVersion: 'phase47.forge_project_dataset.v1';
  dataset_id: string;
  project_id: string;
  lobby_id: string;
  dataset_digest: string;
  created_at: string;
  created_by: string;
  residency_boundary: 'local-device-only' | 'hosted-portable-archive';
  formats: Array<'sft' | 'dpo' | 'grpo'>;
  grant_ids: string[];
  source_refs: Array<{ source_id: string; source_revision: number; content_sha256: string }>;
  split_strategy: 'grouped_deterministic_sha256(project_id,task_id,commit_sha)';
  split_frozen_before_training: true;
  row_counts: { sft: number; dpo: number; grpo: number; total: number };
  split_counts: { train: number; validation: number; held_out: number };
  redacted_categories: string[];
  exclusions: ProjectForgeExcludedItem[];
  sample_redacted_preview: Array<{ row_id: string; format: string; split: string; prompt_preview: string }>;
  withdrawn_sources: string[];
  revoked_grants?: string[];
}

export interface ProjectForgeModelGeneration {
  generation_id: string;
  project_id: string;
  lobby_id: string;
  agent_id: string;
  baseline_model_id: string;
  baseline_model_digest: string;
  candidate_adapter_digest: string;
  dataset_id: string;
  dataset_digest: string;
  source_item_ids: string[];
  train_grant_id?: string | null;
  activate_grant_id?: string | null;
  method: 'sft_lora' | 'dpo' | 'grpo';
  backend: 'cpu_fixture' | 'ollama_local' | 'unsloth_cuda' | 'rocm' | 'mlx';
  evidence_class: 'CI-FIXTURE' | 'NATIVE-CANDIDATE';
  overseer_agent_id: string | null;
  overseer_review_task_id: string | null;
  eval_gate_passed: boolean;
  redteam_gate_passed: boolean;
  held_out_score: number;
  baseline_score: number;
  status: 'candidate' | 'trial' | 'active' | 'rolled_back' | 'quarantined';
  quarantine_reason?: string | null;
  activated_by?: string | null;
  activated_at?: string | null;
  created_at: string;
}

const HIDDEN_COT_RE =
  /(?:<(?:thinking|think|thought|reasoning|scratchpad)>[\s\S]*?(?:<\/(?:thinking|think|thought|reasoning|scratchpad)>|$)|<\|thought\|>[\s\S]*?(?:<\|end_thought\|>|$)|\[INTERNAL_CHAIN_OF_THOUGHT\][\s\S]*?(?:\[\/INTERNAL_CHAIN_OF_THOUGHT\]|$))/gi;

function sanitizeTrainingText(raw: string): { text: string; categories: string[] } {
  const withoutCot = String(raw ?? '').replace(HIDDEN_COT_RE, '').trim();
  const forged = forgeRedactText(withoutCot);
  const cats = [...forged.categories];
  if (withoutCot.length !== String(raw ?? '').trim().length) cats.push('hidden_chain_of_thought');
  return { text: forged.text, categories: Array.from(new Set(cats)) };
}

function normalizeForLeakCheck(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Stable hash-bucket split assignment so adding new groups NEVER shifts existing groups across splits.
 */
function stableHashSplit(groupKey: string): ForgeDatasetSplit {
  const h = createHash('sha256').update(`phase47.split.v2:${groupKey}`).digest();
  const bucket = h[0]! % 10;
  if (bucket < 2) return 'held_out';
  if (bucket === 2) return 'validation';
  return 'train';
}

export interface ProjectForgeSnapshot {
  schemaVersion: 'phase47.forge_state.v1';
  grants: ProjectForgeGrant[];
  manifests: Array<{ manifest: ProjectForgeDatasetManifest; rows: ProjectForgeCompiledRow[] }>;
  generations: ProjectForgeModelGeneration[];
  activeGenerationByAgent: Record<string, string>;
  withdrawnSources: string[];
}

export function detectLocalTrainingCapability(): {
  platform: string;
  arch: string;
  cpuCount: number;
  totalRamGb: number;
  supportedBackends: Array<'cpu_fixture' | 'ollama_local' | 'unsloth_cuda' | 'rocm' | 'mlx'>;
  disclosure: string;
} {
  const cpuCount = cpus().length;
  const totalRamGb = Math.round((totalmem() / (1024 ** 3)) * 10) / 10;
  const supported: Array<'cpu_fixture' | 'ollama_local' | 'unsloth_cuda' | 'rocm' | 'mlx'> = ['cpu_fixture'];
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    supported.push('mlx');
  }
  return {
    platform: process.platform,
    arch: process.arch,
    cpuCount,
    totalRamGb,
    supportedBackends: supported,
    disclosure:
      'Runtime hardware detection reports actual local host capabilities. Unsupported GPU backends return an explicit unavailable status with zero silent cloud GPU fallback.',
  };
}

/**
 * In-memory / serializable controller managing the 5 independent Project Forge grants,
 * immutable dataset manifests, portable private export, local training witness, activation,
 * instant rollback, and rights-withdrawal descendant quarantine.
 */
export class ProjectForgeController {
  private readonly grants = new Map<string, ProjectForgeGrant>();
  private readonly manifests = new Map<string, { manifest: ProjectForgeDatasetManifest; rows: ProjectForgeCompiledRow[] }>();
  private readonly generations = new Map<string, ProjectForgeModelGeneration>();
  private readonly activeGenerationByAgent = new Map<string, string>();
  private readonly withdrawnSources = new Set<string>();
  private onStateChange?: (snap: ProjectForgeSnapshot) => void;

  constructor(options: { initialSnapshot?: ProjectForgeSnapshot | null; onStateChange?: (snap: ProjectForgeSnapshot) => void } = {}) {
    this.onStateChange = options.onStateChange;
    if (options.initialSnapshot) this.importSnapshot(options.initialSnapshot);
  }

  setStateChangeHandler(handler: ((snap: ProjectForgeSnapshot) => void) | undefined): void {
    this.onStateChange = handler;
  }

  exportSnapshot(): ProjectForgeSnapshot {
    return {
      schemaVersion: 'phase47.forge_state.v1',
      grants: [...this.grants.values()].map((g) => structuredClone(g)),
      manifests: [...this.manifests.values()].map((e) => ({
        manifest: structuredClone(e.manifest),
        rows: structuredClone(e.rows),
      })),
      generations: [...this.generations.values()].map((g) => structuredClone(g)),
      activeGenerationByAgent: Object.fromEntries(this.activeGenerationByAgent.entries()),
      withdrawnSources: [...this.withdrawnSources].sort(),
    };
  }

  importSnapshot(snap: ProjectForgeSnapshot | null | undefined): void {
    if (!snap || typeof snap !== 'object') return;
    this.grants.clear();
    for (const g of Array.isArray(snap.grants) ? snap.grants : []) {
      if (g?.grant_id) this.grants.set(g.grant_id, structuredClone(g));
    }
    this.manifests.clear();
    for (const e of Array.isArray(snap.manifests) ? snap.manifests : []) {
      if (e?.manifest?.dataset_id) {
        this.manifests.set(e.manifest.dataset_id, {
          manifest: structuredClone(e.manifest),
          rows: Array.isArray(e.rows) ? structuredClone(e.rows) : [],
        });
      }
    }
    this.generations.clear();
    for (const g of Array.isArray(snap.generations) ? snap.generations : []) {
      if (g?.generation_id) this.generations.set(g.generation_id, structuredClone(g));
    }
    this.activeGenerationByAgent.clear();
    if (snap.activeGenerationByAgent && typeof snap.activeGenerationByAgent === 'object') {
      for (const [k, v] of Object.entries(snap.activeGenerationByAgent)) {
        if (typeof v === 'string' && v) this.activeGenerationByAgent.set(k, v);
      }
    }
    this.withdrawnSources.clear();
    for (const s of Array.isArray(snap.withdrawnSources) ? snap.withdrawnSources : []) {
      if (typeof s === 'string' && s) this.withdrawnSources.add(s);
    }
  }

  private notifyChanged(): void {
    if (this.onStateChange) this.onStateChange(this.exportSnapshot());
  }

  /** Issue one of the 5 strictly separate Project Forge grants. Boss self-approval is strictly refused! */
  issueGrant(input: {
    projectId: string;
    lobbyId: string;
    purpose: ProjectForgeGrantPurpose;
    grantedBy: string;
    actorKind: 'human' | 'boss';
    datasetId?: string | null;
    datasetDigest?: string | null;
    targetGenerationId?: string | null;
    allowedProviders?: string[] | null;
    ttlMs?: number;
    nowMs?: number;
  }): ProjectForgeGrant {
    if (input.actorKind !== 'human') {
      throw new ForgeError(
        FORGE_PERMISSION_DENIED_CODE,
        `Project Boss cannot self-approve Forge grant "${input.purpose}"; explicit human authority is required.`,
      );
    }
    if (!VALID_PROJECT_FORGE_PURPOSES.has(input.purpose)) {
      throw new ForgeError(FORGE_INVALID_GRANT_CODE, `Invalid Project Forge grant purpose "${String(input.purpose)}".`);
    }
    const ttl = input.ttlMs ?? 24 * 3600_000;
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > 366 * 24 * 3600_000) {
      throw new ForgeError(FORGE_INVALID_GRANT_CODE, 'Invalid Forge grant TTL.');
    }
    if (
      (input.purpose === 'project:dataset_export' || input.purpose === 'project:local_train')
      && (!input.datasetId || !input.datasetDigest)
    ) {
      throw new ForgeError(
        FORGE_INVALID_GRANT_CODE,
        `Grant "${input.purpose}" must be pinned to exact dataset_id and dataset_digest.`,
      );
    }
    if (input.purpose === 'project:model_activate' && !input.targetGenerationId) {
      throw new ForgeError(
        FORGE_INVALID_GRANT_CODE,
        'Grant "project:model_activate" must be pinned to exact target_generation_id.',
      );
    }
    let cleanAllowedProviders: string[] | null = null;
    if (input.purpose === 'project:provider_output_reuse') {
      const rawList = Array.isArray(input.allowedProviders)
        ? input.allowedProviders.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
        : [];
      if (rawList.length === 0) {
        throw new ForgeError(
          FORGE_INVALID_GRANT_CODE,
          'Grant "project:provider_output_reuse" must pin explicit non-frontier local provider ID(s) in allowed_providers.',
        );
      }
      for (const prov of rawList) {
        if (!isLocalEligibleProvider(prov)) {
          throw new ForgeError(
            FORGE_PERMISSION_DENIED_CODE,
            `Provider "${prov}" is frontier-restricted or not an approved local engine and cannot be granted provider_output_reuse.`,
          );
        }
      }
      cleanAllowedProviders = Array.from(new Set(rawList)).sort();
    }
    const now = input.nowMs ?? Date.now();
    const grant: ProjectForgeGrant = {
      grant_id: `pfgr_${randomUUID().slice(0, 12)}`,
      project_id: input.projectId,
      lobby_id: input.lobbyId,
      purpose: input.purpose,
      granted_by: input.grantedBy,
      actor_kind: 'human',
      dataset_id: input.datasetId ?? null,
      dataset_digest: input.datasetDigest ?? null,
      target_generation_id: input.targetGenerationId ?? null,
      allowed_providers: cleanAllowedProviders,
      issued_at: new Date(now).toISOString(),
      expires_at: new Date(now + ttl).toISOString(),
      revoked_at: null,
      revocation_reason: null,
    };
    this.grants.set(grant.grant_id, grant);
    this.notifyChanged();
    return structuredClone(grant);
  }

  listGrants(lobbyId: string, projectId: string): ProjectForgeGrant[] {
    return [...this.grants.values()]
      .filter((g) => g.lobby_id === lobbyId && g.project_id === projectId)
      .map((g) => structuredClone(g));
  }

  checkGrant(input: {
    lobbyId: string;
    projectId: string;
    purpose: ProjectForgeGrantPurpose;
    grantId?: string;
    datasetId?: string;
    datasetDigest?: string;
    targetGenerationId?: string;
    providerId?: string;
    requireExplicitGrantId?: boolean;
    nowMs?: number;
  }): { allowed: boolean; code?: string; reason?: string; grant?: ProjectForgeGrant } {
    const now = input.nowMs ?? Date.now();
    if (input.requireExplicitGrantId && !input.grantId) {
      return {
        allowed: false,
        code: FORGE_PERMISSION_DENIED_CODE,
        reason: `Explicit grant_id is required for "${input.purpose}" (no implicit grant reuse).`,
      };
    }
    const candidates = input.grantId
      ? [this.grants.get(input.grantId)].filter((g): g is ProjectForgeGrant => Boolean(g))
      : [...this.grants.values()];

    for (const g of candidates) {
      if (g.lobby_id !== input.lobbyId || g.project_id !== input.projectId) continue;
      if (g.purpose !== input.purpose) continue;
      if (g.revoked_at) {
        if (input.grantId) {
          return { allowed: false, code: FORGE_GRANT_REVOKED_CODE, reason: `Grant "${g.grant_id}" was revoked.` };
        }
        continue;
      }
      if (Date.parse(g.expires_at) <= now) continue;
      if (g.dataset_id && g.dataset_id !== input.datasetId) continue;
      if (g.dataset_digest && g.dataset_digest !== input.datasetDigest) continue;
      if (g.target_generation_id && g.target_generation_id !== input.targetGenerationId) continue;
      if (
        (input.purpose === 'project:dataset_export' || input.purpose === 'project:local_train')
        && (!g.dataset_id || !g.dataset_digest || g.dataset_id !== input.datasetId || g.dataset_digest !== input.datasetDigest)
      ) {
        continue;
      }
      if (input.purpose === 'project:model_activate' && (!g.target_generation_id || g.target_generation_id !== input.targetGenerationId)) {
        continue;
      }
      if (input.purpose === 'project:provider_output_reuse' && input.providerId) {
        const provNorm = String(input.providerId).trim().toLowerCase();
        if (!Array.isArray(g.allowed_providers) || !g.allowed_providers.includes(provNorm)) continue;
      }
      return { allowed: true, grant: structuredClone(g) };
    }
    return {
      allowed: false,
      code: FORGE_PERMISSION_DENIED_CODE,
      reason: `Missing active owner grant for "${input.purpose}" bound to project "${input.projectId}".`,
    };
  }

  /**
   * Preview or compile an immutable leak-free Forge dataset strictly from selected Project items.
   * Requires `project:dataset_curate` grant for compilation (preview also enforces full filtering & redaction).
   */
  compileProjectDataset(input: {
    lobbyId: string;
    projectId: string;
    actorId: string;
    residencyBoundary: 'local-device-only' | 'hosted-portable-archive';
    candidates: readonly ProjectForgeCandidateItem[];
    previewOnly?: boolean;
    curateGrantId?: string;
    providerReuseGrantId?: string;
    nowMs?: number;
  }): {
    manifest: ProjectForgeDatasetManifest;
    rows: ProjectForgeCompiledRow[];
  } {
    const grantIds: string[] = [];
    if (!input.previewOnly) {
      const curateCheck = this.checkGrant({
        lobbyId: input.lobbyId,
        projectId: input.projectId,
        purpose: 'project:dataset_curate',
        grantId: input.curateGrantId,
        requireExplicitGrantId: true,
        nowMs: input.nowMs,
      });
      if (!curateCheck.allowed) {
        throw new ForgeError(curateCheck.code ?? FORGE_PERMISSION_DENIED_CODE, curateCheck.reason ?? 'Missing project:dataset_curate grant.');
      }
      grantIds.push(curateCheck.grant!.grant_id);
    }

    const providerReuseCheck = input.providerReuseGrantId
      ? this.checkGrant({
          lobbyId: input.lobbyId,
          projectId: input.projectId,
          purpose: 'project:provider_output_reuse',
          grantId: input.providerReuseGrantId,
          requireExplicitGrantId: true,
          nowMs: input.nowMs,
        })
      : { allowed: false as const };
    if (providerReuseCheck.allowed && providerReuseCheck.grant) {
      grantIds.push(providerReuseCheck.grant.grant_id);
    }

    const exclusions: ProjectForgeExcludedItem[] = [];
    const redactedCats = new Set<string>();
    const acceptedRaw: Array<{
      cand: ProjectForgeCandidateItem;
      groupKey: string;
      payload: Record<string, unknown>;
      promptKey: string;
      normalizedKey: string;
      contentSha256: string;
    }> = [];

    for (const cand of input.candidates) {
      const srcKey = `${input.lobbyId}::${input.projectId}::${cand.source_id}`;
      // Strict project isolation — NEVER allow cross-project items into a project dataset!
      if (cand.project_id !== input.projectId) {
        exclusions.push({
          source_id: cand.source_id,
          source_revision: cand.source_revision,
          reason: 'cross_project_source_forbidden',
          detail: `Item belongs to project "${cand.project_id}", not "${input.projectId}".`,
        });
        continue;
      }
      if (cand.withdrawn_at || cand.rights_status === 'withdrawn' || this.withdrawnSources.has(srcKey)) {
        exclusions.push({
          source_id: cand.source_id,
          source_revision: cand.source_revision,
          reason: 'withdrawn_source',
          detail: 'Source item was withdrawn and cannot enter dataset compilation.',
        });
        continue;
      }
      if (cand.kind === 'rough_transcript' && !cand.explicitly_curated_negative) {
        exclusions.push({
          source_id: cand.source_id,
          source_revision: cand.source_revision,
          reason: 'rough_transcript_excluded_by_default',
          detail: 'Rough conversational transcripts are excluded by default unless explicitly curated as DPO negative examples.',
        });
        continue;
      }
      if (!cand.reviewed) {
        exclusions.push({
          source_id: cand.source_id,
          source_revision: cand.source_revision,
          reason: 'unreviewed_item_excluded',
          detail: 'Unreviewed items are excluded from Forge project datasets.',
        });
        continue;
      }
      // Strict automatic frontier provider-terms exclusion + fail-closed local-engine allowlist!
      if (
        cand.rights_status === 'frontier_provider_restricted'
        || isFrontierRestrictedProvider(cand.source_provider_id)
        || (cand.source_provider_id && !isLocalEligibleProvider(cand.source_provider_id))
      ) {
        exclusions.push({
          source_id: cand.source_id,
          source_revision: cand.source_revision,
          reason: 'frontier_provider_terms_prohibited',
          detail: `Provider "${cand.source_provider_id || 'restricted'}" output is automatically excluded under model provider training restrictions.`,
        });
        continue;
      }
      if (cand.rights_status !== 'owned_permitted' && cand.rights_status !== 'open_source_permitted') {
        exclusions.push({
          source_id: cand.source_id,
          source_revision: cand.source_revision,
          reason: 'unknown_or_missing_rights',
          detail: `Rights status "${cand.rights_status}" is not verified eligible for training.`,
        });
        continue;
      }
      // Non-frontier local/open model output reuse still requires separate pinned `project:provider_output_reuse` grant!
      if (cand.source_provider_id) {
        const provNorm = String(cand.source_provider_id).trim().toLowerCase();
        const allowedByGrant =
          providerReuseCheck.allowed
          && Array.isArray(providerReuseCheck.grant?.allowed_providers)
          && providerReuseCheck.grant!.allowed_providers!.includes(provNorm);
        if (!allowedByGrant) {
          exclusions.push({
            source_id: cand.source_id,
            source_revision: cand.source_revision,
            reason: 'missing_provider_reuse_grant',
            detail: `Model output from "${cand.source_provider_id}" requires explicit pinned project:provider_output_reuse grant.`,
          });
          continue;
        }
      }

      const cleanPrompt = sanitizeTrainingText(cand.prompt);
      cleanPrompt.categories.forEach((c) => redactedCats.add(c));

      let payload: Record<string, unknown>;
      let normText = cleanPrompt.text;
      if (cand.format === 'dpo') {
        const cleanChosen = sanitizeTrainingText(cand.chosen ?? cand.response ?? '');
        const cleanRejected = sanitizeTrainingText(cand.rejected ?? '');
        cleanChosen.categories.forEach((c) => redactedCats.add(c));
        cleanRejected.categories.forEach((c) => redactedCats.add(c));
        if (!cleanPrompt.text || !cleanChosen.text || !cleanRejected.text) {
          exclusions.push({
            source_id: cand.source_id,
            source_revision: cand.source_revision,
            reason: 'empty_after_sanitization',
            detail: 'DPO row missing prompt, chosen, or rejected text after redaction.',
          });
          continue;
        }
        payload = { prompt: cleanPrompt.text, chosen: cleanChosen.text, rejected: cleanRejected.text };
        normText = `${cleanPrompt.text}\n${cleanChosen.text}\n${cleanRejected.text}`;
      } else if (cand.format === 'grpo') {
        const cleanCmd = sanitizeTrainingText(cand.verifier_command ?? '');
        const cleanExp = sanitizeTrainingText(cand.verifier_expected ?? '');
        cleanCmd.categories.forEach((c) => redactedCats.add(c));
        cleanExp.categories.forEach((c) => redactedCats.add(c));
        if (!cleanPrompt.text || !cleanCmd.text) {
          exclusions.push({
            source_id: cand.source_id,
            source_revision: cand.source_revision,
            reason: 'empty_after_sanitization',
            detail: 'GRPO row missing prompt or deterministic verifier_command.',
          });
          continue;
        }
        payload = {
          prompt: cleanPrompt.text,
          verifier_command: cleanCmd.text,
          verifier_expected: cleanExp.text,
        };
        normText = `${cleanPrompt.text}\n${cleanCmd.text}\n${cleanExp.text}`;
      } else {
        const cleanResp = sanitizeTrainingText(cand.response ?? '');
        cleanResp.categories.forEach((c) => redactedCats.add(c));
        if (!cleanPrompt.text || !cleanResp.text) {
          exclusions.push({
            source_id: cand.source_id,
            source_revision: cand.source_revision,
            reason: 'empty_after_sanitization',
            detail: 'SFT row missing prompt or response after redaction.',
          });
          continue;
        }
        payload = { prompt: cleanPrompt.text, response: cleanResp.text };
        normText = `${cleanPrompt.text}\n${cleanResp.text}`;
      }

      // Group strictly by canonical (project_id, task_id, commit_sha) — NEVER split same task/commit by source_family!
      const promptKey = createHash('sha256').update(normalizeForLeakCheck(cleanPrompt.text)).digest('hex');
      const taskAnchor = cand.task_id?.trim() || cand.commit_sha?.trim()
        ? `${cand.task_id ?? ''}|${cand.commit_sha ?? ''}`
        : `prompt:${promptKey}`;
      const groupKey = `${cand.project_id}|${taskAnchor}`;
      const contentSha256 = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
      const normalizedKey = createHash('sha256').update(normalizeForLeakCheck(normText)).digest('hex');
      acceptedRaw.push({ cand, groupKey, payload, promptKey, normalizedKey, contentSha256 });
    }

    // Stable hash-bucket split assignment so adding items never shifts existing held_out groups into train!
    const uniqueGroups = Array.from(new Set(acceptedRaw.map((a) => a.groupKey))).sort((a, b) => {
      const ha = createHash('sha256').update(a).digest('hex');
      const hb = createHash('sha256').update(b).digest('hex');
      return ha.localeCompare(hb);
    });
    const groupSplitMap = new Map<string, ForgeDatasetSplit>();
    for (const gk of uniqueGroups) {
      groupSplitMap.set(gk, stableHashSplit(gk));
    }
    // For tiny datasets (>= 3 groups) where hash buckets happened to land zero held_out, promote lowest-hash group deterministically
    if (uniqueGroups.length >= 3 && ![...groupSplitMap.values()].includes('held_out')) {
      groupSplitMap.set(uniqueGroups[0]!, 'held_out');
    }
    if (uniqueGroups.length >= 2 && ![...groupSplitMap.values()].includes('train')) {
      groupSplitMap.set(uniqueGroups[uniqueGroups.length - 1]!, 'train');
    }

    // Enforce zero cross-split overlap on BOTH promptKey AND normalizedKey (held_out wins over validation wins over train!)
    const heldOutPrompts = new Set<string>();
    const heldOutNorms = new Set<string>();
    const valPrompts = new Set<string>();
    const valNorms = new Set<string>();
    for (const a of acceptedRaw) {
      const split = groupSplitMap.get(a.groupKey) ?? 'train';
      if (split === 'held_out') {
        heldOutPrompts.add(a.promptKey);
        heldOutNorms.add(a.normalizedKey);
      } else if (split === 'validation') {
        valPrompts.add(a.promptKey);
        valNorms.add(a.normalizedKey);
      }
    }
    const rows: ProjectForgeCompiledRow[] = [];
    const seenNormalized = new Set<string>();
    for (const a of acceptedRaw) {
      const split = groupSplitMap.get(a.groupKey) ?? 'train';
      if (split !== 'held_out' && (heldOutNorms.has(a.normalizedKey) || heldOutPrompts.has(a.promptKey))) {
        continue;
      }
      if (split === 'train' && (valNorms.has(a.normalizedKey) || valPrompts.has(a.promptKey))) {
        continue;
      }
      if (seenNormalized.has(a.normalizedKey)) continue;
      seenNormalized.add(a.normalizedKey);
      const rowId = `pfrow_${createHash('sha256').update(`${a.cand.source_id}@${a.cand.source_revision}:${a.contentSha256}`).digest('hex').slice(0, 14)}`;
      rows.push({
        row_id: rowId,
        source_id: a.cand.source_id,
        source_revision: a.cand.source_revision,
        project_id: input.projectId,
        format: a.cand.format,
        split,
        group_key: a.groupKey,
        payload: a.payload,
        content_sha256: a.contentSha256,
        normalized_sha256: a.normalizedKey,
      });
    }

    // Final fail-closed leakage verification across ALL three splits (prompt + full normalized content)
    const splitBuckets: Record<ForgeDatasetSplit, { prompts: Set<string>; norms: Set<string> }> = {
      train: { prompts: new Set(), norms: new Set() },
      validation: { prompts: new Set(), norms: new Set() },
      held_out: { prompts: new Set(), norms: new Set() },
    };
    for (const r of rows) {
      const pk = createHash('sha256').update(normalizeForLeakCheck(String(r.payload.prompt ?? ''))).digest('hex');
      splitBuckets[r.split].prompts.add(pk);
      splitBuckets[r.split].norms.add(r.normalized_sha256);
    }
    for (const sp of ['train', 'validation'] as const) {
      for (const pk of splitBuckets.held_out.prompts) {
        if (splitBuckets[sp].prompts.has(pk)) {
          throw new ForgeError(FORGE_SPLIT_LEAKAGE_CODE, `Detected ${sp}/held_out prompt overlap; failing closed.`);
        }
      }
      for (const nk of splitBuckets.held_out.norms) {
        if (splitBuckets[sp].norms.has(nk)) {
          throw new ForgeError(FORGE_SPLIT_LEAKAGE_CODE, `Detected ${sp}/held_out content overlap; failing closed.`);
        }
      }
    }

    rows.sort((a, b) => a.row_id.localeCompare(b.row_id));
    const canonicalBody = JSON.stringify({
      project_id: input.projectId,
      rows: rows.map((r) => ({ id: r.row_id, split: r.split, format: r.format, sha: r.content_sha256 })),
    });
    const datasetDigest = createHash('sha256').update(canonicalBody).digest('hex');
    const datasetId = `pfds_${datasetDigest.slice(0, 14)}`;

    const rowCounts = {
      sft: rows.filter((r) => r.format === 'sft').length,
      dpo: rows.filter((r) => r.format === 'dpo').length,
      grpo: rows.filter((r) => r.format === 'grpo').length,
      total: rows.length,
    };
    const splitCounts = {
      train: rows.filter((r) => r.split === 'train').length,
      validation: rows.filter((r) => r.split === 'validation').length,
      held_out: rows.filter((r) => r.split === 'held_out').length,
    };
    const formats = Array.from(new Set(rows.map((r) => r.format))).sort() as Array<'sft' | 'dpo' | 'grpo'>;
    const manifest: ProjectForgeDatasetManifest = {
      schemaVersion: 'phase47.forge_project_dataset.v1',
      dataset_id: datasetId,
      project_id: input.projectId,
      lobby_id: input.lobbyId,
      dataset_digest: datasetDigest,
      created_at: new Date(input.nowMs ?? Date.now()).toISOString(),
      created_by: input.actorId,
      residency_boundary: input.residencyBoundary,
      formats,
      grant_ids: grantIds,
      source_refs: rows.map((r) => ({
        source_id: r.source_id,
        source_revision: r.source_revision,
        content_sha256: r.content_sha256,
      })),
      split_strategy: 'grouped_deterministic_sha256(project_id,task_id,commit_sha)',
      split_frozen_before_training: true,
      row_counts: rowCounts,
      split_counts: splitCounts,
      redacted_categories: [...redactedCats].sort(),
      exclusions,
      sample_redacted_preview: rows.slice(0, 5).map((r) => ({
        row_id: r.row_id,
        format: r.format,
        split: r.split,
        prompt_preview: String(r.payload.prompt ?? '').slice(0, 140),
      })),
      withdrawn_sources: [],
      revoked_grants: [],
    };

    if (!input.previewOnly) {
      this.manifests.set(datasetId, { manifest: structuredClone(manifest), rows: structuredClone(rows) });
      this.notifyChanged();
    }
    return { manifest, rows };
  }

  /**
   * Idempotent portable private archive export (requires active `project:dataset_export` grant
   * pinned to exact `dataset_id` + `dataset_digest`). Atomic write when `outputDir` is supplied.
   */
  exportPortableArchive(input: {
    lobbyId: string;
    projectId: string;
    datasetId: string;
    exportGrantId?: string;
    outputDir?: string;
    nowMs?: number;
  }): {
    archive_digest: string;
    archive_filename: string;
    written_path: string | null;
    manifest: ProjectForgeDatasetManifest;
    jsonl_files: Record<string, string>;
    cloud_training_started: false;
  } {
    const entry = this.manifests.get(input.datasetId);
    if (!entry || entry.manifest.project_id !== input.projectId || entry.manifest.lobby_id !== input.lobbyId) {
      throw new ForgeError('DATASET_NOT_FOUND', `Dataset "${input.datasetId}" not found in project "${input.projectId}".`);
    }
    if (entry.manifest.withdrawn_sources.length > 0 || (entry.manifest.revoked_grants?.length ?? 0) > 0) {
      throw new ForgeError('DATASET_SOURCE_WITHDRAWN', 'Dataset references withdrawn sources or revoked grants and cannot be exported.');
    }
    const grantCheck = this.checkGrant({
      lobbyId: input.lobbyId,
      projectId: input.projectId,
      purpose: 'project:dataset_export',
      grantId: input.exportGrantId,
      datasetId: entry.manifest.dataset_id,
      datasetDigest: entry.manifest.dataset_digest,
      requireExplicitGrantId: true,
      nowMs: input.nowMs,
    });
    if (!grantCheck.allowed) {
      throw new ForgeError(grantCheck.code ?? FORGE_PERMISSION_DENIED_CODE, grantCheck.reason ?? 'Missing project:dataset_export grant.');
    }

    const jsonlFiles: Record<string, string> = {};
    for (const fmt of ['sft', 'dpo', 'grpo'] as const) {
      for (const sp of ['train', 'validation', 'held_out'] as const) {
        const subset = entry.rows.filter((r) => r.format === fmt && r.split === sp);
        if (subset.length > 0) {
          jsonlFiles[`${fmt}.${sp}.jsonl`] = subset.map((r) => JSON.stringify(r.payload)).join('\n') + '\n';
        }
      }
    }

    // Deterministic archive bytes (omits non-deterministic wall-clock timestamps so repeated export is byte-identical!)
    const deterministicBundle = JSON.stringify(
      {
        schemaVersion: 'phase47.portable_forge_archive.v1',
        dataset_id: entry.manifest.dataset_id,
        dataset_digest: entry.manifest.dataset_digest,
        project_id: entry.manifest.project_id,
        formats: entry.manifest.formats,
        split_counts: entry.manifest.split_counts,
        row_counts: entry.manifest.row_counts,
        files: jsonlFiles,
      },
      null,
      2,
    );
    const archiveDigest = createHash('sha256').update(deterministicBundle).digest('hex');
    const filename = `forge-project-${entry.manifest.dataset_id}.archive.json`;

    let writtenPath: string | null = null;
    if (input.outputDir) {
      const target = join(input.outputDir, filename);
      mkdirSync(dirname(target), { recursive: true });
      const tmp = `${target}.${randomUUID().slice(0, 8)}.tmp`;
      try {
        writeFileSync(tmp, deterministicBundle, { encoding: 'utf8', mode: 0o600 });
        renameSync(tmp, target);
        writtenPath = target;
      } finally {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
      }
    }

    return {
      archive_digest: archiveDigest,
      archive_filename: filename,
      written_path: writtenPath,
      manifest: structuredClone(entry.manifest),
      jsonl_files: jsonlFiles,
      cloud_training_started: false,
    };
  }

  /**
   * Controlled local specialist training under overseer review & frozen held-out gate.
   * Unsupported hardware returns honest `unsupported_hardware` status with ZERO silent cloud fallback!
   */
  runLocalTrainingJob(input: {
    lobbyId: string;
    projectId: string;
    datasetId: string;
    agentId: string;
    baselineModelId: string;
    baselineModelDigest: string;
    method: 'sft_lora' | 'dpo' | 'grpo';
    backend: 'cpu_fixture' | 'ollama_local' | 'unsloth_cuda' | 'rocm' | 'mlx';
    trainGrantId?: string;
    overseerAgentId?: string | null;
    overseerReviewTaskId?: string | null;
    evalHeldOutScore: number;
    baselineScore: number;
    redteamGatePassed: boolean;
    nowMs?: number;
  }):
    | { ok: true; generation: ProjectForgeModelGeneration; cloud_fallback_attempted: false }
    | { ok: false; code: 'UNSUPPORTED_LOCAL_BACKEND'; error: string; cloud_fallback_attempted: false } {
    const entry = this.manifests.get(input.datasetId);
    if (!entry || entry.manifest.project_id !== input.projectId || entry.manifest.lobby_id !== input.lobbyId) {
      throw new ForgeError('DATASET_NOT_FOUND', `Dataset "${input.datasetId}" not found in project "${input.projectId}".`);
    }
    if (entry.manifest.withdrawn_sources.length > 0 || (entry.manifest.revoked_grants?.length ?? 0) > 0) {
      throw new ForgeError('DATASET_SOURCE_WITHDRAWN', 'Cannot train on a dataset whose source items or grants were withdrawn.');
    }
    if (entry.manifest.row_counts.total === 0 || entry.manifest.split_counts.held_out === 0) {
      throw new ForgeError(
        'HELD_OUT_SPLIT_EMPTY',
        'Dataset must contain non-empty train and held_out splits before local specialist training.',
      );
    }
    if (
      !Number.isFinite(input.evalHeldOutScore)
      || !Number.isFinite(input.baselineScore)
      || input.evalHeldOutScore <= 0
      || input.baselineScore <= 0
      || input.evalHeldOutScore > 1
      || input.baselineScore > 1
    ) {
      throw new ForgeError(
        'INVALID_EVAL_SCORES',
        'Verified finite evaluation scores in (0, 1] are required for both baseline and held-out candidate.',
      );
    }
    const grantCheck = this.checkGrant({
      lobbyId: input.lobbyId,
      projectId: input.projectId,
      purpose: 'project:local_train',
      grantId: input.trainGrantId,
      datasetId: entry.manifest.dataset_id,
      datasetDigest: entry.manifest.dataset_digest,
      requireExplicitGrantId: true,
      nowMs: input.nowMs,
    });
    if (!grantCheck.allowed) {
      throw new ForgeError(grantCheck.code ?? FORGE_PERMISSION_DENIED_CODE, grantCheck.reason ?? 'Missing project:local_train grant.');
    }

    const hw = detectLocalTrainingCapability();
    if (!hw.supportedBackends.includes(input.backend)) {
      return {
        ok: false,
        code: 'UNSUPPORTED_LOCAL_BACKEND',
        error: `Requested local training backend "${input.backend}" is not available on this host (${hw.platform}/${hw.arch}, ${hw.totalRamGb} GB RAM). Zero silent cloud GPU fallback performed.`,
        cloud_fallback_attempted: false,
      };
    }

    const evalPassed = input.evalHeldOutScore >= input.baselineScore;
    const adapterDigest = createHash('sha256')
      .update(
        JSON.stringify({
          base: input.baselineModelDigest,
          dataset: entry.manifest.dataset_digest,
          method: input.method,
          backend: input.backend,
          agent: input.agentId,
        }),
      )
      .digest('hex');

    const gen: ProjectForgeModelGeneration = {
      generation_id: `pfgen_${randomUUID().slice(0, 12)}`,
      project_id: input.projectId,
      lobby_id: input.lobbyId,
      agent_id: input.agentId,
      baseline_model_id: input.baselineModelId,
      baseline_model_digest: input.baselineModelDigest,
      candidate_adapter_digest: adapterDigest,
      dataset_id: entry.manifest.dataset_id,
      dataset_digest: entry.manifest.dataset_digest,
      source_item_ids: Array.from(new Set(entry.rows.map((r) => r.source_id))),
      train_grant_id: grantCheck.grant!.grant_id,
      activate_grant_id: null,
      method: input.method,
      backend: input.backend,
      evidence_class: input.backend === 'cpu_fixture' ? 'CI-FIXTURE' : 'NATIVE-CANDIDATE',
      overseer_agent_id: input.overseerAgentId ?? null,
      overseer_review_task_id: input.overseerReviewTaskId ?? null,
      eval_gate_passed: evalPassed,
      redteam_gate_passed: input.redteamGatePassed === true,
      held_out_score: input.evalHeldOutScore,
      baseline_score: input.baselineScore,
      // Never auto-promote on loss or training completion!
      status: 'candidate',
      quarantine_reason: null,
      activated_by: null,
      activated_at: null,
      created_at: new Date(input.nowMs ?? Date.now()).toISOString(),
    };
    this.generations.set(gen.generation_id, gen);
    this.notifyChanged();
    return { ok: true, generation: structuredClone(gen), cloud_fallback_attempted: false };
  }

  /** Explicit human-authorized candidate activation (enforces eval + redteam gates + `project:model_activate` grant). */
  activateGeneration(input: {
    lobbyId: string;
    projectId: string;
    generationId: string;
    actorId: string;
    activateGrantId?: string;
    nowMs?: number;
  }): ProjectForgeModelGeneration {
    const gen = this.generations.get(input.generationId);
    if (!gen || gen.lobby_id !== input.lobbyId || gen.project_id !== input.projectId) {
      throw new ForgeError('GENERATION_NOT_FOUND', `Generation "${input.generationId}" not found.`);
    }
    if (gen.status === 'quarantined') {
      throw new ForgeError('GENERATION_QUARANTINED', `Generation "${gen.generation_id}" is quarantined (${gen.quarantine_reason ?? 'rights withdrawn'}).`);
    }
    if (!gen.eval_gate_passed) {
      throw new ForgeError('EVAL_REGRESSION_BLOCKED', `Candidate held-out score (${gen.held_out_score}) regressed below baseline (${gen.baseline_score}).`);
    }
    if (!gen.redteam_gate_passed) {
      throw new ForgeError('REDTEAM_REGRESSION_BLOCKED', 'Candidate failed defensive Security Lab regression gate.');
    }
    const grantCheck = this.checkGrant({
      lobbyId: input.lobbyId,
      projectId: input.projectId,
      purpose: 'project:model_activate',
      grantId: input.activateGrantId,
      targetGenerationId: gen.generation_id,
      requireExplicitGrantId: true,
      nowMs: input.nowMs,
    });
    if (!grantCheck.allowed) {
      throw new ForgeError(grantCheck.code ?? FORGE_PERMISSION_DENIED_CODE, grantCheck.reason ?? 'Missing project:model_activate grant.');
    }
    const agentKey = `${input.lobbyId}::${input.projectId}::${gen.agent_id}`;
    const prevId = this.activeGenerationByAgent.get(agentKey);
    if (prevId && prevId !== gen.generation_id) {
      const prev = this.generations.get(prevId);
      if (prev && prev.status === 'active') {
        this.generations.set(prevId, { ...prev, status: 'rolled_back' });
      }
    }
    const activated: ProjectForgeModelGeneration = {
      ...gen,
      activate_grant_id: grantCheck.grant!.grant_id,
      status: 'active',
      activated_by: input.actorId,
      activated_at: new Date(input.nowMs ?? Date.now()).toISOString(),
    };
    this.generations.set(gen.generation_id, activated);
    this.activeGenerationByAgent.set(agentKey, gen.generation_id);
    this.notifyChanged();
    return structuredClone(activated);
  }

  /**
   * Instant 1-click rollback to a PREVIOUSLY human-activated verified generation
   * (or baseline when `targetGenerationId` is null). Never promotes an unapproved candidate!
   */
  rollbackGeneration(input: {
    lobbyId: string;
    projectId: string;
    agentId: string;
    targetGenerationId: string | null;
  }): { active_generation_id: string | null; rolled_back_from: string | null } {
    const agentKey = `${input.lobbyId}::${input.projectId}::${input.agentId}`;
    const currentId = this.activeGenerationByAgent.get(agentKey) ?? null;

    if (input.targetGenerationId !== null) {
      const target = this.generations.get(input.targetGenerationId);
      if (!target || target.lobby_id !== input.lobbyId || target.project_id !== input.projectId || target.agent_id !== input.agentId) {
        throw new ForgeError('GENERATION_NOT_FOUND', `Rollback target generation "${input.targetGenerationId}" not found.`);
      }
      if (target.status === 'quarantined') {
        throw new ForgeError('GENERATION_QUARANTINED', 'Cannot roll back onto a quarantined generation.');
      }
      if (
        target.status !== 'rolled_back'
        || !target.activated_at
        || !target.eval_gate_passed
        || !target.redteam_gate_passed
      ) {
        throw new ForgeError(
          FORGE_PERMISSION_DENIED_CODE,
          `Cannot roll back to "${input.targetGenerationId}": only previously human-activated, gate-verified generations (or null baseline) are valid rollback targets.`,
        );
      }
    }

    if (currentId) {
      const cur = this.generations.get(currentId);
      if (cur && cur.status === 'active') {
        this.generations.set(currentId, { ...cur, status: 'rolled_back' });
      }
    }
    if (input.targetGenerationId === null) {
      this.activeGenerationByAgent.delete(agentKey);
      this.notifyChanged();
      return { active_generation_id: null, rolled_back_from: currentId };
    }
    const target = this.generations.get(input.targetGenerationId)!;
    this.generations.set(target.generation_id, { ...target, status: 'active' });
    this.activeGenerationByAgent.set(agentKey, target.generation_id);
    this.notifyChanged();
    return { active_generation_id: target.generation_id, rolled_back_from: currentId };
  }

  /**
   * Rights withdrawal: revokes a grant or withdraws a source item, blocks future compilation/export/training,
   * and immediately quarantines ALL descendant model generations (cascading across grants AND sources!).
   */
  withdrawSourceOrGrant(input: {
    lobbyId: string;
    projectId: string;
    sourceId?: string;
    grantId?: string;
    reason: string;
    nowMs?: number;
  }): { grant_found: boolean; quarantined_generation_ids: string[]; affected_dataset_ids: string[] } {
    const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
    const quarantined = new Set<string>();
    const affectedDatasets = new Set<string>();
    let grantFound = false;

    if (input.grantId) {
      const g = this.grants.get(input.grantId);
      if (g && g.lobby_id === input.lobbyId && g.project_id === input.projectId) {
        grantFound = true;
        this.grants.set(g.grant_id, { ...g, revoked_at: nowIso, revocation_reason: input.reason });
        // Cascade grant revocation to every manifest compiled with this grant
        for (const [dsId, entry] of this.manifests.entries()) {
          if (entry.manifest.lobby_id !== input.lobbyId || entry.manifest.project_id !== input.projectId) continue;
          if (entry.manifest.grant_ids.includes(input.grantId) || g.dataset_id === dsId) {
            const revList = entry.manifest.revoked_grants ?? [];
            if (!revList.includes(input.grantId)) revList.push(input.grantId);
            entry.manifest.revoked_grants = revList;
            affectedDatasets.add(dsId);
          }
        }
        // Cascade grant revocation to every descendant generation trained/activated under this grant or affected dataset!
        for (const [genId, gen] of this.generations.entries()) {
          if (gen.lobby_id !== input.lobbyId || gen.project_id !== input.projectId) continue;
          if (
            gen.train_grant_id === input.grantId
            || gen.activate_grant_id === input.grantId
            || g.target_generation_id === genId
            || affectedDatasets.has(gen.dataset_id)
          ) {
            this.generations.set(genId, {
              ...gen,
              status: 'quarantined',
              quarantine_reason: `Grant "${input.grantId}" revoked: ${input.reason}`,
            });
            const agentKey = `${input.lobbyId}::${input.projectId}::${gen.agent_id}`;
            if (this.activeGenerationByAgent.get(agentKey) === genId) {
              this.activeGenerationByAgent.delete(agentKey);
            }
            quarantined.add(genId);
          }
        }
      }
    }
    if (input.sourceId) {
      this.withdrawnSources.add(`${input.lobbyId}::${input.projectId}::${input.sourceId}`);
      for (const [dsId, entry] of this.manifests.entries()) {
        if (entry.manifest.lobby_id !== input.lobbyId || entry.manifest.project_id !== input.projectId) continue;
        if (entry.rows.some((r) => r.source_id === input.sourceId)) {
          if (!entry.manifest.withdrawn_sources.includes(input.sourceId)) {
            entry.manifest.withdrawn_sources.push(input.sourceId);
          }
          affectedDatasets.add(dsId);
        }
      }
      for (const [genId, gen] of this.generations.entries()) {
        if (gen.lobby_id !== input.lobbyId || gen.project_id !== input.projectId) continue;
        if (gen.source_item_ids.includes(input.sourceId) || affectedDatasets.has(gen.dataset_id)) {
          this.generations.set(genId, {
            ...gen,
            status: 'quarantined',
            quarantine_reason: `Source "${input.sourceId}" withdrawn: ${input.reason}`,
          });
          const agentKey = `${input.lobbyId}::${input.projectId}::${gen.agent_id}`;
          if (this.activeGenerationByAgent.get(agentKey) === genId) {
            this.activeGenerationByAgent.delete(agentKey);
          }
          quarantined.add(genId);
        }
      }
    }
    this.notifyChanged();
    return {
      grant_found: grantFound,
      quarantined_generation_ids: [...quarantined],
      affected_dataset_ids: [...affectedDatasets],
    };
  }

  listManifests(lobbyId: string, projectId: string): ProjectForgeDatasetManifest[] {
    return [...this.manifests.values()]
      .filter((e) => e.manifest.lobby_id === lobbyId && e.manifest.project_id === projectId)
      .map((e) => structuredClone(e.manifest));
  }

  listGenerations(lobbyId: string, projectId: string): ProjectForgeModelGeneration[] {
    return [...this.generations.values()]
      .filter((g) => g.lobby_id === lobbyId && g.project_id === projectId)
      .map((g) => structuredClone(g));
  }

  getActiveGenerationId(lobbyId: string, projectId: string, agentId: string): string | null {
    return this.activeGenerationByAgent.get(`${lobbyId}::${projectId}::${agentId}`) ?? null;
  }
}
