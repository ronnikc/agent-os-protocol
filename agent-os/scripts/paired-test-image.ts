// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

// Import the actual setup-node executable and its dynamic libraries without a registry
// pull, arbitrary Dockerfile or mutable tag. Docker and the real container are mandatory on Ubuntu CI.
export function localImage(root: string) {
  const binary = process.execPath;
  const libs = execFileSync('ldd', [binary], { encoding: 'utf8' })
    .split('\n').map(line => line.match(/(?:=>\s+|^\s*)(\/\S+)/)?.[1]).filter((x): x is string => !!x);
  assert.ok(libs.length && libs.some(x => x.includes('ld-linux')));
  const stage = join(root, 'image');
  for (const source of [binary, ...libs]) {
    const path = join(stage, source === binary ? 'usr/bin/node' : source);
    mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
    execFileSync('cp', ['-L', source, path]);
  }
  const tar = join(root, 'node.tar');
  execFileSync('tar', ['cf', tar, '-C', stage, '.']);
  const id = execFileSync('/usr/bin/docker', ['import', '--change', 'ENV PATH=/usr/bin:/bin', tar], { encoding: 'utf8' }).trim();
  assert.match(id, /^sha256:[a-f0-9]{64}$/);
  return 'local/agent-os-runner@' + id;
}
