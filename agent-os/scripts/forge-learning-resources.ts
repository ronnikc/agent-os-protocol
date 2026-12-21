// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { execFile } from 'node:child_process';
import { statfsSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ForgeLearningPolicy } from '@agent-os/forge';

export interface LearningResources {
  idleSeconds: number;
  onAc: boolean;
  freeDiskMb: number;
  systemMemoryUsedMb: number;
}

// Only the elapsed time since the last input and the AC status leave this call.
// No window titles, key events or raw activity are collected.
const windowsSample = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  "Add-Type -TypeDefinition @'",
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class DesktopIdle {',
  '  [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint size; public uint tick; }',
  '  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput info);',
  '  public static uint Seconds() {',
  '    LastInput info = new LastInput(); info.size = (uint)Marshal.SizeOf(typeof(LastInput));',
  '    if (!GetLastInputInfo(ref info)) throw new InvalidOperationException();',
  '    return unchecked((uint)Environment.TickCount - info.tick) / 1000;',
  '  }',
  '}',
  "'@",
  '$ac = [System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus',
  "if ($ac -eq 'Unknown') { throw 'Unknown power state' }",
  "@{ idleSeconds = [DesktopIdle]::Seconds(); onAc = ($ac -eq 'Online') } | ConvertTo-Json -Compress",
].join('\n');

export async function sampleLearningResources(workspaceDir: string): Promise<LearningResources> {
  if (process.platform !== 'win32' || !process.env.SystemRoot) throw new Error('Windows desktop resource checks unavailable');
  const executable = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = await promisify(execFile)(executable, ['-NoProfile', '-NonInteractive', '-Command', windowsSample],
    { timeout: 6000, maxBuffer: 4096, windowsHide: true });
  const { idleSeconds, onAc } = JSON.parse(result.stdout);
  const disk = statfsSync(workspaceDir);
  return { idleSeconds, onAc, freeDiskMb: Math.floor(disk.bavail * disk.bsize / 1048576),
    systemMemoryUsedMb: Math.ceil((totalmem() - freemem()) / 1048576) };
}

export function suspensionReason(policy: ForgeLearningPolicy, sample: LearningResources): string | undefined {
  if (typeof sample.onAc !== 'boolean' ||
      ![sample.idleSeconds, sample.freeDiskMb, sample.systemMemoryUsedMb].every(v => Number.isSafeInteger(v) && v >= 0)) {
    return 'resource_check_unavailable';
  }
  if (policy.requireAcPower && !sample.onAc) return 'battery_power';
  if (sample.freeDiskMb < policy.minFreeDiskMb) return 'disk_insufficient';
  if (sample.systemMemoryUsedMb > policy.maxMemoryMb) return 'memory_limit';
  if (sample.idleSeconds < policy.idleMinutesRequired * 60) return 'interactive_activity';
}
