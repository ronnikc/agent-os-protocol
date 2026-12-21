// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Panel-managed local model server processes (`@agent-os/providers`).
 *
 * The Panel itself spawns an operator-configured server binary (llama.cpp `llama-server`, or any
 * OpenAI-compatible server that accepts the same flags) with a fixed argv and no shell:
 *
 *     <bin> --model <path> --host 127.0.0.1 --port <panel-chosen port> --alias <modelId>
 *
 * (a `.js`/`.mjs`/`.cjs` binary runs under the current Node executable, so a scripted server works
 * on every OS). The supervisor:
 * - picks a free loopback port and refuses to start when that port is already bound (a foreign
 *   process listening there could otherwise impersonate the server);
 * - tracks the child (pid, process group on POSIX, `taskkill /T /F` tree kill on Windows), kills it
 *   on stop, on supervisor shutdown and on Node process exit, and records a crash as `exited`;
 * - records every live child in a durable ledger (`ledgerPath`): one atomically written file per
 *   entry in `<ledger>.d/` (`ManagedModelServerLedgerStore`), so Panels sharing one user-data dir
 *   never rewrite each other's entries and cannot lose them; it records pid, process group,
 *   port, binary and executable real paths, the OS start-time identity of the child, and the owner
 *   (Panel) pid, start-time identity and boot id. A new supervisor (Panel boot) reaps ledger
 *   entries whose owner is gone (e.g. the Panel was SIGKILLed) but only when the recorded process
 *   is still alive AND its start-time identity and executable still match, so a reused pid is
 *   never killed;
 * - reports a server `running` only after `GET /v1/models` on the assigned port lists the alias;
 * - `verifyIdentity` proves, at the moment it is called, that the endpoint is this exact live child
 *   on its assigned port (every LISTEN socket on the port is held by the child or its process
 *   group/tree: Linux procfs socket inodes, macOS `lsof`, Windows `Get-NetTCPConnection` with a
 *   `netstat` fallback; see `managed-process-identity.ts`) and that `/v1/models` lists the expected
 *   model id. When the OS tool is missing or fails, the identity is not verified (fail closed);
 * - `proveListenerOwnership` re-proves port ownership for one tracked server (called before and
 *   after every evaluation call of a verified evaluation, so an SO_REUSEPORT co-listener bound
 *   mid-suite is caught while it is bound; Linux also counts connections it already accepted).
 *
 * It never adopts a server it did not spawn. Artifact digests are computed by the caller from the
 * model file on disk, never taken from a request.
 */

import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  proveLoopbackPortOwnership,
  readProcessIdentity,
  sameExecutable,
  type PortOwnershipMethod,
  type PortOwnershipProof,
  type ProcessToolDeps,
} from './managed-process-identity.js';
import { detectModelArtifactFormat, modelFileSha256, type ModelArtifactFormat } from './hardware-profiler.js';

export const MODEL_SERVER_UNAVAILABLE_CODE = 'FORGE_MODEL_SERVER_UNAVAILABLE' as const;
export const MODEL_SERVER_PORT_IN_USE_CODE = 'FORGE_MODEL_SERVER_PORT_IN_USE' as const;
export const MODEL_SERVER_NOT_FOUND_CODE = 'FORGE_MODEL_SERVER_NOT_FOUND' as const;
export const MODEL_SERVER_NOT_OWNED_CODE = 'FORGE_SERVER_NOT_OWNED' as const;
export const MODEL_SERVER_ARTIFACT_REPLACED_CODE = 'FORGE_ARTIFACT_REPLACED' as const;
export const MODEL_SERVER_LIMIT_CODE = 'FORGE_MODEL_SERVER_LIMIT' as const;
export const MODEL_SERVER_INVALID_CODE = 'FORGE_MODEL_SERVER_INVALID' as const;

function sha256ArtifactOnDisk(artifactPath: string, kind: 'file' | 'directory'): string {
  if (kind === 'file') {
    return `sha256:${modelFileSha256(artifactPath)}`;
  }
  const root = resolve(artifactPath);
  const files: string[] = [];
  const walk = (abs: string): void => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const p = join(abs, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Artifact directory contains a symlink: ${relative(root, p)}`);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile()) files.push(p);
      else throw new Error(`Artifact directory contains a special file: ${relative(root, p)}`);
    }
  };
  walk(root);
  if (files.length === 0) throw new Error('Artifact directory is empty.');
  const rels = files.map((f) => ({ abs: f, rel: relative(root, f).split(sep).join('/') }));
  rels.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const outer = createHash('sha256');
  for (const f of rels) {
    const fileHash = modelFileSha256(f.abs);
    outer.update(`${f.rel}\0${fileHash}\n`);
  }
  return `sha256:${outer.digest('hex')}`;
}

function sha256FileHex(filePath: string): string | undefined {
  try {
    return `sha256:${modelFileSha256(filePath)}`;
  } catch {
    return undefined;
  }
}

export type ManagedModelServerKind = 'llama-server' | 'openai-compatible';
export type ManagedModelServerState = 'starting' | 'running' | 'stopping' | 'stopped' | 'exited' | 'failed';

export class ManagedModelServerError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ManagedModelServerError';
  }
}

export interface ManagedModelServerRecord {
  /** Present only if these settings were passed to this child at launch. */
  launchProfileDigest?: string;
  serverId: string;
  kind: ManagedModelServerKind;
  binary: string;
  binarySha256?: string;
  pid: number;
  host: '127.0.0.1';
  port: number;
  baseUrl: string;
  modelId: string;
  modelPath: string;
  artifactDigest: string;
  artifactKind: 'file' | 'directory';
  artifactFormat?: ModelArtifactFormat;
  tokenizerRef?: string;
  tokenizerDigest?: string;
  chatTemplateRef?: string;
  chatTemplateDigest?: string;
  toolPolicyId?: string;
  toolPolicyDigest?: string;
  coldStartMs?: number;
  runId?: string;
  state: ManagedModelServerState;
  startedAt: string;
  readyAt?: string;
  exitedAt?: string;
  exitCode?: number | null;
  exitSignal?: string | null;
  error?: string;
  startedByPanel: true;
}

export interface ManagedModelServerStartInput {
  launchProfile?: {
    profileDigest: string;
    contextTokens: number;
    gpuLayers?: number | 'auto';
    kvCacheQuant?: 'f16' | 'q8_0' | 'q4_0';
    flashAttention?: boolean;
  };
  modelPath: string;
  modelId: string;
  artifactDigest: string;
  artifactKind: 'file' | 'directory';
  tokenizerRef?: string;
  tokenizerDigest?: string;
  chatTemplateRef?: string;
  chatTemplateDigest?: string;
  toolPolicyId?: string;
  toolPolicyDigest?: string;
  runId?: string;
}

export interface ManagedModelServerIdentity {
  ok: boolean;
  code?: typeof MODEL_SERVER_ARTIFACT_REPLACED_CODE | typeof MODEL_SERVER_NOT_OWNED_CODE;
  endpointKind?: 'verified_managed_server' | 'unverified_external_alias';
  loadedWeightsAttested?: boolean;
  externalAliasWarning?: boolean;
  reason?: string;
  record?: ManagedModelServerRecord;
  lastVerifiedProfile?: ManagedModelServerRecord;
  /** How the listening socket was tied to the child (OS-specific proof). */
  portOwnership?: PortOwnershipMethod;
  models?: string[];
}

export interface ManagedModelServerSupervisorOptions {
  /** Absolute path of the server binary (`AGENT_OS_FORGE_MODEL_SERVER_BIN`). */
  binaryPath?: string;
  /** Defaults to `llama-server` when the binary is named so, else `openai-compatible`. */
  kind?: ManagedModelServerKind;
  /** Readiness deadline. Default 180 s (`AGENT_OS_FORGE_MODEL_SERVER_STARTUP_MS`). */
  startupTimeoutMs?: number;
  /** Max concurrently tracked live servers. Default 4. */
  maxServers?: number;
  /** Test seam: choose the port (the pre-spawn bind check still runs). */
  allocatePort?: () => Promise<number>;
  fetchImpl?: typeof fetch;
  /** Extra environment variable names passed to the child (e.g. GPU selection). */
  passEnv?: readonly string[];
  /**
   * Durable ledger of live children (`<forge stateDir>/model-servers.ledger.json`). Entries are
   * written one file each under `<forge stateDir>/model-servers.ledger.d/`; the single JSON file is
   * only read (entries written by earlier versions) and pruned by the reaper. Without it no ledger
   * is written and nothing is reaped.
   */
  ledgerPath?: string;
  /** Reap orphaned ledger entries when the supervisor is constructed. Default true with `ledgerPath`. */
  reapOrphansOnStart?: boolean;
  /** Identifies this supervisor's owner boot in the ledger. Default: a random UUID per instance. */
  bootId?: string;
  /** Test seam for the OS tools used for port ownership and process identity. */
  processTools?: ProcessToolDeps;
}

/** One live Panel-managed child, as persisted in the ledger. */
export interface ManagedModelServerLedgerEntry {
  serverId: string;
  pid: number;
  /** Process group id (POSIX: the child leads its own group); `null` on Windows. */
  pgid: number | null;
  port: number;
  /** Real path of the configured server binary. */
  binary: string;
  /** Real path of the executable actually spawned (the Node binary for a script server). */
  executable: string;
  /** OS start-time identity of the child (`null` when it could not be read: never reaped then). */
  startIdentity: string | null;
  modelId: string;
  startedAt: string;
  ownerPid: number;
  ownerStartIdentity: string | null;
  bootId: string;
}

export interface ManagedModelServerLedger {
  schemaVersion: 1;
  entries: ManagedModelServerLedgerEntry[];
}

export interface ManagedModelServerOrphanReport {
  at: string;
  /** Orphans whose identity matched and that were killed (process tree). */
  reaped: Array<{ serverId: string; pid: number; port: number }>;
  /** Entries dropped without killing anything (dead, reused pid, unverifiable identity). */
  skipped: Array<{ serverId: string; pid: number; reason: string }>;
  /** Entries left in place (their owner is still running, or the orphan could not be killed). */
  kept: Array<{ serverId: string; pid: number; reason: string }>;
}

export const MANAGED_MODEL_SERVER_LEDGER_FILE = 'model-servers.ledger.json';

function pidAlive(pid: number): boolean {
  let alive: boolean;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (err) {
    alive = (err as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (alive && process.platform === 'linux') {
    // A zombie (exited, not yet reaped by its new parent) holds no port and cannot be killed.
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z') return false;
    } catch {
      // procfs unreadable: keep the kill(0) answer
    }
  }
  return alive;
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function validLedgerEntry(e: unknown): e is ManagedModelServerLedgerEntry {
  const x = e as Partial<ManagedModelServerLedgerEntry> | null;
  return (
    !!x &&
    typeof x.serverId === 'string' &&
    Number.isInteger(x.pid) && (x.pid as number) > 0 &&
    Number.isInteger(x.port) &&
    typeof x.executable === 'string' &&
    typeof x.bootId === 'string' &&
    Number.isInteger(x.ownerPid) &&
    (x.startIdentity === null || typeof x.startIdentity === 'string') &&
    (x.pgid === null || Number.isInteger(x.pgid))
  );
}

/** Entries of the legacy single-file ledger (written by earlier versions); missing/unreadable = none. */
function readLegacyLedgerEntries(path: string): ManagedModelServerLedgerEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return [];
  }
  const entries = (parsed as { entries?: unknown })?.entries;
  return Array.isArray(entries) ? entries.filter(validLedgerEntry) : [];
}

/** Atomic write (temp file in the same directory, fsync, rename), mode 0600. */
function writeFileAtomic(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

const LEDGER_ENTRY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const LEDGER_ENTRY_FILE_RE = /^([A-Za-z0-9_-]{1,64})\.json$/;

/** Directory of the per-entry ledger files for `ledgerPath` (`model-servers.ledger.json` -> `model-servers.ledger.d`). */
export function managedModelServerLedgerDir(ledgerPath: string): string {
  return `${ledgerPath.replace(/\.json$/i, '')}.d`;
}

/**
 * The durable ledger: ONE file per live child (`<dir>/<serverId>.json`, atomic write, 0600), so
 * writers in different processes (two Panels on one user-data dir) never read-modify-write a
 * shared file and no entry can be lost. Each owner only creates and deletes its own entries' files;
 * the reaper deletes the files of entries it resolved. The legacy single-file ledger is still read
 * (merged; a per-entry file wins for the same serverId) and pruned by the reaper.
 */
export class ManagedModelServerLedgerStore {
  readonly dir: string;

  constructor(readonly ledgerPath: string) {
    this.dir = managedModelServerLedgerDir(ledgerPath);
  }

  private entryPath(serverId: string): string {
    if (!LEDGER_ENTRY_ID_RE.test(serverId)) throw new Error(`Invalid ledger entry id '${serverId.slice(0, 80)}'.`);
    return join(this.dir, `${serverId}.json`);
  }

  /** Every entry: per-entry files plus legacy single-file entries not shadowed by one. */
  read(): ManagedModelServerLedger {
    const byId = new Map<string, ManagedModelServerLedgerEntry>();
    let names: string[] = [];
    try {
      names = readdirSync(this.dir);
    } catch {
      names = [];
    }
    for (const name of names.sort()) {
      const m = LEDGER_ENTRY_FILE_RE.exec(name);
      if (!m) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(join(this.dir, name), 'utf8'));
      } catch {
        continue; // removed meanwhile (writes are atomic renames, so never half-written)
      }
      if (validLedgerEntry(parsed) && parsed.serverId === m[1]) byId.set(parsed.serverId, parsed);
    }
    for (const e of readLegacyLedgerEntries(this.ledgerPath)) {
      if (!byId.has(e.serverId)) byId.set(e.serverId, e);
    }
    return { schemaVersion: 1, entries: [...byId.values()] };
  }

  /** Records (or replaces) one entry. */
  put(entry: ManagedModelServerLedgerEntry): void {
    if (!validLedgerEntry(entry)) throw new Error('Invalid ledger entry.');
    writeFileAtomic(this.entryPath(entry.serverId), JSON.stringify(entry, null, 2));
  }

  /** Deletes one entry's file (a missing file is fine). */
  remove(serverId: string): void {
    try {
      unlinkSync(this.entryPath(serverId));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  /** Deletes resolved entries: their files, and their rows in the legacy file (removed once empty). */
  removeResolved(serverIds: ReadonlySet<string>): void {
    for (const id of serverIds) {
      if (LEDGER_ENTRY_ID_RE.test(id)) this.remove(id);
    }
    const legacy = readLegacyLedgerEntries(this.ledgerPath);
    const keep = legacy.filter((e) => !serverIds.has(e.serverId));
    if (keep.length === legacy.length) return;
    if (keep.length === 0) rmSync(this.ledgerPath, { force: true });
    else writeFileAtomic(this.ledgerPath, JSON.stringify({ schemaVersion: 1, entries: keep }, null, 2));
  }
}

/** Reads the ledger (per-entry files plus legacy entries); a missing or unreadable ledger is empty. */
export function readManagedModelServerLedger(path: string): ManagedModelServerLedger {
  return new ManagedModelServerLedgerStore(path).read();
}

/** Kills a process tree: POSIX process group SIGTERM, then SIGKILL after `graceMs`; Windows `taskkill /T /F`. */
async function killProcessTree(pid: number, pgid: number | null, graceMs = 5000): Promise<boolean> {
  if (process.platform === 'win32') {
    await new Promise<void>((res) => execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15_000 }, () => res()));
  } else {
    const target = pgid === pid ? -pid : pid;
    try {
      process.kill(target, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already gone
      }
    }
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && pidAlive(pid)) await new Promise((r) => setTimeout(r, 100));
  if (pidAlive(pid) && process.platform !== 'win32') {
    try {
      process.kill(pgid === pid ? -pid : pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // gone
      }
    }
    const killDeadline = Date.now() + 3000;
    while (Date.now() < killDeadline && pidAlive(pid)) await new Promise((r) => setTimeout(r, 100));
  }
  return !pidAlive(pid);
}

const DEFAULT_PASS_ENV = [
  'PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL',
  'LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH', 'CUDA_VISIBLE_DEVICES', 'HIP_VISIBLE_DEVICES', 'ROCR_VISIBLE_DEVICES',
  'HSA_OVERRIDE_GFX_VERSION', 'GGML_VK_VISIBLE_DEVICES',
];

export function managedModelServerOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): ManagedModelServerSupervisorOptions {
  const bin = env.AGENT_OS_FORGE_MODEL_SERVER_BIN?.trim();
  const kindRaw = env.AGENT_OS_FORGE_MODEL_SERVER_KIND?.trim();
  const startup = Number.parseInt(env.AGENT_OS_FORGE_MODEL_SERVER_STARTUP_MS ?? '', 10);
  return {
    ...(bin ? { binaryPath: bin } : {}),
    ...(kindRaw === 'llama-server' || kindRaw === 'openai-compatible' ? { kind: kindRaw } : {}),
    ...(Number.isFinite(startup) && startup >= 1000 ? { startupTimeoutMs: Math.min(startup, 30 * 60_000) } : {}),
  };
}

/** Free loopback port chosen by the OS. */
export function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (port > 0 ? resolvePort(port) : reject(new Error('no port'))));
    });
  });
}

/** Resolves true when 127.0.0.1:port can be bound right now (nothing listens there). */
export function isLoopbackPortFree(port: number): Promise<boolean> {
  return new Promise((resolveFree) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', () => resolveFree(false));
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      srv.close(() => resolveFree(true));
    });
  });
}

/** Normalises a loopback URL to `127.0.0.1:<port>` (localhost → 127.0.0.1). `null` for anything else. */
export function normalizeLoopbackEndpoint(rawUrl: string): { host: '127.0.0.1'; port: number } | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' || u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost') return null;
  const port = u.port ? Number(u.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: '127.0.0.1', port };
}

interface Tracked {
  record: ManagedModelServerRecord;
  child: ChildProcess;
  exited: Promise<void>;
  stopRequested: boolean;
  /** Ledger entry while the child is alive (removed on exit). */
  ledger?: ManagedModelServerLedgerEntry;
}

export class ManagedModelServerSupervisor {
  private readonly servers = new Map<string, Tracked>();
  /** Slots reserved by `start()` calls that have not registered their child yet. */
  private pendingStarts = 0;
  private readonly fetchImpl: typeof fetch;
  private readonly startupTimeoutMs: number;
  private readonly maxServers: number;
  private readonly passEnv: readonly string[];
  private exitHandlerInstalled = false;
  private readonly onProcessExit = (): void => this.killAllSync();
  readonly bootId: string;
  private readonly ownerIdentity: Promise<string | null>;
  private readonly ledgerStore: ManagedModelServerLedgerStore | null;
  /** Resolves once orphaned ledger entries from earlier owners were reaped (immediately without a ledger). */
  readonly orphanReap: Promise<ManagedModelServerOrphanReport | null>;
  private lastOrphanReport: ManagedModelServerOrphanReport | null = null;
  private lastVerifiedProfile?: ManagedModelServerRecord;

  getLastVerifiedProfile(): ManagedModelServerRecord | undefined {
    return this.lastVerifiedProfile ? { ...this.lastVerifiedProfile } : undefined;
  }

  constructor(private readonly options: ManagedModelServerSupervisorOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 180_000;
    this.maxServers = Math.max(1, options.maxServers ?? 4);
    this.passEnv = [...DEFAULT_PASS_ENV, ...(options.passEnv ?? [])];
    this.bootId = options.bootId ?? randomUUID();
    this.ledgerStore = options.ledgerPath ? new ManagedModelServerLedgerStore(options.ledgerPath) : null;
    this.ownerIdentity = options.ledgerPath
      ? readProcessIdentity(process.pid, options.processTools).then((id) => id.startIdentity, () => null)
      : Promise.resolve(null);
    this.ownerIdentity.catch(() => undefined);
    this.orphanReap =
      options.ledgerPath && options.reapOrphansOnStart !== false
        ? this.reapOrphans().catch(() => null)
        : Promise.resolve(null);
  }

  /** The last orphan reap report (null before it completed or without a ledger). */
  orphanReport(): ManagedModelServerOrphanReport | null {
    return this.lastOrphanReport ? structuredClone(this.lastOrphanReport) : null;
  }

  /**
   * Reaps ledger entries left by an owner that is no longer running (Panel SIGKILLed, crashed or
   * powered off). An entry is killed only when its process is alive and BOTH its OS start-time
   * identity and its executable real path match what was recorded at spawn; a pid the OS reused
   * for another process is dropped from the ledger without being signalled.
   */
  async reapOrphans(): Promise<ManagedModelServerOrphanReport> {
    const store = this.ledgerStore;
    const report: ManagedModelServerOrphanReport = { at: new Date().toISOString(), reaped: [], skipped: [], kept: [] };
    if (!store) return report;
    const tools = this.options.processTools;
    const platform = tools?.platform ?? process.platform;
    const resolved = new Set<string>();
    for (const e of store.read().entries) {
      if (e.bootId === this.bootId) continue;
      // Owner still running (another Panel / service on this state dir): never touch its children.
      if (pidAlive(e.ownerPid) && e.ownerStartIdentity) {
        const owner = await readProcessIdentity(e.ownerPid, tools);
        if (owner.startIdentity === e.ownerStartIdentity) {
          report.kept.push({ serverId: e.serverId, pid: e.pid, reason: `owner pid ${e.ownerPid} is still running` });
          continue;
        }
      }
      if (!pidAlive(e.pid)) {
        report.skipped.push({ serverId: e.serverId, pid: e.pid, reason: 'process is no longer running' });
        resolved.add(e.serverId);
        continue;
      }
      const live = await readProcessIdentity(e.pid, tools);
      if (!e.startIdentity || !live.startIdentity) {
        report.skipped.push({ serverId: e.serverId, pid: e.pid, reason: 'start-time identity unavailable; not killed' });
        resolved.add(e.serverId);
        continue;
      }
      if (live.startIdentity !== e.startIdentity) {
        report.skipped.push({ serverId: e.serverId, pid: e.pid, reason: 'pid reused by another process (start time differs); not killed' });
        resolved.add(e.serverId);
        continue;
      }
      if (!sameExecutable(live.executable, e.executable, platform)) {
        report.skipped.push({ serverId: e.serverId, pid: e.pid, reason: 'executable differs from the recorded server; not killed' });
        resolved.add(e.serverId);
        continue;
      }
      const gone = await killProcessTree(e.pid, platform === 'win32' ? null : e.pgid);
      if (gone) {
        report.reaped.push({ serverId: e.serverId, pid: e.pid, port: e.port });
        resolved.add(e.serverId);
      } else {
        report.kept.push({ serverId: e.serverId, pid: e.pid, reason: 'orphan survived SIGKILL / taskkill; retried at next boot' });
      }
    }
    // Only the resolved entries' files are deleted: entries other writers added meanwhile are untouched.
    if (resolved.size > 0) {
      try {
        store.removeResolved(resolved);
      } catch {
        // best effort: the next boot retries
      }
    }
    this.lastOrphanReport = report;
    return report;
  }

  /** Records one live child's ledger entry (its own file; never rewrites other entries). */
  private recordLedger(entry: ManagedModelServerLedgerEntry): void {
    try {
      this.ledgerStore?.put(entry);
    } catch {
      // A ledger write failure must not take the server down; the exit handlers still kill it.
    }
  }

  /** Deletes one child's ledger entry (its own file only). */
  private forgetLedger(t: Tracked): void {
    if (!t.ledger) return;
    const id = t.ledger.serverId;
    t.ledger = undefined;
    try {
      this.ledgerStore?.remove(id);
    } catch {
      // best effort: the next boot finds the child dead and drops the entry
    }
  }

  /** The configured binary after validation, or the reason it is unusable. */
  binaryStatus(): { configured: boolean; binary?: string; kind?: ManagedModelServerKind; reason?: string } {
    const raw = this.options.binaryPath;
    if (!raw) {
      return { configured: false, reason: 'No model server binary configured (set AGENT_OS_FORGE_MODEL_SERVER_BIN to llama-server or an OpenAI-compatible server).' };
    }
    if (!isAbsolute(raw)) return { configured: false, reason: 'AGENT_OS_FORGE_MODEL_SERVER_BIN must be an absolute path.' };
    let real: string;
    try {
      real = realpathSync(raw);
      if (!statSync(real).isFile()) return { configured: false, reason: 'AGENT_OS_FORGE_MODEL_SERVER_BIN is not a file.' };
      if (!this.isScript(real) && process.platform !== 'win32') accessSync(real, fsConstants.X_OK);
    } catch (err) {
      return { configured: false, reason: `AGENT_OS_FORGE_MODEL_SERVER_BIN is not an executable file: ${err instanceof Error ? err.message : String(err)}` };
    }
    const name = basename(real).toLowerCase();
    const kind = this.options.kind ?? (name.startsWith('llama-server') ? 'llama-server' : 'openai-compatible');
    return { configured: true, binary: real, kind };
  }

  private isScript(path: string): boolean {
    return ['.js', '.mjs', '.cjs'].includes(extname(path).toLowerCase());
  }

  list(): ManagedModelServerRecord[] {
    return [...this.servers.values()].map((t) => ({ ...t.record }));
  }

  get(serverId: string): ManagedModelServerRecord | undefined {
    const t = this.servers.get(serverId);
    return t ? { ...t.record } : undefined;
  }

  private childAlive(t: Tracked): boolean {
    if (t.child.exitCode !== null || t.child.signalCode !== null) return false;
    try {
      process.kill(t.record.pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  private childEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const k of this.passEnv) {
      const v = process.env[k];
      if (v !== undefined) env[k] = v;
    }
    return env;
  }

  private installExitHandler(): void {
    if (this.exitHandlerInstalled) return;
    process.on('exit', this.onProcessExit);
    this.exitHandlerInstalled = true;
  }

  /**
   * Spawns the server for a model whose digest the caller computed from disk. Resolves once the
   * child is spawned (`starting`); `waitReady` resolves when `/v1/models` lists the alias.
   */
  async start(input: ManagedModelServerStartInput): Promise<{ record: ManagedModelServerRecord; ready: Promise<ManagedModelServerRecord> }> {
    const bin = this.binaryStatus();
    if (!bin.configured || !bin.binary || !bin.kind) {
      throw new ManagedModelServerError(MODEL_SERVER_UNAVAILABLE_CODE, bin.reason ?? 'Model server unavailable.', 501);
    }
    if (bin.kind === 'llama-server' && input.artifactKind !== 'file') {
      throw new ManagedModelServerError(
        MODEL_SERVER_INVALID_CODE,
        'llama-server serves a single GGUF file; merge and quantize the run first (or configure an OpenAI-compatible server that loads directories).',
        400,
      );
    }
    // Reserve the slot synchronously, before the first await: concurrent starts each see the
    // reservations of the others, so `maxServers` cannot be exceeded by racing requests.
    const live = [...this.servers.values()].filter((t) => t.record.state === 'starting' || t.record.state === 'running' || t.record.state === 'stopping');
    if (live.length + this.pendingStarts >= this.maxServers) {
      throw new ManagedModelServerError(MODEL_SERVER_LIMIT_CODE, `At most ${this.maxServers} managed model servers can run at once.`, 409);
    }
    this.pendingStarts += 1;
    let reserved = true;
    const releaseSlot = (): void => {
      if (reserved) {
        reserved = false;
        this.pendingStarts -= 1;
      }
    };
    try {
      return await this.startReserved(input, bin as { binary: string; kind: ManagedModelServerKind }, releaseSlot);
    } finally {
      // Released on failure; on success `startReserved` already handed the slot to the registered child.
      releaseSlot();
    }
  }

  private async startReserved(
    input: ManagedModelServerStartInput,
    bin: { binary: string; kind: ManagedModelServerKind },
    handOffSlot: () => void,
  ): Promise<{ record: ManagedModelServerRecord; ready: Promise<ManagedModelServerRecord> }> {
    await this.orphanReap;
    const port = await (this.options.allocatePort ?? allocateLoopbackPort)();
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new ManagedModelServerError(MODEL_SERVER_INVALID_CODE, `Invalid port ${String(port)}.`, 500);
    }
    if (!(await isLoopbackPortFree(port))) {
      throw new ManagedModelServerError(
        MODEL_SERVER_PORT_IN_USE_CODE,
        `127.0.0.1:${port} is already bound by another process; refusing to start a managed server there.`,
        409,
      );
    }
    const args = ['--model', input.modelPath, '--host', '127.0.0.1', '--port', String(port), '--alias', input.modelId];
    const profile = input.launchProfile;
    if (profile) {
      const kv = profile.kvCacheQuant ?? 'f16';
      args.push('--ctx-size', String(profile.contextTokens), '--cache-type-k', kv, '--cache-type-v', kv,
        '--flash-attn', profile.flashAttention === false ? 'off' : 'on');
      if (typeof profile.gpuLayers === 'number') args.push('--n-gpu-layers', String(profile.gpuLayers));
    }
    const argv0 = this.isScript(bin.binary) ? process.execPath : bin.binary;
    const argv = this.isScript(bin.binary) ? [bin.binary, ...args] : args;
    const child = spawn(argv0, argv, {
      shell: false,
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: this.childEnv(),
    });
    let stderrTail = '';
    child.stderr?.on('data', (d: Buffer) => {
      stderrTail = (stderrTail + d.toString('utf8')).slice(-2000);
    });
    const spawned = await new Promise<{ ok: true } | { ok: false; error: string }>((res) => {
      child.once('spawn', () => res({ ok: true }));
      child.once('error', (err) => res({ ok: false, error: err.message }));
    });
    if (!spawned.ok || !child.pid) {
      throw new ManagedModelServerError(MODEL_SERVER_UNAVAILABLE_CODE, `Model server could not be started: ${spawned.ok ? 'no pid' : spawned.error}`, 501);
    }
    this.installExitHandler();
    const serverId = `msrv_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const binarySha256 = sha256FileHex(bin.binary);
    const detectedFormat = detectModelArtifactFormat(input.modelPath).format;
    const record: ManagedModelServerRecord = {
      serverId,
      kind: bin.kind,
      binary: basename(bin.binary),
      ...(binarySha256 ? { binarySha256 } : {}),
      pid: child.pid,
      host: '127.0.0.1',
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      ...(profile ? { launchProfileDigest: profile.profileDigest } : {}),
      modelId: input.modelId,
      modelPath: input.modelPath,
      artifactDigest: input.artifactDigest,
      artifactKind: input.artifactKind,
      ...(detectedFormat !== 'unknown' ? { artifactFormat: detectedFormat } : {}),
      ...(input.tokenizerRef ? { tokenizerRef: input.tokenizerRef } : {}),
      ...(input.tokenizerDigest ? { tokenizerDigest: input.tokenizerDigest } : {}),
      ...(input.chatTemplateRef ? { chatTemplateRef: input.chatTemplateRef } : {}),
      ...(input.chatTemplateDigest ? { chatTemplateDigest: input.chatTemplateDigest } : {}),
      ...(input.toolPolicyId ? { toolPolicyId: input.toolPolicyId } : {}),
      ...(input.toolPolicyDigest ? { toolPolicyDigest: input.toolPolicyDigest } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      state: 'starting',
      startedAt: new Date().toISOString(),
      startedByPanel: true,
    };
    const tracked: Tracked = {
      record,
      child,
      stopRequested: false,
      exited: new Promise<void>((res) => {
        child.once('exit', (code, signal) => {
          record.exitedAt = new Date().toISOString();
          record.exitCode = code;
          record.exitSignal = signal;
          if (tracked.stopRequested) record.state = 'stopped';
          else {
            record.state = record.state === 'starting' ? 'failed' : 'exited';
            record.error = `Server exited unexpectedly (${code ?? signal})${stderrTail ? `: ${stderrTail.trim().slice(-400)}` : ''}`;
          }
          this.forgetLedger(tracked);
          res();
        });
      }),
    };
    this.servers.set(serverId, tracked);
    handOffSlot(); // the registered child now counts as live
    if (this.ledgerStore) {
      const [identity, ownerStartIdentity] = await Promise.all([
        readProcessIdentity(child.pid, this.options.processTools),
        this.ownerIdentity,
      ]);
      if (child.exitCode === null && child.signalCode === null) {
        tracked.ledger = {
          serverId,
          pid: child.pid,
          pgid: process.platform === 'win32' ? null : child.pid,
          port,
          binary: bin.binary,
          executable: realOrSelf(argv0),
          startIdentity: identity.startIdentity,
          modelId: input.modelId,
          startedAt: record.startedAt,
          ownerPid: process.pid,
          ownerStartIdentity,
          bootId: this.bootId,
        };
        this.recordLedger(tracked.ledger);
      }
    }
    const ready = this.waitReady(tracked);
    ready.catch(() => undefined);
    return { record: { ...record }, ready };
  }

  private async listModels(port: number): Promise<string[] | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const resp = await this.fetchImpl(`http://127.0.0.1:${port}/v1/models`, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => undefined);
        return null;
      }
      const json = (await resp.json()) as { data?: Array<{ id?: unknown }> };
      return Array.isArray(json.data) ? json.data.map((m) => (typeof m?.id === 'string' ? m.id : '')).filter(Boolean) : [];
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async waitReady(t: Tracked): Promise<ManagedModelServerRecord> {
    const deadline = Date.now() + this.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (t.record.state !== 'starting') break;
      if (!this.childAlive(t)) break;
      const models = await this.listModels(t.record.port);
      if (models && models.includes(t.record.modelId) && this.childAlive(t) && t.record.state === 'starting') {
        const proof = await proveLoopbackPortOwnership(t.record.port, t.record.pid, this.options.processTools);
        if (proof.status === 'foreign' || (proof.status === 'none' && proof.method === 'procfs-inode')) {
          // Something else answers on the assigned port: never report it as this child's readiness.
          t.record.error = `127.0.0.1:${t.record.port} answered but is not listened on by the managed child (pid ${t.record.pid}).`;
          await this.kill(t);
          t.record.state = 'failed';
          break;
        }
        t.record.state = 'running';
        t.record.readyAt = new Date().toISOString();
        const startedMs = Date.parse(t.record.startedAt);
        const readyMs = Date.parse(t.record.readyAt);
        if (Number.isFinite(startedMs) && Number.isFinite(readyMs) && readyMs >= startedMs) {
          t.record.coldStartMs = readyMs - startedMs;
        }
        return { ...t.record };
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (t.record.state === 'starting') {
      t.record.error = `Server did not list model '${t.record.modelId}' on /v1/models within ${this.startupTimeoutMs} ms.`;
      await this.kill(t);
      t.record.state = 'failed';
    }
    throw new ManagedModelServerError(MODEL_SERVER_UNAVAILABLE_CODE, t.record.error ?? `Server is ${t.record.state}.`, 502);
  }

  private async kill(t: Tracked): Promise<void> {
    t.stopRequested = true;
    if (!this.childAlive(t)) return;
    const pid = t.record.pid;
    if (process.platform === 'win32') {
      await new Promise<void>((res) => execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => res()));
    } else {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        try {
          t.child.kill('SIGTERM');
        } catch {
          // already gone
        }
      }
    }
    const done = await Promise.race([t.exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 5000).unref())]);
    if (!done) {
      try {
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
        else process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          t.child.kill('SIGKILL');
        } catch {
          // gone
        }
      }
      await Promise.race([t.exited, new Promise((r) => setTimeout(r, 3000).unref())]);
    }
  }

  async stop(serverId: string, opts?: { requireOwnedMessage?: boolean }): Promise<ManagedModelServerRecord> {
    const t = this.servers.get(serverId);
    if (!t) {
      if (opts?.requireOwnedMessage) {
        throw new ManagedModelServerError(
          MODEL_SERVER_NOT_OWNED_CODE,
          `Server '${serverId}' is not owned by this Panel; refusing to stop an unrelated process.`,
          403,
        );
      }
      throw new ManagedModelServerError(MODEL_SERVER_NOT_FOUND_CODE, `Managed server '${serverId}' was not started by this Panel.`, 404);
    }
    if (this.childAlive(t)) {
      t.record.state = 'stopping';
      await this.kill(t);
    }
    if (!this.childAlive(t)) {
      if (t.record.state === 'stopping' || t.record.state === 'starting' || t.record.state === 'running') t.record.state = 'stopped';
    }
    return { ...t.record };
  }

  /**
   * Proves the endpoint at `baseUrl` is a live child this supervisor spawned, listening on the port
   * it assigned, serving `expectedModelId`. Never trusts a server it did not start.
   */
  async verifyIdentity(baseUrl: string, expectedModelId: string): Promise<ManagedModelServerIdentity> {
    const ep = normalizeLoopbackEndpoint(baseUrl);
    if (!ep) {
      return {
        ok: false,
        endpointKind: 'unverified_external_alias',
        loadedWeightsAttested: false,
        externalAliasWarning: true,
        reason: 'Endpoint is not an http loopback URL on 127.0.0.1/localhost.',
        ...(this.lastVerifiedProfile ? { lastVerifiedProfile: { ...this.lastVerifiedProfile } } : {}),
      };
    }
    const t = [...this.servers.values()].find((s) => s.record.port === ep.port && (s.record.state === 'running' || s.record.state === 'starting'));
    if (!t) {
      return {
        ok: false,
        endpointKind: 'unverified_external_alias',
        loadedWeightsAttested: false,
        externalAliasWarning: true,
        reason: `No Panel-managed server is running on 127.0.0.1:${ep.port}. External endpoint weights cannot be attested.`,
        ...(this.lastVerifiedProfile ? { lastVerifiedProfile: { ...this.lastVerifiedProfile } } : {}),
      };
    }
    if (t.record.state !== 'running') return { ok: false, record: { ...t.record }, loadedWeightsAttested: false, reason: `Managed server is ${t.record.state}.` };
    if (!this.childAlive(t)) return { ok: false, record: { ...t.record }, loadedWeightsAttested: false, reason: 'Managed server process is not alive.' };
    // Re-hash on-disk artifact to detect mid-session replacement (Sprint 37.6.0).
    let currentDigest: string | undefined;
    try {
      currentDigest = sha256ArtifactOnDisk(t.record.modelPath, t.record.artifactKind);
    } catch {
      currentDigest = undefined;
    }
    const normalizedExpected = t.record.artifactDigest.startsWith('sha256:')
      ? t.record.artifactDigest
      : `sha256:${t.record.artifactDigest}`;
    if (!currentDigest || currentDigest !== normalizedExpected) {
      return {
        ok: false,
        code: MODEL_SERVER_ARTIFACT_REPLACED_CODE,
        endpointKind: 'verified_managed_server',
        loadedWeightsAttested: false,
        externalAliasWarning: false,
        record: { ...t.record },
        ...(this.lastVerifiedProfile ? { lastVerifiedProfile: { ...this.lastVerifiedProfile } } : {}),
        reason: `Model artifact changed on disk or disappeared since server start (expected ${normalizedExpected}).`,
      };
    }
    const proof = await proveLoopbackPortOwnership(ep.port, t.record.pid, this.options.processTools);
    if (proof.status !== 'owned' || !proof.method) {
      const reason =
        proof.status === 'foreign'
          ? `127.0.0.1:${ep.port} is not listened on by the managed child (pid ${t.record.pid}).${proof.listenerPids?.length ? ` Listener pid(s): ${proof.listenerPids.join(', ')}.` : ''}`
          : proof.status === 'none'
            ? `Nothing listens on 127.0.0.1:${ep.port}.`
            : `Port ownership could not be proven on this host (${proof.reason ?? 'tool unavailable'}).`;
      return { ok: false, record: { ...t.record }, loadedWeightsAttested: false, reason };
    }
    const portOwnership: PortOwnershipMethod = proof.method;
    const models = await this.listModels(ep.port);
    if (!models) return { ok: false, record: { ...t.record }, portOwnership, loadedWeightsAttested: false, reason: '/v1/models did not answer.' };
    if (!models.includes(expectedModelId) || t.record.modelId !== expectedModelId) {
      return { ok: false, record: { ...t.record }, portOwnership, models, loadedWeightsAttested: false, reason: `/v1/models does not list '${expectedModelId}' for this server.` };
    }
    if (!this.childAlive(t)) return { ok: false, record: { ...t.record }, loadedWeightsAttested: false, reason: 'Managed server exited during verification.' };
    this.lastVerifiedProfile = { ...t.record };
    return {
      ok: true,
      endpointKind: 'verified_managed_server',
      loadedWeightsAttested: true,
      externalAliasWarning: false,
      record: { ...t.record },
      lastVerifiedProfile: { ...this.lastVerifiedProfile },
      portOwnership,
      models,
    };
  }

  /**
   * Re-proves, right now, that every listener able to take a connection to the server's
   * 127.0.0.1 port (and, on Linux, every accepted server-side socket a process still holds there)
   * belongs to this live, running child. Anything else (not running, exited, a foreign or missing
   * listener, the OS tool unavailable) is not `owned`.
   */
  async proveListenerOwnership(serverId: string): Promise<PortOwnershipProof> {
    const t = this.servers.get(serverId);
    if (!t) return { status: 'unavailable', reason: `Managed server '${serverId}' is not tracked.` };
    if (t.record.state !== 'running' || !this.childAlive(t)) {
      return { status: 'unavailable', reason: `Managed server '${serverId}' is ${this.childAlive(t) ? t.record.state : 'not alive'}.` };
    }
    const proof = await proveLoopbackPortOwnership(t.record.port, t.record.pid, this.options.processTools, { includeAccepted: true });
    if (proof.status === 'owned' && !this.childAlive(t)) {
      return { status: 'unavailable', reason: `Managed server '${serverId}' exited during the check.` };
    }
    return proof;
  }

  /** Synchronous tree kill of every live child (process `exit` handler). */
  killAllSync(): void {
    for (const t of this.servers.values()) {
      this.forgetLedger(t);
      if (t.child.exitCode !== null || t.child.signalCode !== null) continue;
      t.stopRequested = true;
      try {
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(t.record.pid), '/T', '/F'], { windowsHide: true });
        else process.kill(-t.record.pid, 'SIGKILL');
      } catch {
        try {
          t.child.kill('SIGKILL');
        } catch {
          // gone
        }
      }
    }
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.servers.values()].map((t) => this.kill(t).catch(() => undefined)));
    for (const t of this.servers.values()) this.forgetLedger(t);
    if (this.exitHandlerInstalled) {
      process.removeListener('exit', this.onProcessExit);
      this.exitHandlerInstalled = false;
    }
  }
}
