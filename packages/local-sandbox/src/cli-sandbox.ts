// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * One-Command Zero-Docker OS Sandbox Engine & Declarative Policy (Phase 44 Sprint 44.0.2).
 *
 * Backs:
 *   - `agent-os sandbox [--profile strict|workspace|network-readonly] [--policy .agent-os/sandbox-policy.json] [--explain] -- <cmd...>`
 *   - `agent-os run --sandbox ...`
 *   - Desktop Per-Thread Sandbox Policy Card (`GET/PUT /api/workbench/threads/:id/sandbox-policy`)
 *
 * Guarantees:
 *   - Recursive child-process inheritance across macOS Seatbelt, Linux `bwrap`, and Windows AppContainer+Job Objects.
 *   - Zero-credential child env + `CredentialIsolatingProxy` per-turn token scoping & revocation.
 *   - Monotonic operator exception guard (`SANDBOX_EXCEPTION_WIDENING_FORBIDDEN`): no exception or child
 *     policy may ever widen a parent restriction (network, writable paths, or masked secret paths).
 *   - Fail-closed strict boundary on Windows (`WINDOWS_STRICT_SANDBOX_UNAVAILABLE`) when OS enforcement
 *     is unavailable — never falsely claiming Job Objects alone enforce read/egress confinement.
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  listWorkspaceSecretPaths,
  redactSensitiveText,
  type SandboxCredentialBroker,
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

export function buildDefaultSandboxPolicy(
  profile: CliSandboxProfile = 'strict',
  workspaceDir: string = process.cwd(),
): SandboxPolicySpec {
  const ws = resolve(workspaceDir);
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

function isPathInsideOrEqual(parentDir: string, candidate: string): boolean {
  const p = resolve(parentDir);
  const c = resolve(candidate);
  const rel = relative(p, c);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function normalizeDomain(domain: string): string {
  return String(domain ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
}

const NETWORK_RANK: Record<SandboxPolicySpec['networkMode'], number> = {
  isolated: 0,
  'proxy-loopback-only': 1,
  'proxy-allowlist': 2,
};

/**
 * Monotonic policy narrowing validator: a child policy or operator exception can ONLY narrow or
 * match the parent policy — NEVER widen network reachability, writable paths, or unmask denied
 * secret paths. Throws `SANDBOX_EXCEPTION_WIDENING_FORBIDDEN` on any widening attempt.
 */
export function enforceMonotonicSandboxPolicy(
  parent: SandboxPolicySpec,
  requested: Partial<SandboxPolicySpec>,
  workspaceDir: string,
): SandboxPolicySpec {
  const ws = resolve(workspaceDir);
  const nextProfile: CliSandboxProfile = requested.profile && isValidSandboxProfile(requested.profile)
    ? requested.profile
    : parent.profile;
  const nextNetworkMode = requested.networkMode ?? parent.networkMode;

  // 1. Network mode cannot widen beyond parent
  if (NETWORK_RANK[nextNetworkMode] > NETWORK_RANK[parent.networkMode]) {
    throw new SandboxPolicyError(
      SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE,
      `Cannot widen networkMode from parent "${parent.networkMode}" to "${nextNetworkMode}".`,
    );
  }

  // 2. Allowed network domains must be a subset of parent allowedNetworkDomains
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

  // 3. Writable paths must stay inside parent writablePaths AND workspace
  const reqWritable = (requested.writablePaths ?? parent.writablePaths).map((p) =>
    isAbsolute(p) ? resolve(p) : resolve(ws, p),
  );
  for (const wp of reqWritable) {
    if (!isPathInsideOrEqual(ws, wp)) {
      throw new SandboxPolicyError(
        SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE,
        `Writable path "${wp}" escapes workspace root "${ws}".`,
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
  const reqDenied = new Set((requested.deniedReadPaths ?? parent.deniedReadPaths).map((d) => d.trim()).filter(Boolean));
  for (const mustDeny of parent.deniedReadPaths) {
    if (!reqDenied.has(mustDeny)) {
      throw new SandboxPolicyError(
        SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE,
        `Cannot remove parent denied read path "${mustDeny}".`,
      );
    }
  }

  // 5. Operator exceptions cannot widen parent writablePaths or allowedNetworkDomains either!
  const exceptions = Array.isArray(requested.operatorExceptions) ? requested.operatorExceptions : [];
  for (const ex of exceptions) {
    for (const exDomain of (ex.allowedNetworkDomains ?? []).map(normalizeDomain).filter(Boolean)) {
      if (!parentDomains.has(exDomain)) {
        throw new SandboxPolicyError(
          SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE,
          `Operator exception "${ex.id}" attempts to widen network domain "${exDomain}" beyond parent policy.`,
        );
      }
    }
    for (const exPath of ex.writablePaths ?? []) {
      const abs = isAbsolute(exPath) ? resolve(exPath) : resolve(ws, exPath);
      if (!parent.writablePaths.some((pw) => isPathInsideOrEqual(pw, abs))) {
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
    credentialProxyEnabled: nextNetworkMode !== 'isolated' && Boolean(requested.credentialProxyEnabled ?? parent.credentialProxyEnabled),
    operatorExceptions: exceptions,
  };
}

/** Loads `.agent-os/sandbox-policy.json` (or explicit policy path) merged cleanly over profile defaults. */
export function loadSandboxPolicyFile(options: {
  workspaceDir: string;
  policyPath?: string;
  profile?: CliSandboxProfile;
  parentPolicy?: SandboxPolicySpec;
}): { policy: SandboxPolicySpec; policyFilePath: string | null } {
  const ws = resolve(options.workspaceDir);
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

  const fileProfile = raw?.profile && isValidSandboxProfile(raw.profile) ? raw.profile : undefined;
  const profileOverridden = Boolean(options.profile && fileProfile && options.profile !== fileProfile);
  const effectiveProfile: CliSandboxProfile = options.profile ?? fileProfile ?? 'strict';
  const base = buildDefaultSandboxPolicy(effectiveProfile, ws);

  const merged: SandboxPolicySpec = {
    schemaVersion: SANDBOX_POLICY_SCHEMA_VERSION,
    profile: effectiveProfile,
    writablePaths:
      !profileOverridden && Array.isArray(raw?.writablePaths)
        ? raw.writablePaths.map((p) => (isAbsolute(p) ? resolve(p) : resolve(ws, p)))
        : base.writablePaths,
    deniedReadPaths: Array.from(
      new Set([
        ...base.deniedReadPaths,
        ...(Array.isArray(raw?.deniedReadPaths) ? raw.deniedReadPaths.map(String) : []),
      ]),
    ),
    allowedNetworkDomains:
      !profileOverridden && Array.isArray(raw?.allowedNetworkDomains)
        ? raw.allowedNetworkDomains.map(normalizeDomain).filter(Boolean)
        : base.allowedNetworkDomains,
    networkMode:
      !profileOverridden &&
      (raw?.networkMode === 'isolated' ||
        raw?.networkMode === 'proxy-loopback-only' ||
        raw?.networkMode === 'proxy-allowlist')
        ? raw.networkMode
        : base.networkMode,
    recursiveChildInheritance: true,
    credentialProxyEnabled:
      !profileOverridden && typeof raw?.credentialProxyEnabled === 'boolean'
        ? raw.credentialProxyEnabled
        : base.credentialProxyEnabled,
    operatorExceptions: !profileOverridden && Array.isArray(raw?.operatorExceptions) ? raw.operatorExceptions : [],
  };

  const validated = options.parentPolicy
    ? enforceMonotonicSandboxPolicy(options.parentPolicy, merged, ws)
    : enforceMonotonicSandboxPolicy(merged, merged, ws);

  return { policy: validated, policyFilePath: loadedFrom };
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
  const ws = resolve(options.workspaceDir);
  const { policy, policyFilePath } = loadSandboxPolicyFile({
    workspaceDir: ws,
    policyPath: options.policyPath,
    profile: options.profile,
    parentPolicy: options.parentPolicy,
  });
  const secretPaths = existsSync(ws)
    ? listWorkspaceSecretPaths(ws).map((s) => relative(ws, s.path).split(sep).join('/') || s.path)
    : [];

  if (os === 'win32') {
    const winBoundary: WindowsSandboxBoundaryReport = probeWindowsSandboxBoundary({
      osPlatform: os,
      forceUnavailable: options.forceWindowsUnavailable,
    });
    const enforceable = winBoundary.available && winBoundary.filesystemReadConfined && winBoundary.networkEgressConfined;
    return {
      platform: os,
      driver: winBoundary.driver,
      enforceable,
      ...(!enforceable ? { refusalCode: WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE } : {}),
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
      detail: winBoundary.detail,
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
  windowsDriver?: 'auto' | 'appcontainer' | 'container' | 'wsl2';
  forceWindowsUnavailable?: boolean;
}

export interface RunCliSandboxResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  driver: string;
  plan: SandboxExplainPlan;
  errorCode?: string;
  proxySessionId?: string;
}

/**
 * Runs a command under Agent OS zero-Docker OS confinement with declarative policy,
 * recursive child-process inheritance, zero-credential env + optional CredentialIsolatingProxy,
 * and fail-closed strict boundaries across macOS, Linux, and Windows.
 */
export async function runCliSandbox(opts: RunCliSandboxOptions): Promise<RunCliSandboxResult> {
  const ws = resolve(opts.workspaceDir);
  const plan = explainSandboxExecution({
    workspaceDir: ws,
    command: [opts.command, ...opts.args],
    profile: opts.profile,
    policyPath: opts.policyPath,
    parentPolicy: opts.parentPolicy,
    forceWindowsUnavailable: opts.forceWindowsUnavailable,
  });

  if (platform() === 'win32') {
    const broker = opts.credentialProxy;
    let issued: ReturnType<SandboxCredentialBroker['issueSessionToken']> | null = null;
    if (broker && opts.credentialScope) {
      issued = broker.issueSessionToken(opts.credentialScope);
    }
    try {
      const env = buildSanitizedChildEnv(process.env, ws, {}, {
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
        preferredDriver: opts.windowsDriver ?? 'auto',
        forceUnavailable: opts.forceWindowsUnavailable,
      });
      const redact = (s: string) => (broker ? broker.redactSensitiveAndSessionTokens(s) : s);
      return {
        ok: winRes.ok,
        exitCode: winRes.exitCode,
        timedOut: winRes.timedOut,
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

  // Linux (`bwrap`) / macOS (`sandbox-exec`): enforce genuine OS confinement via createOsTerminalSandbox,
  // or fail closed if strict isolation is requested and OS driver is unavailable.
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
  if (broker && opts.credentialScope) {
    issued = broker.issueSessionToken(opts.credentialScope);
  }
  const redact = (text: string): string => {
    const t = broker ? broker.redactSensitiveAndSessionTokens(text) : text;
    return redactSensitiveText(t).text;
  };
  let cleanup: (() => void) | undefined;
  try {
    const scrubbedEnv = buildSanitizedChildEnv(process.env, ws, {}, {
      platform: platform(),
      ...(issued ? { proxySession: { proxyUrl: issued.proxyUrl, sessionToken: issued.token, proxySocketPath: issued.proxySocketPath } } : {}),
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
      child.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          if (child.pid && platform() !== 'win32') process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }, timeoutMs);
      const finish = (exitCode: number | null, errText?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const finalStderr = errText ? `${stderr}\n${errText}`.trim() : stderr;
        resolveRes({
          ok: exitCode === 0 && !timedOut && !errText,
          exitCode,
          timedOut,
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
