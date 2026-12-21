// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Zero-credential sandbox environment model — single source of truth (R-43).
 *
 * Every OS-sandboxed child spawn path (`@agent-os/local-sandbox` `runSandboxedCommand`,
 * `@agent-os/adapters` `resolveOsSandboxExecution` / `spawnConfinedProcess`) and the
 * `CredentialIsolatingProxy` env inspector classify environment entries with the functions in
 * this module. The Rust desktop host (`apps/desktop/src-tauri/src/os_sandbox.rs`) mirrors the
 * same rules; both are pinned by the shared conformance vectors in
 * `packages/local-sandbox/fixtures/sandbox-secret-env-vectors.json`.
 *
 * Model:
 *  - The child env is ALLOWLIST-built (never "copy host env minus a blocklist").
 *  - An entry is sensitive when its NAME looks secret-bearing (broad substring rule inherited
 *    from the original `os-sandbox.ts` scrubber, plus provider/cloud prefixes) OR its VALUE has
 *    a recognisable credential format. Value patterns are token-anchored, so `task-runner` /
 *    `desk-user` / `risk-review` never match the `sk-` key prefix.
 *  - Reserved sandbox-owned names (`AGENT_OS_PROXY_URL`, `AGENT_OS_SESSION_TOKEN`,
 *    `AGENT_OS_PROXY_SOCKET`, case-insensitive — same set as the Rust host) are never copied from
 *    the host; when the builder sets them they skip only the name rule and the 64-hex value rule
 *    (the per-turn token is 64 hex). A provider-key value in them is still a leak.
 */

/** Broad secret-bearing env NAME rule (substring, case-insensitive). */
export const SANDBOX_SECRET_ENV_NAME_RE =
  /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|AUTH|COOKIE|PRIVATE|SEED|MNEMONIC|APIKEY|SIGNING|(?:^|_)PASS(?:_|$)|(?:^|_)PAT(?:_|$))/i;

/** Provider / cloud / wallet env NAME prefixes that are always treated as sensitive. */
export const SANDBOX_SENSITIVE_ENV_PREFIX_RE =
  /^(?:ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_API|XAI_|DEEPSEEK_|OPENROUTER_|MISTRAL_|GROQ_|COHERE_|HF_|HUGGING_?FACE|AWS_|AZURE_|GCP_|GH_|GITHUB_|GITLAB_|SLACK_|DISCORD_|TELEGRAM_|SUPABASE_|DREAMBASE_|CONCORDIUM_|VERCEL_|DAYTONA_|E2B_|MODAL_|UPSTASH_|AGENT37_|NPM_TOKEN|STRIPE_)/i;

/**
 * Credential VALUE formats. Every prefix pattern is anchored with a negative look-behind so
 * the prefix must start a token (`/home/u/task-runner` and `desk-user` do NOT match `sk-`).
 */
export const SANDBOX_SECRET_ENV_VALUE_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{12,}/, // OpenAI / Anthropic (sk-ant-…) / DeepSeek / OpenRouter
  // xAI: `xai-` + >= 20 alphanumerics. Boundary excludes only alphanumerics so `FOO_xai-…` is caught,
  // while `maxai-…` and path segments like `/xai-compatible-gateway-v1` are not (Rust parity).
  /(?<![A-Za-z0-9])xai-[A-Za-z0-9]{20}/,
  /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{16,}/, // GitHub classic tokens
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{16,}/, // GitHub fine-grained PAT
  /(?<![A-Za-z0-9_])glpat-[A-Za-z0-9_-]{16,}/, // GitLab PAT
  /(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{20,}/, // Hugging Face
  /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{20,}/, // npm automation token
  /(?<![A-Za-z0-9_])xox[abprs]-[A-Za-z0-9-]{10,}/, // Slack
  /(?<![A-Za-z0-9_])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/, // AWS access key id
  /(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{20,}/, // Google API key
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, // PEM private keys (certificates are NOT secret)
  /(?<![A-Za-z0-9_])Bearer\s+[A-Za-z0-9._~+/=-]{16,}/i, // Authorization header material
  /(?<![A-Za-z0-9_])(?:0x)?[0-9A-Fa-f]{64,}/, // raw ≥32-byte hex keys (Ed25519 / secp256k1); 40-hex git SHAs pass
  /(?<![A-Za-z0-9_])aosop_[0-9A-Fa-f]{24,}/, // in-memory Panel operator mutation token
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/, // URL with embedded password (postgres://u:p@h)
];

/**
 * Sandbox-owned (reserved) names, identical to the Rust host (case-insensitive): the ephemeral
 * per-turn proxy session token, proxy URL and in-sandbox proxy unix socket path. Incoming host
 * copies are always dropped; when the builder sets them they skip ONLY the name rule and the
 * 64-hex value rule (the session token is 64 hex) — a provider-key VALUE in them is still a leak.
 */
export const SANDBOX_RESERVED_ENV_NAMES: ReadonlySet<string> = new Set([
  'AGENT_OS_PROXY_URL',
  'AGENT_OS_SESSION_TOKEN',
  'AGENT_OS_PROXY_SOCKET',
]);

/**
 * TS-only auxiliary sandbox-owned names set by individual spawn paths (legacy per-task egress
 * token/URL of `LocalEgressProxy`, Windows restricted-token marker). They get the same exemption
 * as reserved names, but only when a spawn path passes them as `sandboxOwnedNames`.
 */
export const SANDBOX_AUX_OWNED_ENV_NAMES: ReadonlySet<string> = new Set([
  'AGENT_OS_EGRESS_TOKEN',
  'AGENT_OS_EGRESS_PROXY',
  'AGENT_OS_WIN_RESTRICTED_TOKEN',
]);

/** In-sandbox path of the bind-mounted proxy unix socket (Linux bwrap `proxy-socket-only` mode). */
export const SANDBOX_PROXY_SOCKET_IN_SANDBOX = '/run/agent-os/proxy.sock';

const HEX64_VALUE_RE = /(?<![A-Za-z0-9_])(?:0x)?[0-9A-Fa-f]{64,}/;

/** Base env names a sandboxed child may inherit from the host (values are still value-checked). */
export const ZERO_CREDENTIAL_BASE_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'TZ',
  'NODE_ENV',
  'CI',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'WINDIR',
];

export type SandboxEnvLeakReason = 'sensitive-name' | 'sensitive-value-format';

export interface SandboxEnvLeak {
  name: string;
  reason: SandboxEnvLeakReason;
}

export function isSandboxSensitiveEnvName(name: string): boolean {
  const upper = String(name).toUpperCase();
  return SANDBOX_SECRET_ENV_NAME_RE.test(upper) || SANDBOX_SENSITIVE_ENV_PREFIX_RE.test(upper);
}

export function hasSandboxSensitiveEnvValue(value: string): boolean {
  const v = String(value ?? '');
  if (!v) return false;
  return SANDBOX_SECRET_ENV_VALUE_PATTERNS.some((re) => re.test(v));
}

export function isSandboxReservedEnvName(name: string): boolean {
  return SANDBOX_RESERVED_ENV_NAMES.has(String(name).toUpperCase());
}

/**
 * Classifies one env entry. `sensitive: true` means it must never reach a sandboxed child env.
 * Reserved names (and `sandboxOwned` aux names) skip the name rule and the 64-hex value rule only.
 * Pure — never returns or logs the value.
 */
export function classifySandboxEnvEntry(
  name: string,
  value: string | undefined,
  options: { sandboxOwned?: boolean } = {},
): { sensitive: boolean; reason?: SandboxEnvLeakReason } {
  const exempt = isSandboxReservedEnvName(name) || Boolean(options.sandboxOwned);
  if (!exempt && isSandboxSensitiveEnvName(name)) return { sensitive: true, reason: 'sensitive-name' };
  if (typeof value === 'string' && value) {
    const hit = SANDBOX_SECRET_ENV_VALUE_PATTERNS.some((re) => (exempt && re.source === HEX64_VALUE_RE.source ? false : re.test(value)));
    if (hit) return { sensitive: true, reason: 'sensitive-value-format' };
  }
  return { sensitive: false };
}

/**
 * Pure dry-run inspection of an env record (no side effects, no counters). Returns only the
 * offending NAMES and reasons, never values.
 */
export function inspectSandboxEnv(
  env: Record<string, string | undefined>,
  options: { sandboxOwnedNames?: Iterable<string> } = {},
): {
  clean: boolean;
  leaks: SandboxEnvLeak[];
  leakedKeys: string[];
} {
  const owned = new Set([...(options.sandboxOwnedNames ?? [])].map((n) => n.toUpperCase()));
  const leaks: SandboxEnvLeak[] = [];
  for (const [name, value] of Object.entries(env ?? {})) {
    if (value === undefined || value === '') continue;
    const c = classifySandboxEnvEntry(name, value, { sandboxOwned: owned.has(name.toUpperCase()) });
    if (c.sensitive) leaks.push({ name, reason: c.reason ?? 'sensitive-name' });
  }
  return { clean: leaks.length === 0, leaks, leakedKeys: leaks.map((l) => l.name) };
}

export interface ZeroCredentialChildEnvOptions {
  /** Platform whose env-name semantics apply (Windows env names are case-insensitive). */
  platform?: NodeJS.Platform | string;
  /** Replace the base allowlist. */
  allowlist?: readonly string[];
  /** Additional host-env name prefixes to pass through (still value-checked), e.g. `AGENT_OS_SANDBOX_`. */
  allowPrefixes?: readonly string[];
  /** Values set by the sandbox itself AFTER filtering (HOME redirect, TMPDIR, markers…). */
  overrides?: Record<string, string>;
  /**
   * Auxiliary sandbox-owned entries (names from {@link SANDBOX_AUX_OWNED_ENV_NAMES} only), e.g. the
   * legacy per-task egress token. Exempt from the name + 64-hex rules; other value rules apply.
   */
  sandboxOwned?: Record<string, string>;
  /** Caller-requested extra entries; sensitive ones are refused (reported in `refusedExtraKeys`). */
  extraSafeEnv?: Record<string, string>;
  /** Per-turn proxy session (only the scoped token + proxy address are injected, never raw keys). */
  proxySession?: { proxyUrl: string; sessionToken: string; proxySocketPath?: string };
}

export interface ZeroCredentialChildEnvResult {
  env: Record<string, string>;
  /** Host env names that were not passed through (secret, value-format hit, or not allowlisted). */
  droppedKeys: string[];
  /** `extraSafeEnv` entries refused because they classify as sensitive. */
  refusedExtraKeys: string[];
  /** Post-build inspection of the final env (must be clean; callers fail closed otherwise). */
  verification: { clean: boolean; leaks: SandboxEnvLeak[] };
  /** Aux sandbox-owned names present in `env` (pass to `inspectSandboxEnv` when re-verifying). */
  sandboxOwnedNames: string[];
}

/**
 * Build a sandbox child env from scratch: allowlisted, value-checked host entries + sandbox
 * overrides + validated extras + (optionally) the per-turn proxy session token. Then verify.
 */
export function buildZeroCredentialChildEnv(
  hostEnv: Record<string, string | undefined>,
  options: ZeroCredentialChildEnvOptions = {},
): ZeroCredentialChildEnvResult {
  const platform = options.platform ?? process.platform;
  // Windows env names are case-insensitive (`Path`, `SystemRoot`, `ComSpec`); the allowlist is
  // matched case-insensitively everywhere (like the Rust host's eq_ignore_ascii_case), and on
  // Windows duplicate spellings are collapsed so exactly one survives.
  const caseInsensitive = platform === 'win32';
  const allowUpper = new Set((options.allowlist ?? ZERO_CREDENTIAL_BASE_ENV_ALLOWLIST).map((k) => k.toUpperCase()));
  const prefixes = options.allowPrefixes ?? [];
  const env: Record<string, string> = {};
  const droppedKeys: string[] = [];
  const seenUpper = new Set<string>();

  for (const [name, value] of Object.entries(hostEnv ?? {})) {
    if (typeof value !== 'string') continue;
    const allowed = allowUpper.has(name.toUpperCase()) || prefixes.some((p) => name.startsWith(p));
    // Host copies of reserved / aux sandbox-owned names are always dropped.
    const owned = isSandboxReservedEnvName(name) || SANDBOX_AUX_OWNED_ENV_NAMES.has(name.toUpperCase());
    if (!allowed || owned || value === '' || classifySandboxEnvEntry(name, value).sensitive) {
      droppedKeys.push(name);
      continue;
    }
    if (caseInsensitive) {
      const upper = name.toUpperCase();
      if (seenUpper.has(upper)) {
        droppedKeys.push(name);
        continue;
      }
      seenUpper.add(upper);
    }
    env[name] = value;
  }

  const setKey = (name: string, value: string) => {
    if (caseInsensitive) {
      for (const existing of Object.keys(env)) {
        if (existing.toUpperCase() === name.toUpperCase() && existing !== name) delete env[existing];
      }
    }
    env[name] = value;
  };

  for (const [name, value] of Object.entries(options.overrides ?? {})) {
    if (isSandboxReservedEnvName(name)) continue; // only proxySession may set reserved names
    setKey(name, value);
  }

  const sandboxOwnedNames: string[] = [];
  for (const [name, value] of Object.entries(options.sandboxOwned ?? {})) {
    if (!SANDBOX_AUX_OWNED_ENV_NAMES.has(name.toUpperCase()) || typeof value !== 'string') continue;
    setKey(name, value);
    sandboxOwnedNames.push(name);
  }

  const refusedExtraKeys: string[] = [];
  for (const [name, value] of Object.entries(options.extraSafeEnv ?? {})) {
    const upper = name.toUpperCase();
    if (SANDBOX_RESERVED_ENV_NAMES.has(upper) || SANDBOX_AUX_OWNED_ENV_NAMES.has(upper)) {
      // Only the proxy session / sandboxOwned may set these.
      refusedExtraKeys.push(name);
      continue;
    }
    if (typeof value !== 'string' || classifySandboxEnvEntry(name, value).sensitive) {
      refusedExtraKeys.push(name);
      continue;
    }
    setKey(name, value);
  }

  if (options.proxySession) {
    setKey('AGENT_OS_PROXY_URL', options.proxySession.proxyUrl);
    setKey('AGENT_OS_SESSION_TOKEN', options.proxySession.sessionToken);
    if (options.proxySession.proxySocketPath) setKey('AGENT_OS_PROXY_SOCKET', options.proxySession.proxySocketPath);
  }

  const inspection = inspectSandboxEnv(env, { sandboxOwnedNames });
  return {
    env,
    droppedKeys,
    refusedExtraKeys,
    verification: { clean: inspection.clean, leaks: inspection.leaks },
    sandboxOwnedNames,
  };
}

/** Result of verifying a REAL sandbox child env immediately before spawn. */
export interface SandboxEnvVerificationRecord {
  verifiedAt: string;
  leakCount: number;
  /** Which spawn path produced the env, e.g. `local-sandbox:runSandboxedCommand`. */
  source: string;
}

/**
 * Structural contract a sandbox spawn path needs from a credential-isolating proxy
 * (`CredentialIsolatingProxy` implements it). Lets packages that do not depend on
 * `@agent-os/local-sandbox` (e.g. `@agent-os/adapters`) issue per-turn tokens.
 */
export interface SandboxCredentialBroker {
  issueSessionToken(spec: {
    principalId: string;
    agentId: string;
    target: string;
    allowedHosts: string[];
    allowedActions: string[];
    ttlMs?: number;
    maxRequests?: number;
  }): { sessionId: string; token: string; expiresAt: string; proxyUrl: string; proxySocketPath?: string };
  revokeSessionToken(sessionIdOrToken: string, reason?: string): boolean;
  recordSandboxEnvVerification(record: SandboxEnvVerificationRecord): void;
  /** Redacts every issued session token / injected secret from arbitrary text (child output). */
  redactSensitiveAndSessionTokens(text: string): string;
}
