// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Process identity and listening-port ownership for Panel-managed model servers
 * (`@agent-os/providers`).
 *
 * - `processStartIdentity` returns a value that names one process incarnation, so a recorded pid
 *   that the OS has since reused for an unrelated process never matches:
 *   Linux `linux:<boot_id>:<starttime>` (procfs `/proc/<pid>/stat` field 22, ticks since boot);
 *   macOS `lstart:<ps -o lstart>` (with `LC_ALL=C`, `TZ=UTC`); Windows `win:<CreationDate UTC ticks>`
 *   (CIM `Win32_Process`, falling back to `Get-Process` `StartTime`). The executable path comes from
 *   the same source (`/proc/<pid>/exe`, `ps -o comm=`, `ExecutablePath`/`Path`).
 * - `proveLoopbackPortOwnership` proves that every LISTEN socket on a TCP port belongs to a process
 *   (or its process group / descendant tree): Linux procfs socket inodes; macOS `lsof -Fpg`;
 *   Windows `Get-NetTCPConnection` (port passed through the environment, never interpolated into the
 *   script text) with a `netstat -ano -p TCP` fallback. When the tool is missing or fails the result
 *   is `unavailable`, which callers treat as unproven (fail closed).
 *
 * Every external tool runs through `execFile` with a fixed argv, no shell and a timeout, behind the
 * injectable `ProcessCommandRunner` seam so the argv and parsers are unit-tested on any OS.
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

export interface ProcessCommandResult {
  /** Exit code (`null` when killed by the timeout or a signal, or when the tool could not start). */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Spawn/timeout error code (`ENOENT`, `ETIMEDOUT`, ...) when the command did not complete. */
  error?: string;
}

export type ProcessCommandRunner = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; env?: Record<string, string> },
) => Promise<ProcessCommandResult>;

/** `execFile` with a fixed argv, no shell, a timeout and a bounded buffer. */
export const defaultProcessCommandRunner: ProcessCommandRunner = (file, args, options) =>
  new Promise((resolveRun) => {
    execFile(
      file,
      [...args],
      {
        shell: false,
        windowsHide: true,
        timeout: options.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        env: { ...process.env, ...(options.env ?? {}) },
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolveRun({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        const e = err as NodeJS.ErrnoException & { code?: string | number; killed?: boolean };
        if (typeof e.code === 'number') {
          resolveRun({ exitCode: e.code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          return;
        }
        resolveRun({
          exitCode: null,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error: e.killed ? 'ETIMEDOUT' : (e.code ?? e.message),
        });
      },
    );
  });

export interface ProcessToolDeps {
  platform?: NodeJS.Platform;
  runner?: ProcessCommandRunner;
}

function depsOf(deps: ProcessToolDeps = {}): { platform: NodeJS.Platform; runner: ProcessCommandRunner } {
  return { platform: deps.platform ?? process.platform, runner: deps.runner ?? defaultProcessCommandRunner };
}

/** Absolute tool path when the well-known location exists (PATH is not trusted for these). */
function toolPath(platform: NodeJS.Platform, tool: 'lsof' | 'ps' | 'powershell' | 'netstat'): string {
  if (platform === 'win32') {
    const root = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows';
    const candidate =
      tool === 'powershell'
        ? join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        : join(root, 'System32', 'NETSTAT.EXE');
    if (process.platform === 'win32' && existsSync(candidate)) return candidate;
    return tool === 'powershell' ? 'powershell.exe' : 'netstat.exe';
  }
  const candidates = tool === 'lsof' ? ['/usr/sbin/lsof', '/usr/bin/lsof', '/bin/lsof'] : ['/bin/ps', '/usr/bin/ps'];
  if (process.platform === platform) {
    for (const c of candidates) if (existsSync(c)) return c;
  }
  return tool;
}

/**
 * PowerShell argv for a constant script: `-EncodedCommand` (UTF-16LE base64) sidesteps Windows
 * command-line quoting of the script text entirely. Variable input (port, pid) is passed only
 * through the environment and cast to `[int]` inside the script.
 */
export function powershellArgs(script: string): string[] {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

/**
 * Constant PowerShell script: listeners on `$env:AGENT_OS_QUERY_PORT` via `Get-NetTCPConnection`.
 * Each line is `L <address> <pid>:<creationTicks> [<ancestorPid>:<creationTicks> ...]`; the ancestor
 * chain (CIM `Win32_Process.ParentProcessId`) is only walked when the listener is not
 * `$env:AGENT_OS_QUERY_PID` itself. The last line is `OK`. Exit 3 = the cmdlet is missing.
 */
export const WINDOWS_PORT_OWNER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  '$port = [int]$env:AGENT_OS_QUERY_PORT',
  '$target = [int]$env:AGENT_OS_QUERY_PID',
  'if (-not (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue)) { exit 3 }',
  'function Get-AosProc([int]$procId) { try { return Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId=" + $procId) } catch { return $null } }',
  'function Get-AosTicks($w) { try { return [string]$w.CreationDate.ToUniversalTime().Ticks } catch { return "0" } }',
  'foreach ($c in @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)) {',
  '  $procId = [int]$c.OwningProcess',
  '  $chain = @()',
  '  if ($procId -eq $target) { $chain += ([string]$procId + ":0") } else {',
  '    for ($i = 0; $i -lt 8 -and $procId -gt 0; $i++) {',
  '      $w = Get-AosProc $procId',
  '      if (-not $w) { $chain += ([string]$procId + ":0"); break }',
  '      $chain += ([string]$procId + ":" + (Get-AosTicks $w))',
  '      if ($procId -eq $target) { break }',
  '      $procId = [int]$w.ParentProcessId',
  '    }',
  '  }',
  '  "L " + [string]$c.LocalAddress + " " + ($chain -join " ")',
  '}',
  "'OK'",
].join('\n');

/**
 * Constant PowerShell script: creation time (UTC ticks) and executable path of
 * `$env:AGENT_OS_QUERY_PID` (CIM `Win32_Process`, else `Get-Process`). Exit 4 = no such process.
 */
export const WINDOWS_PROCESS_IDENTITY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  '$procId = [int]$env:AGENT_OS_QUERY_PID',
  '$w = $null',
  'try { $w = Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId=" + $procId) } catch { }',
  'if ($w -and $w.CreationDate) { "T " + [string]$w.CreationDate.ToUniversalTime().Ticks; "E " + [string]$w.ExecutablePath; exit 0 }',
  '$p = Get-Process -Id $procId -ErrorAction SilentlyContinue',
  'if (-not $p) { exit 4 }',
  '"T " + [string]$p.StartTime.ToUniversalTime().Ticks',
  '"E " + [string]$p.Path',
].join('\n');

// ------------------------------------------------------------------------------------------------
// Process identity
// ------------------------------------------------------------------------------------------------

export interface ProcessIdentity {
  /** Names one process incarnation (`null` when it could not be read). */
  startIdentity: string | null;
  /** Real path of the running executable (`null` when it could not be read). */
  executable: string | null;
}

function realOrNull(p: string | null | undefined): string | null {
  if (!p) return null;
  const trimmed = p.replace(/ \(deleted\)$/, '').trim();
  if (!trimmed) return null;
  try {
    return realpathSync(trimmed);
  } catch {
    return trimmed;
  }
}

function linuxBootId(): string {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return 'unknown-boot';
  }
}

/** Linux `/proc/<pid>/stat` fields after the `comm` field (index 0 = state, 2 = pgrp, 19 = starttime). */
function linuxStatFields(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
  } catch {
    return null;
  }
}

/** Parses `ps -o lstart= -o comm=` (macOS): 5 lstart tokens then the command path. */
export function parseDarwinPsIdentity(stdout: string): ProcessIdentity | null {
  const line = stdout.split('\n').map((l) => l.trim()).find(Boolean);
  if (!line) return null;
  const m = /^(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(\S.*)$/.exec(line);
  if (!m) return null;
  const lstart = m[1]!.replace(/ +/g, ' ');
  const rest = m[2]!.trim();
  return { startIdentity: `lstart:${lstart}`, executable: rest.startsWith('/') ? rest : null };
}

/** Parses the output of `WINDOWS_PROCESS_IDENTITY_SCRIPT`. */
export function parseWindowsProcessIdentity(stdout: string): ProcessIdentity | null {
  let ticks: string | null = null;
  let exe: string | null = null;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('T ')) {
      const t = line.slice(2).trim();
      if (/^\d+$/.test(t) && t !== '0') ticks = t;
    } else if (line.startsWith('E ')) {
      exe = line.slice(2).trim() || null;
    }
  }
  if (!ticks) return null;
  return { startIdentity: `win:${ticks}`, executable: exe };
}

/**
 * Start-time identity and executable of a live process, or `null` fields when unreadable. Linux
 * reads procfs directly; macOS and Windows run `ps` / PowerShell through the runner.
 */
export async function readProcessIdentity(pid: number, deps: ProcessToolDeps = {}): Promise<ProcessIdentity> {
  const { platform, runner } = depsOf(deps);
  const none: ProcessIdentity = { startIdentity: null, executable: null };
  if (!Number.isInteger(pid) || pid <= 0) return none;
  if (platform === 'linux') {
    const fields = linuxStatFields(pid);
    const start = fields && /^\d+$/.test(fields[19] ?? '') ? `linux:${linuxBootId()}:${fields[19]}` : null;
    let exe: string | null = null;
    try {
      exe = realOrNull(readlinkSync(`/proc/${pid}/exe`));
    } catch {
      exe = null;
    }
    return { startIdentity: start, executable: exe };
  }
  if (platform === 'win32') {
    const r = await runner(toolPath(platform, 'powershell'), powershellArgs(WINDOWS_PROCESS_IDENTITY_SCRIPT), {
      timeoutMs: 20_000,
      env: { AGENT_OS_QUERY_PID: String(pid) },
    });
    if (r.exitCode !== 0) return none;
    const parsed = parseWindowsProcessIdentity(r.stdout);
    return parsed ? { startIdentity: parsed.startIdentity, executable: realOrNull(parsed.executable) } : none;
  }
  // macOS and other POSIX systems with a BSD/procps `ps`.
  const r = await runner(toolPath(platform, 'ps'), ['-p', String(pid), '-o', 'lstart=', '-o', 'comm='], {
    timeoutMs: 5000,
    env: { LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
  });
  if (r.exitCode !== 0) return none;
  const parsed = parseDarwinPsIdentity(r.stdout);
  return parsed ? { startIdentity: parsed.startIdentity, executable: realOrNull(parsed.executable) } : none;
}

/** Compares executable paths (case-insensitive on Windows). */
export function sameExecutable(a: string | null, b: string | null, platform: NodeJS.Platform = process.platform): boolean {
  if (!a || !b) return false;
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// ------------------------------------------------------------------------------------------------
// Listening-port ownership
// ------------------------------------------------------------------------------------------------

export type PortOwnershipMethod = 'procfs-inode' | 'lsof' | 'get-nettcpconnection' | 'netstat';

export interface PortOwnershipProof {
  /**
   * `owned`: at least one listener, all held by the process (group/tree). `foreign`: some listener is
   * held by another process. `none`: no listener seen. `unavailable`: the OS tool is missing or failed.
   */
  status: 'owned' | 'foreign' | 'none' | 'unavailable';
  method?: PortOwnershipMethod;
  listenerPids?: number[];
  reason?: string;
}

/**
 * Local addresses (procfs hex, both byte orders) whose sockets can take a TCP connection to
 * 127.0.0.1: `127.0.0.1` and `0.0.0.0` in `/proc/net/tcp`; `::` (dual-stack unless IPV6_V6ONLY,
 * which procfs does not show, so it always counts) and `::ffff:127.0.0.1` in `/proc/net/tcp6`.
 * `::1` cannot take an IPv4 connection and is not counted.
 */
const LOOPBACK_V4_ADDRS = ['0100007F', '7F000001', '00000000'];
const LOOPBACK_V6_ADDRS = ['00000000000000000000000000000000', '0000000000000000FFFF00000100007F', '00000000000000000000FFFF7F000001'];

/**
 * True when a listener bound to `address` (as `Get-NetTCPConnection`, `netstat` or `lsof` print it)
 * can accept a connection to 127.0.0.1: the address itself, a wildcard, or its v4-mapped form.
 * A listener on `::1` or another specific address cannot, so it never decides who owns the managed
 * endpoint (the same rule as {@link parseProcNetTcpListeners} on Linux).
 */
export function listenerAcceptsLoopbackV4(address: string): boolean {
  const a = address.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase();
  return ['127.0.0.1', '0.0.0.0', '*', '::', '0:0:0:0:0:0:0:0', '::ffff:127.0.0.1', '::ffff:7f00:1'].includes(a);
}

/**
 * Linux: inodes of LISTEN sockets on `port` that can accept a connection to 127.0.0.1, from
 * `/proc/net/tcp` (and `/proc/net/tcp6` text when given). With `includeAccepted`, also the inodes
 * of server-side sockets on that port that are still held by a process (state other than LISTEN
 * with a non-zero inode): a co-listener that accepted a connection and dropped its listener is
 * still visible through them.
 */
export function parseProcNetTcpListeners(text: string, port: number, opts: { v6Text?: string; includeAccepted?: boolean } = {}): Set<string> {
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  const wanted = new Set([
    ...LOOPBACK_V4_ADDRS.map((a) => `${a}:${hexPort}`),
    ...LOOPBACK_V6_ADDRS.map((a) => `${a}:${hexPort}`),
  ]);
  const inodes = new Set<string>();
  for (const table of [text, opts.v6Text ?? '']) {
    for (const line of table.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      if (!wanted.has(cols[1]!.toUpperCase())) continue;
      if (cols[3] === '0A') inodes.add(cols[9]!);
      else if (opts.includeAccepted && cols[9] !== '0') inodes.add(cols[9]!);
    }
  }
  return inodes;
}

/**
 * Linux: socket inodes held open by `pid` and every process in its process group (the child is
 * spawned detached, so it leads its own group: a wrapper script's server grandchild is included).
 * `null` when procfs is unreadable.
 */
function linuxSocketInodesOfGroup(pid: number): Set<string> | null {
  const pids = new Set<number>([pid]);
  try {
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      const fields = linuxStatFields(Number(entry));
      if (fields && Number(fields[2]) === pid) pids.add(Number(entry));
    }
  } catch {
    return null;
  }
  const out = new Set<string>();
  let readable = false;
  for (const p of pids) {
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${p}/fd`);
      readable = true;
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${p}/fd/${fd}`));
        if (m) out.add(m[1]!);
      } catch {
        // fd closed meanwhile
      }
    }
  }
  return readable ? out : null;
}

function readProcNetTcp(): { v4: string; v6: string } | { error: string } {
  let v4: string;
  try {
    v4 = readFileSync('/proc/net/tcp', 'utf8');
  } catch (err) {
    return { error: `procfs unreadable: ${err instanceof Error ? err.message : String(err)}` };
  }
  let v6 = '';
  try {
    v6 = readFileSync('/proc/net/tcp6', 'utf8');
  } catch {
    // No IPv6 in this kernel / network namespace: nothing can listen there.
  }
  return { v4, v6 };
}

/** How long an accepted socket that the child does not hold may stay visible before it counts as foreign. */
const LINUX_ACCEPT_SETTLE_MS = 25;

async function proveLinux(port: number, pid: number, includeAccepted: boolean): Promise<PortOwnershipProof> {
  const tables = readProcNetTcp();
  if ('error' in tables) return { status: 'unavailable', reason: tables.error };
  const listening = parseProcNetTcpListeners(tables.v4, port, { v6Text: tables.v6 });
  if (listening.size === 0) return { status: 'none', method: 'procfs-inode', reason: `Nothing listens on 127.0.0.1:${port}.` };
  const held = linuxSocketInodesOfGroup(pid);
  if (!held) return { status: 'unavailable', reason: `procfs fd table of pid ${pid} unreadable.` };
  if (![...listening].every((ino) => held.has(ino))) {
    return { status: 'foreign', method: 'procfs-inode', reason: `127.0.0.1:${port} is not listened on by the managed child (pid ${pid}).` };
  }
  if (!includeAccepted) return { status: 'owned', method: 'procfs-inode' };
  // Accepted (server-side) sockets on the port must be the child's too. A socket is briefly visible
  // with an inode while the child's accept() installs it or its close() orphans it, so one the child
  // does not hold only counts once it is still there, still unheld, after a short settle time.
  const unowned = [...parseProcNetTcpListeners(tables.v4, port, { v6Text: tables.v6, includeAccepted: true })].filter((ino) => !held.has(ino));
  if (unowned.length === 0) return { status: 'owned', method: 'procfs-inode' };
  await new Promise((r) => setTimeout(r, LINUX_ACCEPT_SETTLE_MS));
  const again = readProcNetTcp();
  if ('error' in again) return { status: 'unavailable', reason: again.error };
  const heldNow = linuxSocketInodesOfGroup(pid);
  if (!heldNow) return { status: 'unavailable', reason: `procfs fd table of pid ${pid} unreadable.` };
  const present = parseProcNetTcpListeners(again.v4, port, { v6Text: again.v6, includeAccepted: true });
  if (unowned.some((ino) => present.has(ino) && !heldNow.has(ino))) {
    return {
      status: 'foreign',
      method: 'procfs-inode',
      reason: `A process other than the managed child (pid ${pid}) holds a connection accepted on 127.0.0.1:${port}.`,
    };
  }
  return { status: 'owned', method: 'procfs-inode' };
}

/**
 * Parses `lsof -Fpgn` output into listener `{pid, pgid, addresses}` entries; `addresses` are the
 * hosts of the process's listening sockets (`127.0.0.1`, `*`, `[::1]`, …).
 */
export function parseLsofListeners(stdout: string): Array<{ pid: number; pgid: number | null; addresses: string[] }> {
  const out: Array<{ pid: number; pgid: number | null; addresses: string[] }> = [];
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    const last = out[out.length - 1];
    if (/^p\d+$/.test(line)) out.push({ pid: Number(line.slice(1)), pgid: null, addresses: [] });
    else if (/^g\d+$/.test(line) && last) last.pgid = Number(line.slice(1));
    else if (line.startsWith('n') && last) {
      const name = line.slice(1);
      const idx = name.lastIndexOf(':');
      last.addresses.push(idx > 0 ? name.slice(0, idx) : name);
    }
  }
  return out;
}

/** macOS: `lsof -nP -iTCP:<port> -sTCP:LISTEN -Fpg`; owned when every listener is `pid` or in its process group. */
async function proveDarwin(port: number, pid: number, platform: NodeJS.Platform, runner: ProcessCommandRunner): Promise<PortOwnershipProof> {
  const r = await runner(toolPath(platform, 'lsof'), ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpgn'], {
    timeoutMs: 8000,
    env: { LC_ALL: 'C', LANG: 'C' },
  });
  if (r.error || r.exitCode === null) return { status: 'unavailable', reason: `lsof unavailable: ${r.error ?? 'no exit code'}` };
  // A process whose socket names were not reported still counts (fail closed).
  const listeners = parseLsofListeners(r.stdout).filter((l) => l.addresses.length === 0 || l.addresses.some(listenerAcceptsLoopbackV4));
  if (listeners.length === 0) {
    // lsof exits 1 with no output when nothing matched; anything on stderr is a failure.
    if (r.exitCode === 1 && !r.stderr.trim()) return { status: 'none', method: 'lsof', reason: `Nothing listens on 127.0.0.1:${port}.` };
    if (r.exitCode === 0) return { status: 'none', method: 'lsof', reason: `Nothing listens on 127.0.0.1:${port}.` };
    return { status: 'unavailable', reason: `lsof failed (exit ${r.exitCode}): ${r.stderr.trim().slice(0, 200)}` };
  }
  const pids = listeners.map((l) => l.pid);
  const foreign = listeners.filter((l) => l.pid !== pid && l.pgid !== pid);
  if (foreign.length > 0) {
    return {
      status: 'foreign',
      method: 'lsof',
      listenerPids: pids,
      reason: `127.0.0.1:${port} is not listened on by the managed child (pid ${pid}); listener pid(s) ${foreign.map((l) => l.pid).join(', ')}.`,
    };
  }
  return { status: 'owned', method: 'lsof', listenerPids: pids };
}

/** Parses `WINDOWS_PORT_OWNER_SCRIPT` output. `null` when the script did not run to completion. */
export function parseWindowsPortOwners(stdout: string): Array<{ address: string; chain: Array<{ pid: number; ticks: bigint }> }> | null {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines[lines.length - 1] !== 'OK') return null;
  const out: Array<{ address: string; chain: Array<{ pid: number; ticks: bigint }> }> = [];
  for (const line of lines.slice(0, -1)) {
    const m = /^L (\S+) (.+)$/.exec(line);
    if (!m) return null;
    const chain: Array<{ pid: number; ticks: bigint }> = [];
    for (const part of m[2]!.trim().split(/\s+/)) {
      const pm = /^(\d+):(\d+)$/.exec(part);
      if (!pm) return null;
      chain.push({ pid: Number(pm[1]), ticks: BigInt(pm[2]!) });
    }
    if (chain.length === 0) return null;
    out.push({ address: m[1]!, chain });
  }
  return out;
}

/**
 * True when `target` is the listener or one of its ancestors. A parent pid on Windows can be stale
 * (reused), so an ancestor link only counts when the ancestor was created no later than its child.
 */
function windowsChainOwnedBy(chain: Array<{ pid: number; ticks: bigint }>, target: number): boolean {
  if (chain[0]?.pid === target) return true;
  for (let i = 1; i < chain.length; i++) {
    const child = chain[i - 1]!;
    const parent = chain[i]!;
    if (parent.ticks === 0n || child.ticks === 0n || parent.ticks > child.ticks) return false;
    if (parent.pid === target) return true;
  }
  return false;
}

/** Parses `netstat -ano -p TCP`: listeners have the remote address `0.0.0.0:0` (locale-independent). */
export function parseNetstatListeners(stdout: string, port: number): Array<{ address: string; pid: number }> {
  const out: Array<{ address: string; pid: number }> = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const cols = raw.trim().split(/\s+/);
    if (cols.length < 5 || cols[0]!.toUpperCase() !== 'TCP') continue;
    const local = cols[1]!;
    const remote = cols[2]!;
    const pid = Number(cols[cols.length - 1]);
    const idx = local.lastIndexOf(':');
    if (idx < 0 || Number(local.slice(idx + 1)) !== port) continue;
    if (remote !== '0.0.0.0:0' && remote !== '[::]:0' && remote !== '*:*') continue;
    if (!Number.isInteger(pid) || pid < 0) continue;
    out.push({ address: local.slice(0, idx), pid });
  }
  return out;
}

async function proveWindows(port: number, pid: number, platform: NodeJS.Platform, runner: ProcessCommandRunner): Promise<PortOwnershipProof> {
  const env = { AGENT_OS_QUERY_PORT: String(port), AGENT_OS_QUERY_PID: String(pid) };
  const ps = await runner(toolPath(platform, 'powershell'), powershellArgs(WINDOWS_PORT_OWNER_SCRIPT), { timeoutMs: 30_000, env });
  const parsedOwners = ps.exitCode === 0 ? parseWindowsPortOwners(ps.stdout) : null;
  const owners = parsedOwners?.filter((o) => listenerAcceptsLoopbackV4(o.address)) ?? null;
  if (owners) {
    if (owners.length === 0) return { status: 'none', method: 'get-nettcpconnection', reason: `Nothing listens on 127.0.0.1:${port}.` };
    const pids = owners.map((o) => o.chain[0]!.pid);
    const foreign = owners.filter((o) => !windowsChainOwnedBy(o.chain, pid));
    if (foreign.length > 0) {
      return {
        status: 'foreign',
        method: 'get-nettcpconnection',
        listenerPids: pids,
        reason: `127.0.0.1:${port} is not listened on by the managed child (pid ${pid}); listener pid(s) ${foreign.map((o) => o.chain[0]!.pid).join(', ')}.`,
      };
    }
    return { status: 'owned', method: 'get-nettcpconnection', listenerPids: pids };
  }
  // Fallback: netstat (no process tree; only the child pid itself counts as the owner).
  const ns = await runner(toolPath(platform, 'netstat'), ['-ano', '-p', 'TCP'], { timeoutMs: 15_000 });
  if (ns.exitCode !== 0 || ns.error) {
    return {
      status: 'unavailable',
      reason: `Get-NetTCPConnection failed (${ps.error ?? `exit ${ps.exitCode}`}) and netstat failed (${ns.error ?? `exit ${ns.exitCode}`}).`,
    };
  }
  const listeners = parseNetstatListeners(ns.stdout, port).filter((l) => listenerAcceptsLoopbackV4(l.address));
  if (listeners.length === 0) return { status: 'none', method: 'netstat', reason: `Nothing listens on 127.0.0.1:${port}.` };
  const pids = listeners.map((l) => l.pid);
  const foreign = listeners.filter((l) => l.pid !== pid);
  if (foreign.length > 0) {
    return {
      status: 'foreign',
      method: 'netstat',
      listenerPids: pids,
      reason: `127.0.0.1:${port} is not listened on by the managed child (pid ${pid}); listener pid(s) ${foreign.map((l) => l.pid).join(', ')}.`,
    };
  }
  return { status: 'owned', method: 'netstat', listenerPids: pids };
}

/**
 * Proves who listens on TCP `port`. `owned` only when at least one listener exists and every
 * listener is `pid` (or, on POSIX, in its process group; on Windows, a verified descendant).
 *
 * `opts.includeAccepted` (Linux): also require every server-side socket on the port that a live
 * process still holds to belong to `pid`'s group, so a co-listener (SO_REUSEPORT) that accepted a
 * connection and already dropped its listener is still reported `foreign`. macOS / Windows list
 * listeners only.
 */
export async function proveLoopbackPortOwnership(
  port: number,
  pid: number,
  deps: ProcessToolDeps = {},
  opts: { includeAccepted?: boolean } = {},
): Promise<PortOwnershipProof> {
  const { platform, runner } = depsOf(deps);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(pid) || pid <= 0) {
    return { status: 'unavailable', reason: 'Invalid port or pid.' };
  }
  try {
    if (platform === 'linux') return await proveLinux(port, pid, opts.includeAccepted === true);
    if (platform === 'win32') return await proveWindows(port, pid, platform, runner);
    if (platform === 'darwin' || platform === 'freebsd' || platform === 'openbsd') return await proveDarwin(port, pid, platform, runner);
  } catch (err) {
    return { status: 'unavailable', reason: `Port ownership check failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { status: 'unavailable', reason: `No port ownership proof is implemented for ${platform}.` };
}
