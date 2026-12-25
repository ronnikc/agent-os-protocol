// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Tier 2 Strict Local Container Sandbox Driver (Opt-In, Auto-Detected).
 *
 * Builds hardened rootless container invocations (`--read-only`, `--cap-drop=ALL`,
 * `--security-opt=no-new-privileges:true`, `--network=none` by default, CPU/RAM/PID caps)
 * and pairs with `WorkspaceAllocationJournal` for crash-safe discovery and cleanup.
 */

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

export type ContainerRuntimeName = 'docker' | 'podman' | 'nerdctl';

export interface StrictContainerOptions {
  runtime: ContainerRuntimeName;
  taskId: string;
  image: string;
  sandboxWorkDir: string;
  command: string[];
  memoryLimit?: string;
  cpuLimit?: string;
  pidsLimit?: number;
  allowNetwork?: boolean;
  readOnlyWorkspace?: boolean;
  /** Optional in-container secret masks (`file` overlaid from an empty host file; `dir` overlaid with an empty tmpfs). */
  secretMasks?: ReadonlyArray<{ inContainerPath: string; kind: 'file' | 'dir'; emptyHostFile?: string }>;
}

export function detectContainerRuntime(): ContainerRuntimeName | null {
  for (const bin of ['docker', 'podman', 'nerdctl'] as const) {
    try {
      execFileSync(bin, ['--version'], { stdio: 'pipe', windowsHide: true, timeout: 3000 });
      return bin;
    } catch {
      // try next runtime
    }
  }
  return null;
}

export function buildStrictContainerArgs(opts: StrictContainerOptions): string[] {
  const workDir = resolve(opts.sandboxWorkDir);
  const mode = opts.readOnlyWorkspace ? 'ro' : 'rw';
  const args = [
    'run',
    '--rm',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    `--pids-limit=${opts.pidsLimit ?? 128}`,
    `--memory=${opts.memoryLimit ?? '512m'}`,
    `--cpus=${opts.cpuLimit ?? '1'}`,
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
    '--label', `agent-os.task-id=${opts.taskId}`,
    '--label', 'agent-os.managed=local-sandbox',
    '-v', `${workDir}:/workspace:${mode}`,
    '-w', '/workspace',
  ];

  for (const m of opts.secretMasks ?? []) {
    if (m.kind === 'dir') {
      args.push('--tmpfs', `${m.inContainerPath}:ro,noexec,nosuid,size=1m`);
    } else if (m.emptyHostFile) {
      args.push('-v', `${m.emptyHostFile}:${m.inContainerPath}:ro`);
    }
  }

  if (!opts.allowNetwork) {
    args.push('--network=none');
  }

  args.push(opts.image, ...opts.command);
  return args;
}

export function buildContainerLookupArgs(taskId: string): string[] {
  return ['ps', '-aq', '--filter', `label=agent-os.task-id=${taskId}`];
}

export function buildContainerRemoveArgs(containerId: string): string[] {
  return ['rm', '-f', containerId];
}
