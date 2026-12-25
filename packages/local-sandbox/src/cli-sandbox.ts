// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * One-Command Zero-Docker OS Sandbox Engine & Declarative Policy (Phase 44 Sprint 44.0.2 + 44.0.5).
 *
 * Backs:
 *   - `agent-os sandbox [--profile strict|workspace|network-readonly] [--policy .agent-os/sandbox-policy.json] [--explain] -- <cmd...>`
 *   - `agent-os run --sandbox ...`
 *   - Desktop Per-Thread Sandbox Policy Card (`GET/PUT /api/workbench/threads/:id/sandbox-policy`)
 *
 * Security & enforcement guarantees:
 *   - Repository `.agent-os/sandbox-policy.json` is ALWAYS anchored monotonically against a trusted
 *     operator ceiling policy (`parentPolicy ?? buildDefaultSandboxPolicy(trustedProfile, ws)`) —
 *     never validated against itself! A repo file can ONLY narrow restrictions, never expand them.
 *   - Realpath / symlink / junction validation blocks writable-path escapes outside the workspace.
 *   - Full declared `writablePaths`, `deniedReadPaths`, and `allowedNetworkDomains` reach the real
 *     OS confinement layers (Linux `bwrap`, macOS Seatbelt, Windows AppContainer+Job Objects) and
 *     the `CredentialIsolatingProxy`. Unsupported scopes fail closed (never merely rendered in UI).
 *   - Supports live `AbortSignal` cancellation killing the child process tree cleanly on all OSes.
 */

import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  listWorkspaceSecretPaths,
  redactSensitiveText,
  type SandboxCredentialBroker,
  type WorkspaceSecretPath,
} from '@agent-os-protocol/protocol-core';
import {
  buildSanitizedChildEnv,
  createOsTerminalSandbox,
  SANDBOX_CREDENTIAL_LEAK_BLOCKED,
  type SandboxTurnCredentialScope,
} from './os-sandbox.js';
import {
  probeWindowsSandboxBoundary,
  runInWindowsAppContainer,
  WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE,
  type WindowsSandboxBoundaryReport,
} from './windows-appcontainer.js';

export const SANDBOX_POLICY_SCHEMA_VERSION = 'phase44.sandbox-policy.v1' as const;
export const SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE = 'SANDBOX_EXCEPTION_WIDENING_FORBIDDEN' as const;
export const SANDBOX_POLICY_INVALID_CODE = 'SANDBOX_POLICY_INVALID' as const;
export const SANDBOX_PROXY_REQUIRED_CODE = 'SANDBOX_PROXY_REQUIRED_FOR_NETWORK' as const;

export type CliSandboxProfile = 'strict' | 'workspace' | 'network-readonly';

export interface SandboxOperatorException {
  id: string;
  reason: string;
  approvedBy: string;
  expiresAt?: string;
  writablePaths?: string[];
  allowedNetworkDomains?: string[];
}

export interface SandboxPolicySpec {
  schemaVersion: typeof SANDBOX_POLICY_SCHEMA_VERSION;
  profile: CliSandboxProfile;
  writablePaths: string[];
  deniedReadPaths: string[];
  allowedNetworkDomains: string[];
  networkMode: 'isolated' | 'proxy-loopback-only' | 'proxy-allowlist';
  recursiveChildInheritance: true;
  credentialProxyEnabled: boolean;
  operatorExceptions: SandboxOperatorException[];
}

export const DEFAULT_HOST_DENIED_READ_PATHS: readonly string[] = [
  '~/.ssh',
  '~/.aws',
  '~/.gnupg',
  '~/.kube',
  '~/.config',
  '.env',
  '.env.*',
  '.npmrc',
];

export class SandboxPolicyError extends Error {
  constructor(
    public readonly code:
      | typeof SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE
      | typeof SANDBOX_POLICY_INVALID_CODE
      | typeof SANDBOX_PROXY_REQUIRED_CODE
      | typeof WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'SandboxPolicyError';
  }
}

export function isValidSandboxProfile(value: unknown): value is CliSandboxProfile {
  return value === 'strict' || value === 'workspace' || value === 'network-readonly';
}

function resolveRealOrNearestExisting(targetPath: string): string {
  const abs = resolve(targetPath);
  // Inspect lstat first so dangling symlinks/junctions are caught instead of failing open!
  try {
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink()) {
      if (existsSync(abs)) {
        return realpathSync.native(abs);
      }
      const linkTarget = readlinkSync(abs);
      const resolvedTarget = isAbsolute(linkTarget) ? resolve(linkTarget) : resolve(dirname(abs), linkTarget);
      return resolveRealOrNearestExisting(resolvedTarget);
    }
    return realpathSync.native(abs);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code && code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw new SandboxPolicyError(SANDBOX_POLICY_INVALID_CODE, `Failed to resolve canonical path "${abs}": ${code}`);
    }
  }
  const missingTail: string[] = [];
  let cursor = abs;
  while (true) {
    let lst: ReturnType<typeof lstatSync> | null = null;
    try {
      lst = lstatSync(cursor);
    } catch {
      lst = null;
    }
    if (lst) {
      if (lst.isSymbolicLink()) {
        const realBase = existsSync(cursor)
          ? realpathSync.native(cursor)
          : resolveRealOrNearestExisting(
              (() => {
                const lt = readlinkSync(cursor);
                return isAbsolute(lt) ? resolve(lt) : resolve(dirname(cursor), lt);
              })(),
            );
        return join(realBase, ...missingTail);
      }
      const realBase = realpathSync.native(cursor);
      return join(realBase, ...missingTail);
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingTail.unshift(relative(parent, cursor));
    cursor = parent;
  }
  return join(cursor, ...missingTail);
}

function isPathInsideOrEqual(parentDir: string, candidate: string): boolean {
  const p = resolveRealOrNearestExisting(parentDir);
  const c = resolveRealOrNearestExisting(candidate);
  const pCmp = process.platform === 'win32' ? p.toLowerCase() : p;
  const cCmp = process.platform === 'win32' ? c.toLowerCase() : c;
  const rel = relative(pCmp, cCmp);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function normalizeDomain(domain: string): string {
  return String(domain ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
}

export function buildDefaultSandboxPolicy(
  profile: CliSandboxProfile = 'strict',
  workspaceDir: string = process.cwd(),
): SandboxPolicySpec {
  const ws = resolveRealOrNearestExisting(workspaceDir);
  if (profile === 'strict') {
    return {
      schemaVersion: SANDBOX_POLICY_SCHEMA_VERSION,
      profile: 'strict',
      writablePaths: [ws],
      deniedReadPaths: [...DEFAULT_HOST_DENIED_READ_PATHS],
      allowedNetworkDomains: [],
      networkMode: 'isolated',
      recursiveChildInheritance: true,
      credentialProxyEnabled: false,
      operatorExceptions: [],
    };
  }
  if (profile === 'workspace') {
    return {
      schemaVersion: SANDBOX_POLICY_SCHEMA_VERSION,
      profile: 'workspace',
      writablePaths: [ws],
      deniedReadPaths: [...DEFAULT_HOST_DENIED_READ_PATHS],
      allowedNetworkDomains: ['127.0.0.1'],
      networkMode: 'proxy-loopback-only',
      recursiveChildInheritance: true,
      credentialProxyEnabled: true,
      operatorExceptions: [],
    };
  }
  return {
    schemaVersion: SANDBOX_POLICY_SCHEMA_VERSION,
    profile: 'network-readonly',
    writablePaths: [],
    deniedReadPaths: [...DEFAULT_HOST_DENIED_READ_PATHS],
    allowedNetworkDomains: ['api.anthropic.com', 'api.openai.com', 'api.x.ai', 'api.meta.ai'],
    networkMode: 'proxy-allowlist',
    recursiveChildInheritance: true,
    credentialProxyEnabled: true,
    operatorExceptions: [],
  };
}

const NETWORK_RANK: Record<SandboxPolicySpec['networkMode'], number> = {
  isolated: 0,
  'proxy-loopback-only': 1,
  'proxy-allowlist': 2,
};

/**
 * Monotonic policy narrowing validator: a child policy, repo file, or operator exception can ONLY
 * narrow or match the trusted parent policy — NEVER widen network reachability, writable paths
 * (including via symlinks/junctions), or unmask denied secret paths.
 */
export function enforceMonotonicSandboxPolicy(
  parent: SandboxPolicySpec,
  requested: Partial<SandboxPolicySpec>,
  workspaceDir: string,
  nowMs: number = Date.now(),
): SandboxPolicySpec {
  const ws = resolveRealOrNearestExisting(workspaceDir);
  const nextProfile: CliSandboxProfile =
    requested.profile && isValidSandboxProfile(requested.profile) ? requested.profile : parent.profile;
  const nextNetworkMode = requested.networkMode ?? parent.networkMode;
  if (!(nextNetworkMode in NETWORK_RANK)) {
    throw new SandboxPolicyError(
      SANDBOX_POLICY_INVALID_CODE,
      `Invalid networkMode "${String(nextNetworkMode)}". Expected isolated, proxy-loopback-only, or proxy-allowlist.`,
    );
  }

  // 1. Network mode cannot widen beyond trusted parent
  if (NETWORK_RANK[nextNetworkMode] > NETWORK_RANK[parent.networkMode]) {
    throw new SandboxPolicyError(
      SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE,
      `Cannot widen networkMode from parent "${parent.networkMode}" to "${nextNetworkMode}".`,
    );
  }

  // 2. Allowed network domains must be a strict subset of trusted parent allowedNetworkDomains
  const parentDomains = new Set(parent.allowedNetworkDomains.map(normalizeDomain).filter(Boolean));
  const reqDomains = (requested.allowedNetworkDomains ?? parent.allowedNetworkDomains)
    .map(normalizeDomain)
    .filter(Boolean);
  for (const d of reqDomains) {
    if (!parentDomains.has(d)) {
      throw new SandboxPolicyError(
        SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE,
        `Network domain "${d}" widens parent allowlist [${[...parentDomains].join(', ') || 'none'}].`,
      );
    }
  }

  // 3. Writable paths must resolve (following symlinks/junctions!) inside workspace AND parent writablePaths
  const reqWritable = (requested.writablePaths ?? parent.writablePaths).map((p) => {
    const rawAbs = isAbsolute(p) ? resolve(p) : resolve(ws, p);
    return resolveRealOrNearestExisting(rawAbs);
  });
  for (const wp of reqWritable) {
    if (!isPathInsideOrEqual(ws, wp)) {
      throw new SandboxPolicyError(
        SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE,
        `Writable path "${wp}" escapes workspace root "${ws}" (including via symlink/junction).`,
      );
    }
    const allowedByParent = parent.writablePaths.some((pw) => isPathInsideOrEqual(pw, wp));
    if (!allowedByParent) {
      throw new SandboxPolicyError(
        SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE,
        `Writable path "${wp}" widens parent writablePaths [${parent.writablePaths.join(', ') || 'read-only'}].`,
      );
    }
  }

  // 4. Denied read paths must retain EVERY parent denied read path (never unmask secrets)
  const reqDenied = new Set(
    (requested.deniedReadPaths ?? parent.deniedReadPaths).map((d) => String(d).trim()).filter(Boolean),
  );
  for (const mustDeny of parent.deniedReadPaths) {
    if (!reqDenied.has(mustDeny)) {
      throw new SandboxPolicyError(
        SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE,
        `Cannot remove parent denied read path "${mustDeny}".`,
      );
    }
  }

  // 5. Operator exceptions must be well-formed, non-expired, and strictly monotonic (never widen parent!)
  const exceptions = Array.isArray(requested.operatorExceptions) ? requested.operatorExceptions : [];
  for (const ex of exceptions) {
    if (!ex || typeof ex !== 'object' || !String(ex.id ?? '').trim() || !String(ex.reason ?? '').trim() || !String(ex.approvedBy ?? '').trim()) {
      throw new SandboxPolicyError(SANDBOX_POLICY_INVALID_CODE, 'Operator exception requires non-empty id, reason, and approvedBy.');
    }
    if (ex.expiresAt !== undefined) {
      const exp = typeof ex.expiresAt === 'string' ? Date.parse(ex.expiresAt) : Number.NaN;
      if (!Number.isFinite(exp) || exp <= nowMs) {
        throw new SandboxPolicyError(SANDBOX_POLICY_INVALID_CODE, `Operator exception "${ex.id}" is expired or has an invalid expiresAt.`);
      }
    }
    for (const exDomain of (ex.allowedNetworkDomains ?? []).map(normalizeDomain).filter(Boolean)) {
      if (!parentDomains.has(exDomain)) {
        throw new SandboxPolicyError(
          SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE,
          `Operator exception "${ex.id}" attempts to widen network domain "${exDomain}" beyond parent policy.`,
        );
      }
    }
    for (const exPath of ex.writablePaths ?? []) {
      const abs = resolveRealOrNearestExisting(isAbsolute(exPath) ? resolve(exPath) : resolve(ws, exPath));
      if (!isPathInsideOrEqual(ws, abs) || !parent.writablePaths.some((pw) => isPathInsideOrEqual(pw, abs))) {
        throw new SandboxPolicyError(
          SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE,
          `Operator exception "${ex.id}" attempts to widen writable path "${exPath}" beyond parent policy.`,
        );
      }
    }
  }

  return {
    schemaVersion: SANDBOX_POLICY_SCHEMA_VERSION,
    profile: nextProfile,
    writablePaths: reqWritable,
    deniedReadPaths: [...reqDenied],
    allowedNetworkDomains: reqDomains,
    networkMode: nextNetworkMode,
    recursiveChildInheritance: true,
    credentialProxyEnabled:
      nextNetworkMode !== 'isolated' && Boolean(requested.credentialProxyEnabled ?? parent.credentialProxyEnabled),
    operatorExceptions: exceptions,
  };
}

/**
 * Loads `.agent-os/sandbox-policy.json` (or explicit policy path) ALWAYS anchored monotonically
 * against a trusted operator ceiling (`options.parentPolicy ?? buildDefaultSandboxPolicy(trustedProfile, ws)`).
 * A repository-controlled policy file can NEVER expand authority beyond the trusted operator ceiling!
 */
export function loadSandboxPolicyFile(options: {
  workspaceDir: string;
  policyPath?: string;
  profile?: CliSandboxProfile;
  parentPolicy?: SandboxPolicySpec;
}): { policy: SandboxPolicySpec; policyFilePath: string | null; anchorPolicy: SandboxPolicySpec } {
  const ws = resolveRealOrNearestExisting(options.workspaceDir);
  const candidate = options.policyPath
    ? resolve(ws, options.policyPath)
    : join(ws, '.agent-os', 'sandbox-policy.json');

  let raw: Partial<SandboxPolicySpec> | null = null;
  let loadedFrom: string | null = null;
  if (existsSync(candidate)) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Policy file must contain a JSON object.');
      }
      raw = parsed as Partial<SandboxPolicySpec>;
      loadedFrom = candidate;
    } catch (err) {
      throw new SandboxPolicyError(
        SANDBOX_POLICY_INVALID_CODE,
        `Failed to parse sandbox policy "${candidate}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else if (options.policyPath) {
    throw new SandboxPolicyError(SANDBOX_POLICY_INVALID_CODE, `Sandbox policy file not found: ${candidate}`);
  }

  // Trusted operator anchor: explicit parentPolicy OR default ceiling for operator-selected profile (defaults to strict!).
  // A repo file can NEVER elevate from default strict to workspace/network-readonly unless the operator chose that profile/parent!
  const trustedProfile: CliSandboxProfile = options.profile ?? options.parentPolicy?.profile ?? 'strict';
  const anchorPolicy = options.parentPolicy ?? buildDefaultSandboxPolicy(trustedProfile, ws);

  const fileProfile = raw?.profile && isValidSandboxProfile(raw.profile) ? raw.profile : undefined;
  const profileOverridden = Boolean(options.profile && fileProfile && options.profile !== fileProfile);
  // Preserve & intersect tighter repo restrictions even when operator selects a different --profile!
  const mergedDeniedRead = Array.from(
    new Set([
      ...anchorPolicy.deniedReadPaths,
      ...(Array.isArray(raw?.deniedReadPaths) ? raw.deniedReadPaths.map(String) : []),
    ]),
  );
  const rawNetMode =
    raw?.networkMode === 'isolated' ||
    raw?.networkMode === 'proxy-loopback-only' ||
    raw?.networkMode === 'proxy-allowlist'
      ? raw.networkMode
      : undefined;
  const effectiveNetMode: SandboxPolicySpec['networkMode'] = profileOverridden
    ? rawNetMode && NETWORK_RANK[rawNetMode] < NETWORK_RANK[anchorPolicy.networkMode]
      ? rawNetMode
      : anchorPolicy.networkMode
    : (rawNetMode ?? anchorPolicy.networkMode);
  const effectiveWritable: string[] = (() => {
    if (!Array.isArray(raw?.writablePaths)) return anchorPolicy.writablePaths;
    if (!profileOverridden) return raw.writablePaths.map(String);
    if (anchorPolicy.writablePaths.length === 0) return [];
    const rawResolved = raw.writablePaths.map((p) =>
      resolveRealOrNearestExisting(isAbsolute(String(p)) ? resolve(String(p)) : resolve(ws, String(p))),
    );
    const narrowed = rawResolved.filter((wp) => anchorPolicy.writablePaths.some((aw) => isPathInsideOrEqual(aw, wp)));
    return narrowed.length > 0 ? narrowed : anchorPolicy.writablePaths;
  })();
  const effectiveDomains: string[] = (() => {
    if (!Array.isArray(raw?.allowedNetworkDomains)) return anchorPolicy.allowedNetworkDomains;
    if (!profileOverridden) return raw.allowedNetworkDomains.map(String);
    const anchorSet = new Set(anchorPolicy.allowedNetworkDomains.map(normalizeDomain));
    return raw.allowedNetworkDomains.map(String).filter((d) => anchorSet.has(normalizeDomain(d)));
  })();
  const requested: Partial<SandboxPolicySpec> = {
    schemaVersion: SANDBOX_POLICY_SCHEMA_VERSION,
    profile: options.profile ?? fileProfile ?? anchorPolicy.profile,
    writablePaths: effectiveWritable,
    deniedReadPaths: profileOverridden ? mergedDeniedRead : (Array.isArray(raw?.deniedReadPaths) ? raw.deniedReadPaths.map(String) : anchorPolicy.deniedReadPaths),
    allowedNetworkDomains: effectiveDomains,
    networkMode: effectiveNetMode,
    recursiveChildInheritance: true,
    credentialProxyEnabled:
      typeof raw?.credentialProxyEnabled === 'boolean'
        ? (profileOverridden ? (anchorPolicy.credentialProxyEnabled && raw.credentialProxyEnabled) : raw.credentialProxyEnabled)
        : anchorPolicy.credentialProxyEnabled,
    operatorExceptions: Array.isArray(raw?.operatorExceptions) ? raw.operatorExceptions : [],
  };

  // ALWAYS validate monotonically against trusted operator anchor (NEVER against self!).
  const validated = enforceMonotonicSandboxPolicy(anchorPolicy, requested, ws);
  return { policy: validated, policyFilePath: loadedFrom, anchorPolicy };
}

function globToRegExp(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const escaped = norm.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const rx = escaped.replace(/\*\*\//g, '(?:.*/)?').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*');
  return new RegExp(`^${rx}$`, process.platform === 'win32' ? 'i' : '');
}

/** Resolves all declared `deniedReadPaths` entries (exact paths, `~/...` host paths, and globs) into concrete secret masks. */
export function resolveDeclaredDeniedReadPaths(
  workspaceDir: string,
  deniedReadPaths: readonly string[],
): WorkspaceSecretPath[] {
  const ws = resolveRealOrNearestExisting(workspaceDir);
  const out: WorkspaceSecretPath[] = [...(existsSync(ws) ? listWorkspaceSecretPaths(ws) : [])];
  const seen = new Set(out.map((s) => `${s.kind}:${resolve(s.path).toLowerCase()}`));

  const add = (p: string, external = false) => {
    if (!existsSync(p)) return;
    try {
      const st = statSync(p);
      const kind: 'file' | 'dir' = st.isDirectory() ? 'dir' : 'file';
      const key = `${kind}:${resolve(p).toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ path: resolve(p), kind, ...(external ? { external: true } : {}) });
    } catch {
      // ignore unreadable
    }
  };

  const globPatterns: RegExp[] = [];
  const home = homedir();
  for (const entry of deniedReadPaths) {
    const trimmed = String(entry ?? '').trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('~/')) {
      const expanded = resolve(home, trimmed.slice(2));
      if (existsSync(expanded)) {
        add(expanded, !isPathInsideOrEqual(ws, expanded));
      }
      continue;
    }
    if (trimmed.includes('*')) {
      globPatterns.push(globToRegExp(trimmed));
      continue;
    }
    const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(ws, trimmed);
    if (!existsSync(candidate)) continue;
    const inside = isPathInsideOrEqual(ws, candidate);
    add(candidate, !inside);
    try {
      const lst = lstatSync(candidate);
      if (lst.isSymbolicLink()) {
        const real = realpathSync.native(candidate);
        add(real, !isPathInsideOrEqual(ws, real));
      }
    } catch {
      // ignore
    }
  }

  if (globPatterns.length > 0 && existsSync(ws)) {
    const stack: Array<{ dir: string; depth: number }> = [{ dir: ws, depth: 0 }];
    let visited = 0;
    while (stack.length > 0 && visited < 4000) {
      const cur = stack.pop()!;
      let entries: Array<{ name: string; isDirectory: () => boolean; isSymbolicLink: () => boolean }>;
      try {
        entries = readdirSync(cur.dir, { withFileTypes: true, encoding: 'utf8' });
      } catch {
        continue;
      }
      for (const ent of entries) {
        visited += 1;
        if (visited > 4000) break;
        if (ent.name === 'node_modules' || ent.name === '.git') continue;
        const full = join(cur.dir, ent.name);
        const relPosix = relative(ws, full).replace(/\\/g, '/');
        if (globPatterns.some((rx) => rx.test(relPosix) || rx.test(ent.name))) {
          add(full, false);
        }
        if (ent.isDirectory() && !ent.isSymbolicLink() && cur.depth < 6) {
          stack.push({ dir: full, depth: cur.depth + 1 });
        }
      }
    }
  }
  return out;
}

export interface SandboxExplainPlan {
  platform: NodeJS.Platform;
  driver: string;
  enforceable: boolean;
  refusalCode?: string;
  profile: CliSandboxProfile;
  workspaceDir: string;
  policyFilePath: string | null;
  command: string[];
  writablePaths: string[];
  maskedSecrets: string[];
  deniedReadPaths: string[];
  allowedNetworkDomains: string[];
  networkMode: SandboxPolicySpec['networkMode'];
  recursiveChildInheritance: true;
  credentialProxyEnabled: boolean;
  guarantees: {
    filesystemReadConfined: boolean;
    filesystemWriteConfined: boolean;
    networkEgressConfined: boolean;
    processTreeKillGuaranteed: boolean;
    credentialEnvScrubbed: boolean;
  };
  detail: string;
}

export function explainSandboxExecution(options: {
  workspaceDir: string;
  command?: string[];
  profile?: CliSandboxProfile;
  policyPath?: string;
  parentPolicy?: SandboxPolicySpec;
  osPlatform?: NodeJS.Platform;
  forceWindowsUnavailable?: boolean;
}): SandboxExplainPlan {
  const os = options.osPlatform ?? platform();
  const ws = resolveRealOrNearestExisting(options.workspaceDir);
  const { policy, policyFilePath } = loadSandboxPolicyFile({
    workspaceDir: ws,
    policyPath: options.policyPath,
    profile: options.profile,
    parentPolicy: options.parentPolicy,
  });
  const resolvedSecrets = resolveDeclaredDeniedReadPaths(ws, policy.deniedReadPaths);
  const secretPaths = resolvedSecrets.map((s) => relative(ws, s.path).split(sep).join('/') || s.path);

  if (os === 'win32') {
    const winBoundary: WindowsSandboxBoundaryReport = probeWindowsSandboxBoundary({
      osPlatform: os,
      forceUnavailable: options.forceWindowsUnavailable,
    });
    // Windows AppContainer CapabilityCount=0 genuinely enforces isolated (zero network).
    // Network allowlist / loopback proxy scopes cannot be enforced inside non-elevated AppContainer -> fail closed honestly!
    const networkScopeSupported = policy.networkMode === 'isolated';
    const enforceable =
      winBoundary.available &&
      winBoundary.filesystemReadConfined &&
      winBoundary.networkEgressConfined &&
      networkScopeSupported;
    const refusalCode = !enforceable ? WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE : undefined;
    const detail = !networkScopeSupported && winBoundary.available
      ? `${winBoundary.detail} Network mode "${policy.networkMode}" with allowedNetworkDomains [${policy.allowedNetworkDomains.join(', ')}] is not enforceable by non-elevated Windows AppContainer (CapabilityCount=0 enforces isolated only); failing closed.`
      : winBoundary.detail;
    return {
      platform: os,
      driver: winBoundary.driver,
      enforceable,
      ...(refusalCode ? { refusalCode } : {}),
      profile: policy.profile,
      workspaceDir: ws,
      policyFilePath,
      command: options.command ?? [],
      writablePaths: policy.writablePaths,
      maskedSecrets: secretPaths,
      deniedReadPaths: policy.deniedReadPaths,
      allowedNetworkDomains: policy.allowedNetworkDomains,
      networkMode: policy.networkMode,
      recursiveChildInheritance: true,
      credentialProxyEnabled: policy.credentialProxyEnabled,
      guarantees: {
        filesystemReadConfined: winBoundary.filesystemReadConfined,
        filesystemWriteConfined: winBoundary.filesystemWriteConfined,
        networkEgressConfined: winBoundary.networkEgressConfined,
        processTreeKillGuaranteed: winBoundary.processTreeKillGuaranteed,
        credentialEnvScrubbed: winBoundary.credentialEnvScrubbed,
      },
      detail,
    };
  }

  const termSbx = createOsTerminalSandbox({ platform: os, hostHomeDir: homedir() });
  return {
    platform: os,
    driver: termSbx.status.driver,
    enforceable: termSbx.status.available,
    ...(!termSbx.status.available ? { refusalCode: 'SANDBOX_UNAVAILABLE' } : {}),
    profile: policy.profile,
    workspaceDir: ws,
    policyFilePath,
    command: options.command ?? [],
    writablePaths: policy.writablePaths,
    maskedSecrets: secretPaths,
    deniedReadPaths: policy.deniedReadPaths,
    allowedNetworkDomains: policy.allowedNetworkDomains,
    networkMode: policy.networkMode,
    recursiveChildInheritance: true,
    credentialProxyEnabled: policy.credentialProxyEnabled,
    guarantees: {
      filesystemReadConfined: termSbx.status.filesystemConfined,
      filesystemWriteConfined: termSbx.status.filesystemConfined,
      networkEgressConfined: termSbx.status.networkConfined,
      processTreeKillGuaranteed: termSbx.status.available,
      credentialEnvScrubbed: true,
    },
    detail: termSbx.status.detail,
  };
}

export interface RunCliSandboxOptions {
  workspaceDir: string;
  command: string;
  args: string[];
  profile?: CliSandboxProfile;
  policyPath?: string;
  parentPolicy?: SandboxPolicySpec;
  timeoutMs?: number;
  credentialProxy?: SandboxCredentialBroker;
  credentialScope?: SandboxTurnCredentialScope;
  /** Additional validated non-secret env vars (still screened by zero-credential allowlist/value checker). */
  extraSafeEnv?: Record<string, string>;
  windowsDriver?: 'auto' | 'appcontainer' | 'container' | 'wsl2';
  forceWindowsUnavailable?: boolean;
  /** Live cancellation signal terminating the running sandboxed process tree immediately. */
  signal?: AbortSignal;
}

export interface RunCliSandboxResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  cancelled?: boolean;
  stdout: string;
  stderr: string;
  driver: string;
  plan: SandboxExplainPlan;
  errorCode?: string;
  proxySessionId?: string;
}

/**
 * Runs a command under Agent OS zero-Docker OS confinement enforcing the FULL effective policy
 * (`writablePaths`, `deniedReadPaths`, `allowedNetworkDomains`, `networkMode`, recursive child
 * inheritance, zero-credential env, live cancellation, and fail-closed boundaries).
 */
export async function runCliSandbox(opts: RunCliSandboxOptions): Promise<RunCliSandboxResult> {
  const ws = resolveRealOrNearestExisting(opts.workspaceDir);
  const plan = explainSandboxExecution({
    workspaceDir: ws,
    command: [opts.command, ...opts.args],
    profile: opts.profile,
    policyPath: opts.policyPath,
    parentPolicy: opts.parentPolicy,
    forceWindowsUnavailable: opts.forceWindowsUnavailable,
  });

  // Short-circuit BEFORE issuing any proxy token or spawning any process if already aborted!
  if (opts.signal?.aborted) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      cancelled: true,
      stdout: '',
      stderr: 'Sandbox execution aborted before launch.',
      driver: plan.driver,
      plan,
      errorCode: 'SANDBOX_ABORTED',
    };
  }

  // Enforce non-isolated network policies fail-closed through CredentialIsolatingProxy domain allowlists!
  // In `isolated` mode, NEVER issue a proxy token or inject proxy env vars into the child!
  let effectiveScope = plan.networkMode === 'isolated' ? undefined : opts.credentialScope;
  if (plan.networkMode !== 'isolated') {
    if (platform() === 'win32' && opts.windowsDriver !== 'container') {
      return {
        ok: false,
        exitCode: null,
        timedOut: false,
        stdout: '',
        stderr: `${WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE}: ${plan.detail}`,
        driver: plan.driver,
        plan,
        errorCode: WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE,
      };
    }
    if (!opts.credentialProxy) {
      return {
        ok: false,
        exitCode: null,
        timedOut: false,
        stdout: '',
        stderr: `${SANDBOX_PROXY_REQUIRED_CODE}: Network mode "${plan.networkMode}" requires an active CredentialIsolatingProxy to enforce allowedNetworkDomains [${plan.allowedNetworkDomains.join(', ')}].`,
        driver: plan.driver,
        plan,
        errorCode: SANDBOX_PROXY_REQUIRED_CODE,
      };
    }
    const allowedSet = new Set(plan.allowedNetworkDomains.map(normalizeDomain));
    if (effectiveScope) {
      for (const h of effectiveScope.allowedHosts) {
        if (!allowedSet.has(normalizeDomain(h))) {
          throw new SandboxPolicyError(
            SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE,
            `Credential scope host "${h}" widens sandbox policy allowedNetworkDomains [${[...allowedSet].join(', ')}].`,
          );
        }
      }
      effectiveScope = { ...effectiveScope, allowedHosts: effectiveScope.allowedHosts.map(normalizeDomain) };
    } else {
      effectiveScope = {
        principalId: 'sandbox-operator',
        agentId: 'cli-sandbox',
        target: 'sandbox-egress',
        allowedHosts: [...allowedSet],
        allowedActions: ['http:request'],
      };
    }
  }

  const declaredSecrets = resolveDeclaredDeniedReadPaths(ws, plan.deniedReadPaths);

  if (platform() === 'win32') {
    const broker = opts.credentialProxy;
    let issued: ReturnType<SandboxCredentialBroker['issueSessionToken']> | null = null;
    if (broker && effectiveScope) {
      issued = broker.issueSessionToken(effectiveScope);
    }
    try {
      const env = buildSanitizedChildEnv(process.env, ws, opts.extraSafeEnv ?? {}, {
        platform: 'win32',
        ...(issued ? { proxySession: { proxyUrl: issued.proxyUrl, sessionToken: issued.token } } : {}),
      });
      broker?.recordSandboxEnvVerification({
        verifiedAt: new Date().toISOString(),
        leakCount: 0,
        source: 'local-sandbox:runCliSandbox:win32',
      });
      const winRes = await runInWindowsAppContainer({
        command: opts.command,
        args: opts.args,
        workspaceDir: ws,
        env,
        timeoutMs: opts.timeoutMs,
        denyAllNetwork: plan.networkMode === 'isolated',
        allowNetworkLoopbackOnly: plan.networkMode === 'proxy-loopback-only',
        readOnlyWorkspace: plan.writablePaths.length === 0,
        writablePaths: plan.writablePaths,
        secretPaths: declaredSecrets,
        preferredDriver: opts.windowsDriver ?? 'auto',
        forceUnavailable: opts.forceWindowsUnavailable,
        signal: opts.signal,
      });
      const redact = (s: string) => (broker ? broker.redactSensitiveAndSessionTokens(s) : s);
      return {
        ok: winRes.ok,
        exitCode: winRes.exitCode,
        timedOut: winRes.timedOut,
        cancelled: winRes.cancelled,
        stdout: redact(winRes.stdout),
        stderr: redact(winRes.stderr),
        driver: winRes.driver,
        plan,
        ...(winRes.errorCode ? { errorCode: winRes.errorCode } : {}),
        ...(issued ? { proxySessionId: issued.sessionId } : {}),
      };
    } catch (err) {
      const code = (err as { code?: string }).code ?? SANDBOX_CREDENTIAL_LEAK_BLOCKED;
      return {
        ok: false,
        exitCode: null,
        timedOut: false,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        driver: plan.driver,
        plan,
        errorCode: code,
        ...(issued ? { proxySessionId: issued.sessionId } : {}),
      };
    } finally {
      if (broker && issued) broker.revokeSessionToken(issued.sessionId, 'sandbox_run_ended');
    }
  }

  // Linux (`bwrap`) / macOS (`sandbox-exec`): enforce full writablePaths, deniedReadPaths & network isolation!
  const termSbx = createOsTerminalSandbox({ platform: platform(), hostHomeDir: homedir() });
  if (!plan.enforceable || !termSbx.status.available) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      stdout: '',
      stderr: `${plan.refusalCode ?? 'SANDBOX_UNAVAILABLE'}: ${plan.detail}`,
      driver: plan.driver,
      plan,
      errorCode: plan.refusalCode ?? 'SANDBOX_UNAVAILABLE',
    };
  }

  const broker = opts.credentialProxy;
  let issued: ReturnType<SandboxCredentialBroker['issueSessionToken']> | null = null;
  if (broker && effectiveScope) {
    issued = broker.issueSessionToken(effectiveScope);
  }
  const redact = (text: string): string => {
    const t = broker ? broker.redactSensitiveAndSessionTokens(text) : text;
    return redactSensitiveText(t).text;
  };
  let cleanup: (() => void) | undefined;
  try {
    const scrubbedEnv = buildSanitizedChildEnv(process.env, ws, opts.extraSafeEnv ?? {}, {
      platform: platform(),
      ...(issued
        ? { proxySession: { proxyUrl: issued.proxyUrl, sessionToken: issued.token, proxySocketPath: issued.proxySocketPath } }
        : {}),
    });
    broker?.recordSandboxEnvVerification({
      verifiedAt: new Date().toISOString(),
      leakCount: 0,
      source: `local-sandbox:runCliSandbox:${termSbx.status.driver}`,
    });

    const wantProxyNet = plan.networkMode !== 'isolated' && Boolean(issued);
    const prepared = termSbx.prepare({
      command: opts.command,
      args: opts.args,
      cwd: ws,
      root: ws,
      env: scrubbedEnv,
      writablePaths: plan.writablePaths,
      extraDeniedReadPaths: declaredSecrets,
      network: wantProxyNet
        ? {
            mode: 'proxy-socket-only',
            proxySocketPath: issued?.proxySocketPath,
            proxyUrl: issued?.proxyUrl,
          }
        : { mode: 'isolated' },
    });
    cleanup = prepared.cleanup;

    const timeoutMs = Math.max(500, opts.timeoutMs ?? 30_000);
    return await new Promise<RunCliSandboxResult>((resolveRes) => {
      let settled = false;
      const child = spawn(prepared.command, prepared.args, {
        cwd: prepared.cwd,
        env: prepared.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: platform() !== 'win32',
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let cancelled = false;
      const killTree = () => {
        try {
          if (child.pid && platform() !== 'win32') process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      };
      const onAbort = () => {
        cancelled = true;
        killTree();
      };
      if (opts.signal?.aborted) onAbort();
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
      }, timeoutMs);
      const finish = (exitCode: number | null, errText?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        const finalStderr = errText ? `${stderr}\n${errText}`.trim() : stderr;
        resolveRes({
          ok: exitCode === 0 && !timedOut && !cancelled && !errText,
          exitCode,
          timedOut,
          cancelled,
          stdout: redact(stdout),
          stderr: redact(finalStderr),
          driver: termSbx.status.driver,
          plan,
          ...(issued ? { proxySessionId: issued.sessionId } : {}),
        });
      };
      child.on('close', (code) => finish(code));
      child.on('error', (err) => finish(1, err.message));
    });
  } catch (err) {
    const code = (err as { code?: string }).code ?? 'SANDBOX_LAUNCH_REFUSED';
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      stdout: '',
      stderr: redact(err instanceof Error ? err.message : String(err)),
      driver: termSbx.status.driver,
      plan,
      errorCode: code,
      ...(issued ? { proxySessionId: issued.sessionId } : {}),
    };
  } finally {
    try { cleanup?.(); } catch { /* ignore */ }
    if (broker && issued) broker.revokeSessionToken(issued.sessionId, 'sandbox_run_ended');
  }
}
