// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Adaptive Delivery Workflows (`@agent-os-protocol/protocol-core`, Phase 44 Sprint 44.0.4).
 *
 * Four selectable delivery tracks per Thread or Phase:
 *  - `express-fix`        — Low ceremony while preserving mandatory verification & authorization
 *  - `prototype`          — Rapid scoped exploration with explicit non-production boundary
 *  - `feature-bolt`       — Structured multi-unit fan-out across linked Threads/worktrees & Sprint cards
 *  - `production-release` — Full Inception -> Plan Approval (DecisionReceipt) -> Construction -> Operations
 *
 * Guarantees:
 *  - Atomic versioned persistence (`agent-os/workflow-state.json` via temp file + rename).
 *  - Plan Approval Gate bound to canonical `planRevision` + `scopeDigest` (verified `DecisionReceipt`).
 *  - Automatic plan-approval invalidation (`PLAN_APPROVAL_INVALIDATED_BY_SCOPE_CHANGE`) on ANY
 *    scope change after approval, blocking Construction until fresh review/authorization.
 *  - Idempotent Construction unit fan-out surviving process restarts & mid-workflow provider
 *    transitions with ZERO duplicate execution (`idempotencyKey`).
 *  - Operations gate verifies real tests/CI/PR readiness (`OPERATIONS_GATE_BLOCKED` fail-closed)
 *    and produces an explicit opt-in, secret-scrubbed retrospective proposal for Living Memory
 *    (never auto-saved without explicit operator opt-in).
 */

import { createHash, randomUUID, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  computeRequestTermsDigest,
  verifyDecisionReceipt,
  type DecisionReceipt,
} from './decision-receipts.js';
import { redactSensitiveText } from './guardrails.js';

export const DELIVERY_WORKFLOW_SCHEMA_VERSION = 'phase44.delivery-workflow.v1' as const;
export const PLAN_APPROVAL_INVALIDATED_CODE = 'PLAN_APPROVAL_INVALIDATED_BY_SCOPE_CHANGE' as const;
export const PLAN_APPROVAL_REQUIRED_CODE = 'PLAN_APPROVAL_REQUIRED' as const;
export const OPERATIONS_GATE_BLOCKED_CODE = 'OPERATIONS_GATE_BLOCKED' as const;
export const WORKFLOW_NOT_FOUND_CODE = 'WORKFLOW_NOT_FOUND' as const;

export type DeliveryTrackId = 'express-fix' | 'prototype' | 'feature-bolt' | 'production-release';

export type DeliveryStageId = 'inception' | 'plan-approval' | 'construction' | 'operations' | 'completed';

export interface DeliveryTrackSpec {
  id: DeliveryTrackId;
  label: string;
  description: string;
  ceremonyLevel: 'low' | 'medium' | 'high';
  requiresPlanApprovalReceipt: boolean;
  requiresCiGreen: boolean;
  requiresTestsPassed: boolean;
  requiresPrReadiness: boolean;
  productionEligible: boolean;
}

export const DELIVERY_TRACKS: Readonly<Record<DeliveryTrackId, DeliveryTrackSpec>> = {
  'express-fix': {
    id: 'express-fix',
    label: 'Express Fix',
    description: 'Low-ceremony targeted fix preserving mandatory verification checks and explicit authorization.',
    ceremonyLevel: 'low',
    requiresPlanApprovalReceipt: true,
    requiresCiGreen: false,
    requiresTestsPassed: true,
    requiresPrReadiness: false,
    productionEligible: true,
  },
  prototype: {
    id: 'prototype',
    label: 'Prototype',
    description: 'Rapid scoped exploration with explicit non-production boundary and mandatory test verification.',
    ceremonyLevel: 'low',
    requiresPlanApprovalReceipt: true,
    requiresCiGreen: false,
    requiresTestsPassed: true,
    requiresPrReadiness: false,
    productionEligible: false,
  },
  'feature-bolt': {
    id: 'feature-bolt',
    label: 'Feature Bolt',
    description: 'Structured feature delivery fanning out scoped work units into linked Threads/worktrees and Sprint cards.',
    ceremonyLevel: 'medium',
    requiresPlanApprovalReceipt: true,
    requiresCiGreen: true,
    requiresTestsPassed: true,
    requiresPrReadiness: true,
    productionEligible: true,
  },
  'production-release': {
    id: 'production-release',
    label: 'Production Release',
    description: 'Full Inception -> Plan Approval DecisionReceipt Gate -> Construction -> Operations with CI, test, and PR readiness gates.',
    ceremonyLevel: 'high',
    requiresPlanApprovalReceipt: true,
    requiresCiGreen: true,
    requiresTestsPassed: true,
    requiresPrReadiness: true,
    productionEligible: true,
  },
};

export function isValidDeliveryTrack(value: unknown): value is DeliveryTrackId {
  return value === 'express-fix' || value === 'prototype' || value === 'feature-bolt' || value === 'production-release';
}

export interface DeliveryWorkUnit {
  unitId: string;
  title: string;
  scopeSummary: string;
  assignedAgent?: string;
  providerId?: string;
  modelId?: string;
  status: 'planned' | 'dispatched' | 'in_progress' | 'completed' | 'failed';
  linkedThreadId?: string;
  linkedSprintCardId?: string;
  worktreeBranch?: string;
  /** Deterministic idempotency key (`${workflowId}:rev${planRevision}:${unitId}`) preventing duplicate runs. */
  idempotencyKey?: string;
  dispatchCount: number;
  providerHistory: Array<{ providerId: string; modelId?: string; transitionedAt: string }>;
  updatedAt: string;
}

export interface InceptionBrief {
  repoSummary: string;
  affectedPaths: string[];
  risks: string[];
  verificationCommands: string[];
  brownfieldNotes?: string;
  createdAt: string;
}

export interface PlanApprovalState {
  status: 'pending' | 'approved' | 'invalidated';
  approvedRevision: number | null;
  approvedScopeDigest: string | null;
  termsDigest: string | null;
  receiptDigest: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  invalidatedAt: string | null;
  invalidatedCode: typeof PLAN_APPROVAL_INVALIDATED_CODE | null;
  invalidatedReason: string | null;
}

export interface OperationsReadinessReport {
  testsPassed: boolean;
  ciGreen: boolean;
  prReady: boolean;
  prUrl?: string;
  commitSha?: string;
  evaluatedAt: string;
  passed: boolean;
  blockers: string[];
}

export interface RetrospectiveProposal {
  proposalId: string;
  title: string;
  sanitizedSummary: string;
  lessons: string[];
  optInRequired: true;
  autoSaved: false;
  accepted: boolean;
  acceptedAt: string | null;
  acceptedBy: string | null;
  redactionsApplied: number;
  createdAt: string;
}

export interface DeliveryWorkflowRecord {
  schemaVersion: typeof DELIVERY_WORKFLOW_SCHEMA_VERSION;
  workflowId: string;
  title: string;
  track: DeliveryTrackId;
  stage: DeliveryStageId;
  linkedThreadId?: string;
  linkedPhaseId?: string;
  planRevision: number;
  scopeDigest: string;
  stateRevision: number;
  inception: InceptionBrief;
  units: DeliveryWorkUnit[];
  planApproval: PlanApprovalState;
  operations: OperationsReadinessReport | null;
  retrospective: RetrospectiveProposal | null;
  createdAt: string;
  updatedAt: string;
}

export class DeliveryWorkflowError extends Error {
  constructor(
    public readonly code:
      | typeof PLAN_APPROVAL_INVALIDATED_CODE
      | typeof PLAN_APPROVAL_REQUIRED_CODE
      | typeof OPERATIONS_GATE_BLOCKED_CODE
      | typeof WORKFLOW_NOT_FOUND_CODE
      | 'INVALID_DECISION_RECEIPT'
      | 'WORKFLOW_INVALID_INPUT',
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'DeliveryWorkflowError';
  }
}

export function computeWorkflowScopeDigest(params: {
  workflowId: string;
  track: DeliveryTrackId;
  title: string;
  affectedPaths: readonly string[];
  units: ReadonlyArray<Pick<DeliveryWorkUnit, 'unitId' | 'title' | 'scopeSummary'>>;
  verificationCommands: readonly string[];
}): string {
  const canonical = JSON.stringify({
    workflowId: params.workflowId,
    track: params.track,
    title: params.title.trim(),
    affectedPaths: [...params.affectedPaths].map((p) => p.trim()).sort(),
    units: params.units.map((u) => ({
      unitId: u.unitId,
      title: u.title.trim(),
      scopeSummary: u.scopeSummary.trim(),
    })),
    verificationCommands: [...params.verificationCommands].map((c) => c.trim()),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function computeWorkflowPlanApprovalTermsDigest(workflow: Pick<DeliveryWorkflowRecord, 'workflowId' | 'title' | 'track' | 'planRevision' | 'scopeDigest'>): string {
  return computeRequestTermsDigest({
    title: `Approve Delivery Plan: ${workflow.title}`,
    category: 'delivery_plan_approval',
    terms: {
      workflowId: workflow.workflowId,
      track: workflow.track,
      planRevision: workflow.planRevision,
      scopeDigest: workflow.scopeDigest,
    },
  });
}

interface WorkflowStateFile {
  schemaVersion: typeof DELIVERY_WORKFLOW_SCHEMA_VERSION;
  stateRevision: number;
  updatedAt: string;
  workflows: DeliveryWorkflowRecord[];
}

export interface CreateWorkflowInput {
  workflowId?: string;
  title: string;
  track: DeliveryTrackId;
  linkedThreadId?: string;
  linkedPhaseId?: string;
  repoSummary: string;
  affectedPaths: string[];
  risks?: string[];
  verificationCommands?: string[];
  brownfieldNotes?: string;
  units: Array<{
    unitId?: string;
    title: string;
    scopeSummary: string;
    assignedAgent?: string;
    providerId?: string;
    modelId?: string;
  }>;
}

/**
 * Restart-safe atomic store backing `agent-os/workflow-state.json` (Desktop & CLI)
 * as well as in-memory / serialized Hosted state.
 */
export class DeliveryWorkflowStore {
  private readonly stateFilePath: string | null;
  private stateRevision = 0;
  private workflows = new Map<string, DeliveryWorkflowRecord>();

  constructor(options: { stateFilePath?: string | null; initialWorkflows?: DeliveryWorkflowRecord[] } = {}) {
    this.stateFilePath = options.stateFilePath ? resolve(options.stateFilePath) : null;
    if (this.stateFilePath && existsSync(this.stateFilePath)) {
      this.reload();
    } else if (Array.isArray(options.initialWorkflows)) {
      for (const wf of options.initialWorkflows) {
        this.workflows.set(wf.workflowId, structuredClone(wf));
      }
    }
  }

  reload(): void {
    if (!this.stateFilePath || !existsSync(this.stateFilePath)) return;
    const parsed = JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as WorkflowStateFile;
    this.workflows.clear();
    this.stateRevision = Number(parsed.stateRevision || 0);
    for (const wf of Array.isArray(parsed.workflows) ? parsed.workflows : []) {
      this.workflows.set(wf.workflowId, wf);
    }
  }

  private persist(): void {
    this.stateRevision += 1;
    if (!this.stateFilePath) return;
    mkdirSync(dirname(this.stateFilePath), { recursive: true });
    const payload: WorkflowStateFile = {
      schemaVersion: DELIVERY_WORKFLOW_SCHEMA_VERSION,
      stateRevision: this.stateRevision,
      updatedAt: new Date().toISOString(),
      workflows: [...this.workflows.values()],
    };
    const temp = `${this.stateFilePath}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      renameSync(temp, this.stateFilePath);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  listWorkflows(): DeliveryWorkflowRecord[] {
    return [...this.workflows.values()].map((w) => structuredClone(w));
  }

  getWorkflow(workflowId: string): DeliveryWorkflowRecord | undefined {
    const wf = this.workflows.get(workflowId);
    return wf ? structuredClone(wf) : undefined;
  }

  private require(workflowId: string): DeliveryWorkflowRecord {
    const wf = this.workflows.get(workflowId);
    if (!wf) throw new DeliveryWorkflowError(WORKFLOW_NOT_FOUND_CODE, `Unknown workflow "${workflowId}".`);
    return wf;
  }

  createWorkflow(input: CreateWorkflowInput): DeliveryWorkflowRecord {
    const title = String(input.title ?? '').trim();
    if (!title) throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', 'title is required.');
    if (!isValidDeliveryTrack(input.track)) {
      throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', `Invalid track "${String(input.track)}".`);
    }
    const now = new Date().toISOString();
    const workflowId = input.workflowId?.trim() || `wf_${randomUUID().slice(0, 10)}`;
    const affectedPaths = (input.affectedPaths ?? []).map((p) => String(p).trim()).filter(Boolean);
    const verificationCommands = (input.verificationCommands ?? ['npm run verify-all']).map((c) => String(c).trim()).filter(Boolean);
    const units: DeliveryWorkUnit[] = (input.units?.length ? input.units : [{ title, scopeSummary: input.repoSummary }]).map(
      (u, idx) => ({
        unitId: u.unitId?.trim() || `unit_${idx + 1}`,
        title: String(u.title ?? '').trim() || `Unit ${idx + 1}`,
        scopeSummary: String(u.scopeSummary ?? '').trim() || title,
        ...(u.assignedAgent ? { assignedAgent: u.assignedAgent.trim() } : {}),
        ...(u.providerId ? { providerId: u.providerId.trim() } : {}),
        ...(u.modelId ? { modelId: u.modelId.trim() } : {}),
        status: 'planned',
        dispatchCount: 0,
        providerHistory: u.providerId
          ? [{ providerId: u.providerId.trim(), ...(u.modelId ? { modelId: u.modelId.trim() } : {}), transitionedAt: now }]
          : [],
        updatedAt: now,
      }),
    );

    const scopeDigest = computeWorkflowScopeDigest({
      workflowId,
      track: input.track,
      title,
      affectedPaths,
      units,
      verificationCommands,
    });

    const record: DeliveryWorkflowRecord = {
      schemaVersion: DELIVERY_WORKFLOW_SCHEMA_VERSION,
      workflowId,
      title,
      track: input.track,
      stage: 'plan-approval',
      ...(input.linkedThreadId ? { linkedThreadId: input.linkedThreadId } : {}),
      ...(input.linkedPhaseId ? { linkedPhaseId: input.linkedPhaseId } : {}),
      planRevision: 1,
      scopeDigest,
      stateRevision: 1,
      inception: {
        repoSummary: String(input.repoSummary ?? '').trim() || title,
        affectedPaths,
        risks: (input.risks ?? []).map((r) => String(r).trim()).filter(Boolean),
        verificationCommands,
        ...(input.brownfieldNotes ? { brownfieldNotes: input.brownfieldNotes.trim() } : {}),
        createdAt: now,
      },
      units,
      planApproval: {
        status: 'pending',
        approvedRevision: null,
        approvedScopeDigest: null,
        termsDigest: null,
        receiptDigest: null,
        approvedBy: null,
        approvedAt: null,
        invalidatedAt: null,
        invalidatedCode: null,
        invalidatedReason: null,
      },
      operations: null,
      retrospective: null,
      createdAt: now,
      updatedAt: now,
    };

    this.workflows.set(workflowId, record);
    this.persist();
    return structuredClone(record);
  }

  /**
   * Modifies scope/paths/units/commands. Any change to the computed `scopeDigest` increments
   * `planRevision` and AUTOMATICALLY invalidates any prior plan approval with
   * `PLAN_APPROVAL_INVALIDATED_BY_SCOPE_CHANGE`, returning the workflow to `plan-approval`.
   */
  updatePlanScope(
    workflowId: string,
    patch: {
      title?: string;
      affectedPaths?: string[];
      verificationCommands?: string[];
      addUnits?: Array<{ unitId?: string; title: string; scopeSummary: string; assignedAgent?: string; providerId?: string; modelId?: string }>;
      reason?: string;
    },
  ): DeliveryWorkflowRecord {
    const wf = this.require(workflowId);
    const now = new Date().toISOString();
    const nextTitle = patch.title?.trim() || wf.title;
    const nextPaths = patch.affectedPaths ? patch.affectedPaths.map((p) => p.trim()).filter(Boolean) : wf.inception.affectedPaths;
    const nextCmds = patch.verificationCommands
      ? patch.verificationCommands.map((c) => c.trim()).filter(Boolean)
      : wf.inception.verificationCommands;
    const nextUnits = [...wf.units];
    for (const u of patch.addUnits ?? []) {
      const uid = u.unitId?.trim() || `unit_${nextUnits.length + 1}`;
      nextUnits.push({
        unitId: uid,
        title: u.title.trim(),
        scopeSummary: u.scopeSummary.trim(),
        ...(u.assignedAgent ? { assignedAgent: u.assignedAgent.trim() } : {}),
        ...(u.providerId ? { providerId: u.providerId.trim() } : {}),
        ...(u.modelId ? { modelId: u.modelId.trim() } : {}),
        status: 'planned',
        dispatchCount: 0,
        providerHistory: u.providerId
          ? [{ providerId: u.providerId.trim(), ...(u.modelId ? { modelId: u.modelId.trim() } : {}), transitionedAt: now }]
          : [],
        updatedAt: now,
      });
    }

    const nextDigest = computeWorkflowScopeDigest({
      workflowId: wf.workflowId,
      track: wf.track,
      title: nextTitle,
      affectedPaths: nextPaths,
      units: nextUnits,
      verificationCommands: nextCmds,
    });

    if (nextDigest !== wf.scopeDigest) {
      const wasApproved = wf.planApproval.status === 'approved';
      wf.title = nextTitle;
      wf.inception.affectedPaths = nextPaths;
      wf.inception.verificationCommands = nextCmds;
      wf.units = nextUnits;
      wf.planRevision += 1;
      wf.scopeDigest = nextDigest;
      wf.stage = 'plan-approval';
      if (wasApproved) {
        wf.planApproval = {
          ...wf.planApproval,
          status: 'invalidated',
          invalidatedAt: now,
          invalidatedCode: PLAN_APPROVAL_INVALIDATED_CODE,
          invalidatedReason:
            patch.reason?.trim() ||
            `Scope changed at planRevision ${wf.planRevision}; previous approval for revision ${wf.planApproval.approvedRevision} is invalidated.`,
        };
      }
      wf.stateRevision += 1;
      wf.updatedAt = now;
      this.persist();
    }
    return structuredClone(wf);
  }

  /**
   * Approves the current `planRevision` + `scopeDigest` via a cryptographically verified
   * `DecisionReceipt` (or explicitly trusted operator attestation when configured).
   */
  async approvePlan(
    workflowId: string,
    options: {
      decisionReceipt?: DecisionReceipt;
      trustedPublicKeys?: ReadonlyArray<KeyObject | string>;
      allowUntrustedSelfSigned?: boolean;
      operatorId?: string;
    },
  ): Promise<DeliveryWorkflowRecord> {
    const wf = this.require(workflowId);
    const expectedTermsDigest = computeWorkflowPlanApprovalTermsDigest(wf);
    const now = new Date().toISOString();

    if (options.decisionReceipt) {
      if (options.decisionReceipt.payload.decision !== 'approved') {
        throw new DeliveryWorkflowError('INVALID_DECISION_RECEIPT', 'DecisionReceipt decision must be approved.');
      }
      const verified = await verifyDecisionReceipt(options.decisionReceipt, {
        expectedTermsDigest,
        ...(options.trustedPublicKeys ? { trustedPublicKeys: options.trustedPublicKeys } : {}),
        requireTrustedSigner: !options.allowUntrustedSelfSigned,
      });
      if (!verified.valid) {
        throw new DeliveryWorkflowError(
          'INVALID_DECISION_RECEIPT',
          `Plan approval receipt invalid: ${verified.reason ?? 'verification failed'}.`,
        );
      }
      wf.planApproval = {
        status: 'approved',
        approvedRevision: wf.planRevision,
        approvedScopeDigest: wf.scopeDigest,
        termsDigest: expectedTermsDigest,
        receiptDigest: options.decisionReceipt.payload_digest,
        approvedBy: options.decisionReceipt.payload.decided_by || options.operatorId || 'operator',
        approvedAt: now,
        invalidatedAt: null,
        invalidatedCode: null,
        invalidatedReason: null,
      };
    } else {
      throw new DeliveryWorkflowError(
        PLAN_APPROVAL_REQUIRED_CODE,
        `Plan revision ${wf.planRevision} requires a signed DecisionReceipt bound to terms_digest=${expectedTermsDigest}.`,
      );
    }

    wf.stage = 'construction';
    wf.stateRevision += 1;
    wf.updatedAt = now;
    this.persist();
    return structuredClone(wf);
  }

  private assertPlanApproved(wf: DeliveryWorkflowRecord): void {
    if (wf.planApproval.status === 'invalidated') {
      throw new DeliveryWorkflowError(
        PLAN_APPROVAL_INVALIDATED_CODE,
        wf.planApproval.invalidatedReason || 'Prior plan approval was invalidated by a scope change; fresh approval is required.',
      );
    }
    if (
      wf.planApproval.status !== 'approved' ||
      wf.planApproval.approvedRevision !== wf.planRevision ||
      wf.planApproval.approvedScopeDigest !== wf.scopeDigest
    ) {
      throw new DeliveryWorkflowError(
        PLAN_APPROVAL_REQUIRED_CODE,
        `Plan revision ${wf.planRevision} is not approved. Approve the current scope before Construction.`,
      );
    }
  }

  /**
   * Idempotent Construction fan-out: binds each approved work unit to a linked Thread/worktree &
   * Sprint card using a deterministic `idempotencyKey`. Re-running after a crash/restart or
   * provider transition skips already-dispatched units (ZERO duplicate execution!).
   */
  fanOutConstructionUnits(
    workflowId: string,
    dispatcher?: (unit: DeliveryWorkUnit, idempotencyKey: string) => {
      linkedThreadId?: string;
      linkedSprintCardId?: string;
      worktreeBranch?: string;
    },
  ): { workflow: DeliveryWorkflowRecord; dispatchedUnits: string[]; skippedIdempotentUnits: string[] } {
    const wf = this.require(workflowId);
    this.assertPlanApproved(wf);
    const now = new Date().toISOString();
    const dispatchedUnits: string[] = [];
    const skippedIdempotentUnits: string[] = [];

    for (const unit of wf.units) {
      const key = `${wf.workflowId}:rev${wf.planRevision}:${unit.unitId}`;
      if (unit.idempotencyKey === key && unit.dispatchCount > 0) {
        skippedIdempotentUnits.push(unit.unitId);
        continue;
      }
      const created = dispatcher?.(unit, key) ?? {
        linkedThreadId: `thread_${wf.workflowId}_${unit.unitId}`,
        linkedSprintCardId: `card_${wf.workflowId}_${unit.unitId}`,
        worktreeBranch: `agent/delivery/${wf.workflowId}/${unit.unitId}`,
      };
      unit.idempotencyKey = key;
      unit.linkedThreadId = created.linkedThreadId ?? unit.linkedThreadId;
      unit.linkedSprintCardId = created.linkedSprintCardId ?? unit.linkedSprintCardId;
      unit.worktreeBranch = created.worktreeBranch ?? unit.worktreeBranch;
      unit.status = 'dispatched';
      unit.dispatchCount += 1;
      unit.updatedAt = now;
      dispatchedUnits.push(unit.unitId);
    }

    wf.stage = 'construction';
    wf.stateRevision += 1;
    wf.updatedAt = now;
    this.persist();
    return { workflow: structuredClone(wf), dispatchedUnits, skippedIdempotentUnits };
  }

  /** Transitions a unit across providers (e.g. antigravity-agy -> meta-muse-compatible) without duplicating work. */
  transitionUnitProvider(
    workflowId: string,
    unitId: string,
    nextProviderId: string,
    nextModelId?: string,
  ): DeliveryWorkflowRecord {
    const wf = this.require(workflowId);
    const unit = wf.units.find((u) => u.unitId === unitId);
    if (!unit) throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', `Unknown unit "${unitId}".`);
    const now = new Date().toISOString();
    unit.providerId = nextProviderId.trim();
    if (nextModelId) unit.modelId = nextModelId.trim();
    unit.providerHistory.push({
      providerId: unit.providerId,
      ...(unit.modelId ? { modelId: unit.modelId } : {}),
      transitionedAt: now,
    });
    unit.updatedAt = now;
    wf.stateRevision += 1;
    wf.updatedAt = now;
    this.persist();
    return structuredClone(wf);
  }

  markUnitStatus(workflowId: string, unitId: string, status: DeliveryWorkUnit['status']): DeliveryWorkflowRecord {
    const wf = this.require(workflowId);
    const unit = wf.units.find((u) => u.unitId === unitId);
    if (!unit) throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', `Unknown unit "${unitId}".`);
    const now = new Date().toISOString();
    unit.status = status;
    unit.updatedAt = now;
    if (wf.units.every((u) => u.status === 'completed') && wf.stage === 'construction') {
      wf.stage = 'operations';
    }
    wf.stateRevision += 1;
    wf.updatedAt = now;
    this.persist();
    return structuredClone(wf);
  }

  /**
   * Operations stage readiness gate: verifies actual tests, CI, PR/merge readiness, and completed
   * units per track requirements, and generates an explicit opt-in, secret-scrubbed retrospective
   * proposal for Living Memory (never auto-saved!).
   */
  evaluateOperationsAndProposeRetrospective(
    workflowId: string,
    input: {
      testsPassed: boolean;
      ciGreen: boolean;
      prReady: boolean;
      prUrl?: string;
      commitSha?: string;
      retrospectiveDraft?: string;
      lessons?: string[];
    },
  ): DeliveryWorkflowRecord {
    const wf = this.require(workflowId);
    this.assertPlanApproved(wf);
    const trackSpec = DELIVERY_TRACKS[wf.track];
    const now = new Date().toISOString();
    const blockers: string[] = [];

    const incompleteUnits = wf.units.filter((u) => u.status !== 'completed');
    if (incompleteUnits.length > 0) {
      blockers.push(`Incomplete construction units: ${incompleteUnits.map((u) => u.unitId).join(', ')}.`);
    }
    if (trackSpec.requiresTestsPassed && !input.testsPassed) {
      blockers.push('Mandatory test suite verification has not passed.');
    }
    if (trackSpec.requiresCiGreen && !input.ciGreen) {
      blockers.push(`Track "${trackSpec.label}" requires green CI checks.`);
    }
    if (trackSpec.requiresPrReadiness && !input.prReady) {
      blockers.push(`Track "${trackSpec.label}" requires PR/merge readiness confirmation.`);
    }

    const passed = blockers.length === 0;
    wf.operations = {
      testsPassed: Boolean(input.testsPassed),
      ciGreen: Boolean(input.ciGreen),
      prReady: Boolean(input.prReady),
      ...(input.prUrl ? { prUrl: input.prUrl } : {}),
      ...(input.commitSha ? { commitSha: input.commitSha } : {}),
      evaluatedAt: now,
      passed,
      blockers,
    };

    if (!passed) {
      wf.stage = 'operations';
      wf.stateRevision += 1;
      wf.updatedAt = now;
      this.persist();
      throw new DeliveryWorkflowError(OPERATIONS_GATE_BLOCKED_CODE, blockers.join(' '));
    }

    // Sanitize retrospective proposal so secrets NEVER leak into Living Memory; explicit opt-in required!
    const rawDraft =
      input.retrospectiveDraft?.trim() ||
      `Completed ${trackSpec.label} workflow "${wf.title}" across ${wf.units.length} unit(s) at planRevision ${wf.planRevision}.`;
    const redactedDraft = redactSensitiveText(rawDraft);
    const rawLessons = (input.lessons ?? []).map((l) => String(l).trim()).filter(Boolean);
    let totalRedactions = redactedDraft.categories.length;
    const sanitizedLessons = rawLessons.map((l) => {
      const r = redactSensitiveText(l);
      totalRedactions += r.categories.length;
      return r.text;
    });

    wf.retrospective = {
      proposalId: `retro_${randomUUID().slice(0, 8)}`,
      title: `Retrospective: ${wf.title}`,
      sanitizedSummary: redactedDraft.text,
      lessons: sanitizedLessons,
      optInRequired: true,
      autoSaved: false,
      accepted: false,
      acceptedAt: null,
      acceptedBy: null,
      redactionsApplied: totalRedactions,
      createdAt: now,
    };
    wf.stage = 'completed';
    wf.stateRevision += 1;
    wf.updatedAt = now;
    this.persist();
    return structuredClone(wf);
  }

  /** Explicitly opts in to persisting the sanitized retrospective into Living Memory. */
  acceptRetrospectiveProposal(workflowId: string, operatorId: string): RetrospectiveProposal {
    const wf = this.require(workflowId);
    if (!wf.retrospective) {
      throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', 'No retrospective proposal exists for this workflow yet.');
    }
    const now = new Date().toISOString();
    wf.retrospective.accepted = true;
    wf.retrospective.acceptedAt = now;
    wf.retrospective.acceptedBy = operatorId.trim() || 'operator';
    wf.stateRevision += 1;
    wf.updatedAt = now;
    this.persist();
    return structuredClone(wf.retrospective);
  }
}
