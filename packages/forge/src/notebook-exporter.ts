// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Offline Colab / Kaggle `.ipynb` Notebook Exporter
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * - Defaults to `mode: 'synthetic'` (safe synthetic sample, schema, approved Apache-2.0/MIT/BSD recipe).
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

import { join } from 'node:path';
import { loadVerifiedForgeDataset } from './dataset-store.js';
import type { ForgeDatasetFormat } from './dataset-compiler.js';
import { ForgeError } from './forge-errors.js';
import { atomicWriteFile, readFileCapped, resolveForgePath, sha256Hex } from './forge-paths.js';
import { detectForgeSecrets, forgeRedactText } from './forge-redaction.js';
import type { ForgePermissionStore } from './permissions-and-lineage.js';

export const FORGE_EXPORT_PERMISSION_REQUIRED_CODE = 'FORGE_EXPORT_PERMISSION_REQUIRED' as const;
export const FORGE_NOTEBOOK_POLICY_VIOLATION_CODE = 'FORGE_NOTEBOOK_POLICY_VIOLATION' as const;
export const FORGE_INVALID_NOTEBOOK_INPUT_CODE = 'FORGE_INVALID_NOTEBOOK_INPUT' as const;
export const FORGE_NOTEBOOK_NOT_FOUND_CODE = 'FORGE_NOTEBOOK_NOT_FOUND' as const;

export type NotebookTarget = 'colab' | 'kaggle';
export const FORGE_NOTEBOOK_TARGETS: readonly NotebookTarget[] = ['colab', 'kaggle'];
export const FORGE_NOTEBOOK_RECIPES = ['sft-qlora', 'sft-lora', 'dpo-lora', 'grpo-lora'] as const;
export type ForgeNotebookRecipe = (typeof FORGE_NOTEBOOK_RECIPES)[number];

/** Hugging Face repo id: `name` or `owner/name`. */
export const FORGE_BASE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}(\/[A-Za-z0-9][A-Za-z0-9._-]{0,95})?$/;

const MAX_NOTEBOOK_ROWS = 20_000;
const MAX_NOTEBOOK_PAYLOAD_BYTES = 24 * 1024 * 1024;
const MAX_NOTEBOOK_FILE_BYTES = 64 * 1024 * 1024;

export interface ForgeNotebookInput {
  target: NotebookTarget;
  baseModel: string;
  recipe: ForgeNotebookRecipe;
  mode?: 'synthetic' | 'dataset';
  datasetId?: string;
  manifestDigest?: string;
  /** Exported split (never `held_out`). Default `train`. */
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
  grpo: [
    {
      prompt: 'Write a function add(a, b) that returns the sum and passes the unit tests.',
      verifierId: 'unit-test-exit-zero',
      expectedAssertions: ['add(2, 3) === 5', 'add(-1, 1) === 0'],
    },
  ],
};

const SCHEMA_DOC: Record<ForgeDatasetFormat, string> = {
  sft: '`{"messages": [{"role": "system"|"user"|"assistant", "content": string}, ...]}` (ChatML / ShareGPT-style)',
  dpo: '`{"prompt": string, "chosen": string, "rejected": string}` (preference pairs)',
  grpo: '`{"prompt": string, "verifierId": string, "expectedAssertions": string[]}` (verifier resolved from the local approved registry)',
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
/** Well-known, non-identifying system paths (shebangs, /dev/null) that are not workspace leaks. */
const RE_BENIGN_SYSTEM_PATHS =
  /(?:\/usr)?\/bin\/(?:env|sh|bash|zsh|node|python[0-9.]*|deno|bun)(?![A-Za-z0-9._\/-])|\/dev\/(?:null|zero|stdin|stdout|stderr|urandom|random|tty)(?![A-Za-z0-9._\/-])/g;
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

function trainingSkeleton(recipe: ForgeNotebookRecipe): string {
  const format = recipeFormat(recipe);
  const quant = recipe === 'sft-qlora';
  const lines = [
    '# Training skeleton (Apache-2.0 / MIT / BSD stack only). Attach a GPU runtime, then set RUN_TRAINING = True.',
    'RUN_TRAINING = False',
    '',
    'if RUN_TRAINING:',
    '    import torch',
    '    from datasets import Dataset',
    '    from peft import LoraConfig',
    '    from transformers import AutoModelForCausalLM, AutoTokenizer',
    format === 'dpo' ? '    from trl import DPOConfig, DPOTrainer' : format === 'grpo' ? '    from trl import GRPOConfig, GRPOTrainer' : '    from trl import SFTConfig, SFTTrainer',
    '',
    '    dataset = Dataset.from_list(SAMPLES)',
    '    tok = AutoTokenizer.from_pretrained(BASE_MODEL)',
  ];
  if (quant) {
    lines.push(
      '    from transformers import BitsAndBytesConfig',
      '    quant_cfg = BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=torch.bfloat16)',
      '    model = AutoModelForCausalLM.from_pretrained(BASE_MODEL, quantization_config=quant_cfg, device_map="auto")',
    );
  } else {
    lines.push('    model = AutoModelForCausalLM.from_pretrained(BASE_MODEL, torch_dtype=torch.bfloat16, device_map="auto")');
  }
  lines.push(
    '    lora = LoraConfig(r=16, lora_alpha=32, lora_dropout=0.05, target_modules="all-linear", task_type="CAUSAL_LM")',
    '    out_dir = "agent-os-forge-output"',
  );
  if (format === 'dpo') {
    lines.push(
      '    cfg = DPOConfig(output_dir=out_dir, num_train_epochs=1, per_device_train_batch_size=1, learning_rate=5e-6)',
      '    trainer = DPOTrainer(model=model, args=cfg, train_dataset=dataset, processing_class=tok, peft_config=lora)',
    );
  } else if (format === 'grpo') {
    lines.push(
      '    def verifier_reward(completions, **kwargs):',
      '        # Replace with the approved local verifier named in each row (never execute imported text).',
      '        return [0.0 for _ in completions]',
      '',
      '    cfg = GRPOConfig(output_dir=out_dir, num_train_epochs=1, per_device_train_batch_size=1, learning_rate=1e-6)',
      '    trainer = GRPOTrainer(model=model, reward_funcs=[verifier_reward], args=cfg, train_dataset=dataset, processing_class=tok, peft_config=lora)',
    );
  } else {
    lines.push(
      '    cfg = SFTConfig(output_dir=out_dir, num_train_epochs=1, per_device_train_batch_size=1, learning_rate=2e-4)',
      '    trainer = SFTTrainer(model=model, args=cfg, train_dataset=dataset, processing_class=tok, peft_config=lora)',
    );
  }
  lines.push(
    '    trainer.train()',
    '    trainer.save_model(out_dir)',
    '    print("Saved adapter to", out_dir)',
    'else:',
    '    print("Dry run: set RUN_TRAINING = True on a GPU runtime to train", RECIPE, "on", BASE_MODEL)',
  );
  return lines.join('\n');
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
    if (split !== 'train' && split !== 'validation') throw invalidNotebookInput('Only the train or validation split can be exported.');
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

  const installCmd =
    'pip install -q "transformers>=4.49,<5" "peft>=0.14,<1" "trl>=0.15,<1" "datasets>=3.2,<4" "accelerate>=1.3,<2"' +
    (recipe === 'sft-qlora' ? ' "bitsandbytes>=0.45,<1"' : '');
  const targetName = target === 'colab' ? 'Google Colab' : 'Kaggle';

  const cells: Array<Omit<ForgeNotebookCell, 'id'>> = [
    {
      cell_type: 'markdown',
      metadata: {},
      source: toLines(
        `# Agent OS Forge — ${targetName} Training Notebook\n\n` +
          `- **Base model:** \`${baseModel}\`\n` +
          `- **Recipe:** \`${recipe}\` (${format.toUpperCase()})\n` +
          `- **Mode:** \`${mode}\`${mode === 'synthetic' ? ' (safe synthetic sample default)' : ` (split \`${split}\`, ${rows.length} verified row(s))`}\n` +
          '- **License boundary:** Apache-2.0 / MIT / BSD training dependencies only.\n',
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
      source: toLines(`# Approved permissive-license training stack\n!${installCmd}\n`),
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
      source: toLines(`BASE_MODEL = ${pyStr(baseModel)}\nRECIPE = ${pyStr(recipe)}\n${schemaCheckCode(format)}\n`),
    },
    {
      cell_type: 'code',
      metadata: {},
      execution_count: null,
      outputs: [],
      source: toLines(`${trainingSkeleton(recipe)}\n`),
    },
    {
      cell_type: 'markdown',
      metadata: {},
      source: toLines(
        '## Re-import into Agent OS\n\n' +
          '1. Download the trained adapter folder and record its SHA-256 checksums.\n' +
          '2. Copy it into the workspace Forge directory on your machine.\n' +
          '3. Run the local SelfForge evaluation, then `agent-os forge promote` with a trusted-signer approval receipt.\n',
      ),
    },
  ];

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
        license_boundary: 'Apache-2.0 / MIT / BSD approved dependencies only',
        row_count: rows.length,
        ...(mode === 'dataset' ? { dataset_id: input.datasetId, manifest_digest: input.manifestDigest, split } : {}),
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
