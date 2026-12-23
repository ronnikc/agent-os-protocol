// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Ensures the compiled unified Desktop/Local Workbench UI (`dist/workbench-ui/index.html`)
 * exists before launching `npm run agent-os-panel` on a fresh clone (`W64-16`, `DEL-08`).
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '..');
const distIndex = join(repoRoot, 'dist', 'workbench-ui', 'index.html');
const wbPkg = join(repoRoot, 'apps', 'workbench-ui', 'package.json');

if (!existsSync(distIndex) && existsSync(wbPkg)) {
  console.log('[agent-os-panel] Compiling unified Workbench UI (dist/workbench-ui/) for first run...');
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npmBin, ['run', 'build-workbench-ui'], {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
}
