// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Air-Gapped Enterprise Bundle CLI (`agent-os airgap bundle|verify` — Phase 20 / AO-20D).
 *
 * Packages offline local-LLM configs (Ollama / Unsloth / LM Studio), Open Protocol v1.0
 * JSON Schemas, signed Marketplace packs, and CycloneDX 1.5 SBOMs into a single SHA-256
 * manifest-verified offline bundle for zero-egress networks.
 *
 * Fail-closed security invariant:
 *   - Rejects `.env`, `*.vault.json`, `*.ccd-wallet`, `*.agent-os-recovery.json`,
 *     PEM private keys, and cloud API tokens before bundling (`SECRET_MATERIAL_FORBIDDEN`).
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalDecisionJson } from '@agent-os-protocol/protocol-core';

export const AIRGAP_BUNDLE_SCHEMA = 'agent-os-airgap-bundle/v1' as const;
export const SECRET_MATERIAL_FORBIDDEN_CODE = 'SECRET_MATERIAL_FORBIDDEN' as const;

export class AirgapSecretError extends Error {
  readonly code = SECRET_MATERIAL_FORBIDDEN_CODE;

  constructor(message: string) {
    super(message);
    this.name = 'AirgapSecretError';
  }
}

const FORBIDDEN_FILE_PATTERNS: RegExp[] = [
  /(?:^|[\\/])\.env(?:\.[^\\/\s]+)?$/i,
  /\.vault\.json$/i,
  /\.ccd-wallet$/i,
  /\.agent-os-recovery\.json$/i,
  /(?:^|[\\/])\.vault-device-key$/i,
  /\.(pem|key|p12|pfx)$/i,
];

const FORBIDDEN_CONTENT_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
  /\b(?:OPENAI|ANTHROPIC|GEMINI|AWS|GITHUB)_[A-Z0-9_]*(?:KEY|SECRET|TOKEN)\s*=\s*\S+/i,
];

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function assertNoSecretMaterial(filePath: string, content: string): void {
  for (const pat of FORBIDDEN_FILE_PATTERNS) {
    if (pat.test(filePath)) {
      throw new AirgapSecretError(`Forbidden secret/vault file blocked from air-gap bundle: ${basename(filePath)}`);
    }
  }
  for (const pat of FORBIDDEN_CONTENT_PATTERNS) {
    if (pat.test(content)) {
      throw new AirgapSecretError(`Secret token or private key detected in air-gap input: ${basename(filePath)}`);
    }
  }
}

export interface AirgapBundleFileEntry {
  path: string;
  sha256: string;
  bytes: number;
  category: 'local-llm-config' | 'spec-schema' | 'marketplace-pack' | 'sbom' | 'custom';
}

export interface AirgapBundleManifest {
  schema: typeof AIRGAP_BUNDLE_SCHEMA;
  createdAt: string;
  egressMode: 'zero-egress';
  files: AirgapBundleFileEntry[];
  bundleSha256: string;
}

export interface CreateAirgapBundleOptions {
  outDir: string;
  specSchemasDir?: string;
  sbomPath?: string;
  includeFiles?: Array<{ srcPath: string; category?: AirgapBundleFileEntry['category'] }>;
  createdAt?: string;
}

const DEFAULT_LOCAL_LLM_CONFIG = {
  schema: 'agent-os-airgap-local-llm-presets/v1',
  egressMode: 'zero-egress',
  cloudProvidersDisabled: true,
  presets: [
    { id: 'ollama-loopback', baseUrl: 'http://127.0.0.1:11434/v1', runtime: 'api', auth: 'none' },
    { id: 'unsloth-desktop-loopback', baseUrl: 'http://127.0.0.1:8888/v1', runtime: 'api', auth: 'local-bearer' },
    { id: 'lm-studio-loopback', baseUrl: 'http://127.0.0.1:1234/v1', runtime: 'api', auth: 'none' },
  ],
};

export function createAirgapBundle(options: CreateAirgapBundleOptions): {
  outDir: string;
  manifestPath: string;
  manifest: AirgapBundleManifest;
} {
  const absOut = resolve(options.outDir);
  const filesDir = join(absOut, 'files');
  mkdirSync(filesDir, { recursive: true });

  const entries: AirgapBundleFileEntry[] = [];

  // 1. Write deterministic zero-egress local LLM config
  const llmRel = 'files/local-llm-presets.json';
  const llmAbs = join(absOut, llmRel);
  const llmContent = `${JSON.stringify(DEFAULT_LOCAL_LLM_CONFIG, null, 2)}\n`;
  writeFileSync(llmAbs, llmContent, 'utf8');
  entries.push({
    path: llmRel,
    sha256: sha256File(llmAbs),
    bytes: statSync(llmAbs).size,
    category: 'local-llm-config',
  });

  // 2. Copy Open Protocol v1.0 JSON Schemas if provided (or default repo `spec/v1/schemas`)
  const schemasDir = options.specSchemasDir
    ? resolve(options.specSchemasDir)
    : resolve(process.cwd(), 'spec', 'v1', 'schemas');
  if (existsSync(schemasDir)) {
    const destSchemasDir = join(filesDir, 'schemas');
    mkdirSync(destSchemasDir, { recursive: true });
    for (const file of readdirSync(schemasDir).filter((f) => f.endsWith('.schema.json')).sort()) {
      const src = join(schemasDir, file);
      const text = readFileSync(src, 'utf8');
      assertNoSecretMaterial(src, text);
      const dst = join(destSchemasDir, file);
      copyFileSync(src, dst);
      const rel = relative(absOut, dst).replace(/\\/g, '/');
      entries.push({
        path: rel,
        sha256: sha256File(dst),
        bytes: statSync(dst).size,
        category: 'spec-schema',
      });
    }
  }

  // 3. Copy CycloneDX 1.5 SBOM if provided
  if (options.sbomPath) {
    const absSbom = resolve(options.sbomPath);
    const sbomText = readFileSync(absSbom, 'utf8');
    assertNoSecretMaterial(absSbom, sbomText);
    const dst = join(filesDir, basename(absSbom));
    copyFileSync(absSbom, dst);
    const rel = relative(absOut, dst).replace(/\\/g, '/');
    entries.push({
      path: rel,
      sha256: sha256File(dst),
      bytes: statSync(dst).size,
      category: 'sbom',
    });
  }

  // 4. Copy any caller-supplied signed marketplace packs or custom files (secret-scanned fail-closed)
  for (const item of options.includeFiles ?? []) {
    const absSrc = resolve(item.srcPath);
    const content = readFileSync(absSrc, 'utf8');
    assertNoSecretMaterial(absSrc, content);
    const dst = join(filesDir, basename(absSrc));
    copyFileSync(absSrc, dst);
    const rel = relative(absOut, dst).replace(/\\/g, '/');
    entries.push({
      path: rel,
      sha256: sha256File(dst),
      bytes: statSync(dst).size,
      category: item.category ?? 'custom',
    });
  }

  const sortedEntries = entries.sort((a, b) => a.path.localeCompare(b.path));
  const body = {
    schema: AIRGAP_BUNDLE_SCHEMA,
    createdAt: options.createdAt ?? new Date().toISOString(),
    egressMode: 'zero-egress' as const,
    files: sortedEntries,
  };
  const bundleSha256 = createHash('sha256')
    .update(`agent-os-airgap-v1:${canonicalDecisionJson(body)}`, 'utf8')
    .digest('hex');

  const manifest: AirgapBundleManifest = { ...body, bundleSha256 };
  const manifestPath = join(absOut, 'airgap-manifest.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return { outDir: absOut, manifestPath, manifest };
}

export interface VerifyAirgapBundleResult {
  valid: boolean;
  code: string;
  checkedFiles: number;
  errors: string[];
  manifest?: AirgapBundleManifest;
}

export function verifyAirgapBundle(bundleDirOrManifestPath: string): VerifyAirgapBundleResult {
  const absInput = resolve(bundleDirOrManifestPath);
  const manifestPath =
    existsSync(absInput) && statSync(absInput).isDirectory()
      ? join(absInput, 'airgap-manifest.json')
      : absInput;
  const bundleRoot = resolve(manifestPath, '..');

  if (!existsSync(manifestPath)) {
    return {
      valid: false,
      code: 'AIRGAP_MANIFEST_MISSING',
      checkedFiles: 0,
      errors: [`Manifest not found: ${manifestPath}`],
    };
  }

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as AirgapBundleManifest;
  const errors: string[] = [];

  if (manifest.schema !== AIRGAP_BUNDLE_SCHEMA) {
    errors.push(`Invalid schema: ${String(manifest.schema)}`);
  }

  const { bundleSha256, ...rest } = manifest;
  const expectedBundleSha = createHash('sha256')
    .update(`agent-os-airgap-v1:${canonicalDecisionJson(rest)}`, 'utf8')
    .digest('hex');
  if (bundleSha256 !== expectedBundleSha) {
    errors.push('AIRGAP_MANIFEST_SHA256_MISMATCH');
  }

  let checkedFiles = 0;
  for (const entry of manifest.files ?? []) {
    const absFile = resolve(bundleRoot, entry.path);
    if (!absFile.startsWith(bundleRoot) || !existsSync(absFile)) {
      errors.push(`AIRGAP_FILE_MISSING: ${entry.path}`);
      continue;
    }
    const content = readFileSync(absFile, 'utf8');
    try {
      assertNoSecretMaterial(absFile, content);
    } catch (err) {
      errors.push(`${SECRET_MATERIAL_FORBIDDEN_CODE}: ${(err as Error).message}`);
    }
    const actualSha = sha256File(absFile);
    if (actualSha !== entry.sha256) {
      errors.push(`AIRGAP_DIGEST_MISMATCH: ${entry.path}`);
    }
    checkedFiles += 1;
  }

  return {
    valid: errors.length === 0,
    code: errors.length === 0 ? 'AIRGAP_BUNDLE_VERIFIED' : errors[0].split(':')[0],
    checkedFiles,
    errors,
    manifest,
  };
}

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

const isMain = Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  const [subcmd, ...rest] = process.argv.slice(2);
  const asJson = rest.includes('--json');

  if (subcmd === 'bundle') {
    const outDir = argValue(rest, '--out');
    if (!outDir) {
      console.error('Usage: agent-os airgap bundle --out <dir> [--sbom <file>] [--include <file>] [--json]');
      process.exit(1);
    }
    const sbomPath = argValue(rest, '--sbom');
    const includeFiles: Array<{ srcPath: string }> = [];
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--include' && rest[i + 1]) {
        includeFiles.push({ srcPath: rest[i + 1] });
      }
    }
    try {
      const created = createAirgapBundle({ outDir, sbomPath, includeFiles });
      if (asJson) console.log(JSON.stringify(created, null, 2));
      else console.log(`CREATED air-gap bundle (${created.manifest.files.length} files, sha256=${created.manifest.bundleSha256}) at ${created.outDir}`);
      process.exit(0);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (asJson) console.log(JSON.stringify({ ok: false, code: (err as any).code || 'ERROR', error: msg }, null, 2));
      else console.error(`AIRGAP BUNDLE BLOCKED: ${msg}`);
      process.exit(1);
    }
  } else if (subcmd === 'verify') {
    const target = rest.find((a) => !a.startsWith('--'));
    if (!target) {
      console.error('Usage: agent-os airgap verify <dir|airgap-manifest.json> [--json]');
      process.exit(1);
    }
    const res = verifyAirgapBundle(target);
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else if (res.valid) console.log(`PASS: air-gap bundle verified (${res.checkedFiles} files, sha256=${res.manifest?.bundleSha256})`);
    else console.error(`FAIL (${res.code}): ${res.errors.join('; ')}`);
    process.exit(res.valid ? 0 : 1);
  } else {
    console.error('Usage: agent-os airgap <bundle|verify> [options]');
    process.exit(1);
  }
}
