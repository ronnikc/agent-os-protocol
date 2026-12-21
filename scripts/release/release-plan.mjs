#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Release plan: the decision logic behind `.github/workflows/publish-sdk.yml` (the release
 * owner) and the two GHCR image workflows. Dependency-free, so a workflow can run it straight
 * from a checkout without `npm ci`.
 *
 * What it decides:
 *  - Tag policy. Only strict `vX.Y.Z` tags are published. The tag must exist and resolve to the
 *    exact commit the caller names, and the version files at that commit must carry the same
 *    version. Pre-release and build-metadata tags are refused.
 *  - `latest`. A tag is "latest" only when it is the highest strict-semver tag in the repository
 *    (pre-releases excluded). A rerun of the newest tag keeps `latest`; a backfill of an older
 *    tag never moves it.
 *  - The expected release-asset manifest: every SDK tarball, the Rust `.crate`, every desktop
 *    installer the release-desktop matrix produces, and the desktop package-manager manifests.
 *
 * What it does (through the `gh` and `docker` CLIs):
 *  - `publish`: the single owner of the GitHub Release. It creates the release once and uploads
 *    with `--clobber`, so reruns are idempotent and never create a second release.
 *  - `verify-release` / `verify-images`: the completeness gate.
 *  - `image-state`: whether an image version tag is absent, already built from the same commit
 *    (reuse it), or built from a different commit (refuse to overwrite it).
 *
 * Test seams (used only by agent-os/scripts/verify-release-workflows.ts):
 *   RELEASE_PLAN_GH_SCRIPT      a Node script run in place of the `gh` CLI
 *   RELEASE_PLAN_DOCKER_SCRIPT  a Node script run in place of the `docker` CLI
 */

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------------------------
// Constants: what a release contains
// ---------------------------------------------------------------------------------------------

/** Standalone SDK packages packed to `.tgz` by publish-sdk.yml (directory under packages/). */
export const SDK_PACKAGES = Object.freeze([
  'protocol-core',
  'lobby-client',
  'concordium-commerce',
  'local-wallet',
  'governance-bridge',
  'conformance',
  'pq-crypto',
]);

export const NPM_SCOPE = '@agent-os-protocol';
export const RUST_CRATE = 'agent-os-protocol-bridge';
export const RUST_CRATE_DIR = 'sdks/rust/agent-os-bridge';

/**
 * Desktop installers per release-desktop.yml matrix target and Tauri bundle. Names are what
 * the "Collect installer artifacts" step produces ("Agent OS Protocol" -> "AgentOS").
 * The `app` bundle is an intermediate macOS `.app` directory and is not a release asset.
 */
export const DESKTOP_INSTALLERS = Object.freeze([
  { target: 'x86_64-pc-windows-msvc', bundle: 'msi', name: (v) => `AgentOS_${v}_x64_en-US.msi` },
  { target: 'x86_64-pc-windows-msvc', bundle: 'nsis', name: (v) => `AgentOS_${v}_x64-setup.exe` },
  { target: 'aarch64-apple-darwin', bundle: 'dmg', name: (v) => `AgentOS_${v}_aarch64.dmg` },
  { target: 'x86_64-apple-darwin', bundle: 'dmg', name: (v) => `AgentOS_${v}_x64.dmg` },
  { target: 'x86_64-unknown-linux-gnu', bundle: 'appimage', name: (v) => `AgentOS_${v}_amd64.AppImage` },
  { target: 'x86_64-unknown-linux-gnu', bundle: 'deb', name: (v) => `AgentOS_${v}_amd64.deb` },
]);
export const NON_ASSET_BUNDLES = Object.freeze(['app']);

/** Files the desktop publish-manifests job stages next to the installers. */
export const DESKTOP_MANIFESTS = Object.freeze([
  'SHA256SUMS.txt',
  'latest.json',
  'agent-os-sbom.cdx.json',
  'agent-os.rb',
  'RonniKC.AgentOSProtocol.yaml',
  'agent-os.json',
]);

/** GHCR images published for every release. */
export const RELEASE_IMAGES = Object.freeze([
  'ghcr.io/ronnikc/agent-os-protocol-lobby',
  'ghcr.io/ronnikc/agent-os-concordium-identity-bridge',
]);

export const REVISION_LABEL = 'org.opencontainers.image.revision';

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

export class ReleasePlanError extends Error {
  /** @param {string} code @param {string} message @param {Record<string, unknown>} [details] */
  constructor(code, message, details = {}) {
    super(`${code}: ${message}`);
    this.name = 'ReleasePlanError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------------------------
// Tag policy
// ---------------------------------------------------------------------------------------------

const NUM = '(0|[1-9]\\d*)';
const STRICT_TAG_RE = new RegExp(`^v${NUM}\\.${NUM}\\.${NUM}$`);
const IDENT = '(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)';
const SEMVER_TAG_RE = new RegExp(
  `^v${NUM}\\.${NUM}\\.${NUM}(?:-(${IDENT}(?:\\.${IDENT})*))?(?:\\+([0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*))?$`,
);
const FULL_SHA_RE = /^[0-9a-f]{40}$/;

/** @returns {'release' | 'prerelease' | 'invalid'} */
export function classifyTag(tag) {
  if (typeof tag !== 'string') return 'invalid';
  if (STRICT_TAG_RE.test(tag)) return 'release';
  if (SEMVER_TAG_RE.test(tag)) return 'prerelease';
  return 'invalid';
}

/** Parses a strict release tag or throws TAG_INVALID / TAG_PRERELEASE. */
export function parseReleaseTag(tag) {
  const kind = classifyTag(tag);
  if (kind === 'prerelease') {
    throw new ReleasePlanError(
      'TAG_PRERELEASE',
      `${JSON.stringify(tag)} carries pre-release or build metadata; only strict vX.Y.Z tags are published`,
    );
  }
  if (kind === 'invalid') {
    throw new ReleasePlanError('TAG_INVALID', `${JSON.stringify(tag)} is not a strict vX.Y.Z semver tag`);
  }
  const m = STRICT_TAG_RE.exec(tag);
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return { tag, version: `${major}.${minor}.${patch}`, major, minor, patch };
}

/** Numeric semver comparison of two strict tags (or versions). */
export function compareReleaseTags(a, b) {
  const pa = parseReleaseTag(a.startsWith('v') ? a : `v${a}`);
  const pb = parseReleaseTag(b.startsWith('v') ? b : `v${b}`);
  return pa.major - pb.major || pa.minor - pb.minor || pa.patch - pb.patch;
}

/** Highest strict release tag in a list; pre-releases and non-semver tags are ignored. */
export function highestReleaseTag(tags) {
  let best = null;
  for (const t of tags) {
    if (classifyTag(t) !== 'release') continue;
    if (best === null || compareReleaseTags(t, best) > 0) best = t;
  }
  return best;
}

/**
 * `latest` moves only forward: true only when `tag` is the highest strict release tag among
 * `existingTags` (plus `tag` itself).
 */
export function decideLatest(tag, existingTags) {
  parseReleaseTag(tag);
  const highest = highestReleaseTag([...existingTags, tag]);
  const latest = highest === tag;
  return {
    latest,
    highest,
    reason: latest
      ? `${tag} is the highest released version`
      : `${tag} is older than ${highest}; latest stays on ${highest}`,
  };
}

// ---------------------------------------------------------------------------------------------
// Git access (real git; the repository is an explicit argument)
// ---------------------------------------------------------------------------------------------

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) throw new ReleasePlanError('GIT_UNAVAILABLE', r.error.message);
  return { status: r.status ?? 1, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim() };
}

export function listTags(cwd) {
  const r = git(['tag', '--list', 'v*'], cwd);
  if (r.status !== 0) throw new ReleasePlanError('GIT_FAILED', `git tag --list failed: ${r.stderr}`);
  return r.stdout ? r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
}

/** Commit a tag points to (annotated tags are peeled). */
export function resolveTagCommit(tag, cwd) {
  const r = git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`], cwd);
  if (r.status !== 0 || !FULL_SHA_RE.test(r.stdout)) {
    throw new ReleasePlanError('TAG_NOT_FOUND', `tag ${tag} does not exist in this repository (fetch tags first)`);
  }
  return r.stdout;
}

export function fetchTags(cwd) {
  const r = git(['fetch', '--force', '--tags', '--quiet', 'origin'], cwd);
  if (r.status !== 0) throw new ReleasePlanError('GIT_FETCH_FAILED', `git fetch --tags failed: ${r.stderr}`);
}

function showFile(sha, path, cwd) {
  const r = git(['show', `${sha}:${path}`], cwd);
  if (r.status !== 0) {
    throw new ReleasePlanError('VERSION_FILE_MISSING', `${path} does not exist at ${sha.slice(0, 12)}`);
  }
  return r.stdout;
}

function jsonVersion(text, path) {
  try {
    return String(JSON.parse(text).version ?? '');
  } catch {
    throw new ReleasePlanError('VERSION_FILE_INVALID', `${path} is not valid JSON`);
  }
}

/** First `version = "x"` line inside the named TOML table. */
function tomlVersion(text, table) {
  let inTable = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^\[.*\]$/.test(line)) {
      inTable = line === `[${table}]`;
      continue;
    }
    if (inTable) {
      const m = /^version\s*=\s*"([^"]+)"/.exec(line);
      if (m) return m[1];
    }
  }
  return '';
}

/** Version-bearing files checked for each plan scope. */
export function versionFiles(scope) {
  const files = [{ path: 'package.json', read: jsonVersion }];
  if (scope === 'release') {
    for (const pkg of SDK_PACKAGES) files.push({ path: `packages/${pkg}/package.json`, read: jsonVersion });
    files.push({ path: `${RUST_CRATE_DIR}/Cargo.toml`, read: (t) => tomlVersion(t, 'package') });
    files.push({ path: 'apps/desktop/src-tauri/tauri.conf.json', read: jsonVersion });
    files.push({ path: 'sdks/python/agent_os_bridge/pyproject.toml', read: (t) => tomlVersion(t, 'project') });
  }
  return files;
}

// ---------------------------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------------------------

/**
 * Validates a release target and decides `latest`.
 *  scope 'release' — the full release (all version files must match; asset manifest returned).
 *  scope 'image'   — an image build/backfill (root package.json must match).
 * `sha` is optional; when given it must be the full 40-hex commit the tag resolves to.
 */
export function planRelease({ tag, sha = '', scope = 'release', cwd = process.cwd() }) {
  if (scope !== 'release' && scope !== 'image') {
    throw new ReleasePlanError('SCOPE_INVALID', `unknown scope ${JSON.stringify(scope)}`);
  }
  const parsed = parseReleaseTag(tag);
  const wanted = String(sha ?? '').trim().toLowerCase();
  if (wanted && !FULL_SHA_RE.test(wanted)) {
    throw new ReleasePlanError('SHA_INVALID', `sha must be a full 40-character commit id, got ${JSON.stringify(sha)}`);
  }
  const commit = resolveTagCommit(tag, cwd);
  if (wanted && wanted !== commit) {
    throw new ReleasePlanError(
      'TAG_SHA_MISMATCH',
      `tag ${tag} resolves to ${commit}, not the requested ${wanted}`,
      { tagCommit: commit, requested: wanted },
    );
  }
  const mismatches = [];
  for (const f of versionFiles(scope)) {
    const found = f.read(showFile(commit, f.path, cwd), f.path);
    if (found !== parsed.version) mismatches.push(`${f.path}=${found || '(none)'}`);
  }
  if (mismatches.length) {
    throw new ReleasePlanError(
      'VERSION_MISMATCH',
      `tag ${tag} expects version ${parsed.version} at ${commit.slice(0, 12)}, found ${mismatches.join(', ')}`,
      { mismatches },
    );
  }
  const decision = decideLatest(tag, listTags(cwd));
  return {
    publish: true,
    scope,
    tag,
    version: parsed.version,
    sha: commit,
    latest: decision.latest,
    highest: decision.highest,
    latestReason: decision.reason,
    assets: scope === 'release' ? expectedAssetNames(parsed.version) : [],
  };
}

/** Build-only plan for a branch dispatch (nothing is published). */
export function planDryRun({ sha, cwd = process.cwd() }) {
  const commit = String(sha ?? '').trim().toLowerCase();
  if (!FULL_SHA_RE.test(commit)) {
    throw new ReleasePlanError('SHA_INVALID', `sha must be a full 40-character commit id, got ${JSON.stringify(sha)}`);
  }
  const version = jsonVersion(showFile(commit, 'package.json', cwd), 'package.json');
  return {
    publish: false,
    scope: 'release',
    tag: '',
    version,
    sha: commit,
    latest: false,
    highest: highestReleaseTag(listTags(cwd)),
    latestReason: 'dry run: nothing is published',
    assets: expectedAssetNames(version),
  };
}

// ---------------------------------------------------------------------------------------------
// Asset manifest
// ---------------------------------------------------------------------------------------------

/** @returns {{ name: string, producer: 'sdk' | 'rust' | 'desktop' }[]} */
export function expectedReleaseAssets(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new ReleasePlanError('VERSION_INVALID', `expected X.Y.Z, got ${JSON.stringify(version)}`);
  }
  const assets = [];
  for (const pkg of SDK_PACKAGES) assets.push({ name: `agent-os-protocol-${pkg}-${version}.tgz`, producer: 'sdk' });
  assets.push({ name: `${RUST_CRATE}-${version}.crate`, producer: 'rust' });
  for (const inst of DESKTOP_INSTALLERS) assets.push({ name: inst.name(version), producer: 'desktop' });
  for (const name of DESKTOP_MANIFESTS) assets.push({ name, producer: 'desktop' });
  return assets;
}

export function expectedAssetNames(version) {
  return expectedReleaseAssets(version).map((a) => a.name).sort();
}

/**
 * Pure read-only release rehearsal inventory for a candidate version.
 * Never tags, pushes, mutates GitHub Releases, or invokes any publishing endpoint.
 */
export function buildRehearsalInventory(version) {
  const assets = expectedReleaseAssets(version);
  return {
    schema: 'agent-os-release-rehearsal/v1',
    version,
    tag: `v${version}`,
    rehearsal: true,
    publishingEndpointCalled: false,
    expectedAssetCount: assets.length,
    assets: assets.sort((a, b) => a.name.localeCompare(b.name)),
    channels: {
      npm: SDK_PACKAGES.map((pkg) => `${NPM_SCOPE}/${pkg}@${version}`),
      pypi: [`agent-os-bridge==${version}`],
      cratesIo: [`${RUST_CRATE}==${version}`],
      go: [
        `github.com/ronnikc/agent-os-protocol/sdks/go/agentosbridge@v${version}`,
        `github.com/ronnikc/agent-os-protocol/sdks/go/agentosbridge-concordium@v${version}`,
        `github.com/ronnikc/agent-os-protocol/sdks/go/agentosbridge-pq@v${version}`,
      ],
      ghcr: RELEASE_IMAGES.map((img) => `${img}:v${version}`),
      desktopTargets: [...new Set(DESKTOP_INSTALLERS.map((d) => d.target))],
    },
    manifests: [...DESKTOP_MANIFESTS],
    license: 'Apache-2.0',
  };
}

export function diffAssets(expected, actual) {
  const have = new Set(actual);
  const want = new Set(expected);
  return {
    missing: [...want].filter((n) => !have.has(n)).sort(),
    unexpected: [...have].filter((n) => !want.has(n)).sort(),
  };
}

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => statSync(join(dir, n)).isFile())
    .sort();
}

/** The staged upload directory must hold exactly the expected manifest. */
export function checkStaged({ dir, version }) {
  const names = listFiles(dir);
  const { missing, unexpected } = diffAssets(expectedAssetNames(version), names);
  if (missing.length) {
    throw new ReleasePlanError('STAGED_ASSETS_MISSING', `missing from ${dir}: ${missing.join(', ')}`, { missing });
  }
  if (unexpected.length) {
    throw new ReleasePlanError('STAGED_ASSETS_UNEXPECTED', `not in the manifest: ${unexpected.join(', ')}`, { unexpected });
  }
  return { files: names };
}

// ---------------------------------------------------------------------------------------------
// gh / docker runners (injectable for the verification suite)
// ---------------------------------------------------------------------------------------------

function runTool(kind, args) {
  const script = process.env[kind === 'gh' ? 'RELEASE_PLAN_GH_SCRIPT' : 'RELEASE_PLAN_DOCKER_SCRIPT'];
  const [cmd, pre] = script ? [process.execPath, [script]] : [kind, []];
  const r = spawnSync(cmd, [...pre, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) throw new ReleasePlanError(`${kind.toUpperCase()}_UNAVAILABLE`, `${kind}: ${r.error.message}`);
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function mustRun(kind, args, code) {
  const r = runTool(kind, args);
  if (r.status !== 0) {
    throw new ReleasePlanError(code, `${kind} ${args.slice(0, 3).join(' ')} failed: ${r.stderr.trim() || r.stdout.trim()}`);
  }
  return r;
}

/**
 * Release for a tag (drafts included) or null when none exists. Uses the REST list endpoint,
 * which also returns drafts to a token with push access, and fails closed on any gh error or
 * when several releases share the tag.
 */
export function releaseState(tag) {
  parseReleaseTag(tag); // also guarantees the tag is safe to embed in the jq filter
  const jq = `.[] | select(.tag_name == "${tag}") | {tag_name, draft, prerelease, assets: [.assets[].name]}`;
  const r = runTool('gh', ['api', '--paginate', 'repos/{owner}/{repo}/releases?per_page=100', '--jq', jq]);
  if (r.status !== 0) {
    throw new ReleasePlanError('GH_FAILED', `listing releases for ${tag} failed: ${r.stderr.trim()}`);
  }
  const rows = r.stdout.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
  if (rows.length === 0) return null;
  if (rows.length > 1) {
    throw new ReleasePlanError('RELEASE_DUPLICATE', `${rows.length} releases share the tag ${tag}; delete the extra drafts first`);
  }
  const [j] = rows;
  return {
    tag: j.tag_name,
    draft: Boolean(j.draft),
    prerelease: Boolean(j.prerelease),
    assets: (j.assets ?? []).map(String).sort(),
  };
}

/**
 * The single owner of the GitHub Release. Creates it once (never a second one) and uploads
 * every staged file with --clobber, so a rerun or a leftover draft converges to the same state.
 */
export function publishRelease({ tag, dir, latest, title }) {
  parseReleaseTag(tag);
  const files = listFiles(dir).map((n) => resolve(dir, n));
  if (!files.length) throw new ReleasePlanError('STAGED_EMPTY', `nothing staged in ${dir}`);
  const steps = [];
  let created = false;
  if (releaseState(tag) === null) {
    const r = runTool('gh', [
      'release', 'create', tag, ...files,
      '--verify-tag',
      '--title', title ?? `Agent OS Protocol ${tag}`,
      '--generate-notes',
      `--latest=${latest ? 'true' : 'false'}`,
    ]);
    if (r.status === 0) {
      created = true;
      steps.push('created');
    } else if (releaseState(tag) === null) {
      throw new ReleasePlanError('RELEASE_CREATE_FAILED', `gh release create ${tag} failed: ${r.stderr.trim()}`);
    } else {
      steps.push('create-raced'); // another actor created it (or a partial create left a draft)
    }
  }
  if (!created) {
    mustRun('gh', ['release', 'upload', tag, ...files, '--clobber'], 'RELEASE_UPLOAD_FAILED');
    steps.push('uploaded');
  }
  const edit = ['release', 'edit', tag, '--draft=false', '--prerelease=false'];
  if (latest) edit.push('--latest');
  mustRun('gh', edit, 'RELEASE_EDIT_FAILED');
  steps.push('finalized');
  return { tag, created, steps, files: files.length };
}

/** Completeness gate for the GitHub Release. */
export function verifyRelease({ tag, version }) {
  const state = releaseState(tag);
  const problems = [];
  const expected = expectedAssetNames(version);
  if (!state) {
    problems.push(`release ${tag} does not exist`);
    return { ok: false, problems, missing: expected, unexpected: [] };
  }
  if (state.draft) problems.push(`release ${tag} is still a draft`);
  if (state.prerelease) problems.push(`release ${tag} is marked as a pre-release`);
  const { missing, unexpected } = diffAssets(expected, state.assets);
  if (missing.length) problems.push(`missing assets: ${missing.join(', ')}`);
  return { ok: problems.length === 0, problems, missing, unexpected };
}

// --- images --------------------------------------------------------------------------------

function imagetools(ref, format) {
  const r = runTool('docker', ['buildx', 'imagetools', 'inspect', ref, '--format', format]);
  if (r.status !== 0) {
    if (/not found|manifest unknown|name unknown/i.test(r.stderr)) return null;
    throw new ReleasePlanError('IMAGE_INSPECT_FAILED', `inspect ${ref} failed: ${r.stderr.trim()}`);
  }
  return JSON.parse(r.stdout);
}

/** Manifest digest of `image:tag`, or null when the tag does not exist. */
export function imageDigest(ref) {
  const manifest = imagetools(ref, '{{json .Manifest}}');
  if (!manifest) return null;
  const digest = String(manifest.digest ?? '');
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new ReleasePlanError('IMAGE_DIGEST_INVALID', `${ref} returned no sha256 digest`);
  }
  return digest;
}

/** org.opencontainers.image.revision of `ref` (null when absent). */
export function imageRevision(ref) {
  const image = imagetools(ref, '{{json .Image}}');
  if (!image) return null;
  const configs = image.config || image.architecture ? [image] : Object.values(image);
  const revisions = new Set();
  for (const c of configs) {
    const rev = c?.config?.Labels?.[REVISION_LABEL];
    if (rev) revisions.add(String(rev));
  }
  if (revisions.size > 1) {
    throw new ReleasePlanError('IMAGE_REVISION_AMBIGUOUS', `${ref} has several revisions: ${[...revisions].join(', ')}`);
  }
  return revisions.size ? [...revisions][0] : '';
}

/**
 * What to do with `image:tag` before pushing a build of `sha`:
 *  push  — the tag does not exist yet;
 *  reuse — it exists and was built from the same commit (idempotent rerun);
 *  conflict (throws) — it exists and was built from another commit; never overwrite it.
 */
export function imagePublishAction({ image, tag, sha }) {
  parseReleaseTag(tag);
  const rev = imageRevision(`${image}:${tag}`);
  if (rev === null) return { action: 'push' };
  if (rev === sha) return { action: 'reuse' };
  throw new ReleasePlanError(
    'IMAGE_TAG_CONFLICT',
    `${image}:${tag} already exists with revision ${rev || '(unlabelled)'}; refusing to overwrite it with ${sha}`,
  );
}

/**
 * Completeness gate for images: every versioned tag resolves (to the expected digest when
 * given) and, when `latest` is true, `:latest` points at that same digest.
 */
export function verifyImages({ tag, images, latest }) {
  parseReleaseTag(tag);
  const results = [];
  for (const { image, expectedDigest } of images) {
    const problems = [];
    const digest = imageDigest(`${image}:${tag}`);
    if (!digest) problems.push(`${image}:${tag} does not exist`);
    else if (expectedDigest && digest !== expectedDigest) {
      problems.push(`${image}:${tag} is ${digest}, expected ${expectedDigest}`);
    }
    let latestDigest = null;
    if (latest && digest) {
      latestDigest = imageDigest(`${image}:latest`);
      if (latestDigest !== digest) problems.push(`${image}:latest is ${latestDigest ?? '(absent)'}, expected ${digest}`);
    }
    results.push({ image, digest, latestDigest, problems });
  }
  return { ok: results.every((r) => r.problems.length === 0), results };
}

/** Every needed job of the gate must have succeeded (input: toJSON(needs)). */
export function checkNeeds(needs) {
  const failed = Object.entries(needs ?? {})
    .filter(([, v]) => v?.result !== 'success')
    .map(([k, v]) => `${k}=${v?.result ?? 'unknown'}`);
  return { ok: failed.length === 0, failed };
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { _: [], image: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = (eq > 0 ? a.slice(2, eq) : a.slice(2));
    let value;
    if (eq > 0) value = a.slice(eq + 1);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) value = argv[++i];
    else value = 'true';
    if (key === 'image') out.image.push(value);
    else out[key] = value;
  }
  return out;
}

function writeOutputs(file, values) {
  if (!file) return;
  const lines = Object.entries(values).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
  appendFileSync(file, `${lines.join('\n')}\n`, 'utf8');
}

function bool(v) {
  return v === true || v === 'true';
}

const USAGE = `usage: release-plan.mjs <command> [options]
  plan           --tag vX.Y.Z [--sha <40-hex>] [--scope release|image] [--repo dir] [--github-output file]
                 (no --tag: build-only plan of --sha)
  latest         --tag vX.Y.Z [--fetch] [--repo dir]          exit 0 = latest, 1 = not latest
  manifest       --version X.Y.Z
  rehearsal      --version X.Y.Z                              read-only JSON channel inventory (never publishes)
  check-staged   --version X.Y.Z --dir <staging dir>
  publish        --tag vX.Y.Z --dir <staging dir> --latest true|false [--title text]
  verify-release --tag vX.Y.Z --version X.Y.Z
  image-state    --image <ref> --tag vX.Y.Z --sha <40-hex> [--github-output file]
  image-digest   --image <ref> --tag <tag>
  verify-images  --tag vX.Y.Z --image <ref>[=sha256:...] ... [--fetch] [--repo dir]
  check-needs    (reads toJSON(needs) from $NEEDS_JSON)`;

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const cmd = args._[0];
  const repo = resolve(args.repo ?? process.cwd());
  switch (cmd) {
    case 'plan': {
      const plan = args.tag
        ? planRelease({ tag: args.tag, sha: args.sha ?? '', scope: args.scope ?? 'release', cwd: repo })
        : planDryRun({ sha: args.sha ?? '', cwd: repo });
      writeOutputs(args['github-output'], {
        publish: String(plan.publish),
        tag: plan.tag,
        version: plan.version,
        sha: plan.sha,
        latest: String(plan.latest),
        assets: plan.assets,
      });
      console.log(JSON.stringify(plan, null, 2));
      return 0;
    }
    case 'latest': {
      if (bool(args.fetch)) fetchTags(repo);
      const d = decideLatest(args.tag, listTags(repo));
      console.error(d.reason);
      console.log(String(d.latest));
      return d.latest ? 0 : 1;
    }
    case 'manifest': {
      for (const a of expectedReleaseAssets(args.version)) console.log(`${a.producer}\t${a.name}`);
      return 0;
    }
    case 'rehearsal': {
      console.log(JSON.stringify(buildRehearsalInventory(args.version), null, 2));
      return 0;
    }
    case 'check-staged': {
      const r = checkStaged({ dir: resolve(args.dir), version: args.version });
      console.log(`staged ${r.files.length} assets match the ${args.version} manifest`);
      return 0;
    }
    case 'publish': {
      if (args.latest !== 'true' && args.latest !== 'false') {
        throw new ReleasePlanError('LATEST_REQUIRED', '--latest true|false is required');
      }
      const r = publishRelease({ tag: args.tag, dir: resolve(args.dir), latest: bool(args.latest), title: args.title });
      console.log(JSON.stringify(r));
      return 0;
    }
    case 'verify-release': {
      const r = verifyRelease({ tag: args.tag, version: args.version });
      console.log(`expected ${expectedAssetNames(args.version).length} assets on ${args.tag}`);
      for (const n of r.unexpected) console.log(`note: extra asset ${n}`);
      for (const p of r.problems) console.error(`::error::${p}`);
      if (r.ok) console.log(`release ${args.tag} is complete`);
      return r.ok ? 0 : 1;
    }
    case 'image-state': {
      const r = imagePublishAction({ image: args.image[0], tag: args.tag, sha: args.sha });
      writeOutputs(args['github-output'], { action: r.action });
      console.log(r.action);
      return 0;
    }
    case 'image-digest': {
      const d = imageDigest(`${args.image[0]}:${args.tag}`);
      if (!d) {
        console.error(`${args.image[0]}:${args.tag} not found`);
        return 1;
      }
      console.log(d);
      return 0;
    }
    case 'verify-images': {
      if (bool(args.fetch)) fetchTags(repo);
      const { latest, reason } = decideLatest(args.tag, listTags(repo));
      console.log(reason);
      const images = args.image.map((spec) => {
        const [image, expectedDigest = ''] = spec.split('=');
        return { image, expectedDigest };
      });
      if (!images.length) throw new ReleasePlanError('IMAGES_REQUIRED', 'pass at least one --image');
      const r = verifyImages({ tag: args.tag, images, latest });
      for (const res of r.results) {
        console.log(`${res.image}:${args.tag} -> ${res.digest ?? '(absent)'}${latest ? ` (latest -> ${res.latestDigest ?? '(absent)'})` : ''}`);
        for (const p of res.problems) console.error(`::error::${p}`);
      }
      return r.ok ? 0 : 1;
    }
    case 'check-needs': {
      const r = checkNeeds(JSON.parse(process.env.NEEDS_JSON ?? '{}'));
      for (const f of r.failed) console.error(`::error::release job did not succeed: ${f}`);
      if (r.ok) console.log('all release jobs succeeded');
      return r.ok ? 0 : 1;
    }
    default:
      console.error(USAGE);
      return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = err instanceof ReleasePlanError ? 3 : 1;
  }
}
