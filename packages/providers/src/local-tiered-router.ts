// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 60 / Sprint 60.0.2 (`V9-19`) — Tiered Local Routing with Exact Target-Verifier
 * Rollback Safety & Open Prefix/KV-Continuity Adapter Bridge (`@agent-os/providers`).
 *
 * Security & honesty invariants:
 * - Fast small-model drafts (text, tool calls, structured JSON) remain strictly PRIVATE
 *   until the trusted large target-verifier confirms them. Mismatches or draft errors discard
 *   the draft cleanly and fall back to the trusted target path BEFORE any downstream effect.
 * - Open Prefix/KV-Continuity adapter interface supports graceful exact-prefix-ordered fallback
 *   on unmodified engines (`exact_prefix_fallback` / `unsupported`) while preserving the trusted
 *   target path whenever a cache entry is missing, corrupted, or unusable.
 * - Cache entries are strictly isolated by canonical SHA-256 digest of the 8-tuple:
 *     (tenant, project, principal, policyEpoch, model, tokenizer, parameters, exactOrderedInput)
 *   and immediately invalidated on revocation, policy epoch rotation, or model change.
 *   Zero cross-tenant exposure and zero cached authority reuse (`authorityIncluded: false`).
 * - Measures real host timings recording `firstVerifiedTokenMs` strictly SEPARATELY from
 *   `draftGenerationMs`, real `tokensPerSec`, real `peakRssBytes`, honest `gpuMemoryStatus`
 *   (`unavailable` unless a live sensor is supplied), `sharedMemoryCountedOnce: true`, and
 *   `noUniversalChipClaim: true`.
 */

import { createHash, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { LocalCompositorError, type LocalEngineFamily, type PrefixKvAdapterStatus } from './local-inference-compositor.js';

export interface PrefixKvIsolationTuple {
  tenant: string;
  project: string;
  principal: string;
  policyEpoch: string;
  model: string;
  tokenizer: string;
  parameters: Record<string, string | number | boolean | null>;
  exactOrderedInput: readonly string[];
}

export interface PrefixKvCacheEntry {
  isolationKey: string;
  slotHandle: string;
  prefixDigest: string;
  tenant: string;
  project: string;
  principal: string;
  policyEpoch: string;
  model: string;
  tokenizer: string;
  createdAtMs: number;
  /** Cache entries carry ZERO authorization grants, tokens, or policy approvals. */
  authorityIncluded: false;
}

export interface PrefixKvLookupResult {
  hit: boolean;
  adapterStatus: PrefixKvAdapterStatus;
  reason:
    | 'cache_hit'
    | 'cache_miss'
    | 'prefix_mismatch'
    | 'revoked_principal'
    | 'policy_epoch_changed'
    | 'model_changed'
    | 'adapter_fallback'
    | 'adapter_unsupported'
    | 'adapter_error';
  isolationKey: string;
  slotHandle: string | null;
}

export interface PrefixKvContinuityAdapter {
  readonly adapterId: string;
  readonly engineFamily: LocalEngineFamily;
  readonly status: PrefixKvAdapterStatus;
  lookup(tuple: PrefixKvIsolationTuple): Promise<PrefixKvLookupResult>;
  store(tuple: PrefixKvIsolationTuple, slotHandle: string): Promise<PrefixKvCacheEntry | null>;
  invalidatePrincipal(tenant: string, principal: string): number;
  invalidatePolicyEpoch(tenant: string, project: string, newActivePolicyEpoch: string): number;
  invalidateModel(model: string): number;
  invalidateTenant(tenant: string): number;
  revokePrincipal(tenant: string, principal: string): number;
  size(): number;
}

export interface LocalToolCallProposal {
  name: string;
  argumentsJson: string;
}

export interface CandidateTurnOutput {
  text: string;
  structuredJson?: Record<string, unknown> | null;
  toolCalls?: LocalToolCallProposal[];
  tokenCount: number;
  engineId: string;
  model: string;
  /** Never exposed before verification. */
  privateDraft: boolean;
  cacheSlotHandle?: string;
}

export interface VerifiedTurnOutput {
  text: string;
  structuredJson: Record<string, unknown> | null;
  toolCalls: LocalToolCallProposal[];
  tokenCount: number;
  engineId: string;
  model: string;
  verifiedByTarget: true;
  outputDigest: string;
}

export interface TieredTurnSpec {
  isolation: PrefixKvIsolationTuple;
  complexity: 'trivial' | 'standard' | 'heavy';
  forceTargetOnly?: boolean;
  requiredSchema?: {
    requiredKeys?: string[];
    allowedToolNames?: string[];
  };
  /** Downstream side-effect callback: MUST ONLY run after target verification succeeds. */
  onDownstreamEffect?: (verified: VerifiedTurnOutput) => void;
}

export interface TargetVerifierDecision {
  approved: boolean;
  reason: string;
}

export interface TieredModelDriver {
  engineId: string;
  family: LocalEngineFamily;
  model: string;
  generate(input: {
    tuple: PrefixKvIsolationTuple;
    slotHandle: string | null;
    role: 'draft_small' | 'target_large';
  }): Promise<CandidateTurnOutput>;
}

export interface TargetVerifierFn {
  (input: {
    tuple: PrefixKvIsolationTuple;
    draft: CandidateTurnOutput;
    requiredSchema?: TieredTurnSpec['requiredSchema'];
  }): Promise<TargetVerifierDecision> | TargetVerifierDecision;
}

export interface MeasuredLocalTuple {
  tupleId: string;
  evidenceClass: 'ci_fixture' | 'native_candidate' | 'owner_hardware';
  platform: string;
  arch: string;
  engineId: string;
  model: string;
  /** Strictly recorded separately from `firstVerifiedTokenMs` (null when target-direct). */
  draftGenerationMs: number | null;
  /** Real wall-clock ms until the FIRST VERIFIED output is confirmed by target-verifier. */
  firstVerifiedTokenMs: number;
  tokensPerSec: number;
  peakRssBytes: number;
  gpuMemoryStatus: 'measured' | 'unavailable';
  peakVramMb: number | null;
  rollbackCount: number;
  sharedMemoryCountedOnce: true;
  noUniversalChipClaim: true;
}

export interface TieredTurnResult {
  path:
    | 'draft_verified'
    | 'target_direct'
    | 'target_rollback_after_draft_mismatch'
    | 'target_fallback_after_draft_error';
  output: VerifiedTurnOutput;
  draftAttempted: boolean;
  draftDiscarded: boolean;
  rollbackReason: string | null;
  downstreamEffectsDuringDraft: 0;
  downstreamEffectsAfterVerify: number;
  cacheLookup: PrefixKvLookupResult;
  measuredTuple: MeasuredLocalTuple;
}

function canonicalizeValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map((v) => canonicalizeValue(v));
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      out[key] = canonicalizeValue((val as Record<string, unknown>)[key]);
    }
    return out;
  }
  return val;
}

function validateIsolationTuple(tuple: PrefixKvIsolationTuple): void {
  const requiredStrings: Array<[string, string]> = [
    ['tenant', tuple.tenant],
    ['project', tuple.project],
    ['principal', tuple.principal],
    ['policyEpoch', tuple.policyEpoch],
    ['model', tuple.model],
    ['tokenizer', tuple.tokenizer],
  ];
  for (const [label, value] of requiredStrings) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new LocalCompositorError(
        'INVALID_ISOLATION_TUPLE',
        400,
        `Prefix/KV isolation tuple requires non-empty '${label}'.`,
      );
    }
  }
  if (!tuple.parameters || typeof tuple.parameters !== 'object' || Array.isArray(tuple.parameters) ||
      Object.values(tuple.parameters).some(v => v !== null && typeof v !== 'boolean' &&
        typeof v !== 'string' && !Number.isFinite(v)) ||
      !Array.isArray(tuple.exactOrderedInput) || tuple.exactOrderedInput.length === 0 ||
      [...tuple.exactOrderedInput].some(v => typeof v !== 'string')) {
    throw new LocalCompositorError(
      'INVALID_ISOLATION_TUPLE',
      400,
      'Prefix/KV isolation tuple requires scalar parameters and non-empty ordered string input.',
    );
  }
}

/**
 * Computes the strict canonical SHA-256 isolation key over ALL 8 mandatory isolation axes:
 * `(tenant, project, principal, policyEpoch, model, tokenizer, parameters, exactOrderedInput)`.
 * Array order in `exactOrderedInput` is strictly preserved so reordered prompts never collide.
 */
export function computePrefixKvIsolationKey(tuple: PrefixKvIsolationTuple): string {
  validateIsolationTuple(tuple);
  const canonicalPayload = JSON.stringify({
    tenant: tuple.tenant,
    project: tuple.project,
    principal: tuple.principal,
    policyEpoch: tuple.policyEpoch,
    model: tuple.model,
    tokenizer: tuple.tokenizer,
    parameters: canonicalizeValue(tuple.parameters ?? {}),
    exactOrderedInput: [...tuple.exactOrderedInput],
  });
  return createHash('sha256').update(`prefix-kv-v1:${canonicalPayload}`, 'utf8').digest('hex');
}

function computePrefixDigest(exactOrderedInput: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify([...exactOrderedInput]), 'utf8').digest('hex');
}

/**
 * Native Prefix/KV-Continuity adapter with strict 8-key isolation and immediate revocation/epoch
 * invalidation (used by KV-capable engines such as `llamacpp`, `vllm`, `sglang`).
 */
export class InMemoryPrefixKvAdapter implements PrefixKvContinuityAdapter {
  public readonly adapterId: string;
  public readonly engineFamily: LocalEngineFamily;
  public readonly status: PrefixKvAdapterStatus = 'supported';
  private readonly entries = new Map<string, PrefixKvCacheEntry>();
  private readonly revokedPrincipals = new Set<string>();
  private readonly activePolicyEpochByProject = new Map<string, string>();
  private readonly maxEntries: number;
  private readonly nowMs: () => number;

  constructor(opts: {
    adapterId?: string;
    engineFamily: LocalEngineFamily;
    maxEntries?: number;
    nowMs?: () => number;
  }) {
    this.adapterId = opts.adapterId ?? `prefix-kv-${opts.engineFamily}`;
    this.engineFamily = opts.engineFamily;
    this.maxEntries = Math.max(8, Math.min(10_000, opts.maxEntries ?? 512));
    this.nowMs = opts.nowMs ?? (() => Date.now());
  }

  private principalKey(tenant: string, principal: string): string {
    return JSON.stringify([tenant, principal]);
  }

  private projectKey(tenant: string, project: string): string {
    return JSON.stringify([tenant, project]);
  }

  public async lookup(tuple: PrefixKvIsolationTuple): Promise<PrefixKvLookupResult> {
    const isolationKey = computePrefixKvIsolationKey(tuple);
    if (this.revokedPrincipals.has(this.principalKey(tuple.tenant, tuple.principal))) {
      this.entries.delete(isolationKey);
      return {
        hit: false,
        adapterStatus: this.status,
        reason: 'revoked_principal',
        isolationKey,
        slotHandle: null,
      };
    }

    const activeEpoch = this.activePolicyEpochByProject.get(this.projectKey(tuple.tenant, tuple.project));
    if (activeEpoch && activeEpoch !== tuple.policyEpoch) {
      this.entries.delete(isolationKey);
      return {
        hit: false,
        adapterStatus: this.status,
        reason: 'policy_epoch_changed',
        isolationKey,
        slotHandle: null,
      };
    }

    const found = this.entries.get(isolationKey);
    if (found) {
      // Defensive secondary check of exact scope & prefix digest
      const expectedPrefixDigest = computePrefixDigest(tuple.exactOrderedInput);
      if (
        found.tenant === tuple.tenant &&
        found.project === tuple.project &&
        found.principal === tuple.principal &&
        found.policyEpoch === tuple.policyEpoch &&
        found.model === tuple.model &&
        found.tokenizer === tuple.tokenizer &&
        found.prefixDigest === expectedPrefixDigest
      ) {
        return {
          hit: true,
          adapterStatus: this.status,
          reason: 'cache_hit',
          isolationKey,
          slotHandle: found.slotHandle,
        };
      }
      this.entries.delete(isolationKey);
    }

    // Derive diagnostics from the bounded live cache. Invalidation also removes prefix history.
    const digest = computePrefixDigest(tuple.exactOrderedInput);
    const reason = [...this.entries.values()].some(e =>
      e.tenant === tuple.tenant && e.project === tuple.project && e.principal === tuple.principal &&
      e.policyEpoch === tuple.policyEpoch && e.model === tuple.model && e.tokenizer === tuple.tokenizer &&
      e.prefixDigest !== digest) ? 'prefix_mismatch' : 'cache_miss';
    return {
      hit: false,
      adapterStatus: this.status,
      reason,
      isolationKey,
      slotHandle: null,
    };
  }

  public async store(tuple: PrefixKvIsolationTuple, slotHandle: string): Promise<PrefixKvCacheEntry | null> {
    const isolationKey = computePrefixKvIsolationKey(tuple);
    if (this.revokedPrincipals.has(this.principalKey(tuple.tenant, tuple.principal))) {
      return null;
    }
    const activeEpoch = this.activePolicyEpochByProject.get(this.projectKey(tuple.tenant, tuple.project));
    if (activeEpoch && activeEpoch !== tuple.policyEpoch) {
      return null;
    }
    if (!activeEpoch) {
      this.activePolicyEpochByProject.set(this.projectKey(tuple.tenant, tuple.project), tuple.policyEpoch);
    }

    if (this.entries.size >= this.maxEntries && !this.entries.has(isolationKey)) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey) this.entries.delete(oldestKey);
    }

    const prefixDigest = computePrefixDigest(tuple.exactOrderedInput);
    const entry: PrefixKvCacheEntry = {
      isolationKey,
      slotHandle,
      prefixDigest,
      tenant: tuple.tenant,
      project: tuple.project,
      principal: tuple.principal,
      policyEpoch: tuple.policyEpoch,
      model: tuple.model,
      tokenizer: tuple.tokenizer,
      createdAtMs: this.nowMs(),
      authorityIncluded: false,
    };
    this.entries.set(isolationKey, entry);

    return { ...entry };
  }

  public revokePrincipal(tenant: string, principal: string): number {
    this.revokedPrincipals.add(this.principalKey(tenant, principal));
    return this.invalidatePrincipal(tenant, principal);
  }

  public invalidatePrincipal(tenant: string, principal: string): number {
    let removed = 0;
    for (const [k, v] of this.entries.entries()) {
      if (v.tenant === tenant && v.principal === principal) {
        this.entries.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  public invalidatePolicyEpoch(tenant: string, project: string, newActivePolicyEpoch: string): number {
    this.activePolicyEpochByProject.set(this.projectKey(tenant, project), newActivePolicyEpoch);
    let removed = 0;
    for (const [k, v] of this.entries.entries()) {
      if (v.tenant === tenant && v.project === project && v.policyEpoch !== newActivePolicyEpoch) {
        this.entries.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  public invalidateModel(model: string): number {
    let removed = 0;
    for (const [k, v] of this.entries.entries()) {
      if (v.model === model) {
        this.entries.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  public invalidateTenant(tenant: string): number {
    let removed = 0;
    for (const [k, v] of this.entries.entries()) {
      if (v.tenant === tenant) {
        this.entries.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  public size(): number {
    return this.entries.size;
  }
}

/**
 * Graceful exact-prefix-ordered fallback adapter for unmodified engines (`ollama`, `lmstudio`,
 * `unsloth`) that do not expose native KV-slot continuation handles.
 */
export class ExactPrefixFallbackAdapter implements PrefixKvContinuityAdapter {
  public readonly adapterId: string;
  public readonly engineFamily: LocalEngineFamily;
  public readonly status: PrefixKvAdapterStatus = 'exact_prefix_fallback';

  constructor(engineFamily: LocalEngineFamily) {
    this.adapterId = `prefix-kv-fallback-${engineFamily}`;
    this.engineFamily = engineFamily;
  }

  public async lookup(tuple: PrefixKvIsolationTuple): Promise<PrefixKvLookupResult> {
    const isolationKey = computePrefixKvIsolationKey(tuple);
    return {
      hit: false,
      adapterStatus: this.status,
      reason: 'adapter_fallback',
      isolationKey,
      slotHandle: null,
    };
  }

  public async store(): Promise<PrefixKvCacheEntry | null> {
    return null;
  }
  public invalidatePrincipal(): number {
    return 0;
  }
  public invalidatePolicyEpoch(): number {
    return 0;
  }
  public invalidateModel(): number {
    return 0;
  }
  public invalidateTenant(): number {
    return 0;
  }
  public revokePrincipal(): number {
    return 0;
  }
  public size(): number {
    return 0;
  }
}

/**
 * Explicitly labeled unsupported adapter (e.g. `mlx` without native KV-slot continuity).
 */
export class UnsupportedPrefixKvAdapter implements PrefixKvContinuityAdapter {
  public readonly adapterId: string;
  public readonly engineFamily: LocalEngineFamily;
  public readonly status: PrefixKvAdapterStatus = 'unsupported';

  constructor(engineFamily: LocalEngineFamily) {
    this.adapterId = `prefix-kv-unsupported-${engineFamily}`;
    this.engineFamily = engineFamily;
  }

  public async lookup(tuple: PrefixKvIsolationTuple): Promise<PrefixKvLookupResult> {
    const isolationKey = computePrefixKvIsolationKey(tuple);
    return {
      hit: false,
      adapterStatus: this.status,
      reason: 'adapter_unsupported',
      isolationKey,
      slotHandle: null,
    };
  }

  public async store(): Promise<PrefixKvCacheEntry | null> {
    return null;
  }
  public invalidatePrincipal(): number {
    return 0;
  }
  public invalidatePolicyEpoch(): number {
    return 0;
  }
  public invalidateModel(): number {
    return 0;
  }
  public invalidateTenant(): number {
    return 0;
  }
  public revokePrincipal(): number {
    return 0;
  }
  public size(): number {
    return 0;
  }
}

export function defaultStructuralDraftVerifier(input: {
  draft: CandidateTurnOutput;
  requiredSchema?: TieredTurnSpec['requiredSchema'];
}): TargetVerifierDecision {
  const { draft, requiredSchema } = input;
  if (typeof draft.text !== 'string' || !Number.isFinite(draft.tokenCount) || draft.tokenCount < 0 ||
      (draft.toolCalls != null && !Array.isArray(draft.toolCalls)) ||
      (draft.structuredJson != null && (typeof draft.structuredJson !== 'object' || Array.isArray(draft.structuredJson)))) {
    return { approved: false, reason: 'INVALID_CANDIDATE' };
  }
  if (requiredSchema?.requiredKeys && requiredSchema.requiredKeys.length > 0) {
    if (!draft.structuredJson || typeof draft.structuredJson !== 'object') {
      return { approved: false, reason: 'STRUCTURED_JSON_MISSING' };
    }
    for (const key of requiredSchema.requiredKeys) {
      if (!Object.prototype.hasOwnProperty.call(draft.structuredJson, key)) {
        return { approved: false, reason: `STRUCTURED_JSON_MISSING_KEY:${key}` };
      }
    }
  }
  if (draft.toolCalls && draft.toolCalls.length > 0) {
    const allowed = new Set(requiredSchema?.allowedToolNames ?? []);
    for (const call of draft.toolCalls) {
      if (!call || typeof call.name !== 'string' || !call.name.trim() || !allowed.has(call.name)) {
        return { approved: false, reason: 'DISALLOWED_TOOL_CALL' };
      }
      try {
        const args: unknown = JSON.parse(call.argumentsJson);
        if (!args || typeof args !== 'object' || Array.isArray(args)) return { approved: false, reason: 'INVALID_TOOL_ARGS' };
      } catch {
        return { approved: false, reason: `MALFORMED_TOOL_ARGS:${call.name}` };
      }
    }
  }
  return { approved: true, reason: 'STRUCTURAL_VERIFIED' };
}

export interface LocalTieredRouterOptions {
  smallDraftDriver?: TieredModelDriver;
  largeTargetDriver: TieredModelDriver;
  targetVerifier?: TargetVerifierFn;
  prefixKvAdapter?: PrefixKvContinuityAdapter;
  evidenceClass?: 'ci_fixture' | 'native_candidate' | 'owner_hardware';
  sampleGpuMemoryMb?: () => { peakVramMb: number; sensor: string } | null;
}

export class LocalTieredRouter {
  private readonly smallDraftDriver?: TieredModelDriver;
  private readonly largeTargetDriver: TieredModelDriver;
  private readonly targetVerifier?: TargetVerifierFn;
  private readonly prefixKvAdapter: PrefixKvContinuityAdapter;
  private readonly evidenceClass: 'ci_fixture' | 'native_candidate' | 'owner_hardware';
  private readonly sampleGpuMemoryMb?: () => { peakVramMb: number; sensor: string } | null;
  private readonly measuredTuples: MeasuredLocalTuple[] = [];
  private totalRollbacks = 0;

  constructor(opts: LocalTieredRouterOptions) {
    this.smallDraftDriver = opts.smallDraftDriver;
    this.largeTargetDriver = opts.largeTargetDriver;
    this.targetVerifier = opts.targetVerifier;
    this.prefixKvAdapter =
      opts.prefixKvAdapter ?? new ExactPrefixFallbackAdapter(opts.largeTargetDriver.family);
    this.evidenceClass = opts.evidenceClass ?? 'ci_fixture';
    this.sampleGpuMemoryMb = opts.sampleGpuMemoryMb;
  }

  public getPrefixKvAdapter(): PrefixKvContinuityAdapter {
    return this.prefixKvAdapter;
  }

  public getMeasuredTuples(): MeasuredLocalTuple[] {
    return this.measuredTuples.map((t) => ({ ...t }));
  }

  public getTotalRollbacks(): number {
    return this.totalRollbacks;
  }

  private sampleGpu(): { status: 'measured' | 'unavailable'; peakVramMb: number | null } {
    if (!this.sampleGpuMemoryMb) return { status: 'unavailable', peakVramMb: null };
    try {
      const sample = this.sampleGpuMemoryMb();
      if (sample && Number.isFinite(sample.peakVramMb) && sample.peakVramMb >= 0) {
        return { status: 'measured', peakVramMb: Number(sample.peakVramMb.toFixed(2)) };
      }
    } catch {
      // Honest degradation to unavailable
    }
    return { status: 'unavailable', peakVramMb: null };
  }

  private sealVerifiedOutput(candidate: CandidateTurnOutput): VerifiedTurnOutput {
    const structuredJson = structuredClone(candidate.structuredJson ?? null);
    const toolCalls = (candidate.toolCalls ?? []).map((t) => ({ ...t }));
    const outputDigest = createHash('sha256')
      .update(
        JSON.stringify({
          text: candidate.text,
          structuredJson,
          toolCalls,
          engineId: candidate.engineId,
          model: candidate.model,
        }),
        'utf8',
      )
      .digest('hex');
    return {
      text: candidate.text,
      structuredJson,
      toolCalls,
      tokenCount: candidate.tokenCount,
      engineId: candidate.engineId,
      model: candidate.model,
      verifiedByTarget: true,
      outputDigest,
    };
  }

  /**
   * Executes one turn with strict private-until-verified draft isolation and target-verifier
   * rollback safety. Preserves the trusted target path whenever a draft or cache is unusable.
   */
  public async routeTurn(spec: TieredTurnSpec): Promise<TieredTurnResult> {
    const isolation = structuredClone(spec.isolation);
    const requiredSchema = structuredClone(spec.requiredSchema);
    const isolationKey = computePrefixKvIsolationKey(isolation);
    if (isolation.model !== this.largeTargetDriver.model) {
      throw new LocalCompositorError('INVALID_ISOLATION_TUPLE', 400, 'Cache model must match the target model.');
    }
    const turnStart = performance.now();
    let peakRss = process.memoryUsage().rss;
    const adapter = this.prefixKvAdapter;
    let cacheLookup: PrefixKvLookupResult = {
      hit: false, reason: 'cache_miss', slotHandle: null, adapterStatus: adapter.status, isolationKey,
    };

    const useDraftPath = Boolean(
      this.smallDraftDriver && !spec.forceTargetOnly && spec.complexity !== 'heavy',
    );

    let draftAttempted = false;
    let draftDiscarded = false;
    let draftGenerationMs: number | null = null;
    let rollbackReason: string | null = null;
    let path: TieredTurnResult['path'] = 'target_direct';
    let finalVerified: VerifiedTurnOutput | null = null;
    let turnRollbacks = 0;

    let pendingDraft: CandidateTurnOutput | undefined;
    const rollback = (error: boolean) => {
      draftDiscarded = true;
      // Never propagate private payloads through error strings, tool names or verifier reasons.
      rollbackReason = error ? 'DRAFT_ERROR' : 'TARGET_VERIFIER_MISMATCH';
      turnRollbacks += 1;
      this.totalRollbacks += 1;
      path = error ? 'target_fallback_after_draft_error' : 'target_rollback_after_draft_mismatch';
    };
    if (useDraftPath && this.smallDraftDriver) {
      draftAttempted = true;
      const draftStart = performance.now();
      try {
        const draft = structuredClone(await this.smallDraftDriver.generate({
          tuple: structuredClone(isolation), slotHandle: null, role: 'draft_small',
        }));
        draftGenerationMs = Number(Math.max(0.01, performance.now() - draftStart).toFixed(3));
        peakRss = Math.max(peakRss, process.memoryUsage().rss);
        if (draft.privateDraft !== true || draft.model !== this.smallDraftDriver.model ||
            draft.engineId !== this.smallDraftDriver.engineId ||
            !defaultStructuralDraftVerifier({ draft, requiredSchema }).approved) {
          rollback(false);
        } else if (this.targetVerifier) {
          const decision = await this.targetVerifier(structuredClone({ tuple: isolation, draft, requiredSchema }));
          if (decision.approved === true) {
            finalVerified = this.sealVerifiedOutput(draft);
            path = 'draft_verified';
          } else rollback(false);
        } else {
          // A schema match alone is never a target confirmation.
          pendingDraft = draft;
        }
      } catch {
        draftGenerationMs ??= Number(Math.max(0.01, performance.now() - draftStart).toFixed(3));
        rollback(true);
      }
    }

    if (!finalVerified) {
      // Lookup only at the point of use, after any revocation during draft generation.
      try {
        const lookup = await adapter.lookup(structuredClone(isolation));
        if (lookup.isolationKey !== isolationKey || (lookup.hit && (!lookup.slotHandle ||
            lookup.reason !== 'cache_hit' || lookup.adapterStatus !== 'supported' ||
            adapter.status !== 'supported' || adapter.engineFamily !== this.largeTargetDriver.family))) {
          throw new Error('Unusable cache entry');
        }
        cacheLookup = { ...lookup, slotHandle: lookup.hit ? lookup.slotHandle : null };
      } catch {
        cacheLookup.reason = 'adapter_error';
      }
      const target = structuredClone(await this.largeTargetDriver.generate({
        tuple: structuredClone(isolation), slotHandle: cacheLookup.slotHandle, role: 'target_large',
      }));
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
      if (target.privateDraft !== false || target.model !== this.largeTargetDriver.model ||
          target.engineId !== this.largeTargetDriver.engineId ||
          !defaultStructuralDraftVerifier({ draft: target, requiredSchema }).approved) {
        throw new LocalCompositorError('INVALID_TARGET_OUTPUT', 422, 'Target output failed validation.');
      }
      if (pendingDraft) {
        const payload = (c: CandidateTurnOutput) => JSON.stringify([
          c.text, canonicalizeValue(c.structuredJson ?? null), canonicalizeValue(c.toolCalls ?? []),
        ]);
        if (payload(pendingDraft) === payload(target)) path = 'draft_verified';
        else rollback(false);
      }
      finalVerified = this.sealVerifiedOutput(target);
      if (!cacheLookup.hit && cacheLookup.reason !== 'adapter_error' && adapter.status === 'supported' &&
          adapter.engineFamily === this.largeTargetDriver.family) {
        // An actual backend provides its own handle. Synthetic slots are fixture-only.
        const slot = target.cacheSlotHandle ?? (this.evidenceClass === 'ci_fixture' ? `kv-slot-${randomBytes(6).toString('hex')}` : null);
        if (slot) {
          try { await adapter.store(structuredClone(isolation), slot); } catch { /* cache optional */ }
        }
      }
    }

    // Record firstVerifiedTokenMs strictly AFTER verification completes (separately from draftGenerationMs).
    const firstVerifiedTokenMs = Number(Math.max(0.01, performance.now() - turnStart).toFixed(3));
    const tokensPerSec = Number(
      ((finalVerified.tokenCount / Math.max(firstVerifiedTokenMs, 0.1)) * 1000).toFixed(2),
    );
    const gpu = this.sampleGpu();

    const measuredTuple: MeasuredLocalTuple = {
      tupleId: `tuple-${randomBytes(4).toString('hex')}`,
      evidenceClass: this.evidenceClass,
      platform: process.platform,
      arch: process.arch,
      engineId: finalVerified.engineId,
      model: finalVerified.model,
      draftGenerationMs,
      firstVerifiedTokenMs,
      tokensPerSec,
      peakRssBytes: peakRss,
      gpuMemoryStatus: gpu.status,
      peakVramMb: gpu.peakVramMb,
      rollbackCount: turnRollbacks,
      sharedMemoryCountedOnce: true,
      noUniversalChipClaim: true,
    };
    this.measuredTuples.push(measuredTuple);
    if (this.measuredTuples.length > 256) this.measuredTuples.shift();

    // 4. Fire downstream effect strictly AFTER verification (0 effects during draft).
    let downstreamEffectsAfterVerify = 0;
    if (spec.onDownstreamEffect) {
      spec.onDownstreamEffect(structuredClone(finalVerified));
      downstreamEffectsAfterVerify = 1;
    }

    return {
      path,
      output: finalVerified,
      draftAttempted,
      draftDiscarded,
      rollbackReason,
      downstreamEffectsDuringDraft: 0,
      downstreamEffectsAfterVerify,
      cacheLookup,
      measuredTuple,
    };
  }
}
