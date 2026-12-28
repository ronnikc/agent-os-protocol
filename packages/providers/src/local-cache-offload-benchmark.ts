// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 52 (Sprint 52.0.2 / P20) — Optional Benchmarked Local KV / Context Cache Offload
 * Comparator (`@agent-os/providers`).
 *
 * Measures real cold and warm Time-To-First-Useful-Answer (TTFA), real process RSS memory,
 * and real disk I/O bytes across three strategies on disposable file-backed context payloads:
 * - `no_cache_baseline` (re-reads & re-indexes source context chunks each turn)
 * - `ram_kv_cache` (retains pre-indexed prefix chunks in RAM)
 * - `disk_cache_offload` (writes binary prefix cache to disposable disk file `0600` & reloads)
 *
 * Honesty invariants:
 * - GPU VRAM telemetry is tagged `{ status: 'unavailable', peakVramMb: null }` whenever no
 *   real hardware GPU sensor callback is supplied (never fabricated `0 MB` or synthetic gains).
 * - Emits `noUniversalFlatMemoryClaim: true` and makes zero universal flat-VRAM claims.
 * - Cleans up all disposable benchmark files cleanly unless caller opts into inspection.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

export type CacheOffloadStrategy = 'no_cache_baseline' | 'ram_kv_cache' | 'disk_cache_offload';

export type GpuMemoryTelemetry =
  | { status: 'measured'; peakVramMb: number; sensor: string }
  | { status: 'unavailable'; peakVramMb: null; reason: string };

export interface CacheStrategyMeasurement {
  strategy: CacheOffloadStrategy;
  coldTtfaMs: number;
  warmTtfaMs: number;
  peakSystemRamBytes: number;
  gpuMemory: GpuMemoryTelemetry;
  diskWriteBytes: number;
  diskReadBytes: number;
  chunksIndexed: number;
  firstAnswer: string;
  firstAnswerDigest: string;
}

export interface LocalCacheOffloadBenchmarkReport {
  schemaVersion: 'phase52.local_cache_offload_benchmark.v1';
  measuredAt: string;
  platform: string;
  arch: string;
  corpusFiles: number;
  corpusBytes: number;
  noUniversalFlatMemoryClaim: true;
  disclosure: string;
  strategies: Record<CacheOffloadStrategy, CacheStrategyMeasurement>;
  reportDigest: string;
}

export interface LocalCacheOffloadBenchmarkOptions {
  /** Number of disposable context files (default 16, bounded 4..64). */
  corpusFileCount?: number;
  /** Approximate bytes per disposable file (default 8192, bounded 1024..65536). */
  bytesPerFile?: number;
  /** Optional live GPU sensor hook; when absent, GPU memory is honestly tagged `unavailable`. */
  sampleGpuMemoryMb?: () => { peakVramMb: number; sensor: string } | null;
}

function tokenizeAndDigestChunk(content: Buffer): Buffer {
  // Deterministic lightweight prefix-key digest simulating KV/prefix block preparation
  const h = createHash('sha256').update(content).digest();
  return Buffer.concat([h, content.subarray(0, Math.min(256, content.length))]);
}

function readGpuTelemetry(
  sampler?: () => { peakVramMb: number; sensor: string } | null,
): GpuMemoryTelemetry {
  if (!sampler) {
    return {
      status: 'unavailable',
      peakVramMb: null,
      reason: 'no_live_gpu_memory_sensor',
    };
  }
  try {
    const sample = sampler();
    if (sample && Number.isFinite(sample.peakVramMb) && sample.peakVramMb >= 0 && sample.sensor.trim()) {
      return {
        status: 'measured',
        peakVramMb: Number(sample.peakVramMb.toFixed(2)),
        sensor: sample.sensor.trim(),
      };
    }
  } catch {
    // Fall through cleanly to honest unavailable state
  }
  return {
    status: 'unavailable',
    peakVramMb: null,
    reason: 'gpu_memory_sensor_unavailable',
  };
}

export function runLocalCacheOffloadBenchmark(
  options: LocalCacheOffloadBenchmarkOptions = {},
): LocalCacheOffloadBenchmarkReport {
  if (![options.corpusFileCount ?? 16, options.bytesPerFile ?? 8192].every(Number.isFinite)) {
    throw new RangeError('Cache benchmark sizes must be finite.');
  }
  const fileCount = Math.max(4, Math.min(64, Math.floor(options.corpusFileCount ?? 16)));
  const bytesPerFile = Math.max(1024, Math.min(65_536, Math.floor(options.bytesPerFile ?? 8192)));

  const root = mkdtempSync(join(tmpdir(), 'aos-phase52-cache-bench-'));
  const corpusDir = join(root, 'corpus');
  const cacheDir = join(root, 'offload-cache');
  try {
    mkdirSync(corpusDir, { recursive: true, mode: 0o700 });
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const filePaths: string[] = [];
    let corpusBytes = 0;
    for (let i = 0; i < fileCount; i += 1) {
      const p = join(corpusDir, `module-${String(i).padStart(2, '0')}.ts`);
      const header = `// Disposable Phase 52 benchmark fixture module ${i}\n`;
      const repeatLine = `export const chunk_${i} = "agent-os-context-block-${i}";\n`;
      const reps = Math.max(1, Math.ceil((bytesPerFile - header.length) / repeatLine.length));
      const payload = (header + repeatLine.repeat(reps)).slice(0, bytesPerFile);
      writeFileSync(p, payload, 'utf8');
      filePaths.push(p);
      corpusBytes += Buffer.byteLength(payload, 'utf8');
    }

    // Resolve a real symbol from each context representation, with the same
    // lookup and integrity check included in all six timed operations.
    const symbol = `chunk_${fileCount - 1}`;
    const lookup = (blocks: Buffer[]) => {
      if (blocks.length !== fileCount) throw new Error('Incomplete prefix index.');
      const hash = createHash('sha256');
      let answer = '';
      for (const block of blocks) {
        hash.update(block);
        const prefix = block.subarray(32).toString('utf8');
        const match = /export const (chunk_\d+) = "([^"]+)";/.exec(prefix);
        if (match?.[1] === symbol) answer = match[2]!;
      }
      if (answer !== `agent-os-context-block-${fileCount - 1}`) throw new Error('Incorrect prefix answer.');
      return { answer, digest: hash.update(answer).digest('hex') };
    };

    // 1. no_cache_baseline: re-read & hash every file on both cold and warm turn
    const runNoCache = (): { elapsedMs: number; readBytes: number; answer: string; digest: string; peakRss: number } => {
      let peakRss = process.memoryUsage().rss;
      let readBytes = 0;
      const t0 = performance.now();
      const blocks: Buffer[] = [];
      for (const fp of filePaths) {
        const buf = readFileSync(fp);
        readBytes += buf.length;
        blocks.push(tokenizeAndDigestChunk(buf));
        peakRss = Math.max(peakRss, process.memoryUsage().rss);
      }
      const { answer, digest } = lookup(blocks);
      return {
        elapsedMs: Number((performance.now() - t0).toFixed(3)),
        readBytes,
        answer, digest,
        peakRss,
      };
    };
    const ncCold = runNoCache();
    const ncWarm = runNoCache();
    const noCacheMeasurement: CacheStrategyMeasurement = {
      strategy: 'no_cache_baseline',
      coldTtfaMs: ncCold.elapsedMs,
      warmTtfaMs: ncWarm.elapsedMs,
      peakSystemRamBytes: Math.max(ncCold.peakRss, ncWarm.peakRss),
      gpuMemory: readGpuTelemetry(options.sampleGpuMemoryMb),
      diskWriteBytes: 0,
      diskReadBytes: ncCold.readBytes + ncWarm.readBytes,
      chunksIndexed: fileCount,
      firstAnswer: ncWarm.answer, firstAnswerDigest: ncWarm.digest,
    };

    // 2. ram_kv_cache: index once into process RAM Map, reuse directly on warm turn
    const ramCache = new Map<string, Buffer>();
    let ramPeakRss = process.memoryUsage().rss;
    let ramReadBytes = 0;
    const ramColdT0 = performance.now();
    for (const fp of filePaths) {
      const buf = readFileSync(fp);
      ramReadBytes += buf.length;
      const kv = tokenizeAndDigestChunk(buf);
      ramCache.set(fp, kv);
      ramPeakRss = Math.max(ramPeakRss, process.memoryUsage().rss);
    }
    const { digest: ramColdDigest } = lookup([...ramCache.values()]);
    const ramColdMs = Number((performance.now() - ramColdT0).toFixed(3));

    const ramWarmT0 = performance.now();
    const { answer: ramAnswer, digest: ramDigest } = lookup(filePaths.map(fp => ramCache.get(fp)!));
    ramPeakRss = Math.max(ramPeakRss, process.memoryUsage().rss);
    const ramWarmMs = Number((performance.now() - ramWarmT0).toFixed(3));
    ramCache.clear();

    const ramMeasurement: CacheStrategyMeasurement = {
      strategy: 'ram_kv_cache',
      coldTtfaMs: ramColdMs,
      warmTtfaMs: ramWarmMs,
      peakSystemRamBytes: ramPeakRss,
      gpuMemory: readGpuTelemetry(options.sampleGpuMemoryMb),
      diskWriteBytes: 0,
      diskReadBytes: ramReadBytes,
      chunksIndexed: fileCount,
      firstAnswer: ramAnswer, firstAnswerDigest: ramDigest,
    };

    // 3. disk_cache_offload: index & offload compact prefix blocks to binary file (0600), reload on warm turn
    const cacheFile = join(cacheDir, 'kv-prefix.cache.bin');
    let diskPeakRss = process.memoryUsage().rss;
    let diskWriteBytes = 0;
    let diskReadBytes = 0;
    const diskColdT0 = performance.now();
    const chunks: Buffer[] = [];
    for (const fp of filePaths) {
      const buf = readFileSync(fp);
      diskReadBytes += buf.length;
      chunks.push(tokenizeAndDigestChunk(buf));
      diskPeakRss = Math.max(diskPeakRss, process.memoryUsage().rss);
    }
    const combinedCache = Buffer.concat(chunks);
    writeFileSync(cacheFile, combinedCache, { mode: 0o600 });
    diskWriteBytes += combinedCache.length;
    const { digest: diskColdDigest } = lookup(chunks);
    diskPeakRss = Math.max(diskPeakRss, process.memoryUsage().rss);
    chunks.length = 0;
    const diskColdMs = Number((performance.now() - diskColdT0).toFixed(3));

    const diskWarmT0 = performance.now();
    const loaded = readFileSync(cacheFile);
    diskReadBytes += loaded.length;
    const blockSize = 32 + 256; // SHA-256 plus the fixed 256-byte prefix of each 1 KiB+ fixture.
    if (loaded.length !== fileCount * blockSize) throw new Error('Truncated prefix cache.');
    const { answer: diskAnswer, digest: diskDigest } = lookup(filePaths.map((_fp, i) =>
      loaded.subarray(i * blockSize, (i + 1) * blockSize)));
    diskPeakRss = Math.max(diskPeakRss, process.memoryUsage().rss);
    const diskWarmMs = Number((performance.now() - diskWarmT0).toFixed(3));

    const diskMeasurement: CacheStrategyMeasurement = {
      strategy: 'disk_cache_offload',
      coldTtfaMs: diskColdMs,
      warmTtfaMs: diskWarmMs,
      peakSystemRamBytes: diskPeakRss,
      gpuMemory: readGpuTelemetry(options.sampleGpuMemoryMb),
      diskWriteBytes,
      diskReadBytes,
      chunksIndexed: fileCount,
      firstAnswer: diskAnswer, firstAnswerDigest: diskDigest,
    };

    if (![ncWarm.digest, ramColdDigest, ramDigest, diskColdDigest, diskDigest].every(d => d === ncCold.digest)) {
      throw new Error('Cold/warm prefix answers differ. Benchmark discarded.');
    }
    const body = {
      schemaVersion: 'phase52.local_cache_offload_benchmark.v1' as const,
      measuredAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      corpusFiles: fileCount,
      corpusBytes,
      noUniversalFlatMemoryClaim: true as const,
      disclosure:
        'Local symbol lookup on disposable context files. Times include the verified answer and prefix digest. Bytes reflect application reads and writes, memory is sampled process RSS. LLM token latency, physical disk traffic and universal VRAM savings are outside this measurement.',
      strategies: {
        no_cache_baseline: noCacheMeasurement,
        ram_kv_cache: ramMeasurement,
        disk_cache_offload: diskMeasurement,
      },
    };
    const reportDigest = createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');
    return { ...body, reportDigest };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
