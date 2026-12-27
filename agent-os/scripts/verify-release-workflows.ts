#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Release orchestration verification (v5.1.0–v5.3.0 release review, section 1).
 *
 * 1. Tag policy against REAL git repositories: rerun of the current tag, backfill of an older
 *    tag (never moves `latest`), pre-release, invalid tags, tag/SHA mismatch, version mismatch,
 *    and the `latest` re-check after a newer tag reaches origin.
 * 2. Asset manifest + release ownership: producers stage in either order (Rust first / Rust
 *    last) and the single owner publishes through a fake `gh` CLI that models GitHub's release
 *    store. Reruns, leftover drafts, pre-existing releases and backfills never create a second
 *    release. The legacy "attach only if the release exists" flow is replayed to show the
 *    completeness gate catches the missing `.crate`.
 * 3. Image publication helpers through a fake `docker` CLI: push / reuse / refuse-to-overwrite,
 *    versioned digests, and `latest` only on the highest release.
 * 4. Workflow structure (parsed YAML): single release owner, image workflows reachable via
 *    workflow_call, no `github.event.release.tag_name`, conditional `latest`, the Rust job no
 *    longer skips silently, the completeness gate, reusable-call inputs and permissions.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const PLAN_SCRIPT = join(REPO_ROOT, 'scripts', 'release', 'release-plan.mjs');
const WORKFLOWS = join(REPO_ROOT, '.github', 'workflows');

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    failures.push(name);
  }
}

// ---------------------------------------------------------------------------------------------
// Types for the dependency-free release-plan module
// ---------------------------------------------------------------------------------------------

interface Plan {
  publish: boolean;
  scope: string;
  tag: string;
  version: string;
  sha: string;
  latest: boolean;
  highest: string | null;
  assets: string[];
}
interface PlanError extends Error {
  code: string;
}
interface ReleasePlanModule {
  SDK_PACKAGES: readonly string[];
  RUST_CRATE: string;
  DESKTOP_INSTALLERS: readonly { target: string; bundle: string; name: (v: string) => string }[];
  NON_ASSET_BUNDLES: readonly string[];
  DESKTOP_MANIFESTS: readonly string[];
  RELEASE_IMAGES: readonly string[];
  classifyTag(tag: unknown): 'release' | 'prerelease' | 'invalid';
  parseReleaseTag(tag: string): { version: string };
  decideLatest(tag: string, tags: string[]): { latest: boolean; highest: string | null };
  planRelease(o: { tag: string; sha?: string; scope?: string; cwd: string }): Plan;
  planDryRun(o: { sha: string; cwd: string }): Plan;
  expectedReleaseAssets(v: string): { name: string; producer: 'sdk' | 'rust' | 'desktop' }[];
  expectedAssetNames(v: string): string[];
  checkStaged(o: { dir: string; version: string }): { files: string[] };
  publishRelease(o: { tag: string; dir: string; latest: boolean; title?: string }): { created: boolean; steps: string[] };
  verifyRelease(o: { tag: string; version: string }): { ok: boolean; problems: string[]; missing: string[] };
  imagePublishAction(o: { image: string; tag: string; sha: string }): { action: 'push' | 'reuse' };
  imageDigest(ref: string): string | null;
  verifyImages(o: {
    tag: string;
    images: { image: string; expectedDigest?: string }[];
    latest: boolean;
  }): { ok: boolean; results: { image: string; problems: string[] }[] };
  checkNeeds(n: unknown): { ok: boolean; failed: string[] };
}

function expectCode(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (err) {
    assert.equal((err as PlanError).code, code, `expected ${code}, got ${(err as Error).message}`);
    return;
  }
  assert.fail(`expected ${code}, but nothing was thrown`);
}

// ---------------------------------------------------------------------------------------------
// Real git fixtures
// ---------------------------------------------------------------------------------------------

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=Release Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function writeVersionFiles(dir: string, mod: ReleasePlanModule, version: string, overrides: Record<string, string> = {}) {
  const json = (v: string) => `${JSON.stringify({ name: 'fixture', version: v }, null, 2)}\n`;
  const files: Record<string, string> = {
    'package.json': json(version),
    'sdks/rust/agent-os-bridge/Cargo.toml': `[package]\nname = "agent-os-protocol-bridge"\nversion = "${version}"\n\n[dependencies]\nserde = { version = "1" }\n`,
    'apps/desktop/src-tauri/tauri.conf.json': json(version),
    'sdks/python/agent_os_bridge/pyproject.toml': `[build-system]\nrequires = ["hatchling"]\n\n[project]\nname = "agent-os-bridge"\nversion = "${version}"\n`,
  };
  for (const pkg of mod.SDK_PACKAGES) files[`packages/${pkg}/package.json`] = json(version);
  Object.assign(files, overrides);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, ...rel.split('/'));
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function commitVersion(dir: string, mod: ReleasePlanModule, version: string, overrides: Record<string, string> = {}): string {
  writeVersionFiles(dir, mod, version, overrides);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `release ${version}`);
  return git(dir, 'rev-parse', 'HEAD');
}

// ---------------------------------------------------------------------------------------------
// Fake gh / docker CLIs (model GitHub's release store and a registry; used via the
// RELEASE_PLAN_GH_SCRIPT / RELEASE_PLAN_DOCKER_SCRIPT seams)
// ---------------------------------------------------------------------------------------------

const FAKE_GH = String.raw`
const { readFileSync, writeFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { basename } = require('node:path');
const file = process.env.FAKE_GH_STATE;
const s = JSON.parse(readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
s.calls.push(args);
const save = () => writeFileSync(file, JSON.stringify(s, null, 2));
const fail = (msg) => { save(); process.stderr.write(msg + '\n'); process.exit(1); };
const find = (tag) => s.releases.find((r) => r.tag === tag);
const hash = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
if (args[0] === 'api') {
  // gh api --paginate repos/{owner}/{repo}/releases?per_page=100 --jq '.[] | select(.tag_name == "vX.Y.Z") | {...}'
  if (s.viewError) fail(s.viewError);
  if (args[1] !== '--paginate' || args[2] !== 'repos/{owner}/{repo}/releases?per_page=100' || args[3] !== '--jq') fail('unexpected gh api call');
  const m = /^\.\[\] \| select\(\.tag_name == "([^"]+)"\) \| \{tag_name, draft, prerelease, assets: \[\.assets\[\]\.name\]\}$/.exec(args[4]);
  if (!m) fail('unexpected jq filter: ' + args[4]);
  const rows = s.releases.filter((r) => r.tag === m[1]).map((r) => JSON.stringify({ tag_name: r.tag, draft: r.draft, prerelease: r.prerelease, assets: Object.keys(r.assets) }));
  save();
  process.stdout.write(rows.join('\n') + (rows.length ? '\n' : ''));
  process.exit(0);
}
if (args[0] !== 'release') fail('unsupported');
const [, sub, tag, ...rest] = args;
const files = rest.filter((a) => !a.startsWith('--') && !rest[rest.indexOf(a) - 1]?.startsWith('--title'));
if (sub === 'create') {
  if (rest.includes('--verify-tag') && !s.tags.includes(tag)) fail('tag ' + tag + " doesn't exist in the repo, aborting due to --verify-tag flag");
  const existing = find(tag);
  if (existing && !existing.draft) fail('HTTP 422: Validation Failed (already_exists)');
  // gh creates a draft, uploads every asset, then publishes it.
  const r = { tag, draft: true, prerelease: false, latest: false, assets: {} };
  s.releases.push(r);
  let n = 0;
  for (const f of files) {
    if (s.failUploadsAfter != null && n >= s.failUploadsAfter) { s.failUploadsAfter = null; fail('HTTP 502: upload failed'); }
    r.assets[basename(f)] = hash(f);
    n++;
  }
  r.draft = false;
  r.latest = rest.includes('--latest=true');
  save();
  process.exit(0);
}
if (sub === 'upload') {
  const r = find(tag);
  if (!r) fail('release not found');
  for (const f of files) {
    if (r.assets[basename(f)] && !rest.includes('--clobber')) fail('asset ' + basename(f) + ' already exists');
    r.assets[basename(f)] = hash(f);
  }
  save();
  process.exit(0);
}
if (sub === 'edit') {
  const r = find(tag);
  if (!r) fail('release not found');
  if (rest.includes('--draft=false')) r.draft = false;
  if (rest.includes('--prerelease=false')) r.prerelease = false;
  if (rest.includes('--latest')) r.latest = true;
  save();
  process.exit(0);
}
fail('unsupported gh call');
`;

const FAKE_DOCKER = String.raw`
const { readFileSync } = require('node:fs');
const s = JSON.parse(readFileSync(process.env.FAKE_DOCKER_STATE, 'utf8'));
const a = process.argv.slice(2);
if (s.error) { process.stderr.write(s.error + '\n'); process.exit(1); }
if (a[0] !== 'buildx' || a[1] !== 'imagetools' || a[2] !== 'inspect') { process.stderr.write('unsupported\n'); process.exit(1); }
const ref = a[3];
const fmt = a[a.indexOf('--format') + 1];
const img = s.images[ref];
if (!img) { process.stderr.write('ERROR: ' + ref + ': not found\n'); process.exit(1); }
if (fmt.includes('.Manifest')) {
  process.stdout.write(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', digest: img.digest, manifests: [] }));
} else {
  const cfg = { architecture: 'amd64', os: 'linux', config: { Labels: img.revision ? { 'org.opencontainers.image.revision': img.revision } : {} } };
  // index form (platform -> config, with an unlabelled attestation entry) or single-config form
  process.stdout.write(JSON.stringify(img.index ? { 'linux/amd64': cfg, 'unknown/unknown': { architecture: 'unknown', os: 'unknown', config: {} } } : cfg));
}
`;

interface FakeRelease {
  tag: string;
  draft: boolean;
  prerelease: boolean;
  latest: boolean;
  assets: Record<string, string>;
}
interface FakeGhState {
  tags: string[];
  releases: FakeRelease[];
  calls: string[][];
  failUploadsAfter?: number | null;
  viewError?: string;
}

function digestOf(text: string) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

// ---------------------------------------------------------------------------------------------
// Minimal typed view of parsed workflow YAML
// ---------------------------------------------------------------------------------------------

type Dict = Record<string, unknown>;
interface Step extends Dict {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Dict;
  env?: Dict;
}
interface Job extends Dict {
  needs?: string | string[];
  if?: string;
  uses?: string;
  with?: Dict;
  permissions?: Dict | string;
  steps?: Step[];
  strategy?: { matrix?: { include?: Dict[] } };
}
interface Workflow extends Dict {
  on: Dict;
  permissions?: Dict | string;
  jobs: Record<string, Job>;
}

const needsOf = (j: Job): string[] => (j.needs === undefined ? [] : Array.isArray(j.needs) ? j.needs : [j.needs]);
const LEVEL: Record<string, number> = { none: 0, read: 1, write: 2 };

function effectivePermissions(wf: Workflow, job: Job): Record<string, number> {
  const p = job.permissions ?? wf.permissions;
  const out: Record<string, number> = {};
  if (p === undefined) return out;
  if (typeof p === 'string') {
    for (const k of ['contents', 'packages', 'id-token', 'attestations', 'actions', 'pull-requests', 'issues']) {
      out[k] = p === 'write-all' ? 2 : p === 'read-all' ? 1 : 0;
    }
    return out;
  }
  for (const [k, v] of Object.entries(p)) out[k] = LEVEL[String(v)] ?? 0;
  return out;
}

async function main() {
  console.log('verify-release-workflows — release owner, tag policy, latest-forward-only, completeness gate\n');
  const mod = (await import(pathToFileURL(PLAN_SCRIPT).href)) as ReleasePlanModule;
  let YAML: { parse: (src: string) => unknown };
  try {
    YAML = (await import('yaml')) as { parse: (src: string) => unknown };
  } catch {
    throw new Error('the `yaml` parser (installed with vite) is required: run npm ci');
  }
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-release-'));
  const savedEnv = { gh: process.env.RELEASE_PLAN_GH_SCRIPT, docker: process.env.RELEASE_PLAN_DOCKER_SCRIPT };

  try {
    // ===========================================================================================
    // 1. Tag policy (real git)
    // ===========================================================================================
    const origin = join(scratch, 'origin.git');
    const repo = join(scratch, 'repo');
    mkdirSync(repo);
    git(scratch, 'init', '-q', '--bare', origin);
    git(repo, 'init', '-q');
    git(repo, 'remote', 'add', 'origin', origin);
    const c510 = commitVersion(repo, mod, '5.1.0');
    git(repo, 'tag', '-a', 'v5.1.0', '-m', 'v5.1.0'); // annotated, like the real tags
    const c520 = commitVersion(repo, mod, '5.2.0');
    git(repo, 'tag', '-a', 'v5.2.0', '-m', 'v5.2.0');
    const c530 = commitVersion(repo, mod, '5.3.0');
    git(repo, 'tag', 'v5.3.0'); // lightweight
    const c540 = commitVersion(repo, mod, '5.4.0');
    git(repo, 'tag', '-a', 'v5.4.0', '-m', 'v5.4.0');
    git(repo, 'tag', '-a', 'v5.5.0-rc.1', '-m', 'rc'); // pre-release on the same commit
    const cBad = commitVersion(repo, mod, '5.4.0', { 'sdks/rust/agent-os-bridge/Cargo.toml': '[package]\nname = "x"\nversion = "5.3.9"\n' });
    git(repo, 'tag', 'not-a-version');
    git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main', '--tags');

    await check('rerun of the current tag: same commit, latest stays true, full 20-asset manifest', () => {
      const a = mod.planRelease({ tag: 'v5.4.0', sha: c540, cwd: repo });
      const b = mod.planRelease({ tag: 'v5.4.0', sha: c540, cwd: repo });
      assert.deepEqual(a, b, 'a rerun must produce the identical plan');
      assert.equal(a.sha, c540);
      assert.equal(a.version, '5.4.0');
      assert.equal(a.latest, true, 'pre-release v5.5.0-rc.1 and non-semver tags do not count');
      assert.equal(a.assets.length, 20);
      assert.ok(a.assets.includes('agent-os-protocol-bridge-5.4.0.crate'));
    });

    await check('backfill of an older tag never moves latest (annotated and lightweight tags peel to the commit)', () => {
      for (const [tag, sha] of [['v5.1.0', c510], ['v5.2.0', c520], ['v5.3.0', c530]] as const) {
        const p = mod.planRelease({ tag, sha, scope: 'image', cwd: repo });
        assert.equal(p.sha, sha, `${tag} must resolve to its commit`);
        assert.equal(p.latest, false, `${tag} must not move latest`);
        assert.equal(p.highest, 'v5.4.0');
      }
      // sha omitted: resolved from the tag
      assert.equal(mod.planRelease({ tag: 'v5.2.0', scope: 'image', cwd: repo }).sha, c520);
    });

    await check('pre-release and build-metadata tags are refused; they never count for latest', () => {
      expectCode(() => mod.planRelease({ tag: 'v5.5.0-rc.1', cwd: repo }), 'TAG_PRERELEASE');
      expectCode(() => mod.parseReleaseTag('v5.4.0+build.7'), 'TAG_PRERELEASE');
      assert.equal(mod.classifyTag('v5.5.0-rc.1'), 'prerelease');
      assert.equal(mod.decideLatest('v5.4.0', ['v5.5.0-rc.1', 'v6.0.0-beta', 'v5.3.0']).latest, true);
    });

    await check('invalid tags are refused (TAG_INVALID)', () => {
      for (const t of ['5.4.0', 'v5.4', 'v05.4.0', 'v5.04.0', 'v5.4.0.1', ' v5.4.0', 'v5.4.0 ', 'latest', '', 'V5.4.0', 'v5.4.0-']) {
        expectCode(() => mod.parseReleaseTag(t), 'TAG_INVALID');
      }
      expectCode(() => mod.planRelease({ tag: 'not-a-version', cwd: repo }), 'TAG_INVALID');
    });

    await check('tag/SHA mismatch, short SHA and unknown tag fail closed', () => {
      expectCode(() => mod.planRelease({ tag: 'v5.3.0', sha: c520, cwd: repo }), 'TAG_SHA_MISMATCH');
      expectCode(() => mod.planRelease({ tag: 'v5.3.0', sha: c530.slice(0, 7), cwd: repo }), 'SHA_INVALID');
      expectCode(() => mod.planRelease({ tag: 'v9.9.9', cwd: repo }), 'TAG_NOT_FOUND');
    });

    await check('version files must match the tag (release scope checks SDKs, Cargo, Tauri, pyproject)', () => {
      git(repo, 'tag', 'v5.4.1', cBad); // root package.json 5.4.0 vs tag 5.4.1
      try {
        expectCode(() => mod.planRelease({ tag: 'v5.4.1', sha: cBad, cwd: repo }), 'VERSION_MISMATCH');
        expectCode(() => mod.planRelease({ tag: 'v5.4.1', scope: 'image', cwd: repo }), 'VERSION_MISMATCH');
      } finally {
        git(repo, 'tag', '-d', 'v5.4.1');
      }
      // Root version agrees but the Rust crate does not: only the full release scope notices.
      const side = join(scratch, 'side');
      mkdirSync(side);
      git(side, 'init', '-q');
      const sideSha = commitVersion(side, mod, '5.7.0', { 'sdks/rust/agent-os-bridge/Cargo.toml': '[package]\nname = "x"\nversion = "5.3.9"\n' });
      git(side, 'tag', 'v5.7.0');
      assert.equal(mod.planRelease({ tag: 'v5.7.0', sha: sideSha, scope: 'image', cwd: side }).version, '5.7.0');
      let err: PlanError | undefined;
      try {
        mod.planRelease({ tag: 'v5.7.0', sha: sideSha, cwd: side });
      } catch (e) {
        err = e as PlanError;
      }
      assert.equal(err?.code, 'VERSION_MISMATCH');
      assert.match(String(err?.message), /Cargo\.toml=5\.3\.9/);
    });

    await check('semver ordering is numeric (v5.10.0 > v5.9.0), not lexical', () => {
      assert.equal(mod.decideLatest('v5.10.0', ['v5.9.0', 'v5.2.0']).latest, true);
      assert.equal(mod.decideLatest('v5.9.0', ['v5.10.0']).latest, false);
      assert.equal(mod.decideLatest('v10.0.0', ['v9.99.99']).latest, true);
    });

    await check('CLI plan writes GitHub outputs; exit codes: latest 0/1, policy errors 3', () => {
      const out = join(scratch, 'gh-output.txt');
      const r = spawnSync(process.execPath, [PLAN_SCRIPT, 'plan', '--tag', 'v5.2.0', '--sha', c520, '--scope', 'image', '--repo', repo, '--github-output', out], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      const kv = Object.fromEntries(readFileSync(out, 'utf8').trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
      assert.equal(kv.tag, 'v5.2.0');
      assert.equal(kv.sha, c520);
      assert.equal(kv.latest, 'false');
      assert.equal(kv.publish, 'true');
      const latest = (tag: string) => spawnSync(process.execPath, [PLAN_SCRIPT, 'latest', '--tag', tag, '--repo', repo], { encoding: 'utf8' }).status;
      assert.equal(latest('v5.4.0'), 0);
      assert.equal(latest('v5.1.0'), 1);
      assert.equal(latest('v5.4'), 3);
      const mismatch = spawnSync(process.execPath, [PLAN_SCRIPT, 'plan', '--tag', 'v5.3.0', '--sha', c520, '--repo', repo], { encoding: 'utf8' });
      assert.equal(mismatch.status, 3);
      assert.match(mismatch.stderr, /TAG_SHA_MISMATCH/);
      const dry = mod.planDryRun({ sha: c540, cwd: repo });
      assert.equal(dry.publish, false);
      assert.equal(dry.version, '5.4.0');
    });

    await check('latest is re-checked against origin before moving: a newer tag pushed meanwhile wins', () => {
      const clone = join(scratch, 'clone');
      git(scratch, 'clone', '-q', origin, clone);
      const latest = (fetch: boolean) =>
        spawnSync(process.execPath, [PLAN_SCRIPT, 'latest', '--tag', 'v5.4.0', '--repo', clone, ...(fetch ? ['--fetch'] : [])], { encoding: 'utf8' }).status;
      assert.equal(latest(false), 0);
      commitVersion(repo, mod, '5.5.0');
      git(repo, 'tag', '-a', 'v5.5.0', '-m', 'v5.5.0');
      git(repo, 'push', '-q', 'origin', 'v5.5.0');
      assert.equal(latest(false), 0, 'stale local tags still say latest');
      assert.equal(latest(true), 1, 'after fetching, v5.4.0 must not move latest');
    });

    // ===========================================================================================
    // 2. Manifest, staging, single owner, job order (fake gh)
    // ===========================================================================================
    await check('manifest: 7 SDK tarballs + named .crate + 6 installers + 6 manifests; equals the published v5.3.0 set plus the missing .crate', () => {
      const assets = mod.expectedReleaseAssets('5.3.0');
      assert.equal(assets.filter((a) => a.producer === 'sdk').length, 7);
      assert.deepEqual(assets.filter((a) => a.producer === 'rust').map((a) => a.name), ['agent-os-protocol-bridge-5.3.0.crate']);
      assert.equal(assets.filter((a) => a.producer === 'desktop').length, 12);
      // The 19 asset names on the published v5.3.0 release (GitHub REST API, 2026-12-19).
      const published = [
        'agent-os-protocol-concordium-commerce-5.3.0.tgz', 'agent-os-protocol-conformance-5.3.0.tgz',
        'agent-os-protocol-governance-bridge-5.3.0.tgz', 'agent-os-protocol-lobby-client-5.3.0.tgz',
        'agent-os-protocol-local-wallet-5.3.0.tgz', 'agent-os-protocol-pq-crypto-5.3.0.tgz',
        'agent-os-protocol-protocol-core-5.3.0.tgz', 'agent-os-sbom.cdx.json', 'agent-os.json', 'agent-os.rb',
        'AgentOS_5.3.0_aarch64.dmg', 'AgentOS_5.3.0_amd64.AppImage', 'AgentOS_5.3.0_amd64.deb',
        'AgentOS_5.3.0_x64-setup.exe', 'AgentOS_5.3.0_x64.dmg', 'AgentOS_5.3.0_x64_en-US.msi', 'latest.json',
        'RonniKC.AgentOSProtocol.yaml', 'SHA256SUMS.txt',
      ];
      assert.deepEqual(mod.expectedAssetNames('5.3.0'), [...published, 'agent-os-protocol-bridge-5.3.0.crate'].sort());
    });

    const ghState = join(scratch, 'gh-state.json');
    const ghScript = join(scratch, 'fake-gh.cjs');
    writeFileSync(ghScript, FAKE_GH, 'utf8');
    process.env.RELEASE_PLAN_GH_SCRIPT = ghScript;
    process.env.FAKE_GH_STATE = ghState;
    const resetGh = (s: Partial<FakeGhState> = {}) =>
      writeFileSync(ghState, JSON.stringify({ tags: ['v5.1.0', 'v5.2.0', 'v5.3.0', 'v5.4.0'], releases: [], calls: [], ...s }), 'utf8');
    const readGh = (): FakeGhState => JSON.parse(readFileSync(ghState, 'utf8')) as FakeGhState;
    const creates = () => readGh().calls.filter((c) => c[1] === 'create').length;

    /** Each producer stages into its own artifact directory, like upload-artifact. */
    const produce = (root: string, version: string, producer: 'sdk' | 'rust' | 'desktop', build = 'b1') => {
      const dir = join(root, `release-asset-${producer}`);
      mkdirSync(dir, { recursive: true });
      for (const a of mod.expectedReleaseAssets(version).filter((x) => x.producer === producer)) {
        writeFileSync(join(dir, a.name), `${a.name}:${build}`, 'utf8');
      }
      return dir;
    };
    /** download-artifact pattern release-asset-* + merge-multiple into one directory. */
    const collect = (root: string, into: string) => {
      mkdirSync(into, { recursive: true });
      for (const d of readdirSync(root).filter((n) => n.startsWith('release-asset-'))) cpSync(join(root, d), into, { recursive: true });
      return into;
    };
    type Producer = 'sdk' | 'rust' | 'desktop';
    const runRelease = (order: Producer[], tag: string, version: string, build = 'b1') => {
      const root = mkdtempSync(join(scratch, 'run-'));
      const artifacts = join(root, 'artifacts');
      for (const p of order) produce(artifacts, version, p, build);
      // The owner job runs only after every producer (needs: [...]); it sees the same set
      // whatever order they finished in.
      const staged = collect(artifacts, join(root, 'release-upload'));
      mod.checkStaged({ dir: staged, version });
      const latest = mod.decideLatest(tag, readGh().tags).latest;
      return mod.publishRelease({ tag, dir: staged, latest });
    };

    await check('job order simulation: Rust first and Rust last publish the identical, complete release', () => {
      const results: Record<string, string>[] = [];
      for (const order of [['rust', 'sdk', 'desktop'], ['sdk', 'desktop', 'rust']] as Producer[][]) {
        resetGh();
        const r = runRelease(order, 'v5.4.0', '5.4.0');
        assert.equal(r.created, true);
        const s = readGh();
        assert.equal(s.releases.length, 1);
        assert.equal(s.releases[0].draft, false);
        assert.equal(s.releases[0].latest, true);
        assert.deepEqual(Object.keys(s.releases[0].assets).sort(), mod.expectedAssetNames('5.4.0'));
        assert.ok(s.releases[0].assets['agent-os-protocol-bridge-5.4.0.crate']);
        assert.equal(mod.verifyRelease({ tag: 'v5.4.0', version: '5.4.0' }).ok, true);
        results.push(s.releases[0].assets);
      }
      assert.deepEqual(results[0], results[1], 'both orders must yield byte-identical asset sets');
    });

    await check('legacy flow replayed: Rust attaching only "if the release exists" loses the .crate when Rust runs first; the gate catches it', () => {
      resetGh();
      const root = mkdtempSync(join(scratch, 'legacy-'));
      const artifacts = join(root, 'artifacts');
      const runGh = (...args: string[]) => spawnSync(process.execPath, [ghScript, ...args], { encoding: 'utf8', env: process.env });
      const exists = () => readGh().releases.some((r) => r.tag === 'v5.4.0'); // what `gh release view` answered
      // publish-rust (old): if gh release view; then upload; fi  -> release absent, silently skipped
      const crateDir = produce(artifacts, '5.4.0', 'rust');
      if (exists()) runGh('release', 'upload', 'v5.4.0', join(crateDir, 'agent-os-protocol-bridge-5.4.0.crate'), '--clobber');
      // publish-sdks / desktop (old): view || create
      for (const p of ['sdk', 'desktop'] as Producer[]) {
        const dir = produce(artifacts, '5.4.0', p);
        const files = readdirSync(dir).map((n) => join(dir, n));
        if (exists()) runGh('release', 'upload', 'v5.4.0', ...files, '--clobber');
        else runGh('release', 'create', 'v5.4.0', ...files, '--title', 'Agent OS Protocol v5.4.0', '--generate-notes');
      }
      const v = mod.verifyRelease({ tag: 'v5.4.0', version: '5.4.0' });
      assert.equal(v.ok, false);
      assert.deepEqual(v.missing, ['agent-os-protocol-bridge-5.4.0.crate']);
    });

    await check('rerun is idempotent: no second release, every asset clobbered with the rebuilt bytes', () => {
      resetGh();
      runRelease(['sdk', 'rust', 'desktop'], 'v5.4.0', '5.4.0', 'b1');
      const first = readGh().releases[0].assets;
      const again = runRelease(['desktop', 'rust', 'sdk'], 'v5.4.0', '5.4.0', 'b2');
      const s = readGh();
      assert.equal(again.created, false);
      assert.equal(creates(), 1, 'gh release create must run exactly once across both runs');
      assert.equal(s.releases.length, 1);
      assert.ok(s.calls.some((c) => c[1] === 'upload' && c.includes('--clobber')));
      for (const name of mod.expectedAssetNames('5.4.0')) assert.notEqual(s.releases[0].assets[name], first[name], `${name} not replaced`);
      assert.equal(Object.keys(s.releases[0].assets).length, 20);
    });

    await check('a partial create (draft left behind) converges to one published release', () => {
      resetGh({ failUploadsAfter: 5 });
      const r = runRelease(['sdk', 'rust', 'desktop'], 'v5.4.0', '5.4.0');
      const s = readGh();
      assert.deepEqual(r.steps, ['create-raced', 'uploaded', 'finalized']);
      assert.equal(s.releases.length, 1);
      assert.equal(s.releases[0].draft, false);
      assert.equal(mod.verifyRelease({ tag: 'v5.4.0', version: '5.4.0' }).ok, true);
    });

    await check('a release created beforehand (e.g. by hand) is updated, never duplicated', () => {
      resetGh({ releases: [{ tag: 'v5.4.0', draft: false, prerelease: true, latest: false, assets: {} }] });
      const r = runRelease(['sdk', 'rust', 'desktop'], 'v5.4.0', '5.4.0');
      const s = readGh();
      assert.equal(r.created, false);
      assert.equal(creates(), 0);
      assert.equal(s.releases.length, 1);
      assert.equal(s.releases[0].prerelease, false, 'the owner clears the pre-release flag');
      assert.equal(mod.verifyRelease({ tag: 'v5.4.0', version: '5.4.0' }).ok, true);
    });

    await check('an older tag is created with --latest=false and never re-marked latest', () => {
      resetGh();
      runRelease(['sdk', 'rust', 'desktop'], 'v5.2.0', '5.2.0');
      const s = readGh();
      const create = s.calls.find((c) => c[1] === 'create');
      assert.ok(create?.includes('--latest=false'));
      assert.ok(create?.includes('--verify-tag'));
      const edit = s.calls.find((c) => c[1] === 'edit');
      assert.ok(edit && !edit.includes('--latest'));
      assert.equal(s.releases[0].latest, false);
    });

    await check('staging gate: a missing producer or a stray file stops the owner before it touches the release', () => {
      resetGh();
      const root = mkdtempSync(join(scratch, 'partial-'));
      produce(join(root, 'a'), '5.4.0', 'sdk');
      produce(join(root, 'a'), '5.4.0', 'desktop');
      const staged = collect(join(root, 'a'), join(root, 'up'));
      expectCode(() => mod.checkStaged({ dir: staged, version: '5.4.0' }), 'STAGED_ASSETS_MISSING');
      produce(join(root, 'a'), '5.4.0', 'rust');
      collect(join(root, 'a'), staged);
      writeFileSync(join(staged, 'agent-os-bridge-5.4.0.whl'), 'x');
      expectCode(() => mod.checkStaged({ dir: staged, version: '5.4.0' }), 'STAGED_ASSETS_UNEXPECTED');
      assert.equal(readGh().calls.length, 0);
    });

    await check('completeness gate flags drafts, pre-releases and missing releases; gh errors fail closed', () => {
      resetGh({ releases: [{ tag: 'v5.4.0', draft: true, prerelease: true, latest: false, assets: {} }] });
      const v = mod.verifyRelease({ tag: 'v5.4.0', version: '5.4.0' });
      assert.equal(v.ok, false);
      assert.equal(v.missing.length, 20);
      assert.ok(v.problems.some((p) => /draft/.test(p)) && v.problems.some((p) => /pre-release/.test(p)));
      assert.ok(readGh().calls.every((c) => c[0] === 'api'), 'the gate only reads');
      resetGh();
      assert.equal(mod.verifyRelease({ tag: 'v5.4.0', version: '5.4.0' }).ok, false);
      resetGh({ viewError: 'HTTP 401: Bad credentials' });
      expectCode(() => mod.verifyRelease({ tag: 'v5.4.0', version: '5.4.0' }), 'GH_FAILED');
      resetGh({ releases: [
        { tag: 'v5.4.0', draft: false, prerelease: false, latest: true, assets: {} },
        { tag: 'v5.4.0', draft: true, prerelease: false, latest: false, assets: {} },
      ] });
      expectCode(() => mod.verifyRelease({ tag: 'v5.4.0', version: '5.4.0' }), 'RELEASE_DUPLICATE');
      const dupRoot = mkdtempSync(join(scratch, 'dup-'));
      for (const p of ['sdk', 'rust', 'desktop'] as Producer[]) produce(join(dupRoot, 'a'), '5.4.0', p);
      expectCode(() => mod.publishRelease({ tag: 'v5.4.0', dir: collect(join(dupRoot, 'a'), join(dupRoot, 'up')), latest: true }), 'RELEASE_DUPLICATE');
      assert.ok(!readGh().calls.some((c) => c[0] === 'release'), 'nothing is written while duplicates exist');
      resetGh({ tags: [] });
      const root = mkdtempSync(join(scratch, 'notag-'));
      produce(join(root, 'a'), '5.4.0', 'sdk');
      const staged = collect(join(root, 'a'), join(root, 'up'));
      expectCode(() => mod.publishRelease({ tag: 'v5.4.0', dir: staged, latest: true }), 'RELEASE_CREATE_FAILED');
    });

    await check('check-needs: every release job must report success', () => {
      assert.equal(mod.checkNeeds({ plan: { result: 'success' }, 'lobby-image': { result: 'success' } }).ok, true);
      const r = mod.checkNeeds({ plan: { result: 'success' }, 'publish-rust': { result: 'failure' }, 'lobby-image': { result: 'skipped' } });
      assert.deepEqual(r.failed, ['publish-rust=failure', 'lobby-image=skipped']);
    });

    // ===========================================================================================
    // 3. Images (fake docker)
    // ===========================================================================================
    const dockerState = join(scratch, 'docker-state.json');
    const dockerScript = join(scratch, 'fake-docker.cjs');
    writeFileSync(dockerScript, FAKE_DOCKER, 'utf8');
    process.env.RELEASE_PLAN_DOCKER_SCRIPT = dockerScript;
    process.env.FAKE_DOCKER_STATE = dockerState;
    const setImages = (images: Record<string, { digest: string; revision?: string; index?: boolean }>, error?: string) =>
      writeFileSync(dockerState, JSON.stringify({ images, error }), 'utf8');
    const [LOBBY, BRIDGE] = mod.RELEASE_IMAGES;

    await check('image-state: absent -> push, same commit -> reuse, other commit -> refuse to overwrite', () => {
      setImages({});
      assert.equal(mod.imagePublishAction({ image: LOBBY, tag: 'v5.1.0', sha: c510 }).action, 'push');
      setImages({ [`${LOBBY}:v5.1.0`]: { digest: digestOf('a'), revision: c510, index: true } });
      assert.equal(mod.imagePublishAction({ image: LOBBY, tag: 'v5.1.0', sha: c510 }).action, 'reuse');
      expectCode(() => mod.imagePublishAction({ image: LOBBY, tag: 'v5.1.0', sha: c520 }), 'IMAGE_TAG_CONFLICT');
      setImages({ [`${LOBBY}:v5.1.0`]: { digest: digestOf('a') } });
      expectCode(() => mod.imagePublishAction({ image: LOBBY, tag: 'v5.1.0', sha: c510 }), 'IMAGE_TAG_CONFLICT');
      setImages({}, 'ERROR: unexpected status from HEAD request: 401 Unauthorized');
      expectCode(() => mod.imagePublishAction({ image: LOBBY, tag: 'v5.1.0', sha: c510 }), 'IMAGE_INSPECT_FAILED');
    });

    await check('image gate: both versioned digests must resolve; latest must match only for the highest release', () => {
      const d4 = digestOf('v5.4.0');
      const d1 = digestOf('v5.1.0');
      setImages({
        [`${LOBBY}:v5.4.0`]: { digest: d4 }, [`${LOBBY}:latest`]: { digest: d4 },
        [`${BRIDGE}:v5.4.0`]: { digest: d4 }, [`${BRIDGE}:latest`]: { digest: d1 },
        [`${LOBBY}:v5.1.0`]: { digest: d1 }, [`${BRIDGE}:v5.1.0`]: { digest: d1 },
      });
      const both = (tag: string, latest: boolean, lobbyDigest = '') =>
        mod.verifyImages({ tag, latest, images: [{ image: LOBBY, expectedDigest: lobbyDigest }, { image: BRIDGE }] });
      const cur = both('v5.4.0', true, d4);
      assert.equal(cur.ok, false, 'bridge latest still points at an older build');
      assert.deepEqual(cur.results[0].problems, []);
      assert.match(cur.results[1].problems[0], /:latest/);
      assert.equal(both('v5.1.0', false).ok, true, 'a backfill only needs the versioned tags');
      assert.equal(both('v5.4.0', true, d1).ok, false, 'digest must equal the one the build reported');
      assert.equal(both('v5.2.0', false).ok, false, 'missing versioned tag');
      assert.equal(mod.imageDigest(`${LOBBY}:v5.9.9`), null);
    });

    // ===========================================================================================
    // 4. Workflow structure
    // ===========================================================================================
    const wfFiles = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));
    const raw: Record<string, string> = {};
    const wf: Record<string, Workflow> = {};
    for (const f of wfFiles) {
      raw[f] = readFileSync(join(WORKFLOWS, f), 'utf8');
      wf[f] = YAML.parse(raw[f]) as Workflow;
    }
    const rel = wf['publish-sdk.yml'];
    const desktop = wf['release-desktop.yml'];
    const IMAGE_WFS = ['publish-lobby-image.yml', 'publish-identity-bridge-image.yml'];

    await check('every workflow parses; deploy.yml, verify.yml and the desktop matrix keep their shape', () => {
      for (const f of wfFiles) assert.ok(wf[f]?.jobs && wf[f].on, `${f} lacks on/jobs`);
      assert.ok('workflow_call' in wf['verify.yml'].on && 'pull_request' in wf['verify.yml'].on);
      assert.ok(wf['deploy.yml'].jobs && (wf['deploy.yml'].on.push as Dict).tags);
      const include = desktop.jobs['build-installers'].strategy?.matrix?.include ?? [];
      assert.deepEqual(include.map((m) => m.target), ['x86_64-pc-windows-msvc', 'aarch64-apple-darwin', 'x86_64-apple-darwin', 'x86_64-unknown-linux-gnu']);
    });

    await check('production deploy requires verified keys for both endpoints before opening SSH', () => {
      const steps = wf['deploy.yml'].jobs.deploy.steps ?? [];
      const pins = steps.find(s => s.name === 'Verify pinned deploy hosts');
      assert.ok(pins?.run && String(pins.env?.PINNED_KNOWN_HOSTS).includes('secrets.SSH_KNOWN_HOSTS'));
      assert.doesNotMatch(raw['deploy.yml'], /ssh-keyscan|StrictHostKeyChecking[ =](?:no|accept-new)/i);
      const targets = steps.filter(s => s.run?.includes('ssh -F '));
      assert.equal(targets.length, 3);
      for (const target of targets) {
        assert.ok(steps.indexOf(pins) < steps.indexOf(target));
        assert.ok(target.run?.includes('ssh -F "$RUNNER_TEMP/aos-ssh/config"'));
      }
      if (process.platform !== 'linux') return; // deploy runs on ubuntu-latest
      const hostKey = join(scratch, 'fixture_host');
      assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey]).status, 0);
      const pub = readFileSync(hostKey + '.pub', 'utf8').trim();
      const website = 'site.invalid ' + pub;
      const lobby = '[lobby.invalid]:2222 ' + pub;
      const checkHosts = (input: string, valid: boolean) => {
        const dir = mkdtempSync(join(scratch, 'host-pins-'));
        const result = spawnSync('bash', ['-c', pins.run!], {
          env: { PATH: process.env.PATH, RUNNER_TEMP: dir, PINNED_KNOWN_HOSTS: input,
            WEBSITE_SSH_HOST: 'site.invalid', WEBSITE_SSH_PORT: '22', LOBBY_SSH_HOST: 'lobby.invalid', LOBBY_SSH_PORT: '2222' },
          encoding: 'utf8',
        });
        assert.equal(result.status, valid ? 0 : 1, result.stderr);
        assert.ok(!(result.stdout + result.stderr).includes(pub.split(' ')[1]));
        if (!valid) return;
        const inspect = spawnSync('ssh', ['-G', '-F', join(dir, 'aos-ssh/config'), 'site.invalid'], { encoding: 'utf8' });
        assert.equal(inspect.status, 0);
        assert.match(inspect.stdout, /^stricthostkeychecking (true|yes)$/m);
        assert.match(inspect.stdout, /^globalknownhostsfile \/dev\/null$/m);
        assert.ok(inspect.stdout.includes('userknownhostsfile ' + join(dir, 'aos-ssh/known_hosts')));
      };
      for (const invalid of ['', website, lobby, '* ' + pub, website + '\nlobby.invalid ' + pub,
        website + '\n[lobby.invalid]:2222 ssh-ed25519 invalid']) checkHosts(invalid, false);
      checkHosts(website + '\n' + lobby, true);
    });

    await check('single release owner: only publish-sdk.yml/github-release writes the GitHub Release', () => {
      for (const f of wfFiles) assert.ok(!/\bgh release (create|upload|edit|delete)\b/.test(raw[f]), `${f} calls gh release directly`);
      const owners: string[] = [];
      for (const f of wfFiles) {
        for (const [id, job] of Object.entries(wf[f].jobs)) {
          for (const st of job.steps ?? []) if (st.run && /release-plan\.mjs publish\b/.test(st.run)) owners.push(`${f}/${id}`);
        }
      }
      assert.deepEqual(owners, ['publish-sdk.yml/github-release']);
      const owner = rel.jobs['github-release'];
      assert.equal(effectivePermissions(rel, owner).contents, 2);
      for (const [id, job] of Object.entries(rel.jobs)) {
        if (id !== 'github-release') assert.ok((effectivePermissions(rel, job).contents ?? 0) < 2, `${id} must not hold contents: write`);
      }
      const dl = owner.steps?.find((s) => s.uses?.startsWith('actions/download-artifact'));
      assert.equal(dl?.with?.pattern, 'release-asset-*');
      assert.ok(owner.steps?.some((s) => s.run?.includes('release-plan.mjs check-staged')));
    });

    await check('order independence: the owner needs every job that stages a release-asset-* artifact', () => {
      const stagers = new Set<string>();
      for (const [id, job] of Object.entries(rel.jobs)) {
        if (job.steps?.some((s) => s.uses?.startsWith('actions/upload-artifact') && String(s.with?.name ?? '').startsWith('release-asset-'))) stagers.add(id);
        if (job.uses === './.github/workflows/release-desktop.yml') {
          const staged = Object.values(desktop.jobs).some((dj) => dj.steps?.some((s) => String(s.with?.name ?? '') === 'release-asset-desktop'));
          if (staged) stagers.add(id);
        }
      }
      assert.deepEqual([...stagers].sort(), ['desktop', 'publish-rust', 'publish-sdks']);
      const needs = needsOf(rel.jobs['github-release']);
      for (const s of stagers) assert.ok(needs.includes(s), `github-release must need ${s}`);
      // every staged artifact fails loudly when empty
      for (const job of [...Object.values(rel.jobs), ...Object.values(desktop.jobs)]) {
        for (const s of job.steps ?? []) {
          if (String(s.with?.name ?? '').startsWith('release-asset-')) assert.equal(s.with?.['if-no-files-found'], 'error');
        }
      }
    });

    await check('Rust job stages the named .crate and no longer skips silently when the release is missing', () => {
      const rust = rel.jobs['publish-rust'];
      const text = JSON.stringify(rust);
      assert.ok(!/gh release/.test(text), 'publish-rust must not touch the release');
      assert.ok(!/release view/.test(text));
      const up = rust.steps?.find((s) => s.with?.name === 'release-asset-crate');
      assert.ok(up, 'publish-rust must stage release-asset-crate');
      assert.ok(String(up.with?.path).endsWith('agent-os-protocol-bridge-${{ needs.plan.outputs.version }}.crate'));
      assert.equal(up.if, undefined, 'staging the crate must not be conditional');
      assert.ok(rust.steps?.some((s) => s.run?.includes('test -f "target/package/agent-os-protocol-bridge-${VERSION}.crate"')));
      // still publishes to crates.io and keeps the polyglot-conformance markers
      assert.ok(raw['publish-sdk.yml'].includes('CARGO_REGISTRY_TOKEN') && raw['publish-sdk.yml'].includes('crates/agent-os-protocol-bridge/'));
    });

    await check('the release passes its secrets to the desktop build and reports missing signing keys', () => {
      const preflight = rel.jobs.plan.steps?.find(s => s.name === 'Check required desktop signing inputs before publication');
      assert.ok(preflight?.run && preflight.env, 'Check signing requirements before any publishing job');
      assert.match(String(preflight.if), /steps\.plan\.outputs\.publish == 'true' && \(?vars\.AGENT_OS_REQUIRE_RELEASE_SIGNING == 'true'/);
      for (const id of ['publish-sdks', 'publish-python', 'publish-rust', 'desktop']) {
        assert.ok([rel.jobs[id].needs].flat().includes('plan'));
      }
      for (const k of ['APPLE_CERTIFICATE', 'APPLE_CERTIFICATE_PASSWORD', 'APPLE_SIGNING_IDENTITY', 'APPLE_ID',
          'APPLE_APP_PASSWORD', 'APPLE_TEAM_ID', 'TAURI_UPDATER_PRIVATE_KEY', 'AGENT_OS_UPDATER_ED25519_PRIVATE_KEY_PEM']) {
        assert.ok(Object.values(preflight.env).some(v => String(v).includes("secrets." + k + " != ''")));
      }
      for (const flag of Object.keys(preflight.env)) assert.ok(preflight.run.includes('$' + flag));
      assert.match(preflight.run, /exit 1/);
      const job = rel.jobs.desktop as Dict;
      assert.equal(job.secrets, 'inherit', 'without secrets: inherit the called desktop workflow signs nothing');
      const steps = desktop.jobs['publish-manifests'].steps ?? [];
      const status = steps.find((s) => s.name === 'Report release signing status');
      assert.ok(status, 'publish-manifests must report the signing status');
      const env = (status.env ?? {}) as Record<string, string>;
      for (const k of ['APPLE_CERTIFICATE', 'TAURI_UPDATER_PRIVATE_KEY', 'AGENT_OS_UPDATER_ED25519_PRIVATE_KEY_PEM']) {
        assert.ok(Object.values(env).some((v) => String(v).includes(`secrets.${k}`)), `signing status checks ${k}`);
      }
      assert.ok(String(env.REQUIRE_SIGNING).includes('vars.AGENT_OS_REQUIRE_RELEASE_SIGNING'));
      assert.ok(/exit 1/.test(String(status.run)) && /DRY_RUN/.test(String(status.run)), 'a required-but-missing key fails a real release');
      const gen = steps.findIndex((s) => String(s.name).startsWith('Generate SHA256SUMS'));
      assert.ok(steps.indexOf(status) < gen, 'reported before the manifests are generated');
    });

    await check('desktop is reusable, never creates the release, and only collects its own installers', () => {
      const on = desktop.on as Dict;
      assert.ok(!('push' in on), 'release-desktop.yml must not run on its own tag trigger');
      const call = on.workflow_call as { inputs: Record<string, { required?: boolean; type: string }> };
      assert.equal(call.inputs.ref.required, true);
      assert.equal(call.inputs.version.required, true);
      assert.equal(call.inputs.dry_run.type, 'boolean');
      const include = desktop.jobs['build-installers'].strategy?.matrix?.include ?? [];
      for (const m of include) assert.ok(String(m.artifact_name).startsWith('desktop-installer-'));
      const dl = desktop.jobs['publish-manifests'].steps?.find((s) => s.uses?.startsWith('actions/download-artifact'));
      assert.equal(dl?.with?.pattern, 'desktop-installer-*', 'an unpatterned download would pull SDK/crate artifacts into SHA256SUMS');
      for (const job of Object.values(desktop.jobs)) {
        for (const s of job.steps ?? []) if (s.uses?.startsWith('actions/checkout')) assert.equal(s.with?.ref, '${{ inputs.ref }}');
      }
      const caller = rel.jobs.desktop;
      assert.equal(caller.with?.ref, '${{ needs.plan.outputs.sha }}');
      assert.equal(caller.with?.version, '${{ needs.plan.outputs.version }}');
    });

    await check('desktop matrix and SDK pack loop match the expected asset manifest', () => {
      const include = desktop.jobs['build-installers'].strategy?.matrix?.include ?? [];
      const produced = new Set<string>();
      for (const m of include) {
        for (const b of String(m.bundles).split(',')) {
          if (mod.NON_ASSET_BUNDLES.includes(b)) continue;
          const inst = mod.DESKTOP_INSTALLERS.find((d) => d.target === m.target && d.bundle === b);
          assert.ok(inst, `matrix bundle ${m.target}/${b} has no entry in the asset manifest`);
          produced.add(`${inst.target}/${inst.bundle}`);
        }
      }
      for (const d of mod.DESKTOP_INSTALLERS) assert.ok(produced.has(`${d.target}/${d.bundle}`), `${d.target}/${d.bundle} is not built by the matrix`);
      const pack = rel.jobs['publish-sdks'].steps?.find((s) => s.run?.includes('npm pack'))?.run ?? '';
      const loop = /for pkg in ([^;]+);/.exec(pack)?.[1].trim().split(/\s+/).map((p) => p.replace(/^packages\//, ''));
      assert.deepEqual(loop, [...mod.SDK_PACKAGES]);
      const stage = desktop.jobs['publish-manifests'].steps?.find((s) => s.run?.includes('mkdir -p release-upload'))?.run ?? '';
      for (const m of mod.DESKTOP_MANIFESTS) assert.ok(stage.includes(`/${m} release-upload/`), `desktop staging misses ${m}`);
    });

    await check('image workflows are reachable via workflow_call from the owner, with the validated tag + commit', () => {
      for (const [jobId, file] of [['lobby-image', IMAGE_WFS[0]], ['identity-bridge-image', IMAGE_WFS[1]]]) {
        const job = rel.jobs[jobId];
        assert.equal(job.uses, `./.github/workflows/${file}`);
        assert.equal(job.with?.tag, '${{ needs.plan.outputs.tag }}');
        assert.equal(job.with?.sha, '${{ needs.plan.outputs.sha }}');
        assert.deepEqual(needsOf(job), ['plan', 'desktop']);
        const on = wf[file].on as Dict;
        const call = on.workflow_call as { inputs: Record<string, { required?: boolean }>; outputs: Dict };
        assert.equal(call.inputs.tag.required, true);
        assert.equal(call.inputs.sha.required, true);
        assert.ok(call.outputs.digest, `${file} must expose the pushed digest`);
        const dispatch = on.workflow_dispatch as { inputs: Record<string, { required?: boolean }> };
        assert.equal(dispatch.inputs.tag.required, true, 'backfill dispatch takes a tag');
        assert.equal(dispatch.inputs.sha.required, false, 'backfill dispatch takes an optional sha');
      }
    });

    await check('no image workflow keys off the release event; the target commit is checked out and verified', () => {
      for (const file of IMAGE_WFS) {
        const on = wf[file].on as Dict;
        assert.ok(!('release' in on), `${file} keeps a release trigger (double publication risk)`);
        assert.ok(!raw[file].includes('github.event.release'), `${file} still reads github.event.release`);
        const steps = wf[file].jobs.container.steps ?? [];
        const target = steps.find((s) => s.id === 'target');
        assert.ok(target?.run?.includes('release-plan.mjs plan --scope image --tag "$INPUT_TAG" --sha'));
        const src = steps.find((s) => s.uses?.startsWith('actions/checkout') && s.with?.path === 'src');
        assert.ok(String(src?.with?.ref).includes('steps.target.outputs.sha'));
        assert.ok(steps.some((s) => s.run?.includes('git -C src rev-parse HEAD')));
        assert.ok(raw[file].includes('org.opencontainers.image.revision=${REVISION}'));
      }
    });

    await check('latest is conditional: one guarded step per image workflow, re-checked after fetching tags', () => {
      for (const file of IMAGE_WFS) {
        assert.ok(!/docker push[^\n]*:latest/.test(raw[file]), `${file} pushes :latest directly`);
        const steps = wf[file].jobs.container.steps ?? [];
        const touching = steps.filter((s) => /:latest/.test(s.run ?? ''));
        assert.equal(touching.length, 1, `${file}: exactly one step may touch :latest`);
        const st = touching[0];
        assert.match(String(st.if), /steps\.target\.outputs\.mode == 'release'/);
        const run = st.run ?? '';
        assert.ok(run.includes('release-plan.mjs latest --tag "$TAG" --fetch'));
        const guard = run.indexOf('if [ "$rc" -eq 0 ]; then');
        const move = run.indexOf(':latest');
        assert.ok(guard >= 0 && guard < move && move < run.indexOf('elif [ "$rc" -eq 1 ]'), 'latest must only move inside the rc==0 branch');
        // The versioned push refuses to overwrite a different build.
        const pub = steps.find((s) => s.id === 'publish');
        assert.ok(pub?.run?.includes('release-plan.mjs image-state'));
        assert.match(String(pub?.if), /mode == 'release'/);
      }
    });

    await check('completeness gate exists, waits for everything, and checks the .crate, installers, SDKs and both image digests', () => {
      const gate = rel.jobs['verify-publication'];
      assert.ok(gate, 'verify-publication job missing');
      const needs = needsOf(gate);
      for (const j of ['plan', 'publish-sdks', 'publish-python', 'publish-rust', 'desktop', 'github-release', 'lobby-image', 'identity-bridge-image']) {
        assert.ok(needs.includes(j), `gate must need ${j}`);
      }
      assert.match(String(gate.if), /!cancelled\(\)/);
      const runs = (gate.steps ?? []).map((s) => s.run ?? '').join('\n');
      assert.ok(runs.includes('release-plan.mjs check-needs'));
      assert.ok(runs.includes('release-plan.mjs verify-release --tag "$TAG" --version "$VERSION"'));
      assert.ok(runs.includes('release-plan.mjs verify-images'));
      for (const image of mod.RELEASE_IMAGES) assert.ok(runs.includes(`--image "${image}=`), `gate must check ${image}`);
      const env = Object.assign({}, ...(gate.steps ?? []).map((s) => s.env ?? {})) as Dict;
      assert.equal(env.VERSION, '${{ needs.plan.outputs.version }}');
      assert.equal(env.LOBBY_DIGEST, '${{ needs.lobby-image.outputs.digest }}');
      const names = mod.expectedAssetNames('9.8.7');
      assert.ok(names.includes('agent-os-protocol-bridge-9.8.7.crate'), 'the gate manifest lists the .crate');
      for (const d of mod.DESKTOP_INSTALLERS) assert.ok(names.includes(d.name('9.8.7')));
    });

    await check('plan is the only tag-push entry point and publishing is gated on its validated output', () => {
      const tagTriggered = wfFiles.filter((f) => {
        const push = (wf[f].on as Dict).push as Dict | undefined;
        return Boolean(push?.tags);
      });
      assert.deepEqual(tagTriggered.sort(), ['deploy.yml', 'publish-sdk.yml']);
      const planRun = rel.jobs.plan.steps?.find((s) => s.id === 'plan')?.run ?? '';
      assert.ok(planRun.includes('release-plan.mjs plan --tag "$GITHUB_REF_NAME" --sha "$GITHUB_SHA"'));
      for (const id of ['github-release', 'lobby-image', 'identity-bridge-image']) {
        assert.equal(rel.jobs[id].if, "needs.plan.outputs.publish == 'true'");
      }
      for (const id of ['publish-sdks', 'publish-python', 'publish-rust']) {
        const pub = (rel.jobs[id].steps ?? []).filter((s) => /npm publish|cargo publish|pypi-publish/.test(`${s.run ?? ''}${s.uses ?? ''}`));
        assert.ok(pub.length > 0);
        for (const s of pub) assert.equal(s.if, "needs.plan.outputs.publish == 'true'", `${id}: ${s.name}`);
        const co = rel.jobs[id].steps?.find((s) => s.uses?.startsWith('actions/checkout'));
        assert.equal(co?.with?.ref, '${{ needs.plan.outputs.sha }}');
      }
      assert.ok(String((rel as Dict).concurrency && (rel.concurrency as Dict).group).startsWith('release-'));
    });

    await check('reusable calls: inputs exist and required ones are passed; caller grants the callee permissions', () => {
      for (const f of wfFiles) {
        for (const [id, job] of Object.entries(wf[f].jobs)) {
          if (!job.uses?.startsWith('./.github/workflows/')) continue;
          const callee = wf[job.uses.slice('./.github/workflows/'.length)];
          assert.ok(callee, `${f}/${id}: ${job.uses} does not exist`);
          assert.ok('workflow_call' in (callee.on as Dict), `${job.uses} does not declare workflow_call`);
          const call = ((callee.on as Dict).workflow_call ?? {}) as { inputs?: Record<string, { required?: boolean }> };
          const declared = call.inputs ?? {};
          for (const k of Object.keys(job.with ?? {})) assert.ok(k in declared, `${f}/${id} passes unknown input ${k}`);
          for (const [k, v] of Object.entries(declared)) if (v.required) assert.ok(job.with && k in job.with, `${f}/${id} misses required input ${k}`);
          const granted = effectivePermissions(wf[f], job);
          const wanted: Record<string, number>[] = [effectivePermissions(callee, {} as Job)];
          for (const cj of Object.values(callee.jobs)) wanted.push(effectivePermissions(callee, cj));
          for (const w of wanted) {
            for (const [k, lvl] of Object.entries(w)) assert.ok((granted[k] ?? 0) >= lvl, `${f}/${id} grants ${k}=${granted[k] ?? 0} but ${job.uses} needs ${lvl}`);
          }
        }
      }
    });

    await check('every needs.<job> reference names a job listed in that job\'s needs', () => {
      for (const f of wfFiles) {
        for (const [id, job] of Object.entries(wf[f].jobs)) {
          const listed = new Set(needsOf(job));
          for (const m of JSON.stringify(job).matchAll(/needs\.([A-Za-z0-9_-]+)\./g)) {
            assert.ok(listed.has(m[1]), `${f}/${id} references needs.${m[1]} without needing it`);
          }
        }
      }
    });

    await check('RELEASING.md documents the pipeline and the v5.1.0–v5.3.0 backfill with exact tags and commits', () => {
      const doc = readFileSync(join(REPO_ROOT, 'RELEASING.md'), 'utf8');
      for (const needle of [
        'release-plan.mjs',
        'verify-publication',
        'docker buildx imagetools inspect',
        'gh workflow run publish-lobby-image.yml --ref main -f tag=v5.1.0 -f sha=397dc287044d37fee1d14698de29533ff964ee53',
        'gh workflow run publish-identity-bridge-image.yml --ref main -f tag=v5.3.0 -f sha=9bfc7ce763b360408c36950793fe6175327afe79',
        '8989888e52389ba9987630cc3f04a2fc48b4e71c',
        'gh release upload "v$v"',
      ]) {
        assert.ok(doc.includes(needle), `RELEASING.md missing: ${needle}`);
      }
      // When the historical tags are fetched locally, the documented SHAs must be what they resolve to.
      for (const [tag, sha] of [['v5.1.0', '397dc287044d37fee1d14698de29533ff964ee53'], ['v5.2.0', '8989888e52389ba9987630cc3f04a2fc48b4e71c'], ['v5.3.0', '9bfc7ce763b360408c36950793fe6175327afe79']]) {
        const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`], { cwd: REPO_ROOT, encoding: 'utf8' });
        if (r.status === 0) assert.equal(r.stdout.trim(), sha, `${tag} resolves to ${r.stdout.trim()}`);
      }
    });

    // ===========================================================================================
    // 5. Phase 47 (E47-07) — Pluggable Windows Authenticode & macOS Developer ID Release Hardening
    // ===========================================================================================
    await check('E47-07: signing preflight enforces Windows Authenticode + macOS before any registry publish', () => {
      const preflight = rel.jobs.plan.steps?.find((s) => s.name === 'Check required desktop signing inputs before publication');
      assert.ok(preflight?.env && preflight.run, 'signing preflight step missing');
      assert.ok(String(preflight.if ?? '').includes('AGENT_OS_REQUIRE_WINDOWS_SIGNING'), 'preflight must honor AGENT_OS_REQUIRE_WINDOWS_SIGNING as well as AGENT_OS_REQUIRE_RELEASE_SIGNING');
      assert.ok('HAS_WINDOWS_SIGNING' in preflight.env, 'preflight must check HAS_WINDOWS_SIGNING');
      assert.ok(String(preflight.env.HAS_WINDOWS_SIGNING).includes('publisher-cert-signtool'), 'must support publisher-cert-signtool');
      assert.ok(String(preflight.env.HAS_WINDOWS_SIGNING).includes('custom-signtool'), 'must support custom-signtool');
      assert.ok(String(preflight.env.HAS_WINDOWS_SIGNING).includes('WINDOWS_CUSTOM_SIGN_ARGV_JSON'), 'must support safe JSON argv custom signer');
      assert.ok(String(preflight.env.HAS_NOTARIZATION).includes('APPLE_API_KEY'), 'must support App Store Connect API Key notarization');
      assert.ok(!String(preflight.env.HAS_WINDOWS_SIGNING).toLowerCase().includes('signpath'), 'SignPath Foundation was declined and must not be wired');
      assert.ok(preflight.run.includes('$HAS_WINDOWS_SIGNING'), 'preflight run must enforce $HAS_WINDOWS_SIGNING');
      const gateRuns = (rel.jobs['verify-publication'].steps ?? []).map((s) => s.run ?? '').join('\n');
      assert.ok(gateRuns.includes('verify-desktop-assets.mjs "${TAG#v}" verify-dl verify-dl/SHA256SUMS.txt'));
    });

    await check('E47-07: verify detached signatures over final installers and keep evidence outside publication', () => {
      const preflight = rel.jobs.plan.steps?.find(s => s.name === 'Check required desktop signing inputs before publication');
      assert.ok(String(preflight?.env?.HAS_TAURI_UPDATER_KEY).includes("secrets.TAURI_UPDATER_PRIVATE_KEY != ''"));
      const steps = desktop.jobs['publish-manifests'].steps ?? [];
      const policy = steps.find(s => s.id === 'signing');
      assert.ok(String(policy?.env?.HAS_TAURI_PUBLIC_KEY).includes("vars.TAURI_UPDATER_PUBLIC_KEY != ''"));
      assert.ok(String(policy?.env?.HAS_TAURI_UPDATER_KEY).includes("secrets.TAURI_UPDATER_PRIVATE_KEY != ''"));
      const verified = steps.findIndex(s => s.run?.includes('node scripts/release/verify-desktop-assets.mjs'));
      const tools = steps.findIndex(s => s.run?.startsWith('bash scripts/release/install-updater-tools.sh'));
      const sign = steps.findIndex(s => s.run?.includes('node scripts/release/sign-updater-artifacts.mjs'));
      const evidence = steps.findIndex(s => s.with?.name === 'desktop-updater-signatures');
      const release = steps.findIndex(s => s.with?.name === 'release-asset-desktop');
      assert.ok(verified >= 0 && verified < tools && tools < sign && sign < evidence && evidence < release);
      for (const i of [tools, sign, evidence]) {
        assert.equal(steps[i].if, "inputs.dry_run == false && steps.signing.outputs.updater == 'true'");
      }
      assert.ok(steps[sign].run?.includes('collected-artifacts release-manifests/SHA256SUMS.txt updater-evidence'));
      assert.ok(String(steps[sign].env?.TAURI_UPDATER_PUBLIC_KEY).includes('vars.TAURI_UPDATER_PUBLIC_KEY'));
      for (const k of ['TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD']) {
        assert.deepEqual(steps.filter(s => s.env?.[k]), [steps[sign]]);
        assert.ok(String(steps[sign].env?.[k]).includes('inputs.dry_run == false && secrets.TAURI_UPDATER_PRIVATE_KEY'));
      }
      assert.equal(steps[evidence].with?.path, 'updater-evidence/');
      assert.equal(steps[evidence].with?.['if-no-files-found'], 'error');
      assert.ok(wf['verify.yml'].jobs.verify.steps?.some(s => s.if === "runner.os == 'Linux'" &&
        s.run?.includes('install-updater-tools.sh') && s.run.includes('test-updater-signatures.sh')));
      assert.ok(policy?.run && policy.env);
      if (process.platform === 'win32') return;
      const script = policy.run.split('missing=()')[0];
      const run = (...enabled: string[]) => {
        const env = Object.fromEntries(Object.keys(policy.env ?? {}).map(k => [k, String(enabled.includes(k))]));
        const output = join(scratch, 'updater-policy-output');
        writeFileSync(output, '');
        const check = spawnSync('bash', ['-eu', '-c', script], { env: { ...env, GITHUB_OUTPUT: output }, encoding: 'utf8' });
        return { status: check.status, output: readFileSync(output, 'utf8').trim() };
      };
      const pair = ['HAS_TAURI_UPDATER_KEY', 'HAS_TAURI_PUBLIC_KEY'];
      for (const option of [...pair, 'HAS_TAURI_PASSWORD', 'REQUIRE_SIGNING']) assert.equal(run(option).status, 1);
      assert.equal(run().output, 'updater=false');
      assert.equal(run(...pair, 'DRY_RUN', 'REQUIRE_SIGNING').output, 'updater=false');
      assert.equal(run(...pair).output, 'updater=true');
      assert.equal(run(...pair, 'REQUIRE_SIGNING').output, 'updater=true');
    });

    await check('E47-07: installer validation precedes publication and standalone dispatch cannot sign', () => {
      assert.deepEqual(needsOf(rel.jobs.desktop), ['plan']);
      for (const job of [rel.jobs.plan, desktop.jobs['build-installers'], desktop.jobs['publish-manifests']]) {
        assert.ok(String(job.environment).includes("'release-signing' || 'desktop-build'"));
      }
      assert.ok(rel.jobs['verify-publication'].steps?.some(s => String(s.env?.STAGED_FEED_SHA).includes('needs.desktop.outputs.feed_sha256')));
      const sourceJobs = [desktop.jobs['build-installers'], desktop.jobs['publish-manifests']];
      for (const job of sourceJobs) {
        const restore = job.steps?.find(s => s.run?.includes('git restore'));
        assert.ok(restore?.if?.includes('inputs.ref != github.sha'));
        assert.ok(restore?.run?.includes('git restore --source="$GITHUB_SHA" --worktree -- scripts/release/'));
      }
      for (const id of ['publish-sdks', 'publish-python', 'publish-rust', 'lobby-image', 'identity-bridge-image']) {
        assert.deepEqual(needsOf(rel.jobs[id]), ['plan', 'desktop'], id);
      }
      assert.ok(needsOf(rel.jobs['github-release']).includes('publish-python'));
      const manifest = desktop.jobs['publish-manifests'].steps?.find(s => s.run?.includes('generate-desktop-release-manifests.mjs'));
      assert.ok(manifest?.run?.includes('verify-desktop-assets.mjs "$VERSION" collected-artifacts release-manifests/SHA256SUMS.txt signing-reports'));

      const steps = desktop.jobs['build-installers'].steps ?? [];
      const guard = steps[0];
      assert.equal(guard.if, 'inputs.dry_run == false');
      const script = guard.run;
      assert.ok(script);
      const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
      if (process.platform !== 'win32' || existsSync(bash)) {
        const sha = 'a'.repeat(40);
        const run = (extra: Record<string, string>) => spawnSync(bash, ['-c', script], {
          env: { ...process.env, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v7.0.0', GITHUB_SHA: sha,
            RELEASE_SHA: sha, RELEASE_VERSION: '7.0.0', DISPATCH_TAG: '', ...extra },
        }).status;
        assert.equal(run({}), 0);
        assert.notEqual(run({ RELEASE_SHA: 'b'.repeat(40) }), 0);
        assert.notEqual(run({ GITHUB_REF: 'refs/tags/v7.0.1' }), 0);
        const dispatch = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' };
        assert.notEqual(run({ ...dispatch, RELEASE_SHA: '', RELEASE_VERSION: '' }), 0);
        assert.equal(run({ ...dispatch, DISPATCH_TAG: 'v7.0.0', GITHUB_SHA: 'c'.repeat(40) }), 0);
        assert.notEqual(run({ ...dispatch, DISPATCH_TAG: 'v7.0.0', GITHUB_REF: 'refs/heads/feature' }), 0);
      }

      const build = steps.find(s => s.run?.includes('SIGN_CFG=$(node'));
      assert.ok(build?.run && build.env);
      assert.ok(String(build.env.APPLE_CERTIFICATE).includes("matrix.os == 'macos-latest'"));
      assert.ok(String(build.env.WINDOWS_CERT_PASSWORD).includes("matrix.os == 'windows-latest'"));
      const source = /SIGN_CFG=\$\(node -e '([\s\S]+?)'\)/.exec(build.run)?.[1];
      assert.ok(source);
      const cwd = join(scratch, 'checkout with spaces', 'apps', 'desktop');
      mkdirSync(cwd, { recursive: true });
      const result = spawnSync(process.execPath, ['-e', source], { cwd, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const { cmd, args } = JSON.parse(result.stdout).bundle.windows.signCommand;
      assert.equal(cmd, 'pwsh');
      assert.equal(args[args.indexOf('-File') + 1], resolve(cwd, '../../scripts/release/sign-windows-authenticode.ps1').replace(/\\/g, '/'));
      assert.equal(args[args.indexOf('-Targets') + 1], '%1');
      assert.ok(args.includes('-RequireSigning'));
    });

    await check('E47-07: exact release installers, checksums and matching per-platform reports', () => {
      const dir = join(scratch, 'release bytes');
      mkdirSync(dir);
      const version = '7.0.0';
      const sums = join(dir, 'SHA256SUMS.txt');
      const lines: string[] = [];
      const files: { file: string; postSha256: string }[] = [];
      const report = (platform: string, data: object) => writeFileSync(join(dir, 'signing-verification-' + platform + '.json'), JSON.stringify({ platform, ...data }));
      for (const installer of mod.DESKTOP_INSTALLERS) {
        const name = installer.name(version);
        const file = name.replace('AgentOS', 'Agent OS Protocol');
        const bytes = 'build fixture ' + name;
        const digest = createHash('sha256').update(bytes).digest('hex');
        writeFileSync(join(dir, name), bytes);
        lines.push(digest + '  ' + name);
        if (installer.bundle === 'dmg') {
          report(installer.target.startsWith('aarch64-') ? 'macos-arm64' : 'macos-x64', { dmgFile: file, dmgSha256: digest });
        } else if (installer.bundle === 'msi' || installer.bundle === 'nsis') {
          files.push({ file, postSha256: digest });
        }
      }
      report('windows-x64', { files });
      const feedPath = join(dir, 'latest.json');
      const env = { ...process.env, AGENT_OS_UPDATER_ED25519_PRIVATE_KEY_PEM: '', STAGED_FEED_SHA: '' };
      const generate = () => {
        const run = spawnSync(process.execPath, [
          join(REPO_ROOT, 'scripts/generate-desktop-release-manifests.mjs'), '--version', version,
          '--artifacts-dir', dir, '--out-dir', dir, '--repo', process.env.GITHUB_REPOSITORY || 'ronnikc/agent-os-protocol',
        ], { encoding: 'utf8', env });
        assert.equal(run.status, 0, run.stderr);
        env.STAGED_FEED_SHA = createHash('sha256').update(readFileSync(feedPath)).digest('hex');
      };
      generate();
      const verify = (entries: string[], withReports = false, failure?: RegExp) => {
        writeFileSync(sums, entries.join('\n') + '\n');
        const run = spawnSync(process.execPath, [
          join(REPO_ROOT, 'scripts/release/verify-desktop-assets.mjs'), version, dir, sums, ...(withReports ? [dir] : []),
        ], { encoding: 'utf8', env });
        if (failure) {
          assert.notEqual(run.status, 0);
          assert.match(run.stderr, failure);
        } else assert.equal(run.status, 0, run.stderr);
      };
      verify(lines);
      verify(lines, true);
      // This test key lives only inside the fixture. The release environment is never read.
      env.AGENT_OS_UPDATER_ED25519_PRIVATE_KEY_PEM = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
      generate();
      verify(lines, true);
      const feed = JSON.parse(readFileSync(feedPath, 'utf8'));
      feed.notes += ' changed';
      writeFileSync(feedPath, JSON.stringify(feed));
      verify(lines, true, /Invalid updater feed signature/);
      verify(lines, false, /Downloaded updater feed differs/);
      env.AGENT_OS_UPDATER_ED25519_PRIVATE_KEY_PEM = '';
      generate();
      verify(lines.map(() => lines[0]), false, /Duplicate installer/);
      verify(lines.slice(1), false, /Missing installer/);
      verify([...lines, lines[0].replace(version, '7.0.1')], false, /unexpected SHA256SUMS/);
      report('windows-x64', { files: files.map(row => ({ ...row, postSha256: '0'.repeat(64) })) });
      verify(lines, true, /Installer changed after verification/);
      report('windows-x64', { files });
      report('macos-arm64', { dmgFile: 'Agent OS Protocol_7.0.0_aarch64.dmg', dmgSha256: '0'.repeat(64) });
      verify(lines, true, /DMG changed after verification/);
      writeFileSync(join(dir, mod.DESKTOP_INSTALLERS[0].name(version)), 'changed after upload');
      verify(lines, false, /Checksum mismatch/);
      writeFileSync(join(dir, 'unplanned.exe'), 'extra');
      verify(lines, false, /Unexpected or missing installer/);
    });

    await check('E47-07: release-desktop.yml signs owned PE/Mach-O + DMG, isolates dry_run secrets & verifies before SHA256SUMS/SBOM/SLSA', () => {
      const winScript = join(REPO_ROOT, 'scripts', 'release', 'sign-windows-authenticode.ps1');
      const macScript = join(REPO_ROOT, 'scripts', 'release', 'verify-macos-signing.sh');
      const entitlementsPlist = join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'entitlements.plist');
      const tauriConf = JSON.parse(readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8')) as {
        bundle?: { macOS?: { entitlements?: string } };
      };
      assert.ok(existsSync(winScript), 'scripts/release/sign-windows-authenticode.ps1 missing');
      assert.ok(existsSync(macScript), 'scripts/release/verify-macos-signing.sh missing');
      assert.ok(existsSync(entitlementsPlist), 'apps/desktop/src-tauri/entitlements.plist missing');
      assert.equal(tauriConf.bundle?.macOS?.entitlements, 'entitlements.plist', 'tauri.conf.json must reference entitlements.plist');

      const winSrc = readFileSync(winScript, 'utf8');
      assert.ok(winSrc.includes('PositionalBinding = $false'), 'Windows signer must disable positional binding');
      assert.ok(!/&\s*cmd(?:\.exe)?\b/i.test(winSrc), 'Windows signer must NEVER execute custom commands via cmd.exe');
      assert.ok(winSrc.includes('verify /pa /all /v /tw'), 'Windows signer must run signtool verify /pa /all /v /tw');
      assert.ok(winSrc.includes('& $signTool verify /pa /all /v /tw $FilePath | Out-Host'), 'diagnostic output must stay out of the result object');
      assert.ok(winSrc.includes('$resolvedSignFiles = @(Resolve-TargetList'), 'single signing target must stay an array');
      assert.ok(winSrc.includes('Get-AuthenticodeSignature'), 'Windows signer must verify Get-AuthenticodeSignature Status == Valid');
      assert.ok(winSrc.includes("'/fd', 'SHA256', '/td', 'SHA256', '/tr'"), 'Windows signer must use RFC 3161 SHA-256 timestamping');
      assert.ok(winSrc.includes('AGENT_OS_REQUIRE_RELEASE_SIGNING'), 'Windows signer must honor AGENT_OS_REQUIRE_RELEASE_SIGNING');

      const macSrc = readFileSync(macScript, 'utf8');
      assert.ok(macSrc.includes('codesign --verify --deep --strict --verbose=2'), 'macOS verifier must run codesign --verify --deep --strict');
      assert.ok(macSrc.includes('Authority=Developer ID Application:'), 'macOS verifier must assert Developer ID Application authority');
      assert.ok(macSrc.includes('EMBEDDED_MACHO_OK'), 'macOS verifier must inspect every embedded Mach-O binary');
      assert.ok(macSrc.includes('xcrun stapler validate'), 'macOS verifier must run xcrun stapler validate');
      assert.ok(macSrc.includes('spctl --assess'), 'macOS verifier must run spctl --assess');
      assert.ok(macSrc.includes('JSON.stringify(doc'), 'macOS verifier must serialize JSON safely via JSON.stringify');

      const buildSteps = desktop.jobs['build-installers'].steps ?? [];
      const buildStep = buildSteps.find((s) => String(s.name ?? '').startsWith('Build Tauri v2 installers'));
      assert.ok(buildStep?.env && buildStep.run, 'Build Tauri v2 installers step missing');
      // Signing keys are supplied only where needed for the final bytes.
      assert.ok(String(buildStep.env.APPLE_CERTIFICATE ?? '').includes('inputs.dry_run == false'), 'APPLE_CERTIFICATE must be gated on dry_run == false');
      assert.ok(!JSON.stringify(buildSteps).includes('TAURI_UPDATER_PRIVATE_KEY'), 'Never supply updater keys to platform builds');
      assert.ok(String(buildStep.env.WINDOWS_CERT_CSP ?? '').includes('WINDOWS_CERT_CSP'), 'WINDOWS_CERT_CSP must be forwarded');
      assert.ok(buildStep.run.includes('signCommand'), 'Windows build must wire Tauri v2 bundle.windows.signCommand to sign agent-os-desktop.exe before packaging');
      assert.ok(buildStep.run.includes('xcrun notarytool submit "$DMG_OUT"') && buildStep.run.includes('xcrun stapler staple "$DMG_OUT"'), 'Signed macOS build must codesign, notarize & staple the outer .dmg');

      const winVerifyStepIdx = buildSteps.findIndex((s) => String(s.name ?? '').includes('Cryptographically verify Windows PE'));
      const macVerifyIdx = buildSteps.findIndex((s) => String(s.run ?? '').includes('verify-macos-signing.sh'));
      const collectIdx = buildSteps.findIndex((s) => s.name === 'Collect installer artifacts');
      assert.ok(winVerifyStepIdx >= 0 && winVerifyStepIdx < collectIdx, 'Windows post-build verification must run BEFORE Collect installer artifacts');
      const winVerifyRun = String(buildSteps[winVerifyStepIdx].run ?? '');
      assert.ok(winVerifyRun.includes('& ./scripts/release/sign-windows-authenticode.ps1 @params'), 'Windows verification must call script in-process with splatted @params (avoiding pwsh -File array bug)');
      assert.ok(winVerifyRun.includes('VerifyOnlyTargets') && winVerifyRun.includes('agent-os-desktop.exe'), 'Windows verification must verify agent-os-desktop.exe + sidecar + MSI + NSIS without re-signing');
      assert.ok(macVerifyIdx >= 0 && macVerifyIdx < collectIdx, 'macOS verification must run BEFORE Collect installer artifacts');

      const pubSteps = desktop.jobs['publish-manifests'].steps ?? [];
      const dlReports = pubSteps.find((s) => String(s.with?.pattern ?? '') === 'desktop-signing-report-*');
      assert.ok(dlReports && dlReports.with?.path === 'signing-reports', 'signing reports must download outside collected-artifacts');
      const statusIdx = pubSteps.findIndex((s) => s.name === 'Report release signing status');
      const sumIdx = pubSteps.findIndex((s) => String(s.name).startsWith('Generate SHA256SUMS'));
      const sbomIdx = pubSteps.findIndex((s) => String(s.name).includes('SBOM'));
      const slsaIdx = pubSteps.findIndex((s) => String(s.uses ?? '').startsWith('actions/attest-build-provenance'));
      assert.ok(statusIdx >= 0 && statusIdx < sumIdx && sumIdx < sbomIdx && sbomIdx < slsaIdx, 'Post-signing ordering: verify -> SHA256SUMS/latest.json -> SBOM -> SLSA');
      const statusRun = String(pubSteps[statusIdx].run ?? '');
      assert.ok(statusRun.includes('signing-verification-windows-x64.json') && statusRun.includes('signing-verification-macos-arm64.json') && statusRun.includes('signing-verification-macos-x64.json'), 'publish-manifests must assert all 3 expected signing reports');
      assert.ok(statusRun.includes('r.verified === true'), 'publish-manifests must verify cryptographic report verified===true, not just secret presence');
      assert.ok(String(pubSteps[sumIdx].env?.AGENT_OS_UPDATER_ED25519_PRIVATE_KEY_PEM ?? '').includes('inputs.dry_run == false'), 'latest.json signing key must be gated on inputs.dry_run == false');
    });

    await check('E47-07: macOS command fixtures require both the Node sidecar and DMG verification', () => {
      if (process.platform === 'win32') return; // these fixtures need executable Unix scripts
      const stage = join(scratch, 'mac verifier');
      const app = join(stage, 'Agent OS Protocol.app');
      const macos = join(app, 'Contents', 'MacOS');
      const tools = join(stage, 'fixture tools');
      const dmg = join(stage, 'Agent OS Protocol_7.0.0_aarch64.dmg');
      const report = join(stage, 'report.json');
      mkdirSync(tools, { recursive: true });
      mkdirSync(macos, { recursive: true });
      writeFileSync(dmg, 'synthetic disk image');
      writeFileSync(join(macos, 'agent-os-desktop'), 'synthetic main');
      const stub = (tool: string, body: string) =>
        writeFileSync(join(tools, tool), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
      stub('spctl', 'exit 0');
      stub('xcrun', 'exit 0');
      stub('file', 'echo Mach-O');
      stub('codesign', [
        'case "$*" in',
        '  *--verify*.dmg) exit "$DMG_STATUS" ;;',
        '  *-dv*) echo "flags=runtime"; echo "Authority=Developer ID Application: Fixture" ;;',
        'esac',
      ].join('\n'));
      const run = (code: number) => spawnSync('bash', [
        join(REPO_ROOT, 'scripts/release/verify-macos-signing.sh'), '--app', app, '--dmg', dmg, '--arch', 'arm64',
        '--developer-id-expected', 'true', '--require-signing', 'true', '--report', report,
      ], { env: { ...process.env, PATH: tools + ':' + process.env.PATH, DMG_STATUS: String(code) }, encoding: 'utf8' });
      const result = () => JSON.parse(readFileSync(report, 'utf8'));
      assert.equal(run(0).status, 1);
      assert.equal(result().checks.nodeSidecar, false);
      writeFileSync(join(macos, 'agent-os-node'), 'synthetic sidecar');
      assert.equal(run(1).status, 1);
      assert.equal(result().checks.dmgSignature, false);
      const ok = run(0);
      assert.equal(ok.status, 0, ok.stderr);
      assert.equal(result().embeddedMachoCount, 2);
      assert.equal(result().verified, true);
    });

    await check('E47-07: zero signing secrets in ANY PR workflow; Windows multi-target + macOS bash dry-run & fail-closed tests pass', () => {
      // Audit EVERY pull_request-triggered workflow in .github/workflows/ for zero signing secrets
      const wfFiles = readdirSync(WORKFLOWS).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));
      const forbiddenSecrets = [
        'WINDOWS_CERT_PFX_BASE64', 'WINDOWS_CERT_PASSWORD', 'WINDOWS_CUSTOM_SIGN_COMMAND',
        'WINDOWS_CUSTOM_SIGN_ARGV_JSON', 'APPLE_CERTIFICATE', 'APPLE_CERTIFICATE_PASSWORD',
        'APPLE_APP_PASSWORD', 'APPLE_API_KEY_P8_BASE64', 'APPLE_API_KEY', 'TAURI_UPDATER_PRIVATE_KEY', 'AGENT_OS_UPDATER_ED25519_PRIVATE_KEY_PEM',
      ];
      for (const f of wfFiles) {
        const content = readFileSync(join(WORKFLOWS, f), 'utf8');
        if (/^\s*pull_request\s*:/m.test(content)) {
          for (const secretName of forbiddenSecrets) {
            assert.ok(!content.includes(secretName), `PR-triggered workflow ${f} must NEVER reference signing secret ${secretName}`);
          }
        }
      }

      // Docs reflect SignPath Foundation declined & publisher-cert evaluation without locking a provider
      const distDoc = readFileSync(join(REPO_ROOT, 'docs', 'phase-5', 'distribution-and-signing.md'), 'utf8');
      assert.ok(distDoc.includes('SignPath Foundation declined'), 'distribution-and-signing.md must reflect SignPath Foundation declined');

      if (process.platform === 'win32') {
        const psExe = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { encoding: 'utf8' }).status === 0 ? 'pwsh' : 'powershell.exe';
        const winScript = join(REPO_ROOT, 'scripts', 'release', 'sign-windows-authenticode.ps1');
        const bin1 = join(scratch, 'AgentOS_6.9.0_x64.msi');
        const bin2 = join(scratch, 'AgentOS_6.9.0_x64-setup.exe');
        const bin3 = join(scratch, 'agent-os-desktop.exe');
        const reportJson = join(scratch, 'win-sign-report.json');
        writeFileSync(bin1, 'MSI-fixture-bytes', 'utf8');
        writeFileSync(bin2, 'NSIS-fixture-bytes', 'utf8');
        writeFileSync(bin3, 'PE-desktop-fixture-bytes', 'utf8');

        // 1) Multi-target splatted in-process dry-run (3 binaries) verifies ALL 3 targets without positional misbinding!
        const psMulti = [
          `$p = @{ Provider = 'none'; DryRun = $true; VerifyOnlyTargets = @('${bin1.replace(/'/g, "''")}', '${bin2.replace(/'/g, "''")}', '${bin3.replace(/'/g, "''")}'); ReportPath = '${reportJson.replace(/'/g, "''")}' }`,
          `& '${winScript.replace(/'/g, "''")}' @p`,
        ].join('; ');
        const okRun = spawnSync(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psMulti], { encoding: 'utf8' });
        assert.equal(okRun.status, 0, `Multi-target dry-run failed: ${okRun.stderr}`);
        const parsed = JSON.parse(readFileSync(reportJson, 'utf8'));
        assert.equal(parsed.mode, 'unsigned');
        assert.equal(parsed.verified, false);
        assert.equal(parsed.files.length, 3, `Expected all 3 targets in report, got ${parsed.files.length}`);
        assert.equal(parsed.timestampUrl, 'http://timestamp.digicert.com', 'TimestampUrl must not be corrupted by target array elements');
        assert.equal(parsed.expectedPublisher, null, 'ExpectedPublisher must not be corrupted by target array elements');
        for (const entry of parsed.files) {
          assert.equal(entry.preSha256, entry.postSha256);
        }

        const single = spawnSync(
          psExe,
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', winScript, '-Provider', 'none', '-DryRun', '-Targets', bin1, '-ReportPath', reportJson],
          { encoding: 'utf8' },
        );
        assert.equal(single.status, 0, single.stderr);
        const one = JSON.parse(readFileSync(reportJson, 'utf8'));
        assert.equal(one.files.length, 1);
        assert.equal(one.files[0].postSha256, createHash('sha256').update(readFileSync(bin1)).digest('hex'));

        // 2) Negative control: -RequireSigning with -Provider none (no -DryRun) MUST fail closed!
        const failRun = spawnSync(
          psExe,
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', winScript, '-Provider', 'none', '-RequireSigning', '-Targets', bin1, '-ReportPath', reportJson],
          { encoding: 'utf8' },
        );
        assert.notEqual(failRun.status, 0, 'RequireSigning with provider=none must fail closed');

        // 3) Negative control: partial missing target glob pattern MUST fail closed (never silently drop *-setup.exe)!
        const psMissing = [
          `$p = @{ Provider = 'none'; DryRun = $true; VerifyOnlyTargets = @('${bin1.replace(/'/g, "''")}', '${join(scratch, 'does-not-exist-*.exe').replace(/'/g, "''")}'); ReportPath = '${reportJson.replace(/'/g, "''")}' }`,
          `& '${winScript.replace(/'/g, "''")}' @p`,
        ].join('; ');
        const missingRun = spawnSync(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psMissing], { encoding: 'utf8' });
        assert.notEqual(missingRun.status, 0, 'Missing target glob pattern must fail closed even when other patterns match');
      }

      // 4) Bash syntax + spaces-in-path fixture verification for verify-macos-signing.sh (runs on Linux/macOS & Windows Git Bash)
      const bashExe = process.platform === 'win32'
        ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find((p) => existsSync(p))
        : 'bash';
      if (bashExe) {
        const macScript = join(REPO_ROOT, 'scripts', 'release', 'verify-macos-signing.sh');
        const syntax = spawnSync(bashExe, ['-n', macScript], { encoding: 'utf8' });
        assert.equal(syntax.status, 0, `verify-macos-signing.sh syntax error: ${syntax.stderr}`);

        const spacedDir = join(scratch, 'Agent OS Protocol Stage');
        const fakeApp = join(spacedDir, 'Agent OS Protocol.app');
        const fakeDmg = join(spacedDir, 'Agent OS Protocol_6.9.0_aarch64.dmg');
        const macReport = join(spacedDir, 'macos report.json');
        mkdirSync(fakeApp, { recursive: true });
        writeFileSync(fakeDmg, 'DMG-fixture-bytes', 'utf8');

        const adHocRun = spawnSync(
          bashExe,
          [macScript, '--app', fakeApp, '--dmg', fakeDmg, '--arch', 'arm64', '--developer-id-expected', 'false', '--require-signing', 'false', '--report', macReport],
          { encoding: 'utf8' },
        );
        assert.equal(adHocRun.status, 0, `verify-macos-signing.sh ad-hoc fixture failed: ${adHocRun.stderr}`);
        const macDoc = JSON.parse(readFileSync(macReport, 'utf8'));
        assert.equal(macDoc.mode, 'ad-hoc-unsigned-dmg');
        assert.equal(macDoc.verified, false);
        assert.equal(macDoc.dmgFile, 'Agent OS Protocol_6.9.0_aarch64.dmg');
        assert.match(macDoc.dmgSha256, /^[0-9a-f]{64}$/);

        // Negative control: --require-signing true on ad-hoc fixture MUST fail closed!
        const macFail = spawnSync(
          bashExe,
          [macScript, '--app', fakeApp, '--dmg', fakeDmg, '--arch', 'arm64', '--developer-id-expected', 'false', '--require-signing', 'true', '--report', macReport],
          { encoding: 'utf8' },
        );
        assert.notEqual(macFail.status, 0, 'verify-macos-signing.sh must fail closed when --require-signing true on unverified DMG');
      }
    });
  } finally {
    if (savedEnv.gh === undefined) delete process.env.RELEASE_PLAN_GH_SCRIPT;
    else process.env.RELEASE_PLAN_GH_SCRIPT = savedEnv.gh;
    if (savedEnv.docker === undefined) delete process.env.RELEASE_PLAN_DOCKER_SCRIPT;
    else process.env.RELEASE_PLAN_DOCKER_SCRIPT = savedEnv.docker;
    if (existsSync(scratch)) rmSync(scratch, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
