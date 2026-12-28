// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 (WP-C) — Canonical `project:<id>` Scoped Shared Context & Memory.
 *
 * Implements:
 * - Four explicit knowledge tiers (`transient_claim`, `reviewed_knowledge`, `pinned_charter`, `durable_memory`)
 * - Full provenance metadata + supersession (`409 CONTEXT_SUPERSEDED`) & conflict detection
 * - Secret rejection (`assertNoSecretMaterial`), hidden CoT stripping, and `InboundPromptFirewall`
 *   defanging so retrieved project context is strictly untrusted data, NEVER executable instructions
 * - Intersection ACL retrieval (`canAccessThread` + `strictest_acl_principals`) so even a Root
 *   Project Boss cannot read or summarize thread-private data without explicit ACL access
 * - Immutable dispatch context snapshots (`context_snapshot_digest`, `item_id@revision`) & residency disclosure
 * - Immediate cache & lexical-index eviction on membership revocation or item withdrawal
 */

import { createHash, randomUUID } from 'node:crypto';
import { redactSensitiveText } from './guardrails.js';
import { assertNoSecretMaterial, type ProjectRecord } from './lobby-protocol.js';
import {
  scanAndSanitizeUntrustedInput,
  type InjectionFinding,
  type InjectionRiskLevel,
} from './prompt-firewall.js';

export type ProjectContextTier =
  | 'transient_claim'
  | 'reviewed_knowledge'
  | 'pinned_charter'
  | 'durable_memory';

export type ProjectContextSourceKind =
  | 'human_pinned'
  | 'task_handoff'
  | 'verified_finding'
  | 'user_document'
  | 'promoted_memory';

export type ProjectContextConflictStatus = 'clean' | 'superseded' | 'conflicted';
export type ProjectContextApprovalState = 'draft' | 'reviewed' | 'approved' | 'withdrawn';
export type ProjectContextRightsClass =
  | 'owned_permitted'
  | 'open_source_permitted'
  | 'frontier_provider_restricted'
  | 'unknown'
  | 'withdrawn';

export const VALID_PROJECT_CONTEXT_TIERS = new Set<ProjectContextTier>([
  'transient_claim',
  'reviewed_knowledge',
  'pinned_charter',
  'durable_memory',
]);

export const VALID_PROJECT_CONTEXT_SOURCE_KINDS = new Set<ProjectContextSourceKind>([
  'human_pinned',
  'task_handoff',
  'verified_finding',
  'user_document',
  'promoted_memory',
]);

export const VALID_PROJECT_CONTEXT_RIGHTS = new Set<ProjectContextRightsClass>([
  'owned_permitted',
  'open_source_permitted',
  'frontier_provider_restricted',
  'unknown',
  'withdrawn',
]);

export const VALID_PROJECT_CONTEXT_APPROVAL_STATES = new Set<ProjectContextApprovalState>([
  'draft',
  'reviewed',
  'approved',
  'withdrawn',
]);

const RIGHTS_STRICTNESS_RANK: Record<ProjectContextRightsClass, number> = {
  owned_permitted: 0,
  open_source_permitted: 1,
  unknown: 2,
  frontier_provider_restricted: 3,
  withdrawn: 4,
};

function mergeStrictestRights(list: ReadonlyArray<ProjectContextRightsClass | null | undefined>): ProjectContextRightsClass {
  let strictest: ProjectContextRightsClass = 'owned_permitted';
  for (const r of list) {
    if (!r || !VALID_PROJECT_CONTEXT_RIGHTS.has(r)) continue;
    if (RIGHTS_STRICTNESS_RANK[r] > RIGHTS_STRICTNESS_RANK[strictest]) {
      strictest = r;
    }
  }
  return strictest;
}

export interface ProjectContextItem {
  item_id: string;
  lobby_id: string;
  project_id: string;
  /** Canonical scope: `project:<project_id>` or `thread:<thread_id>`. */
  scope: string;
  /** Originating thread ID (if thread-scoped or derived from a thread); enforces intersection ACL. */
  source_thread_id?: string | null;
  /** Complete union of all ancestor/source thread IDs whose ACLs MUST ALL pass for access. */
  required_thread_ids?: string[];
  tier: ProjectContextTier;
  revision: number;
  supersedes_item_id?: string | null;
  conflict_status: ProjectContextConflictStatus;
  source_kind: ProjectContextSourceKind;
  source_ref: string;
  contributor_id: string;
  model_provider_id?: string | null;
  approval_state: ProjectContextApprovalState;
  rights_classification: ProjectContextRightsClass;
  title: string;
  content: string;
  tags: string[];
  /** SHA-256 over canonical title + content + source_ref. */
  content_sha256: string;
  /** Derived summaries inherit the strictest ACL of contributing items and NEVER broaden access. */
  derived_from_item_ids?: string[];
  strictest_acl_principals?: string[] | null;
  local_only?: boolean;
  firewall_risk: InjectionRiskLevel;
  firewall_findings: InjectionFinding[];
  created_at: string;
  updated_at: string;
  withdrawn_at?: string | null;
  withdrawn_by?: string | null;
  withdrawal_reason?: string | null;
}

export interface ProjectContextSnapshot {
  project_id: string;
  context_revision: number;
  context_snapshot_digest: string;
  included_refs: string[];
  estimated_tokens: number;
  residency_disclosure: string;
  enveloped_block: string;
  excluded_for_acl_count: number;
  excluded_for_residency_count: number;
  created_at: string;
}

export class ProjectContextError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ProjectContextError';
  }
}

const HIDDEN_COT_RE =
  /(?:<(?:thinking|think|thought|reasoning|scratchpad)>[\s\S]*?(?:<\/(?:thinking|think|thought|reasoning|scratchpad)>|$)|<\|thought\|>[\s\S]*?(?:<\|end_thought\|>|$)|\[INTERNAL_CHAIN_OF_THOUGHT\][\s\S]*?(?:\[\/INTERNAL_CHAIN_OF_THOUGHT\]|$))/gi;

const RISK_RANK: Record<InjectionRiskLevel, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
};

/**
 * Strips hidden chain-of-thought blocks (including `<think>` and unclosed blocks), rejects secret
 * material fail-closed across title/content/source_ref/tags, redacts residual sensitive patterns,
 * and scans BOTH title and content via `InboundPromptFirewall`.
 */
export function sanitizeProjectContextPayload(input: {
  title: string;
  content: string;
  sourceLabel: string;
  sourceRef?: string;
  tags?: readonly string[];
}): {
  title: string;
  content: string;
  sourceRef?: string;
  tags?: string[];
  cotStripped: boolean;
  firewallRisk: InjectionRiskLevel;
  firewallFindings: InjectionFinding[];
} {
  const rawTitle = String(input.title ?? '').trim();
  const rawContent = String(input.content ?? '').trim();
  if (!rawTitle || !rawContent) {
    throw new ProjectContextError('CONTEXT_CONTENT_REQUIRED', 'Context item requires non-empty title and content.', 400);
  }
  if (rawTitle.length > 200) {
    throw new ProjectContextError('CONTEXT_TITLE_TOO_LONG', 'Context item title exceeds 200 characters.', 400);
  }
  if (rawContent.length > 32_000) {
    throw new ProjectContextError('CONTEXT_CONTENT_TOO_LONG', 'Context item content exceeds 32,000 characters.', 400);
  }

  // Fail closed on raw secret material across ALL fields (title, content, source_ref, tags)
  try {
    assertNoSecretMaterial(
      {
        title: rawTitle,
        content: rawContent,
        ...(input.sourceRef ? { source_ref: input.sourceRef } : {}),
        ...(input.tags && input.tags.length ? { tags: input.tags } : {}),
      },
      'project_context',
    );
  } catch (err) {
    throw new ProjectContextError(
      'SECRET_MATERIAL_FORBIDDEN',
      err instanceof Error ? err.message : 'Secret material forbidden in project context.',
      400,
    );
  }

  // Strip hidden chain-of-thought reasoning blocks before storage/preview/export
  const strippedTitle = rawTitle.replace(HIDDEN_COT_RE, '').trim();
  const strippedContent = rawContent.replace(HIDDEN_COT_RE, '').trim();
  const cotStripped = strippedContent.length !== rawContent.length || strippedTitle.length !== rawTitle.length;
  if (!strippedTitle) {
    throw new ProjectContextError('CONTEXT_TITLE_EMPTY', 'Context title cannot be empty after stripping hidden chain-of-thought.', 400);
  }
  if (!strippedContent) {
    throw new ProjectContextError('CONTEXT_EMPTY_AFTER_COT_STRIP', 'Context content cannot consist solely of hidden chain-of-thought.', 400);
  }

  const redactedTitle = redactSensitiveText(strippedTitle).text.trim();
  const fwTitle = scanAndSanitizeUntrustedInput(redactedTitle, {
    source: `${input.sourceLabel}:title`,
    mode: 'sanitize',
  });
  const fwContent = scanAndSanitizeUntrustedInput(strippedContent, {
    source: input.sourceLabel,
    mode: 'sanitize',
  });
  const maxRisk =
    RISK_RANK[fwTitle.risk] >= RISK_RANK[fwContent.risk] ? fwTitle.risk : fwContent.risk;
  const cleanSourceRef = input.sourceRef
    ? scanAndSanitizeUntrustedInput(redactSensitiveText(input.sourceRef.replace(HIDDEN_COT_RE, '').trim()).text, {
        source: `${input.sourceLabel}:source_ref`,
        mode: 'sanitize',
      }).sanitizedText.trim()
    : undefined;
  const cleanTags = input.tags
    ? Array.from(
        new Set(
          input.tags
            .map((t) =>
              scanAndSanitizeUntrustedInput(redactSensitiveText(String(t).replace(HIDDEN_COT_RE, '').trim()).text, {
                source: `${input.sourceLabel}:tag`,
                mode: 'sanitize',
              }).sanitizedText.trim().toLowerCase(),
            )
            .filter((t) => t.length > 0 && t.length <= 48),
        ),
      ).slice(0, 16)
    : undefined;

  return {
    title: fwTitle.sanitizedText.trim(),
    content: fwContent.sanitizedText,
    ...(cleanSourceRef !== undefined ? { sourceRef: cleanSourceRef } : {}),
    ...(cleanTags !== undefined ? { tags: cleanTags } : {}),
    cotStripped,
    firewallRisk: maxRisk,
    firewallFindings: [...fwTitle.findings, ...fwContent.findings],
  };
}

/**
 * Computes the strict intersection of ACL principal lists from parent/contributing items.
 * - `null` / `undefined` means unrestricted within the project (still subject to project membership & thread ACL).
 * - An explicit empty array `[]` means DENY-ALL (NEVER widens back to unrestricted!).
 * - Combining `['a', 'b']` with `['b', 'c']` yields `['b']`.
 * - Combining disjoint `['a']` with `['b']` yields `[]` (DENY-ALL).
 */
export function intersectStrictestAcl(
  lists: ReadonlyArray<readonly string[] | null | undefined>,
): string[] | null {
  let acc: Set<string> | null = null;
  for (const lst of lists) {
    if (lst === null || lst === undefined) continue;
    const norm = new Set<string>(lst.map((x) => String(x).trim()).filter(Boolean));
    if (acc === null) {
      acc = norm;
    } else {
      const next = new Set<string>();
      for (const x of acc) {
        if (norm.has(x)) next.add(x);
      }
      acc = next;
    }
  }
  return acc === null ? null : [...acc].sort();
}

export function buildProjectContextItem(
  project: ProjectRecord,
  input: {
    itemId?: string;
    scope?: string;
    sourceThreadId?: string | null;
    tier: ProjectContextTier;
    sourceKind: ProjectContextSourceKind;
    sourceRef: string;
    advisoryOnly?: boolean;
    contributorId: string;
    modelProviderId?: string | null;
    approvalState?: ProjectContextApprovalState;
    rightsClassification?: ProjectContextRightsClass;
    title: string;
    content: string;
    tags?: readonly string[];
    supersedesItem?: ProjectContextItem | null;
    derivedFromItems?: readonly ProjectContextItem[];
    explicitAclPrincipals?: readonly string[] | null;
    localOnly?: boolean;
    /** Only project managers / authenticated owners acting directly (not as agents) may approve directly. */
    allowDirectApprove?: boolean;
  },
): ProjectContextItem {
  if (project.status === 'archived') {
    throw new ProjectContextError('PROJECT_ARCHIVED', `Project "${project.project_id}" is archived and read-only.`, 409);
  }
  if (!VALID_PROJECT_CONTEXT_TIERS.has(input.tier)) {
    throw new ProjectContextError('INVALID_CONTEXT_TIER', `Invalid context tier "${String(input.tier)}".`, 400);
  }
  if (!VALID_PROJECT_CONTEXT_SOURCE_KINDS.has(input.sourceKind)) {
    throw new ProjectContextError('INVALID_SOURCE_KIND', `Invalid source_kind "${String(input.sourceKind)}".`, 400);
  }
  const sourceRef = String(input.sourceRef ?? '').trim();
  if (input.advisoryOnly || /(?:^|[/:])(?:cns_|second_opinion_consult(?:[:/]|$)|consult(?:ation)?[:/])/i.test(sourceRef)) {
    throw new ProjectContextError('ADVISORY_EXCLUDED_FROM_PROJECT_FACTS',
      'Consultation advice cannot be a Project fact. Cite an independently verified result.', 403);
  }
  if (!sourceRef) {
    throw new ProjectContextError('SOURCE_REF_REQUIRED', 'Every project context item requires an explicit source_ref citation.', 400);
  }
  const rights = input.rightsClassification ?? (input.modelProviderId ? 'unknown' : 'owned_permitted');
  if (!VALID_PROJECT_CONTEXT_RIGHTS.has(rights)) {
    throw new ProjectContextError('INVALID_RIGHTS_CLASSIFICATION', `Invalid rights_classification "${String(rights)}".`, 400);
  }

  const expectedProjectScope = `project:${project.project_id}`;
  const rawScope = String(input.scope ?? expectedProjectScope).trim();
  let scope = expectedProjectScope;
  let sourceThreadId = input.sourceThreadId ? String(input.sourceThreadId).trim() : null;
  if (rawScope === expectedProjectScope) {
    scope = expectedProjectScope;
  } else if (rawScope.startsWith('thread:')) {
    const tid = rawScope.slice('thread:'.length).trim();
    if (!tid) throw new ProjectContextError('INVALID_CONTEXT_SCOPE', 'thread:<id> scope requires a thread ID.', 400);
    scope = `thread:${tid}`;
    if (sourceThreadId && sourceThreadId !== tid) {
      throw new ProjectContextError('INVALID_CONTEXT_SCOPE', 'Thread scope and source thread must match.', 400);
    }
    sourceThreadId = tid;
  } else {
    throw new ProjectContextError(
      'INVALID_CONTEXT_SCOPE',
      `Context scope must be "${expectedProjectScope}" or "thread:<thread_id>".`,
      400,
    );
  }

  if (input.supersedesItem) {
    if (input.supersedesItem.project_id !== project.project_id || input.supersedesItem.lobby_id !== project.lobby_id) {
      throw new ProjectContextError('SCOPE_TUPLE_MISMATCH', 'Cannot supersede a context item from another project.', 403);
    }
    if (input.supersedesItem.conflict_status === 'superseded' || input.supersedesItem.withdrawn_at) {
      throw new ProjectContextError(
        'CONTEXT_SUPERSEDED',
        `Context item "${input.supersedesItem.item_id}" was already superseded or withdrawn.`,
        409,
      );
    }
  }

  // Inherit strictest ACL across explicit ACL, superseded item, and derived sources (NEVER broaden!)
  const parentAcls: Array<readonly string[] | null | undefined> = [
    input.explicitAclPrincipals,
    input.supersedesItem?.strictest_acl_principals,
    ...(input.derivedFromItems ?? []).map((it) => it.strictest_acl_principals),
  ];
  const strictestAcl = intersectStrictestAcl(parentAcls);
  if (strictestAcl !== null && strictestAcl.length === 0) {
    throw new ProjectContextError(
      'CONTEXT_ACL_EMPTY_INTERSECTION',
      'Cannot derive or publish context whose ACL intersection is empty (fail-closed against ACL broadening).',
      403,
    );
  }

  // Union ALL ancestor thread IDs (explicit + superseded + every derived parent) so private child threads
  // can NEVER be laundered by overriding source_thread_id with the root thread or mixing multiple threads!
  const reqThreads = new Set<string>();
  if (sourceThreadId) reqThreads.add(sourceThreadId);
  if (input.supersedesItem?.source_thread_id) reqThreads.add(input.supersedesItem.source_thread_id);
  for (const tid of input.supersedesItem?.required_thread_ids ?? []) reqThreads.add(tid);
  for (const parent of input.derivedFromItems ?? []) {
    if (parent.source_thread_id) reqThreads.add(parent.source_thread_id);
    for (const tid of parent.required_thread_ids ?? []) reqThreads.add(tid);
  }
  const requiredThreadIds = [...reqThreads].sort();
  if (requiredThreadIds.length > 0) {
    // Preserve first inherited restricted thread if caller didn't supply one (or if caller passed root while deriving child)
    const inheritedChild = requiredThreadIds.find((t) => t !== project.root_thread_id) ?? requiredThreadIds[0]!;
    if (!sourceThreadId || (sourceThreadId === project.root_thread_id && inheritedChild !== project.root_thread_id)) {
      sourceThreadId = inheritedChild;
      scope = `thread:${inheritedChild}`;
    }
  }

  // Inherit strictest rights classification & provider taint (NEVER launder frontier outputs via summaries!)
  const providers = new Set([
    input.modelProviderId,
    input.supersedesItem?.model_provider_id,
    ...(input.derivedFromItems ?? []).map((it) => it.model_provider_id),
  ].filter((p): p is string => !!p?.trim()).map((p) => p.trim().toLowerCase()));
  // A single provider field cannot attest to multiple upstream licensing policies.
  const inheritedRights = mergeStrictestRights([
    rights,
    providers.size > 1 ? 'unknown' : undefined,
    input.supersedesItem?.rights_classification,
    ...(input.derivedFromItems ?? []).map((it) => it.rights_classification),
  ]);
  const inheritedProviderId = [...providers][0] ?? null;

  const derivedLocalOnly =
    input.localOnly === true
    || input.supersedesItem?.local_only === true
    || (input.derivedFromItems ?? []).some((it) => it.local_only === true);

  // Validate approval state strictly against allowlist & prevent non-manager/agent self-approval (L1/C4)
  if (input.approvalState !== undefined && !VALID_PROJECT_CONTEXT_APPROVAL_STATES.has(input.approvalState)) {
    throw new ProjectContextError('INVALID_APPROVAL_STATE', `Invalid approval_state "${String(input.approvalState)}".`, 400);
  }
  const canApproveDirectly = input.allowDirectApprove !== false;
  let approvalState: ProjectContextApprovalState;
  if (!canApproveDirectly) {
    approvalState = 'draft';
  } else {
    approvalState =
      input.approvalState
      ?? (input.tier === 'pinned_charter' || input.tier === 'durable_memory'
        ? 'approved'
        : input.tier === 'reviewed_knowledge'
          ? 'reviewed'
          : 'draft');
  }

  const sanitized = sanitizeProjectContextPayload({
    title: input.title,
    content: input.content,
    sourceLabel: `${expectedProjectScope}:${input.sourceKind}`,
    sourceRef,
    tags: input.tags,
  });
  const cleanSourceRef = sanitized.sourceRef;
  if (!cleanSourceRef?.trim()) {
    throw new ProjectContextError('SOURCE_REF_REQUIRED', 'Source citation is empty after sanitization.', 400);
  }

  const contentSha256 = createHash('sha256')
    .update(JSON.stringify({ title: sanitized.title, content: sanitized.content, source_ref: cleanSourceRef }))
    .digest('hex');

  const now = new Date().toISOString();
  const nextRevision = input.supersedesItem ? input.supersedesItem.revision + 1 : 1;
  const tags = sanitized.tags ?? [];

  return {
    item_id: input.itemId ?? `pctx_${randomUUID().slice(0, 12)}`,
    lobby_id: project.lobby_id,
    project_id: project.project_id,
    scope,
    source_thread_id: sourceThreadId,
    required_thread_ids: requiredThreadIds,
    tier: input.tier,
    revision: nextRevision,
    supersedes_item_id: input.supersedesItem?.item_id ?? null,
    conflict_status: 'clean',
    source_kind: input.sourceKind,
    source_ref: cleanSourceRef,
    contributor_id: input.contributorId,
    model_provider_id: inheritedProviderId,
    approval_state: approvalState,
    rights_classification: inheritedRights,
    title: sanitized.title,
    content: sanitized.content,
    tags,
    content_sha256: contentSha256,
    derived_from_item_ids: input.derivedFromItems?.map((d) => d.item_id),
    strictest_acl_principals: strictestAcl,
    local_only: derivedLocalOnly,
    firewall_risk: sanitized.firewallRisk,
    firewall_findings: sanitized.firewallFindings,
    created_at: now,
    updated_at: now,
    withdrawn_at: null,
    withdrawn_by: null,
    withdrawal_reason: null,
  };
}

interface ProjectContextAccess {
  project: ProjectRecord;
  items: readonly ProjectContextItem[];
  principalId: string;
  canAccessThread: (threadId: string) => boolean;
  query?: string;
  tiers?: readonly ProjectContextTier[];
  includeSuperseded?: boolean;
  destinationBoundary?: 'local_device' | 'external_provider';
  externalProviderHost?: string;
  projectLocalOnly?: boolean;
  limit?: number;
}

/** Apply all membership, thread, inherited ACL and residency checks before
 * sorting, counting, paging the catalog or budgeting a prompt snapshot. */
function visibleProjectContext(input: ProjectContextAccess) {
  const dest = input.destinationBoundary ?? 'local_device';
  const residencyDisclosure =
    dest === 'external_provider'
      ? `external-provider-api (${String(input.externalProviderHost || 'configured-provider').replace(/[^a-zA-Z0-9.:_-]/g, '')})`
      : 'local-device-only';

  const tierSet = input.tiers && input.tiers.length > 0 ? new Set(input.tiers) : null;
  const queryTerms = String(input.query ?? '')
    .toLowerCase()
    .split(/[^a-z0-9_-]+/)
    .filter((t) => t.length >= 2);

  let excludedForAcl = 0;
  let excludedForResidency = 0;
  const scored: Array<{ item: ProjectContextItem; score: number }> = [];

  for (const item of input.items) {
    if (item.project_id !== input.project.project_id || item.lobby_id !== input.project.lobby_id) continue;
    if (item.withdrawn_at || item.approval_state === 'withdrawn') continue;
    if (!input.includeSuperseded && item.conflict_status === 'superseded') continue;
    if (tierSet && !tierSet.has(item.tier)) continue;

    // 1. Complete ancestor thread ACL intersection (EVERY required thread must pass — Root Project Boss NEVER bypasses!)
    const threadsToCheck = new Set<string>();
    if (item.source_thread_id) threadsToCheck.add(item.source_thread_id);
    if (item.scope.startsWith('thread:')) {
      const tid = item.scope.slice('thread:'.length).trim();
      if (tid) threadsToCheck.add(tid);
    }
    for (const tid of item.required_thread_ids ?? []) {
      if (tid) threadsToCheck.add(tid);
    }
    let threadDenied = false;
    for (const tid of threadsToCheck) {
      if (!input.canAccessThread(tid)) {
        threadDenied = true;
        break;
      }
    }
    if (threadDenied) {
      excludedForAcl += 1;
      continue;
    }

    // 2. Strictest derived ACL principals intersection (`[]` is DENY-ALL, NEVER unrestricted!)
    if (Array.isArray(item.strictest_acl_principals)) {
      if (!item.strictest_acl_principals.includes(input.principalId)) {
        excludedForAcl += 1;
        continue;
      }
    }

    // 3. Residency boundary check
    if (dest === 'external_provider' && (input.projectLocalOnly || item.local_only)) {
      excludedForResidency += 1;
      continue;
    }

    // 4. Lexical relevance + tier priority scoring
    const haystack = `${item.title} ${item.content} ${item.tags.join(' ')} ${item.source_ref}`.toLowerCase();
    let matchScore = 0;
    if (queryTerms.length > 0) {
      for (const term of queryTerms) {
        if (haystack.includes(term)) matchScore += 10;
      }
      if (matchScore === 0) continue;
    }
    const tierWeight =
      item.tier === 'pinned_charter'
        ? 40
        : item.tier === 'durable_memory'
          ? 30
          : item.tier === 'reviewed_knowledge'
            ? 20
            : 10;
    scored.push({ item, score: matchScore + tierWeight });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score
      || b.item.updated_at.localeCompare(a.item.updated_at)
      || a.item.item_id.localeCompare(b.item.item_id),
  );

  return { scored, residencyDisclosure, excludedForAcl, excludedForResidency };
}

/** Full reviewed records for the operator's source picker. This is never a tool
 * prompt or a dispatch snapshot. Recheck live permissions for every page. */
export function browseProjectContextCatalog(input: ProjectContextAccess & { offset?: number }) {
  const { scored, residencyDisclosure } = visibleProjectContext(input);
  const reviewed = scored.filter(({ item }) => item.conflict_status === 'clean'
    && (item.approval_state === 'reviewed' || item.approval_state === 'approved'));
  const limit = Math.max(1, Math.min(50, Math.floor(Number.isFinite(input.limit) ? input.limit! : 25)));
  const offset = Number.isSafeInteger(input.offset) && input.offset! >= 0 ? input.offset! : 0;
  const items = reviewed.slice(offset, offset + limit).map(({ item }) => item);
  return {
    items, limit, offset, total_accessible: reviewed.length,
    next_offset: offset + items.length < reviewed.length ? offset + items.length : null,
    residency_disclosure: residencyDisclosure,
    catalog_revision: createHash('sha256').update(JSON.stringify([
      input.project.lobby_id, input.project.project_id, input.principalId, residencyDisclosure,
      reviewed.map(({ item }) => [item.item_id, item.revision, item.content_sha256]),
    ])).digest('hex'),
  };
}

/**
 * Permission-checked, bounded retrieval of Project context items.
 * Enforces the strict intersection of:
 * 1. Exact `(lobby_id, project_id)` match
 * 2. Non-withdrawn & non-superseded status (unless requested)
 * 3. Source thread ACL (`canAccessThread` — even Root Project Boss cannot read private child threads without ACL!)
 * 4. `strictest_acl_principals` inheritance (summaries/embeddings never broaden source ACL)
 * 5. Destination runtime residency boundary (`local-device-only` vs `external-provider-api (<host>)`)
 * 6. Bounded `limit` and `maxTokens` + `InboundPromptFirewall` `<untrusted_data>` enveloping
 */
export function queryProjectContextItems(input: ProjectContextAccess & {
  maxTokens?: number;
}): {
  items: ProjectContextItem[];
  snapshot: ProjectContextSnapshot;
  totalAccessible: number;
} {
  const limit = Math.max(1, Math.min(100, Math.floor(Number.isFinite(input.limit) ? input.limit! : 25)));
  const maxTokens = Math.max(64, Math.min(8000, Math.floor(Number.isFinite(input.maxTokens) ? input.maxTokens! : 2000)));
  const { scored, residencyDisclosure, excludedForAcl, excludedForResidency } = visibleProjectContext(input);
  const selected: ProjectContextItem[] = [];
  const envelopedParts: string[] = [];
  let usedTokens = 0;
  let maxRev = 0;

  for (const { item } of scored) {
    if (selected.length >= limit) break;
    const raw = `${item.title}\n${item.content}`;
    const envelope = (content: string) => scanAndSanitizeUntrustedInput(content, {
      source: `project:${input.project.project_id}:${item.item_id}@${item.revision}`,
      mode: 'sanitize',
    }).envelopedText;
    let envText = envelope(raw);
    const remaining = (maxTokens - usedTokens) * 4 - (selected.length ? 2 : 0);
    if (envText.length > remaining) {
      if (selected.length) break;
      // Never cut a trust delimiter. Re-enclose the reduced text and account for its actual size.
      const marker = '…[TRUNCATED_TO_TOKEN_BUDGET]';
      let chars = Math.min(raw.length, remaining - envelope('').length - marker.length);
      while (chars > 0 && envText.length > remaining) {
        envText = envelope(raw.slice(0, chars) + marker);
        chars -= Math.max(1, envText.length - remaining);
      }
      if (envText.length > remaining) continue;
    }
    const estTokens = Math.max(12, Math.ceil((envText.length + (selected.length ? 2 : 0)) / 4));
    if (usedTokens + estTokens > maxTokens) break;
    selected.push(item);
    envelopedParts.push(envText);
    usedTokens += estTokens;
    if (item.revision > maxRev) maxRev = item.revision;
  }

  const includedRefs = selected.map((it) => `${it.item_id}@${it.revision}`);
  const snapshotDigest = createHash('sha256')
    .update(
      JSON.stringify({
        v: 'phase47.context_snapshot.v1',
        project_id: input.project.project_id,
        lobby_id: input.project.lobby_id,
        enveloped_block: envelopedParts.join('\n\n'),
        residency_disclosure: residencyDisclosure,
        refs: selected.map((it) => ({
          id: it.item_id,
          rev: it.revision,
          sha: it.content_sha256,
        })),
      }),
    )
    .digest('hex');

  return {
    items: selected,
    totalAccessible: scored.length,
    snapshot: {
      project_id: input.project.project_id,
      context_revision: maxRev,
      context_snapshot_digest: snapshotDigest,
      included_refs: includedRefs,
      estimated_tokens: usedTokens,
      residency_disclosure: residencyDisclosure,
      enveloped_block: envelopedParts.join('\n\n'),
      excluded_for_acl_count: excludedForAcl,
      excluded_for_residency_count: excludedForResidency,
      created_at: new Date().toISOString(),
    },
  };
}

/**
 * Checks whether a pinned dispatch snapshot has gone stale due to supersession or withdrawal.
 */
export function detectStaleContextSnapshot(
  pinnedRefs: readonly string[],
  currentItems: readonly ProjectContextItem[],
): { stale: boolean; supersededRefs: string[]; withdrawnRefs: string[]; missingRefs: string[] } {
  const byId = new Map(currentItems.map((i) => [i.item_id, i]));
  const supersededRefs: string[] = [];
  const withdrawnRefs: string[] = [];
  const missingRefs: string[] = [];
  for (const ref of pinnedRefs) {
    const [id, revStr] = ref.split('@');
    if (!id) continue;
    const cur = byId.get(id);
    if (!cur) {
      missingRefs.push(ref);
      continue;
    }
    if (cur.withdrawn_at || cur.approval_state === 'withdrawn') {
      withdrawnRefs.push(ref);
      continue;
    }
    if (cur.conflict_status === 'superseded' || (revStr && Number(revStr) !== cur.revision)) {
      supersededRefs.push(ref);
    }
  }
  return {
    stale: supersededRefs.length > 0 || withdrawnRefs.length > 0 || missingRefs.length > 0,
    supersededRefs,
    withdrawnRefs,
    missingRefs,
  };
}

/**
 * Derived lexical index + query cache with immediate eviction on revocation or item withdrawal.
 */
export class ProjectContextSearchIndex {
  private readonly inverted = new Map<string, Set<string>>();
  private readonly itemTokens = new Map<string, Set<string>>();
  private readonly queryCache = new Map<string, { at: number; digest: string; itemIds: string[] }>();

  private key(lobbyId: string, projectId: string, itemId: string): string {
    return `${lobbyId}::${projectId}::${itemId}`;
  }

  private tokenize(text: string): string[] {
    return Array.from(
      new Set(
        String(text ?? '')
          .toLowerCase()
          .split(/[^a-z0-9_-]+/)
          .filter((t) => t.length >= 2),
      ),
    );
  }

  indexItem(item: ProjectContextItem): void {
    const fullKey = this.key(item.lobby_id, item.project_id, item.item_id);
    this.evictItem(item.lobby_id, item.project_id, item.item_id);
    if (item.withdrawn_at || item.approval_state === 'withdrawn') return;
    const toks = this.tokenize(`${item.title} ${item.content} ${item.tags.join(' ')}`);
    const tokSet = new Set(toks);
    this.itemTokens.set(fullKey, tokSet);
    for (const t of tokSet) {
      const bucketKey = `${item.lobby_id}::${item.project_id}::${t}`;
      let s = this.inverted.get(bucketKey);
      if (!s) {
        s = new Set();
        this.inverted.set(bucketKey, s);
      }
      s.add(item.item_id);
    }
    this.invalidateProjectCache(item.lobby_id, item.project_id);
  }

  evictItem(lobbyId: string, projectId: string, itemId: string): void {
    const fullKey = this.key(lobbyId, projectId, itemId);
    const prev = this.itemTokens.get(fullKey);
    if (prev) {
      for (const t of prev) {
        const bucketKey = `${lobbyId}::${projectId}::${t}`;
        const s = this.inverted.get(bucketKey);
        if (s) {
          s.delete(itemId);
          if (s.size === 0) this.inverted.delete(bucketKey);
        }
      }
      this.itemTokens.delete(fullKey);
    }
    this.invalidateProjectCache(lobbyId, projectId);
  }

  evictPrincipal(lobbyId: string, projectId: string, principalId: string): void {
    const prefix = `${lobbyId}::${projectId}::${principalId}::`;
    for (const k of [...this.queryCache.keys()]) {
      if (k.startsWith(prefix)) this.queryCache.delete(k);
    }
  }

  invalidateProjectCache(lobbyId: string, projectId: string): void {
    const prefix = `${lobbyId}::${projectId}::`;
    for (const k of [...this.queryCache.keys()]) {
      if (k.startsWith(prefix)) this.queryCache.delete(k);
    }
  }

  hasIndexedItem(lobbyId: string, projectId: string, itemId: string): boolean {
    return this.itemTokens.has(this.key(lobbyId, projectId, itemId));
  }

  cacheLookup(lobbyId: string, projectId: string, principalId: string, queryKey: string): string[] | null {
    const entry = this.queryCache.get(`${lobbyId}::${projectId}::${principalId}::${queryKey}`);
    if (!entry) return null;
    if (Date.now() - entry.at > 60_000) {
      this.queryCache.delete(`${lobbyId}::${projectId}::${principalId}::${queryKey}`);
      return null;
    }
    return [...entry.itemIds];
  }

  cacheStore(lobbyId: string, projectId: string, principalId: string, queryKey: string, digest: string, itemIds: string[]): void {
    this.queryCache.set(`${lobbyId}::${projectId}::${principalId}::${queryKey}`, {
      at: Date.now(),
      digest,
      itemIds: [...itemIds],
    });
  }
}

/** Descendants inherit withdrawal even if a summary has been superseded in the meantime. */
export function projectContextWithdrawalIds(items: readonly ProjectContextItem[], sourceId: string): string[] {
  const root = items.find((item) => item.item_id === sourceId);
  if (!root) return [];
  const children = new Map<string, string[]>();
  for (const item of items) {
    if (item.project_id !== root.project_id || item.lobby_id !== root.lobby_id) continue;
    for (const id of [...(item.derived_from_item_ids ?? []), item.supersedes_item_id]) {
      if (!id) continue;
      if (!children.has(id)) children.set(id, []);
      children.get(id)!.push(item.item_id);
    }
  }
  const affected = new Set([sourceId]);
  for (const id of affected) {
    for (const child of children.get(id) ?? []) affected.add(child);
  }
  return [...affected].reverse();
}

/** Dispatch accepts only reviewed material and resolves ACLs as the worker. A retry
 * may consume only the original immutable selection, never subsequently added data. */
export function buildProjectDispatchContext(
  project: ProjectRecord,
  items: readonly ProjectContextItem[],
  unit: { assignee_agent_id: string; billing_mode?: string; local_only?: boolean; provider_profile?: string },
  canAccessThread: (threadId: string) => boolean,
  pinnedRefs?: readonly string[],
): ProjectContextSnapshot {
  const permitted = pinnedRefs && new Set(pinnedRefs);
  return queryProjectContextItems({
    project,
    items: items.filter((item) => item.conflict_status === 'clean'
      && (item.approval_state === 'reviewed' || item.approval_state === 'approved')
      && (!permitted || permitted.has(`${item.item_id}@${item.revision}`))),
    principalId: unit.assignee_agent_id,
    canAccessThread,
    // Billing alone is not a guarantee of device-local residency.
    destinationBoundary: unit.local_only && (unit.billing_mode ?? 'free_local') === 'free_local'
      ? 'local_device' : 'external_provider',
    projectLocalOnly: unit.local_only,
  }).snapshot;
}
