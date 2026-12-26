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
      'expectedAssertions[0] is a JSON spec { verificationCommand: string[], snapshot: { snapshotId, snapshotDir, manifestPath, manifestSha256, sourceFingerprint, fileCount, totalBytes, maxFiles?, maxFileBytes?, maxTotalBytes? } | files: Record<string,string>, timeoutMs?: number }. Verifies the immutable snapshot manifest/digests (or inline files), materializes a fresh isolated temporary fork, applies === FILE: <path> === edits requiring a real net change against original files, and executes verificationCommand with stripped env; reward 1 only when valid net-changed edits pass with exit code 0.',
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
export const REPO_PATCH_SNAPSHOT_MAX_FILES = 2048;
export const REPO_PATCH_SNAPSHOT_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const REPO_PATCH_SNAPSHOT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
export const REPO_PATCH_MAX_MANIFEST_BYTES = 8 * 1024 * 1024;

export interface RepoPatchSnapshotBounds {
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export interface RepoPatchSnapshotRef {
  snapshotId: string;
  snapshotDir: string;
  manifestPath: string;
  manifestSha256: string;
  sourceFingerprint: string;
  fileCount: number;
  totalBytes: number;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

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
const REPO_PATCH_SENSITIVE_NAME_RE =
  /^(?:\.env(?:\..+)?|(?:credentials|secrets|token|tokens|auth-token|session-token)\.(?:json|yaml|yml|txt|env)|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.jks|.*\.keystore|\.npmrc|\.pypirc|\.netrc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.aos-vault\.json|wallet-vault(?:\..+)?)$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SNAPSHOT_ID_RE = /^snap_[0-9a-f]{16}$/i;
const DIRECT_SCRIPT_RUNNERS = new Set(['node', 'tsx', 'python', 'python3', 'pytest']);
const SCRIPT_FLAG_TAKES_VALUE = new Set(['-e', '--eval', '-p', '--print', '-c', '-m', '-r', '--require', '--import', '-k', '--test-name-pattern']);

export function canonicalizeRepoPatchRelPath(rawRel: string): string {
  let rel = String(rawRel ?? '').trim().replace(/\\/g, '/');
  while (rel.startsWith('./')) {
    rel = rel.slice(2);
  }
  return rel;
}

export function isSafeRepoPatchRelPath(rawRel: string): boolean {
  const rel = canonicalizeRepoPatchRelPath(rawRel);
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
  for (const rawArg of command.slice(1)) {
    if (rawArg.includes('\0') || /[;&|`$<>]/.test(rawArg)) {
      return 'repo-patch-test verificationCommand arguments must not contain shell metacharacters';
    }
    const norm = rawArg.trim().replace(/\\/g, '/');
    if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm) || /(?:^|\/)\.\.(?:\/|$)/.test(norm)) {
      return `repo-patch-test verificationCommand argument '${rawArg.slice(0, 60)}' must stay inside the isolated snapshot`;
    }
  }
  return null;
}

/**
 * Verifies that any local script / project target referenced by `verificationCommand` is present
 * inside the approved immutable file set `fileSet` (preventing a command whose target was excluded
 * or omitted from turning a missing fixture into a zero-reward learning signal).
 */
export function validateRepoPatchCommandAgainstFiles(
  command: readonly string[],
  fileSet: ReadonlySet<string>,
): string | null {
  const cmdErr = repoPatchCommandError(command);
  if (cmdErr) return cmdErr;
  const bin = command[0]!.trim().toLowerCase();
  if (DIRECT_SCRIPT_RUNNERS.has(bin)) {
    let skipNext = false;
    for (const rawArg of command.slice(1)) {
      const arg = rawArg.trim();
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (arg === '--') break;
      if (arg.startsWith('-')) {
        if (SCRIPT_FLAG_TAKES_VALUE.has(arg)) {
          skipNext = true;
        }
        continue;
      }
      const norm = canonicalizeRepoPatchRelPath(arg);
      if (!isSafeRepoPatchRelPath(norm)) {
        return `repo-patch-test command target '${arg.slice(0, 60)}' is not a safe snapshot path`;
      }
      const existsAsFile = fileSet.has(norm);
      const existsAsDirPrefix = bin === 'pytest' && [...fileSet].some((f) => f.startsWith(`${norm}/`));
      if (!existsAsFile && !existsAsDirPrefix) {
        return `repo-patch-test command target '${norm}' is not present in the pinned immutable snapshot`;
      }
    }
  } else if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn') {
    if (!fileSet.has('package.json')) {
      return `repo-patch-test command '${bin}' requires package.json in the pinned immutable snapshot`;
    }
  } else if (bin === 'cargo') {
    if (!fileSet.has('Cargo.toml')) {
      return `repo-patch-test command 'cargo' requires Cargo.toml in the pinned immutable snapshot`;
    }
  }
  return null;
}

function isAbsoluteLocalPath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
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
    const allowed = ['verificationCommand', 'files', 'snapshot', 'timeoutMs'];
    const extra = Object.keys(o).find((k) => !allowed.includes(k));
    if (extra) return `repo-patch-test spec has an unknown field '${extra.slice(0, 40)}'`;
    const cmdErr = repoPatchCommandError(o.verificationCommand);
    if (cmdErr) return cmdErr;
    const hasFiles = o.files !== undefined;
    const hasSnapshot = o.snapshot !== undefined;
    if (hasFiles === hasSnapshot) {
      return 'repo-patch-test spec must provide exactly one of snapshot or files';
    }
    if (hasFiles) {
      if (!o.files || typeof o.files !== 'object' || Array.isArray(o.files)) return 'repo-patch-test spec needs a pinned files object';
      const entries = Object.entries(o.files as Record<string, unknown>);
      if (entries.length === 0 || entries.length > 64) return 'repo-patch-test spec needs between 1 and 64 pinned files';
      const fileNames = new Set<string>();
      for (const [rel, body] of entries) {
        if (!isSafeRepoPatchRelPath(rel)) return `repo-patch-test pinned file path '${rel.slice(0, 60)}' is unsafe`;
        if (typeof body !== 'string') return `repo-patch-test pinned file '${rel.slice(0, 60)}' must be a string`;
        fileNames.add(canonicalizeRepoPatchRelPath(rel));
      }
      const targetErr = validateRepoPatchCommandAgainstFiles(o.verificationCommand as string[], fileNames);
      if (targetErr) return targetErr;
    } else {
      if (!o.snapshot || typeof o.snapshot !== 'object' || Array.isArray(o.snapshot)) {
        return 'repo-patch-test snapshot must be an object';
      }
      const s = o.snapshot as Record<string, unknown>;
      const snapAllowed = [
        'snapshotId',
        'snapshotDir',
        'manifestPath',
        'manifestSha256',
        'sourceFingerprint',
        'fileCount',
        'totalBytes',
        'maxFiles',
        'maxFileBytes',
        'maxTotalBytes',
      ];
      const snapExtra = Object.keys(s).find((k) => !snapAllowed.includes(k));
      if (snapExtra) return `repo-patch-test snapshot has an unknown field '${snapExtra.slice(0, 40)}'`;
      if (typeof s.snapshotId !== 'string' || !SNAPSHOT_ID_RE.test(s.snapshotId)) {
        return 'repo-patch-test snapshot.snapshotId is invalid';
      }
      if (typeof s.snapshotDir !== 'string' || !isAbsoluteLocalPath(s.snapshotDir) || s.snapshotDir.includes('\0')) {
        return 'repo-patch-test snapshot.snapshotDir must be an absolute path';
      }
      if (typeof s.manifestPath !== 'string' || !isAbsoluteLocalPath(s.manifestPath) || s.manifestPath.includes('\0')) {
        return 'repo-patch-test snapshot.manifestPath must be an absolute path';
      }
      if (typeof s.manifestSha256 !== 'string' || !SHA256_HEX_RE.test(s.manifestSha256)) {
        return 'repo-patch-test snapshot.manifestSha256 must be a 64-char hex sha256';
      }
      if (typeof s.sourceFingerprint !== 'string' || !SHA256_HEX_RE.test(s.sourceFingerprint)) {
        return 'repo-patch-test snapshot.sourceFingerprint must be a 64-char hex sha256';
      }
      const maxFiles = s.maxFiles === undefined ? REPO_PATCH_SNAPSHOT_MAX_FILES : s.maxFiles;
      const maxFileBytes = s.maxFileBytes === undefined ? REPO_PATCH_SNAPSHOT_MAX_FILE_BYTES : s.maxFileBytes;
      const maxTotalBytes = s.maxTotalBytes === undefined ? REPO_PATCH_SNAPSHOT_MAX_TOTAL_BYTES : s.maxTotalBytes;
      if (
        typeof maxFiles !== 'number' ||
        !Number.isSafeInteger(maxFiles) ||
        maxFiles < 1 ||
        maxFiles > REPO_PATCH_SNAPSHOT_MAX_FILES
      ) {
        return `repo-patch-test snapshot.maxFiles must be an integer in [1, ${REPO_PATCH_SNAPSHOT_MAX_FILES}]`;
      }
      if (
        typeof maxFileBytes !== 'number' ||
        !Number.isSafeInteger(maxFileBytes) ||
        maxFileBytes < 1 ||
        maxFileBytes > REPO_PATCH_SNAPSHOT_MAX_FILE_BYTES
      ) {
        return `repo-patch-test snapshot.maxFileBytes must be an integer in [1, ${REPO_PATCH_SNAPSHOT_MAX_FILE_BYTES}]`;
      }
      if (
        typeof maxTotalBytes !== 'number' ||
        !Number.isSafeInteger(maxTotalBytes) ||
        maxTotalBytes < 1 ||
        maxTotalBytes > REPO_PATCH_SNAPSHOT_MAX_TOTAL_BYTES
      ) {
        return `repo-patch-test snapshot.maxTotalBytes must be an integer in [1, ${REPO_PATCH_SNAPSHOT_MAX_TOTAL_BYTES}]`;
      }
      if (
        typeof s.fileCount !== 'number' ||
        !Number.isSafeInteger(s.fileCount) ||
        s.fileCount < 1 ||
        s.fileCount > maxFiles
      ) {
        return `repo-patch-test snapshot.fileCount must be an integer in [1, ${maxFiles}]`;
      }
      if (
        typeof s.totalBytes !== 'number' ||
        !Number.isSafeInteger(s.totalBytes) ||
        s.totalBytes < 0 ||
        s.totalBytes > maxTotalBytes
      ) {
        return `repo-patch-test snapshot.totalBytes must be an integer in [0, ${maxTotalBytes}]`;
      }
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
