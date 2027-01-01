// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 48 / Sprint 48.0.3 — Verifiable Project Delivery Record (`schema_version: "1.0"`).
 *
 * Secret-scrubbed, hash-chained delivery witness linking `audit-bundle.ts`,
 * `execution-attestation.ts`, `decision-receipts.ts`, and `task-verifiers.ts` records
 * to answer all six operator and external-reviewer accountability questions:
 *   1. What did we agree to? (`agreement`)
 *   2. Who did what? (`actors` — separating account, model ID, and display name)
 *   3. What changed? (`changes` — base SHA, PR head, tested tree digest, reviewed selection digest, Draft PR)
 *   4. What passed? (`checks` — explicit provenance distinguishing aos_verified/ci_observed/worker_reported)
 *   5. What did it cost? (`cost_breakdown` — confirmed/reserved/estimated/unresolved by unit category)
 *   6. What remains open? (`open_items` — remaining merge/release authority, exclusions, stale checks)
 */

import { createHash, randomUUID } from 'node:crypto';
import { redactSensitiveText } from './guardrails.js';
import type { VerificationProvenance } from './project-orchestration.js';

export const DELIVERY_RECORD_SCHEMA_VERSION = '1.0' as const;
export const DELIVERY_RECORD_V1_1_SCHEMA_VERSION = '1.1' as const;
export const DELIVERY_RECORD_V1_DOMAIN_PREFIX = 'agent-os-delivery-record-v1:' as const;
export const DELIVERY_RECORD_V1_1_DOMAIN_PREFIX = 'agent-os-delivery-record-v1.1:' as const;
export const DELIVERY_VOTE_V1_1_DOMAIN_PREFIX = 'agent-os-delivery-vote-v1.1:' as const;

export type DeliveryV11ExtensionKey =
  | 'actor_migrations'
  | 'swarm_protocol_consensus'
  | 'local_compositor_provenance';

export interface DeliveryActorMigrationEntry {
  migration_id: string;
  actor_id: string;
  checkpoint_generation: number;
  checkpoint_sha256: string;
  prev_checkpoint_sha256: string | null;
  base_revision: string;
  source_worker_id: string;
  target_worker_id: string;
  file_manifest_sha256: string;
  restored_manifest_sha256: string;
  cleanup_canary_scan_result: 'passed' | 'failed' | 'quarantined';
  observed_at: string;
  assertion_scope: 'producer_recorded_evidence';
}

export interface DeliverySwarmVoteEntry {
  vote_id: string;
  voter_principal_id: string;
  option: string;
  round_tuple_digest: string;
  vote_digest: string;
  voter_public_key_hex: string;
  signature: string;
}

export interface DeliverySwarmConsensusProof {
  protocol_kind: 'hierarchical' | 'peer_to_peer' | 'adversarial_debate' | 'self_organizing';
  round_id: string;
  round_tuple_digest: string;
  message_log_root_digest: string;
  send_budget_used: number;
  send_budget_cap: number;
  quorum_required: number;
  vote_count: number;
  outcome: 'decided' | 'tie' | 'no_quorum' | 'timeout' | 'dissent';
  winning_option: string | null;
  judge_principal_id: string | null;
  votes: DeliverySwarmVoteEntry[];
}

export interface DeliveryLocalCompositorEngineEntry {
  engine_id: string;
  family: 'ollama' | 'lmstudio' | 'llamacpp' | 'vllm' | 'sglang' | 'mlx' | 'unsloth';
  model_id: string;
  verified_enrollment: boolean;
}

export interface DeliveryLocalCompositorHardwareTuple {
  host_os: string;
  arch: string;
  device_label: string;
  unified_memory_counted_once: true;
  no_universal_chip_claim: true;
  gpu_vram_telemetry: 'measured' | 'unavailable';
}

export interface DeliveryLocalCompositorProvenance {
  gateway_mode: 'loopback_only' | 'lan_authenticated';
  local_only_enforced: boolean;
  engines: DeliveryLocalCompositorEngineEntry[];
  tiered_routing_used: boolean;
  draft_attempts: number;
  target_verifier_rollbacks: number;
  first_verified_token_ms: number | null;
  draft_generation_ms: number | null;
  hardware_tuple: DeliveryLocalCompositorHardwareTuple;
}

const DELIVERY_FORBIDDEN_KEY_RE =
  /(api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token|refresh[_-]?token|bearer|vault|credential|signing[_-]?key|authorization|mnemonic|wallet[_-]?seed)/i;

const DELIVERY_SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
];

export type DeliveryExecutionLocation = 'desktop_local' | 'hosted_text' | 'paired_node';

export interface DeliveryActorIdentity {
  account_id: string;
  agent_id: string;
  model_id: string;
  display_name: string;
  runtime_profile?: string;
}

export interface DeliveryCheckEntry {
  check_id: string;
  name: string;
  provenance: VerificationProvenance | 'independent_reproduction';
  runner_id: string;
  attempt_id: string;
  observed_at: string;
  verdict: 'passed' | 'failed' | 'timed_out' | 'skipped';
  evidence_digest: string;
}

export interface DeliveryCostUnit {
  category: 'subscription_quota' | 'metered_api' | 'compute' | 'wallet_transfer';
  amount_usd: number | null;
  freshness: 'reported' | 'estimated' | 'stale' | 'unavailable';
  unit_label: string;
}

export interface DeliveryOpenItem {
  kind: 'merge_authority' | 'exclusion' | 'stale_check' | 'redaction_omission' | 'recovery';
  summary: string;
  required_authority?: string;
}

export interface ProjectDeliveryRecord {
  schema_version: typeof DELIVERY_RECORD_SCHEMA_VERSION;
  delivery_record_id: string;
  created_at: string;
  agreement: {
    project_id: string;
    task_id: string;
    operation_id: string;
    assignment_revision: number;
    input_digest: string;
    acceptance_checks: string[];
    allowed_scope: string[];
    owner_id: string;
    budget_ceiling_usd: number;
    expires_at: string | null;
  };
  actors: {
    attempt_id: string;
    worker: DeliveryActorIdentity;
    reviewer: DeliveryActorIdentity | null;
    execution_location: DeliveryExecutionLocation;
    decision_receipt_digests: string[];
  };
  changes: {
    base_sha: string;
    pr_head_sha: string | null;
    tested_tree_sha256: string;
    reviewed_selection_digest: string;
    selected_files: string[];
    pr_number: number | null;
    pr_url: string | null;
    pr_draft: boolean;
    merged_sha: string | null;
  };
  checks: DeliveryCheckEntry[];
  cost_breakdown: {
    confirmed_usd: number;
    reserved_usd: number;
    estimated_usd: number;
    unresolved_usd: number;
    units: DeliveryCostUnit[];
  };
  open_items: DeliveryOpenItem[];
  linked_audit_bundle_sha256: string | null;
  linked_attestation_digest: string | null;
  record_sha256: string;
}

export interface BuildDeliveryRecordInput {
  delivery_record_id?: string;
  created_at?: string;
  agreement: ProjectDeliveryRecord['agreement'];
  actors: ProjectDeliveryRecord['actors'];
  changes: ProjectDeliveryRecord['changes'];
  checks: DeliveryCheckEntry[];
  cost_breakdown: ProjectDeliveryRecord['cost_breakdown'];
  open_items?: DeliveryOpenItem[];
  linked_audit_bundle_sha256?: string | null;
  linked_attestation_digest?: string | null;
}

function stableCanonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.keys(item as Record<string, unknown>)
          .sort()
          .map((k) => [k, (item as Record<string, unknown>)[k]]),
      );
    }
    return item;
  });
}

function scrubString(val: string): string {
  let text = redactSensitiveText(val).text;
  for (const pat of DELIVERY_SECRET_VALUE_PATTERNS) {
    const flags = pat.flags.includes('g') ? pat.flags : `${pat.flags}g`;
    text = text.replace(new RegExp(pat.source, flags), '[REDACTED]');
  }
  return text;
}

function scrubValue<T>(value: T): T {
  if (typeof value === 'string') return scrubString(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => scrubValue(v)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (DELIVERY_FORBIDDEN_KEY_RE.test(k)) continue;
      out[k] = scrubValue(v);
    }
    return out as T;
  }
  return value;
}

function detectLeakedSecrets(value: unknown, path: string, errors: string[]): void {
  if (typeof value === 'string') {
    for (const pat of DELIVERY_SECRET_VALUE_PATTERNS) {
      if (pat.test(value)) {
        errors.push(`SECRET_MATERIAL_DETECTED at ${path}`);
        return;
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => detectLeakedSecrets(v, `${path}[${i}]`, errors));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (DELIVERY_FORBIDDEN_KEY_RE.test(k)) {
        errors.push(`FORBIDDEN_SECRET_KEY at ${path}.${k}`);
        continue;
      }
      detectLeakedSecrets(v, `${path}.${k}`, errors);
    }
  }
}

export interface ProjectDeliveryRecordV11 extends Omit<ProjectDeliveryRecord, 'schema_version' | 'agreement'> {
  schema_version: typeof DELIVERY_RECORD_V1_1_SCHEMA_VERSION;
  agreement: ProjectDeliveryRecord['agreement'] & {
    required_v1_1_extensions?: DeliveryV11ExtensionKey[];
  };
  actor_migrations?: DeliveryActorMigrationEntry[];
  swarm_protocol_consensus?: DeliverySwarmConsensusProof;
  local_compositor_provenance?: DeliveryLocalCompositorProvenance;
}

export interface BuildDeliveryRecordV11Input extends Omit<BuildDeliveryRecordInput, 'agreement'> {
  agreement: ProjectDeliveryRecordV11['agreement'];
  actor_migrations?: DeliveryActorMigrationEntry[];
  swarm_protocol_consensus?: DeliverySwarmConsensusProof;
  local_compositor_provenance?: DeliveryLocalCompositorProvenance;
}

export type AnyProjectDeliveryRecord = ProjectDeliveryRecord | ProjectDeliveryRecordV11;

export function computeDeliveryRecordDigest(recordWithoutDigest: Omit<ProjectDeliveryRecord, 'record_sha256'>): string {
  return createHash('sha256')
    .update(`${DELIVERY_RECORD_V1_DOMAIN_PREFIX}${stableCanonicalJson(recordWithoutDigest)}`, 'utf8')
    .digest('hex');
}

export function computeDeliveryRecordDigestV11(
  recordWithoutDigest: Omit<ProjectDeliveryRecordV11, 'record_sha256'>,
): string {
  return createHash('sha256')
    .update(`${DELIVERY_RECORD_V1_1_DOMAIN_PREFIX}${stableCanonicalJson(recordWithoutDigest)}`, 'utf8')
    .digest('hex');
}

export function computeDeliveryVoteSigningInputV11(vote: {
  vote_id: string;
  voter_principal_id: string;
  option: string;
  round_tuple_digest: string;
}): string {
  return `${DELIVERY_VOTE_V1_1_DOMAIN_PREFIX}${stableCanonicalJson({
    option: vote.option,
    round_tuple_digest: vote.round_tuple_digest,
    vote_id: vote.vote_id,
    voter_principal_id: vote.voter_principal_id,
  })}`;
}

export function computeDeliveryVoteDigestV11(vote: {
  vote_id: string;
  voter_principal_id: string;
  option: string;
  round_tuple_digest: string;
}): string {
  return createHash('sha256').update(computeDeliveryVoteSigningInputV11(vote), 'utf8').digest('hex');
}

/**
 * Builds a canonical, secret-scrubbed, hash-bound Delivery Record v1.1 (`spec/v1.1/delivery-record-v1.1.md`).
 */
export function buildDeliveryRecordV11(input: BuildDeliveryRecordV11Input): ProjectDeliveryRecordV11 {
  const defaultOpenItems: DeliveryOpenItem[] = [...(input.open_items ?? [])];
  if (input.changes.pr_draft && !input.changes.merged_sha) {
    if (!defaultOpenItems.some((item) => item.kind === 'merge_authority')) {
      defaultOpenItems.push({
        kind: 'merge_authority',
        summary: 'Draft PR opened; human review and explicit repository merge authority remain required.',
        required_authority: 'human_repo_maintainer',
      });
    }
  }

  const rawBody: Omit<ProjectDeliveryRecordV11, 'record_sha256'> = {
    schema_version: DELIVERY_RECORD_V1_1_SCHEMA_VERSION,
    delivery_record_id: input.delivery_record_id ?? `delrec_${randomUUID().replace(/-/g, '')}`,
    created_at: input.created_at ?? new Date().toISOString(),
    agreement: structuredClone(input.agreement),
    actors: structuredClone(input.actors),
    changes: structuredClone(input.changes),
    checks: structuredClone(input.checks),
    cost_breakdown: structuredClone(input.cost_breakdown),
    open_items: defaultOpenItems,
    linked_audit_bundle_sha256: input.linked_audit_bundle_sha256 ?? null,
    linked_attestation_digest: input.linked_attestation_digest ?? null,
  };
  if (input.actor_migrations !== undefined) {
    rawBody.actor_migrations = structuredClone(input.actor_migrations);
  }
  if (input.swarm_protocol_consensus !== undefined) {
    rawBody.swarm_protocol_consensus = structuredClone(input.swarm_protocol_consensus);
  }
  if (input.local_compositor_provenance !== undefined) {
    rawBody.local_compositor_provenance = structuredClone(input.local_compositor_provenance);
  }

  const scrubbedBody = scrubValue(rawBody);
  const record_sha256 = computeDeliveryRecordDigestV11(scrubbedBody);
  return {
    ...scrubbedBody,
    record_sha256,
  };
}

/**
 * Builds a canonical, secret-scrubbed, hash-bound Delivery Record v1.0.
 */
export function buildDeliveryRecord(input: BuildDeliveryRecordInput): ProjectDeliveryRecord {
  const defaultOpenItems: DeliveryOpenItem[] = [...(input.open_items ?? [])];
  if (input.changes.pr_draft && !input.changes.merged_sha) {
    if (!defaultOpenItems.some((item) => item.kind === 'merge_authority')) {
      defaultOpenItems.push({
        kind: 'merge_authority',
        summary: 'Draft PR opened; human review and explicit repository merge authority remain required.',
        required_authority: 'human_repo_maintainer',
      });
    }
  }

  const scrubbedBody: Omit<ProjectDeliveryRecord, 'record_sha256'> = scrubValue({
    schema_version: DELIVERY_RECORD_SCHEMA_VERSION,
    delivery_record_id: input.delivery_record_id ?? `delrec_${randomUUID().replace(/-/g, '')}`,
    created_at: input.created_at ?? new Date().toISOString(),
    agreement: structuredClone(input.agreement),
    actors: structuredClone(input.actors),
    changes: structuredClone(input.changes),
    checks: structuredClone(input.checks),
    cost_breakdown: structuredClone(input.cost_breakdown),
    open_items: defaultOpenItems,
    linked_audit_bundle_sha256: input.linked_audit_bundle_sha256 ?? null,
    linked_attestation_digest: input.linked_attestation_digest ?? null,
  });

  const record_sha256 = computeDeliveryRecordDigest(scrubbedBody);
  return {
    ...scrubbedBody,
    record_sha256,
  };
}

export interface DeliveryRecordVerificationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  authoritativeChecksCount: number;
  workerReportedOnlyCount: number;
}

/**
 * Fail-closed integrity & provenance verifier for Delivery Record v1.0.
 */
export function verifyDeliveryRecordIntegrity(record: ProjectDeliveryRecord): DeliveryRecordVerificationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!record || typeof record !== 'object') {
    return { valid: false, errors: ['INVALID_DELIVERY_RECORD'], warnings, authoritativeChecksCount: 0, workerReportedOnlyCount: 0 };
  }
  if (record.schema_version !== DELIVERY_RECORD_SCHEMA_VERSION) {
    errors.push(`UNSUPPORTED_SCHEMA_VERSION: expected "${DELIVERY_RECORD_SCHEMA_VERSION}", got "${String((record as any).schema_version)}"`);
  }

  detectLeakedSecrets(record, 'delivery_record', errors);

  const { record_sha256, ...body } = record;
  const expectedDigest = computeDeliveryRecordDigest(body);
  if (!record_sha256 || record_sha256 !== expectedDigest) {
    errors.push('RECORD_DIGEST_MISMATCH: Delivery Record bytes were modified after issuance.');
  }

  if (record.actors?.reviewer && record.actors.worker && record.actors.reviewer.agent_id === record.actors.worker.agent_id) {
    errors.push('SELF_REVIEW_FORBIDDEN: Worker and reviewer identities cannot be identical.');
  }

  if (record.changes?.tested_tree_sha256 !== record.changes?.reviewed_selection_digest) {
    errors.push('SELECTION_DIGEST_MISMATCH: reviewed_selection_digest does not match tested_tree_sha256.');
  }

  let authoritativeChecksCount = 0;
  let workerReportedOnlyCount = 0;
  for (const c of record.checks ?? []) {
    if (c.provenance === 'aos_verified' || c.provenance === 'ci_observed' || c.provenance === 'independent_reproduction') {
      if (c.verdict === 'passed') authoritativeChecksCount++;
    } else {
      workerReportedOnlyCount++;
      warnings.push(`Check "${c.name}" has non-authoritative provenance "${c.provenance}".`);
    }
  }
  if (authoritativeChecksCount === 0) {
    errors.push('NO_AUTHORITATIVE_CHECKS: Delivery Record contains no passing aos_verified or ci_observed check.');
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    authoritativeChecksCount,
    workerReportedOnlyCount,
  };
}
