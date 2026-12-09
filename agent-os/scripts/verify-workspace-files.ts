#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 8.0.0 verification — Hardened Workspace Files Explorer (R8-01).
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isBlockedWorkspacePath,
  resolveWorkspaceSafePath,
  searchWorkspaceFiles,
} from '@agent-os-protocol/protocol-core';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}\n    ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main(): Promise<void> {
  console.log('verify-workspace-files — Phase 8 Sprint 8.0.0 workspace file security & search checks\n');
  const root = mkdtempSync(join(tmpdir(), 'agent-os-ws-files-'));

  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, '.git'), { recursive: true });
    writeFileSync(join(root, 'src', 'app.ts'), 'export const greeting = "hello agent-os workspace";\n', 'utf8');
    writeFileSync(join(root, '.env.local'), 'SECRET_TOKEN=super-secret-value\n', 'utf8');
    writeFileSync(join(root, 'private.pem'), '-----BEGIN PRIVATE KEY-----\n', 'utf8');
    writeFileSync(join(root, 'secrets.vault.json'), '{"encrypted":true}\n', 'utf8');
    writeFileSync(join(root, '.git', 'config'), '[core]\n', 'utf8');

    await check('resolveWorkspaceSafePath blocks path traversal, absolute paths, sibling escapes & NUL bytes (R8-01)', () => {
      assert.equal(resolveWorkspaceSafePath(root, '../etc/passwd').ok, false);
      assert.equal(resolveWorkspaceSafePath(root, 'src/../../outside.txt').ok, false);
      assert.equal(resolveWorkspaceSafePath(root, '/etc/passwd').ok, false);
      assert.equal(resolveWorkspaceSafePath(root, 'C:\\Windows\\System32\\cmd.exe').ok, false);
      assert.equal(resolveWorkspaceSafePath(root, 'src/app.ts\0.txt').ok, false);

      const good = resolveWorkspaceSafePath(root, 'src/app.ts');
      assert.equal(good.ok, true);
      if (good.ok) assert.equal(good.relPath, 'src/app.ts');
    });

    await check('Secret-file denylist blocks .env*, *.pem, *.key, SSH keys, secrets.vault.json & .git', () => {
      for (const secretPath of ['.env', '.env.local', 'config/.env.production', 'private.pem', 'tls/server.key', 'id_rsa', 'id_ed25519', 'secrets.vault.json', '.git/config', 'node_modules/pkg/index.js']) {
        assert.equal(isBlockedWorkspacePath(secretPath).blocked, true, `Expected ${secretPath} to be blocked`);
        assert.equal(resolveWorkspaceSafePath(root, secretPath).ok, false, `Expected resolveWorkspaceSafePath to reject ${secretPath}`);
      }
      assert.equal(isBlockedWorkspacePath('src/app.ts').blocked, false);
    });

    await check('searchWorkspaceFiles finds filename & content hits while never indexing blocked secret files', () => {
      const hit = searchWorkspaceFiles(root, 'agent-os workspace');
      assert.ok(hit.matches.some((m) => m.path === 'src/app.ts' && m.matchKind === 'content' && m.line === 1));

      const fileHit = searchWorkspaceFiles(root, 'app.ts');
      assert.ok(fileHit.matches.some((m) => m.path === 'src/app.ts' && m.matchKind === 'filename'));

      const secretHit = searchWorkspaceFiles(root, 'super-secret-value');
      assert.equal(secretHit.matches.length, 0, 'Blocked .env.local must never appear in search results');

      const pemHit = searchWorkspaceFiles(root, 'PRIVATE KEY');
      assert.equal(pemHit.matches.length, 0, 'Blocked private.pem must never appear in search results');
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  console.log(`\nverify-workspace-files: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
