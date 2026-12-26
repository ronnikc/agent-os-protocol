// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Approved GRPO verifier registry (`@agent-os/forge`).
 *
 * Two kinds of verifier ids are approved:
 * - **completion** verifiers score each sampled completion inside the local training worker
 *   (`packages/forge/worker/forge_worker.py`, `GRPO_COMPLETION_VERIFIERS`). They are deterministic:
 *   `exact-answer`, `regex-full-match`, `json-schema`, `python-unit-tests` (sandboxed), `smt-unsat`
 *   (z3) and `formal-invariant` (Lean 4 / Z3 through the Panel's `FormalInvariantVerifier`, over
 *   the per-run loopback bridge in `grpo-formal-bridge.ts`). Only these can drive a local GRPO run.
 * - **provenance** verifiers record how a captured workspace outcome was verified (a loop's test
 *   command exiting 0, a gate skill, an assertion expression, a human review). They cannot score a
 *   new completion, so GRPO training refuses datasets that contain them.
 *
 * Unknown ids are refused at compile time here and again by the worker.
 */

import { ForgeError } from './forge-errors.js';

export type ForgeGrpoVerifierKind = 'completion' | 'provenance';

export interface ForgeGrpoVerifierSpec {
  id: string;
  kind: ForgeGrpoVerifierKind;
  description: string;
  /** Runs completion text as code (needs the sandbox policy). */
  executesCode?: boolean;
  /** External tool the worker needs. */
  requiresTool?: 'z3';
  /** Scored by the Panel over the per-run formal reward bridge (not inside the Python worker). */
  scoredByPanelBridge?: boolean;
}

export const FORGE_GRPO_VERIFIERS: readonly ForgeGrpoVerifierSpec[] = [
  { id: 'exact-answer', kind: 'completion', description: 'Normalised final answer (\\boxed{}, "Answer:" line or last line) equals expectedAssertions[0].' },
  { id: 'regex-full-match', kind: 'completion', description: 'The trimmed completion fully matches the Python regex in expectedAssertions[0].' },
  { id: 'json-schema', kind: 'completion', description: 'The completion is strict JSON valid against the JSON Schema subset in expectedAssertions[0].' },
  {
    id: 'python-unit-tests',
    kind: 'completion',
    executesCode: true,
    description:
      'unittest source in expectedAssertions[0] passes against the completion (module `solution`). The tests and the completion run in separate jailed processes (bubblewrap by default) and talk only through a plain-data RPC proxy, so the completion cannot reach the test reporter; timeout, resource limits and a process-tree kill apply.',
  },
  {
    id: 'smt-unsat',
    kind: 'completion',
    requiresTool: 'z3',
    description: 'The completion (one SMT-LIB term) substituted into the {{completion}} template of expectedAssertions[0] makes z3 print exactly "unsat".',
  },
  {
    id: 'formal-invariant',
    kind: 'completion',
    scoredByPanelBridge: true,
    description:
      'expectedAssertions[0] is a JSON spec { kind: "lean4" | "z3", template, theorems?, expect?, timeoutMs? } whose template holds one {{completion}}. The completion is substituted and checked by the FormalInvariantVerifier (Lean #print axioms with standard axioms only, or exactly one z3 result); reward 1 only when the required check passed.',
  },
  {
    id: 'repo-patch-test',
    kind: 'completion',
    executesCode: true,
    description:
      'expectedAssertions[0] is a JSON spec { verificationCommand: string[], files: Record<string,string>, timeoutMs?: number }. Applies === FILE: <path> === edits from each sampled completion inside a fresh isolated temporary fork containing the pinned files and executes verificationCommand with stripped env; reward 1 only when valid changed edits pass with exit code 0.',
  },
  { id: 'command-exit-zero', kind: 'provenance', description: 'A loop test command exited 0 in the verified workspace.' },
  { id: 'gate-skill-pass', kind: 'provenance', description: 'A loop gate skill script exited 0 in the verified workspace.' },
  { id: 'assertion-expr-exit-zero', kind: 'provenance', description: 'A loop assertion expression exited 0 in the verified workspace.' },
  { id: 'human-review-approved', kind: 'provenance', description: 'A named human reviewer approved the outcome.' },
  { id: 'unit-test-exit-zero', kind: 'provenance', description: 'Workspace unit tests exited 0.' },
  { id: 'typecheck-strict-zero', kind: 'provenance', description: 'Strict type check reported zero errors.' },
  { id: 'lint-check-zero', kind: 'provenance', description: 'Lint reported zero errors.' },
  { id: 'schema-json-valid', kind: 'provenance', description: 'Produced JSON validated against a workspace schema.' },
  {
    id: 'invariant-property-pass',
    kind: 'provenance',
    description: 'Property-based invariant suite passed in the workspace (provenance only; use formal-invariant to score GRPO completions).',
  },
  { id: 'tool-call-qual-20', kind: 'provenance', description: '20-task tool-call qualification passed.' },
];

export const FORGE_GRPO_COMPLETION_VERIFIER_IDS: readonly string[] = FORGE_GRPO_VERIFIERS.filter((v) => v.kind === 'completion').map((v) => v.id);

export const FORGE_GRPO_VERIFIER_NOT_EXECUTABLE_CODE = 'FORGE_GRPO_VERIFIER_NOT_EXECUTABLE' as const;
export const FORGE_GRPO_INVALID_VERIFIER_ARGS_CODE = 'FORGE_GRPO_INVALID_VERIFIER_ARGS' as const;

const BY_ID = new Map(FORGE_GRPO_VERIFIERS.map((v) => [v.id, v]));

export function getGrpoVerifierSpec(id: unknown): ForgeGrpoVerifierSpec | undefined {
  return typeof id === 'string' ? BY_ID.get(id) : undefined;
}

export function isGrpoCompletionVerifier(id: unknown): boolean {
  return getGrpoVerifierSpec(id)?.kind === 'completion';
}

const MAX_ARG_CHARS = 64 * 1024;
export const REPO_PATCH_ALLOWED_TEST_BINS: ReadonlySet<string> = new Set([
  'node',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'pytest',
  'python',
  'python3',
  'go',
  'cargo',
  'vitest',
  'jest',
  'tsx',
]);
const REPO_PATCH_SENSITIVE_NAME_RE = /^(?:\.env(?:\..+)?|credentials\.json|secrets\.json|.*\.pem|.*\.key|.*\.p12|.*vault.*\.json)$/i;

export function isSafeRepoPatchRelPath(rawRel: string): boolean {
  const rel = rawRel.trim().replace(/\\/g, '/');
  if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.includes('\0')) return false;
  const parts = rel.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return false;
  if (parts[0] === '.git') return false;
  const base = parts[parts.length - 1] ?? '';
  if (REPO_PATCH_SENSITIVE_NAME_RE.test(base)) return false;
  return true;
}

export function repoPatchCommandError(command: unknown): string | null {
  if (!Array.isArray(command) || command.length === 0 || !command.every((c) => typeof c === 'string' && c.trim().length > 0)) {
    return 'repo-patch-test verificationCommand must be a non-empty array of strings';
  }
  const bin = command[0]!.trim().toLowerCase();
  if (!REPO_PATCH_ALLOWED_TEST_BINS.has(bin)) {
    return `repo-patch-test executable '${command[0]!.slice(0, 40)}' is not in the allowlisted test runners`;
  }
  if (command.slice(1).some((a) => a.includes('\0') || /[;&|`$<>]/.test(a))) {
    return 'repo-patch-test verificationCommand arguments must not contain shell metacharacters';
  }
  return null;
}

/**
 * Compile-time check of a completion verifier's arguments (the worker re-validates with the
 * authoritative Python regex / schema / template parsers). Returns an error message or `null`.
 */
export function grpoVerifierArgsError(verifierId: string, assertions: readonly string[]): string | null {
  const spec = getGrpoVerifierSpec(verifierId);
  if (!spec) return `unknown GRPO verifier '${verifierId.slice(0, 80)}'`;
  if (spec.kind !== 'completion') return null;
  if (assertions.length !== 1 || typeof assertions[0] !== 'string' || !assertions[0].trim()) {
    return `verifier '${verifierId}' needs exactly one non-empty expectedAssertions entry`;
  }
  const arg = assertions[0];
  if (arg.length > MAX_ARG_CHARS) return `verifier '${verifierId}' argument exceeds ${MAX_ARG_CHARS} characters`;
  if (verifierId === 'json-schema') {
    try {
      const parsed = JSON.parse(arg) as unknown;
      if (typeof parsed !== 'boolean' && (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))) {
        return 'json-schema argument must be a JSON Schema object';
      }
    } catch {
      return 'json-schema argument is not valid JSON';
    }
  }
  if (verifierId === 'formal-invariant') {
    let spec: unknown;
    try {
      spec = JSON.parse(arg);
    } catch {
      return 'formal-invariant argument is not valid JSON';
    }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return 'formal-invariant argument must be a JSON object';
    const o = spec as Record<string, unknown>;
    const allowed = ['kind', 'template', 'theorems', 'expect', 'timeoutMs'];
    const extra = Object.keys(o).find((k) => !allowed.includes(k));
    if (extra) return `formal-invariant spec has an unknown field '${extra.slice(0, 40)}'`;
    if (o.kind !== 'lean4' && o.kind !== 'z3') return "formal-invariant kind must be 'lean4' or 'z3'";
    if (typeof o.template !== 'string' || o.template.split('{{completion}}').length !== 2) return 'formal-invariant template needs exactly one {{completion}} placeholder';
  }
  if (verifierId === 'repo-patch-test') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(arg);
    } catch {
      return 'repo-patch-test argument is not valid JSON';
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'repo-patch-test argument must be a JSON object';
    const o = parsed as Record<string, unknown>;
    const allowed = ['verificationCommand', 'files', 'timeoutMs'];
    const extra = Object.keys(o).find((k) => !allowed.includes(k));
    if (extra) return `repo-patch-test spec has an unknown field '${extra.slice(0, 40)}'`;
    const cmdErr = repoPatchCommandError(o.verificationCommand);
    if (cmdErr) return cmdErr;
    if (!o.files || typeof o.files !== 'object' || Array.isArray(o.files)) return 'repo-patch-test spec needs a pinned files object';
    const entries = Object.entries(o.files as Record<string, unknown>);
    if (entries.length === 0 || entries.length > 64) return 'repo-patch-test spec needs between 1 and 64 pinned files';
    for (const [rel, body] of entries) {
      if (!isSafeRepoPatchRelPath(rel)) return `repo-patch-test pinned file path '${rel.slice(0, 60)}' is unsafe`;
      if (typeof body !== 'string') return `repo-patch-test pinned file '${rel.slice(0, 60)}' must be a string`;
    }
    if (o.timeoutMs !== undefined && (typeof o.timeoutMs !== 'number' || !Number.isFinite(o.timeoutMs) || o.timeoutMs < 1000 || o.timeoutMs > 30000)) {
      return 'repo-patch-test timeoutMs must be between 1000 and 30000';
    }
  }
  if (verifierId === 'smt-unsat') {
    if (arg.split('{{completion}}').length !== 2) return 'smt-unsat template needs exactly one {{completion}} placeholder';
    if ((arg.match(/\(\s*check-sat\s*\)/g) ?? []).length !== 1) return 'smt-unsat template needs exactly one (check-sat)';
  }
  return null;
}

/** Refuses GRPO training rows the local worker cannot score (provenance or unknown verifiers). */
export function assertGrpoRowsExecutable(rows: ReadonlyArray<{ verifierId?: unknown; expectedAssertions?: unknown }>): void {
  const provenance = new Set<string>();
  for (const [i, r] of rows.entries()) {
    const id = typeof r.verifierId === 'string' ? r.verifierId : '';
    const spec = getGrpoVerifierSpec(id);
    if (!spec) throw new ForgeError('FORGE_UNKNOWN_VERIFIER_REJECTED', `GRPO row ${i}: unknown verifier '${id.slice(0, 80)}'.`, 400);
    if (spec.kind !== 'completion') {
      provenance.add(id);
      continue;
    }
    const assertions = Array.isArray(r.expectedAssertions) ? r.expectedAssertions.filter((a): a is string => typeof a === 'string') : [];
    const err = grpoVerifierArgsError(id, assertions);
    if (err) throw new ForgeError(FORGE_GRPO_INVALID_VERIFIER_ARGS_CODE, `GRPO row ${i}: ${err}.`, 400);
  }
  if (provenance.size) {
    throw new ForgeError(
      FORGE_GRPO_VERIFIER_NOT_EXECUTABLE_CODE,
      `GRPO needs verifiers that score sampled completions (${FORGE_GRPO_COMPLETION_VERIFIER_IDS.join(', ')}); ` +
        `this dataset contains provenance-only verifier(s) ${[...provenance].join(', ')} recorded from captured workspace outcomes.`,
      409,
    );
  }
}
