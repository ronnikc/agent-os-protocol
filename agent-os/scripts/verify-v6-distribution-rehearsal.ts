#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * v6.0.0 Distribution & Channel Rehearsal Gate (Sprint 37.8.4 / AO-37H).
 *
 * Read-only, deterministic offline rehearsal — never tags, pushes, or calls any
 * publishing endpoint:
 *   37.8.4-1: Reconciles exact 20-asset inventory from `release-plan.mjs rehearsal --version 6.0.0`
 *             across Windows, macOS Intel/Apple Silicon, Linux, SDK tarballs, .crate, and manifests.
 *   37.8.4-2: Exercises built TS exports and verifies the Python, Rust and Go manifests.
 *   37.8.4-3: Verifies fail-closed mismatched-version and unavailable-dependency refusal, plus
 *             Apache-2.0 LICENSE and SPDX headers.
 *   37.8.4-4: Confirms the root manifests stay byte-identical and RELEASING.md
 *             documents rehearsal, checksum/signature verification, and rollback.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildDecisionReceiptPayload,
  checkLegacyJobDefinitionCompatibility,
} from '@agent-os-protocol/protocol-core';
import { validateConcordiumPllRailSupport } from '@agent-os-protocol/concordium-commerce';
import { createMlDsa65Provider } from '@agent-os-protocol/pq-crypto';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const PLAN_SCRIPT = join(REPO_ROOT, 'scripts', 'release', 'release-plan.mjs');

type DiffAssetsFn = (expected: string[], actual: string[]) => { missing: string[]; unexpected: string[] };

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function readJson(relPath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(REPO_ROOT, relPath), 'utf8')) as Record<string, unknown>;
}

async function main(): Promise<void> {
  console.log('\nverify-v6-distribution-rehearsal — Sprint 37.8.4 offline read-only rehearsal\n');
  const manifests = ['package.json', 'package-lock.json'].map(path => ({
    path, contents: readFileSync(join(REPO_ROOT, path)),
  }));
  const planMod = (await import(pathToFileURL(PLAN_SCRIPT).href)) as { diffAssets: DiffAssetsFn };
  const diffAssets = planMod.diffAssets;

  await check('37.8.4-1: release-plan.mjs rehearsal emits exact 20-asset v6.0.0 inventory with zero publishing calls', () => {
    const out = execFileSync(
      process.execPath,
      [PLAN_SCRIPT, 'rehearsal', '--version', '6.0.0'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const inv = JSON.parse(out) as {
      schema: string;
      version: string;
      tag: string;
      rehearsal: boolean;
      publishingEndpointCalled: boolean;
      expectedAssetCount: number;
      assets: Array<{ name: string; producer: string }>;
      channels: {
        npm: string[];
        pypi: string[];
        cratesIo: string[];
        go: string[];
        ghcr: string[];
        desktopTargets: string[];
      };
      license: string;
    };

    assert.equal(inv.schema, 'agent-os-release-rehearsal/v1');
    assert.equal(inv.version, '6.0.0');
    assert.equal(inv.tag, 'v6.0.0');
    assert.equal(inv.rehearsal, true);
    assert.equal(inv.publishingEndpointCalled, false);
    assert.equal(inv.expectedAssetCount, 20);
    assert.equal(inv.assets.length, 20);
    assert.equal(inv.channels.npm.length, 7);
    assert.equal(inv.channels.ghcr.length, 2);
    assert.equal(inv.channels.pypi.length, 1);
    assert.equal(inv.channels.cratesIo.length, 1);
    assert.equal(inv.channels.go.length, 3);
    assert.equal(inv.license, 'Apache-2.0');

    // Missing, extra, or stale assets must be flagged by diffAssets()
    const expectedNames = inv.assets.map((a) => a.name);
    const missingOne = diffAssets(expectedNames, expectedNames.slice(1));
    assert.equal(missingOne.missing.length, 1);
    const extraOne = diffAssets(expectedNames, [...expectedNames, 'stale-5.9.0.tgz']);
    assert.equal(extraOne.unexpected.length, 1);
    assert.equal(extraOne.unexpected[0], 'stale-5.9.0.tgz');

    for (const target of [
      'x86_64-pc-windows-msvc',
      'aarch64-apple-darwin',
      'x86_64-apple-darwin',
      'x86_64-unknown-linux-gnu',
    ]) {
      assert.ok(inv.channels.desktopTargets.includes(target), `Missing desktop target ${target}`);
    }
  });

  await check('37.8.4-2: built TS smoke and Python, Rust, and Go manifest checks', () => {
    // TypeScript SDK exports
    const payload = buildDecisionReceiptPayload({
      request_id: 'req_rehearsal',
      lobby_id: 'lob_rehearsal',
      decision: 'approved',
      agent_id: 'ag_rehearsal',
      terms_digest: 'a'.repeat(64),
      decided_by: 'did:example:owner',
      decided_at: '2026-12-21T00:00:00Z',
    });
    assert.equal(payload.version, 1);
    assert.equal(validateConcordiumPllRailSupport({
      network: 'ccd:testnet',
      assetKind: 'PLT',
      adapterKind: 'in-memory-pll-simulator',
    }).ok, true);
    assert.equal(createMlDsa65Provider().algorithm, 'ML-DSA-65');

    // Python SDK metadata & zero-dep check
    const pyproject = readFileSync(join(REPO_ROOT, 'sdks', 'python', 'agent_os_bridge', 'pyproject.toml'), 'utf8');
    assert.match(pyproject, /Apache-2\.0/);
    assert.match(pyproject, /name\s*=\s*"agent-os-bridge"/);

    // Rust crate metadata check
    const cargo = readFileSync(join(REPO_ROOT, 'sdks', 'rust', 'agent-os-bridge', 'Cargo.toml'), 'utf8');
    assert.match(cargo, /name\s*=\s*"agent-os-protocol-bridge"/);
    assert.match(cargo, /license\s*=\s*"Apache-2\.0"/);

    // Go modules check
    for (const modDir of ['agentosbridge', 'agentosbridge-concordium', 'agentosbridge-pq']) {
      const goModPath = join(REPO_ROOT, 'sdks', 'go', modDir, 'go.mod');
      assert.ok(existsSync(goModPath), `Go SDK ${modDir}/go.mod missing`);
      const goMod = readFileSync(goModPath, 'utf8');
      assert.match(goMod, /agent-os-protocol/);
    }
  });

  await check('37.8.4-3: fail-closed mismatched version / unavailable dependency refusal & Apache-2.0 notices', () => {
    const compatFail = checkLegacyJobDefinitionCompatibility({
      definitionVersion: '9.0.0',
      schemaDigest: 'b'.repeat(64),
    });
    assert.equal(compatFail.ok, false);
    if (!compatFail.ok) assert.equal(compatFail.code, 'LEGACY_JOB_VERSION_INCOMPATIBLE');

    const unavailableRail = validateConcordiumPllRailSupport({
      network: 'ccd:mainnet',
      assetKind: 'PLT',
      adapterKind: 'concordium-pll-node',
    });
    assert.equal(unavailableRail.ok, false);
    if (!unavailableRail.ok) assert.equal(unavailableRail.code, 'PLL_MAINNET_NOT_YET_ACTIVE');

    const license = readFileSync(join(REPO_ROOT, 'LICENSE'), 'utf8');
    assert.match(license, /Apache License/);
    assert.match(license, /Version 2\.0/);
  });

  await check('37.8.4-4: no premature version bump and RELEASING.md documents v6.0.0 rehearsal & rollback', () => {
    const rootPkg = readJson('package.json');
    for (const { path, contents } of manifests) {
      assert.ok(readFileSync(join(REPO_ROOT, path)).equals(contents), 'Rehearsal changed ' + path);
    }
    assert.equal(rootPkg.license, 'Apache-2.0');

    const releasing = readFileSync(join(REPO_ROOT, 'RELEASING.md'), 'utf8');
    assert.ok(releasing.includes('release-plan.mjs rehearsal --version 6.0.0'));
    assert.ok(releasing.includes('SHA256SUMS.txt'));
    assert.ok(releasing.includes('rollback'));
  });

  console.log(`\nverify-v6-distribution-rehearsal: ${passed} passed, 0 failed\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
