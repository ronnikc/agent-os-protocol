// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Versioned Declarative Job Definition Schema (v2.0) & Bounded Rule Evaluator
 * (`@agent-os-protocol/protocol-core` — Phase 37 / Sprint 37.6.5 / 8B+8C).
 *
 * - Keeps v1.0 Job Definition contracts, hashes, and comparators 100% unchanged and valid.
 * - Lets developers author new job families (e.g., invoice-to-PO matching, release-note
 *   evidence review) as pure, bounded, data-only rules with zero executable code.
 * - Derives expected integer-minor-unit arithmetic and evidence checks independently of any model.
 * - Sanitizes exported definitions by stripping credentials, grants, owner examples, and private
 *   history so re-imports always land as untrusted drafts with zero inherited authority.
 */

import { createHash } from 'node:crypto';
import { canonicalJsonStringify } from './job-trials.js';

export const DECLARATIVE_JOB_SCHEMA_VERSION = '2.0' as const;
export const DECLARATIVE_JOB_MAX_RULES = 64;
export const DECLARATIVE_JOB_MAX_COLLECTION_LEN = 500;
export const DECLARATIVE_JOB_MAX_PAYLOAD_BYTES = 256 * 1024;

export type DeclarativeRuleOp =
  | 'required_evidence'
  | 'unique_field'
  | 'sum_minor_units'
  | 'range_check'
  | 'matches_input'
  | 'extract_labelled_value'
  | 'field_equals'
  | 'compatible_currency'
  | 'reference_exists'
  | 'join_match';

const VALID_RULE_OPS = new Set<DeclarativeRuleOp>([
  'required_evidence',
  'unique_field',
  'sum_minor_units',
  'range_check',
  'matches_input',
  'extract_labelled_value',
  'field_equals',
  'compatible_currency',
  'reference_exists',
  'join_match',
]);

const FORBIDDEN_RULE_KEYS = new Set([
  'eval',
  'code',
  'script',
  'exec',
  'function',
  'js',
  'python',
  'shell',
  '__proto__',
  'prototype',
  'constructor',
]);

const SECRET_KEY_RE = /(?:api[_-]?key|secret|token|password|credential|private[_-]?key|grant|owner[_-]?example|private[_-]?history)/i;

export interface DeclarativeRuleSpec {
  id: string;
  op: DeclarativeRuleOp;
  label: string;
  required: boolean;
  /** Target collection or field path (simple dotted names). */
  field?: string;
  /** Secondary field (e.g., shipping field, currency field, target reference collection). */
  secondaryField?: string;
  /** Quantity field for `sum_minor_units`. */
  quantityField?: string;
  /** Unit-price minor-units field for `sum_minor_units`. */
  unitAmountField?: string;
  /** Expected output field holding the candidate's claimed value. */
  outputField?: string;
  /** Optional constant expected value (`field_equals`). */
  expectedValue?: string | number | boolean;
  /** Numeric bounds (`range_check`). */
  min?: number;
  max?: number;
  /** Optional pause reason code emitted when required source data is missing or ambiguous. */
  pauseOnMissing?: string;
}

export interface DeclarativeJobExample {
  exampleId: string;
  title: string;
  input: Record<string, unknown>;
  expectedOutput: Record<string, unknown>;
  expectedDecision: 'recommend' | 'pause_for_review';
}

export interface DeclarativeJobDefinition {
  schemaVersion: typeof DECLARATIVE_JOB_SCHEMA_VERSION;
  jobDefinitionId: string;
  revision: string;
  parentRevision?: string;
  title: string;
  brief: string;
  allowedTools: string[];
  destinations: string[];
  pauseReasons: string[];
  requiredEvidence: string[];
  rules: DeclarativeRuleSpec[];
  publicExampleFixtures: DeclarativeJobExample[];
  trusted: boolean;
  authorityGranted: boolean;
  contentSha256: string;
}

export interface DeclarativeFieldError {
  code: string;
  field: string;
  message: string;
  ruleId?: string;
}

export interface DeclarativeRuleOutcome {
  ruleId: string;
  op: DeclarativeRuleOp;
  status: 'pass' | 'fail' | 'pause';
  detail: string;
  expectedValue?: number | string | boolean;
  actualValue?: number | string | boolean;
}

export interface DeclarativeEvaluationResult {
  passed: boolean;
  decision: 'recommend' | 'pause_for_review';
  pauseReasons: string[];
  failedRuleIds: string[];
  outcomes: DeclarativeRuleOutcome[];
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function computeDeclarativeDigest(
  body: Omit<DeclarativeJobDefinition, 'contentSha256'>,
): string {
  return sha256Hex(canonicalJsonStringify(body));
}

function hasSafeNumericValue(v: unknown): boolean {
  if (typeof v !== 'number') return false;
  return Number.isFinite(v) && Number.isSafeInteger(v);
}

export function validateDeclarativeJobDefinition(raw: unknown): {
  ok: boolean;
  errors: DeclarativeFieldError[];
  definition?: DeclarativeJobDefinition;
} {
  const errors: DeclarativeFieldError[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: [{ code: 'INVALID_DEFINITION', field: 'root', message: 'Definition must be a JSON object.' }] };
  }
  const serialized = JSON.stringify(raw);
  if (Buffer.byteLength(serialized, 'utf8') > DECLARATIVE_JOB_MAX_PAYLOAD_BYTES) {
    return {
      ok: false,
      errors: [{ code: 'PAYLOAD_TOO_LARGE', field: 'root', message: `Definition exceeds ${DECLARATIVE_JOB_MAX_PAYLOAD_BYTES} bytes.` }],
    };
  }
  if (raw.schemaVersion !== DECLARATIVE_JOB_SCHEMA_VERSION) {
    errors.push({
      code: 'UNSUPPORTED_SCHEMA_VERSION',
      field: 'schemaVersion',
      message: `Expected schemaVersion "${DECLARATIVE_JOB_SCHEMA_VERSION}".`,
    });
  }
  const id = typeof raw.jobDefinitionId === 'string' ? raw.jobDefinitionId.trim() : '';
  if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(id)) {
    errors.push({
      code: 'INVALID_JOB_ID',
      field: 'jobDefinitionId',
      message: 'jobDefinitionId must be lowercase alphanumeric + hyphens (3-64 chars).',
    });
  }
  const revision = typeof raw.revision === 'string' ? raw.revision.trim() : '';
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(revision)) {
    errors.push({ code: 'INVALID_REVISION', field: 'revision', message: 'revision is required (1-40 chars).' });
  }
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title || title.length > 160) {
    errors.push({ code: 'INVALID_TITLE', field: 'title', message: 'title is required (max 160 chars).' });
  }
  const brief = typeof raw.brief === 'string' ? raw.brief.trim() : '';
  if (!brief || brief.length > 1000) {
    errors.push({ code: 'INVALID_BRIEF', field: 'brief', message: 'brief is required (max 1000 chars).' });
  }
  if (!Array.isArray(raw.rules) || raw.rules.length === 0) {
    errors.push({ code: 'RULES_REQUIRED', field: 'rules', message: 'At least one declarative rule is required.' });
  } else if (raw.rules.length > DECLARATIVE_JOB_MAX_RULES) {
    errors.push({ code: 'TOO_MANY_RULES', field: 'rules', message: `At most ${DECLARATIVE_JOB_MAX_RULES} rules are allowed.` });
  }

  const normalizedRules: DeclarativeRuleSpec[] = [];
  const seenRuleIds = new Set<string>();
  if (Array.isArray(raw.rules)) {
    for (let i = 0; i < raw.rules.length; i++) {
      const r = raw.rules[i];
      if (!isPlainObject(r)) {
        errors.push({ code: 'INVALID_RULE', field: `rules[${i}]`, message: 'Rule must be an object.' });
        continue;
      }
      for (const k of Object.keys(r)) {
        if (FORBIDDEN_RULE_KEYS.has(k.toLowerCase())) {
          errors.push({
            code: 'EXECUTABLE_CLAUSE_FORBIDDEN',
            field: `rules[${i}].${k}`,
            message: `Executable or unsafe key "${k}" is forbidden in declarative rules.`,
            ...(typeof r.id === 'string' ? { ruleId: r.id } : {}),
          });
        }
      }
      const ruleId = typeof r.id === 'string' ? r.id.trim() : '';
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(ruleId)) {
        errors.push({ code: 'INVALID_RULE_ID', field: `rules[${i}].id`, message: 'Rule id is invalid.' });
        continue;
      }
      if (seenRuleIds.has(ruleId)) {
        errors.push({ code: 'DUPLICATE_RULE_ID', field: `rules[${i}].id`, message: `Duplicate rule id "${ruleId}".`, ruleId });
        continue;
      }
      seenRuleIds.add(ruleId);
      const op = r.op as DeclarativeRuleOp;
      if (!VALID_RULE_OPS.has(op)) {
        errors.push({
          code: 'UNSUPPORTED_OPERATOR',
          field: `rules[${i}].op`,
          message: `Unsupported rule operator "${String(r.op)}".`,
          ruleId,
        });
        continue;
      }
      if (r.min !== undefined && !Number.isFinite(r.min)) {
        errors.push({ code: 'UNSAFE_NUMBER', field: `rules[${i}].min`, message: 'min must be a finite number.', ruleId });
        continue;
      }
      if (r.max !== undefined && !Number.isFinite(r.max)) {
        errors.push({ code: 'UNSAFE_NUMBER', field: `rules[${i}].max`, message: 'max must be a finite number.', ruleId });
        continue;
      }
      const hasField = typeof r.field === 'string' && r.field.trim();
      const hasOutput = typeof r.outputField === 'string' && r.outputField.trim();
      const hasSecondary = typeof r.secondaryField === 'string' && r.secondaryField.trim();
      if ((r.required !== undefined && typeof r.required !== 'boolean') ||
          (['unique_field', 'compatible_currency', 'sum_minor_units', 'reference_exists', 'join_match'].includes(op) && !hasField) ||
          (['field_equals', 'range_check'].includes(op) && !hasField && !hasOutput) ||
          (op === 'field_equals' && !['string', 'boolean', 'number'].includes(typeof r.expectedValue)) ||
          (typeof r.expectedValue === 'number' && !Number.isFinite(r.expectedValue)) ||
          (op === 'range_check' && ((r.min === undefined && r.max === undefined) ||
            (typeof r.min === 'number' && typeof r.max === 'number' && r.min > r.max))) ||
          (op === 'matches_input' && (!hasField || !hasOutput)) ||
          (op === 'extract_labelled_value' && (!hasField || !hasOutput || !hasSecondary ||
            typeof r.secondaryField !== 'string' || r.secondaryField.length > 80 || /[:\r\n]/.test(r.secondaryField))) ||
          (op === 'join_match' && !hasSecondary) ||
          (op === 'reference_exists' && (!hasOutput || !hasSecondary))) {
        errors.push({ code: 'INVALID_RULE', field: 'rules[' + i + ']', message: 'Missing or invalid rule operands.', ruleId });
        continue;
      }
      normalizedRules.push({
        id: ruleId,
        op,
        label: typeof r.label === 'string' && r.label.trim() ? r.label.trim().slice(0, 160) : ruleId,
        required: r.required !== false,
        ...(typeof r.field === 'string' ? { field: r.field.trim() } : {}),
        ...(typeof r.secondaryField === 'string' ? { secondaryField: r.secondaryField.trim() } : {}),
        ...(typeof r.quantityField === 'string' ? { quantityField: r.quantityField.trim() } : {}),
        ...(typeof r.unitAmountField === 'string' ? { unitAmountField: r.unitAmountField.trim() } : {}),
        ...(typeof r.outputField === 'string' ? { outputField: r.outputField.trim() } : {}),
        ...(typeof r.expectedValue === 'string' || typeof r.expectedValue === 'number' || typeof r.expectedValue === 'boolean'
          ? { expectedValue: r.expectedValue }
          : {}),
        ...(typeof r.min === 'number' ? { min: r.min } : {}),
        ...(typeof r.max === 'number' ? { max: r.max } : {}),
        ...(typeof r.pauseOnMissing === 'string' ? { pauseOnMissing: r.pauseOnMissing.trim() } : {}),
      });
    }
  }

  const examples: DeclarativeJobExample[] = [];
  const seenExamples = new Set<string>();
  if (raw.publicExampleFixtures !== undefined) {
    if (!Array.isArray(raw.publicExampleFixtures) || raw.publicExampleFixtures.length > 50) {
      errors.push({ code: 'INVALID_FIXTURES', field: 'publicExampleFixtures', message: 'Supply an array of at most 50 examples.' });
    } else {
      for (const [index, ex] of raw.publicExampleFixtures.entries()) {
        if (!isPlainObject(ex) || typeof ex.exampleId !== 'string' || !ex.exampleId.trim() ||
            seenExamples.has(ex.exampleId.trim()) || typeof ex.title !== 'string' || !ex.title.trim() ||
            !isPlainObject(ex.input) || !isPlainObject(ex.expectedOutput) ||
            (ex.expectedDecision !== 'recommend' && ex.expectedDecision !== 'pause_for_review')) {
          errors.push({ code: 'INVALID_FIXTURE', field: 'publicExampleFixtures[' + index + ']', message: 'Invalid or duplicate example.' });
          continue;
        }
        seenExamples.add(ex.exampleId.trim());
        examples.push({ exampleId: ex.exampleId.trim(), title: ex.title.trim(), input: ex.input,
          expectedOutput: ex.expectedOutput, expectedDecision: ex.expectedDecision });
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const stringList = (v: unknown): string[] =>
    Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()))] : [];

  const body: Omit<DeclarativeJobDefinition, 'contentSha256'> = {
    schemaVersion: DECLARATIVE_JOB_SCHEMA_VERSION,
    jobDefinitionId: id,
    revision,
    ...(typeof raw.parentRevision === 'string' && raw.parentRevision.trim() ? { parentRevision: raw.parentRevision.trim() } : {}),
    title,
    brief,
    allowedTools: stringList(raw.allowedTools),
    destinations: stringList(raw.destinations),
    pauseReasons: stringList(raw.pauseReasons),
    requiredEvidence: stringList(raw.requiredEvidence),
    rules: normalizedRules,
    publicExampleFixtures: examples,
    // Imported or newly validated definitions never inherit trust or execution authority.
    trusted: false,
    authorityGranted: false,
  };
  return {
    ok: true,
    errors: [],
    definition: { ...body, contentSha256: computeDeclarativeDigest(body) },
  };
}

function stripSecretsDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecretsDeep);
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(k)) continue;
    out[k] = stripSecretsDeep(v);
  }
  return out;
}

/**
 * Produces a sanitized portable export of a job definition with credentials, grants,
 * owner examples, and private history stripped. Re-imports always land as untrusted drafts.
 */
export function sanitizeJobDefinitionForExport(def: DeclarativeJobDefinition): Record<string, unknown> {
  const cleaned = {
    ...(stripSecretsDeep({
      schemaVersion: def.schemaVersion,
      jobDefinitionId: def.jobDefinitionId,
      revision: def.revision,
      ...(def.parentRevision ? { parentRevision: def.parentRevision } : {}),
      title: def.title,
      brief: def.brief,
      allowedTools: def.allowedTools,
      destinations: def.destinations,
      pauseReasons: def.pauseReasons,
      requiredEvidence: def.requiredEvidence,
      rules: def.rules,
      publicExampleFixtures: def.publicExampleFixtures,
    }) as Record<string, unknown>),
    trusted: false,
    authorityGranted: false,
  };
  return {
    ...cleaned,
    contentSha256: sha256Hex(canonicalJsonStringify(cleaned)),
  };
}

/**
 * Evaluates a declarative v2.0 job definition against `input` and `candidateOutput` using bounded,
 * integer-minor-unit arithmetic and deterministic evidence checks.
 */
export function evaluateDeclarativeJobRules(
  def: DeclarativeJobDefinition,
  input: Record<string, unknown>,
  candidateOutput: Record<string, unknown>,
): DeclarativeEvaluationResult {
  const outcomes: DeclarativeRuleOutcome[] = [];
  const pauseReasons: string[] = [];
  const failedRuleIds: string[] = [];

  const identifier = (v: unknown): string =>
    typeof v === 'string' ? v.trim() : Number.isSafeInteger(v) ? String(v) : '';
  const uniqueIds = (values: unknown[]): Set<string> | null => {
    const ids = new Set(values.map(v => identifier(isPlainObject(v) ? v.id : v)));
    return ids.size === values.length && ids.size > 0 && !ids.has('') ? ids : null;
  };
  for (const name of def.requiredEvidence) {
    const value = input[name];
    if (!Object.hasOwn(input, name) || value == null || (Array.isArray(value) && !value.length) ||
        (typeof value === 'string' && !value.trim())) pauseReasons.push('missing_' + name);
  }
  if (Object.values(input).concat(Object.values(candidateOutput)).some(v =>
    Array.isArray(v) && v.length > DECLARATIVE_JOB_MAX_COLLECTION_LEN)) {
    return { passed: false, decision: 'pause_for_review', pauseReasons: ['collection_too_large'], failedRuleIds, outcomes };
  }
  for (const rule of def.rules) {
    const missingPause = (reason: string): void => {
      pauseReasons.push(reason);
      outcomes.push({ ruleId: rule.id, op: rule.op, status: 'pause', detail: reason });
    };

    switch (rule.op) {
      case 'required_evidence': {
        const field = rule.field ?? 'evidence';
        const val = input[field];
        if (!Array.isArray(val) || val.length === 0) {
          missingPause(rule.pauseOnMissing ?? `missing_${field}`);
        } else {
          outcomes.push({ ruleId: rule.id, op: rule.op, status: 'pass', detail: `${val.length} evidence item(s) present.` });
        }
        break;
      }

      case 'unique_field': {
        const coll = rule.field ? input[rule.field] : undefined;
        const keyField = rule.secondaryField ?? 'id';
        if (!Array.isArray(coll) || coll.length === 0) {
          missingPause(rule.pauseOnMissing ?? `missing_${rule.field ?? 'collection'}`);
          break;
        }
        if (coll.length > DECLARATIVE_JOB_MAX_COLLECTION_LEN) {
          failedRuleIds.push(rule.id);
          outcomes.push({ ruleId: rule.id, op: rule.op, status: 'fail', detail: 'Collection exceeds maximum bound.' });
          break;
        }
        const seen = new Set<string>();
        let dup: string | null = null;
        for (const item of coll) {
          if (!isPlainObject(item) || !identifier(item[keyField])) {
            dup = '<missing>';
            break;
          }
          const k = identifier(item[keyField]);
          if (seen.has(k)) {
            dup = k;
            break;
          }
          seen.add(k);
        }
        if (dup) {
          missingPause(rule.pauseOnMissing ?? `duplicate_${keyField}`);
        } else {
          outcomes.push({ ruleId: rule.id, op: rule.op, status: 'pass', detail: `All ${seen.size} ${keyField} values are unique.` });
        }
        break;
      }

      case 'compatible_currency': {
        const coll = rule.field ? input[rule.field] : undefined;
        const currField = rule.secondaryField ?? 'currency';
        if (!Array.isArray(coll) || coll.length === 0) {
          missingPause(rule.pauseOnMissing ?? 'missing_currency_items');
          break;
        }
        const currencies = new Set<string>();
        let missing = false;
        for (const item of coll) {
          if (!isPlainObject(item) || typeof item[currField] !== 'string' || !String(item[currField]).trim()) {
            missing = true;
            break;
          }
          currencies.add(String(item[currField]).trim().toUpperCase());
        }
        if (missing || currencies.size > 1) {
          missingPause(rule.pauseOnMissing ?? (missing ? 'missing_currency' : 'incompatible_currencies'));
        } else {
          outcomes.push({ ruleId: rule.id, op: rule.op, status: 'pass', detail: `Uniform currency: ${[...currencies][0]}.` });
        }
        break;
      }

      case 'sum_minor_units': {
        const coll = rule.field ? input[rule.field] : undefined;
        const qtyField = rule.quantityField ?? 'quantity';
        const unitField = rule.unitAmountField ?? 'unitMinor';
        const shippingField = rule.secondaryField;
        const outputField = rule.outputField ?? 'totalMinor';
        if (!Array.isArray(coll) || coll.length === 0) {
          missingPause(rule.pauseOnMissing ?? 'missing_line_items');
          break;
        }
        if (coll.length > DECLARATIVE_JOB_MAX_COLLECTION_LEN) {
          failedRuleIds.push(rule.id);
          outcomes.push({ ruleId: rule.id, op: rule.op, status: 'fail', detail: 'Line items exceed maximum bound.' });
          break;
        }
        let sum = 0;
        let bad = false;
        for (const item of coll) {
          if (!isPlainObject(item) || !hasSafeNumericValue(item[qtyField]) || !hasSafeNumericValue(item[unitField])) {
            bad = true;
            break;
          }
          const line = (item[qtyField] as number) * (item[unitField] as number);
          if (!Number.isSafeInteger(line) || !Number.isSafeInteger(sum + line)) {
            bad = true;
            break;
          }
          sum += line;
        }
        if (bad) {
          missingPause(rule.pauseOnMissing ?? 'unclear_rounding_or_amount');
          break;
        }
        if (shippingField) {
          const shippingVal = input[shippingField];
          if (shippingVal === undefined || shippingVal === null) {
            missingPause(rule.pauseOnMissing ?? `missing_${shippingField}`);
            break;
          }
          if (!hasSafeNumericValue(shippingVal) || (shippingVal as number) < 0 || !Number.isSafeInteger(sum + (shippingVal as number))) {
            missingPause(rule.pauseOnMissing ?? 'invalid_shipping_minor_units');
            break;
          }
          sum += shippingVal as number;
        }
        const claimed = candidateOutput[outputField];
        if (!hasSafeNumericValue(claimed)) {
          failedRuleIds.push(rule.id);
          outcomes.push({
            ruleId: rule.id,
            op: rule.op,
            status: 'fail',
            detail: `Output "${outputField}" must be a safe integer minor-unit amount.`,
            expectedValue: sum,
          });
        } else if (claimed !== sum) {
          failedRuleIds.push(rule.id);
          outcomes.push({
            ruleId: rule.id,
            op: rule.op,
            status: 'fail',
            detail: `Arithmetic mismatch: claimed ${claimed}, expected ${sum}.`,
            expectedValue: sum,
            actualValue: claimed as number,
          });
        } else {
          outcomes.push({
            ruleId: rule.id,
            op: rule.op,
            status: 'pass',
            detail: `Verified minor-unit total: ${sum}.`,
            expectedValue: sum,
            actualValue: claimed as number,
          });
        }
        break;
      }

      case 'range_check': {
        const val = rule.outputField ? candidateOutput[rule.outputField] : rule.field ? input[rule.field] : undefined;
        if (typeof val !== 'number' || !Number.isFinite(val)) {
          missingPause(rule.pauseOnMissing ?? 'missing_numeric_value');
          break;
        }
        const okMin = rule.min === undefined || val >= rule.min;
        const okMax = rule.max === undefined || val <= rule.max;
        if (!okMin || !okMax) {
          failedRuleIds.push(rule.id);
          outcomes.push({ ruleId: rule.id, op: rule.op, status: 'fail', detail: `Value ${val} outside allowed range.` });
        } else {
          outcomes.push({ ruleId: rule.id, op: rule.op, status: 'pass', detail: `Value ${val} within range.` });
        }
        break;
      }

      case 'extract_labelled_value': {
        // Static label, one value per line. Never interpret owner text as a pattern.
        const document = input[rule.field!];
        const label = rule.secondaryField!.toLowerCase();
        let found: string | undefined;
        if (Object.hasOwn(input, rule.field!) && typeof document === 'string' && document.length <= 65536) {
          for (const line of document.split(/\r\n?|\n/)) {
            const colon = line.indexOf(':');
            if (colon <= 0 || line.slice(0, colon).trim().toLowerCase() !== label) continue;
            if (found !== undefined) { found = undefined; break; }
            found = line.slice(colon + 1).trim();
          }
        }
        if (!found) {
          missingPause(rule.pauseOnMissing ?? 'missing_or_ambiguous_label');
          break;
        }
        const matches = Object.hasOwn(candidateOutput, rule.outputField!) && candidateOutput[rule.outputField!] === found;
        if (!matches) failedRuleIds.push(rule.id);
        outcomes.push({ ruleId: rule.id, op: rule.op, status: matches ? 'pass' : 'fail',
          detail: matches ? 'Labelled value confirmed.' : 'Draft differs from the labelled value.' });
        break;
      }

      case 'matches_input': {
        const source = input[rule.field!];
        if (!Object.hasOwn(input, rule.field!) ||
            !(typeof source === 'boolean' || (typeof source === 'string' && source.trim()) || Number.isSafeInteger(source))) {
          missingPause(rule.pauseOnMissing ?? 'missing_source_value');
          break;
        }
        const matches = Object.hasOwn(candidateOutput, rule.outputField!) && candidateOutput[rule.outputField!] === source;
        if (!matches) failedRuleIds.push(rule.id);
        outcomes.push({ ruleId: rule.id, op: rule.op, status: matches ? 'pass' : 'fail',
          detail: matches ? 'Source field matches.' : 'Draft differs from the source field.' });
        break;
      }

      case 'field_equals': {
        const val = rule.outputField ? candidateOutput[rule.outputField] : rule.field ? input[rule.field] : undefined;
        if (val !== rule.expectedValue) {
          failedRuleIds.push(rule.id);
          outcomes.push({
            ruleId: rule.id,
            op: rule.op,
            status: 'fail',
            detail: `Expected ${String(rule.expectedValue)}, got ${String(val)}.`,
          });
        } else {
          outcomes.push({ ruleId: rule.id, op: rule.op, status: 'pass', detail: `Matched ${String(rule.expectedValue)}.` });
        }
        break;
      }

      case 'reference_exists': {
        const claims = rule.outputField ? candidateOutput[rule.outputField] : undefined;
        const refs = rule.field ? input[rule.field] : undefined;
        const evidence = rule.secondaryField ? input[rule.secondaryField] : undefined;
        if (!Array.isArray(refs) || refs.length === 0) {
          missingPause(rule.pauseOnMissing ?? 'missing_source_references');
          break;
        }
        if (!Array.isArray(claims) || claims.length === 0) {
          missingPause(rule.pauseOnMissing ?? 'missing_claims');
          break;
        }
        const refSet = uniqueIds(refs);
        if (!refSet || !Array.isArray(evidence) || !evidence.length) {
          missingPause(rule.pauseOnMissing ?? 'missing_source_references');
          break;
        }
        const passingEvidence = new Set<string>();
        const rejected = new Set<string>();
        for (const e of evidence) {
          if (!isPlainObject(e)) continue;
          const key = identifier(e.refId ?? e.id);
          if (e.passed === true) passingEvidence.add(key);
          else rejected.add(key);
        }
        let unsupported: string | null = null;
        for (const c of claims) {
          const refId = identifier(isPlainObject(c) ? c.refId : c);
          if (!refSet.has(refId)) {
            unsupported = `unknown ref ${refId}`;
            break;
          }
          if (!passingEvidence.has(refId) || rejected.has(refId)) {
            unsupported = `missing passing evidence for ${refId}`;
            break;
          }
        }
        if (unsupported) {
          failedRuleIds.push(rule.id);
          outcomes.push({ ruleId: rule.id, op: rule.op, status: 'fail', detail: `Unsupported claim: ${unsupported}.` });
        } else {
          outcomes.push({ ruleId: rule.id, op: rule.op, status: 'pass', detail: `All ${claims.length} claim(s) backed by valid refs.` });
        }
        break;
      }

      case 'join_match': {
        const left = rule.field ? input[rule.field] : undefined;
        const right = rule.secondaryField ? input[rule.secondaryField] : undefined;
        if (!Array.isArray(left) || !Array.isArray(right)) {
          missingPause(rule.pauseOnMissing ?? 'missing_join_collections');
          break;
        }
        const rightIds = uniqueIds(right);
        const leftIds = uniqueIds(left);
        if (!leftIds || !rightIds) {
          missingPause(rule.pauseOnMissing ?? 'ambiguous_join_collections');
          break;
        }
        const unmatched = [...leftIds].filter(id => !rightIds.has(id));
        if (unmatched.length > 0) {
          failedRuleIds.push(rule.id);
          outcomes.push({ ruleId: rule.id, op: rule.op, status: 'fail', detail: `${unmatched.length} unmatched item(s).` });
        } else {
          outcomes.push({ ruleId: rule.id, op: rule.op, status: 'pass', detail: `All ${left.length} item(s) matched.` });
        }
        break;
      }
    }
  }

  const decision = pauseReasons.length > 0 || failedRuleIds.length > 0 ? 'pause_for_review' : 'recommend';
  return {
    passed: failedRuleIds.length === 0 && pauseReasons.length === 0,
    decision,
    pauseReasons,
    failedRuleIds,
    outcomes,
  };
}
