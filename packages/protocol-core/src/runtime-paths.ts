// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Three-Directory Runtime Path Separation, Multi-Workspace Registry & Loopback Security Guard.
 *
 * Decouples Agent OS Protocol so it can run identically from:
 * - A developer repo checkout (`mode: 'dev'`)
 * - A read-only installed desktop app bundle (`mode: 'desktop'`)
 *
 * Paths:
 * 1. `appResourcesDir` — read-only bundled panel UI, 68 agents, 79 skills, presets
 * 2. `userDataDir`     — writable OS app-data directory (SQLite, user skills/agents, workspaces, logs, sandboxes)
 * 3. `activeWorkspaceDir` — user-selected Git repository or non-Git folder
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { basename, join, resolve } from 'node:path';

export type RuntimeMode = 'dev' | 'desktop';

export interface RuntimePaths {
  mode: RuntimeMode;
  /** Read-only bundled app assets (panel SPA, bundled agents/skills, presets). */
  appResourcesDir: string;
  /** Writable per-user persistent app data directory. */
  userDataDir: string;
  /** Currently selected user project or document folder. */
  activeWorkspaceDir: string;
  panelDir: string;
  bundledAgentsDir: string;
  bundledSkillsDir: string;
  customAgentsDir: string;
  userSkillsDir: string;
  sharedMemDir: string;
  logsDir: string;
  observationsFile: string;
  tasksFile: string;
  busFile: string;
  lobbyStateFile: string;
  processStateFile: string;
  scheduledDir: string;
  scheduledConfigFile: string;
  scheduledStateDir: string;
  workspacesRegistryFile: string;
  sandboxesDir: string;
}

export interface ResolveRuntimePathsOptions {
  defaultRepoRoot: string;
  env?: NodeJS.ProcessEnv;
  desktopMode?: boolean;
  osPlatform?: NodeJS.Platform;
  homeDir?: string;
}

export function getDefaultOsUserDataDir(
  osPlatform: NodeJS.Platform = platform(),
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  if (osPlatform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    return join(appData, 'AgentOS');
  }
  if (osPlatform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'AgentOS');
  }
  const xdg = env.XDG_DATA_HOME || join(home, '.local', 'share');
  return join(xdg, 'agent-os');
}

export function resolveRuntimePaths(opts: ResolveRuntimePathsOptions): RuntimePaths {
  const env = opts.env ?? process.env;
  const isDesktop = Boolean(
    opts.desktopMode
    || env.AGENT_OS_DESKTOP_MODE === '1'
    || env.AGENT_OS_DESKTOP_MODE === 'true',
  );
  const mode: RuntimeMode = isDesktop ? 'desktop' : 'dev';

  const appResourcesDir = resolve(env.AGENT_OS_APP_RESOURCES_DIR?.trim() || opts.defaultRepoRoot);
  const userDataDir = resolve(
    env.AGENT_OS_USER_DATA_DIR?.trim()
    || (isDesktop
      ? getDefaultOsUserDataDir(opts.osPlatform, env, opts.homeDir)
      : join(appResourcesDir, 'agent-os')),
  );
  const activeWorkspaceDir = resolve(
    env.AGENT_OS_ACTIVE_WORKSPACE_DIR?.trim()
    || (isDesktop ? join(userDataDir, 'default-workspace') : appResourcesDir),
  );

  const sharedMemDir = join(userDataDir, 'shared-memory');
  const scheduledDir = join(appResourcesDir, 'agent-os', 'scheduled');
  const scheduledStateDir = isDesktop
    ? join(userDataDir, 'scheduled-state')
    : join(userDataDir, 'scheduled', 'state');

  return {
    mode,
    appResourcesDir,
    userDataDir,
    activeWorkspaceDir,
    panelDir: join(appResourcesDir, 'agent-os-panel'),
    bundledAgentsDir: join(appResourcesDir, 'agent-os', 'sub-agents', 'agents'),
    bundledSkillsDir: join(appResourcesDir, 'agent-os', 'sub-agents', 'skills'),
    customAgentsDir: join(userDataDir, 'training', 'agents'),
    userSkillsDir: join(userDataDir, 'training', 'skills'),
    sharedMemDir,
    logsDir: join(userDataDir, 'logs'),
    observationsFile: join(userDataDir, 'observations', 'current-session.jsonl'),
    tasksFile: join(sharedMemDir, 'tasks.jsonl'),
    busFile: join(sharedMemDir, 'bus.jsonl'),
    lobbyStateFile: join(sharedMemDir, 'state', 'lobby-state.json'),
    processStateFile: join(sharedMemDir, 'state', 'panel-processes.json'),
    scheduledDir,
    scheduledConfigFile: join(scheduledDir, 'config.json'),
    scheduledStateDir,
    workspacesRegistryFile: join(userDataDir, 'workspaces.json'),
    sandboxesDir: join(userDataDir, 'sandboxes'),
  };
}

// ── Multi-Workspace Registry ──

export type WorkspaceKind = 'git' | 'folder';

export interface WorkspaceEntry {
  id: string;
  name: string;
  path: string;
  kind: WorkspaceKind;
  addedAt: string;
  lastOpenedAt: string;
}

export interface WorkspacesState {
  activeWorkspaceId: string | null;
  workspaces: WorkspaceEntry[];
}

export function detectWorkspaceKind(dirPath: string): WorkspaceKind {
  return existsSync(join(dirPath, '.git')) ? 'git' : 'folder';
}

function makeWorkspaceId(dirPath: string): string {
  const slug = basename(dirPath).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'workspace';
  const suffix = randomBytes(4).toString('hex');
  return `${slug}-${suffix}`;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = resolve(filePath, '..');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, filePath);
}

export class WorkspaceRegistry {
  constructor(
    private readonly registryFile: string,
    private readonly initialWorkspaceDir?: string,
  ) {}

  read(): WorkspacesState {
    if (existsSync(this.registryFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.registryFile, 'utf8')) as Partial<WorkspacesState>;
        if (Array.isArray(parsed.workspaces)) {
          return {
            activeWorkspaceId: typeof parsed.activeWorkspaceId === 'string' ? parsed.activeWorkspaceId : null,
            workspaces: parsed.workspaces,
          };
        }
      } catch {
        // fall through to clean init
      }
    }
    if (this.initialWorkspaceDir && existsSync(this.initialWorkspaceDir)) {
      const now = new Date().toISOString();
      const abs = resolve(this.initialWorkspaceDir);
      const entry: WorkspaceEntry = {
        id: makeWorkspaceId(abs),
        name: basename(abs) || abs,
        path: abs,
        kind: detectWorkspaceKind(abs),
        addedAt: now,
        lastOpenedAt: now,
      };
      const state: WorkspacesState = { activeWorkspaceId: entry.id, workspaces: [entry] };
      writeJsonAtomic(this.registryFile, state);
      return state;
    }
    return { activeWorkspaceId: null, workspaces: [] };
  }

  getActive(): WorkspaceEntry | null {
    const state = this.read();
    if (!state.activeWorkspaceId) return state.workspaces[0] ?? null;
    return state.workspaces.find(w => w.id === state.activeWorkspaceId) ?? state.workspaces[0] ?? null;
  }

  addOrSelect(dirPath: string, customName?: string): WorkspaceEntry {
    const abs = resolve(dirPath);
    if (!existsSync(abs)) {
      throw new Error(`Workspace directory does not exist: ${abs}`);
    }
    const state = this.read();
    const now = new Date().toISOString();
    const existing = state.workspaces.find(w => resolve(w.path).toLowerCase() === abs.toLowerCase());
    if (existing) {
      existing.kind = detectWorkspaceKind(abs);
      existing.lastOpenedAt = now;
      if (customName?.trim()) existing.name = customName.trim();
      state.activeWorkspaceId = existing.id;
      writeJsonAtomic(this.registryFile, state);
      return existing;
    }
    const entry: WorkspaceEntry = {
      id: makeWorkspaceId(abs),
      name: customName?.trim() || basename(abs) || abs,
      path: abs,
      kind: detectWorkspaceKind(abs),
      addedAt: now,
      lastOpenedAt: now,
    };
    state.workspaces.unshift(entry);
    state.activeWorkspaceId = entry.id;
    writeJsonAtomic(this.registryFile, state);
    return entry;
  }

  selectById(id: string): WorkspaceEntry | null {
    const state = this.read();
    const found = state.workspaces.find(w => w.id === id);
    if (!found) return null;
    found.kind = existsSync(found.path) ? detectWorkspaceKind(found.path) : found.kind;
    found.lastOpenedAt = new Date().toISOString();
    state.activeWorkspaceId = found.id;
    writeJsonAtomic(this.registryFile, state);
    return found;
  }

  remove(id: string): boolean {
    const state = this.read();
    const next = state.workspaces.filter(w => w.id !== id);
    if (next.length === state.workspaces.length) return false;
    state.workspaces = next;
    if (state.activeWorkspaceId === id) {
      state.activeWorkspaceId = next[0]?.id ?? null;
    }
    writeJsonAtomic(this.registryFile, state);
    return true;
  }
}

// ── Desktop Loopback Auth & Origin Guard ──

export const DESKTOP_SESSION_COOKIE = 'agent_os_session';

export function generateSessionToken(): string {
  return randomBytes(32).toString('hex');
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function isAllowedLoopbackOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true; // non-browser / same-origin navigation without Origin header
  if (origin === 'tauri://localhost' || origin === 'http://tauri.localhost' || origin === 'https://tauri.localhost') {
    return true;
  }
  if (!host || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)) {
    return false;
  }
  const normalizedHost = host.toLowerCase();
  const portMatch = normalizedHost.match(/:(\d+)$/);
  const portSuffix = portMatch ? `:${portMatch[1]}` : '';
  const allowed = new Set([
    `http://${normalizedHost}`,
    `http://127.0.0.1${portSuffix}`,
    `http://localhost${portSuffix}`,
  ]);
  return allowed.has(origin.toLowerCase());
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export interface SessionCheckResult {
  ok: boolean;
  status?: 401 | 403;
  error?: string;
}

export function verifyDesktopSessionRequest(params: {
  expectedToken: string;
  host?: string;
  origin?: string;
  secFetchSite?: string;
  authorization?: string;
  headerToken?: string;
  cookieHeader?: string;
  queryToken?: string | null;
}): SessionCheckResult {
  if (params.secFetchSite === 'cross-site') {
    return { ok: false, status: 403, error: 'Cross-site requests to the local Agent OS desktop server are blocked.' };
  }
  if (!isAllowedLoopbackOrigin(params.origin, params.host)) {
    return { ok: false, status: 403, error: 'Forbidden origin for local Agent OS desktop server.' };
  }
  const bearer = params.authorization?.startsWith('Bearer ')
    ? params.authorization.slice('Bearer '.length).trim()
    : undefined;
  const cookies = parseCookieHeader(params.cookieHeader);
  const candidate = bearer || params.headerToken?.trim() || cookies[DESKTOP_SESSION_COOKIE] || params.queryToken?.trim();
  if (!candidate || !safeTokenEquals(candidate, params.expectedToken)) {
    return { ok: false, status: 401, error: 'Missing or invalid Agent OS desktop session token.' };
  }
  return { ok: true };
}
