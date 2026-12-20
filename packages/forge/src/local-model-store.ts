// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Model Store (`@agent-os/forge` — Sprint 37.6.0 / AO-37F).
 *
 * Manages imported and explicitly consented curated model artifacts under
 * `<forge stateDir>/models/` with:
 *  - Magic-byte format detection (`gguf`, `safetensors`, `mlx`)
 *  - Idempotent SHA-256 verification and atomic staging/install
 *  - Free disk space checks (`LOCAL_MODEL_DISK_INSUFFICIENT`)
 *  - Explicit download consent, license acceptance, checksum pinning, HTTPS-only,
 *    `redirect: 'error'`, and offline fail-closed refusal (`FORGE_OFFLINE_NETWORK_DISABLED`).
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  detectModelArtifactFormat,
  LOCAL_MODEL_DISK_INSUFFICIENT_CODE,
  type ModelArtifactFormat,
} from '@agent-os/providers';
import { ForgeError } from './permissions-and-lineage.js';

export const FORGE_UNSUPPORTED_MODEL_FORMAT_CODE = 'FORGE_UNSUPPORTED_MODEL_FORMAT' as const;
export const FORGE_OFFLINE_NETWORK_DISABLED_CODE = 'FORGE_OFFLINE_NETWORK_DISABLED' as const;
export const FORGE_DOWNLOAD_CONSENT_REQUIRED_CODE = 'FORGE_DOWNLOAD_CONSENT_REQUIRED' as const;
export const FORGE_DOWNLOAD_CHECKSUM_MISMATCH_CODE = 'FORGE_DOWNLOAD_CHECKSUM_MISMATCH' as const;
export const FORGE_MODEL_CATALOG_NOT_FOUND_CODE = 'FORGE_MODEL_CATALOG_NOT_FOUND' as const;

export interface CuratedLocalModelEntry {
  catalogId: string;
  displayName: string;
  modelFamily: string;
  source: string;
  license: string;
  sizeBytes: number;
  expectedSha256: string;
  format: Exclude<ModelArtifactFormat, 'unknown'>;
  paramsBillions: number;
  tokenizerRef: string;
  chatTemplateRef: string;
  downloadUrl: string;
}

export interface LocalModelRecord {
  modelId: string;
  source: 'local-import' | 'curated-download';
  catalogId?: string;
  license?: string;
  format: Exclude<ModelArtifactFormat, 'unknown'>;
  sizeBytes: number;
  sha256: string;
  modelPath: string;
  tokenizerRef?: string;
  chatTemplateRef?: string;
  importedAt: string;
}

export interface LocalModelIndex {
  schemaVersion: 1;
  models: LocalModelRecord[];
}

export const DEFAULT_CURATED_LOCAL_MODELS: readonly CuratedLocalModelEntry[] = [
  {
    catalogId: 'qwen2.5-coder-3b-instruct-q4_k_m',
    displayName: 'Qwen2.5-Coder 3B Instruct (Q4_K_M GGUF)',
    modelFamily: 'qwen2.5-coder',
    source: 'HuggingFace (Qwen / Apache-2.0)',
    license: 'Apache-2.0',
    sizeBytes: 2_100_000_000,
    expectedSha256: '0000000000000000000000000000000000000000000000000000000000000000',
    format: 'gguf',
    paramsBillions: 3.1,
    tokenizerRef: 'qwen2.5-coder-3b-instruct',
    chatTemplateRef: 'qwen-xml-tools-v1',
    downloadUrl: 'https://huggingface.co/Qwen/Qwen2.5-Coder-3B-Instruct-GGUF/resolve/main/qwen2.5-coder-3b-instruct-q4_k_m.gguf',
  },
  {
    catalogId: 'qwen2.5-coder-7b-instruct-q4_k_m',
    displayName: 'Qwen2.5-Coder 7B Instruct (Q4_K_M GGUF)',
    modelFamily: 'qwen2.5-coder',
    source: 'HuggingFace (Qwen / Apache-2.0)',
    license: 'Apache-2.0',
    sizeBytes: 4_700_000_000,
    expectedSha256: '0000000000000000000000000000000000000000000000000000000000000000',
    format: 'gguf',
    paramsBillions: 7.6,
    tokenizerRef: 'qwen2.5-coder-7b-instruct',
    chatTemplateRef: 'qwen-xml-tools-v1',
    downloadUrl: 'https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct-GGUF/resolve/main/qwen2.5-coder-7b-instruct-q4_k_m.gguf',
  },
];

function sanitizeModelId(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 96);
  return cleaned || `model-${randomUUID().slice(0, 8)}`;
}

function sha256FileOrDir(targetPath: string): string {
  const st = lstatSync(targetPath);
  if (st.isFile()) {
    return createHash('sha256').update(readFileSync(targetPath)).digest('hex');
  }
  const h = createHash('sha256');
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const full = join(dir, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(full, rel);
      else if (e.isFile()) {
        h.update(`file:${rel}\n`);
        h.update(readFileSync(full));
        h.update('\n');
      }
    }
  };
  walk(targetPath, '');
  return h.digest('hex');
}

function assertSafeLocalSource(sourcePath: string): string {
  if (typeof sourcePath !== 'string' || !sourcePath.trim() || sourcePath.includes('\0')) {
    throw new ForgeError('FORGE_INVALID_REQUEST', 'Model sourcePath must be a non-empty valid path.', 400);
  }
  const resolved = resolve(sourcePath);
  if (!existsSync(resolved)) {
    throw new ForgeError('FORGE_MODEL_SOURCE_NOT_FOUND', `Model source path does not exist: ${resolved}`, 404);
  }
  const lst = lstatSync(resolved);
  if (lst.isSymbolicLink()) {
    const real = realpathSync(resolved);
    const parent = resolve(resolved, '..');
    const rel = relative(parent, real);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'Model source symlink escapes its parent directory.', 400);
    }
    return real;
  }
  return resolved;
}

function checkFreeDisk(targetDir: string, requiredBytes: number, overrideFreeDiskBytes?: number): void {
  if (typeof overrideFreeDiskBytes === 'number' && Number.isFinite(overrideFreeDiskBytes)) {
    if (requiredBytes > overrideFreeDiskBytes) {
      throw new ForgeError(
        LOCAL_MODEL_DISK_INSUFFICIENT_CODE,
        `Need ${requiredBytes} bytes free disk space, only ${overrideFreeDiskBytes} bytes available.`,
        400,
      );
    }
    return;
  }
  try {
    mkdirSync(targetDir, { recursive: true });
    const sf = statfsSync(targetDir);
    const freeBytes = Number(sf.bavail) * Number(sf.bsize);
    if (Number.isFinite(freeBytes) && requiredBytes > freeBytes) {
      throw new ForgeError(
        LOCAL_MODEL_DISK_INSUFFICIENT_CODE,
        `Need ${Math.ceil(requiredBytes / (1024 * 1024))} MB free disk space, only ${Math.floor(freeBytes / (1024 * 1024))} MB available.`,
        400,
      );
    }
  } catch (err) {
    if (err instanceof ForgeError) throw err;
    // Ignore statfs unavailability on restricted virtual filesystems
  }
}

export class LocalModelStore {
  public readonly modelsDir: string;
  private readonly indexPath: string;
  private readonly catalog: readonly CuratedLocalModelEntry[];

  constructor(modelsDir: string, curatedCatalog: readonly CuratedLocalModelEntry[] = DEFAULT_CURATED_LOCAL_MODELS) {
    this.modelsDir = resolve(modelsDir);
    this.indexPath = join(this.modelsDir, 'models-index.json');
    this.catalog = curatedCatalog;
  }

  private readIndex(): LocalModelIndex {
    if (!existsSync(this.indexPath)) return { schemaVersion: 1, models: [] };
    const parsed = JSON.parse(readFileSync(this.indexPath, 'utf8')) as LocalModelIndex;
    return {
      schemaVersion: 1,
      models: Array.isArray(parsed?.models) ? parsed.models : [],
    };
  }

  private writeIndex(index: LocalModelIndex): void {
    mkdirSync(this.modelsDir, { recursive: true });
    const tmp = `${this.indexPath}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(index, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.indexPath);
  }

  listModels(): { localModels: LocalModelRecord[]; curatedCatalog: readonly CuratedLocalModelEntry[] } {
    return {
      localModels: this.readIndex().models,
      curatedCatalog: this.catalog,
    };
  }

  importLocalModel(input: {
    sourcePath: string;
    modelId?: string;
    tokenizerRef?: string;
    chatTemplateRef?: string;
    freeDiskBytesOverride?: number;
  }): { model: LocalModelRecord; alreadyImported: boolean } {
    const safeSource = assertSafeLocalSource(input.sourcePath);
    const detected = detectModelArtifactFormat(safeSource);
    if (detected.format === 'unknown') {
      throw new ForgeError(
        FORGE_UNSUPPORTED_MODEL_FORMAT_CODE,
        `Unsupported model format: ${detected.reason ?? 'unknown'}`,
        400,
      );
    }
    const sha256 = sha256FileOrDir(safeSource);
    const index = this.readIndex();
    const existing = index.models.find((m) => m.sha256 === sha256);
    if (existing) {
      return { model: existing, alreadyImported: true };
    }

    checkFreeDisk(this.modelsDir, detected.sizeBytes, input.freeDiskBytesOverride);

    mkdirSync(this.modelsDir, { recursive: true });
    const baseName = sanitizeModelId(input.modelId || basename(safeSource));
    const destPath = resolve(this.modelsDir, baseName);
    if (!destPath.startsWith(this.modelsDir + sep)) {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'Computed model destination escapes model store.', 400);
    }
    const tmpPath = `${destPath}.${randomUUID()}.tmp`;
    try {
      const st = lstatSync(safeSource);
      if (st.isDirectory()) cpSync(safeSource, tmpPath, { recursive: true });
      else copyFileSync(safeSource, tmpPath);
      if (existsSync(destPath)) rmSync(destPath, { recursive: true, force: true });
      renameSync(tmpPath, destPath);
    } finally {
      if (existsSync(tmpPath)) rmSync(tmpPath, { recursive: true, force: true });
    }

    const record: LocalModelRecord = {
      modelId: baseName,
      source: 'local-import',
      format: detected.format,
      sizeBytes: detected.sizeBytes,
      sha256,
      modelPath: destPath,
      ...(input.tokenizerRef?.trim() ? { tokenizerRef: input.tokenizerRef.trim() } : {}),
      ...(input.chatTemplateRef?.trim() ? { chatTemplateRef: input.chatTemplateRef.trim() } : {}),
      importedAt: new Date().toISOString(),
    };
    index.models.push(record);
    this.writeIndex(index);
    return { model: record, alreadyImported: false };
  }

  async downloadCuratedModel(input: {
    catalogId: string;
    consentAccepted: boolean;
    licenseAccepted: boolean;
    expectedSha256: string;
    offline?: boolean;
    fetchImpl?: typeof fetch;
    allowLoopbackUrlForTest?: boolean;
    overrideCatalog?: readonly CuratedLocalModelEntry[];
    freeDiskBytesOverride?: number;
  }): Promise<{ model: LocalModelRecord; alreadyImported: boolean }> {
    if (input.offline === true || process.env.AGENT_OS_OFFLINE === '1') {
      throw new ForgeError(
        FORGE_OFFLINE_NETWORK_DISABLED_CODE,
        'Offline mode is active; model downloads are disabled. Import a local model file instead.',
        503,
      );
    }
    if (input.consentAccepted !== true || input.licenseAccepted !== true) {
      throw new ForgeError(
        FORGE_DOWNLOAD_CONSENT_REQUIRED_CODE,
        'Explicit download consent and license acceptance are required before downloading model weights.',
        400,
      );
    }
    const catalog = input.overrideCatalog ?? this.catalog;
    const entry = catalog.find((c) => c.catalogId === input.catalogId);
    if (!entry) {
      throw new ForgeError(FORGE_MODEL_CATALOG_NOT_FOUND_CODE, `Unknown curated model catalogId: ${input.catalogId}`, 404);
    }
    const pinned = entry.expectedSha256.toLowerCase();
    const provided = (input.expectedSha256 ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(pinned) || /^0+$/.test(pinned) || provided !== pinned) {
      throw new ForgeError(
        FORGE_DOWNLOAD_CHECKSUM_MISMATCH_CODE,
        'Provided expectedSha256 does not match the pinned catalog checksum (or catalog entry is unpinned).',
        400,
      );
    }

    const index = this.readIndex();
    const existing = index.models.find((m) => m.sha256 === pinned);
    if (existing) {
      return { model: existing, alreadyImported: true };
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(entry.downloadUrl);
    } catch {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'Curated model URL is invalid.', 400);
    }
    const isLoopback = parsedUrl.protocol === 'http:' && parsedUrl.hostname === '127.0.0.1';
    if (parsedUrl.protocol !== 'https:' && !(isLoopback && input.allowLoopbackUrlForTest === true)) {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'Model downloads require HTTPS (no plain HTTP or redirect bypass).', 400);
    }

    checkFreeDisk(this.modelsDir, entry.sizeBytes, input.freeDiskBytesOverride);

    const fetchFn = input.fetchImpl ?? fetch;
    const res = await fetchFn(parsedUrl.toString(), { method: 'GET', redirect: 'error' });
    if (!res.ok) {
      throw new ForgeError('FORGE_MODEL_DOWNLOAD_FAILED', `Model download failed with HTTP ${res.status}.`, 502);
    }
    const rawBuf = Buffer.from(await res.arrayBuffer());
    if (rawBuf.length > entry.sizeBytes) {
      throw new ForgeError('FORGE_MODEL_DOWNLOAD_FAILED', `Downloaded payload (${rawBuf.length} bytes) exceeds declared size cap (${entry.sizeBytes} bytes).`, 400);
    }
    const actualSha = createHash('sha256').update(rawBuf).digest('hex');
    if (actualSha !== pinned) {
      throw new ForgeError(
        FORGE_DOWNLOAD_CHECKSUM_MISMATCH_CODE,
        `Downloaded checksum ${actualSha} does not match expected ${pinned}.`,
        400,
      );
    }

    mkdirSync(this.modelsDir, { recursive: true });
    const ext = entry.format === 'gguf' ? '.gguf' : entry.format === 'safetensors' ? '.safetensors' : '';
    const safeId = sanitizeModelId(entry.catalogId);
    const destPath = resolve(this.modelsDir, `${safeId}${ext}`);
    if (!destPath.startsWith(this.modelsDir + sep)) {
      throw new ForgeError('FORGE_INVALID_REQUEST', 'Computed model destination escapes model store.', 400);
    }
    const tmpPath = `${destPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmpPath, rawBuf, { mode: 0o600 });
      const detected = detectModelArtifactFormat(tmpPath);
      if (detected.format === 'unknown') {
        throw new ForgeError(
          FORGE_UNSUPPORTED_MODEL_FORMAT_CODE,
          `Downloaded artifact has unrecognized format: ${detected.reason ?? 'unknown'}`,
          400,
        );
      }
      if (existsSync(destPath)) rmSync(destPath, { force: true });
      renameSync(tmpPath, destPath);

      const record: LocalModelRecord = {
        modelId: safeId,
        source: 'curated-download',
        catalogId: entry.catalogId,
        license: entry.license,
        format: detected.format,
        sizeBytes: rawBuf.length,
        sha256: actualSha,
        modelPath: destPath,
        tokenizerRef: entry.tokenizerRef,
        chatTemplateRef: entry.chatTemplateRef,
        importedAt: new Date().toISOString(),
      };
      index.models.push(record);
      this.writeIndex(index);
      return { model: record, alreadyImported: false };
    } finally {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    }
  }
}
