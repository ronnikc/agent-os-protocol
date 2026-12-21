// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Offline Colab / Kaggle `.ipynb` Notebook Exporter
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * - Defaults to `mode: 'synthetic'` (synthetic samples, schema and the reviewed direct recipe).
 * - `recipe`, `target` and `baseModel` are validated against strict allowlists; values are
 *   only ever emitted into Python source as JSON-encoded string literals (valid Python `str`
 *   literals), never inside f-strings or raw interpolation.
 * - Custom dataset exports require an active, data-bound `'notebook-export'` grant (dataset,
 *   manifest digest, destination / base model / recipe when pinned). Rows are loaded from disk
 *   by `loadVerifiedForgeDataset` (digest recomputed, row hashes re-checked, lineage
 *   eligibility enforced) — caller-supplied rows are refused — and re-redacted.
 * - Every decoded string that goes into the notebook (rows, model id, recipe, cell text,
 *   metadata, and the JSON payload embedded in code cells) is scanned before returning;
 *   host paths (POSIX / Windows / UNC / `~` / `file://`), credentials, URL userinfo and
 *   AGPL-3.0 references block the export.
 * - `writeForgeNotebook` / `readForgeNotebook` persist and serve notebooks strictly under
 *   `<workspaceDir>/.agent-os/forge/notebooks/`.
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadVerifiedForgeDataset } from './dataset-store.js';
import type { ForgeDatasetFormat } from './dataset-compiler.js';
import { ForgeError } from './forge-errors.js';
import { atomicWriteFile, canonicalJson, readFileCapped, resolveForgePath, sha256Hex } from './forge-paths.js';
import { detectForgeSecrets, forgeRedactText } from './forge-redaction.js';
import { defaultForgeWorkerScriptPath, FORGE_PINNED_DEPENDENCY_SETS } from './uv-worker-runner.js';
import type { ForgePermissionStore } from './permissions-and-lineage.js';

export const FORGE_EXPORT_PERMISSION_REQUIRED_CODE = 'FORGE_EXPORT_PERMISSION_REQUIRED' as const;
export const FORGE_NOTEBOOK_POLICY_VIOLATION_CODE = 'FORGE_NOTEBOOK_POLICY_VIOLATION' as const;
export const FORGE_INVALID_NOTEBOOK_INPUT_CODE = 'FORGE_INVALID_NOTEBOOK_INPUT' as const;
export const FORGE_NOTEBOOK_NOT_FOUND_CODE = 'FORGE_NOTEBOOK_NOT_FOUND' as const;
export const FORGE_NOTEBOOK_VERIFIER_SOURCE_UNAVAILABLE_CODE = 'FORGE_NOTEBOOK_VERIFIER_SOURCE_UNAVAILABLE' as const;

/** GRPO verifiers an exported notebook scores itself: pure, deterministic, stdlib-only. */
export const FORGE_NOTEBOOK_GRPO_VERIFIERS = ['exact-answer', 'regex-full-match', 'json-schema'] as const;
/** GRPO verifiers a notebook refuses to train with (and why): code execution, solver, Panel bridge. */
export const FORGE_NOTEBOOK_REFUSED_GRPO_VERIFIERS: Readonly<Record<string, string>> = {
  'python-unit-tests':
    'executes each completion as code; the Forge sandbox (bubblewrap jail / Linux process limits) does not exist in a Colab or Kaggle runtime',
  'smt-unsat': 'needs the z3 solver and the local worker single-term guard',
  'formal-invariant': "is scored by the Agent OS Panel's FormalInvariantVerifier over a per-run loopback bridge",
};

export type NotebookTarget = 'colab' | 'kaggle';
export const FORGE_NOTEBOOK_TARGETS: readonly NotebookTarget[] = ['colab', 'kaggle'];
export const FORGE_NOTEBOOK_RECIPES = ['sft-qlora', 'sft-lora', 'dpo-lora', 'grpo-lora'] as const;
export type ForgeNotebookRecipe = (typeof FORGE_NOTEBOOK_RECIPES)[number];

/** Hugging Face repo id: `name` or `owner/name`. */
export const FORGE_BASE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}(\/[A-Za-z0-9][A-Za-z0-9._-]{0,95})?$/;

const MAX_NOTEBOOK_ROWS = 20_000;
const MAX_NOTEBOOK_PAYLOAD_BYTES = 24 * 1024 * 1024;
const MAX_NOTEBOOK_FILE_BYTES = 64 * 1024 * 1024;

export const FORGE_PACKAGE_MANIFEST_SCHEMA = 'agent-os-forge-package-manifest/1' as const;

export interface ForgePackageManifest {
  schema: typeof FORGE_PACKAGE_MANIFEST_SCHEMA;
  packageId: string;
  baseModel: string;
  baseRevision: string;
  tokenizerRevision: string;
  recipe: ForgeNotebookRecipe;
  seed: number;
  approvedEnvLock: string;
  rights: string;
  permittedPurpose: 'synthetic-rehearsal' | 'notebook-export';
  destination: NotebookTarget;
  computeLocation: 'external-colab' | 'external-kaggle';
  trainSplitDigest: string | null;
  memoryPlan: Record<string, unknown> | null;
  expectedOutputPaths: readonly string[];
  importSteps: readonly string[];
  holdoutsLocalOnly: true;
  establishesWindowsGpuSupport: false;
  manifestChecksum: string;
}

export interface ForgeNotebookInput {
  target: NotebookTarget;
  baseModel: string;
  recipe: ForgeNotebookRecipe;
  mode?: 'synthetic' | 'dataset';
  datasetId?: string;
  manifestDigest?: string;
  /** Optional revision pin for the base model weights (default `main`). */
  baseRevision?: string;
  /** Optional revision pin for the tokenizer (default `main`). */
  tokenizerRevision?: string;
  /** Deterministic training seed (default `42`). */
  seed?: number;
  /** Optional serialized memory plan summary embedded in the package manifest. */
  memoryPlan?: Record<string, unknown>;
  /** Only the training split can be used for training. */
  split?: 'train' | 'validation';
  /**
   * @deprecated Refused when non-empty: dataset rows are always loaded from the verified
   * on-disk dataset bound to the grant.
   */
  datasetRows?: readonly Record<string, unknown>[];
  workspaceDir?: string;
  permissionStore?: ForgePermissionStore;
  grantId?: string;
  maxRows?: number;
  nowMs?: number;
  /**
   * The Forge worker whose `forge-portable-verifiers` block GRPO notebooks embed. Pass the path the
   * host resolved for training (the desktop sidecar bundles it outside the package layout).
   */
  workerScriptPath?: string;
}

export interface ForgeNotebookCell {
  id: string;
  cell_type: 'markdown' | 'code';
  metadata: Record<string, unknown>;
  source: string[];
  outputs?: unknown[];
  execution_count?: null;
}

export interface ForgeNotebookArtifact {
  target: NotebookTarget;
  mode: 'synthetic' | 'dataset';
  filename: string;
  notebookJson: string;
  rowCount: number;
  packageManifest: ForgePackageManifest;
  notebook: {
    nbformat: 4;
    nbformat_minor: 5;
    metadata: Record<string, unknown>;
    cells: ForgeNotebookCell[];
  };
}

export interface NotebookScanResult {
  safe: boolean;
  violations: string[];
}

const SYNTHETIC_SAMPLES: Record<ForgeDatasetFormat, readonly Record<string, unknown>[]> = {
  sft: [
    {
      messages: [
        { role: 'system', content: 'You are a concise, schema-accurate coding assistant.' },
        { role: 'user', content: 'Return a JSON tool call to inspect README.md.' },
        { role: 'assistant', content: '{"tool_calls":[{"name":"read_file","arguments":{"path":"README.md"}}]}' },
      ],
    },
    {
      messages: [
        { role: 'system', content: 'You are a concise, schema-accurate coding assistant.' },
        { role: 'user', content: 'Explain why strict input validation matters before dispatch.' },
        { role: 'assistant', content: 'Validating arguments and permissions before dispatch prevents unauthorized or malformed side effects.' },
      ],
    },
  ],
  dpo: [
    {
      prompt: 'Fix the off-by-one error in the loop bound.',
      chosen: 'for (let i = 0; i < items.length; i++) { visit(items[i]); }',
      rejected: 'for (let i = 0; i <= items.length; i++) { visit(items[i]); }',
    },
  ],
  // Each row names an approved completion verifier the notebook can run (see the GRPO reward cell).
  grpo: [
    {
      prompt: 'What does add(2, 3) return? End with a line "Answer: <number>".',
      verifierId: 'exact-answer',
      expectedAssertions: ['5'],
    },
    {
      prompt: 'Write a JavaScript function add(a, b) that returns the sum of a and b. Reply with the one line of code only.',
      verifierId: 'regex-full-match',
      expectedAssertions: ['function add\\(a, ?b\\) ?\\{ ?return a ?\\+ ?b;? ?\\}'],
    },
    {
      prompt: 'Return the sum of 2 and 3 as JSON of the form {"sum": <number>}.',
      verifierId: 'json-schema',
      expectedAssertions: ['{"type":"object","required":["sum"],"properties":{"sum":{"const":5}},"additionalProperties":false}'],
    },
  ],
};

const SCHEMA_DOC: Record<ForgeDatasetFormat, string> = {
  sft: '`{"messages": [{"role": "system"|"user"|"assistant", "content": string}, ...]}` (ChatML / ShareGPT-style)',
  dpo: '`{"prompt": string, "chosen": string, "rejected": string}` (preference pairs)',
  grpo:
    '`{"prompt": string, "verifierId": string, "expectedAssertions": [string]}`. The reward scores **each sampled completion** with the row\'s approved verifier: ' +
    '`exact-answer`, `regex-full-match` and `json-schema` run in this notebook (the same code as the local Forge worker); ' +
    'rows that need `python-unit-tests`, `smt-unsat` or `formal-invariant` cannot be scored safely here, so training refuses them until you supply a per-completion reward function',
};

export function recipeFormat(recipe: ForgeNotebookRecipe): ForgeDatasetFormat {
  return recipe.startsWith('dpo') ? 'dpo' : recipe.startsWith('grpo') ? 'grpo' : 'sft';
}

function invalidNotebookInput(message: string): ForgeError {
  return new ForgeError(FORGE_INVALID_NOTEBOOK_INPUT_CODE, message, 400);
}

/** Throws unless `baseModel` is a plain Hugging Face repo id (`owner/name` or `name`). */
export function assertValidBaseModelId(baseModel: unknown): asserts baseModel is string {
  if (
    typeof baseModel !== 'string' ||
    !FORGE_BASE_MODEL_PATTERN.test(baseModel) ||
    baseModel.includes('..') ||
    baseModel.startsWith('/')
  ) {
    throw invalidNotebookInput(
      `Invalid baseModel ${JSON.stringify(String(baseModel).slice(0, 80))}: expected a Hugging Face repo id ('owner/name' or 'name').`,
    );
  }
}

export function assertValidNotebookRecipe(recipe: unknown): asserts recipe is ForgeNotebookRecipe {
  if (typeof recipe !== 'string' || !(FORGE_NOTEBOOK_RECIPES as readonly string[]).includes(recipe)) {
    throw invalidNotebookInput(`Invalid recipe ${JSON.stringify(String(recipe).slice(0, 80))}: expected one of ${FORGE_NOTEBOOK_RECIPES.join(', ')}.`);
  }
}

// ---------------------------------------------------------------------------
// Scanner
// ---------------------------------------------------------------------------

const KNOWN_ROOTS =
  'home|Users|root|srv|opt|var|tmp|mnt|etc|usr|private|Volumes|media|workspace|workspaces|data|run|proc|nix|snap|builds|runner|lib|lib64|bin|sbin|boot|dev|sys|cygdrive|content|kaggle';
const RE_WIN_DRIVE = /(?<![A-Za-z0-9])[A-Za-z]:[\\/]+[^\s"'<>|]/;
const RE_UNC = /(?<![A-Za-z0-9\\])\\\\[A-Za-z0-9._$-]+\\[A-Za-z0-9._$ -]+/;
const RE_FILE_URL = /\bfile:\/\//i;
const RE_HOME_TILDE = /(?:^|[\s"'(=:,;[{<>|`])~[A-Za-z0-9._-]*\//;
const RE_URL = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'<>`]*/gi;
const RE_URL_USERINFO = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/?#@"'<>`]+@/i;
const RE_KNOWN_ROOT = new RegExp(`(?:^|[^A-Za-z0-9._~/-])/(?:${KNOWN_ROOTS})(?=/|$|[^A-Za-z0-9._-])`);
/**
 * Well-known, non-identifying paths that are not workspace leaks: shebangs, /dev/null, and the
 * local Panel's own `/api/forge/...` route names quoted in the re-import instructions.
 */
const RE_BENIGN_SYSTEM_PATHS =
  /(?:\/usr)?\/bin\/(?:env|sh|bash|zsh|node|python[0-9.]*|deno|bun)(?![A-Za-z0-9._\/-])|\/dev\/(?:null|zero|stdin|stdout|stderr|urandom|random|tty)(?![A-Za-z0-9._\/-])|\/api\/forge(?:\/(?:[a-z-]+|<imp_id>))+(?![A-Za-z0-9._\/-])/g;
const RE_GENERIC_ABS = /(?:^|[\s"'(=,;[{<>|`:])\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)(.?)/g;

function hasGenericAbsolutePath(s: string): boolean {
  RE_GENERIC_ABS.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RE_GENERIC_ABS.exec(s)) !== null) {
    const second = m[2]!;
    const next = m[3] ?? '';
    // `/pattern/gi` regex literals are not filesystem paths.
    if (/^[dgimsuyv]{1,8}$/.test(second) && next !== '/' && next !== '.') continue;
    return true;
  }
  return false;
}

/** Returns policy violations found in one decoded string. */
export function scanNotebookText(text: string): string[] {
  const v: string[] = [];
  if (RE_WIN_DRIVE.test(text)) v.push('Contains Windows drive path.');
  if (RE_UNC.test(text)) v.push('Contains Windows UNC path.');
  if (RE_FILE_URL.test(text)) v.push('Contains file:// URL.');
  if (RE_URL_USERINFO.test(text)) v.push('Contains URL with embedded userinfo/credentials.');
  if (RE_HOME_TILDE.test(text)) v.push('Contains home-relative (~/) path.');
  const withoutUrls = text.replace(RE_URL, ' ').replace(RE_BENIGN_SYSTEM_PATHS, ' ');
  if (RE_KNOWN_ROOT.test(withoutUrls)) v.push('Contains POSIX host path.');
  else if (hasGenericAbsolutePath(withoutUrls)) v.push('Contains absolute filesystem path.');
  if (/unsloth-studio|AGPL-3\.0/i.test(text)) v.push('Contains disallowed AGPL-3.0 / unsloth-studio reference.');
  const secrets = detectForgeSecrets(text);
  if (secrets.length) v.push(`Contains sensitive secret/PII pattern(s): ${secrets.join(', ')}.`);
  return v;
}

const RE_PY_DQ_LITERAL = /"(?:[^"\\\n]|\\.)*"/g;

function collectDecodedStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 64 || out.length > 2_000_000) return;
  if (typeof value === 'string') {
    out.push(value);
    const t = value.trim();
    if ((t.startsWith('[') || t.startsWith('{')) && t.length < MAX_NOTEBOOK_PAYLOAD_BYTES * 2) {
      try {
        collectDecodedStrings(JSON.parse(t), out, depth + 1);
      } catch {
        // not JSON
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectDecodedStrings(v, out, depth + 1);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out.push(k);
      collectDecodedStrings(v, out, depth + 1);
    }
  }
}

/** Collects every decoded string of a notebook, including JSON payloads embedded in code cells. */
function collectNotebookStrings(nb: unknown): string[] {
  const out: string[] = [];
  if (!nb || typeof nb !== 'object') return out;
  const obj = nb as { metadata?: unknown; cells?: unknown };
  collectDecodedStrings(obj.metadata, out);
  const cells = Array.isArray(obj.cells) ? obj.cells : [];
  for (const cell of cells) {
    if (!cell || typeof cell !== 'object') continue;
    const c = cell as { source?: unknown; cell_type?: unknown; metadata?: unknown; outputs?: unknown };
    const src = Array.isArray(c.source) ? c.source.filter((s) => typeof s === 'string').join('') : typeof c.source === 'string' ? c.source : '';
    collectDecodedStrings(c.metadata, out);
    collectDecodedStrings(c.outputs, out);
    if (c.cell_type === 'code') {
      // Scan code with string literals blanked, and every literal's DECODED value separately
      // (escaped backslashes inside literals would otherwise look like `a:\\` drive paths).
      out.push(src.replace(RE_PY_DQ_LITERAL, '""'));
      for (const m of src.matchAll(RE_PY_DQ_LITERAL)) {
        try {
          collectDecodedStrings(JSON.parse(m[0]) as unknown, out);
        } catch {
          // Not JSON-compatible: scan the raw literal text instead.
          out.push(m[0]);
        }
      }
    } else {
      out.push(src);
    }
  }
  return out;
}

/**
 * Verifies a notebook (JSON text, parsed notebook object, or arbitrary text) contains no
 * local host paths, credentials, URL userinfo, or AGPL-3.0 references. Notebook JSON is
 * decoded and every string — including JSON embedded in Python string literals — is scanned.
 */
export function scanNotebookArtifact(notebook: string | Record<string, unknown>): NotebookScanResult {
  const strings: string[] = [];
  let parsed: unknown = notebook;
  if (typeof notebook === 'string') {
    try {
      parsed = JSON.parse(notebook);
    } catch {
      parsed = undefined;
      strings.push(notebook);
    }
    if (typeof parsed === 'string') strings.push(parsed);
    else if (parsed === null || typeof parsed !== 'object') strings.push(notebook);
  }
  if (parsed && typeof parsed === 'object') {
    const isNotebook = Array.isArray((parsed as { cells?: unknown }).cells);
    if (isNotebook) strings.push(...collectNotebookStrings(parsed));
    else collectDecodedStrings(parsed, strings);
  }
  const violations = new Set<string>();
  for (const s of strings) for (const v of scanNotebookText(s)) violations.add(v);
  return { safe: violations.size === 0, violations: [...violations] };
}

/** nbformat 4 structural validation (returns a list of problems; empty when valid). */
export function validateNotebookStructure(nb: unknown): string[] {
  const errs: string[] = [];
  if (!nb || typeof nb !== 'object' || Array.isArray(nb)) return ['notebook must be an object'];
  const n = nb as Record<string, unknown>;
  if (n.nbformat !== 4) errs.push('nbformat must be 4');
  if (typeof n.nbformat_minor !== 'number' || !Number.isInteger(n.nbformat_minor) || n.nbformat_minor < 0) errs.push('nbformat_minor must be a non-negative integer');
  if (!n.metadata || typeof n.metadata !== 'object' || Array.isArray(n.metadata)) errs.push('metadata must be an object');
  if (!Array.isArray(n.cells)) return [...errs, 'cells must be an array'];
  const ids = new Set<string>();
  n.cells.forEach((cell, i) => {
    if (!cell || typeof cell !== 'object') {
      errs.push(`cells[${i}] must be an object`);
      return;
    }
    const c = cell as Record<string, unknown>;
    if (!['markdown', 'code', 'raw'].includes(String(c.cell_type))) errs.push(`cells[${i}].cell_type invalid`);
    if (!c.metadata || typeof c.metadata !== 'object' || Array.isArray(c.metadata)) errs.push(`cells[${i}].metadata must be an object`);
    const src = c.source;
    if (!(typeof src === 'string' || (Array.isArray(src) && src.every((s) => typeof s === 'string')))) errs.push(`cells[${i}].source must be a string or string[]`);
    if (typeof n.nbformat_minor === 'number' && n.nbformat_minor >= 5) {
      if (typeof c.id !== 'string' || !/^[a-zA-Z0-9-_]{1,64}$/.test(c.id)) errs.push(`cells[${i}].id invalid (required for nbformat 4.5)`);
      else if (ids.has(c.id)) errs.push(`cells[${i}].id duplicated`);
      else ids.add(c.id);
    }
    if (c.cell_type === 'code') {
      if (!Array.isArray(c.outputs)) errs.push(`cells[${i}].outputs must be an array`);
      if (!(c.execution_count === null || (typeof c.execution_count === 'number' && Number.isInteger(c.execution_count)))) {
        errs.push(`cells[${i}].execution_count must be null or an integer`);
      }
    } else if ('outputs' in c || 'execution_count' in c) {
      errs.push(`cells[${i}] non-code cell must not have outputs/execution_count`);
    }
  });
  return errs;
}

// ---------------------------------------------------------------------------
// Generator
// ---------------------------------------------------------------------------

function toLines(text: string): string[] {
  return text.split('\n').map((line, i, arr) => (i < arr.length - 1 ? `${line}\n` : line));
}

/** Emits a Python `str` literal. JSON string syntax is a valid Python string literal. */
function pyStr(value: string): string {
  return JSON.stringify(String(value));
}

function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 32) return null;
  if (typeof value === 'string') return forgeRedactText(value).text;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[forgeRedactText(k).text] = redactDeep(v, depth + 1);
    return out;
  }
  return value;
}

function trainingSkeleton(recipe: ForgeNotebookRecipe, pins: string): string {
  const format = recipeFormat(recipe);
  const quant = recipe === 'sft-qlora';
  const lines = [
    '# Attach a GPU runtime. Check model terms and review the resolved environment before training.',
    'def forge_environment():',
    '    import importlib.metadata as metadata, platform, re',
    '    packages = []',
    '    for dist in metadata.distributions():',
    '        data = dist.metadata',
    '        license_id = data.get("License-Expression") or data.get("License") or "unknown"',
    '        if not re.fullmatch(r"[A-Za-z0-9 ()+.\\-]{1,96}", license_id):',
    '            license_id = "review-required"',
    '        classifiers = [v for v in data.get_all("Classifier", []) if v.startswith("License :: ") and len(v) <= 160]',
    '        packages.append(dict(name=dist.name, version=dist.version, license=license_id, classifiers=sorted(classifiers)))',
    '    return dict(python=platform.python_version(), packages=sorted(packages, key=lambda p: (p["name"].lower(), p["version"])))',
    '',
    'def forge_file_digest(path):',
    '    import hashlib',
    '    digest = hashlib.sha256()',
    '    with open(path, "rb") as handle:',
    '        for block in iter(lambda: handle.read(1048576), b""):',
    '            digest.update(block)',
    '    return digest.hexdigest()',
    '',
    'def forge_commit(model, ref):',
    '    import re',
    '    if re.fullmatch("[a-f0-9]{40}", ref):',
    '        return ref',
    '    from huggingface_hub import model_info',
    '    resolved = model_info(model, revision=ref).sha',
    '    if not resolved or not re.fullmatch("[a-f0-9]{40}", resolved):',
    '        raise RuntimeError("No immutable revision available for the selected model")',
    '    return resolved',
    '',
    '# Run forge_environment() to review package metadata before training. A missing license requires review.',
    '# Set the reviewed digest to reproduce an earlier environment. Leave blank for the initial inventory.',
    'REVIEWED_ENVIRONMENT_SHA256 = ""',
    'RUN_TRAINING = False',
    '',
    'if RUN_TRAINING:',
  ];
  if (format === 'grpo') {
    lines.push(
      '    # GRPO only trains with a reward that scores each completion (see the GRPO reward cell).',
      '    if REWARD_BLOCKERS and USER_REWARD_FUNCTION is None:',
      '        raise RuntimeError(',
      '            "GRPO training refused: this notebook cannot score these rows with their verifier:\\n  - "',
      '            + "\\n  - ".join(REWARD_BLOCKERS)',
      '            + "\\nSet USER_REWARD_FUNCTION in the GRPO reward cell to a function that scores EACH completion, "',
      '            + "or train these rows locally where the sandboxed verifiers run: agent-os forge train --method GRPO"',
      '        )',
      '    if USER_REWARD_FUNCTION is not None and not callable(USER_REWARD_FUNCTION):',
      '        raise TypeError("USER_REWARD_FUNCTION must be a function (prompts, completions, **columns) -> list of floats")',
      '    reward_function = USER_REWARD_FUNCTION if USER_REWARD_FUNCTION is not None else forge_verifier_reward',
    );
  }
  lines.push(
    '    import json, hashlib, pathlib, importlib.metadata as metadata',
    '    environment = forge_environment()',
    '    env_hash = hashlib.sha256(json.dumps(environment, sort_keys=True).encode()).hexdigest()',
    '    print("Resolved environment SHA-256", env_hash)',
    '    if REVIEWED_ENVIRONMENT_SHA256 and REVIEWED_ENVIRONMENT_SHA256 != env_hash:',
    '        raise RuntimeError("Environment changed. Review the current packages before retrying.")',
    '    for pin in ' + pyStr(pins) + '.split():',
    '        name, expected = pin.split("==")',
    '        if metadata.version(name).split("+")[0] != expected:',
    '            raise RuntimeError("Direct dependency differs from the exported recipe: " + name)',
    '    pathlib.Path("agent-os-forge-environment.json").write_text(json.dumps(environment, sort_keys=True), encoding="utf-8")',
    '    same_revision = BASE_REVISION == VOCAB_REVISION',
    '    BASE_REVISION = forge_commit(BASE_MODEL, BASE_REVISION)',
    '    VOCAB_REVISION = BASE_REVISION if same_revision else forge_commit(BASE_MODEL, VOCAB_REVISION)',
    '    import torch',
    '    from datasets import Dataset',
    '    from peft import LoraConfig',
    '    from transformers import AutoModelForCausalLM, AutoTokenizer, set_seed',
    '    set_seed(SEED)',
    format === 'dpo' ? '    from trl import DPOConfig, DPOTrainer' : format === 'grpo' ? '    from trl import GRPOConfig, GRPOTrainer' : '    from trl import SFTConfig, SFTTrainer',
    '',
    '    dataset = Dataset.from_list(SAMPLES)',
    '    tok = AutoTokenizer.from_pretrained(BASE_MODEL, revision=VOCAB_REVISION)',
  );
  if (quant) {
    lines.push(
      '    from transformers import BitsAndBytesConfig',
      '    quant_cfg = BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=torch.bfloat16)',
      '    model = AutoModelForCausalLM.from_pretrained(BASE_MODEL, revision=BASE_REVISION, quantization_config=quant_cfg, device_map="auto")',
    );
  } else {
    lines.push('    model = AutoModelForCausalLM.from_pretrained(BASE_MODEL, revision=BASE_REVISION, torch_dtype=torch.bfloat16, device_map="auto")');
  }
  lines.push(
    '    lora = LoraConfig(r=16, lora_alpha=32, lora_dropout=0.05, target_modules="all-linear", task_type="CAUSAL_LM")',
    '    out_dir = "agent-os-forge-output"',
    '    # Full optimizer checkpoints remain local to the runtime. Only export the final adapter.',
    '    import hashlib, json',
    '    run_key = hashlib.sha256(json.dumps([BASE_MODEL, BASE_REVISION, VOCAB_REVISION, SEED, RECIPE, SAMPLES, env_hash], sort_keys=True).encode()).hexdigest()',
    '    checkpoint_dir = "forge-local-checkpoints/" + run_key',
  );
  if (format === 'dpo') {
    lines.push(
      '    cfg = DPOConfig(output_dir=checkpoint_dir, save_strategy="steps", save_steps=10, save_total_limit=2, save_only_model=False, report_to="none", seed=SEED, data_seed=SEED, num_train_epochs=1, per_device_train_batch_size=1, learning_rate=5e-6)',
      '    trainer = DPOTrainer(model=model, args=cfg, train_dataset=dataset, processing_class=tok, peft_config=lora)',
    );
  } else if (format === 'grpo') {
    lines.push(
      '    # num_generations completions per prompt: GRPO learns from the reward spread within each group.',
      '    cfg = GRPOConfig(output_dir=checkpoint_dir, save_strategy="steps", save_steps=10, save_total_limit=2, save_only_model=False, report_to="none", seed=SEED, data_seed=SEED, num_train_epochs=1, per_device_train_batch_size=2, num_generations=2, learning_rate=1e-6)',
      '    trainer = GRPOTrainer(model=model, reward_funcs=[reward_function], args=cfg, train_dataset=dataset, processing_class=tok, peft_config=lora)',
    );
  } else {
    lines.push(
      '    cfg = SFTConfig(output_dir=checkpoint_dir, save_strategy="steps", save_steps=10, save_total_limit=2, save_only_model=False, report_to="none", seed=SEED, data_seed=SEED, num_train_epochs=1, per_device_train_batch_size=1, learning_rate=2e-4)',
      '    trainer = SFTTrainer(model=model, args=cfg, train_dataset=dataset, processing_class=tok, peft_config=lora)',
    );
  }
  lines.push(
    '    # Opt in only to resume your own checkpoints from this same private runtime.',
    '    resume_own_run = False',
    '    if resume_own_run:',
    '        from transformers.trainer_utils import get_last_checkpoint',
    '        checkpoint = get_last_checkpoint(checkpoint_dir)',
    '        if not checkpoint:',
    '            raise RuntimeError("No saved step for this exact training run")',
    '        trainer.train(resume_from_checkpoint=checkpoint)',
    '    else:',
    '        trainer.train()',
    '    trainer.save_model(out_dir)',
    '    tok.save_pretrained(out_dir)',
    '    outputs = {f.name: forge_file_digest(f) for f in pathlib.Path(out_dir).iterdir() if f.is_file() and not f.is_symlink()}',
    '    evidence = dict(manifest_sha256=FORGE_MANIFEST_SHA256, base_revision=BASE_REVISION, tokenizer_revision=VOCAB_REVISION,',
    '                    environment=environment, environment_sha256=env_hash, output_sha256=outputs, seed=SEED, recipe=RECIPE)',
    '    pathlib.Path("agent-os-forge-evidence.json").write_text(json.dumps(evidence, sort_keys=True, indent=2), encoding="utf-8")',
    '    print("Saved adapter to", out_dir, "and a separate runtime inventory to agent-os-forge-evidence.json")',
    'else:',
    '    print("Dry run: set RUN_TRAINING = True on a GPU runtime to train", RECIPE, "on", BASE_MODEL)',
  );
  return lines.join('\n');
}

const portableVerifierSourceCache = new Map<string, string>();

/**
 * The stdlib-only verifier block of the local worker (`packages/forge/worker/forge_worker.py`,
 * between the `forge-portable-verifiers` markers), copied verbatim into GRPO notebooks so the
 * notebook reward is the worker's own code.
 *
 * `workerScriptPath` is the worker the Panel already resolved for training (the copy bundled with
 * the desktop sidecar, else the package source). Without it, the module-relative package path is
 * tried, then the bundled sidecar layout (`dist/sidecar/forge-worker/forge_worker.py`). A missing or
 * marker-less worker fails closed with `FORGE_NOTEBOOK_VERIFIER_SOURCE_UNAVAILABLE`.
 */
export function forgePortableVerifierSource(workerScriptPath?: string): string {
  const workerPath = resolve(workerScriptPath ?? defaultForgeWorkerScriptPath());
  const cached = portableVerifierSourceCache.get(workerPath);
  if (cached !== undefined) return cached;
  let text: string;
  try {
    text = readFileSync(workerPath, 'utf8');
  } catch (err) {
    throw new ForgeError(
      FORGE_NOTEBOOK_VERIFIER_SOURCE_UNAVAILABLE_CODE,
      `The Forge worker verifier source is unavailable (${err instanceof Error ? err.message : String(err)}); GRPO notebooks cannot be generated without it.`,
      500,
    );
  }
  text = text.replace(/\r\n/g, '\n');
  const begin = text.indexOf('# >>> forge-portable-verifiers >>>');
  const end = text.indexOf('# <<< forge-portable-verifiers <<<');
  if (begin < 0 || end <= begin) {
    throw new ForgeError(FORGE_NOTEBOOK_VERIFIER_SOURCE_UNAVAILABLE_CODE, 'The Forge worker has no forge-portable-verifiers block.', 500);
  }
  const block = text.slice(begin, end).trimEnd();
  portableVerifierSourceCache.set(workerPath, block);
  return block;
}

function grpoRewardCode(workerScriptPath?: string): string {
  const refused = Object.entries(FORGE_NOTEBOOK_REFUSED_GRPO_VERIFIERS)
    .map(([id, why]) => `    ${pyStr(id)}: ${pyStr(why)},`)
    .join('\n');
  return [
    "# GRPO reward: scores EACH sampled completion with its dataset row's approved verifier.",
    '# exact-answer, regex-full-match and json-schema are pure, deterministic checks; the block below is',
    '# copied verbatim from the local Agent OS Forge worker, so this notebook scores exactly like a local run.',
    '# Verifiers that execute completions, need a solver or the Panel bridge are refused (REWARD_BLOCKERS).',
    'import json',
    'import math',
    'import re',
    'from typing import Any, Dict, List, Optional',
    '',
    forgePortableVerifierSource(workerScriptPath),
    '',
    '',
    'NOTEBOOK_VERIFIERS = {',
    '    "exact-answer": verify_exact_answer,',
    '    "regex-full-match": verify_regex_full_match,',
    '    "json-schema": verify_json_schema,',
    '}',
    'REFUSED_VERIFIERS = {',
    refused,
    '}',
    '',
    '# To train rows this notebook cannot score, set USER_REWARD_FUNCTION to your own reward function:',
    '#     def my_reward(prompts, completions, **columns): return [score_in_0_to_1 for each completion]',
    '# It must judge EACH completion on its own; a constant or per-row score gives GRPO no learning signal.',
    'USER_REWARD_FUNCTION = None',
    '',
    '',
    'def reward_blockers(rows):',
    '    problems = []',
    '    for index, row in enumerate(rows):',
    '        verifier = row.get("verifierId")',
    '        args = row.get("expectedAssertions")',
    '        if verifier in REFUSED_VERIFIERS:',
    '            problems.append("row " + str(index) + ": " + verifier + " " + REFUSED_VERIFIERS[verifier])',
    '        elif verifier not in NOTEBOOK_VERIFIERS:',
    '            problems.append("row " + str(index) + ": " + repr(verifier) + " is not an approved completion verifier "',
    '                            "(provenance-only or unknown ids record how an outcome was checked; they cannot score a new completion)")',
    '        elif not isinstance(args, list) or len(args) != 1 or not isinstance(args[0], str) or not args[0].strip():',
    '            problems.append("row " + str(index) + ": " + verifier + " needs exactly one non-empty expectedAssertions entry")',
    '    return problems',
    '',
    '',
    'REWARD_BLOCKERS = reward_blockers(SAMPLES)',
    'FLAT_BATCH_PATIENCE = 8',
    '_flat_batches = [0]',
    '',
    '',
    'def forge_verifier_reward(prompts=None, completions=None, verifierId=None, expectedAssertions=None, **columns):',
    "    # One score per completion from its row's verifier; other dataset columns never affect it.",
    '    completions = list(completions or [])',
    '    if verifierId is None or expectedAssertions is None or len(verifierId) != len(completions) or len(expectedAssertions) != len(completions):',
    '        raise RuntimeError("GRPO reward needs the verifierId and expectedAssertions columns for every completion")',
    '    scores = []',
    '    for completion, verifier, args in zip(completions, verifierId, expectedAssertions):',
    '        check = NOTEBOOK_VERIFIERS.get(verifier)',
    '        if check is None or not isinstance(args, list) or len(args) != 1:',
    '            raise RuntimeError("GRPO reward cannot score verifier " + repr(verifier) + " in this notebook")',
    '        scores.append(float(check(completion_text(completion), args[0])))',
    '    groups = {}',
    '    keys = prompts if prompts is not None and len(prompts) == len(scores) else ["batch"] * len(scores)',
    '    for key, score in zip(keys, scores):',
    '        groups.setdefault(json.dumps(key, sort_keys=True, default=str), []).append(score)',
    '    if any(len(g) >= 2 and max(g) - min(g) > 1e-12 for g in groups.values()):',
    '        _flat_batches[0] = 0',
    '    else:',
    '        _flat_batches[0] += 1',
    '        if _flat_batches[0] >= FLAT_BATCH_PATIENCE:',
    '            raise RuntimeError(',
    '                "GRPO rewards were identical within every prompt group for " + str(_flat_batches[0]) + " batches "',
    '                "(zero advantage, zero policy gradient): check the verifier arguments or raise num_generations"',
    '            )',
    '    return scores',
    '',
    '',
    '# Self-test: the reward separates right from wrong answers, and text in comments earns nothing.',
    '_ADD_PATTERN = r"function add\\(a, ?b\\) ?\\{ ?return a ?\\+ ?b;? ?\\}"',
    '_SUM_SCHEMA = \'{"type":"object","required":["sum"],"properties":{"sum":{"const":5}}}\'',
    '_SELF_TEST = [',
    '    ("exact-answer", "add(2, 3) = 2 + 3\\nAnswer: 5", "5", 1.0),',
    '    ("exact-answer", "Answer: -1  # add(2, 3) === 5", "5", 0.0),',
    '    ("regex-full-match", "function add(a,b){return a + b;}", _ADD_PATTERN, 1.0),',
    '    ("regex-full-match", "function add(a,b){return a - b;} // add(2, 3) === 5 && add(-1, 1) === 0", _ADD_PATTERN, 0.0),',
    '    ("json-schema", \'{"sum": 5}\', _SUM_SCHEMA, 1.0),',
    '    ("json-schema", \'{"sum": -1, "note": "sum is 5"}\', _SUM_SCHEMA, 0.0),',
    ']',
    'for _verifier, _completion, _arg, _expected in _SELF_TEST:',
    '    _got = NOTEBOOK_VERIFIERS[_verifier](completion_text(_completion), _arg)',
    '    if _got != _expected:',
    '        raise AssertionError("GRPO reward self-test failed for " + _verifier + ": " + repr(_completion) + " scored " + str(_got))',
    '_pair = forge_verifier_reward(',
    '    prompts=["self-test", "self-test"],',
    '    completions=["function add(a,b){return a + b;}", "function add(a,b){return a - b;} // add(2, 3) === 5"],',
    '    verifierId=["regex-full-match", "regex-full-match"],',
    '    expectedAssertions=[[_ADD_PATTERN], [_ADD_PATTERN]],',
    ')',
    'if not _pair[0] > _pair[1]:',
    '    raise AssertionError("GRPO reward self-test: the correct answer must outrank the incorrect one")',
    '_flat_batches[0] = 0',
    '',
    'if REWARD_BLOCKERS and USER_REWARD_FUNCTION is None:',
    '    print("GRPO training is BLOCKED (the dry run is fine): these rows cannot be scored in this notebook")',
    '    for _problem in REWARD_BLOCKERS:',
    '        print("  -", _problem)',
    '    print("Set USER_REWARD_FUNCTION above, or train them locally: agent-os forge train --method GRPO")',
    'else:',
    '    print("GRPO reward ready: per-completion verifiers", sorted({row["verifierId"] for row in SAMPLES}), "(self-test passed)")',
  ].join('\n');
}

/** The final markdown cell: exactly what the Agent OS CLI and Panel do with the trained adapter. */
function reimportInstructions(mode: 'synthetic' | 'dataset', baseModel: string, datasetId: string | undefined): string {
  const dataset = mode === 'dataset' && datasetId ? datasetId : '<datasetId>';
  const lines = [
    '## Bring the trained adapter back into Agent OS',
    '',
    'Agent OS does not trust a copied folder. The adapter becomes a promotion candidate only through an explicit import, ' +
      'a fresh qualification and an evaluation against the frozen SelfForge suite; promotion still needs a trusted-signer receipt.',
    '',
  ];
  if (mode === 'synthetic') {
    lines.push(
      '> **This notebook trained on the synthetic sample.** Its adapter is a smoke test, not a candidate: Agent OS refuses to import it ' +
        'against a workspace dataset when this notebook is passed as the manifest. To train a promotable candidate, export a dataset notebook: ' +
        '`agent-os forge notebook --model ' +
        baseModel +
        ' --recipe <recipe> --dataset <datasetId> --digest <manifestDigest> --grant <notebook-export grant>`.',
      '',
    );
  }
  lines.push(
    '1. Download the `agent-os-forge-output` folder (`trainer.save_model` wrote `adapter_config.json`, `adapter_model.safetensors` and the tokenizer files there). ' +
      'Keep the `.ipynb` Agent OS exported (under `.agent-os/forge/notebooks` in your workspace): a copy saved from the notebook service has different bytes.',
    '2. With the Agent OS Panel running, import the folder as a candidate (Panel API: `POST /api/forge/imports`):',
    '',
    '   ```',
    `   agent-os forge import ./agent-os-forge-output --dataset ${dataset} --base ${baseModel} --notebook-manifest <exported notebook>.ipynb`,
    '   ```',
    '',
    '   Agent OS copies the files into Forge storage, records the SHA-256 of every file, this notebook export, the base model, the dataset lineage, ' +
      'who imported it and when, and prints the candidate id (`imp_…`). Symlinks, paths that leave the folder, pickle weight files and oversized folders are refused; ' +
      '`checkpoint-*` folders and `training_args.bin` are left behind.',
    '3. Serve the candidate on a Panel-managed loopback server and requalify it with the live 20-task tool-call qualification ' +
      '(`POST /api/forge/servers/start`, then `POST /api/forge/imports/<imp_id>/requalify`):',
    '',
    '   ```',
    '   agent-os forge serve <imp_id>',
    '   agent-os forge requalify <imp_id> --base-url http://127.0.0.1:<port> --model <served model id>',
    '   ```',
    '',
    '4. Evaluate it against the frozen suite; the requalification is its candidate qualification (`POST /api/forge/runs/<imp_id>/evaluate`):',
    '',
    '   ```',
    '   agent-os forge evaluate <imp_id> --backend llama-server --candidate-url http://127.0.0.1:<port> --candidate-model <served model id> --baseline-url <baseline url> --baseline-model <baseline id> --baseline-report <qr_ id>',
    '   ```',
    '',
    '5. Preview the gate, have a trusted signer sign the printed `termsDigest`, then promote (`POST /api/forge/runs/<imp_id>/promote`):',
    '',
    '   ```',
    '   agent-os forge promote <imp_id> --eval-report <ev_ id> --profile <tuning profile model id> --preview',
    '   agent-os forge promote <imp_id> --eval-report <ev_ id> --profile <tuning profile model id> --receipt receipt.json',
    '   ```',
    '',
    'Evaluation and promotion re-hash every imported file. If any file changed after the import, the candidate is invalidated ' +
      '(`FORGE_IMPORT_ARTIFACT_CHANGED`) and its earlier qualification and evaluation no longer count: import the adapter again.',
  );
  return lines.join('\n') + '\n';
}

function schemaCheckCode(format: ForgeDatasetFormat): string {
  const required = format === 'sft' ? '["messages"]' : format === 'dpo' ? '["prompt", "chosen", "rejected"]' : '["prompt", "verifierId", "expectedAssertions"]';
  return [
    `DATASET_FORMAT = ${pyStr(format)}`,
    `REQUIRED_FIELDS = ${required}`,
    'for index, row in enumerate(SAMPLES):',
    '    missing = [field for field in REQUIRED_FIELDS if field not in row]',
    '    if missing:',
    '        raise ValueError("Row " + str(index) + " is missing fields: " + ", ".join(missing))',
    'print("Schema check passed for", len(SAMPLES), DATASET_FORMAT, "row(s)")',
  ].join('\n');
}

/**
 * Generates a Colab / Kaggle notebook. Synthetic by default; `mode: 'dataset'` requires a
 * data-bound `notebook-export` grant and loads verified rows from disk.
 */
export function generateForgeNotebook(input: ForgeNotebookInput): ForgeNotebookArtifact {
  if (!input || typeof input !== 'object') throw invalidNotebookInput('Notebook input is required.');
  if (!FORGE_NOTEBOOK_TARGETS.includes(input.target)) throw invalidNotebookInput(`Invalid notebook target '${String(input.target).slice(0, 40)}'.`);
  assertValidNotebookRecipe(input.recipe);
  assertValidBaseModelId(input.baseModel);
  const mode = input.mode ?? 'synthetic';
  if (mode !== 'synthetic' && mode !== 'dataset') throw invalidNotebookInput(`Invalid notebook mode '${String(mode).slice(0, 40)}'.`);
  const format = recipeFormat(input.recipe);
  const target = input.target;
  const recipe = input.recipe;
  const baseModel = input.baseModel;

  let rows: readonly Record<string, unknown>[] = SYNTHETIC_SAMPLES[format];
  let split: 'train' | 'validation' | undefined;
  if (mode === 'dataset') {
    if (input.datasetRows !== undefined && input.datasetRows.length > 0) {
      throw new ForgeError(
        FORGE_EXPORT_PERMISSION_REQUIRED_CODE,
        'Caller-supplied datasetRows are refused: custom exports load verified rows from the on-disk dataset bound to the grant.',
        403,
      );
    }
    if (!input.datasetId || !input.manifestDigest || !input.workspaceDir || !input.permissionStore || !input.grantId) {
      throw new ForgeError(
        FORGE_EXPORT_PERMISSION_REQUIRED_CODE,
        'Custom dataset notebook export requires datasetId, manifestDigest, workspaceDir, permissionStore, and a notebook-export grantId.',
        403,
      );
    }
    split = input.split ?? 'train';
    if (split !== 'train') throw invalidNotebookInput('Training notebooks only accept the train split.');
    const grantCheck = input.permissionStore.checkGrant({
      grantId: input.grantId,
      workspaceDir: input.workspaceDir,
      purpose: 'notebook-export',
      datasetId: input.datasetId,
      manifestDigest: input.manifestDigest,
      destination: target,
      baseModel,
      recipe,
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    });
    if (!grantCheck.allowed || !grantCheck.grant) {
      throw new ForgeError(FORGE_EXPORT_PERMISSION_REQUIRED_CODE, grantCheck.reason ?? 'Missing valid notebook-export grant.', 403);
    }
    const verified = loadVerifiedForgeDataset({
      workspaceDir: input.workspaceDir,
      datasetId: input.datasetId,
      manifestDigest: input.manifestDigest,
      split,
      format,
      purpose: 'notebook-export',
      eligibleSources: grantCheck.grant.eligibleSources,
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    });
    const maxRows = Math.max(1, Math.min(MAX_NOTEBOOK_ROWS, input.maxRows ?? MAX_NOTEBOOK_ROWS));
    rows = verified.rows.slice(0, maxRows).map((r) => redactDeep(r.row) as Record<string, unknown>);
    if (rows.length === 0) {
      throw new ForgeError(
        FORGE_EXPORT_PERMISSION_REQUIRED_CODE,
        `No eligible ${format} rows in split '${split}' of dataset '${input.datasetId}' for notebook export (expired, withdrawn, or not permitted for export).`,
        409,
      );
    }
  }

  const payload = JSON.stringify(rows);
  if (Buffer.byteLength(payload, 'utf8') > MAX_NOTEBOOK_PAYLOAD_BYTES) {
    throw invalidNotebookInput('Dataset payload is too large for a notebook export; reduce maxRows.');
  }

  // Scan every decoded string that will enter the notebook (before encoding).
  const preScan = new Set<string>();
  const rowStrings: string[] = [];
  collectDecodedStrings(rows, rowStrings);
  for (const s of [baseModel, recipe, target, ...rowStrings]) for (const v of scanNotebookText(s)) preScan.add(v);
  if (preScan.size) {
    throw new ForgeError(
      FORGE_NOTEBOOK_POLICY_VIOLATION_CODE,
      `Generated notebook rejected by safety scan: ${[...preScan].join(' ')}`,
      400,
    );
  }

  // Match the reviewed worker's direct dependencies. Hosted runtimes resolve their own
  // platform wheels and transitive dependencies. Record this separately from a full lock.
  const pins = FORGE_PINNED_DEPENDENCY_SETS['unsloth-cuda'].packages
    .filter(pkg => pkg.name !== 'bitsandbytes' || recipe === 'sft-qlora')
    .map(pkg => pkg.name + '==' + pkg.version.split('+')[0]).join(' ');
  const installCmd = 'pip install -q ' + pins;
  const targetName = target === 'colab' ? 'Google Colab' : 'Kaggle';

  const baseRevision =
    typeof input.baseRevision === 'string' && input.baseRevision.trim()
      ? input.baseRevision.trim()
      : 'main';
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(baseRevision)) {
    throw invalidNotebookInput('baseRevision must match [A-Za-z0-9._-]{1,64}.');
  }
  const tokenizerRevision =
    typeof input.tokenizerRevision === 'string' && input.tokenizerRevision.trim()
      ? input.tokenizerRevision.trim()
      : baseRevision;
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(tokenizerRevision)) {
    throw invalidNotebookInput('tokenizerRevision must match [A-Za-z0-9._-]{1,64}.');
  }
  const seed = input.seed === undefined ? 42 : input.seed;
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 2_147_483_647) {
    throw invalidNotebookInput('seed must be a non-negative integer.');
  }
  const cells: Array<Omit<ForgeNotebookCell, 'id'>> = [
    {
      cell_type: 'markdown',
      metadata: {},
      source: toLines(
        `# Agent OS Forge — ${targetName} Training Notebook\n\n` +
          `- **Base model:** \`${baseModel}\`\n` +
          `- **Recipe:** \`${recipe}\` (${format.toUpperCase()})\n` +
          `- **Mode:** \`${mode}\`${mode === 'synthetic' ? ' (safe synthetic sample default)' : ` (split \`${split}\`, ${rows.length} verified row(s))`}\n` +
          '- **Model choice:** You supply the model. Check its terms separately from the Agent OS code license. Direct dependencies are pinned. Review the resolved notebook environment before claiming support.\n',
      ),
    },
    {
      cell_type: 'markdown',
      metadata: {},
      source: toLines(`## Dataset schema\n\nEach sample is ${SCHEMA_DOC[format]}.\n`),
    },
    {
      cell_type: 'code',
      metadata: {},
      execution_count: null,
      outputs: [],
      source: toLines(`# Pinned direct dependencies. The notebook host resolves additional packages.\n!${installCmd}\n`),
    },
    {
      cell_type: 'code',
      metadata: {},
      execution_count: null,
      outputs: [],
      source: toLines(
        'import json\n' +
          `SAMPLES = json.loads(${pyStr(payload)})\n` +
          'print("Loaded", len(SAMPLES), "training sample(s)")\n',
      ),
    },
    {
      cell_type: 'code',
      metadata: {},
      execution_count: null,
      outputs: [],
      source: toLines(`BASE_MODEL = ${pyStr(baseModel)}\nBASE_REVISION = ${pyStr(baseRevision)}\nVOCAB_REVISION = ${pyStr(tokenizerRevision)}\nSEED = ${seed}\nRECIPE = ${pyStr(recipe)}\n${schemaCheckCode(format)}\n`),
    },
    ...(format === 'grpo'
      ? [
          {
            cell_type: 'code' as const,
            metadata: {},
            execution_count: null,
            outputs: [],
            source: toLines(`${grpoRewardCode(input.workerScriptPath)}\n`),
          },
        ]
      : []),
    {
      cell_type: 'code',
      metadata: {},
      execution_count: null,
      outputs: [],
      source: toLines(`${trainingSkeleton(recipe, pins)}\n`),
    },
    {
      cell_type: 'markdown',
      metadata: {},
      source: toLines(reimportInstructions(mode, baseModel, input.datasetId)),
    },
  ];

  const trainSplitDigest = mode === 'dataset' ? sha256Hex(payload) : null;
  const manifestWithoutChecksum: Omit<ForgePackageManifest, 'manifestChecksum'> = {
    schema: FORGE_PACKAGE_MANIFEST_SCHEMA,
    packageId: `pkg_${sha256Hex(`${target}:${mode}:${recipe}:${baseModel}:${baseRevision}:${tokenizerRevision}:${seed}:${trainSplitDigest ?? 'synthetic'}:${pins}`).slice(0, 16)}`,
    baseModel,
    baseRevision,
    tokenizerRevision,
    recipe,
    seed,
    approvedEnvLock: 'direct pins only · ' + pins,
    rights: mode === 'dataset' ? 'owner-granted-notebook-export' : 'synthetic-sample-only',
    permittedPurpose: mode === 'dataset' ? 'notebook-export' : 'synthetic-rehearsal',
    destination: target,
    computeLocation: target === 'kaggle' ? 'external-kaggle' : 'external-colab',
    trainSplitDigest,
    memoryPlan: input.memoryPlan ?? null,
    expectedOutputPaths: ['adapter_config.json', 'adapter_model.safetensors', 'tokenizer.json'],
    importSteps: [
      'Keep agent-os-forge-evidence.json outside the adapter folder. Review the package inventory and compare file digests before import.',
      'Download the adapter folder (adapter_config.json, adapter_model.safetensors, tokenizer files).',
      'Import the adapter folder in Forge Studio (or agent-os forge import) paired with this notebook manifest.',
      'Requalify locally via Forge Studio (or agent-os forge requalify) before evaluation or promotion.',
    ],
    holdoutsLocalOnly: true,
    establishesWindowsGpuSupport: false,
  };
  const packageManifest: ForgePackageManifest = {
    ...manifestWithoutChecksum,
    manifestChecksum: sha256Hex(canonicalJson(manifestWithoutChecksum)),
  };

  const trainingCell = cells.find(c => c.cell_type === 'code' && c.source.some(line => line.startsWith('def forge_environment(')));
  if (!trainingCell) throw invalidNotebookInput('Missing runtime evidence cell.');
  trainingCell.source.unshift('FORGE_MANIFEST_SHA256 = ' + pyStr(packageManifest.manifestChecksum) + '\n');
  const notebook: ForgeNotebookArtifact['notebook'] = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
      language_info: { name: 'python', version: '3.11' },
      agent_os_forge: {
        target,
        mode,
        recipe,
        format,
        base_model: baseModel,
        license_boundary: 'Model terms and resolved runtime dependencies require separate review',
        row_count: rows.length,
        ...(mode === 'dataset' ? { dataset_id: input.datasetId, manifest_digest: input.manifestDigest, split } : {}),
        package_manifest: packageManifest,
      },
    },
    cells: cells.map((c, i) => ({ id: `forge-cell-${i + 1}`, ...c })),
  };

  const structural = validateNotebookStructure(notebook);
  if (structural.length) {
    throw new ForgeError(FORGE_NOTEBOOK_POLICY_VIOLATION_CODE, `Generated notebook is not valid nbformat 4: ${structural.join('; ')}`, 500);
  }
  const notebookJson = JSON.stringify(notebook, null, 2);
  const scan = scanNotebookArtifact(notebookJson);
  if (!scan.safe) {
    throw new ForgeError(
      FORGE_NOTEBOOK_POLICY_VIOLATION_CODE,
      `Generated notebook rejected by safety scan: ${scan.violations.join(' ')}`,
      400,
    );
  }

  return {
    target,
    mode,
    filename: `agent-os-forge-${target}-${recipe}-${mode}.ipynb`,
    notebookJson,
    rowCount: rows.length,
    packageManifest,
    notebook,
  };
}

// ---------------------------------------------------------------------------
// Persistence / download
// ---------------------------------------------------------------------------

const SAFE_NOTEBOOK_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.ipynb$/;

function assertSafeNotebookFilename(filename: unknown): asserts filename is string {
  if (typeof filename !== 'string' || !SAFE_NOTEBOOK_FILENAME.test(filename) || filename.includes('..')) {
    throw new ForgeError('FORGE_INVALID_NOTEBOOK_FILENAME', `Invalid notebook filename ${JSON.stringify(String(filename).slice(0, 80))}.`, 400);
  }
}

function parseAndCheckNotebook(json: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new ForgeError(FORGE_NOTEBOOK_POLICY_VIOLATION_CODE, 'Notebook is not valid JSON.', 400);
  }
  const structural = validateNotebookStructure(parsed);
  if (structural.length) {
    throw new ForgeError(FORGE_NOTEBOOK_POLICY_VIOLATION_CODE, `Notebook is not valid nbformat 4: ${structural.join('; ')}`, 400);
  }
  const scan = scanNotebookArtifact(json);
  if (!scan.safe) {
    throw new ForgeError(FORGE_NOTEBOOK_POLICY_VIOLATION_CODE, `Notebook rejected by safety scan: ${scan.violations.join(' ')}`, 400);
  }
}

/**
 * Atomically writes a generated notebook to `<ws>/.agent-os/forge/notebooks/<stem>-<sha12>.ipynb`
 * after re-validating structure and re-scanning it. Returns the path, filename and SHA-256.
 */
export function writeForgeNotebook(
  workspaceDir: string,
  artifact: Pick<ForgeNotebookArtifact, 'filename' | 'notebookJson'>,
): { path: string; filename: string; sha256: string } {
  if (!artifact || typeof artifact.notebookJson !== 'string') throw invalidNotebookInput('Notebook artifact is required.');
  parseAndCheckNotebook(artifact.notebookJson);
  const bytes = Buffer.from(artifact.notebookJson, 'utf8');
  if (bytes.length > MAX_NOTEBOOK_FILE_BYTES) throw invalidNotebookInput('Notebook is too large to store.');
  const sha256 = sha256Hex(bytes);
  const rawStem = String(artifact.filename ?? 'agent-os-forge-notebook').replace(/\.ipynb$/i, '');
  const stem = rawStem.replace(/[^A-Za-z0-9._-]/g, '-').replace(/\.{2,}/g, '.').replace(/^[^A-Za-z0-9]+/, '').slice(0, 120) || 'agent-os-forge-notebook';
  const filename = `${stem}-${sha256.slice(0, 12)}.ipynb`;
  assertSafeNotebookFilename(filename);
  resolveForgePath(workspaceDir, ['notebooks'], { createDir: true });
  const path = resolveForgePath(workspaceDir, ['notebooks', filename]);
  atomicWriteFile(path, bytes, 0o600);
  return { path, filename, sha256 };
}

/**
 * Reads a stored notebook back for download by its bare filename (no paths), re-validating
 * containment, size, nbformat structure and the safety scan.
 */
export function readForgeNotebook(
  workspaceDir: string,
  filename: string,
): { path: string; filename: string; notebookJson: string; sha256: string } {
  assertSafeNotebookFilename(filename);
  const path = resolveForgePath(workspaceDir, ['notebooks', filename]);
  const res = readFileCapped(path, MAX_NOTEBOOK_FILE_BYTES);
  if (!res.ok) {
    throw new ForgeError(FORGE_NOTEBOOK_NOT_FOUND_CODE, `Notebook '${filename}' not found (${res.reason}).`, 404);
  }
  const notebookJson = res.data.toString('utf8');
  parseAndCheckNotebook(notebookJson);
  return { path: join(path), filename, notebookJson, sha256: sha256Hex(res.data) };
}
