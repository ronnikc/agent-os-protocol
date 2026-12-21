// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Pure-Node Multi-Source & Repo-to-Unsloth Dataset Compiler
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * Converts source repositories (symbol-level code chunks + import neighborhoods, Markdown /
 * text / HTML / PDF documents), git history (commit messages + per-file diffs), inline
 * docs / KB entries / diaries / approved skill patches, diff pairs and verifier-backed items
 * into Unsloth-ready SFT (ChatML JSONL), DPO (prompt/chosen/rejected) and GRPO (prompt +
 * approved local verifier ID) datasets stored strictly under
 * `<workspaceDir>/.agent-os/forge/datasets/<datasetId>/` (gitignored by default), one file
 * per format and split (`sft.train.jsonl`, `sft.validation.jsonl`, `sft.held_out.jsonl`, …).
 *
 * Privacy & safety: `.agent-os-forgeignore` (gitignore semantics) + a non-negatable
 * credential denylist are checked BEFORE any file is opened; symlinks / binaries / oversize
 * files are skipped and recorded; files are read through a single fd with a hard cap;
 * every text field (content, titles, paths, commit messages, diffs, DPO pairs) passes the
 * Forge redaction layer on top of `redactSensitiveText`; deduplication runs within a split on
 * normalized content and near-duplicates across splits are dropped from the training side
 * (or fail closed with `onSplitLeakage: 'throw'`).
 */

import { randomUUID } from 'node:crypto';
import { readdirSync, realpathSync, rmSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { collectGitHistory, type GitHistoryOptions } from './git-history.js';
import {
  FORGE_DATASET_SCHEMA_VERSION,
  FORGE_DATASET_SPLITS,
  FORGE_MANIFEST_FILENAME,
  computeDatasetManifestDigest,
  datasetFileName,
  forgeContentHash,
  recountManifest,
  resolveForgeDatasetDir,
} from './dataset-store.js';
import { ForgeError } from './forge-errors.js';
import {
  assertValidDatasetId,
  atomicWriteFile,
  looksBinary,
  readFileCapped,
  resolveWorkspaceReal,
  sha256Hex,
} from './forge-paths.js';
import { forgeRedactText } from './forge-redaction.js';
import { ForgeIgnoreMatcher } from './forgeignore.js';
import {
  assertSplitDisjoint,
  type ForgeDatasetManifest,
  type ForgeDatasetSplit,
  type ForgeLineageRecord,
  type ForgePermissionPurpose,
} from './permissions-and-lineage.js';
import {
  chunkSourceCode,
  detectSourceLanguage,
  extractImportSpecifiers,
  extractPdfText,
  htmlToText,
  markdownToText,
  resolveRelativeImport,
} from './source-extractors.js';
import { FORGE_GRPO_VERIFIERS, grpoVerifierArgsError } from './grpo-verifiers.js';

export const FORGE_UNKNOWN_VERIFIER_CODE = 'FORGE_UNKNOWN_VERIFIER_REJECTED' as const;
export const FORGE_INVALID_INPUT_CODE = 'FORGE_INVALID_INPUT' as const;
export const FORGE_INVALID_RETENTION_CODE = 'FORGE_INVALID_RETENTION' as const;

/** Every approved verifier id (completion + provenance); see `grpo-verifiers.ts`. */
export const APPROVED_GRPO_VERIFIERS: ReadonlySet<string> = new Set<string>(FORGE_GRPO_VERIFIERS.map((v) => v.id));

/** Default retention for compiled dataset rows (lineage `expiresAt`). */
export const FORGE_DEFAULT_DATASET_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

export type ForgeDatasetFormat = 'sft' | 'dpo' | 'grpo';

export interface ForgeSourceDocument {
  sourceId: string;
  sourceType: 'doc' | 'kb' | 'diary' | 'skill-patch';
  title: string;
  /** Text content (Markdown / plain text / HTML). Ignored for PDFs when `contentBase64` is set. */
  content: string;
  /** Content media type (default `text`). `html` → text conversion, `pdf` → text extraction. */
  mediaType?: 'text' | 'markdown' | 'html' | 'pdf';
  /** Base64 bytes (PDF). */
  contentBase64?: string;
  revision?: string;
  split?: ForgeDatasetSplit;
  expiresAt?: string;
  /** Optional Sprint 37.6.1 frozen-eval exclusion metadata. */
  issueId?: string;
  createdAt?: string;
  sourceFamily?: string;
  isSolution?: boolean;
  isTeacherRewrite?: boolean;
}

export interface ForgeDiffPair {
  sourceId: string;
  prompt: string;
  chosen: string;
  rejected?: string;
  revision?: string;
  split?: ForgeDatasetSplit;
  expiresAt?: string;
  issueId?: string;
  createdAt?: string;
  sourceFamily?: string;
  isSolution?: boolean;
  isTeacherRewrite?: boolean;
}

export interface ForgeGrpoItem {
  sourceId: string;
  prompt: string;
  verifierId: string;
  expectedAssertions: readonly string[];
  /** The verified completion that was actually produced (captured loop work); kept for review, not used as a reward. */
  referenceCompletion?: string;
  revision?: string;
  split?: ForgeDatasetSplit;
  expiresAt?: string;
  issueId?: string;
  createdAt?: string;
  sourceFamily?: string;
  isSolution?: boolean;
  isTeacherRewrite?: boolean;
}

export interface ForgeFrozenEvalRules {
  frozenIssueIds?: readonly string[];
  cutoffIso?: string;
  frozenSourceFamilies?: readonly string[];
  heldOutAnswers?: readonly string[];
}

export interface CompileForgeDatasetInput {
  workspaceDir: string;
  datasetId?: string;
  formats: readonly ForgeDatasetFormat[];
  includeRepoFiles?: boolean;
  repoMaxFiles?: number;
  /** Hard cap for text/code files read from the repository (default 64 KB). */
  maxFileBytes?: number;
  /** Hard cap for PDFs read from the repository / inline (default 8 MB). */
  maxDocumentBytes?: number;
  /** Per-chunk character cap for code symbols and document sections (default 6000). */
  maxChunkChars?: number;
  /** Ingest git commit messages + per-file diffs into SFT rows. */
  includeGitHistory?: GitHistoryOptions;
  documents?: readonly ForgeSourceDocument[];
  diffPairs?: readonly ForgeDiffPair[];
  grpoItems?: readonly ForgeGrpoItem[];
  systemPrompt?: string;
  policyRevision?: string;
  /** Source rights recorded on every row (default `['local-training', 'notebook-export']`). */
  permittedUses?: readonly ForgePermissionPurpose[];
  approvedVerifiers?: ReadonlySet<string> | readonly string[];
  /** Defaults to true. */
  redactSecrets?: boolean;
  /** Grant under which the data was ingested (recorded on every lineage row). */
  grantId?: string;
  /** Absolute row expiry (ISO-8601). Takes precedence over `retentionMs`. */
  expiresAt?: string;
  /** Row retention from now (default 180 days). */
  retentionMs?: number;
  nowMs?: number;
  origin?: 'compile' | 'background-capture';
  /** Cross-split near-duplicates: drop the training copy (default) or fail closed. */
  onSplitLeakage?: 'drop-train' | 'throw';
  /** Optional Sprint 37.6.1 frozen evaluation split & held-out answer exclusion rules. */
  frozenEvalRules?: ForgeFrozenEvalRules;
}

export interface CompiledForgeDataset {
  datasetId: string;
  outputDir: string;
  manifestPath: string;
  /** Train-split file per format (backward-compatible primary file). */
  files: Partial<Record<ForgeDatasetFormat, string>>;
  /** Every row file, per format and split. */
  splitFiles: Partial<Record<ForgeDatasetFormat, Record<ForgeDatasetSplit, string>>>;
  manifest: ForgeDatasetManifest;
}

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go']);
const DOC_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.rst']);
const HTML_EXTENSIONS = new Set(['.html', '.htm']);
const CONFIG_EXTENSIONS = new Set(['.json', '.yaml', '.yml', '.toml', '.css']);

interface Candidate {
  format: ForgeDatasetFormat;
  payload: Record<string, unknown>;
  /** Normalized prompt+response hash (cross-split leakage key). */
  leakHash: string;
  /** Additional normalized field hashes checked for cross-split / held-out leakage (e.g., DPO `rejected`, raw & redacted). */
  extraLeakHashes?: string[];
  /** Within-split dedup key. */
  dedupKey: string;
  split: ForgeDatasetSplit;
  meta: Omit<ForgeLineageRecord, 'rowId' | 'contentSha256' | 'normalizedSha256' | 'format' | 'split'>;
}

function deterministicSplit(key: string): ForgeDatasetSplit {
  const bucket = parseInt(sha256Hex(key).slice(0, 2), 16) % 20;
  if (bucket === 0) return 'held_out';
  if (bucket === 1) return 'validation';
  return 'train';
}

function invalidInput(message: string): ForgeError {
  return new ForgeError(FORGE_INVALID_INPUT_CODE, message, 400);
}

function requireString(value: unknown, name: string, max: number, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0) || value.length > max) {
    throw invalidInput(`${name} must be a ${allowEmpty ? '' : 'non-empty '}string of at most ${max} characters.`);
  }
  return value;
}

function optionalSplit(value: unknown, name: string): ForgeDatasetSplit | undefined {
  if (value === undefined || value === null) return undefined;
  if (!FORGE_DATASET_SPLITS.includes(value as ForgeDatasetSplit)) throw invalidInput(`${name} must be train|validation|held_out.`);
  return value as ForgeDatasetSplit;
}

function resolveExpiry(value: unknown, fallback: string, nowMs: number, name: string): string {
  if (value === undefined || value === null) return fallback;
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms) || ms <= nowMs) {
    throw new ForgeError(FORGE_INVALID_RETENTION_CODE, `${name} must be a valid future ISO-8601 timestamp.`, 400);
  }
  return new Date(ms).toISOString();
}

/** Splits long text into sections at blank lines / headings, each ≤ maxChars. */
function splitTextSections(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return text.trim() ? [text.trim()] : [];
  const paras = text.split(/\n{2,}/);
  const out: string[] = [];
  let buf = '';
  const push = (): void => {
    if (buf.trim()) out.push(buf.trim());
    buf = '';
  };
  for (const p of paras) {
    const piece = p;
    if (/^#{1,6}\s/.test(piece) && buf.length > maxChars / 2) push();
    if (buf.length + piece.length + 2 > maxChars) push();
    if (piece.length > maxChars) {
      for (let i = 0; i < piece.length; i += maxChars) out.push(piece.slice(i, i + maxChars));
      continue;
    }
    buf = buf ? `${buf}\n\n${piece}` : piece;
  }
  push();
  return out;
}

interface CollectedRepoFile {
  relPath: string;
  kind: 'code' | 'doc' | 'html' | 'pdf' | 'config';
  text?: string;
  bytes?: Buffer;
}

function collectRepoFiles(
  workspaceDir: string,
  matcher: ForgeIgnoreMatcher,
  maxFiles: number,
  maxFileBytes: number,
  maxDocumentBytes: number,
  skipped: Array<{ sourceId: string; reason: string }>,
): CollectedRepoFile[] {
  const rootReal = resolveWorkspaceReal(workspaceDir);
  const out: CollectedRepoFile[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });

  const walk = (dirAbs: string, relDir: string, depth: number): void => {
    if (out.length >= maxFiles || depth > 64) return;
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      skipped.push({ sourceId: relDir || '.', reason: 'unreadable_directory' });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (out.length >= maxFiles) return;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const isDir = ent.isDirectory();
      // Ignore rules are evaluated BEFORE the entry is opened / stat'ed / read.
      if (matcher.isIgnoredEntry(rel, isDir)) continue;
      if (ent.isSymbolicLink()) {
        skipped.push({ sourceId: rel, reason: 'symlink' });
        continue;
      }
      const full = join(dirAbs, ent.name);
      if (isDir) {
        walk(full, rel, depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = extname(ent.name).toLowerCase();
      const kind: CollectedRepoFile['kind'] | null = CODE_EXTENSIONS.has(ext)
        ? 'code'
        : DOC_EXTENSIONS.has(ext)
          ? 'doc'
          : HTML_EXTENSIONS.has(ext)
            ? 'html'
            : ext === '.pdf'
              ? 'pdf'
              : CONFIG_EXTENSIONS.has(ext)
                ? 'config'
                : null;
      if (!kind) continue;
      const res = readFileCapped(full, kind === 'pdf' ? maxDocumentBytes : maxFileBytes);
      if (!res.ok) {
        skipped.push({ sourceId: rel, reason: res.reason });
        continue;
      }
      // Defense in depth: the opened file must still resolve inside the workspace.
      try {
        const real = realpathSync(full);
        const r = relative(rootReal, real);
        if (r.startsWith('..') || isAbsolute(r)) {
          skipped.push({ sourceId: rel, reason: 'outside_workspace' });
          continue;
        }
      } catch {
        skipped.push({ sourceId: rel, reason: 'unreadable' });
        continue;
      }
      if (res.size === 0) continue;
      if (kind === 'pdf') {
        out.push({ relPath: rel, kind, bytes: res.data });
        continue;
      }
      if (looksBinary(res.data)) {
        skipped.push({ sourceId: rel, reason: 'binary' });
        continue;
      }
      let text: string;
      try {
        text = decoder.decode(res.data);
      } catch {
        skipped.push({ sourceId: rel, reason: 'invalid_utf8' });
        continue;
      }
      out.push({ relPath: rel, kind, text });
    }
  };

  walk(rootReal, '', 0);
  return out;
}

/**
 * Compiles repository files, git history, diffs, docs/KB/diaries/skill patches, and GRPO
 * items into Unsloth-ready JSONL files inside `<workspaceDir>/.agent-os/forge/datasets/<datasetId>/`.
 * All validation (dataset id, inputs, verifiers, expiries) happens before anything is written.
 */
export function compileForgeDataset(input: CompileForgeDatasetInput): CompiledForgeDataset {
  if (!input || typeof input.workspaceDir !== 'string' || !input.workspaceDir.trim()) {
    throw invalidInput('workspaceDir is required.');
  }
  const workspaceDir = resolve(input.workspaceDir);
  resolveWorkspaceReal(workspaceDir);
  const datasetId = input.datasetId ?? `ds_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  assertValidDatasetId(datasetId);
  if (!Array.isArray(input.formats) || input.formats.length === 0) throw invalidInput('At least one format (sft|dpo|grpo) is required.');
  for (const f of input.formats) if (f !== 'sft' && f !== 'dpo' && f !== 'grpo') throw invalidInput(`Unknown dataset format '${String(f)}'.`);
  const formats: ForgeDatasetFormat[] = [...new Set<ForgeDatasetFormat>(input.formats)];
  const nowMs = input.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) throw invalidInput('Invalid nowMs.');
  const systemPrompt = requireString(
    input.systemPrompt ?? 'You are a grounded local engineering assistant trained inside Agent OS Protocol.',
    'systemPrompt',
    8192,
  );
  const policyRevision = requireString(input.policyRevision ?? 'forge-policy/v2', 'policyRevision', 128);
  const permittedUses: readonly ForgePermissionPurpose[] = input.permittedUses ?? ['local-training', 'notebook-export'];
  const doRedact = input.redactSecrets !== false;
  const maxChunkChars = Math.max(200, Math.min(64 * 1024, input.maxChunkChars ?? 6000));
  const maxFileBytes = Math.max(1, Math.min(16 * 1024 * 1024, input.maxFileBytes ?? 64 * 1024));
  const maxDocumentBytes = Math.max(1, Math.min(64 * 1024 * 1024, input.maxDocumentBytes ?? 8 * 1024 * 1024));
  const leakageMode = input.onSplitLeakage ?? 'drop-train';
  const origin = input.origin ?? 'compile';
  const grantId = input.grantId === undefined ? undefined : requireString(input.grantId, 'grantId', 128);

  let defaultExpiry: string;
  if (input.expiresAt !== undefined) {
    defaultExpiry = resolveExpiry(input.expiresAt, '', nowMs, 'expiresAt');
  } else {
    const retention = input.retentionMs ?? FORGE_DEFAULT_DATASET_RETENTION_MS;
    if (typeof retention !== 'number' || !Number.isFinite(retention) || retention <= 0) {
      throw new ForgeError(FORGE_INVALID_RETENTION_CODE, 'retentionMs must be a positive finite number.', 400);
    }
    defaultExpiry = new Date(nowMs + retention).toISOString();
  }

  const approvedVerifiers = input.approvedVerifiers ? new Set(input.approvedVerifiers) : APPROVED_GRPO_VERIFIERS;

  const redactedCategories = new Set<string>();
  const skipped: Array<{ sourceId: string; reason: string }> = [];
  const scrub = (text: string): { text: string; redacted: boolean } => {
    if (!doRedact) return { text, redacted: false };
    const res = forgeRedactText(text);
    for (const c of res.categories) redactedCategories.add(c);
    return { text: res.text, redacted: res.redacted };
  };
  const transformsFor = (base: string[], ...results: Array<{ redacted: boolean }>): string[] =>
    results.some((r) => r.redacted) ? [...base, 'redact-secrets'] : base;

  const candidates: Candidate[] = [];
  const filterCounts: Record<string, number> = {};
  const rejectedSamples = new Map<string, string[]>();
  const rejectedId = (id: string) => 'source-' + sha256Hex(id).slice(0, 16);
  const bumpFilter = (reason: string, sampleSourceId?: string): void => {
    filterCounts[reason] = (filterCounts[reason] ?? 0) + 1;
    if (sampleSourceId) {
      const list = rejectedSamples.get(reason) ?? [];
      // Even a redacted source name can contain part of a blind answer.
      const opaque = rejectedId(sampleSourceId);
      if (list.length < 5 && !list.includes(opaque)) list.push(opaque);
      rejectedSamples.set(reason, list);
    }
  };
  const evalRules = input.frozenEvalRules;
  const frozenIssues = new Set((evalRules?.frozenIssueIds ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const frozenFamilies = new Set((evalRules?.frozenSourceFamilies ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const cutoffMs = evalRules?.cutoffIso ? Date.parse(evalRules.cutoffIso) : Number.NaN;
  if (evalRules?.cutoffIso !== undefined && !Number.isFinite(cutoffMs)) {
    throw invalidInput('Invalid evaluation cutoff.');
  }
  const heldOutAnswers = (evalRules?.heldOutAnswers ?? []).map((a) => a.trim().toLowerCase()).filter((a) => a.length > 0);
  const checkFrozenTrainExclusion = (
    item: { issueId?: string; createdAt?: string; sourceFamily?: string; isSolution?: boolean; isTeacherRewrite?: boolean },
    split: ForgeDatasetSplit,
    safeSourceId: string,
    rawTexts: string[],
  ): boolean => {
    if (split !== 'train') return false;
    if (item.isSolution === true) {
      bumpFilter('solution_excluded', safeSourceId);
      return true;
    }
    if (item.isTeacherRewrite === true) {
      bumpFilter('teacher_rewrite_excluded', safeSourceId);
      return true;
    }
    if (item.issueId && frozenIssues.has(item.issueId.trim().toLowerCase())) {
      bumpFilter('frozen_issue', safeSourceId);
      return true;
    }
    if (item.sourceFamily && frozenFamilies.has(item.sourceFamily.trim().toLowerCase())) {
      bumpFilter('frozen_source_family', safeSourceId);
      return true;
    }
    if (Number.isFinite(cutoffMs) && item.createdAt) {
      const t = Date.parse(item.createdAt);
      if (!Number.isFinite(t) || t >= cutoffMs) {
        bumpFilter('after_eval_cutoff', safeSourceId);
        return true;
      }
    }
    if (heldOutAnswers.length > 0) {
      const combined = [safeSourceId, ...rawTexts].join('\n').toLowerCase();
      if (heldOutAnswers.some((ans) => combined.includes(ans))) {
        // Never echo the held-out answer string into diagnostics or manifest.
        bumpFilter('held_out_answer_excluded', safeSourceId);
        return true;
      }
    }
    return false;
  };
  const baseMeta = {
    workspaceDir,
    permittedUses: [...permittedUses],
    policyRevision,
    ...(grantId ? { grantId } : {}),
  };

  const pushSft = (
    user: string,
    assistant: string,
    leakText: string,
    split: ForgeDatasetSplit,
    meta: Candidate['meta'],
  ): void => {
    const leakHash = forgeContentHash(leakText);
    candidates.push({
      format: 'sft',
      payload: {
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: user },
          { role: 'assistant', content: assistant },
        ],
      },
      leakHash,
      dedupKey: `sft|${leakHash}`,
      split,
      meta,
    });
  };

  // 1. Repository files -> symbol chunks / documents -> SFT ChatML
  const matcher = ForgeIgnoreMatcher.fromWorkspace(workspaceDir);
  if (input.includeRepoFiles && formats.includes('sft')) {
    const files = collectRepoFiles(
      workspaceDir,
      matcher,
      Math.max(1, Math.min(100_000, input.repoMaxFiles ?? 250)),
      maxFileBytes,
      maxDocumentBytes,
      skipped,
    );
    const known = new Set(files.map((f) => f.relPath));
    const importedBy = new Map<string, Set<string>>();
    const importsOf = new Map<string, string[]>();
    for (const f of files) {
      if (f.kind !== 'code' || f.text === undefined) continue;
      const lang = detectSourceLanguage(f.relPath);
      if (!lang) continue;
      const targets = new Set<string>();
      for (const spec of extractImportSpecifiers(f.text, lang)) {
        const hit = resolveRelativeImport(f.relPath, spec, lang, known);
        if (hit && hit !== f.relPath) targets.add(hit);
      }
      importsOf.set(f.relPath, [...targets].sort());
      for (const t of targets) {
        if (!importedBy.has(t)) importedBy.set(t, new Set());
        importedBy.get(t)!.add(f.relPath);
      }
    }
    for (const f of files) {
      const relPath = scrub(f.relPath);
      const split = deterministicSplit(`file:${f.relPath}`);
      const commonMeta = { ...baseMeta, sourceId: relPath.text, sourceRevision: 'working-tree', expiresAt: defaultExpiry };
      if (f.kind === 'code' && f.text !== undefined) {
        const lang = detectSourceLanguage(f.relPath)!;
        const imports = (importsOf.get(f.relPath) ?? []).slice(0, 8).map((p) => scrub(p).text);
        const users = [...(importedBy.get(f.relPath) ?? [])].sort().slice(0, 8).map((p) => scrub(p).text);
        for (const chunk of chunkSourceCode(f.text, lang, { maxChunkChars })) {
          const body = scrub(chunk.text);
          const symbol = scrub(chunk.symbol);
          const container = chunk.container ? scrub(chunk.container) : undefined;
          let user = `Implement the ${chunk.kind} \`${symbol.text}\` in \`${relPath.text}\` (${lang}, lines ${chunk.startLine}-${chunk.endLine}).`;
          if (container) user += `\nIt is a member of: ${container.text}`;
          if (imports.length) user += `\nImport neighborhood: ${imports.join(', ')}`;
          if (users.length) user += `\nUsed by: ${users.join(', ')}`;
          pushSft(user, body.text, body.text, split, {
            ...commonMeta,
            sourceType: 'repo-chunk',
            symbol: symbol.text,
            transformations: transformsFor(['symbol-chunk', 'import-neighborhood', 'chatml-format'], relPath, body, symbol),
          });
        }
        continue;
      }
      let text = '';
      const transforms: string[] = [];
      if (f.kind === 'pdf' && f.bytes) {
        const pdf = extractPdfText(f.bytes);
        if (!pdf.text) {
          skipped.push({ sourceId: relPath.text, reason: `pdf_${pdf.reason ?? 'no_text'}` });
          continue;
        }
        text = pdf.text;
        transforms.push('pdf-text-extract');
      } else if (f.kind === 'html') {
        text = htmlToText(f.text ?? '');
        transforms.push('html-to-text');
      } else if (f.kind === 'doc') {
        text = markdownToText(f.text ?? '');
      } else {
        text = (f.text ?? '').trim();
      }
      if (!text.trim()) {
        skipped.push({ sourceId: relPath.text, reason: 'empty_after_extraction' });
        continue;
      }
      const sections = splitTextSections(text, maxChunkChars);
      sections.forEach((section, i) => {
        const body = scrub(section);
        const part = sections.length > 1 ? ` (part ${i + 1}/${sections.length})` : '';
        const user =
          f.kind === 'config'
            ? `Explain and summarize the purpose of \`${relPath.text}\` in this repository${part}.`
            : `What does \`${relPath.text}\` say${part}?`;
        pushSft(user, body.text, body.text, split, {
          ...commonMeta,
          sourceType: f.kind === 'config' ? 'repo-file' : 'doc',
          transformations: transformsFor([...transforms, 'section-chunk', 'chatml-format'], relPath, body),
        });
      });
    }
  }

  // 2. Git history -> SFT (commit message + per-file diff)
  if (input.includeGitHistory && formats.includes('sft')) {
    const hist = collectGitHistory(workspaceDir, matcher, input.includeGitHistory);
    if (hist.error) skipped.push({ sourceId: 'git-history', reason: hist.error });
    for (const s of hist.skipped) skipped.push({ sourceId: scrub(s.sourceId).text, reason: s.reason });
    for (const commit of hist.commits) {
      const subject = scrub(commit.subject);
      const body = scrub(commit.body);
      const split = deterministicSplit(`commit:${commit.sha}`);
      for (const file of commit.files) {
        const path = scrub(file.path);
        const diff = scrub(file.diff);
        const message = body.text ? `${subject.text}\n\n${body.text}` : subject.text;
        pushSft(
          `Write the change to \`${path.text}\` described by this commit message:\n${message}`,
          diff.text,
          `${message}\n${diff.text}`,
          split,
          {
            ...baseMeta,
            sourceId: path.text,
            sourceType: 'git-diff',
            sourceRevision: commit.sha,
            expiresAt: defaultExpiry,
            transformations: transformsFor(['git-commit-diff', 'chatml-format'], subject, body, path, diff),
          },
        );
      }
    }
  }

  // 3. Multi-source docs / KB / diaries / skill patches -> SFT ChatML
  if (formats.includes('sft')) {
    for (const [i, doc] of (input.documents ?? []).entries()) {
      if (!doc || typeof doc !== 'object') throw invalidInput(`documents[${i}] must be an object.`);
      const sourceIdRaw = requireString(doc.sourceId, `documents[${i}].sourceId`, 1024);
      if (!['doc', 'kb', 'diary', 'skill-patch'].includes(doc.sourceType)) throw invalidInput(`documents[${i}].sourceType is invalid.`);
      const titleRaw = requireString(doc.title ?? '', `documents[${i}].title`, 2048, true);
      const mediaType = doc.mediaType ?? 'text';
      if (!['text', 'markdown', 'html', 'pdf'].includes(mediaType)) throw invalidInput(`documents[${i}].mediaType is invalid.`);
      const split = optionalSplit(doc.split, `documents[${i}].split`);
      const expiresAt = resolveExpiry(doc.expiresAt, defaultExpiry, nowMs, `documents[${i}].expiresAt`);
      const sourceId = scrub(sourceIdRaw);
      let text: string;
      let rawContent = '';
      const transforms: string[] = [];
      if (mediaType === 'pdf') {
        const b64 = requireString(doc.contentBase64, `documents[${i}].contentBase64`, Math.ceil((maxDocumentBytes * 4) / 3) + 8);
        const pdf = extractPdfText(Buffer.from(b64, 'base64'));
        if (!pdf.text) {
          skipped.push({ sourceId: sourceId.text, reason: `pdf_${pdf.reason ?? 'no_text'}` });
          continue;
        }
        text = pdf.text;
        transforms.push('pdf-text-extract');
      } else {
        rawContent = requireString(doc.content, `documents[${i}].content`, maxDocumentBytes, true);
        if (mediaType === 'html') {
          text = htmlToText(rawContent);
          transforms.push('html-to-text');
        } else if (mediaType === 'markdown') {
          text = markdownToText(rawContent);
        } else {
          text = rawContent;
        }
      }
      if (!text.trim()) {
        skipped.push({ sourceId: sourceId.text, reason: 'empty_after_extraction' });
        continue;
      }
      const title = scrub(titleRaw);
      if (checkFrozenTrainExclusion(doc, split ?? deterministicSplit(`doc:${sourceIdRaw}`), sourceId.text, [titleRaw, rawContent, text])) {
        skipped.push({ sourceId: rejectedId(sourceId.text), reason: 'frozen_eval_excluded' });
        continue;
      }
      const sections = splitTextSections(text, maxChunkChars);
      sections.forEach((section, k) => {
        const body = scrub(section);
        const part = sections.length > 1 ? ` (part ${k + 1}/${sections.length})` : '';
        pushSft(`Reference: ${title.text}${part}`, body.text, body.text, split ?? deterministicSplit(`doc:${sourceIdRaw}`), {
          ...baseMeta,
          sourceId: sourceId.text,
          sourceType: doc.sourceType,
          sourceRevision: typeof doc.revision === 'string' ? doc.revision.slice(0, 128) : 'inline',
          expiresAt,
          transformations: transformsFor([...transforms, 'chatml-format'], sourceId, title, body),
        });
      });
    }
  }

  // 4. Git diffs / fix pairs -> SFT and/or DPO
  for (const [i, pair] of (input.diffPairs ?? []).entries()) {
    if (!pair || typeof pair !== 'object') throw invalidInput(`diffPairs[${i}] must be an object.`);
    const sourceIdRaw = requireString(pair.sourceId, `diffPairs[${i}].sourceId`, 1024);
    const promptRaw = requireString(pair.prompt, `diffPairs[${i}].prompt`, maxDocumentBytes);
    const chosenRaw = requireString(pair.chosen, `diffPairs[${i}].chosen`, maxDocumentBytes);
    const rejectedRaw = pair.rejected === undefined ? undefined : requireString(pair.rejected, `diffPairs[${i}].rejected`, maxDocumentBytes);
    const split = optionalSplit(pair.split, `diffPairs[${i}].split`) ?? deterministicSplit(`pair:${sourceIdRaw}`);
    const expiresAt = resolveExpiry(pair.expiresAt, defaultExpiry, nowMs, `diffPairs[${i}].expiresAt`);
    const sourceId = scrub(sourceIdRaw);
    const p = scrub(promptRaw);
    const chosen = scrub(chosenRaw);
    if (checkFrozenTrainExclusion(pair, split, sourceId.text, [promptRaw, chosenRaw, ...(rejectedRaw ? [rejectedRaw] : [])])) {
      skipped.push({ sourceId: rejectedId(sourceId.text), reason: 'frozen_eval_excluded' });
      continue;
    }
    const meta = {
      ...baseMeta,
      sourceId: sourceId.text,
      sourceType: 'git-diff' as const,
      sourceRevision: typeof pair.revision === 'string' ? pair.revision.slice(0, 128) : 'inline',
      expiresAt,
    };
    if (formats.includes('sft')) {
      pushSft(p.text, chosen.text, `${p.text}\n${chosen.text}`, split, {
        ...meta,
        transformations: transformsFor(['chatml-diff'], sourceId, p, chosen),
      });
    }
    if (formats.includes('dpo') && rejectedRaw !== undefined) {
      const rej = scrub(rejectedRaw);
      const leakHash = forgeContentHash(`${p.text}\n${chosen.text}`);
      const extraLeakHashes = [
        ...new Set([
          forgeContentHash(promptRaw),
          forgeContentHash(p.text),
          forgeContentHash(chosenRaw),
          forgeContentHash(chosen.text),
          forgeContentHash(rejectedRaw),
          forgeContentHash(rej.text),
        ]),
      ];
      candidates.push({
        format: 'dpo',
        payload: { prompt: p.text, chosen: chosen.text, rejected: rej.text },
        leakHash,
        extraLeakHashes,
        dedupKey: `dpo|${leakHash}|${forgeContentHash(rej.text)}`,
        split,
        meta: { ...meta, transformations: transformsFor(['dpo-pair'], sourceId, p, chosen, rej) },
      });
    }
  }

  // 5. GRPO verifier-backed items (never execute imported text; validate against local allowlist)
  if (formats.includes('grpo')) {
    for (const [i, item] of (input.grpoItems ?? []).entries()) {
      if (!item || typeof item !== 'object') throw invalidInput(`grpoItems[${i}] must be an object.`);
      if (typeof item.verifierId !== 'string' || !approvedVerifiers.has(item.verifierId)) {
        throw new ForgeError(
          FORGE_UNKNOWN_VERIFIER_CODE,
          `GRPO verifier '${String(item.verifierId).slice(0, 80)}' is not in the approved local verifier registry.`,
          400,
        );
      }
      const sourceIdRaw = requireString(item.sourceId, `grpoItems[${i}].sourceId`, 1024);
      const promptRaw = requireString(item.prompt, `grpoItems[${i}].prompt`, maxDocumentBytes);
      if (!Array.isArray(item.expectedAssertions)) throw invalidInput(`grpoItems[${i}].expectedAssertions must be an array.`);
      const split = optionalSplit(item.split, `grpoItems[${i}].split`) ?? deterministicSplit(`grpo:${sourceIdRaw}`);
      const expiresAt = resolveExpiry(item.expiresAt, defaultExpiry, nowMs, `grpoItems[${i}].expiresAt`);
      const sourceId = scrub(sourceIdRaw);
      const p = scrub(promptRaw);
      if (checkFrozenTrainExclusion(item, split, sourceId.text, [promptRaw, ...(item.referenceCompletion ? [item.referenceCompletion] : [])])) {
        skipped.push({ sourceId: rejectedId(sourceId.text), reason: 'frozen_eval_excluded' });
        continue;
      }
      const rawAssertions = item.expectedAssertions.map((a, k) => requireString(a, `grpoItems[${i}].expectedAssertions[${k}]`, 64 * 1024, true));
      const argsError = grpoVerifierArgsError(item.verifierId, rawAssertions);
      if (argsError) throw new ForgeError(FORGE_UNKNOWN_VERIFIER_CODE, `grpoItems[${i}]: ${argsError}.`, 400);
      const assertions = rawAssertions.map((a) => scrub(a));
      const leakHash = forgeContentHash(p.text);
      const reference =
        item.referenceCompletion !== undefined ? scrub(requireString(item.referenceCompletion, `grpoItems[${i}].referenceCompletion`, maxDocumentBytes)) : undefined;
      candidates.push({
        format: 'grpo',
        payload: {
          prompt: p.text,
          verifierId: item.verifierId,
          expectedAssertions: assertions.map((a) => a.text),
          ...(reference ? { referenceCompletion: reference.text } : {}),
        },
        leakHash,
        ...(reference ? { extraLeakHashes: [...new Set([forgeContentHash(item.referenceCompletion!), forgeContentHash(reference.text)])] } : {}),
        dedupKey: `grpo|${leakHash}|${item.verifierId}`,
        split,
        meta: {
          ...baseMeta,
          sourceId: sourceId.text,
          sourceType: 'trajectory',
          sourceRevision: typeof item.revision === 'string' ? item.revision.slice(0, 128) : 'inline',
          expiresAt,
          transformations: transformsFor(['grpo-verifier-ref'], sourceId, p, ...assertions, ...(reference ? [reference] : [])),
        },
      });
    }
  }

  // 6. Within-split dedup on normalized content.
  let deduplicatedCount = 0;
  const seen = new Set<string>();
  const deduped: Candidate[] = [];
  for (const c of candidates) {
    const key = `${c.split}|${c.dedupKey}`;
    if (seen.has(key)) {
      deduplicatedCount++;
      continue;
    }
    seen.add(key);
    deduped.push(c);
  }

  // 7. Cross-split leakage: evaluation copies win (held_out > validation > train).
  // Every field hash (including DPO `rejected`, raw and redacted) is indexed so a held-out sample
  // cannot leak into `train` or `validation` through any single field.
  const allLeakKeys = (c: Candidate): string[] => (c.extraLeakHashes ? [c.leakHash, ...c.extraLeakHashes] : [c.leakHash]);
  const leakSplits = new Map<string, Set<ForgeDatasetSplit>>();
  for (const c of deduped) {
    for (const h of allLeakKeys(c)) {
      if (!leakSplits.has(h)) leakSplits.set(h, new Set());
      leakSplits.get(h)!.add(c.split);
    }
  }
  if (leakageMode === 'throw') {
    const byS = (s: ForgeDatasetSplit): string[] => deduped.filter((c) => c.split === s).flatMap(allLeakKeys);
    assertSplitDisjoint(byS('train'), byS('held_out'));
    assertSplitDisjoint(byS('train'), byS('validation'));
    assertSplitDisjoint(byS('validation'), byS('held_out'));
  }
  const dropped: NonNullable<ForgeDatasetManifest['leakage']>['dropped'] = [];
  const finalRows: Candidate[] = [];
  for (const c of deduped) {
    let keptIn: ForgeDatasetSplit | null = null;
    for (const h of allLeakKeys(c)) {
      const splits = leakSplits.get(h)!;
      if (c.split === 'train' && splits.has('held_out')) {
        keptIn = 'held_out';
        break;
      }
      if (c.split === 'validation' && splits.has('held_out')) {
        keptIn = 'held_out';
        break;
      }
      if (c.split === 'train' && splits.has('validation')) {
        keptIn = 'validation';
      }
    }
    if (keptIn) {
      dropped.push({ sourceId: c.meta.sourceId, normalizedSha256: c.leakHash, droppedFrom: c.split, keptIn });
      continue;
    }
    finalRows.push(c);
  }
  // Invariant: train and held_out must now be disjoint on every normalized content field.
  assertSplitDisjoint(
    finalRows.filter((c) => c.split === 'train').flatMap(allLeakKeys),
    finalRows.filter((c) => c.split === 'held_out').flatMap(allLeakKeys),
  );

  // 8. Build lineage + row files (lineage order == file line order per format/split).
  const lineage: ForgeLineageRecord[] = [];
  const linesByFile = new Map<string, string[]>();
  for (const f of formats) for (const s of FORGE_DATASET_SPLITS) linesByFile.set(datasetFileName(f, s), []);
  for (const c of finalRows) {
    const line = JSON.stringify(c.payload);
    linesByFile.get(datasetFileName(c.format, c.split))!.push(line);
    lineage.push({
      rowId: `row_${lineage.length + 1}`,
      ...c.meta,
      format: c.format,
      split: c.split,
      contentSha256: sha256Hex(line),
      normalizedSha256: c.leakHash,
    });
  }

  // 9. Write (all validation is complete; nothing above touched the filesystem).
  const outputDir = resolveForgeDatasetDir(workspaceDir, datasetId, { create: true });
  const fileEntries: NonNullable<ForgeDatasetManifest['files']> = {};
  const files: Partial<Record<ForgeDatasetFormat, string>> = {};
  const splitFiles: CompiledForgeDataset['splitFiles'] = {};
  for (const f of formats) {
    const perSplit = {} as Record<ForgeDatasetSplit, string>;
    for (const s of FORGE_DATASET_SPLITS) {
      const name = datasetFileName(f, s);
      const lines = linesByFile.get(name)!;
      const content = lines.length ? `${lines.join('\n')}\n` : '';
      const p = join(outputDir, name);
      atomicWriteFile(p, content);
      fileEntries[name] = { format: f, split: s, sha256: sha256Hex(content), rows: lines.length };
      perSplit[s] = p;
    }
    files[f] = perSplit.train;
    splitFiles[f] = perSplit;
  }
  // Remove stale row files from a previous compile / legacy layout (e.g. `sft.jsonl`).
  for (const ent of readdirSync(outputDir, { withFileTypes: true })) {
    if (ent.isFile() && ent.name.endsWith('.jsonl') && !fileEntries[ent.name]) {
      rmSync(join(outputDir, ent.name), { force: true });
    }
  }

  const manifestBody: Omit<ForgeDatasetManifest, 'manifestDigest'> = {
    schemaVersion: FORGE_DATASET_SCHEMA_VERSION,
    datasetId,
    workspaceDir,
    createdAt: new Date(nowMs).toISOString(),
    origin,
    formats,
    rowCounts: { sft: 0, dpo: 0, grpo: 0 },
    splitCounts: { train: 0, validation: 0, held_out: 0 },
    redactedCategories: [...redactedCategories].sort(),
    deduplicatedCount,
    leakage: { mode: leakageMode, droppedCount: dropped.length, dropped },
    files: fileEntries,
    skipped,
    filterCounts: {
      ...filterCounts,
      ignored_or_denied_files: skipped.filter((s) => s.reason !== 'frozen_eval_excluded').length,
      within_split_duplicates: deduplicatedCount,
      cross_split_near_duplicates: dropped.length,
      accepted_train_rows: finalRows.filter((c) => c.split === 'train').length,
      accepted_eval_rows: finalRows.filter((c) => c.split !== 'train').length,
    },
    rejectedPreview: [...rejectedSamples.entries()].map(([reason, sampleSourceIds]) => ({
      reason,
      count: filterCounts[reason] ?? 0,
      sampleSourceIds,
    })),
    ...(grantId ? { grantId } : {}),
    policyRevision,
    withdrawals: [],
    lineage,
  };
  recountManifest(manifestBody as ForgeDatasetManifest);
  const manifest: ForgeDatasetManifest = {
    ...manifestBody,
    manifestDigest: computeDatasetManifestDigest(manifestBody),
  };
  const manifestPath = join(outputDir, FORGE_MANIFEST_FILENAME);
  atomicWriteFile(manifestPath, JSON.stringify(manifest, null, 2));

  return { datasetId, outputDir, manifestPath, files, splitFiles, manifest };
}
