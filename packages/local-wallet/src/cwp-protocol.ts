// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CAIP-397 CLI Wallet Protocol (CWP) Core & Fail-Closed Agent-Locked Session Store
 * (`@agent-os-protocol/local-wallet`, Phase 33 / AO-33A).
 *
 * Implements the open CAIP-397 CLI Wallet Protocol used by WalletConnect's Agent SDK
 * (`wallet-<provider>` binaries on PATH speaking JSON over stdin/stdout with exit codes 0..6)
 * AND extends it with Agent OS Protocol's accountable identity & governance invariants:
 *   - Mandatory Concordium Owner DID -> Agent DID lock (`callerAgentDid === session.agentDid`)
 *   - Per-payment, UTC daily rollover, recipient allowlist, call-limit & TTL policies
 *   - Two-tier spend governance (`<= autoApproveMaxRaw` autonomous; `> autoApproveMaxRaw` escalates to human approval)
 *   - Authority-fingerprint pinning for instant revocation
 *   - Cross-platform Windows + POSIX PATH discovery
 */

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, join } from 'node:path';

/** Standard CAIP-397 CLI Wallet Protocol exit codes. */
export const CWP_EXIT_CODES = {
  SUCCESS: 0,
  ERROR: 1,
  UNSUPPORTED: 2,
  REJECTED: 3,
  TIMEOUT: 4,
  NOT_CONNECTED: 5,
  SESSION_ERROR: 6,
} as const;

export type CwpExitCode = (typeof CWP_EXIT_CODES)[keyof typeof CWP_EXIT_CODES];

export type CwpErrorCode =
  | 'UNSUPPORTED_OPERATION'
  | 'USER_REJECTED'
  | 'TIMEOUT'
  | 'NOT_CONNECTED'
  | 'ACCOUNT_NOT_FOUND'
  | 'INVALID_INPUT'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_REVOKED'
  | 'SESSION_FROZEN'
  | 'SESSION_EXPIRED'
  | 'SESSION_AGENT_MISMATCH'
  | 'SESSION_LIMIT_EXCEEDED'
  | 'SESSION_RECIPIENT_DENIED'
  | 'SESSION_OPERATION_DENIED'
  | 'APPROVAL_REQUIRED'
  | 'EXPLICIT_LIMITS_REQUIRED'
  | 'CONFLICTING_RECIPIENT'
  | 'CONFLICTING_AMOUNT'
  | 'AMOUNT_REQUIRED'
  | 'SIGNER_UNAVAILABLE'
  | 'BROADCAST_UNAVAILABLE'
  | 'SETTLEMENT_UNVERIFIED'
  | 'INVALID_DECISION'
  | 'CONFIRMATION_TOKEN_REQUIRED'
  | 'INTERNAL_ERROR';

export type CwpOperation =
  | 'info'
  | 'accounts'
  | 'sign-message'
  | 'sign-typed-data'
  | 'sign-transaction'
  | 'send-transaction'
  | 'grant-session'
  | 'revoke-session'
  | 'get-session'
  | 'balance'
  | 'fund'
  | 'drain'
  | 'history'
  | 'swidge';

export interface CwpProviderInfoPayload {
  name: string;
  version: string;
  rdns?: string;
  capabilities: string[];
  chains: string[];
}

export interface CwpDiscoveredProvider {
  binary: string;
  shortName: string;
  path: string;
  info: CwpProviderInfoPayload | null;
  error?: string;
}

export interface CwpUserConfig {
  default?: string;
  disabled?: string[];
  priority?: string[];
}

export interface CwpAccountEntry {
  chain: string;
  address: string;
  did?: string;
  label?: string;
}

export type CwpSessionPolicyType =
  | 'value-limit'
  | 'daily-limit'
  | 'recipient-allowlist'
  | 'call-limit';

export interface CwpSessionPolicy {
  type: CwpSessionPolicyType;
  params: Record<string, unknown>;
}

export interface CwpSessionPermission {
  operation: CwpOperation | string;
  policies?: CwpSessionPolicy[];
}

export interface CwpSessionAuditEntry {
  entryId: string;
  timestamp: string;
  operation: string;
  callerAgentDid: string;
  amountRaw?: string;
  recipient?: string;
  status: 'allowed' | 'escalated' | 'approved' | 'denied' | 'revoked' | 'drained';
  code?: CwpErrorCode;
  reason?: string;
  receiptDigest?: string;
  txHash?: string;
}

export interface BoundAgentWalletRail {
  id?: string;
  family: 'concordium' | 'evm' | 'solana';
  chain: string;
  address: string;
  provider: string;
  assetSymbol: string;
  decimals: number;
  label?: string;
}

export interface AgentWalletSession {
  sessionId: string;
  schema: 'agent-os-cwp-session/v1';
  ownerDid: string;
  ownerAddress: string;
  agentDid: string;
  agentSlug: string;
  agentName: string;
  account: string;
  chain: string;
  provider: string;
  /** All wallets (Concordium + linked Ethereum/Base + Solana) locked to this agent session. */
  boundWallets?: BoundAgentWalletRail[];
  assetSymbol: string;
  decimals: number;
  maxPerPaymentRaw: string;
  maxPerDayRaw: string;
  /** Transactions <= autoApproveMaxRaw to allowlisted recipients run autonomously; above this require human approval. */
  autoApproveMaxRaw: string;
  allowedRecipients: string[];
  allowAnyRecipient: boolean;
  maxCalls: number;
  permissions: CwpSessionPermission[];
  expiry: number;
  issuedAt: string;
  revoked: boolean;
  frozen: boolean;
  revokedAt?: string;
  revokedReason?: string;
  authorityFingerprint: string;
  delegationChainDigest: string;
  concordiumBindingTokenId?: string;
  callCounts: Record<string, number>;
  utcDay: string;
  spentTodayRaw: string;
  totalSpentRaw: string;
  history: CwpSessionAuditEntry[];
}

export class CwpExecError extends Error {
  constructor(
    message: string,
    public readonly exitCode: number,
    public readonly errorCode: CwpErrorCode = 'INTERNAL_ERROR',
  ) {
    super(message);
    this.name = 'CwpExecError';
  }
}

const EXIT_CODE_DEFAULTS: Record<number, { code: CwpErrorCode; message: string }> = {
  [CWP_EXIT_CODES.UNSUPPORTED]: { code: 'UNSUPPORTED_OPERATION', message: 'Operation not supported' },
  [CWP_EXIT_CODES.REJECTED]: { code: 'USER_REJECTED', message: 'User rejected the request' },
  [CWP_EXIT_CODES.TIMEOUT]: { code: 'TIMEOUT', message: 'Operation timed out' },
  [CWP_EXIT_CODES.NOT_CONNECTED]: { code: 'NOT_CONNECTED', message: 'No wallet connection active' },
  [CWP_EXIT_CODES.SESSION_ERROR]: { code: 'SESSION_LIMIT_EXCEEDED', message: 'Session validation failed' },
};

/**
 * Safe cross-platform CAIP-397 binary invoker.
 * Writes JSON payload to stdin, parses JSON from stdout, and maps exit codes 0..6 to `CwpExecError`.
 */
export async function executeCwpOperation<T = Record<string, unknown>>(
  binaryPath: string,
  operation: CwpOperation | string,
  input?: Record<string, unknown>,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const ext = extname(binaryPath).toLowerCase();

  let command = binaryPath;
  let args: string[] = [operation];
  if (ext === '.mjs' || ext === '.js' || ext === '.cjs') {
    command = process.execPath;
    args = [binaryPath, operation];
  } else if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    command = process.env.ComSpec || 'cmd.exe';
    args = ['/d', '/s', '/c', binaryPath, operation];
  }

  return new Promise<T>((resolve, reject) => {
    const proc = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: options.env ?? process.env,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill('SIGTERM');
      } catch {
        // best-effort kill
      }
      reject(new CwpExecError(`CWP operation "${operation}" timed out after ${timeoutMs}ms`, CWP_EXIT_CODES.TIMEOUT, 'TIMEOUT'));
    }, timeoutMs);

    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    proc.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const msg = err.code === 'ENOENT' ? `Wallet provider not found: ${binaryPath}` : err.message;
      reject(new CwpExecError(msg, CWP_EXIT_CODES.ERROR, 'INTERNAL_ERROR'));
    });

    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const exitCode = code ?? CWP_EXIT_CODES.ERROR;

      if (exitCode === CWP_EXIT_CODES.SUCCESS) {
        try {
          resolve(JSON.parse(stdout.trim()) as T);
        } catch {
          reject(
            new CwpExecError(
              `Invalid JSON response from ${binaryPath}: ${stdout.slice(0, 200)}`,
              CWP_EXIT_CODES.ERROR,
              'INTERNAL_ERROR',
            ),
          );
        }
        return;
      }

      const fallback = EXIT_CODE_DEFAULTS[exitCode] ?? {
        code: 'INTERNAL_ERROR' as CwpErrorCode,
        message: stderr.trim() || `${binaryPath} exited with code ${exitCode}`,
      };
      let errorCode: CwpErrorCode = fallback.code;
      let errorMessage = fallback.message;

      try {
        const parsed = JSON.parse(stdout.trim()) as { error?: string; code?: CwpErrorCode };
        if (parsed.error) errorMessage = parsed.error;
        if (parsed.code) errorCode = parsed.code;
      } catch {
        // keep fallback
      }
      reject(new CwpExecError(errorMessage, exitCode, errorCode));
    });

    if (input !== undefined) {
      proc.stdin.write(JSON.stringify(input));
    }
    proc.stdin.end();
  });
}

function normalizeCwpShortName(entryName: string): string | null {
  if (!entryName.startsWith('wallet-')) return null;
  const ext = extname(entryName).toLowerCase();
  if (process.platform === 'win32') {
    if (ext && !['.cmd', '.exe', '.bat', '.mjs', '.js'].includes(ext)) return null;
  } else {
    if (ext && !['.mjs', '.js', '.sh'].includes(ext)) return null;
  }
  const stem = ext ? entryName.slice(0, -ext.length) : entryName;
  const shortName = stem.slice('wallet-'.length).trim();
  return shortName || null;
}

function isExecutableEntry(fullPath: string): boolean {
  const ext = extname(fullPath).toLowerCase();
  if (ext === '.mjs' || ext === '.js' || ext === '.cjs') return existsSync(fullPath);
  if (process.platform === 'win32') {
    return ['.cmd', '.exe', '.bat'].includes(ext) && existsSync(fullPath);
  }
  try {
    accessSync(fullPath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function loadCwpUserConfig(configPath?: string): CwpUserConfig {
  const target = configPath ?? join(homedir(), '.config', 'wallet', 'config.json');
  try {
    return JSON.parse(readFileSync(target, 'utf8')) as CwpUserConfig;
  } catch {
    return {};
  }
}

/**
 * Discovers CAIP-397 `wallet-*` providers across `PATH` (or explicit `searchDirs`)
 * on both Windows (`;`) and POSIX (`:`), honoring `~/.config/wallet/config.json`.
 */
export async function discoverCwpProviders(options: {
  searchDirs?: string[];
  configPath?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<CwpDiscoveredProvider[]> {
  const dirs =
    options.searchDirs ??
    (process.env.PATH || '')
      .split(delimiter)
      .map((d) => d.trim())
      .filter(Boolean);

  const seen = new Set<string>();
  const candidates: Array<{ binary: string; shortName: string; path: string }> = [];

  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const shortName = normalizeCwpShortName(entry);
      if (!shortName || seen.has(shortName)) continue;
      const fullPath = join(dir, entry);
      if (!isExecutableEntry(fullPath)) continue;
      seen.add(shortName);
      candidates.push({ binary: entry, shortName, path: fullPath });
    }
  }

  const config = loadCwpUserConfig(options.configPath);
  const disabled = new Set(config.disabled ?? []);
  const active = candidates.filter((c) => !disabled.has(c.shortName));

  const providers = await Promise.all(
    active.map(async (c): Promise<CwpDiscoveredProvider> => {
      try {
        const info = await executeCwpOperation<CwpProviderInfoPayload>(c.path, 'info', undefined, {
          timeoutMs: options.timeoutMs ?? 3000,
          env: options.env,
        });
        return { binary: c.binary, shortName: c.shortName, path: c.path, info };
      } catch (err) {
        return {
          binary: c.binary,
          shortName: c.shortName,
          path: c.path,
          info: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );

  const priority = config.priority ?? [];
  providers.sort((a, b) => {
    const ai = priority.indexOf(a.shortName);
    const bi = priority.indexOf(b.shortName);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return a.shortName.localeCompare(b.shortName);
  });

  return providers;
}

// ---------------------------------------------------------------------------
// Fail-Closed Agent-Locked CAIP-397 Session Store
// ---------------------------------------------------------------------------

export function utcDayString(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function computeDelegationChainDigest(input: {
  ownerDid: string;
  agentDid: string;
  sessionId: string;
  chain: string;
  account: string;
  assetSymbol?: string;
  decimals?: number;
  maxPerPaymentRaw: string;
  maxPerDayRaw: string;
  autoApproveMaxRaw?: string;
  allowedRecipients?: string[];
  allowAnyRecipient?: boolean;
  maxCalls?: number;
  expiry: number;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        schema: 'agent-os-cwp-delegation/v2',
        ownerDid: input.ownerDid,
        agentDid: input.agentDid,
        sessionId: input.sessionId,
        chain: input.chain,
        account: input.account,
        assetSymbol: input.assetSymbol ?? '',
        decimals: input.decimals ?? 6,
        maxPerPaymentRaw: input.maxPerPaymentRaw,
        maxPerDayRaw: input.maxPerDayRaw,
        autoApproveMaxRaw: input.autoApproveMaxRaw ?? '0',
        allowedRecipients: (input.allowedRecipients ?? []).slice().sort(),
        allowAnyRecipient: Boolean(input.allowAnyRecipient),
        maxCalls: input.maxCalls ?? 0,
        expiry: input.expiry,
      }),
    )
    .digest('hex');
}

function parseNonNegativeBigInt(raw: string | bigint | undefined, fallback = 0n): bigint {
  if (raw === undefined) return fallback;
  if (typeof raw === 'bigint') {
    if (raw < 0n) throw new Error('Amount cannot be negative.');
    return raw;
  }
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid unsigned integer amount "${raw}".`);
  }
  return BigInt(trimmed);
}

export interface GrantAgentWalletSessionInput {
  ownerDid: string;
  ownerAddress: string;
  agentDid: string;
  agentSlug: string;
  agentName: string;
  account: string;
  chain: string;
  provider?: string;
  boundWallets?: BoundAgentWalletRail[];
  assetSymbol?: string;
  decimals?: number;
  maxPerPaymentRaw: string | bigint;
  maxPerDayRaw: string | bigint;
  /** Defaults to maxPerPaymentRaw when omitted. Transactions > autoApproveMaxRaw require human approval. */
  autoApproveMaxRaw?: string | bigint;
  allowedRecipients?: string[];
  allowAnyRecipient?: boolean;
  maxCalls?: number;
  permissions?: CwpSessionPermission[];
  ttlMs?: number;
  expiry?: number;
  authorityFingerprint: string;
  concordiumBindingTokenId?: string;
}

export interface EvaluateSessionOperationInput {
  sessionId: string;
  /** Mandatory: prevents another agent from borrowing this session! */
  callerAgentDid: string;
  operation: CwpOperation | string;
  amountRaw?: string | bigint;
  recipient?: string;
  nowMs?: number;
  liveAuthorityFingerprint?: string;
}

export type EvaluateSessionOperationResult =
  | {
      decision: 'allow';
      session: AgentWalletSession;
      spentTodayRaw: bigint;
      remainingTodayRaw: bigint;
    }
  | {
      decision: 'escalate';
      code: 'APPROVAL_REQUIRED';
      reason: string;
      session: AgentWalletSession;
      spentTodayRaw: bigint;
      remainingTodayRaw: bigint;
    }
  | {
      decision: 'deny';
      code: CwpErrorCode;
      exitCode: CwpExitCode;
      reason: string;
    };

export class AgentWalletSessionStore {
  private readonly sessions = new Map<string, AgentWalletSession>();
  private readonly sessionsDir?: string;
  private readonly nowMs: () => number;

  constructor(options: { sessionsDir?: string; nowMs?: () => number } = {}) {
    this.sessionsDir = options.sessionsDir;
    this.nowMs = options.nowMs ?? Date.now;
    if (this.sessionsDir && existsSync(this.sessionsDir)) {
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.sessionsDir) return;
    try {
      for (const file of readdirSync(this.sessionsDir)) {
        if (!file.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(this.sessionsDir, file), 'utf8')) as AgentWalletSession;
          if (parsed?.sessionId && parsed.schema === 'agent-os-cwp-session/v1') {
            this.sessions.set(parsed.sessionId, parsed);
          }
        } catch {
          // ignore malformed session file
        }
      }
    } catch {
      // ignore missing directory
    }
  }

  private persist(session: AgentWalletSession): void {
    if (!this.sessionsDir) return;
    mkdirSync(this.sessionsDir, { recursive: true, mode: 0o700 });
    const target = join(this.sessionsDir, `${session.sessionId}.json`);
    const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
    renameSync(tmp, target);
  }

  grantSession(input: GrantAgentWalletSessionInput): AgentWalletSession {
    const ownerDid = input.ownerDid.trim();
    const agentDid = input.agentDid.trim();
    const account = input.account.trim();
    const chain = input.chain.trim();
    if (!ownerDid || !agentDid || !account || !chain) {
      throw new Error('ownerDid, agentDid, account, and chain are required to grant an agent wallet session.');
    }

    const maxPerPayment = parseNonNegativeBigInt(input.maxPerPaymentRaw);
    const maxPerDay = parseNonNegativeBigInt(input.maxPerDayRaw);
    if (maxPerDay < maxPerPayment) {
      throw new Error(`maxPerDayRaw (${maxPerDay}) cannot be less than maxPerPaymentRaw (${maxPerPayment}).`);
    }
    // Never inherit autoApproveMax from maxPerPayment! Omitted autoApproveMaxRaw defaults to 0n (ask every time).
    const autoApproveMax =
      input.autoApproveMaxRaw !== undefined
        ? parseNonNegativeBigInt(input.autoApproveMaxRaw)
        : 0n;
    if (autoApproveMax > maxPerPayment) {
      throw new Error(`autoApproveMaxRaw (${autoApproveMax}) cannot exceed maxPerPaymentRaw (${maxPerPayment}).`);
    }

    const now = this.nowMs();
    const ttlMs = input.ttlMs ?? 24 * 60 * 60_000;
    const expiry = input.expiry ?? now + ttlMs;
    if (expiry <= now) {
      throw new Error('Session expiry must be in the future.');
    }

    const sessionId = randomBytes(16).toString('hex');
    const allowedRecipients = (input.allowedRecipients ?? [])
      .map((r) => r.trim())
      .filter(Boolean);
    const maxCalls = input.maxCalls ?? 100;

    const defaultPermissions: CwpSessionPermission[] = input.permissions ?? [
      {
        operation: 'sign-message',
        policies: [{ type: 'call-limit', params: { maxCalls } }],
      },
      {
        operation: 'sign-typed-data',
        policies: [
          { type: 'value-limit', params: { maxPerTx: maxPerPayment.toString() } },
          { type: 'daily-limit', params: { maxPerDay: maxPerDay.toString() } },
          { type: 'call-limit', params: { maxCalls } },
          ...(allowedRecipients.length > 0
            ? [{ type: 'recipient-allowlist' as const, params: { addresses: allowedRecipients } }]
            : []),
        ],
      },
      {
        operation: 'send-transaction',
        policies: [
          { type: 'value-limit', params: { maxPerTx: maxPerPayment.toString() } },
          { type: 'daily-limit', params: { maxPerDay: maxPerDay.toString() } },
          { type: 'call-limit', params: { maxCalls } },
          ...(allowedRecipients.length > 0
            ? [{ type: 'recipient-allowlist' as const, params: { addresses: allowedRecipients } }]
            : []),
        ],
      },
    ];

    const assetSymbol = input.assetSymbol ?? (chain.startsWith('ccd:') ? 'CCD' : 'USDC');
    const decimals = input.decimals ?? 6;
    // Empty allowedRecipients NEVER silently grants wildcard access; explicit allowAnyRecipient: true is required.
    const allowAnyRecipient = input.allowAnyRecipient === true;

    const delegationChainDigest = computeDelegationChainDigest({
      ownerDid,
      agentDid,
      sessionId,
      chain,
      account,
      assetSymbol,
      decimals,
      maxPerPaymentRaw: maxPerPayment.toString(),
      maxPerDayRaw: maxPerDay.toString(),
      autoApproveMaxRaw: autoApproveMax.toString(),
      allowedRecipients,
      allowAnyRecipient,
      maxCalls,
      expiry,
    });

    const session: AgentWalletSession = {
      sessionId,
      schema: 'agent-os-cwp-session/v1',
      ownerDid,
      ownerAddress: input.ownerAddress.trim(),
      agentDid,
      agentSlug: input.agentSlug.trim(),
      agentName: input.agentName.trim() || input.agentSlug.trim(),
      account,
      chain,
      provider: input.provider ?? 'agent-os',
      ...(input.boundWallets && input.boundWallets.length > 0
        ? { boundWallets: input.boundWallets.map((w) => ({ ...w })) }
        : {}),
      assetSymbol,
      decimals,
      maxPerPaymentRaw: maxPerPayment.toString(),
      maxPerDayRaw: maxPerDay.toString(),
      autoApproveMaxRaw: autoApproveMax.toString(),
      allowedRecipients,
      allowAnyRecipient,
      maxCalls,
      permissions: defaultPermissions,
      expiry,
      issuedAt: new Date(now).toISOString(),
      revoked: false,
      frozen: false,
      authorityFingerprint: input.authorityFingerprint,
      delegationChainDigest,
      ...(input.concordiumBindingTokenId ? { concordiumBindingTokenId: input.concordiumBindingTokenId } : {}),
      callCounts: {},
      utcDay: utcDayString(now),
      spentTodayRaw: '0',
      totalSpentRaw: '0',
      history: [],
    };

    this.sessions.set(sessionId, session);
    this.persist(session);
    return structuredClone(session);
  }

  getSession(sessionId: string): AgentWalletSession | null {
    const existing = this.sessions.get(sessionId);
    return existing ? structuredClone(existing) : null;
  }

  listSessions(filter?: { agentDid?: string; ownerDid?: string; activeOnly?: boolean }): AgentWalletSession[] {
    const now = this.nowMs();
    const out: AgentWalletSession[] = [];
    for (const s of this.sessions.values()) {
      if (filter?.agentDid && s.agentDid !== filter.agentDid) continue;
      if (filter?.ownerDid && s.ownerDid !== filter.ownerDid) continue;
      if (filter?.activeOnly && (s.revoked || s.frozen || s.expiry <= now)) continue;
      out.push(structuredClone(s));
    }
    return out.sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
  }

  evaluateOperation(input: EvaluateSessionOperationInput): EvaluateSessionOperationResult {
    const session = this.sessions.get(input.sessionId);
    if (!session) {
      return {
        decision: 'deny',
        code: 'SESSION_NOT_FOUND',
        exitCode: CWP_EXIT_CODES.SESSION_ERROR,
        reason: `Agent wallet session "${input.sessionId}" not found.`,
      };
    }

    if (session.revoked) {
      return {
        decision: 'deny',
        code: 'SESSION_REVOKED',
        exitCode: CWP_EXIT_CODES.SESSION_ERROR,
        reason: `Session "${session.sessionId}" has been revoked${session.revokedReason ? ` (${session.revokedReason})` : ''}.`,
      };
    }

    if (session.frozen) {
      return {
        decision: 'deny',
        code: 'SESSION_FROZEN',
        exitCode: CWP_EXIT_CODES.SESSION_ERROR,
        reason: `Session "${session.sessionId}" is currently frozen by owner.`,
      };
    }

    const now = input.nowMs ?? this.nowMs();
    if (now > session.expiry) {
      return {
        decision: 'deny',
        code: 'SESSION_EXPIRED',
        exitCode: CWP_EXIT_CODES.SESSION_ERROR,
        reason: `Session "${session.sessionId}" expired at ${new Date(session.expiry).toISOString()}.`,
      };
    }

    if (
      input.liveAuthorityFingerprint !== undefined &&
      input.liveAuthorityFingerprint !== session.authorityFingerprint
    ) {
      return {
        decision: 'deny',
        code: 'SESSION_REVOKED',
        exitCode: CWP_EXIT_CODES.SESSION_ERROR,
        reason: 'Owner authority fingerprint changed; session is invalidated fail-closed.',
      };
    }

    if (!input.callerAgentDid?.trim() || input.callerAgentDid.trim() !== session.agentDid) {
      return {
        decision: 'deny',
        code: 'SESSION_AGENT_MISMATCH',
        exitCode: CWP_EXIT_CODES.SESSION_ERROR,
        reason: `Caller agent "${input.callerAgentDid || '(missing)'}" is not bound to session agent "${session.agentDid}".`,
      };
    }

    const perm = session.permissions.find((p) => p.operation === input.operation);
    if (!perm) {
      return {
        decision: 'deny',
        code: 'SESSION_OPERATION_DENIED',
        exitCode: CWP_EXIT_CODES.SESSION_ERROR,
        reason: `Session does not permit operation "${input.operation}".`,
      };
    }

    const currentCalls = session.callCounts[input.operation] ?? 0;
    if (currentCalls >= session.maxCalls) {
      return {
        decision: 'deny',
        code: 'SESSION_LIMIT_EXCEEDED',
        exitCode: CWP_EXIT_CODES.SESSION_ERROR,
        reason: `Call limit reached for "${input.operation}" (${currentCalls}/${session.maxCalls}).`,
      };
    }

    const today = utcDayString(now);
    const spentToday = session.utcDay === today ? BigInt(session.spentTodayRaw) : 0n;
    const maxPerPayment = BigInt(session.maxPerPaymentRaw);
    const maxPerDay = BigInt(session.maxPerDayRaw);
    const autoApproveMax = BigInt(session.autoApproveMaxRaw);
    const remainingToday = maxPerDay > spentToday ? maxPerDay - spentToday : 0n;

    const amount = parseNonNegativeBigInt(input.amountRaw, 0n);

    if (input.recipient !== undefined) {
      const normalizedRecipient = input.recipient.trim();
      const isEvm = session.chain.startsWith('eip155:');
      const recipientAllowed =
        session.allowAnyRecipient ||
        session.allowedRecipients.some((a) =>
          isEvm ? a.trim().toLowerCase() === normalizedRecipient.toLowerCase() : a.trim() === normalizedRecipient,
        );
      if (!recipientAllowed) {
        return {
          decision: 'deny',
          code: 'SESSION_RECIPIENT_DENIED',
          exitCode: CWP_EXIT_CODES.SESSION_ERROR,
          reason: `Recipient "${normalizedRecipient}" is not in the agent session allowlist.`,
        };
      }
    }

    if (amount > 0n) {
      if (maxPerPayment === 0n || amount > maxPerPayment) {
        return {
          decision: 'deny',
          code: 'SESSION_LIMIT_EXCEEDED',
          exitCode: CWP_EXIT_CODES.SESSION_ERROR,
          reason: `Amount ${amount} exceeds per-payment cap ${maxPerPayment}.`,
        };
      }
      if (spentToday + amount > maxPerDay) {
        return {
          decision: 'deny',
          code: 'SESSION_LIMIT_EXCEEDED',
          exitCode: CWP_EXIT_CODES.SESSION_ERROR,
          reason: `Amount ${amount} plus spent today (${spentToday}) exceeds daily cap ${maxPerDay}.`,
        };
      }
      if (amount > autoApproveMax) {
        return {
          decision: 'escalate',
          code: 'APPROVAL_REQUIRED',
          reason: `Amount ${amount} exceeds autonomous threshold ${autoApproveMax} (within max cap ${maxPerPayment}); explicit human wallet approval required.`,
          session: structuredClone(session),
          spentTodayRaw: spentToday,
          remainingTodayRaw: remainingToday,
        };
      }
    }

    return {
      decision: 'allow',
      session: structuredClone(session),
      spentTodayRaw: spentToday,
      remainingTodayRaw: remainingToday,
    };
  }

  recordOperationUsage(input: {
    sessionId: string;
    callerAgentDid: string;
    operation: string;
    amountRaw?: string | bigint;
    recipient?: string;
    status?: CwpSessionAuditEntry['status'];
    receiptDigest?: string;
    txHash?: string;
    reason?: string;
    nowMs?: number;
  }): AgentWalletSession {
    const session = this.sessions.get(input.sessionId);
    if (!session) throw new Error(`Session "${input.sessionId}" not found.`);
    const now = input.nowMs ?? this.nowMs();
    const today = utcDayString(now);
    if (session.utcDay !== today) {
      session.utcDay = today;
      session.spentTodayRaw = '0';
    }
    const amount = parseNonNegativeBigInt(input.amountRaw, 0n);
    session.callCounts[input.operation] = (session.callCounts[input.operation] ?? 0) + 1;
    if (amount > 0n && (input.status === undefined || input.status === 'allowed' || input.status === 'approved')) {
      session.spentTodayRaw = (BigInt(session.spentTodayRaw) + amount).toString();
      session.totalSpentRaw = (BigInt(session.totalSpentRaw) + amount).toString();
    }
    session.history.unshift({
      entryId: `aud_${randomBytes(6).toString('hex')}`,
      timestamp: new Date(now).toISOString(),
      operation: input.operation,
      callerAgentDid: input.callerAgentDid,
      ...(amount > 0n ? { amountRaw: amount.toString() } : {}),
      ...(input.recipient ? { recipient: input.recipient } : {}),
      status: input.status ?? 'allowed',
      ...(input.receiptDigest ? { receiptDigest: input.receiptDigest } : {}),
      ...(input.txHash ? { txHash: input.txHash } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
    });
    if (session.history.length > 200) session.history.length = 200;
    this.persist(session);
    return structuredClone(session);
  }

  freezeSession(sessionId: string, reason = 'Frozen by owner'): AgentWalletSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" not found.`);
    session.frozen = true;
    session.history.unshift({
      entryId: `aud_${randomBytes(6).toString('hex')}`,
      timestamp: new Date(this.nowMs()).toISOString(),
      operation: 'freeze-session',
      callerAgentDid: session.ownerDid,
      status: 'revoked',
      reason,
    });
    this.persist(session);
    return structuredClone(session);
  }

  unfreezeSession(sessionId: string): AgentWalletSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" not found.`);
    if (session.revoked) throw new Error('Cannot unfreeze a permanently revoked session.');
    session.frozen = false;
    this.persist(session);
    return structuredClone(session);
  }

  revokeSession(sessionId: string, reason = 'Revoked by owner'): AgentWalletSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" not found.`);
    session.revoked = true;
    session.revokedAt = new Date(this.nowMs()).toISOString();
    session.revokedReason = reason;
    session.history.unshift({
      entryId: `aud_${randomBytes(6).toString('hex')}`,
      timestamp: session.revokedAt,
      operation: 'revoke-session',
      callerAgentDid: session.ownerDid,
      status: 'revoked',
      reason,
    });
    this.persist(session);
    return structuredClone(session);
  }

  /**
   * Revokes the agent session immediately across ALL bound wallet rails (Concordium + ETH/Base + Solana)
   * and constructs deterministic drain plans sweeping any remaining funds back to the human owner.
   */
  drainAndRevokeSession(sessionId: string, destinationAddress?: string): {
    session: AgentWalletSession;
    drainPlan: {
      fromAccount: string;
      toOwnerAddress: string;
      chain: string;
      assetSymbol: string;
      revokedAt: string;
    };
    drainPlans: Array<{
      fromAccount: string;
      toOwnerAddress: string;
      chain: string;
      assetSymbol: string;
      revokedAt: string;
    }>;
  } {
    const session = this.revokeSession(sessionId, 'Drained & revoked by owner');
    const toOwnerAddress = destinationAddress?.trim() || session.ownerAddress;
    const primaryPlan = {
      fromAccount: session.account,
      toOwnerAddress,
      chain: session.chain,
      assetSymbol: session.assetSymbol,
      revokedAt: session.revokedAt!,
    };
    const rails = session.boundWallets && session.boundWallets.length > 0 ? session.boundWallets : null;
    const drainPlans = rails
      ? rails.map((rail) => ({
          fromAccount: rail.address,
          toOwnerAddress:
            rail.family === 'concordium' ? toOwnerAddress : rail.address,
          chain: rail.chain,
          assetSymbol: rail.assetSymbol,
          revokedAt: session.revokedAt!,
        }))
      : [primaryPlan];
    return {
      session,
      drainPlan: primaryPlan,
      drainPlans,
    };
  }
}
