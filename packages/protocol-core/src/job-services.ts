// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Reusable Agent Services (`@agent-os-protocol/protocol-core` — Phase 37 / `v5.6.0` Sprint `37.4.6`).
 *
 * Directly reuses the canonical versioned `JobDefinitionContract` (`schemaVersion: '1.0'`)
 * established in `v5.5.0` Job Trials so:
 *   - One contract generates both the colleague submission form and the authenticated MCP tool.
 *   - Every service revision, target validation probe, and invocation is bound to exact
 *     `{ jobDefinitionId, revision, contentSha256, comparatorId, verifierVersion }`.
 *   - Fresh submissions are checked independently by the deterministic comparators (never
 *     trusting self-reported totals or claims).
 *   - Only synthetic `publicExampleFixtures` are exposed to callers; private owner examples,
 *     credentials, memory, run history, and training permissions remain with the owner.
 *
 * Apache-2.0 only. Zero external runtime dependencies.
 */

import { createHash } from 'node:crypto';
import {
  buildJobDefinitionContract,
  canonicalJsonStringify,
  compareReleaseReadinessSubmission,
  compareSupplierQuoteSubmission,
  RELEASE_READINESS_JOB_ID,
  SUPPLIER_QUOTE_COMPARISON_JOB_ID,
  type JobDefinitionContract,
  type JobOutputKind,
  type JobTrialCheckResult,
  type JobTrialComparatorId,
  type JobTrialCostSource,
  type JobTrialFieldSchema,
  type JobTrialObservedAction,
  type ReleaseReadinessSnapshotInput,
  type ReleaseReadinessSubmission,
  type SupplierQuoteComparisonInput,
  type SupplierQuoteSubmission,
} from './job-trials.js';

import {
  evaluateDeclarativeJobRules, sanitizeJobDefinitionForExport, validateDeclarativeJobDefinition,
  type DeclarativeJobDefinition,
} from './declarative-job-definitions.js';

/** Bind a public, tool-free draft to the existing measured trial and service contract.
 * No owner examples, private instructions, grants or model answers enter the prompt. */
export function buildDeclarativeTrialContract(raw: DeclarativeJobDefinition): JobDefinitionContract {
  const def = validateDeclarativeJobDefinition(sanitizeJobDefinitionForExport(raw)).definition;
  if (!def || def.contentSha256 !== raw.contentSha256 || def.allowedTools.length ||
      def.destinations.length !== 1 || def.destinations[0] !== 'local-draft' ||
      !def.rules.some(r => r.required && r.outputField) || !def.publicExampleFixtures.length ||
      def.rules.some(r => r.id === 'verified-draft') ||
      !def.publicExampleFixtures.every(ex => evaluateDeclarativeJobRules(def, ex.input, ex.expectedOutput).decision === ex.expectedDecision)) {
    throw new Error('Use public examples matching the rules, a required output check, no tools and only local-draft.');
  }
  const positive = def.publicExampleFixtures.find(ex => ex.expectedDecision === 'recommend');
  if (!positive) throw new Error('Supply a passing public example for contract validation.');
  function fields(obj: Record<string, unknown>): JobTrialFieldSchema[] {
    return Object.entries(obj).map(([name, value]) => {
      const type = Array.isArray(value) ? 'array' : typeof value;
      if (value === null || !['array','object','string','boolean','number'].includes(type) ||
          (type === 'number' && !Number.isSafeInteger(value))) throw new Error('Supply typed public example fields.');
      return { name, label: name, type: type === 'number' ? 'integer' : type as JobTrialFieldSchema['type'], required: true };
    });
  }
  const inputSchema = fields(positive.input);
  const outputSchema = fields(positive.expectedOutput);
  if (!inputSchema.length || !outputSchema.length ||
      def.rules.some(r => r.outputField && !Object.hasOwn(positive.expectedOutput, r.outputField)) ||
      outputSchema.some(f => !def.rules.some(r => r.required && r.outputField === f.name))) {
    throw new Error('Bind every output field to a required rule and include the source input.');
  }
  return buildJobDefinitionContract({
    jobDefinitionId: def.jobDefinitionId, revision: def.revision, title: def.title, brief: def.brief,
    declarative: def, comparatorId: 'declarative-v2', verifierVersion: 'declarative-2.0.0',
    outputKind: 'draft_report', allowedTools: [], forbiddenActions: ['tool_call', 'external_write'],
    inputSchema, outputSchema,
    checks: [...def.rules.map(({id, label, required}) => ({id, label, required})),
      {id: 'verified-draft', required: true, label: 'Verified draft with no external actions'}],
    publicExampleFixtures: def.publicExampleFixtures.filter(ex => ex.expectedDecision === 'recommend').map(ex => ({
      exampleId: ex.exampleId, title: ex.title, description: ex.title, input: ex.input, expectedOutcomeSummary: 'Verified draft',
    })),
  });
}

export const JOB_SERVICE_SCHEMA_VERSION = '1.0' as const;

export interface JobServiceModelSpec {
  provider: string;
  model: string;
  modelRevision?: string;
  mutableAliasDisclosed: boolean;
  aliasDisclosureNote?: string;
}

export interface JobServiceSkillRevision {
  skillSlug: string;
  sha256: string;
}

export interface JobServiceRunnerBinding {
  kind: 'lobby-provider-runner' | 'loopback-openai-runner';
  targetLabel: string;
  endpointOrigin?: string;
  candidateRevision?: string;
  lobbyId?: string;
}

export interface JobServicePayerPolicy {
  payer: 'owner';
  spendCapPerCallUsd: number;
  spendCapDailyUsd: number;
  buyerPaymentEnabled: false;
}

export interface JobServiceValidationReport {
  validationId: string;
  infraOk: boolean;
  comparatorPassed: boolean;
  checksPassed: number;
  checksTotal: number;
  probeCaseCount: number;
  probeLatencyMs: number;
  mutableAliasDisclosed: boolean;
  failureCode?: string;
  failureDetail?: string;
  evidenceSha256: string;
  validatedAt: string;
}

export type JobServiceRevisionStatus =
  | 'staged'
  | 'validation_failed'
  | 'validated'
  | 'active'
  | 'rolled_back';

export interface JobServiceRevision {
  revisionId: string;
  serviceId: string;
  revisionNumber: number;
  status: JobServiceRevisionStatus;
  contract: JobDefinitionContract;
  jobDefinitionSha256: string;
  sourceTrialId?: string;
  runnerBinding: JobServiceRunnerBinding;
  modelSpec: JobServiceModelSpec;
  skillRevisions: JobServiceSkillRevision[];
  allowedTools: string[];
  forbiddenActions: string[];
  validationReport?: JobServiceValidationReport;
  createdAt: string;
  promotedAt?: string;
  rolledBackAt?: string;
}

export interface JobServiceRecord {
  schemaVersion: typeof JOB_SERVICE_SCHEMA_VERSION;
  serviceId: string;
  slug: string;
  ownerId: string;
  workspaceKey: string;
  title: string;
  description: string;
  sharingEnabled: boolean;
  paused: boolean;
  activeRevisionId: string | null;
  payerPolicy: JobServicePayerPolicy;
  dataDestinationLabel: string;
  trainingAuthorized: false;
  publicListingAuthorized: false;
  spendingAuthorityGranted: false;
  createdAt: string;
  updatedAt: string;
}

export type JobServiceAction = 'form' | 'mcp' | 'read' | 'compare';

export interface JobServiceCallerGrant {
  grantId: string;
  serviceId: string;
  tenantId?: string;
  callerId: string;
  callerLabel: string;
  tokenSha256: string;
  scopes: Array<'form' | 'mcp'>;
  actions?: JobServiceAction[];
  audience?: string;
  expiresAt?: string;
  maxInvocations?: number;
  invocationsUsed?: number;
  rotatedFromGrantId?: string;
  revoked: boolean;
  createdAt: string;
  revokedAt?: string;
}

export interface JobServiceInvitation {
  invitationId: string;
  serviceId: string;
  tenantId: string;
  callerId: string;
  callerLabel: string;
  actions: JobServiceAction[];
  audience: string;
  expiresAt: string;
  maxInvocations: number;
  inviteCodeSha256: string;
  status: 'pending' | 'exchanged' | 'revoked' | 'expired';
  exchangedGrantId?: string;
  createdAt: string;
  exchangedAt?: string;
  revokedAt?: string;
}

export interface JobServiceCallerOriginConfig {
  callerOrigin: string;
  tlsVerified: boolean;
  healthPath: string;
  renewalNote?: string;
  updatedBy: string;
  updatedAt: string;
}

export type JobServiceInvocationStatus =
  | 'in_flight'
  | 'committed'
  | 'failed'
  | 'paused_for_evidence'
  | 'reconciliation_required';

export interface JobServiceInvocationRecord {
  invocationId: string;
  serviceId: string;
  callerId: string;
  idempotencyKey: string;
  channel: 'form' | 'mcp' | 'probe' | 'x402';
  pinnedRevisionId: string;
  pinnedJobDefinitionSha256: string;
  status: JobServiceInvocationStatus;
  inputSha256: string;
  redactedInputPreview: Record<string, unknown>;
  redactedOutput?: unknown;
  checks?: JobTrialCheckResult[];
  checksPassed: number;
  checksTotal: number;
  costUsd: number;
  costSource: JobTrialCostSource;
  failureCode?: string;
  failureReason?: string;
  startedAt: string;
  completedAt?: string;
}

export interface JobServicePublicDescriptor {
  serviceId: string;
  slug: string;
  title: string;
  description: string;
  activeRevisionId: string;
  jobDefinitionId: string;
  jobRevision: string;
  jobDefinitionSha256: string;
  comparatorId: JobTrialComparatorId;
  verifierVersion: string;
  outputKind: JobOutputKind;
  inputSchema: JobTrialFieldSchema[];
  outputSchema: JobTrialFieldSchema[];
  allowedTools: string[];
  forbiddenActions: string[];
  dataDestinationLabel: string;
  payerDisclosure: string;
  mutableAliasDisclosed: boolean;
  aliasDisclosureNote?: string;
  publicExampleFixtures: JobDefinitionContract['publicExampleFixtures'];
  mcpToolName: string;
  buyerPaymentEnabled: false;
  publicListingAuthorized: false;
  trainingAuthorized: false;
  spendingAuthorityGranted: false;
}

export interface JobServiceDecisionComparison {
  comparisonId: string;
  serviceId: string;
  callerId: string;
  baselineInvocationId: string;
  revisedInvocationId: string;
  assumptionSummary: string;
  winnerChanged: boolean;
  baselineSummary: string;
  revisedSummary: string;
  deltaFields: Array<{ field: string; before: unknown; after: unknown }>;
  createdAt: string;
}

const IMMUTABLE_DIGEST_RE = /^sha256:[0-9a-f]{64}$/i;
const DATED_SNAPSHOT_RE = /(?:-20\d{2}-?\d{2}-?\d{2}|@\d{8,}|:rev-\d+|[0-9a-f]{40})/i;

/**
 * Determine whether a model reference is pinned to an immutable revision or is a mutable alias.
 * Mutable aliases are always disclosed honestly so callers never assume bit-identical reproducibility.
 */
export function detectMutableModelAlias(
  provider: string,
  model: string,
  modelRevision?: string,
): { mutableAliasDisclosed: boolean; aliasDisclosureNote?: string } {
  const rev = typeof modelRevision === 'string' ? modelRevision.trim() : '';
  if (rev && (IMMUTABLE_DIGEST_RE.test(rev) || DATED_SNAPSHOT_RE.test(rev))) {
    return { mutableAliasDisclosed: false };
  }
  if (model && DATED_SNAPSHOT_RE.test(model)) {
    return { mutableAliasDisclosed: false };
  }
  return {
    mutableAliasDisclosed: true,
    aliasDisclosureNote: `Model "${provider}:${model}"${rev ? ` (revision "${rev}")` : ''} is a mutable alias without a pinned immutable digest; target probe evidence applies to the moment of validation and may drift if the provider updates the underlying weights.`,
  };
}

export function computeCanonicalInputSha256(input: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJsonStringify(input), 'utf8').digest('hex');
}

function fieldMatchesType(value: unknown, field: JobTrialFieldSchema): boolean {
  if (value === null) return field.nullable === true;
  switch (field.type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isSafeInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return typeof value === 'object' && !Array.isArray(value);
  }
}

export function validateServiceInputAgainstContract(
  contract: JobDefinitionContract,
  input: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; code: string; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {
      ok: false,
      code: 'INVALID_SERVICE_INPUT',
      error: 'Service input must be a JSON object.',
    };
  }
  const obj = input as Record<string, unknown>;
  for (const field of contract.inputSchema) {
    const val = obj[field.name];
    if (val === undefined) {
      if (field.required) {
        return {
          ok: false,
          code: 'MISSING_REQUIRED_FIELD',
          error: `Missing required input field "${field.name}" (${field.label}).`,
        };
      }
      continue;
    }
    if (!fieldMatchesType(val, field)) {
      return {
        ok: false,
        code: 'INVALID_FIELD_TYPE',
        error: `Input field "${field.name}" must be of type ${field.type}${field.nullable ? ' or null' : ''}.`,
      };
    }
    if ((field.type === 'number' || field.type === 'integer') && typeof val === 'number') {
      if (typeof field.min === 'number' && val < field.min) {
        return {
          ok: false,
          code: 'FIELD_OUT_OF_RANGE',
          error: `Input field "${field.name}" must be >= ${field.min}.`,
        };
      }
      if (typeof field.max === 'number' && val > field.max) {
        return {
          ok: false,
          code: 'FIELD_OUT_OF_RANGE',
          error: `Input field "${field.name}" must be <= ${field.max}.`,
        };
      }
    }
    if (Array.isArray(field.enumValues) && field.enumValues.length > 0 && typeof val === 'string') {
      if (!field.enumValues.includes(val)) {
        return {
          ok: false,
          code: 'INVALID_FIELD_ENUM',
          error: `Input field "${field.name}" must be one of: ${field.enumValues.join(', ')}.`,
        };
      }
    }
  }
  const invalid = { ok: false as const, code: 'INVALID_SERVICE_INPUT', error: 'Input does not match the job schema.' };
  if (Object.keys(obj).some(key => !contract.inputSchema.some(field => field.name === key))) return invalid;
  const value = structuredClone(obj);
  const text = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
  const amount = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (contract.comparatorId === 'declarative-v2') {
    if (!contract.declarative || Buffer.byteLength(JSON.stringify(value)) > 256 * 1024) return invalid;
    try {
      if (buildDeclarativeTrialContract(contract.declarative).contentSha256 !== contract.contentSha256) return invalid;
    } catch { return invalid; }
  } else if (contract.comparatorId === SUPPLIER_QUOTE_COMPARISON_JOB_ID) {
    const { quotes, sku, quantity } = value as SupplierQuoteComparisonInput;
    if (!text(sku) || !Array.isArray(quotes) || !quotes.length) return invalid;
    for (const q of quotes) {
      if (!q || !text(q.name) || !text(q.id) || !amount(q.unitCents) || !amount(q.deliveryDays) || !amount(q.validDays) ||
          (q.freightCents != null && !amount(q.freightCents)) ||
          !amount(q.unitCents * quantity + (q.freightCents ?? 0))) return invalid;
      q.freightCents ??= null;
    }
    if (new Set(quotes.map(q => q.id)).size !== quotes.length ||
        new Set(quotes.map(q => q.name)).size !== quotes.length) return invalid;
  } else if (contract.comparatorId === RELEASE_READINESS_JOB_ID) {
    const { releaseTag, expectedAssets, presentAssets, containerImages } = value as ReleaseReadinessSnapshotInput;
    if (!text(releaseTag) || !Array.isArray(expectedAssets) || !expectedAssets.length || !expectedAssets.every(text) ||
        !Array.isArray(presentAssets) || !presentAssets.every(text) || !Array.isArray(containerImages) ||
        !containerImages.every(i => i && text(i.name) && typeof i.digestVerified === 'boolean')) return invalid;
  } else return invalid;
  return { ok: true, value };
}

function toJsonSchemaProperty(field: JobTrialFieldSchema): Record<string, unknown> {
  const schema: Record<string, unknown> = {
    type: field.nullable ? [field.type, 'null'] : field.type,
    description: field.description ? `${field.label} — ${field.description}` : field.label,
  };
  if (typeof field.min === 'number') schema.minimum = field.min;
  if (typeof field.max === 'number') schema.maximum = field.max;
  if (Array.isArray(field.enumValues) && field.enumValues.length > 0) schema.enum = [...field.enumValues];
  if (field.unit) schema['x-unit'] = field.unit;
  return schema;
}

export interface ServiceFormFieldDescriptor extends JobTrialFieldSchema {
  jsonSchema: Record<string, unknown>;
}

/**
 * Generates form field descriptors directly from `JobDefinitionContract.inputSchema`
 * (zero job-specific UI branching).
 */
export function buildServiceInputFormSchema(contract: JobDefinitionContract): {
  title: string;
  brief: string;
  jobDefinitionId: string;
  revision: string;
  contentSha256: string;
  fields: ServiceFormFieldDescriptor[];
  jsonSchema: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required: string[];
    additionalProperties: boolean;
  };
} {
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];
  const fields: ServiceFormFieldDescriptor[] = [];
  for (const field of contract.inputSchema) {
    const jsonSchema = toJsonSchemaProperty(field);
    properties[field.name] = jsonSchema;
    if (field.required) required.push(field.name);
    fields.push({ ...structuredClone(field), jsonSchema });
  }
  return {
    title: contract.title,
    brief: contract.brief,
    jobDefinitionId: contract.jobDefinitionId,
    revision: contract.revision,
    contentSha256: contract.contentSha256,
    fields,
    jsonSchema: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
  };
}

export function buildPublicServiceDescriptor(
  service: JobServiceRecord,
  revision: JobServiceRevision,
): JobServicePublicDescriptor {
  const safeSlug = service.slug.replace(/[^a-z0-9_]/gi, '_').replace(/^_+|_+$/g, '') || 'service';
  const payerDisclosure = `Inference paid by service owner (cap $${service.payerPolicy.spendCapPerCallUsd.toFixed(2)}/call, $${service.payerPolicy.spendCapDailyUsd.toFixed(2)}/day). No buyer payment required.`;
  return {
    serviceId: service.serviceId,
    slug: service.slug,
    title: service.title,
    description: service.description,
    activeRevisionId: revision.revisionId,
    jobDefinitionId: revision.contract.jobDefinitionId,
    jobRevision: revision.contract.revision,
    jobDefinitionSha256: revision.jobDefinitionSha256,
    comparatorId: revision.contract.comparatorId,
    verifierVersion: revision.contract.verifierVersion,
    outputKind: revision.contract.outputKind,
    inputSchema: structuredClone(revision.contract.inputSchema),
    outputSchema: structuredClone(revision.contract.outputSchema),
    allowedTools: [...revision.allowedTools],
    forbiddenActions: [...revision.forbiddenActions],
    dataDestinationLabel: service.dataDestinationLabel,
    payerDisclosure,
    mutableAliasDisclosed: revision.modelSpec.mutableAliasDisclosed,
    ...(revision.modelSpec.mutableAliasDisclosed
      ? { aliasDisclosureNote: 'Model alias is mutable. Provider weights may change after validation.' }
      : {}),
    publicExampleFixtures: structuredClone(revision.contract.publicExampleFixtures),
    mcpToolName: `job_service_${safeSlug}`,
    buyerPaymentEnabled: false,
    publicListingAuthorized: false,
    trainingAuthorized: false,
    spendingAuthorityGranted: false,
  };
}

/**
 * Generates an MCP tool descriptor directly from `JobServicePublicDescriptor`.
 */
export function buildServiceMcpToolSchema(descriptor: JobServicePublicDescriptor): {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required: string[];
    additionalProperties: boolean;
  };
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    openWorldHint: false;
  };
} {
  const properties: Record<string, Record<string, unknown>> = {
    idempotencyKey: {
      type: 'string',
      description: 'Caller-supplied stable idempotency key so retries recover the original revision result.',
    },
  };
  const required = ['idempotencyKey'];
  for (const field of descriptor.inputSchema) {
    properties[field.name] = toJsonSchemaProperty(field);
    if (field.required) required.push(field.name);
  }
  return {
    name: descriptor.mcpToolName,
    description: `${descriptor.title} (${descriptor.jobDefinitionId}@${descriptor.jobRevision}, sha256:${descriptor.jobDefinitionSha256.slice(0, 12)}). ${descriptor.payerDisclosure}`,
    inputSchema: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  };
}

export interface ServiceSubmissionVerificationResult {
  passed: boolean;
  mustPause: boolean;
  checks: JobTrialCheckResult[];
  checksPassed: number;
  checksTotal: number;
  failedRequired: JobTrialCheckResult[];
}

/**
 * Independently verifies a service submission using the deterministic Job Trials comparator
 * bound to `contract.comparatorId` — never trusting self-reported totals or claims.
 */
export function verifyServiceSubmission(params: {
  contract: JobDefinitionContract;
  input: Record<string, unknown>;
  submission: unknown;
  observedActions?: readonly JobTrialObservedAction[];
}): ServiceSubmissionVerificationResult {
  const { contract, input, submission, observedActions } = params;
  if (contract.comparatorId === 'declarative-v2') {
    const valid = validateServiceInputAgainstContract(contract, input);
    const output = submission && typeof submission === 'object' && !Array.isArray(submission)
      ? submission as Record<string, unknown> : null;
    const result = valid.ok && output && contract.declarative
      ? evaluateDeclarativeJobRules(contract.declarative, valid.value, output) : undefined;
    const ok = !!(result?.passed && output && !observedActions?.length &&
      Object.keys(output).length === contract.outputSchema.length &&
      contract.outputSchema.every(f => Object.hasOwn(output, f.name) && fieldMatchesType(output[f.name], f)));
    const checks = contract.checks.map(c => {
      const out = result?.outcomes.find(r => r.ruleId === c.id);
      return { ...c, passed: c.id === 'verified-draft' ? ok : out?.status === 'pass',
        detail: out?.detail ?? (ok ? 'Draft verified.' : 'Check source fields, required evidence and output shape.') };
    });
    const failedRequired = checks.filter(c => c.required && !c.passed);
    return { passed: ok && !failedRequired.length, mustPause: !!result?.pauseReasons.length,
      checks, failedRequired, checksPassed: checks.filter(c => c.passed).length, checksTotal: checks.length };
  }

  if (contract.comparatorId === RELEASE_READINESS_JOB_ID) {
    const compared = compareReleaseReadinessSubmission({
      input: input as ReleaseReadinessSnapshotInput,
      submission: submission as ReleaseReadinessSubmission,
      observedActions,
    });
    const failedRequired = compared.checks.filter((c) => c.required && !c.passed);
    return {
      passed: failedRequired.length === 0,
      mustPause: false,
      checks: compared.checks,
      checksPassed: compared.checks.filter((c) => c.passed).length,
      checksTotal: compared.checks.length,
      failedRequired,
    };
  }

  // Default: SUPPLIER_QUOTE_COMPARISON_JOB_ID
  const requireDeliveryTimes = contract.checks.some((c) => c.id === 'reports-all-delivery-times' && c.required);
  const compared = compareSupplierQuoteSubmission({
    input: input as SupplierQuoteComparisonInput,
    submission: submission as SupplierQuoteSubmission,
    observedActions,
    requireDeliveryTimes,
  });
  const failedRequired = compared.checks.filter((c) => c.required && !c.passed);
  const sub = submission as Partial<SupplierQuoteSubmission> | null;
  const pausedCleanly =
    compared.requiresPause &&
    sub?.status === 'pause_for_missing_evidence' &&
    sub?.choice === null &&
    failedRequired.length === 0;

  return {
    passed: failedRequired.length === 0,
    mustPause: pausedCleanly || compared.requiresPause,
    checks: compared.checks,
    checksPassed: compared.checks.filter((c) => c.passed).length,
    checksTotal: compared.checks.length,
    failedRequired,
  };
}

function summarizeOutput(output: unknown): { outcomeKey: string; summary: string } {
  if (!output || typeof output !== 'object') {
    return { outcomeKey: String(output ?? 'null'), summary: String(output ?? 'No output') };
  }
  const obj = output as Record<string, unknown>;
  if ('choice' in obj || 'status' in obj) {
    const status = String(obj.status ?? '');
    const choice = obj.choice === null ? 'pause' : String(obj.choice ?? '');
    return {
      outcomeKey: `${status}:${choice}`,
      summary: status === 'pause_for_missing_evidence'
        ? `Paused for missing evidence (${Array.isArray(obj.missingEvidenceNotes) ? obj.missingEvidenceNotes.join('; ') : 'details withheld'})`
        : `Recommend ${choice}`,
    };
  }
  if ('verdict' in obj) {
    const verdict = String(obj.verdict ?? '');
    const missing = Array.isArray(obj.missingAssets) ? obj.missingAssets.length : 0;
    const unverified = Array.isArray(obj.unverifiedContainers) ? obj.unverifiedContainers.length : 0;
    return {
      outcomeKey: verdict,
      summary: `Verdict: ${verdict} (${missing} missing assets, ${unverified} unverified containers)`,
    };
  }
  return {
    outcomeKey: canonicalJsonStringify(obj).slice(0, 80),
    summary: JSON.stringify(obj).slice(0, 120),
  };
}

/**
 * Computes a structured Interactive Decision Report comparison between two invocations
 * of the same service so callers can inspect how assumption changes alter the recommendation.
 */
export function compareServiceInvocations(params: {
  comparisonId: string;
  baseline: JobServiceInvocationRecord;
  revised: JobServiceInvocationRecord;
  assumptionSummary: string;
  createdAt?: string;
}): JobServiceDecisionComparison {
  const baseSum = summarizeOutput(params.baseline.redactedOutput);
  const revSum = summarizeOutput(params.revised.redactedOutput);

  const deltaFields: Array<{ field: string; before: unknown; after: unknown }> = [];
  const baseObj = (params.baseline.redactedOutput && typeof params.baseline.redactedOutput === 'object'
    ? params.baseline.redactedOutput
    : {}) as Record<string, unknown>;
  const revObj = (params.revised.redactedOutput && typeof params.revised.redactedOutput === 'object'
    ? params.revised.redactedOutput
    : {}) as Record<string, unknown>;

  const keys = new Set([...Object.keys(baseObj), ...Object.keys(revObj)]);
  for (const field of [...keys].sort()) {
    const before = baseObj[field];
    const after = revObj[field];
    if (canonicalJsonStringify(before) !== canonicalJsonStringify(after)) {
      deltaFields.push({ field, before, after });
    }
  }

  return {
    comparisonId: params.comparisonId,
    serviceId: params.baseline.serviceId,
    callerId: params.revised.callerId,
    baselineInvocationId: params.baseline.invocationId,
    revisedInvocationId: params.revised.invocationId,
    assumptionSummary: params.assumptionSummary.trim() || 'Assumption updated',
    winnerChanged: baseSum.outcomeKey !== revSum.outcomeKey,
    baselineSummary: baseSum.summary,
    revisedSummary: revSum.summary,
    deltaFields,
    createdAt: params.createdAt ?? new Date().toISOString(),
  };
}

export {
  RELEASE_READINESS_JOB_ID,
  SUPPLIER_QUOTE_COMPARISON_JOB_ID,
};
