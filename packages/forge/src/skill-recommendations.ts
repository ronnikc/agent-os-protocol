// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 52 (Sprint 52.0.2 / P02) — Opt-In Skill Improvement Recommendations Derived
 * Strictly From Repeated Reviewed Failures (`@agent-os/forge`).
 *
 * Non-negotiable invariants:
 * - Strictly OFF by default: `history_inspection` owner consent is required before scanning
 *   any historical failure records (`403 HISTORY_INSPECTION_CONSENT_REQUIRED`, 0 records scanned).
 * - Revoking `history_inspection` consent immediately blocks future scans and invalidates all
 *   pending unapproved recommendations (`invalidated_consent_revoked`).
 * - Draws ONLY from repeated (`>= 2`) reviewed failures (`reviewed === true`, `outcome === 'failed'`),
 *   strictly excluding unreviewed logs, advisory second-opinion consultations, withdrawn sources,
 *   and raw secret material (redacted via `forgeRedactText` before grouping).
 * - Emits proposed-only managed-block diffs (`status: 'proposed'`, `autoApplied: false`,
 *   `mutatesHandwrittenInstructions: false`) requiring explicit human review & approval.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { LearningStateFile } from './learning-state.js';
import type { HarnessOptimizerStore } from './harness-optimizer.js';
import { ForgeError } from './forge-errors.js';
import { canonicalJson, normalizeWorkspaceKey, sha256Hex } from './forge-paths.js';
import { forgeRedactText } from './forge-redaction.js';


export const HISTORY_INSPECTION_CONSENT_REQUIRED_CODE = 'HISTORY_INSPECTION_CONSENT_REQUIRED' as const;
export const SKILL_RECOMMENDATION_NOT_FOUND_CODE = 'SKILL_RECOMMENDATION_NOT_FOUND' as const;

export interface HistoryInspectionConsentRecord {
  enabled: boolean;
  workspaceKey: string;
  consentId: string | null;
  grantedBy: string | null;
  grantedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
  reason: string | null;
}

export interface ReviewedFailureHistoryRecord {
  failureId: string;
  projectId: string;
  skillSlug: string;
  failureCategory: string;
  summary: string;
  reviewed: boolean;
  reviewedBy?: string | null;
  outcome: 'failed' | 'passed';
  advisoryOnly?: boolean;
  withdrawn?: boolean;
  observedAt: string;
}

export interface SkillImprovementRecommendation {
  recommendationId: string;
  skillSlug: string;
  failureCategory: string;
  occurrenceCount: number;
  evidenceFailureIds: string[];
  summary: string;
  proposedManagedRuleDiff: string;
  proposalDigest: string;
  autoApplied: false;
  mutatesHandwrittenInstructions: false;
  requiresExplicitHumanApproval: true;
  status: 'proposed' | 'approved' | 'rejected' | 'invalidated_consent_revoked';
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface SkillRecommendationStoreSnapshot {
  schemaVersion: 'phase52.skill_recommendations.v1';
  consent: HistoryInspectionConsentRecord;
  recommendations: SkillImprovementRecommendation[];
}

function normalizeCategory(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'unspecified-failure';
}

function normalizeSkillSlug(raw: string): string {
  const clean = String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9._/-]+/g, '-');
  return clean || 'general-skill';
}

export class SkillRecommendationStore {
  private consent: HistoryInspectionConsentRecord;
  private readonly recommendations = new Map<string, SkillImprovementRecommendation>();
  private readonly storage: LearningStateFile;
  private committed: SkillRecommendationStoreSnapshot;
  private readonly workspaceKey: string;
  private readonly now: () => Date;

  constructor(options: {
    workspaceDir: string;
    stateFile?: string | null;
    now?: () => Date;
  }) {
    this.now = options.now ?? (() => new Date());
    this.workspaceKey = normalizeWorkspaceKey(options.workspaceDir);
    this.storage = new LearningStateFile(options.stateFile, options.workspaceDir);
    if (options.stateFile && existsSync(options.stateFile)) {
      const raw = JSON.parse(readFileSync(options.stateFile, 'utf8')) as SkillRecommendationStoreSnapshot;
      if (raw?.schemaVersion !== 'phase52.skill_recommendations.v1') {
        throw new ForgeError('FORGE_STATE_INVALID', 'Unsupported Phase 52 skill recommendations schema.', 500);
      }
      if (raw.consent.workspaceKey !== this.workspaceKey) throw new ForgeError('FORGE_STATE_INVALID', 'Consent scope mismatch.', 409);
      this.consent = structuredClone(raw.consent);
      for (const r of raw.recommendations ?? []) this.recommendations.set(r.recommendationId, structuredClone(r));
    } else {
      this.consent = {
        enabled: false,
        workspaceKey: this.workspaceKey,
        consentId: null,
        grantedBy: null,
        grantedAt: null,
        expiresAt: null,
        revokedAt: null,
        revokedBy: null,
        reason: 'OFF by default until explicit history_inspection consent is granted.',
      };
    }
    this.committed = { schemaVersion: 'phase52.skill_recommendations.v1', consent: this.consent, recommendations: [...this.recommendations.values()] };
  }

  private persist(): void {
    const snap: SkillRecommendationStoreSnapshot = {
      schemaVersion: 'phase52.skill_recommendations.v1',
      consent: structuredClone(this.consent),
      recommendations: [...this.recommendations.values()].map((r) => structuredClone(r)),
    };
    try {
      this.storage.write(snap);
      this.committed = snap;
    } catch (error) {
      this.consent = this.committed.consent;
      this.recommendations.clear();
      for (const r of this.committed.recommendations) this.recommendations.set(r.recommendationId, r);
      throw error;
    }
  }

  public analyzeOptimizer(optimizer: HarnessOptimizerStore, actor: string, scope: string, body: Record<string, unknown>) {
    const consent = this.getConsentStatus();
    if (!consent.enabled || consent.grantedBy !== actor) {
      throw new ForgeError(HISTORY_INSPECTION_CONSENT_REQUIRED_CODE, 'Active history consent by this operator required.', 403);
    }
    if ('failures' in body) throw new ForgeError('UNTRUSTED_FAILURES_FORBIDDEN', 'Only server-reviewed evaluations are eligible.', 400);
    return this.analyzeReviewedFailures({ failures: optimizer.reviewedFailures(scope), minRepeatedFailures: 2 });
  }

  public reconcileReviews(ids: readonly string[]): void {
    const valid = new Set(ids);
    let dirty = false;
    for (const [id, rec] of this.recommendations) {
      if (rec.evidenceFailureIds.some(e => !valid.has(e))) {
        this.recommendations.delete(id);
        dirty = true;
      }
    }
    if (dirty) this.persist();
  }

  public getConsentStatus(): HistoryInspectionConsentRecord {
    this.storage.assertCurrent();
    const expiry = Date.parse(this.consent.expiresAt ?? '');
    const expired = !Number.isFinite(expiry) || expiry <= this.now().getTime();
    return structuredClone({
      ...this.consent,
      enabled: this.consent.enabled === true && !!this.consent.consentId && !this.consent.revokedAt && !expired,
    });
  }

  public listRecommendations(): SkillImprovementRecommendation[] {
    if (!this.getConsentStatus().enabled) return [];
    return [...this.recommendations.values()].map((r) => structuredClone(r));
  }

  public grantHistoryInspectionConsent(input: {
    authenticatedOwnerId: string;
    reason?: string;
    ttlMs?: number;
  }): HistoryInspectionConsentRecord {
    const actor = String(input.authenticatedOwnerId ?? '').trim();
    if (!actor) throw new ForgeError('FORGE_PERMISSION_DENIED', 'Authenticated owner identity is required.', 403);
    const nowMs = this.now().getTime();
    if (input.ttlMs !== undefined && !Number.isFinite(input.ttlMs)) throw new ForgeError('FORGE_INVALID_REQUEST', 'Invalid consent lifetime.', 400);
    if (this.getConsentStatus().enabled && this.consent.grantedBy === actor) return this.getConsentStatus();
    this.recommendations.clear();
    const ttl = Math.max(60_000, Math.min(90 * 24 * 3600_000, input.ttlMs ?? 7 * 24 * 3600_000));
    this.consent = {
      enabled: true,
      workspaceKey: this.workspaceKey,
      consentId: `hic_${randomUUID().slice(0, 12)}`,
      grantedBy: actor,
      grantedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttl).toISOString(),
      revokedAt: null,
      revokedBy: null,
      reason: input.reason?.trim() || 'Explicit owner opt-in for repeated reviewed-failure inspection.',
    };
    this.persist();
    return this.getConsentStatus();
  }

  public revokeHistoryInspectionConsent(input: {
    authenticatedOwnerId: string;
    reason?: string;
  }): { consent: HistoryInspectionConsentRecord; invalidatedRecommendationIds: string[] } {
    const actor = String(input.authenticatedOwnerId ?? '').trim();
    if (!actor) throw new ForgeError('FORGE_PERMISSION_DENIED', 'Authenticated owner identity is required.', 403);
    const nowIso = this.now().toISOString();
    this.consent = {
      ...this.consent,
      enabled: false,
      revokedAt: nowIso,
      revokedBy: actor,
      reason: input.reason?.trim() || 'Owner revoked history_inspection consent.',
    };
    const invalidated: string[] = [];
    for (const [id, rec] of this.recommendations.entries()) {
      if (rec.status !== 'invalidated_consent_revoked') {
        this.recommendations.set(id, {
          ...rec,
          status: 'invalidated_consent_revoked', evidenceFailureIds: [], summary: '', proposedManagedRuleDiff: '',
          decidedBy: actor,
          decidedAt: nowIso,
        });
        invalidated.push(id);
      }
    }
    this.persist();
    return { consent: this.getConsentStatus(), invalidatedRecommendationIds: invalidated.sort() };
  }

  /**
   * Scans failure history ONLY when explicit `history_inspection` consent is active.
   * Refuses fail-closed (`403 HISTORY_INSPECTION_CONSENT_REQUIRED`, 0 records scanned) otherwise.
   */
  public analyzeReviewedFailures(input: {
    failures: readonly ReviewedFailureHistoryRecord[];
    minRepeatedFailures?: number;
  }): {
    scannedCount: number;
    excludedCount: number;
    recommendations: SkillImprovementRecommendation[];
  } {
    const consent = this.getConsentStatus();
    if (!consent.enabled) {
      throw new ForgeError(
        HISTORY_INSPECTION_CONSENT_REQUIRED_CODE,
        'Explicit revocable history_inspection consent is required before scanning reviewed failures for skill recommendations.',
        403,
      );
    }

    if (input.minRepeatedFailures !== undefined && !Number.isSafeInteger(input.minRepeatedFailures)) {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'Invalid repetition threshold.', 400);
    }
    const minRepeat = Math.max(2, Math.floor(input.minRepeatedFailures ?? 2));
    const grouped = new Map<string, { skillSlug: string; category: string; items: Array<{ failureId: string; summary: string }> }>();
    let excludedCount = 0;

    for (const item of input.failures) {
      if (
        item.reviewed !== true || !item.reviewedBy?.trim() || !item.failureId?.trim() || !item.projectId?.trim()
        || !/^[\w-]{1,100}$/.test(item.skillSlug) || !/^[\w-]{1,128}$/.test(item.failureCategory)
        || forgeRedactText(item.summary).redacted || /[\r\n<>]/.test(item.summary) || forgeRedactText(item.failureId).redacted
        || item.outcome !== 'failed'
        || item.advisoryOnly === true
        || item.withdrawn === true
      ) {
        excludedCount += 1;
        continue;
      }
      const skillSlug = normalizeSkillSlug(item.skillSlug);
      const category = normalizeCategory(item.failureCategory);
      const cleanSummary = forgeRedactText(String(item.summary ?? '')).text.trim();
      if (!cleanSummary) {
        excludedCount += 1;
        continue;
      }
      const key = canonicalJson([item.projectId, skillSlug, category]);
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = { skillSlug, category, items: [] };
        grouped.set(key, bucket);
      }
      if (!bucket.items.some((x) => x.failureId === item.failureId)) {
        bucket.items.push({ failureId: item.failureId, summary: cleanSummary });
      }
    }

    const nowIso = this.now().toISOString();
    const emitted: SkillImprovementRecommendation[] = [];
    for (const bucket of grouped.values()) {
      if (bucket.items.length < minRepeat) continue;
      const evidenceIds = bucket.items.map((x) => x.failureId).sort();
      const firstSummary = bucket.items[0]!.summary.slice(0, 180);
      const diff = [
        `--- a/agent-os/sub-agents/skills/${bucket.skillSlug}/SKILL.md (AOS-MANAGED BLOCK ONLY)`,
        `+++ b/agent-os/sub-agents/skills/${bucket.skillSlug}/SKILL.md (AOS-MANAGED BLOCK ONLY)`,
        `@@ <!-- AOS-MANAGED-RULES:START --> @@`,
        `+ - Guardrail (${bucket.category}, observed ${bucket.items.length}x in reviewed failures): ${firstSummary}`,
        `  <!-- Handwritten instructions outside AOS-MANAGED-RULES remain untouched. -->`,
      ].join('\n');
      const proposalDigest = sha256Hex(canonicalJson({ skillSlug: bucket.skillSlug, category: bucket.category, evidenceIds, diff }));
      const recommendationId = `skrec_${proposalDigest.slice(0, 12)}`;
      if (this.recommendations.has(recommendationId)) continue;
      const rec: SkillImprovementRecommendation = {
        recommendationId,
        skillSlug: bucket.skillSlug,
        failureCategory: bucket.category,
        occurrenceCount: bucket.items.length,
        evidenceFailureIds: evidenceIds,
        summary: `Observed ${bucket.items.length} reviewed failures in "${bucket.skillSlug}" (${bucket.category}). Proposed managed guardrail ready for explicit human review.`,
        proposedManagedRuleDiff: diff,
        proposalDigest,
        autoApplied: false,
        mutatesHandwrittenInstructions: false,
        requiresExplicitHumanApproval: true,
        status: 'proposed',
        decidedBy: null,
        decidedAt: null,
        createdAt: nowIso,
      };
      this.recommendations.set(recommendationId, rec);
      emitted.push(structuredClone(rec));
    }

    this.persist();
    return {
      scannedCount: input.failures.length,
      excludedCount,
      recommendations: emitted,
    };
  }

  public decideRecommendation(input: {
    recommendationId: string;
    authenticatedOwnerId: string;
    decision: 'approved' | 'rejected';
  }): SkillImprovementRecommendation {
    const actor = String(input.authenticatedOwnerId ?? '').trim();
    if (!actor) throw new ForgeError('FORGE_PERMISSION_DENIED', 'Authenticated owner identity is required.', 403);
    const consent = this.getConsentStatus();
    if (!consent.enabled || consent.grantedBy !== actor || !['approved', 'rejected'].includes(input.decision)) {
      throw new ForgeError(HISTORY_INSPECTION_CONSENT_REQUIRED_CODE, 'Active owner consent required to decide.', 403);
    }
    const rec = this.recommendations.get(input.recommendationId);
    if (!rec) {
      throw new ForgeError(SKILL_RECOMMENDATION_NOT_FOUND_CODE, `Recommendation "${input.recommendationId}" not found.`, 404);
    }
    if (rec.status !== 'proposed') {
      throw new ForgeError('FORGE_STATE_CONFLICT', `Recommendation "${rec.recommendationId}" is already "${rec.status}".`, 409);
    }
    const updated: SkillImprovementRecommendation = {
      ...rec,
      status: input.decision,
      decidedBy: actor,
      decidedAt: this.now().toISOString(),
    };
    this.recommendations.set(rec.recommendationId, updated);
    this.persist();
    return structuredClone(updated);
  }
}
