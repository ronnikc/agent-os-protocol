// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Agent OS WAG Workload Identity Provider (Issuer) & Keyless MCP `ext-auth` Client
 * (`@agent-os-protocol/governance-bridge` — Phase 23 / AO-23B).
 *
 * Enables Agent OS Protocol agents to authenticate keyless to external WAG-enabled MCP
 * servers (Datadog, PostHog, Okta-protected internal APIs, or another Agent OS Governance
 * Bridge) with zero static long-lived API keys:
 *
 *   1. `AgentOsWagIssuerService` publishes `/.well-known/oauth-authorization-server` and
 *      `/.well-known/jwks.json` (public keys only, supporting online `rotateKey()` rotation)
 *      and mints short-lived (`<= 120s`) `oauth-wag+jwt` assertions bound to stable `agentDid`
 *      and optional `delegation_digest` / `receipt_digest` claims.
 *   2. `discoverRemoteWagServer()` validates remote Authorization Server RFC 8414 metadata
 *      through SSRF guards and checks `urn:ietf:params:oauth:grant-profile:wag`.
 *   3. `WagKeylessMcpClient` automatically performs RFC 7523 `jwt-bearer` token exchange
 *      with `resource=<canonical-mcp-uri>`, caches audience-restricted access tokens until
 *      `exp - 30s`, and invokes JSON-RPC 2.0 MCP tools over HTTP keyless.
 */

import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  WAG_ERROR_CODES,
  WAG_GRANT_PROFILE,
  WAG_GRANT_TYPE,
  buildWagAuthorizationServerMetadata,
  exportPublicKeyToWagJwk,
  mintWorkloadAuthorizationGrant,
  validateWagEndpointUrl,
  type DecisionReceipt,
  type WagAuthorizationServerMetadata,
  type WagJwksDocument,
  type WagSigningAlgorithm,
} from '@agent-os-protocol/protocol-core';
import type { McpJsonRpcRequest, McpJsonRpcResponse } from './mcp-proxy.js';

interface ManagedIssuerKey {
  kid: string;
  alg: WagSigningAlgorithm;
  privateKey: KeyObject;
  publicKey: KeyObject;
  createdAt: string;
}

export interface AgentOsWagIssuerConfig {
  /** Canonical issuer identifier (e.g. `https://agents.acme.example`). */
  issuer: string;
  /** Default algorithm for generated keys (`EdDSA` default or `ES256`). */
  algorithm?: WagSigningAlgorithm;
  /** Optional initial signing keypair (auto-generates ephemeral keypair if omitted). */
  initialKey?: { privateKey: KeyObject; publicKey: KeyObject; kid: string; alg?: WagSigningAlgorithm };
  /** Default assertion TTL in seconds (default `120`, max `300`). */
  defaultTtlSeconds?: number;
}

/**
 * Workload Identity Provider for Agent OS agents: serves public JWKS and mints short-lived
 * `oauth-wag+jwt` assertions bound to stable `agentDid` identities.
 */
export class AgentOsWagIssuerService {
  readonly issuer: string;
  readonly defaultTtlSeconds: number;
  private readonly defaultAlg: WagSigningAlgorithm;
  private readonly keys: ManagedIssuerKey[] = [];
  private activeKeyIndex = 0;
  private keyCounter = 0;
  private httpServer: Server | null = null;

  constructor(config: AgentOsWagIssuerConfig) {
    this.issuer = config.issuer.trim().replace(/\/+$/, '');
    this.defaultAlg = config.algorithm ?? 'EdDSA';
    this.defaultTtlSeconds = Math.max(10, Math.min(300, Math.floor(config.defaultTtlSeconds ?? 120)));

    if (config.initialKey) {
      const alg =
        config.initialKey.alg ??
        (config.initialKey.privateKey.asymmetricKeyType === 'ec' ? 'ES256' : 'EdDSA');
      this.keys.push({
        kid: config.initialKey.kid,
        alg,
        privateKey: config.initialKey.privateKey,
        publicKey: config.initialKey.publicKey,
        createdAt: new Date().toISOString(),
      });
      this.activeKeyIndex = 0;
    } else {
      this.rotateKey();
    }
  }

  /**
   * Generates and activates a fresh signing key while retaining previous public keys in JWKS
   * for seamless in-flight assertion verification.
   */
  rotateKey(alg: WagSigningAlgorithm = this.defaultAlg): { kid: string; alg: WagSigningAlgorithm } {
    this.keyCounter += 1;
    const kid = `agent-os-wag-key-${this.keyCounter}`;
    const pair =
      alg === 'ES256'
        ? generateKeyPairSync('ec', { namedCurve: 'P-256' })
        : generateKeyPairSync('ed25519');
    this.keys.push({
      kid,
      alg,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      createdAt: new Date().toISOString(),
    });
    this.activeKeyIndex = this.keys.length - 1;
    return { kid, alg };
  }

  getActiveKeyInfo(): { kid: string; alg: WagSigningAlgorithm } {
    const active = this.keys[this.activeKeyIndex]!;
    return { kid: active.kid, alg: active.alg };
  }

  getJwks(): WagJwksDocument {
    return {
      keys: this.keys.map((k) => exportPublicKeyToWagJwk(k.publicKey, k.kid)),
    };
  }

  getDiscoveryMetadata(): WagAuthorizationServerMetadata {
    return buildWagAuthorizationServerMetadata({
      issuer: this.issuer,
      tokenEndpoint: `${this.issuer}/oauth/token`,
      jwksUri: `${this.issuer}/.well-known/jwks.json`,
    });
  }

  /**
   * Mints a short-lived `oauth-wag+jwt` assertion for a specific Agent OS workload.
   */
  mintForAgent(input: {
    agentDid: string;
    audience: string;
    tenant?: string;
    scope?: string;
    delegationDigest?: string;
    receiptDigest?: string;
    ttlSeconds?: number;
  }): { assertion: string; kid: string; jti: string; exp: number } {
    const active = this.keys[this.activeKeyIndex]!;
    const minted = mintWorkloadAuthorizationGrant({
      issuer: this.issuer,
      subject: input.agentDid,
      audience: input.audience,
      privateKey: active.privateKey,
      kid: active.kid,
      alg: active.alg,
      tenant: input.tenant,
      scope: input.scope,
      delegationDigest: input.delegationDigest,
      receiptDigest: input.receiptDigest,
      ttlSeconds: input.ttlSeconds ?? this.defaultTtlSeconds,
    });
    return {
      assertion: minted.assertion,
      kid: active.kid,
      jti: minted.claims.jti,
      exp: minted.claims.exp,
    };
  }

  handleHttpRequest(req: IncomingMessage, res: ServerResponse): boolean {
    const urlPath = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && urlPath === '/.well-known/jwks.json') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'public, max-age=60',
      });
      res.end(JSON.stringify(this.getJwks()));
      return true;
    }
    if (req.method === 'GET' && urlPath === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify(this.getDiscoveryMetadata()));
      return true;
    }
    return false;
  }

  async startHttpServer(options: { host?: string; port?: number } = {}): Promise<{
    server: Server;
    port: number;
    baseUrl: string;
  }> {
    const host = options.host ?? '127.0.0.1';
    const port = options.port ?? 0;
    const server = createServer((req, res) => {
      if (this.handleHttpRequest(req, res)) return;
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.httpServer = server;
    const addr = server.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : port;
    return { server, port: boundPort, baseUrl: `http://${host}:${boundPort}` };
  }

  async close(): Promise<void> {
    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
}

export interface RemoteWagDiscoveryResult {
  ok: boolean;
  wagSupported: boolean;
  discoveryUrl: string;
  metadata?: WagAuthorizationServerMetadata;
  jwksKeyCount?: number;
  error?: string;
  code?: string;
}

/**
 * SSRF-guarded RFC 8414 discovery for remote WAG Authorization Servers & MCP `ext-auth` servers.
 */
export async function discoverRemoteWagServer(
  baseUrl: string,
  options: { allowLoopback?: boolean; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<RemoteWagDiscoveryResult> {
  const checked = validateWagEndpointUrl(baseUrl, { allowLoopback: options.allowLoopback });
  if (!checked.ok || !checked.normalizedUrl) {
    return {
      ok: false,
      wagSupported: false,
      discoveryUrl: baseUrl,
      code: WAG_ERROR_CODES.SSRF_BLOCKED,
      error: `Blocked WAG discovery URL: ${checked.error ?? 'invalid URL'}`,
    };
  }
  const origin = new URL(checked.normalizedUrl).origin;
  const discoveryUrl = `${origin}/.well-known/oauth-authorization-server`;
  const fetchFn = options.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(discoveryUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 8_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        wagSupported: false,
        discoveryUrl,
        error: `RFC 8414 discovery returned HTTP ${res.status}`,
      };
    }
    const meta = (await res.json()) as WagAuthorizationServerMetadata;
    const grants = Array.isArray(meta.grant_types_supported) ? meta.grant_types_supported : [];
    const profiles = Array.isArray(meta.authorization_grant_profiles_supported)
      ? meta.authorization_grant_profiles_supported
      : [];
    const wagSupported = grants.includes(WAG_GRANT_TYPE) && profiles.includes(WAG_GRANT_PROFILE);

    let jwksKeyCount: number | undefined;
    if (typeof meta.jwks_uri === 'string') {
      const jwksCheck = validateWagEndpointUrl(meta.jwks_uri, { allowLoopback: options.allowLoopback });
      if (jwksCheck.ok && jwksCheck.normalizedUrl) {
        try {
          const jwksRes = await fetchFn(jwksCheck.normalizedUrl, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
          });
          if (jwksRes.ok) {
            const jwksBody = (await jwksRes.json()) as { keys?: unknown[] };
            if (Array.isArray(jwksBody.keys)) jwksKeyCount = jwksBody.keys.length;
          }
        } catch {
          // Optional JWKS telemetry probe
        }
      }
    }

    return {
      ok: true,
      wagSupported,
      discoveryUrl,
      metadata: meta,
      ...(jwksKeyCount !== undefined ? { jwksKeyCount } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      wagSupported: false,
      discoveryUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

interface CachedAccessToken {
  accessToken: string;
  expiresAtMs: number;
  scope: string;
}

export interface WagKeylessMcpClientConfig {
  issuerService: AgentOsWagIssuerService;
  agentDid: string;
  tenant?: string;
  defaultScope?: string;
  delegationDigest?: string;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Keyless outbound MCP `ext-auth` client using short-lived `oauth-wag+jwt` exchanges and
 * per-(agent, resource) in-memory token caching (zero static API keys persisted to disk/env).
 */
export class WagKeylessMcpClient {
  private readonly issuerService: AgentOsWagIssuerService;
  private readonly agentDid: string;
  private readonly tenant?: string;
  private readonly defaultScope?: string;
  private readonly delegationDigest?: string;
  private readonly allowLoopback: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly tokenCache = new Map<string, CachedAccessToken>();
  private tokenExchanges = 0;

  constructor(config: WagKeylessMcpClientConfig) {
    this.issuerService = config.issuerService;
    this.agentDid = config.agentDid;
    this.tenant = config.tenant;
    this.defaultScope = config.defaultScope;
    this.delegationDigest = config.delegationDigest;
    this.allowLoopback = Boolean(config.allowLoopback);
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.timeoutMs = config.timeoutMs ?? 10_000;
  }

  getStats(): { tokenExchanges: number; cachedResources: number } {
    return {
      tokenExchanges: this.tokenExchanges,
      cachedResources: this.tokenCache.size,
    };
  }

  clearCache(): void {
    this.tokenCache.clear();
  }

  async obtainAccessToken(input: {
    authServerBaseUrl: string;
    resourceUri: string;
    tokenEndpointOverride?: string;
    scope?: string;
    receiptDigest?: string;
    forceRefresh?: boolean;
  }): Promise<{ accessToken: string; scope: string; fromCache: boolean }> {
    const cacheKey = `${this.agentDid}\u0000${input.resourceUri}\u0000${input.scope ?? this.defaultScope ?? ''}`;
    const cached = this.tokenCache.get(cacheKey);
    if (!input.forceRefresh && cached && cached.expiresAtMs - 30_000 > Date.now()) {
      return { accessToken: cached.accessToken, scope: cached.scope, fromCache: true };
    }

    const discovery = await discoverRemoteWagServer(input.authServerBaseUrl, {
      allowLoopback: this.allowLoopback,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    });
    if (!discovery.ok || !discovery.metadata || !discovery.wagSupported) {
      throw new Error(
        `Remote server '${input.authServerBaseUrl}' does not advertise WAG (${WAG_GRANT_PROFILE}): ${discovery.error ?? 'unsupported'}`,
      );
    }

    const tokenEndpoint = input.tokenEndpointOverride ?? discovery.metadata.token_endpoint;
    const tokenUrlCheck = validateWagEndpointUrl(tokenEndpoint, { allowLoopback: this.allowLoopback });
    if (!tokenUrlCheck.ok || !tokenUrlCheck.normalizedUrl) {
      throw new Error(`Blocked WAG token_endpoint '${tokenEndpoint}': ${tokenUrlCheck.error}`);
    }

    const minted = this.issuerService.mintForAgent({
      agentDid: this.agentDid,
      audience: discovery.metadata.issuer,
      tenant: this.tenant,
      scope: input.scope ?? this.defaultScope,
      delegationDigest: this.delegationDigest,
      receiptDigest: input.receiptDigest,
    });

    const form = new URLSearchParams({
      grant_type: WAG_GRANT_TYPE,
      assertion: minted.assertion,
      resource: input.resourceUri,
      ...(input.scope || this.defaultScope ? { scope: input.scope ?? this.defaultScope! } : {}),
    });

    const res = await this.fetchImpl(tokenUrlCheck.normalizedUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const body = (await res.json()) as Record<string, unknown>;
    if (!res.ok || typeof body.access_token !== 'string') {
      throw new Error(
        `WAG token exchange failed (HTTP ${res.status}): ${String(body.error_description ?? body.error ?? 'unknown')}`,
      );
    }

    const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 300;
    const scope = typeof body.scope === 'string' ? body.scope : input.scope ?? this.defaultScope ?? '';
    this.tokenCache.set(cacheKey, {
      accessToken: body.access_token,
      expiresAtMs: Date.now() + expiresIn * 1000,
      scope,
    });
    this.tokenExchanges += 1;

    return { accessToken: body.access_token, scope, fromCache: false };
  }

  async callTool(input: {
    mcpUrl: string;
    authServerBaseUrl?: string;
    resourceUri?: string;
    tokenEndpointOverride?: string;
    toolName: string;
    arguments?: Record<string, unknown>;
    scope?: string;
    decisionReceipt?: DecisionReceipt;
  }): Promise<McpJsonRpcResponse> {
    const mcpCheck = validateWagEndpointUrl(input.mcpUrl, { allowLoopback: this.allowLoopback });
    if (!mcpCheck.ok || !mcpCheck.normalizedUrl) {
      throw new Error(`Blocked MCP endpoint URL '${input.mcpUrl}': ${mcpCheck.error}`);
    }
    const authBase = input.authServerBaseUrl ?? new URL(mcpCheck.normalizedUrl).origin;
    const resourceUri = input.resourceUri ?? mcpCheck.normalizedUrl;

    const { accessToken } = await this.obtainAccessToken({
      authServerBaseUrl: authBase,
      resourceUri,
      tokenEndpointOverride: input.tokenEndpointOverride,
      scope: input.scope,
      receiptDigest: input.decisionReceipt?.payload_digest,
    });

    const rpcReq: McpJsonRpcRequest = {
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: {
        name: input.toolName,
        arguments: input.arguments ?? {},
        ...(input.decisionReceipt ? { _meta: { decisionReceipt: input.decisionReceipt } } : {}),
      },
    };

    const res = await this.fetchImpl(mcpCheck.normalizedUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(rpcReq),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      throw new Error(`MCP server returned HTTP ${res.status} on keyless WAG call`);
    }
    return (await res.json()) as McpJsonRpcResponse;
  }
}
