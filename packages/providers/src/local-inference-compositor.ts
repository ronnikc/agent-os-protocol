// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 60 / Sprint 60.0.1 (`V9-18`) — Unified Local Inference Compositor &
 * Governed OpenAI-Compatible Loopback Gateway (`@agent-os/providers`).
 *
 * Security & operational invariants:
 * - Strict `127.0.0.1` loopback-only default binding (`403 NON_LOOPBACK_BIND_FORBIDDEN`).
 *   LAN exposure requires explicit `lanOptIn: true` + valid out-of-checkout PEM TLS cert/key
 *   + at least one enrolled LAN-scoped client (`403 LAN_CONFIG_INCOMPLETE`).
 * - Bounded allowlist local engine discovery (`ollama`, `lmstudio`, `llamacpp`, `vllm`,
 *   `sglang`, `mlx`, `unsloth`) probes read-only endpoints with zero prompts, zero bearer
 *   tokens, and zero secrets. Discovery alone NEVER authorizes an engine (`discovered_untrusted`).
 * - Client authentication enforced even on loopback via constant-time SHA-256 token verifiers,
 *   plus `Host` allowlist, `Origin` allowlist, per-client scopes (local vs metered separated),
 *   body size limits (`413`), and sliding-window rate limits (`429`).
 * - Outbound destination validated on EVERY connection (DNS-rebinding/SSRF/lookalike block),
 *   HTTP redirects rejected (`redirect: 'manual'`), and front-door credentials NEVER forwarded.
 * - `local_only` projects refuse LAN/cloud routing and return `503 LOCAL_ENGINE_UNAVAILABLE`
 *   when no enrolled local engine is healthy (zero silent cloud failover).
 * - Pinned per-engine capability matrix rejects unsupported semantics (`422 UNSUPPORTED_ENGINE_CAPABILITY`).
 * - Mid-stream backend crash/drain or request timeout NEVER silently retries partial/ambiguous work.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { isDeepStrictEqual } from 'node:util';
import { isIP } from 'node:net';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const LOCAL_COMPOSITOR_SCHEMA_VERSION = 'local-compositor/v1' as const;

export type LocalEngineFamily =
  | 'ollama'
  | 'lmstudio'
  | 'llamacpp'
  | 'vllm'
  | 'sglang'
  | 'mlx'
  | 'unsloth';

export type EngineAuthorizationState =
  | 'discovered_untrusted'
  | 'enrolled_authorized'
  | 'draining'
  | 'revoked';

export type EngineHealthState = 'healthy' | 'degraded' | 'draining' | 'offline' | 'unprobed';

export type PrefixKvAdapterStatus = 'supported' | 'exact_prefix_fallback' | 'unsupported';

export type LocalClientScope =
  | 'local:models'
  | 'local:infer'
  | 'local:telemetry'
  | 'local:admin';

export interface EngineCapabilityMatrix {
  modelIdentity: boolean;
  streaming: boolean;
  cancellation: boolean;
  toolCalls: boolean;
  structuredOutput: boolean;
  usageReporting: boolean;
  unsupportedFields: string[];
}

export interface LocalEngineDescriptor {
  id: string;
  family: LocalEngineFamily;
  baseUrl: string;
  probePath?: string;
  chatPath?: string;
  responsesPath?: string;
  models?: string[];
  capabilities?: Partial<EngineCapabilityMatrix>;
  prefixKvAdapterStatus?: PrefixKvAdapterStatus;
}

export interface LocalEngineRecord {
  id: string;
  family: LocalEngineFamily;
  baseUrl: string;
  probePath: string;
  chatPath: string;
  responsesPath: string;
  authorizationState: EngineAuthorizationState;
  health: EngineHealthState;
  models: string[];
  capabilities: EngineCapabilityMatrix;
  prefixKvAdapterStatus: PrefixKvAdapterStatus;
  lastLatencyMs: number | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  requestsServed: number;
  failures: number;
}

export interface LocalCompositorClientConfig {
  clientId: string;
  /** Raw secret (hashed immediately into `tokenSha256` and never retained). */
  token?: string;
  /** Pre-hashed lowercase hex SHA-256 verifier of the client bearer token. */
  tokenSha256?: string;
  scopes: LocalClientScope[];
  /** Explicit separation between local and metered provider permissions (default false). */
  meteredProviderAllowed?: boolean;
  /** Whether this client is permitted to connect when LAN exposure is opted in (default false). */
  lanAllowed?: boolean;
  /** Whether this client is pinned to `local_only` projects (default true). */
  localOnly?: boolean;
  rateLimitPerMin?: number;
}

interface StoredClientVerifier {
  clientId: string;
  tokenHashBuf: Buffer;
  scopes: Set<LocalClientScope>;
  meteredProviderAllowed: boolean;
  lanAllowed: boolean;
  localOnly: boolean;
  rateLimitPerMin: number;
  revoked: boolean;
}

export interface LocalCompositorErrorDetails {
  [key: string]: unknown;
}

export class LocalCompositorError extends Error {
  public readonly code: string;
  public readonly status: number;
  public readonly details?: LocalCompositorErrorDetails;

  constructor(code: string, status: number, message: string, details?: LocalCompositorErrorDetails) {
    super(message);
    this.name = 'LocalCompositorError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface LocalCompositorOptions {
  /** Explicitly selected by the operator. Only bounded, non-streaming chat is eligible. */
  tieredPair?: { draftEngineId: string; draftModel: string; targetEngineId: string; targetModel: string };
  bindHost?: string;
  bindPort?: number;
  lanOptIn?: boolean;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  allowedOrigins?: string[];
  maxBodyBytes?: number;
  defaultRateLimitPerMin?: number;
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
  stateDir?: string;
  forbiddenCheckoutDirs?: string[];
  discoveryAllowlist?: readonly LocalEngineDescriptor[];
  enrolledEngines?: readonly LocalEngineDescriptor[];
  clients?: readonly LocalCompositorClientConfig[];
  nowMs?: () => number;
  /** Optional DNS resolver seam for testing SSRF/rebinding defenses. */
  resolveHostIps?: (hostname: string) => Promise<string[]>;
}

interface LocalTurnMetrics {
  route: 'direct' | 'verified' | 'rollback' | 'draft_unavailable';
  draftGenerationMs: number | null;
  firstVerifiedTokenMs: number;
  tokensPerSec: number | null;
  sampledRssBytes: number;
}

export interface LocalCompositorTelemetrySnapshot {
  schemaVersion: typeof LOCAL_COMPOSITOR_SCHEMA_VERSION;
  observedAt: string;
  bindHost: string;
  bindPort: number;
  loopbackOnly: boolean;
  lanExposureEnabled: boolean;
  noUniversalChipClaim: true;
  sharedMemoryCountedOnce: true;
  measuredTuples: never[];
  counters: {
    requestsTotal: number;
    requestsSucceeded: number;
    failoversBeforeStream: number;
    midStreamInterruptionsNoRetry: number;
    cancelledRequests: number;
    timeoutsNoRetry: number;
    rejectedUnsupportedCapabilities: number;
    rejectedAuthOrScope: number;
    rejectedLocalOnlyOutages: number;
  };
  engines: Array<{
    id: string;
    family: LocalEngineFamily;
    baseUrl: string;
    authorizationState: EngineAuthorizationState;
    health: EngineHealthState;
    models: string[];
    capabilities: EngineCapabilityMatrix;
    prefixKvAdapterStatus: PrefixKvAdapterStatus;
    requestsServed: number;
    failures: number;
    lastTurn: LocalTurnMetrics | null;
    lastLatencyMs: number | null;
    lastError: string | null;
  }>;
  unsupportedAdapters: Array<{
    adapterId: string;
    engineFamily: LocalEngineFamily;
    status: 'unsupported';
    reason: string;
  }>;
  untestedDevices: Array<{
    deviceLabel: string;
    status: 'untested';
    reason: string;
  }>;
}

const VALID_ENGINE_FAMILIES = new Set<LocalEngineFamily>([
  'ollama',
  'lmstudio',
  'llamacpp',
  'vllm',
  'sglang',
  'mlx',
  'unsloth',
]);

const ENGINE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const DEFAULT_ENGINE_CAPABILITIES: Record<LocalEngineFamily, EngineCapabilityMatrix> = {
  ollama: {
    modelIdentity: true,
    streaming: true,
    cancellation: true,
    toolCalls: true,
    structuredOutput: true,
    usageReporting: true,
    unsupportedFields: ['logprobs', 'n', 'service_tier'],
  },
  lmstudio: {
    modelIdentity: true,
    streaming: true,
    cancellation: true,
    toolCalls: true,
    structuredOutput: true,
    usageReporting: true,
    unsupportedFields: ['service_tier', 'reasoning_effort'],
  },
  llamacpp: {
    modelIdentity: true,
    streaming: true,
    cancellation: true,
    toolCalls: true,
    structuredOutput: true,
    usageReporting: true,
    unsupportedFields: ['service_tier'],
  },
  vllm: {
    modelIdentity: true,
    streaming: true,
    cancellation: true,
    toolCalls: true,
    structuredOutput: true,
    usageReporting: true,
    unsupportedFields: ['service_tier'],
  },
  sglang: {
    modelIdentity: true,
    streaming: true,
    cancellation: true,
    toolCalls: true,
    structuredOutput: true,
    usageReporting: true,
    unsupportedFields: ['service_tier'],
  },
  mlx: {
    modelIdentity: true,
    streaming: true,
    cancellation: true,
    toolCalls: false,
    structuredOutput: false,
    usageReporting: true,
    unsupportedFields: ['tools', 'tool_choice', 'response_format', 'service_tier'],
  },
  unsloth: {
    modelIdentity: true,
    streaming: true,
    cancellation: true,
    toolCalls: true,
    structuredOutput: true,
    usageReporting: true,
    unsupportedFields: ['service_tier'],
  },
};

export const DEFAULT_PREFIX_KV_STATUS: Record<LocalEngineFamily, PrefixKvAdapterStatus> = {
  ollama: 'exact_prefix_fallback',
  lmstudio: 'exact_prefix_fallback',
  llamacpp: 'exact_prefix_fallback',
  vllm: 'exact_prefix_fallback',
  sglang: 'exact_prefix_fallback',
  mlx: 'unsupported',
  unsloth: 'exact_prefix_fallback',
};

export const DEFAULT_LOCAL_ENGINE_ALLOWLIST: readonly LocalEngineDescriptor[] = Object.freeze([
  {
    id: 'ollama',
    family: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    probePath: '/api/tags',
    chatPath: '/v1/chat/completions',
    responsesPath: '/v1/responses',
  },
  {
    id: 'lmstudio',
    family: 'lmstudio',
    baseUrl: 'http://127.0.0.1:1234',
    probePath: '/v1/models',
    chatPath: '/v1/chat/completions',
    responsesPath: '/v1/responses',
  },
  {
    id: 'llamacpp',
    family: 'llamacpp',
    baseUrl: 'http://127.0.0.1:8080',
    probePath: '/v1/models',
    chatPath: '/v1/chat/completions',
    responsesPath: '/v1/responses',
  },
  {
    id: 'vllm',
    family: 'vllm',
    baseUrl: 'http://127.0.0.1:8000',
    probePath: '/v1/models',
    chatPath: '/v1/chat/completions',
    responsesPath: '/v1/responses',
  },
  {
    id: 'sglang',
    family: 'sglang',
    baseUrl: 'http://127.0.0.1:30000',
    probePath: '/v1/models',
    chatPath: '/v1/chat/completions',
    responsesPath: '/v1/responses',
  },
  {
    id: 'mlx',
    family: 'mlx',
    baseUrl: 'http://127.0.0.1:8081',
    probePath: '/v1/models',
    chatPath: '/v1/chat/completions',
    responsesPath: '/v1/responses',
  },
  {
    id: 'unsloth',
    family: 'unsloth',
    baseUrl: 'http://127.0.0.1:8888',
    probePath: '/v1/models',
    chatPath: '/v1/chat/completions',
    responsesPath: '/v1/responses',
  },
]);

export const DEFAULT_UNTESTED_DEVICES: ReadonlyArray<{
  deviceLabel: string;
  status: 'untested';
  reason: string;
}> = Object.freeze([
  {
    deviceLabel: 'AMD Ryzen AI Max+ 392 / Radeon 8060S (64 GB unified RAM)',
    status: 'untested',
    reason: 'Physical hardware check O1-O8 pending separate Owner hardware qualification.',
  },
  {
    deviceLabel: 'NVIDIA CUDA discrete GPU',
    status: 'untested',
    reason: 'No physical CUDA device measured in CI; no cross-chip extrapolation permitted.',
  },
  {
    deviceLabel: 'Apple Silicon MLX (M-series unified RAM)',
    status: 'untested',
    reason: 'No physical Apple Silicon MLX inference measured in CI; MLX adapter remains unverified on hardware.',
  },
]);

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function isLoopbackIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (clean === '::1' || clean === '0:0:0:0:0:0:0:1') return true;
  if (clean.startsWith('::ffff:')) {
    return isLoopbackIp(clean.slice('::ffff:'.length));
  }
  const parts = clean.split('.');
  if (parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p))) {
    const nums = parts.map((p) => Number(p));
    if (nums.every((n) => n >= 0 && n <= 255)) {
      return nums[0] === 127;
    }
  }
  return false;
}

export function isLoopbackHostLiteral(host: string): boolean {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return clean === '127.0.0.1' || clean === '::1' || clean === 'localhost';
}

/**
 * Strictly validates that an engine endpoint URL targets loopback only (blocking SSRF,
 * cloud metadata IPs, DNS lookalikes like `127.0.0.1.nip.io`, embedded credentials, and
 * non-http(s) protocols). Optionally performs DNS verification when hostname is `localhost`.
 */
export async function validateLocalEngineDestinationUrl(
  rawUrl: string,
  resolveHostIps?: (hostname: string) => Promise<string[]>,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new LocalCompositorError(
      'ENGINE_DESTINATION_FORBIDDEN',
      403,
      'Invalid local engine URL.',
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new LocalCompositorError(
      'ENGINE_DESTINATION_FORBIDDEN',
      403,
      `Disallowed protocol '${parsed.protocol}' for local engine destination.`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new LocalCompositorError(
      'ENGINE_DESTINATION_FORBIDDEN',
      403,
      'Embedded credentials in local engine URLs are forbidden.',
    );
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!isLoopbackHostLiteral(host)) {
    throw new LocalCompositorError(
      'ENGINE_DESTINATION_FORBIDDEN',
      403,
      `Non-loopback or lookalike engine destination '${parsed.hostname}' blocked.`,
    );
  }

  if (isIP(host) !== 0) {
    if (!isLoopbackIp(host)) {
      throw new LocalCompositorError(
        'ENGINE_DESTINATION_FORBIDDEN',
        403,
        `Resolved IP '${host}' is not a loopback address.`,
      );
    }
    return parsed;
  }

  // Hostname is 'localhost': resolve actual IPs on every connection to block DNS rebinding.
  const ips = resolveHostIps
    ? await resolveHostIps(host)
    : (await dnsLookup(host, { all: true })).map((entry) => entry.address);
  if (!ips.length || !ips.every((ip) => isLoopbackIp(ip))) {
    throw new LocalCompositorError(
      'ENGINE_DESTINATION_FORBIDDEN',
      403,
      `Hostname '${host}' resolved to non-loopback address(es).`,
    );
  }

  // Connect to the validated numeric address, avoiding a second lookup.
  parsed.hostname = ips.includes('127.0.0.1') ? '127.0.0.1' : '[::1]';
  return parsed;
}

function endpointPath(path: string): string {
  if (!/^\/([A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(path)) {
    throw new LocalCompositorError('ENGINE_DESTINATION_FORBIDDEN', 403, 'Invalid engine endpoint path.');
  }
  return path;
}

async function readEngineBody(resp: Response, limit = 16 * 1024 * 1024): Promise<string> {
  const reader = resp.body?.getReader();
  if (!reader) throw new Error('Missing upstream body');
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error('Upstream body limit exceeded');
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    reader.releaseLock();
  }
}

function assertPathOutsideDirs(targetPath: string, forbiddenDirs: string[], code: string): string {
  const abs = resolve(targetPath);
  for (const dir of forbiddenDirs) {
    const absForbidden = resolve(dir);
    const rel = relative(absForbidden, abs);
    if (rel === '' || (!/^\.\.(?:[\\/]|$)/.test(rel) && !isAbsolute(rel))) {
      throw new LocalCompositorError(
        code,
        403,
        'Configured compositor file or state path must reside strictly outside repository checkouts.',
      );
    }
  }
  return abs;
}

function assertNoSymlinkOrHardlink(filePath: string, code: string): void {
  const lst = lstatSync(filePath, { throwIfNoEntry: false });
  if (!lst) return;
  if (lst.isSymbolicLink()) {
    throw new LocalCompositorError(code, 403, 'Symbolic links are forbidden for compositor storage/TLS paths.');
  }
  if (lst.isFile() && lst.nlink > 1) {
    throw new LocalCompositorError(code, 403, 'Hardlinked files are forbidden for compositor storage/TLS paths.');
  }
}

export function validatePrivateCompositorPath(
  targetPath: string,
  forbiddenCheckoutDirs: string[] = [],
  options: { requireExistingFile?: boolean } = {},
): string {
  const abs = assertPathOutsideDirs(targetPath, forbiddenCheckoutDirs, 'COMPOSITOR_STORAGE_UNSAFE_PATH');
  for (let part = abs; part !== dirname(part); part = dirname(part)) {
    assertNoSymlinkOrHardlink(part, 'COMPOSITOR_STORAGE_UNSAFE_PATH');
    if (existsSync(join(part, '.git'))) {
      throw new LocalCompositorError('COMPOSITOR_STORAGE_UNSAFE_PATH', 403, 'Storage inside a checkout is forbidden.');
    }
  }
  const parent = dirname(abs);
  if (existsSync(parent)) {
    const parentReal = realpathSync(parent);
    assertPathOutsideDirs(parentReal, forbiddenCheckoutDirs, 'COMPOSITOR_STORAGE_UNSAFE_PATH');
  }
  if (options.requireExistingFile) {
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new LocalCompositorError(
        'LAN_CONFIG_INCOMPLETE',
        403,
        'Required TLS certificate or key file does not exist.',
      );
    }
  }
  return abs;
}

function normalizeCapabilities(
  family: LocalEngineFamily,
  overrides?: Partial<EngineCapabilityMatrix>,
): EngineCapabilityMatrix {
  const base = DEFAULT_ENGINE_CAPABILITIES[family];
  for (const [field, value] of Object.entries(overrides ?? {})) {
    if (!Object.hasOwn(base, field) || (field === 'unsupportedFields'
      ? !Array.isArray(value) || !value.every(item => typeof item === 'string')
      : typeof value !== 'boolean')) {
      throw new LocalCompositorError('INVALID_ENGINE_CONFIG', 400, 'Invalid engine capabilities.');
    }
  }
  const mergedUnsupported = overrides?.unsupportedFields
    ? [...new Set(overrides.unsupportedFields.map((f) => String(f).trim()).filter(Boolean))]
    : [...base.unsupportedFields];
  return {
    modelIdentity: overrides?.modelIdentity ?? base.modelIdentity,
    streaming: overrides?.streaming ?? base.streaming,
    cancellation: overrides?.cancellation ?? base.cancellation,
    toolCalls: overrides?.toolCalls ?? base.toolCalls,
    structuredOutput: overrides?.structuredOutput ?? base.structuredOutput,
    usageReporting: overrides?.usageReporting ?? base.usageReporting,
    unsupportedFields: mergedUnsupported,
  };
}

function parseModelsFromProbeBody(family: LocalEngineFamily, body: unknown): string[] {
  if (!body || typeof body !== 'object') return [];
  const obj = body as Record<string, unknown>;
  if (family === 'ollama' && Array.isArray(obj.models)) {
    return obj.models
      .map((m) => (m && typeof m === 'object' ? String((m as Record<string, unknown>).name ?? '') : ''))
      .filter(Boolean);
  }
  if (Array.isArray(obj.data)) {
    return obj.data
      .map((m) => (m && typeof m === 'object' ? String((m as Record<string, unknown>).id ?? '') : ''))
      .filter(Boolean);
  }
  if (Array.isArray(obj.models)) {
    return obj.models
      .map((m) =>
        typeof m === 'string'
          ? m
          : m && typeof m === 'object'
            ? String((m as Record<string, unknown>).id ?? (m as Record<string, unknown>).name ?? '')
            : '',
      )
      .filter(Boolean);
  }
  return [];
}

/**
 * Parses operator-provided `AGENT_OS_SERVE_LOCAL_ENROLLED_ENGINES` JSON cleanly.
 * Validates the complete list before returning so partial/invalid configs fail closed.
 */
export function parseEnrolledEnginesEnv(raw: string | undefined): LocalEngineDescriptor[] {
  if (!raw || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new LocalCompositorError(
      'INVALID_ENROLLED_ENGINES_CONFIG',
      400,
      'AGENT_OS_SERVE_LOCAL_ENROLLED_ENGINES must be valid JSON.',
    );
  }
  if (!Array.isArray(parsed)) {
    throw new LocalCompositorError(
      'INVALID_ENROLLED_ENGINES_CONFIG',
      400,
      'AGENT_OS_SERVE_LOCAL_ENROLLED_ENGINES must be a JSON array.',
    );
  }
  const out: LocalEngineDescriptor[] = [];
  const seenIds = new Set<string>();
  for (const item of parsed) {
    if (!item || typeof item !== 'object') {
      throw new LocalCompositorError(
        'INVALID_ENROLLED_ENGINES_CONFIG',
        400,
        'Each enrolled engine entry must be an object.',
      );
    }
    const rec = item as Record<string, unknown>;
    const id = String(rec.id ?? '').trim();
    const family = String(rec.family ?? '').trim() as LocalEngineFamily;
    const baseUrl = String(rec.baseUrl ?? '').trim();
    if (!ENGINE_ID_RE.test(id) || !VALID_ENGINE_FAMILIES.has(family) || !baseUrl) {
      throw new LocalCompositorError(
        'INVALID_ENROLLED_ENGINES_CONFIG',
        400,
        `Invalid enrolled engine entry '${id || '<missing>'}'.`,
      );
    }
    if (seenIds.has(id)) {
      throw new LocalCompositorError(
        'INVALID_ENROLLED_ENGINES_CONFIG',
        400,
        `Duplicate enrolled engine id '${id}'.`,
      );
    }
    seenIds.add(id);
    out.push({
      id,
      family,
      baseUrl,
      ...(typeof rec.probePath === 'string' ? { probePath: rec.probePath } : {}),
      ...(typeof rec.chatPath === 'string' ? { chatPath: rec.chatPath } : {}),
      ...(typeof rec.responsesPath === 'string' ? { responsesPath: rec.responsesPath } : {}),
      ...(Array.isArray(rec.models) ? { models: rec.models.map((m) => String(m)).filter(Boolean) } : {}),
      ...(rec.capabilities && typeof rec.capabilities === 'object'
        ? { capabilities: rec.capabilities as Partial<EngineCapabilityMatrix> }
        : {}),
      ...(typeof rec.prefixKvAdapterStatus === 'string'
        ? { prefixKvAdapterStatus: rec.prefixKvAdapterStatus as PrefixKvAdapterStatus }
        : {}),
    });
  }
  return out;
}

export class LocalInferenceCompositor {
  private readonly tieredPair?: LocalCompositorOptions['tieredPair'];
  private readonly bindHost: string;
  private bindPort: number;
  private readonly lanOptIn: boolean;
  private readonly tlsCertPath?: string;
  private readonly tlsKeyPath?: string;
  private readonly allowedOrigins: Set<string>;
  private readonly maxBodyBytes: number;
  private readonly defaultRateLimitPerMin: number;
  private readonly probeTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly stateDir?: string;
  private readonly forbiddenCheckoutDirs: string[];
  private readonly discoveryAllowlist: LocalEngineDescriptor[];
  private readonly lastTurns = new WeakMap<LocalEngineRecord, LocalTurnMetrics>();
  private readonly enrolledModels = new Map<string, string[]>();
  private readonly engines = new Map<string, LocalEngineRecord>();
  private readonly clients = new Map<string, StoredClientVerifier>();
  private readonly rateBuckets = new Map<string, number[]>();
  private readonly nowMs: () => number;
  private readonly resolveHostIps?: (hostname: string) => Promise<string[]>;
  private server: HttpServer | HttpsServer | null = null;
  private listening = false;
  private readonly counters = {
    requestsTotal: 0,
    requestsSucceeded: 0,
    failoversBeforeStream: 0,
    midStreamInterruptionsNoRetry: 0,
    cancelledRequests: 0,
    timeoutsNoRetry: 0,
    rejectedUnsupportedCapabilities: 0,
    rejectedAuthOrScope: 0,
    rejectedLocalOnlyOutages: 0,
  };

  constructor(options: LocalCompositorOptions = {}) {
    if (options.tieredPair) {
      const { draftEngineId, draftModel, targetEngineId, targetModel } = options.tieredPair;
      if (![draftEngineId, targetEngineId].every(id => typeof id === 'string' && ENGINE_ID_RE.test(id)) ||
          ![draftModel, targetModel].every(model => typeof model === 'string' && model.trim()) ||
          (draftEngineId === targetEngineId && draftModel === targetModel)) {
        throw new LocalCompositorError('INVALID_TIERED_PAIR', 400, 'Select distinct draft and target model endpoints.');
      }
      this.tieredPair = { draftEngineId, draftModel, targetEngineId, targetModel };
    }
    this.bindHost = (options.bindHost ?? '127.0.0.1').trim() || '127.0.0.1';
    if (this.bindHost.toLowerCase() === 'localhost') this.bindHost = '127.0.0.1';
    if (this.bindHost === '[::1]') this.bindHost = '::1';
    this.bindPort = options.bindPort ?? 11435;
    this.lanOptIn = Boolean(options.lanOptIn);
    this.tlsCertPath = options.tlsCertPath?.trim() || undefined;
    this.tlsKeyPath = options.tlsKeyPath?.trim() || undefined;
    this.maxBodyBytes = Math.max(1024, Math.min(16 * 1024 * 1024, options.maxBodyBytes ?? 1_048_576));
    this.defaultRateLimitPerMin = Math.max(1, Math.min(10_000, options.defaultRateLimitPerMin ?? 120));
    this.probeTimeoutMs = Math.max(100, Math.min(15_000, options.probeTimeoutMs ?? 1_500));
    this.requestTimeoutMs = Math.max(100, Math.min(120_000, options.requestTimeoutMs ?? 15_000));
    this.forbiddenCheckoutDirs = (options.forbiddenCheckoutDirs ?? []).map((d) => resolve(d));
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.resolveHostIps = options.resolveHostIps;
    this.allowedOrigins = new Set(
      (options.allowedOrigins ?? []).map((o) => o.trim().toLowerCase()).filter(Boolean),
    );

    if (options.stateDir?.trim()) {
      this.stateDir = validatePrivateCompositorPath(options.stateDir.trim(), this.forbiddenCheckoutDirs);
      mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    }

    this.discoveryAllowlist = (options.discoveryAllowlist ?? DEFAULT_LOCAL_ENGINE_ALLOWLIST).map((d) => ({
      ...d,
      models: d.models ? [...d.models] : undefined,
      capabilities: d.capabilities ? { ...d.capabilities } : undefined,
    }));

    for (const client of options.clients ?? []) {
      this.registerClient(client);
    }

    for (const engine of options.enrolledEngines ?? []) {
      this.enrollEngineSync(engine);
    }
  }

  public isLoopbackOnly(): boolean {
    return isLoopbackHostLiteral(this.bindHost);
  }

  public isLanExposureEnabled(): boolean {
    return !this.isLoopbackOnly() && this.lanOptIn;
  }

  public getBindAddress(): { host: string; port: number; protocol: 'http' | 'https'; url: string } {
    const protocol = this.isLanExposureEnabled() ? 'https' : 'http';
    const hostDisplay = this.bindHost.includes(':') && !this.bindHost.startsWith('[')
      ? `[${this.bindHost}]`
      : this.bindHost;
    return {
      host: this.bindHost,
      port: this.bindPort,
      protocol,
      url: `${protocol}://${hostDisplay}:${this.bindPort}`,
    };
  }

  public validateBindConfiguration(): { protocol: 'http' | 'https'; tlsCertPem?: Buffer; tlsKeyPem?: Buffer } {
    if (!Number.isInteger(this.bindPort) || this.bindPort < 0 || this.bindPort > 65535) {
      throw new LocalCompositorError('INVALID_BIND_PORT', 400, `Invalid bind port: ${this.bindPort}`);
    }

    if (this.isLoopbackOnly()) {
      return { protocol: 'http' };
    }

    if (!this.lanOptIn) {
      throw new LocalCompositorError(
        'NON_LOOPBACK_BIND_FORBIDDEN',
        403,
        `Refusing non-loopback bind '${this.bindHost}' without explicit LAN opt-in, TLS, and scoped client enrollment.`,
      );
    }

    if (!this.tlsCertPath || !this.tlsKeyPath) {
      throw new LocalCompositorError(
        'LAN_CONFIG_INCOMPLETE',
        403,
        'LAN exposure requires both TLS certificate and private key paths (encrypted transport mandatory).',
      );
    }

    const hasLanClient = [...this.clients.values()].some((c) => !c.revoked && c.lanAllowed && !c.localOnly);
    if (!hasLanClient) {
      throw new LocalCompositorError(
        'LAN_CONFIG_INCOMPLETE',
        403,
        'LAN exposure requires at least one explicitly enrolled LAN-scoped client.',
      );
    }

    const certAbs = validatePrivateCompositorPath(this.tlsCertPath, this.forbiddenCheckoutDirs, {
      requireExistingFile: true,
    });
    const keyAbs = validatePrivateCompositorPath(this.tlsKeyPath, this.forbiddenCheckoutDirs, {
      requireExistingFile: true,
    });
    if (process.platform !== 'win32' && (statSync(keyAbs).mode & 0o077) !== 0) {
      throw new LocalCompositorError('LAN_CONFIG_INCOMPLETE', 403, 'TLS key must be private to its owner.');
    }
    const tlsCertPem = readFileSync(certAbs);
    const tlsKeyPem = readFileSync(keyAbs);
    if (!tlsCertPem.includes('BEGIN CERTIFICATE') || !tlsKeyPem.includes('PRIVATE KEY')) {
      throw new LocalCompositorError(
        'LAN_CONFIG_INCOMPLETE',
        403,
        'LAN exposure requires valid PEM-encoded TLS certificate and private key.',
      );
    }
    return { protocol: 'https', tlsCertPem, tlsKeyPem };
  }

  public registerClient(config: LocalCompositorClientConfig): { clientId: string; scopes: LocalClientScope[] } {
    const clientId = String(config.clientId ?? '').trim();
    if (!ENGINE_ID_RE.test(clientId)) {
      throw new LocalCompositorError('INVALID_CLIENT_CONFIG', 400, 'Invalid clientId.');
    }
    let hex: string;
    if (config.tokenSha256) {
      if (!/^[a-f0-9]{64}$/i.test(config.tokenSha256)) {
        throw new LocalCompositorError('INVALID_CLIENT_CONFIG', 400, 'Invalid SHA-256 token verifier.');
      }
      hex = config.tokenSha256.toLowerCase();
    } else if (config.token) {
      if (config.token.length < 16) {
        throw new LocalCompositorError(
          'INVALID_CLIENT_CONFIG',
          400,
          'Client token must be at least 16 characters.',
        );
      }
      hex = sha256Hex(config.token);
    } else {
      throw new LocalCompositorError(
        'INVALID_CLIENT_CONFIG',
        400,
        'Client registration requires token or tokenSha256 verifier.',
      );
    }
    const scopes = new Set<LocalClientScope>(config.scopes);
    if ([...scopes].some(s => !['local:models', 'local:infer', 'local:telemetry', 'local:admin'].includes(s))) {
      throw new LocalCompositorError('INVALID_CLIENT_CONFIG', 400, 'Unknown client scope.');
    }
    if (scopes.size === 0) {
      throw new LocalCompositorError('INVALID_CLIENT_CONFIG', 400, 'Client must have at least one scope.');
    }
    const stored: StoredClientVerifier = {
      clientId,
      tokenHashBuf: Buffer.from(hex, 'hex'),
      scopes,
      meteredProviderAllowed: Boolean(config.meteredProviderAllowed),
      lanAllowed: Boolean(config.lanAllowed),
      localOnly: config.localOnly ?? true,
      rateLimitPerMin: Math.max(1, config.rateLimitPerMin ?? this.defaultRateLimitPerMin),
      revoked: false,
    };
    this.clients.set(clientId, stored);
    return { clientId, scopes: [...scopes] };
  }

  public revokeClient(clientId: string): boolean {
    const client = this.clients.get(clientId);
    if (!client) return false;
    client.revoked = true;
    return true;
  }

  private buildValidatedEngineRecord(
    descriptor: LocalEngineDescriptor,
    authorizationState: EngineAuthorizationState,
  ): LocalEngineRecord {
    const id = String(descriptor.id ?? '').trim();
    if (!ENGINE_ID_RE.test(id)) {
      throw new LocalCompositorError('INVALID_ENGINE_CONFIG', 400, `Invalid engine id '${id}'.`);
    }
    if (!VALID_ENGINE_FAMILIES.has(descriptor.family)) {
      throw new LocalCompositorError(
        'INVALID_ENGINE_CONFIG',
        400,
        `Unsupported engine family '${String(descriptor.family)}'.`,
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(descriptor.baseUrl);
    } catch {
      throw new LocalCompositorError(
        'ENGINE_DESTINATION_FORBIDDEN',
        403,
        'Invalid local engine URL.',
      );
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password ||
      !isLoopbackHostLiteral(parsed.hostname)
    ) {
      throw new LocalCompositorError(
        'ENGINE_DESTINATION_FORBIDDEN',
        403,
        `Engine '${id}' requires a loopback endpoint.`,
      );
    }
    if (descriptor.prefixKvAdapterStatus && !['supported', 'exact_prefix_fallback', 'unsupported'].includes(descriptor.prefixKvAdapterStatus)) {
      throw new LocalCompositorError('INVALID_ENGINE_CONFIG', 400, 'Invalid Prefix/KV mode.');
    }
    const baseClean = parsed.origin;
    const prior = this.engines.get(id);
    if (!prior && new Set([...this.discoveryAllowlist.map(e => e.id), ...this.engines.keys(), id]).size > 32) {
      throw new LocalCompositorError('INVALID_ENGINE_CONFIG', 400, 'Discovery is limited to 32 endpoints.');
    }
    const existing = prior?.baseUrl === baseClean && prior.family === descriptor.family ? prior : undefined;
    return {
      id,
      family: descriptor.family,
      baseUrl: baseClean,
      probePath: endpointPath(descriptor.probePath ?? (descriptor.family === 'ollama' ? '/api/tags' : '/v1/models')),
      chatPath: endpointPath(descriptor.chatPath ?? '/v1/chat/completions'),
      responsesPath: endpointPath(descriptor.responsesPath ?? '/v1/responses'),
      authorizationState,
      health: existing?.health === 'healthy' ? 'healthy' : 'unprobed',
      models: descriptor.models ? [...new Set(descriptor.models)] : [...(existing?.models ?? [])],
      capabilities: normalizeCapabilities(descriptor.family, descriptor.capabilities),
      prefixKvAdapterStatus: descriptor.prefixKvAdapterStatus ?? DEFAULT_PREFIX_KV_STATUS[descriptor.family],
      lastLatencyMs: existing?.lastLatencyMs ?? null,
      lastCheckedAt: existing?.lastCheckedAt ?? null,
      lastError: existing?.lastError ?? null,
      requestsServed: existing?.requestsServed ?? 0,
      failures: existing?.failures ?? 0,
    };
  }

  private enrollEngineSync(descriptor: LocalEngineDescriptor): LocalEngineRecord {
    const record = this.buildValidatedEngineRecord(descriptor, 'enrolled_authorized');
    this.enrolledModels.set(record.id, [...(descriptor.models ?? [])]);
    this.engines.set(record.id, record);
    return record;
  }

  public async enrollEngine(descriptor: LocalEngineDescriptor): Promise<LocalEngineRecord> {
    // Validate actual resolved destination before mutating engine registry.
    await validateLocalEngineDestinationUrl(descriptor.baseUrl, this.resolveHostIps);
    const record = this.buildValidatedEngineRecord(descriptor, 'enrolled_authorized');
    this.enrolledModels.set(record.id, [...(descriptor.models ?? [])]);
    this.engines.set(record.id, record);
    this.persistTelemetrySnapshotSafe();
    return { ...record, models: [...record.models], capabilities: { ...record.capabilities, unsupportedFields: [...record.capabilities.unsupportedFields] } };
  }

  public drainEngine(engineId: string): boolean {
    const engine = this.engines.get(engineId);
    if (!engine) return false;
    engine.authorizationState = 'draining';
    engine.health = 'draining';
    this.persistTelemetrySnapshotSafe();
    return true;
  }

  public revokeEngine(engineId: string): boolean {
    const engine = this.engines.get(engineId);
    if (!engine) return false;
    engine.authorizationState = 'revoked';
    engine.health = 'offline';
    this.persistTelemetrySnapshotSafe();
    return true;
  }

  public listEngines(): LocalEngineRecord[] {
    return [...this.engines.values()].map((e) => ({
      ...e,
      models: [...e.models],
      capabilities: {
        ...e.capabilities,
        unsupportedFields: [...e.capabilities.unsupportedFields],
      },
    }));
  }

  /**
   * Bounded allowlist discovery probing read-only model endpoints without sending prompts,
   * bearer tokens, or secrets. Discovered engines stay `discovered_untrusted` unless already
   * explicitly enrolled by the operator.
   */
  public async discoverAllowlistedEngines(
    customAllowlist?: readonly LocalEngineDescriptor[],
  ): Promise<LocalEngineRecord[]> {
    const allowlist = new Map((customAllowlist ?? this.discoveryAllowlist).map(d => [d.id, d]));
    if (!customAllowlist) {
      for (const engine of this.engines.values()) {
        if (engine.authorizationState === 'enrolled_authorized') allowlist.set(engine.id, engine);
      }
    }
    if (allowlist.size > 32) throw new LocalCompositorError('INVALID_ENGINE_CONFIG', 400, 'Discovery is limited to 32 endpoints.');
    const results: LocalEngineRecord[] = [];
    for (const candidate of allowlist.values()) {
      const existing = this.engines.get(candidate.id.trim());
      if (existing?.authorizationState === 'draining' || existing?.authorizationState === 'revoked') continue;
      // An enrollment owns the address, paths and capabilities. Probes update observations only.
      const record = existing?.authorizationState === 'enrolled_authorized'
        ? structuredClone(existing)
        : this.buildValidatedEngineRecord(candidate, 'discovered_untrusted');
      const probeUrl = `${record.baseUrl}${record.probePath}`;
      const t0 = this.nowMs();
      try {
        const destination = await validateLocalEngineDestinationUrl(probeUrl, this.resolveHostIps);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.probeTimeoutMs);
        try {
          // Strict read-only probe: zero prompts, zero Authorization/Cookie headers, no redirects.
          const resp = await fetch(destination, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            redirect: 'manual',
            signal: controller.signal,
          });
          const latencyMs = Math.max(0, this.nowMs() - t0);
          if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
            await resp.body?.cancel().catch(() => undefined);
            record.health = 'offline';
            record.lastLatencyMs = latencyMs;
            record.lastCheckedAt = new Date(this.nowMs()).toISOString();
            record.lastError = `UPSTREAM_REDIRECT_FORBIDDEN (HTTP ${resp.status})`;
          } else if (resp.ok) {
            const parsed: unknown = JSON.parse(await readEngineBody(resp, 1024 * 1024));
            const models = parseModelsFromProbeBody(record.family, parsed);
            const pinned = this.enrolledModels.get(record.id);
            record.models = pinned?.length ? models.filter(m => pinned.includes(m)) : models;
            record.health = record.models.length ? 'healthy' : 'degraded';
            record.lastLatencyMs = latencyMs;
            record.lastCheckedAt = new Date(this.nowMs()).toISOString();
            record.lastError = null;
          } else {
            await resp.body?.cancel().catch(() => undefined);
            record.health = 'degraded';
            record.lastLatencyMs = latencyMs;
            record.lastCheckedAt = new Date(this.nowMs()).toISOString();
            record.lastError = `HTTP ${resp.status}`;
          }
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        record.health = 'offline';
        record.lastLatencyMs = Math.max(0, this.nowMs() - t0);
        record.lastCheckedAt = new Date(this.nowMs()).toISOString();
        record.lastError = err instanceof Error ? err.message : String(err);
      }

      // A concurrent operator decision takes precedence over any in-flight probe.
      if (this.engines.get(record.id) !== existing || (existing && existing.authorizationState !== record.authorizationState)) continue;
      if (existing) {
        Object.assign(existing, {
          health: record.health, models: record.models, lastLatencyMs: record.lastLatencyMs,
          lastCheckedAt: record.lastCheckedAt, lastError: record.lastError,
        });
      } else this.engines.set(record.id, record);
      results.push({
        ...record,
        models: [...record.models],
        capabilities: {
          ...record.capabilities,
          unsupportedFields: [...record.capabilities.unsupportedFields],
        },
      });
    }
    this.persistTelemetrySnapshotSafe();
    return results;
  }

  public getTelemetrySnapshot(): LocalCompositorTelemetrySnapshot {
    const engines = this.listEngines().map((e) => ({
      id: e.id,
      family: e.family,
      baseUrl: e.baseUrl,
      authorizationState: e.authorizationState,
      health: e.health,
      models: e.models,
      capabilities: e.capabilities,
      prefixKvAdapterStatus: e.prefixKvAdapterStatus,
      requestsServed: e.requestsServed,
      failures: e.failures,
      lastTurn: structuredClone(this.lastTurns.get(this.engines.get(e.id)!) ?? null),
      lastLatencyMs: e.lastLatencyMs,
      lastError: e.lastError,
    }));

    const unsupportedAdapters = engines
      .filter((e) => e.prefixKvAdapterStatus === 'unsupported')
      .map((e) => ({
        adapterId: `prefix-kv-${e.family}`,
        engineFamily: e.family,
        status: 'unsupported' as const,
        reason: `${e.family} does not expose a native Prefix/KV-Continuity slot API; falls back cleanly to exact ordered prompt execution.`,
      }));

    return {
      schemaVersion: LOCAL_COMPOSITOR_SCHEMA_VERSION,
      observedAt: new Date(this.nowMs()).toISOString(),
      bindHost: this.bindHost,
      bindPort: this.bindPort,
      loopbackOnly: this.isLoopbackOnly(),
      lanExposureEnabled: this.isLanExposureEnabled(),
      noUniversalChipClaim: true,
      sharedMemoryCountedOnce: true,
      measuredTuples: [],
      counters: { ...this.counters },
      engines,
      unsupportedAdapters,
      untestedDevices: DEFAULT_UNTESTED_DEVICES.map((d) => ({ ...d })),
    };
  }

  private persistTelemetrySnapshotSafe(): void {
    if (!this.stateDir) return;
    try {
      const target = validatePrivateCompositorPath(
        join(this.stateDir, 'compositor-state.json'),
        this.forbiddenCheckoutDirs,
      );
      writeFileSync(target, JSON.stringify(this.getTelemetrySnapshot(), null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch {
      // Non-fatal telemetry snapshot persistence; runtime security gates remain intact.
    }
  }

  private validateHostAndOrigin(req: IncomingMessage): void {
    const rawHost = String(req.headers.host ?? '').trim().toLowerCase();
    if (!rawHost) {
      throw new LocalCompositorError('HOST_HEADER_FORBIDDEN', 403, 'Missing Host header.');
    }
    if (!/^(?:\[[a-f0-9:]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/.test(rawHost)) {
      throw new LocalCompositorError('HOST_HEADER_FORBIDDEN', 403, 'Invalid Host header.');
    }
    const hostWithoutPort = rawHost.startsWith('[')
      ? rawHost.slice(0, rawHost.indexOf(']') + 1)
      : rawHost.split(':')[0]!;
    if (this.isLoopbackOnly()) {
      if (!isLoopbackHostLiteral(hostWithoutPort)) {
        throw new LocalCompositorError(
          'HOST_HEADER_FORBIDDEN',
          403,
          `Disallowed Host header '${rawHost}' for loopback-only gateway.`,
        );
      }
    } else if (hostWithoutPort !== this.bindHost.toLowerCase() && !isLoopbackHostLiteral(hostWithoutPort)) {
      throw new LocalCompositorError(
        'HOST_HEADER_FORBIDDEN',
        403,
        `Host header '${rawHost}' does not match configured bind host.`,
      );
    }

    const originHeader = req.headers.origin;
    if (originHeader) {
      const origin = String(Array.isArray(originHeader) ? originHeader[0] : originHeader)
        .trim()
        .toLowerCase();
      let allowed = false;
      if (this.allowedOrigins.size > 0) {
        allowed = this.allowedOrigins.has(origin);
      } else {
        try {
          const parsedOrigin = new URL(origin);
          allowed =
            (parsedOrigin.protocol === 'http:' || parsedOrigin.protocol === 'https:') &&
            isLoopbackHostLiteral(parsedOrigin.hostname) && parsedOrigin.origin === origin;
        } catch {
          allowed = false;
        }
      }
      if (!allowed) {
        throw new LocalCompositorError(
          'ORIGIN_FORBIDDEN',
          403,
          `Origin '${origin}' is not permitted by local compositor policy.`,
        );
      }
    }
  }

  private authenticateClient(req: IncomingMessage, requiredScope: LocalClientScope): StoredClientVerifier {
    const authHeader = req.headers.authorization;
    const altHeader = req.headers['x-agent-os-local-token'];
    let rawToken = '';
    if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
      rawToken = authHeader.slice(7).trim();
    } else if (typeof altHeader === 'string' && altHeader.trim()) {
      rawToken = altHeader.trim();
    }
    if (!rawToken) {
      this.counters.rejectedAuthOrScope += 1;
      throw new LocalCompositorError(
        'LOCAL_CLIENT_AUTH_REQUIRED',
        401,
        'Client authentication token is required even on loopback.',
      );
    }
    const candidateHash = Buffer.from(sha256Hex(rawToken), 'hex');
    let matched: StoredClientVerifier | null = null;
    for (const client of this.clients.values()) {
      if (
        client.tokenHashBuf.length === candidateHash.length &&
        timingSafeEqual(client.tokenHashBuf, candidateHash)
      ) {
        matched = client;
      }
    }
    if (!matched || matched.revoked) {
      this.counters.rejectedAuthOrScope += 1;
      throw new LocalCompositorError('LOCAL_CLIENT_AUTH_INVALID', 401, 'Invalid or revoked client token.');
    }
    if (this.isLanExposureEnabled() && (!matched.lanAllowed || matched.localOnly)) {
      this.counters.rejectedAuthOrScope += 1;
      throw new LocalCompositorError(
        'CLIENT_LAN_ACCESS_FORBIDDEN',
        403,
        'Client is not enrolled for LAN access.',
      );
    }
    if (!matched.scopes.has(requiredScope) && !matched.scopes.has('local:admin')) {
      this.counters.rejectedAuthOrScope += 1;
      throw new LocalCompositorError(
        'CLIENT_SCOPE_FORBIDDEN',
        403,
        `Client '${matched.clientId}' lacks required scope '${requiredScope}'.`,
      );
    }
    return matched;
  }

  private enforceRateLimit(client: StoredClientVerifier): void {
    const now = this.nowMs();
    const cutoff = now - 60_000;
    const prev = this.rateBuckets.get(client.clientId) ?? [];
    const fresh = prev.filter((ts) => ts > cutoff);
    if (fresh.length >= client.rateLimitPerMin) {
      this.rateBuckets.set(client.clientId, fresh);
      throw new LocalCompositorError(
        'RATE_LIMIT_EXCEEDED',
        429,
        `Client '${client.clientId}' exceeded ${client.rateLimitPerMin} requests/min.`,
        { retryAfterSec: 60 },
      );
    }
    fresh.push(now);
    this.rateBuckets.set(client.clientId, fresh);
  }

  private async readBoundedJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > this.maxBodyBytes) {
        throw new LocalCompositorError(
          'PAYLOAD_TOO_LARGE',
          413,
          `Request body exceeds limit of ${this.maxBodyBytes} bytes.`,
        );
      }
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > this.maxBodyBytes) {
        throw new LocalCompositorError(
          'PAYLOAD_TOO_LARGE',
          413,
          `Request body exceeds limit of ${this.maxBodyBytes} bytes.`,
        );
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) {
      throw new LocalCompositorError('INVALID_JSON_BODY', 400, 'Request body must be a JSON object.');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new LocalCompositorError('INVALID_JSON_BODY', 400, 'Malformed JSON request body.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new LocalCompositorError('INVALID_JSON_BODY', 400, 'Request body must be a JSON object.');
    }
    return parsed as Record<string, unknown>;
  }

  private checkCapabilitySupport(
    engine: LocalEngineRecord,
    body: Record<string, unknown>,
  ): { ok: true } | { ok: false; reason: string; field: string } {
    const caps = engine.capabilities;
    if (body.model !== undefined && !caps.modelIdentity) {
      return { ok: false, field: 'model', reason: 'Model selection is unsupported.' };
    }
    if (body.stream_options && (body.stream_options as Record<string, unknown>).include_usage && !caps.usageReporting) {
      return { ok: false, field: 'stream_options', reason: 'Streaming usage is unsupported.' };
    }
    if (body.stream === true && !caps.streaming) {
      return { ok: false, field: 'stream', reason: `Engine '${engine.id}' does not support streaming.` };
    }
    if ((body.tools !== undefined || body.tool_choice !== undefined) && !caps.toolCalls) {
      return { ok: false, field: 'tools', reason: `Engine '${engine.id}' does not support tool calls.` };
    }
    const hasStructured =
      body.response_format !== undefined ||
      (body.text && typeof body.text === 'object' && (body.text as Record<string, unknown>).format !== undefined);
    if (hasStructured && !caps.structuredOutput) {
      return {
        ok: false,
        field: 'response_format',
        reason: `Engine '${engine.id}' does not support structured output.`,
      };
    }
    for (const unsupported of caps.unsupportedFields) {
      if (Object.prototype.hasOwnProperty.call(body, unsupported) && body[unsupported] !== undefined) {
        return {
          ok: false,
          field: unsupported,
          reason: `Engine '${engine.id}' explicitly marks field '${unsupported}' as unsupported.`,
        };
      }
    }
    return { ok: true };
  }

  private selectCandidateEngines(requestedModel?: string, requestedEngineId?: string): LocalEngineRecord[] {
    const authorized = [...this.engines.values()].filter(
      (e) =>
        e.authorizationState === 'enrolled_authorized' &&
        (e.health === 'healthy' || e.health === 'unprobed'),
    );
    if (requestedEngineId) {
      return authorized.filter(e => e.id === requestedEngineId &&
        (!requestedModel || !e.models.length || e.models.includes(requestedModel)));
    }
    if (!requestedModel) return authorized;
    const exactModelMatches = authorized.filter((e) => e.models.includes(requestedModel));
    if (exactModelMatches.length > 0) return exactModelMatches;
    // Allow matching engines whose model list hasn't been probed yet only if none explicitly list it
    return authorized.filter((e) => e.models.length === 0);
  }

  private async handleInferenceRequest(
    req: IncomingMessage,
    res: ServerResponse,
    client: StoredClientVerifier,
    endpointKind: 'chat' | 'responses',
  ): Promise<void> {
    this.counters.requestsTotal += 1;
    const body = await this.readBoundedJsonBody(req);

    // Separate local vs metered provider permissions strictly.
    const requestedTier = String(
      req.headers['x-agent-os-provider-tier'] ?? body.provider_tier ?? 'local',
    )
      .trim()
      .toLowerCase();
    if (requestedTier !== 'local' || (body.provider_tier !== undefined && body.provider_tier !== 'local')) {
      this.counters.rejectedAuthOrScope += 1;
      throw new LocalCompositorError(
        'LOCAL_METERED_SCOPE_SEPARATION',
        403,
        'Metered/cloud provider dispatch is strictly separated from local inference gateway permissions.',
      );
    }

    const projectPolicyHeader = String(
      req.headers['x-agent-os-project-policy'] ?? body.project_policy ?? (client.localOnly ? 'local_only' : 'standard'),
    )
      .trim()
      .toLowerCase();
    const isLocalOnly = projectPolicyHeader === 'local_only' || body.project_policy === 'local_only' || client.localOnly;
    if (isLocalOnly && this.isLanExposureEnabled()) {
      this.counters.rejectedAuthOrScope += 1;
      throw new LocalCompositorError(
        'LOCAL_ONLY_LAN_FORBIDDEN',
        403,
        'local_only projects cannot route over LAN-exposed gateways.',
      );
    }

    const requestedModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
    const requestedEngineId =
      typeof req.headers['x-agent-os-engine-id'] === 'string' && req.headers['x-agent-os-engine-id'].trim()
        ? req.headers['x-agent-os-engine-id'].trim()
        : undefined;

    if (!requestedModel || body.model !== requestedModel || (body.stream !== undefined && typeof body.stream !== 'boolean')) {
      throw new LocalCompositorError('INVALID_REQUEST', 400, 'A model name and optional boolean stream flag are required.');
    }
    const pair = this.tieredPair?.targetModel === requestedModel && !requestedEngineId ? this.tieredPair : undefined;
    const candidates = this.selectCandidateEngines(requestedModel, requestedEngineId ?? pair?.targetEngineId);
    if (candidates.length === 0) {
      if (isLocalOnly) this.counters.rejectedLocalOnlyOutages += 1;
      throw new LocalCompositorError(
        'LOCAL_ENGINE_UNAVAILABLE',
        503,
        isLocalOnly
          ? 'No enrolled healthy local engine is available for local_only project (zero silent cloud failover).'
          : 'No enrolled healthy local engine is available.',
        { localOnly: isLocalOnly, requestedModel: requestedModel ?? null },
      );
    }

    // Check pinned capability matrix across candidates before dispatching.
    const capable: LocalEngineRecord[] = [];
    let lastCapFailure: { reason: string; field: string } | null = null;
    for (const candidate of candidates) {
      const capCheck = this.checkCapabilitySupport(candidate, body);
      if (capCheck.ok) {
        capable.push(candidate);
      } else {
        lastCapFailure = { reason: capCheck.reason, field: capCheck.field };
      }
    }
    if (capable.length === 0 && lastCapFailure) {
      this.counters.rejectedUnsupportedCapabilities += 1;
      throw new LocalCompositorError(
        'UNSUPPORTED_ENGINE_CAPABILITY',
        422,
        lastCapFailure.reason,
        { field: lastCapFailure.field },
      );
    }

    // Strip Agent OS internal metadata fields before forwarding clean OpenAI-compatible payload.
    const forwardBody: Record<string, unknown> = { ...body };
    delete forwardBody.project_policy;
    delete forwardBody.provider_tier;
    const wantsStream = forwardBody.stream === true;
    const serializedBody = JSON.stringify(forwardBody);

    let lastPreStreamError: LocalCompositorError | null = null;
    for (let i = 0; i < capable.length; i += 1) {
      const engine = capable[i]!;
      const upstreamPath = endpointKind === 'chat' ? engine.chatPath : engine.responsesPath;
      const upstreamUrl = `${engine.baseUrl}${upstreamPath}`;

      // Validate actual destination on EVERY connection (SSRF / DNS-rebinding defense).
      const destination = await validateLocalEngineDestinationUrl(upstreamUrl, this.resolveHostIps);
      if (res.destroyed) return;
      if (client.revoked || this.clients.get(client.clientId) !== client) {
        throw new LocalCompositorError('LOCAL_CLIENT_AUTH_INVALID', 401, 'Client no longer enrolled.');
      }
      if (this.engines.get(engine.id) !== engine || engine.authorizationState !== 'enrolled_authorized') continue;

      const upstreamAbort = new AbortController();
      let clientCancelled = false;
      let timedOut = false;
      const onClientClose = () => {
        if (!res.writableEnded) {
          clientCancelled = true;
          upstreamAbort.abort();
        }
      };
      res.once('close', onClientClose);
      const timeoutHandle = setTimeout(() => {
        timedOut = true;
        upstreamAbort.abort();
      }, this.requestTimeoutMs);

      let streamStarted = false;
      const t0 = this.nowMs();
      try {
        // A bounded private draft is optional. Streaming, tools, Responses and large turns go straight to target.
        let draftGenerationMs: number | null = null;
        let draftMessage: unknown;
        if (pair && endpointKind === 'chat' && !wantsStream && !body.tools && !body.tool_choice &&
            !body.functions && !body.function_call && serializedBody.length <= 4096) {
          const draft = this.selectCandidateEngines(pair.draftModel, pair.draftEngineId)[0];
          if (draft && this.checkCapabilitySupport(draft, body).ok) {
            const started = performance.now();
            try {
              const url = await validateLocalEngineDestinationUrl(draft.baseUrl + draft.chatPath, this.resolveHostIps);
              if (draft.authorizationState === 'enrolled_authorized' && this.engines.get(draft.id) === draft &&
                  !client.revoked && this.clients.get(client.clientId) === client) {
                const response = await fetch(url, {
                  method: 'POST', redirect: 'error',
                  headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                  body: JSON.stringify({ ...forwardBody, model: pair.draftModel }),
                  signal: AbortSignal.any([upstreamAbort.signal, AbortSignal.timeout(Math.floor(this.requestTimeoutMs / 3))]),
                });
                if (response.ok) {
                  const data = JSON.parse(await readEngineBody(response, 1024 * 1024));
                  if (data.model === pair.draftModel && data.choices?.length === 1) {
                    draftMessage = data.choices[0].message;
                  }
                } else await response.body?.cancel();
              }
            } catch { /* A draft is never required for the trusted target. */ }
            draftGenerationMs = performance.now() - started;
          }
        }
        if (engine.authorizationState !== 'enrolled_authorized' || this.engines.get(engine.id) !== engine ||
            client.revoked || this.clients.get(client.clientId) !== client) {
          throw new LocalCompositorError('LOCAL_ENGINE_UNAVAILABLE', 503, 'Local enrollment changed before dispatch.');
        }
        // NEVER forward front-door Authorization / Cookie / local token headers to upstream engines.
        const upstreamResp = await fetch(destination, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: wantsStream ? 'text/event-stream' : 'application/json',
          },
          body: serializedBody,
          redirect: 'manual',
          signal: upstreamAbort.signal,
        });

        if (upstreamResp.type === 'opaqueredirect' || (upstreamResp.status >= 300 && upstreamResp.status < 400)) {
          await upstreamResp.body?.cancel().catch(() => undefined);
          engine.health = 'degraded';
          engine.failures += 1;
          engine.lastError = `UPSTREAM_REDIRECT_FORBIDDEN (HTTP ${upstreamResp.status})`;
          throw new LocalCompositorError(
            'UPSTREAM_REDIRECT_FORBIDDEN',
            502,
            `Upstream engine '${engine.id}' attempted an HTTP redirect (${upstreamResp.status}), which is forbidden.`,
          );
        }

        if (upstreamResp.status >= 500) {
          await upstreamResp.body?.cancel().catch(() => undefined);
          engine.health = 'degraded';
          engine.failures += 1;
          engine.lastError = `HTTP ${upstreamResp.status}`;
          lastPreStreamError = new LocalCompositorError(
            'LOCAL_ENGINE_UNAVAILABLE',
            503,
            `Upstream engine '${engine.id}' returned HTTP ${upstreamResp.status}.`,
          );
          // Only explicit overload refusal on a pure chat turn permits transparent failover.
          if (upstreamResp.status === 503 && endpointKind === 'chat' &&
              !body.tools && !body.tool_choice && !body.functions && i + 1 < capable.length) {
            this.counters.failoversBeforeStream += 1;
            continue;
          }
          throw lastPreStreamError;
        }

        if (!upstreamResp.ok) {
          const errorBody = await readEngineBody(upstreamResp, 1024 * 1024);
          engine.failures += 1;
          engine.lastError = `HTTP ${upstreamResp.status}`;
          res.writeHead(upstreamResp.status, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' });
          res.end(errorBody);
          return;
        }
        if (wantsStream) {
          res.statusCode = upstreamResp.status;
          res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
          res.setHeader('Cache-Control', 'private, no-store');
          res.setHeader('X-Agent-OS-Engine-Id', engine.id);
          res.setHeader('X-Agent-OS-Local-Only', isLocalOnly ? 'true' : 'false');
          res.flushHeaders?.();
          streamStarted = true;

          const reader = upstreamResp.body?.getReader();
          if (!reader) {
            throw new Error('Upstream stream body missing.');
          }
          const decoder = new TextDecoder();
          let sawDone = false;
          let pending = '';
          const inspectLines = (chunk: string) => {
            const lines = (pending + chunk).split(/\r?\n/);
            pending = lines.pop() ?? '';
            if (pending.length > 1024 * 1024) throw new Error('Oversized SSE line');
            for (const line of lines) {
              if (!line.startsWith('data:')) continue;
              const data = line.slice(5).trim();
              if (data === '[DONE]') sawDone = true;
              else if (endpointKind === 'responses') {
                try {
                  if (JSON.parse(data)?.type === 'response.completed') sawDone = true;
                } catch { /* Non-terminal SSE data. */ }
              }
            }
          };
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                inspectLines(decoder.decode(value, { stream: true }));
                res.write(value);
              }
            }
            inspectLines(decoder.decode() + '\n');
            if (!sawDone && !clientCancelled && !timedOut) {
              engine.health = 'degraded';
              engine.failures += 1;
              engine.lastError = 'UPSTREAM_STREAM_INTERRUPTED';
              this.counters.midStreamInterruptionsNoRetry += 1;
              const errPayload = JSON.stringify({
                error: {
                  code: 'UPSTREAM_STREAM_INTERRUPTED',
                  message: `Upstream engine '${engine.id}' closed stream unexpectedly; partial work was NOT silently retried.`,
                  retryPerformed: false,
                  engineId: engine.id,
                },
              });
              res.write(`\nevent: error\ndata: ${errPayload}\n\n`);
              res.end();
              return;
            }
          } catch (streamErr) {
            if (clientCancelled) {
              this.counters.cancelledRequests += 1;
              if (!res.writableEnded) res.end();
              return;
            }
            engine.health = 'degraded';
            engine.failures += 1;
            engine.lastError = timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_STREAM_INTERRUPTED';
            this.counters.midStreamInterruptionsNoRetry += 1;
            const errPayload = JSON.stringify({
              error: {
                code: timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_STREAM_INTERRUPTED',
                message: `Stream from '${engine.id}' interrupted (${streamErr instanceof Error ? streamErr.message : String(streamErr)}); partial work was NOT silently retried.`,
                retryPerformed: false,
                engineId: engine.id,
              },
            });
            if (!res.writableEnded) {
              res.write(`\nevent: error\ndata: ${errPayload}\n\n`);
              res.end();
            }
            return;
          } finally {
            reader.releaseLock();
          }

          engine.lastLatencyMs = Math.max(0, this.nowMs() - t0);
          if (engine.health === 'unprobed') engine.health = 'healthy';
          engine.requestsServed += 1;
          engine.lastError = null;
          this.counters.requestsSucceeded += 1;
          if (!res.writableEnded) res.end();
          return;
        }

        // Non-streaming JSON response
        const respText = await readEngineBody(upstreamResp);
        const completion = JSON.parse(respText);
        if (!completion || typeof completion !== 'object' || completion.error ||
            (completion.model && completion.model !== requestedModel)) {
          throw new Error('Invalid completion or model mismatch');
        }
        // Always release the authoritative target envelope, including its identity, tool calls and accounting.
        const route = draftGenerationMs === null ? 'direct' : !draftMessage ? 'draft_unavailable'
          : completion.choices?.length === 1 && isDeepStrictEqual(draftMessage, completion.choices[0].message)
            ? 'verified' : 'rollback';
        const elapsed = Math.max(0, this.nowMs() - t0);
        const tokens = completion.usage?.completion_tokens ?? completion.usage?.output_tokens;
        this.lastTurns.set(engine, {
          route, draftGenerationMs, firstVerifiedTokenMs: elapsed, sampledRssBytes: process.memoryUsage().rss,
          tokensPerSec: elapsed && Number.isSafeInteger(tokens) && tokens >= 0 ? tokens * 1000 / elapsed : null,
        });
        res.setHeader('X-Agent-OS-Local-Route', route);
        if (engine.health === 'unprobed') engine.health = 'healthy';
        engine.lastLatencyMs = elapsed;
        engine.requestsServed += 1;
        engine.lastError = null;
        this.counters.requestsSucceeded += 1;

        res.statusCode = upstreamResp.status;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Agent-OS-Engine-Id', engine.id);
        res.setHeader('X-Agent-OS-Local-Only', isLocalOnly ? 'true' : 'false');
        res.end(respText);
        return;
      } catch (err) {
        if (err instanceof LocalCompositorError) {
          throw err;
        }
        if (clientCancelled) {
          this.counters.cancelledRequests += 1;
          if (!res.writableEnded) {
            res.statusCode = 499;
            res.end();
          }
          return;
        }
        if (timedOut) {
          // NEVER silently retry an ambiguous timed-out request.
          this.counters.timeoutsNoRetry += 1;
          engine.failures += 1;
          engine.lastError = 'UPSTREAM_TIMEOUT';
          throw new LocalCompositorError(
            'UPSTREAM_TIMEOUT',
            504,
            `Upstream engine '${engine.id}' timed out after ${this.requestTimeoutMs}ms; request was NOT silently retried.`,
            { retryPerformed: false, engineId: engine.id },
          );
        }
        if (streamStarted) {
          this.counters.midStreamInterruptionsNoRetry += 1;
          engine.health = 'degraded';
          engine.failures += 1;
          engine.lastError = 'UPSTREAM_STREAM_INTERRUPTED';
          if (!res.writableEnded) res.end();
          return;
        }
        // A reset can occur after the engine processed the request, even before response headers.
        const refused = (err as { cause?: { code?: string } })?.cause?.code === 'ECONNREFUSED';
        engine.health = 'offline';
        engine.failures += 1;
        engine.lastError = err instanceof Error ? err.message : String(err);
        lastPreStreamError = new LocalCompositorError(
          'LOCAL_ENGINE_UNAVAILABLE',
          503,
          `Upstream engine '${engine.id}' unavailable.`,
          { retryPerformed: false, engineId: engine.id },
        );
        if (refused && i + 1 < capable.length) {
          this.counters.failoversBeforeStream += 1;
          continue;
        }
        throw lastPreStreamError;
      } finally {
        clearTimeout(timeoutHandle);
        res.off('close', onClientClose);
      }
    }

    if (isLocalOnly) this.counters.rejectedLocalOnlyOutages += 1;
    throw (
      lastPreStreamError ??
      new LocalCompositorError('LOCAL_ENGINE_UNAVAILABLE', 503, 'All enrolled local engines are unavailable.')
    );
  }

  private sendJson(res: ServerResponse, status: number, payload: unknown): void {
    if (res.writableEnded) return;
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(JSON.stringify(payload));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      this.validateHostAndOrigin(req);
      const method = (req.method ?? 'GET').toUpperCase();
      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = parsedUrl.pathname;

      if (pathname === '/health' && method === 'GET') {
        // Minimal liveness only — zero engine URLs, models, or secrets without authentication.
        this.sendJson(res, 200, {
          ok: true,
          schemaVersion: LOCAL_COMPOSITOR_SCHEMA_VERSION,
          status: 'ready',
          loopbackOnly: this.isLoopbackOnly(),
        });
        return;
      }

      if (pathname === '/v1/models' && method === 'GET') {
        const client = this.authenticateClient(req, 'local:models');
        this.enforceRateLimit(client);
        const data: Array<{
          id: string;
          object: 'model';
          owned_by: string;
          engine_id: string;
          engine_family: LocalEngineFamily;
          capabilities: EngineCapabilityMatrix;
          prefix_kv_adapter: PrefixKvAdapterStatus;
        }> = [];
        for (const engine of this.engines.values()) {
          if (engine.authorizationState !== 'enrolled_authorized') continue;
          if (engine.health !== 'healthy' && engine.health !== 'unprobed') continue;
          for (const modelId of engine.models) {
            data.push({
              id: modelId,
              object: 'model',
              owned_by: `local:${engine.family}`,
              engine_id: engine.id,
              engine_family: engine.family,
              capabilities: {
                ...engine.capabilities,
                unsupportedFields: [...engine.capabilities.unsupportedFields],
              },
              prefix_kv_adapter: engine.prefixKvAdapterStatus,
            });
          }
        }
        this.sendJson(res, 200, { object: 'list', data });
        return;
      }

      if (method === 'POST' && pathname.startsWith('/admin/') && this.isLoopbackOnly()) {
        const client = this.authenticateClient(req, 'local:admin');
        this.enforceRateLimit(client);
        const body = await this.readBoundedJsonBody(req);
        if (pathname === '/admin/discover') await this.discoverAllowlistedEngines();
        else if (pathname === '/admin/enroll') {
          const [engine] = parseEnrolledEnginesEnv(JSON.stringify([body]));
          await this.enrollEngine(engine!);
        } else if (pathname !== '/admin/drain' || !this.drainEngine(String(body.engineId))) {
          throw new LocalCompositorError('ENGINE_NOT_FOUND', 404, 'Unknown engine or operation.');
        }
        this.sendJson(res, 200, { ok: true, telemetry: this.getTelemetrySnapshot() });
        return;
      }

      if (pathname === '/telemetry' && method === 'GET') {
        const client = this.authenticateClient(req, 'local:telemetry');
        this.enforceRateLimit(client);
        this.sendJson(res, 200, { ok: true, telemetry: this.getTelemetrySnapshot() });
        return;
      }

      if (pathname === '/v1/chat/completions' && method === 'POST') {
        const client = this.authenticateClient(req, 'local:infer');
        this.enforceRateLimit(client);
        await this.handleInferenceRequest(req, res, client, 'chat');
        return;
      }

      if (pathname === '/v1/responses' && method === 'POST') {
        const client = this.authenticateClient(req, 'local:infer');
        this.enforceRateLimit(client);
        await this.handleInferenceRequest(req, res, client, 'responses');
        return;
      }

      this.sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Unknown route ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof LocalCompositorError) {
        if (err.status === 429 && err.details?.retryAfterSec) {
          res.setHeader('Retry-After', String(err.details.retryAfterSec));
        }
        this.sendJson(res, err.status, {
          ok: false,
          code: err.code,
          error: err.message,
          ...(err.details ? { details: err.details } : {}),
        });
        return;
      }
      this.sendJson(res, 500, {
        ok: false,
        code: 'LOCAL_COMPOSITOR_INTERNAL_ERROR',
        error: 'Local inference compositor request failed.',
      });
    }
  }

  public async start(): Promise<{ host: string; port: number; protocol: 'http' | 'https'; url: string }> {
    if (this.listening) return this.getBindAddress();
    const bindCfg = this.validateBindConfiguration();

    const listener = (req: IncomingMessage, res: ServerResponse) => {
      void this.handleRequest(req, res);
    };

    const srv =
      bindCfg.protocol === 'https'
        ? createHttpsServer({ cert: bindCfg.tlsCertPem, key: bindCfg.tlsKeyPem }, listener)
        : createHttpServer(listener);

    await new Promise<void>((resolveStart, rejectStart) => {
      srv.once('error', rejectStart);
      srv.listen(this.bindPort, this.bindHost, () => {
        srv.off('error', rejectStart);
        resolveStart();
      });
    });

    const addr = srv.address();
    if (addr && typeof addr === 'object') {
      this.bindPort = addr.port;
    }
    this.server = srv;
    this.listening = true;
    this.persistTelemetrySnapshotSafe();
    return this.getBindAddress();
  }

  public async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.listening = false;
    await new Promise<void>((resolveStop) => {
      srv.close(() => resolveStop());
      srv.closeAllConnections?.();
    });
  }
}

export function generateEphemeralCompositorToken(): string {
  return `aos_local_${randomBytes(24).toString('base64url')}`;
}
