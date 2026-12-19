// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Pure-Node Multi-Source & Repo-to-Unsloth Dataset Compiler
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * Converts source repositories, git diffs, docs/HTML/PDF text, KB entries, diaries,
 * and approved skill patches into Unsloth-ready SFT (ChatML JSONL), DPO (chosen/rejected),
 * and GRPO (prompt + approved local verifier ID) datasets stored strictly under
 * `<workspaceDir>/.agent-os/forge/datasets/<datasetId>/` (gitignored by default).
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { redactSensitiveText } from '@agent-os-protocol/protocol-core';
import {
  ForgeError,
  assertSplitDisjoint,
  computeManifestDigest,
  type ForgeDatasetManifest,
  type ForgeDatasetSplit,
  type ForgeLineageRecord,
  type ForgePermissionPurpose,
} from './permissions-and-lineage.js';

export const FORGE_PATH_TRAVERSAL_CODE = 'FORGE_PATH_TRAVERSAL_BLOCKED' as const;
export const FORGE_UNKNOWN_VERIFIER_CODE = 'FORGE_UNKNOWN_VERIFIER_REJECTED' as const;

export const APPROVED_GRPO_VERIFIERS = new Set<string>([
  'unit-test-exit-zero',
  'typecheck-strict-zero',
  'lint-check-zero',
  'schema-json-valid',
  'invariant-property-pass',
  'tool-call-qual-20',
]);

export type ForgeDatasetFormat = 'sft' | 'dpo' | 'grpo';

export interface ForgeSourceDocument {
  sourceId: string;
  sourceType: 'doc' | 'kb' | 'diary' | 'skill-patch';
  title: string;
  content: string;
  revision?: string;
  split?: ForgeDatasetSplit;
}

export interface ForgeDiffPair {
  sourceId: string;
  prompt: string;
  chosen: string;
  rejected?: string;
  revision?: string;
  split?: ForgeDatasetSplit;
}

export interface ForgeGrpoItem {
  sourceId: string;
  prompt: string;
  verifierId: string;
  expectedAssertions: readonly string[];
  revision?: string;
  split?: ForgeDatasetSplit;
}

export interface CompileForgeDatasetInput {
  workspaceDir: string;
  datasetId?: string;
  formats: readonly ForgeDatasetFormat[];
  includeRepoFiles?: boolean;
  repoMaxFiles?: number;
  maxFileBytes?: number;
  documents?: readonly ForgeSourceDocument[];
  diffPairs?: readonly ForgeDiffPair[];
  grpoItems?: readonly ForgeGrpoItem[];
  systemPrompt?: string;
  policyRevision?: string;
  permittedUses?: readonly ForgePermissionPurpose[];
  approvedVerifiers?: ReadonlySet<string> | readonly string[];
  redactSecrets?: boolean;
}

export interface CompiledForgeDataset {
  datasetId: string;
  outputDir: string;
  manifestPath: string;
  files: Partial<Record<ForgeDatasetFormat, string>>;
  manifest: ForgeDatasetManifest;
}

const BUILTIN_IGNORE_SEGMENTS = new Set([
  '.git',
  'node_modules',
  'dist',
  'target',
  '.agent-os',
  'coverage',
  '.next',
]);

const BUILTIN_IGNORE_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.woff', '.woff2', '.png', '.jpg', '.jpeg', '.exe', '.dll', '.node']);

const ALLOWED_TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go', '.md', '.txt', '.json', '.yaml', '.yml', '.toml', '.html', '.css',
]);

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function loadForgeIgnorePatterns(workspaceDir: string): string[] {
  const ignoreFile = join(workspaceDir, '.agent-os-forgeignore');
  if (!existsSync(ignoreFile)) return [];
  return readFileSync(ignoreFile, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

function isIgnored(relPosix: string, patterns: readonly string[]): boolean {
  const parts = relPosix.split('/');
  if (parts.some((p) => BUILTIN_IGNORE_SEGMENTS.has(p))) return true;
  const base = basename(relPosix);
  if (base === '.env' || base.startsWith('.env.')) return true;
  const ext = extname(base).toLowerCase();
  if (BUILTIN_IGNORE_EXTENSIONS.has(ext)) return true;

  for (const pat of patterns) {
    const clean = pat.replace(/\\/g, '/').replace(/\/+$/, '');
    if (clean.endsWith('/')) {
      if (relPosix.startsWith(clean)) return true;
    } else if (clean.startsWith('*.')) {
      if (relPosix.endsWith(clean.slice(1))) return true;
    } else if (relPosix === clean || relPosix.startsWith(`${clean}/`) || base === clean) {
      return true;
    }
  }
  return false;
}

function ensureInsideWorkspace(rootReal: string, candidatePath: string): void {
  const resolvedReal = realpathSync(candidatePath);
  const rel = relative(rootReal, resolvedReal);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new ForgeError(
      FORGE_PATH_TRAVERSAL_CODE,
      `Refused path escaping workspace root: ${candidatePath}`,
      403,
    );
  }
}

function collectRepoFiles(workspaceDir: string, maxFiles: number, maxBytes: number): Array<{ relPath: string; content: string }> {
  const rootReal = realpathSync(workspaceDir);
  const ignorePatterns = loadForgeIgnorePatterns(workspaceDir);
  const out: Array<{ relPath: string; content: string }> = [];

  const walk = (dir: string): void => {
    if (out.length >= maxFiles) return;
    const entries = readdirSync(dir).sort((a, b) => a.localeCompare(b));
    for (const name of entries) {
      if (out.length >= maxFiles) return;
      const fullPath = join(dir, name);
      const relPosix = relative(workspaceDir, fullPath).replace(/\\/g, '/');
      if (isIgnored(relPosix, ignorePatterns)) continue;

      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        // Refuse symlinks pointing outside workspace; skip internal symlinks for determinism.
        try {
          ensureInsideWorkspace(rootReal, fullPath);
        } catch (err) {
          throw err;
        }
        continue;
      }

      if (stat.isDirectory()) {
        walk(fullPath);
        continue;
      }

      if (!stat.isFile()) continue;
      if (!ALLOWED_TEXT_EXTENSIONS.has(extname(name).toLowerCase())) continue;
      if (stat.size === 0 || stat.size > maxBytes) continue;

      ensureInsideWorkspace(rootReal, fullPath);
      const content = readFileSync(fullPath, 'utf8');
      out.push({ relPath: relPosix, content });
    }
  };

  walk(workspaceDir);
  return out;
}

function deterministicSplit(hashHex: string): ForgeDatasetSplit {
  const bucket = parseInt(hashHex.slice(0, 2), 16) % 20;
  if (bucket === 0) return 'held_out';
  if (bucket === 1) return 'validation';
  return 'train';
}

function scrub(text: string, enabled: boolean, categoriesOut: Set<string>): { text: string; transformed: string[] } {
  if (!enabled) return { text, transformed: [] };
  const res = redactSensitiveText(text);
  for (const c of res.categories) categoriesOut.add(c);
  return { text: res.text, transformed: res.redacted ? ['redact-secrets'] : [] };
}

/**
 * Compiles repository files, diffs, docs/KB/diaries/skill patches, and GRPO items into
 * Unsloth-ready JSONL files inside `<workspaceDir>/.agent-os/forge/datasets/<datasetId>/`.
 */
export function compileForgeDataset(input: CompileForgeDatasetInput): CompiledForgeDataset {
  const workspaceDir = resolve(input.workspaceDir);
  const datasetId = input.datasetId ?? `ds_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const formats = [...new Set(input.formats)];
  const systemPrompt =
    input.systemPrompt ??
    'You are a grounded local engineering assistant trained inside Agent OS Protocol.';
  const policyRevision = input.policyRevision ?? 'forge-policy/v1';
  const permittedUses: readonly ForgePermissionPurpose[] = input.permittedUses ?? ['local-training'];
  const doRedact = input.redactSecrets !== false;

  const approvedVerifiers = input.approvedVerifiers
    ? new Set(input.approvedVerifiers)
    : APPROVED_GRPO_VERIFIERS;

  const forgeRoot = join(workspaceDir, '.agent-os', 'forge');
  const outputDir = join(forgeRoot, 'datasets', datasetId);
  mkdirSync(outputDir, { recursive: true });
  const gitignorePath = join(forgeRoot, '.gitignore');
  if (!existsSync(gitignorePath)) {
    writeFileSync(gitignorePath, '*\n!.gitignore\n', 'utf8');
  }

  const sftLines: string[] = [];
  const dpoLines: string[] = [];
  const grpoLines: string[] = [];
  const lineage: ForgeLineageRecord[] = [];
  const redactedCategories = new Set<string>();
  const seenHashes = new Set<string>();
  const trainHashes: string[] = [];
  const heldOutHashes: string[] = [];
  const splitCounts = { train: 0, validation: 0, held_out: 0 };
  let deduplicatedCount = 0;

  const recordRow = (
    fmt: ForgeDatasetFormat,
    payload: unknown,
    meta: Omit<ForgeLineageRecord, 'rowId' | 'contentSha256'>,
    forcedSplit?: ForgeDatasetSplit,
  ): void => {
    const canonical = JSON.stringify(payload);
    const contentSha256 = sha256(canonical);
    if (seenHashes.has(contentSha256)) {
      deduplicatedCount++;
      return;
    }
    seenHashes.add(contentSha256);

    const split = forcedSplit ?? meta.split ?? deterministicSplit(contentSha256);
    if (split === 'train') trainHashes.push(contentSha256);
    if (split === 'held_out') heldOutHashes.push(contentSha256);
    splitCounts[split]++;

    lineage.push({
      rowId: `row_${lineage.length + 1}`,
      ...meta,
      split,
      contentSha256,
    });

    if (fmt === 'sft') sftLines.push(canonical);
    if (fmt === 'dpo') dpoLines.push(canonical);
    if (fmt === 'grpo') grpoLines.push(canonical);
  };

  // 1. Repository files -> SFT ChatML
  if (input.includeRepoFiles && formats.includes('sft')) {
    const repoFiles = collectRepoFiles(
      workspaceDir,
      input.repoMaxFiles ?? 250,
      input.maxFileBytes ?? 64 * 1024,
    );
    for (const file of repoFiles) {
      const cleaned = scrub(file.content, doRedact, redactedCategories);
      const row = {
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `Explain and summarize the purpose of \`${file.relPath}\` in this repository.` },
          { role: 'assistant', content: cleaned.text },
        ],
      };
      recordRow('sft', row, {
        sourceId: file.relPath,
        sourceType: 'repo-file',
        sourceRevision: 'working-tree',
        workspaceDir,
        permittedUses,
        policyRevision,
        split: deterministicSplit(sha256(file.relPath)),
        transformations: ['chatml-format', ...cleaned.transformed],
      });
    }
  }

  // 2. Multi-source docs / KB / diaries / skill patches -> SFT ChatML
  if (formats.includes('sft')) {
    for (const doc of input.documents ?? []) {
      const cleanedTitle = scrub(doc.title, doRedact, redactedCategories);
      const cleanedBody = scrub(doc.content, doRedact, redactedCategories);
      const row = {
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `Reference: ${cleanedTitle.text}` },
          { role: 'assistant', content: cleanedBody.text },
        ],
      };
      recordRow(
        'sft',
        row,
        {
          sourceId: doc.sourceId,
          sourceType: doc.sourceType,
          sourceRevision: doc.revision ?? 'inline',
          workspaceDir,
          permittedUses,
          policyRevision,
          split: doc.split ?? deterministicSplit(sha256(doc.sourceId)),
          transformations: ['chatml-format', ...cleanedBody.transformed],
        },
        doc.split,
      );
    }
  }

  // 3. Git diffs / fix pairs -> SFT and/or DPO
  for (const pair of input.diffPairs ?? []) {
    const p = scrub(pair.prompt, doRedact, redactedCategories);
    const chosen = scrub(pair.chosen, doRedact, redactedCategories);
    if (formats.includes('sft')) {
      recordRow(
        'sft',
        {
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: p.text },
            { role: 'assistant', content: chosen.text },
          ],
        },
        {
          sourceId: pair.sourceId,
          sourceType: 'git-diff',
          sourceRevision: pair.revision ?? 'inline',
          workspaceDir,
          permittedUses,
          policyRevision,
          split: pair.split ?? deterministicSplit(sha256(pair.sourceId)),
          transformations: ['chatml-diff', ...p.transformed, ...chosen.transformed],
        },
        pair.split,
      );
    }
    if (formats.includes('dpo') && pair.rejected !== undefined) {
      const rej = scrub(pair.rejected, doRedact, redactedCategories);
      recordRow(
        'dpo',
        {
          prompt: p.text,
          chosen: chosen.text,
          rejected: rej.text,
        },
        {
          sourceId: pair.sourceId,
          sourceType: 'git-diff',
          sourceRevision: pair.revision ?? 'inline',
          workspaceDir,
          permittedUses,
          policyRevision,
          split: pair.split ?? deterministicSplit(sha256(pair.sourceId)),
          transformations: ['dpo-pair', ...p.transformed, ...chosen.transformed, ...rej.transformed],
        },
        pair.split,
      );
    }
  }

  // 4. GRPO verifier-backed items (never execute imported text; validate against local allowlist)
  if (formats.includes('grpo')) {
    for (const item of input.grpoItems ?? []) {
      if (!approvedVerifiers.has(item.verifierId)) {
        throw new ForgeError(
          FORGE_UNKNOWN_VERIFIER_CODE,
          `GRPO verifier '${item.verifierId}' is not in the approved local verifier registry.`,
          400,
        );
      }
      const p = scrub(item.prompt, doRedact, redactedCategories);
      const assertions = item.expectedAssertions.map((a) => scrub(a, doRedact, redactedCategories).text);
      recordRow(
        'grpo',
        {
          prompt: p.text,
          verifierId: item.verifierId,
          expectedAssertions: assertions,
        },
        {
          sourceId: item.sourceId,
          sourceType: 'trajectory',
          sourceRevision: item.revision ?? 'inline',
          workspaceDir,
          permittedUses,
          policyRevision,
          split: item.split ?? deterministicSplit(sha256(item.sourceId)),
          transformations: ['grpo-verifier-ref', ...p.transformed],
        },
        item.split,
      );
    }
  }

  assertSplitDisjoint(trainHashes, heldOutHashes);

  const files: Partial<Record<ForgeDatasetFormat, string>> = {};
  if (formats.includes('sft')) {
    const p = join(outputDir, 'sft.jsonl');
    writeFileSync(p, sftLines.join('\n') + (sftLines.length ? '\n' : ''), 'utf8');
    files.sft = p;
  }
  if (formats.includes('dpo')) {
    const p = join(outputDir, 'dpo.jsonl');
    writeFileSync(p, dpoLines.join('\n') + (dpoLines.length ? '\n' : ''), 'utf8');
    files.dpo = p;
  }
  if (formats.includes('grpo')) {
    const p = join(outputDir, 'grpo.jsonl');
    writeFileSync(p, grpoLines.join('\n') + (grpoLines.length ? '\n' : ''), 'utf8');
    files.grpo = p;
  }

  const manifestBody: Omit<ForgeDatasetManifest, 'manifestDigest'> = {
    schemaVersion: '1.0',
    datasetId,
    workspaceDir,
    createdAt: new Date().toISOString(),
    formats,
    rowCounts: {
      sft: sftLines.length,
      dpo: dpoLines.length,
      grpo: grpoLines.length,
    },
    splitCounts,
    redactedCategories: [...redactedCategories].sort(),
    deduplicatedCount,
    lineage,
  };
  const manifest: ForgeDatasetManifest = {
    ...manifestBody,
    manifestDigest: computeManifestDigest(manifestBody),
  };

  const manifestPath = join(outputDir, 'lineage-manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  return { datasetId, outputDir, manifestPath, files, manifest };
}
