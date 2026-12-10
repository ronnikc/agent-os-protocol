// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * WAG OAuth 2.0 Token Endpoint & RFC 8414 Discovery Service (`@agent-os-protocol/governance-bridge` — Phase 23 / AO-23A).
 *
 * Exposes an MCP `ext-auth` Workload Identity Federation Authorization Server for
 * `McpGovernanceProxy` and Enterprise Lobby deployments:
 *   - `GET /.well-known/oauth-authorization-server` (RFC 8414 advertising `urn:ietf:params:oauth:grant-profile:wag`)
 *   - `GET /.well-known/jwks.json` (public signing key for issued audience-restricted access tokens)
 *   - `POST /oauth/token` (`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` + `assertion` + `resource`)
 *   - `verifyBearerHeader()` returning verified `WorkloadIdentityContext` for downstream governance gates
 */

import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  InMemoryWagReplayStore,
  WAG_ERROR_CODES,
  WAG_GRANT_TYPE,
  buildWagAuthorizationServerMetadata,
  exportPublicKeyToWagJwk,
  mintWagAccessToken,
  verifyWagAccessToken,
  verifyWorkloadAuthorizationGrant,
  type WagAuthorizationServerMetadata,
  type WagJwksDocument,
  type WagReplayStore,
  type WagSigningAlgorithm,
  type WagTrustedIssuer,
  type WorkloadIdentityContext,
} from '@agent-os-protocol/protocol-core';

export interface WagTokenEndpointConfig {
  /** Canonical issuer identifier of this Authorization Server (e.g. `https://bridge.example.com`). */
  issuer: string;
  /** Canonical allowed target MCP resource URI(s) (`resource` parameter in token request). */
  allowedResources: string[];
  /** Explicit allowlist of trusted external WAG issuers (zero wildcard trust). */
  trustedIssuers: WagTrustedIssuer[];
  /** Optional token endpoint URL override (defaults to `<issuer>/oauth/token`). */
  tokenEndpoint?: string;
  /** Optional JWKS URI override (defaults to `<issuer>/.well-known/jwks.json`). */
  jwksUri?: string;
  /** Optional policy scope allowlist (intersection with issuer & assertion scopes). */
  allowedScopes?: string[];
  /** Optional signing keypair for issued access tokens (auto-generates ephemeral Ed25519 if omitted). */
  signingKey?: { privateKey: KeyObject; publicKey: KeyObject; kid: string; alg?: WagSigningAlgorithm };
  /** Access token lifetime in seconds (default `600`, max `900`). */
  accessTokenTtlSeconds?: number;
  /** Max WAG assertion lifetime in seconds (default `300`). */
  maxAssertionTtlSeconds?: number;
  /** Anti-replay store (defaults to bounded in-memory store). */
  replayStore?: WagReplayStore;
  /** Allow loopback HTTP JWKS endpoints for local dev/testing (default `false`). */
  allowLoopback?: boolean;
  /** Optional custom `fetch` implementation for issuer JWKS discovery. */
  fetchImpl?: typeof fetch;
}

export interface WagTokenExchangeResult {
  status: number;
  body: Record<string, unknown>;
  identity?: WorkloadIdentityContext;
}

export interface WagSessionTelemetryRecord {
  issuer: string;
  subject: string;
  tenant?: string;
  resource: string;
  scopes: string[];
  assertionJti: string;
  issuedAt: string;
  expiresAt: string;
  revoked: boolean;
}

export class WagTokenEndpointService {
  readonly issuer: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  readonly allowedResources: Set<string>;
  readonly trustedIssuers: WagTrustedIssuer[];
  readonly allowedScopes?: string[];
  readonly accessTokenTtlSeconds: number;
  readonly maxAssertionTtlSeconds: number;
  readonly allowLoopback: boolean;

  private readonly privateKey: KeyObject;
  private readonly publicKey: KeyObject;
  private readonly kid: string;
  private readonly alg: WagSigningAlgorithm;
  private readonly replayStore: WagReplayStore;
  private readonly fetchImpl?: typeof fetch;
  private readonly sessions = new Map<string, WagSessionTelemetryRecord>();
  private readonly revokedSubjects = new Set<string>();
  private replayBlocks = 0;

  constructor(config: WagTokenEndpointConfig) {
    this.issuer = config.issuer.trim().replace(/\/+$/, '');
    this.tokenEndpoint = config.tokenEndpoint ?? `${this.issuer}/oauth/token`;
    this.jwksUri = config.jwksUri ?? `${this.issuer}/.well-known/jwks.json`;
    this.allowedResources = new Set(config.allowedResources.map((r) => r.trim().replace(/\/+$/, '')));
    this.trustedIssuers = [...config.trustedIssuers];
    this.allowedScopes = config.allowedScopes ? [...config.allowedScopes] : undefined;
    this.accessTokenTtlSeconds = config.accessTokenTtlSeconds ?? 600;
    this.maxAssertionTtlSeconds = config.maxAssertionTtlSeconds ?? 300;
    this.allowLoopback = Boolean(config.allowLoopback);
    this.replayStore = config.replayStore ?? new InMemoryWagReplayStore();
    this.fetchImpl = config.fetchImpl;

    if (config.signingKey) {
      this.privateKey = config.signingKey.privateKey;
      this.publicKey = config.signingKey.publicKey;
      this.kid = config.signingKey.kid;
      this.alg =
        config.signingKey.alg ??
        (config.signingKey.privateKey.asymmetricKeyType === 'ec' ? 'ES256' : 'EdDSA');
    } else {
      const pair = generateKeyPairSync('ed25519');
      this.privateKey = pair.privateKey;
      this.publicKey = pair.publicKey;
      this.kid = 'agent-os-wag-as-1';
      this.alg = 'EdDSA';
    }
  }

  getMetadata(): WagAuthorizationServerMetadata {
    return buildWagAuthorizationServerMetadata({
      issuer: this.issuer,
      tokenEndpoint: this.tokenEndpoint,
      jwksUri: this.jwksUri,
      scopesSupported: this.allowedScopes,
    });
  }

  getJwks(): WagJwksDocument {
    return {
      keys: [exportPublicKeyToWagJwk(this.publicKey, this.kid)],
    };
  }

  revokeWorkloadSubject(issuer: string, subject: string): void {
    const key = `${issuer.replace(/\/+$/, '')}#${subject}`;
    this.revokedSubjects.add(key);
    for (const s of this.sessions.values()) {
      if (`${s.issuer}#${s.subject}` === key) {
        s.revoked = true;
      }
    }
  }

  getTelemetrySnapshot(): {
    issuer: string;
    trustedIssuers: string[];
    activeSessions: WagSessionTelemetryRecord[];
    revokedSubjects: string[];
    replayBlocks: number;
  } {
    return {
      issuer: this.issuer,
      trustedIssuers: this.trustedIssuers.map((t) => t.issuer),
      activeSessions: [...this.sessions.values()],
      revokedSubjects: [...this.revokedSubjects],
      replayBlocks: this.replayBlocks,
    };
  }

  async exchangeTokenRequest(params: URLSearchParams): Promise<WagTokenExchangeResult> {
    const grantType = params.get('grant_type')?.trim();
    const assertion = params.get('assertion')?.trim();
    const rawResource = params.get('resource')?.trim();
    const requestedScope = params.get('scope')?.trim();

    if (grantType !== WAG_GRANT_TYPE) {
      return {
        status: 400,
        body: {
          error: 'unsupported_grant_type',
          error_description: `grant_type must be '${WAG_GRANT_TYPE}'.`,
          agent_os_code: WAG_ERROR_CODES.INVALID_FORMAT,
        },
      };
    }

    if (!assertion) {
      return {
        status: 400,
        body: {
          error: 'invalid_request',
          error_description: 'Missing required assertion parameter.',
          agent_os_code: WAG_ERROR_CODES.INVALID_FORMAT,
        },
      };
    }

    if (!rawResource) {
      return {
        status: 400,
        body: {
          error: 'invalid_target',
          error_description: 'Missing required MCP resource URI parameter.',
          agent_os_code: WAG_ERROR_CODES.RESOURCE_MISMATCH,
        },
      };
    }

    const normalizedResource = rawResource.replace(/\/+$/, '');
    if (this.allowedResources.size > 0 && !this.allowedResources.has(normalizedResource)) {
      return {
        status: 400,
        body: {
          error: 'invalid_target',
          error_description: `Target resource '${rawResource}' is not governed by this Authorization Server.`,
          agent_os_code: WAG_ERROR_CODES.RESOURCE_MISMATCH,
        },
      };
    }

    const verified = await verifyWorkloadAuthorizationGrant(assertion, {
      expectedAudience: this.issuer,
      trustedIssuers: this.trustedIssuers,
      replayStore: this.replayStore,
      maxAssertionTtlSeconds: this.maxAssertionTtlSeconds,
      allowLoopback: this.allowLoopback,
      fetchImpl: this.fetchImpl,
      resource: normalizedResource,
    });

    if (!verified.ok) {
      if (verified.code === WAG_ERROR_CODES.REPLAY_DETECTED) {
        this.replayBlocks += 1;
      }
      return {
        status: 400,
        body: {
          error: 'invalid_grant',
          error_description: verified.error,
          agent_os_code: verified.code,
        },
      };
    }

    const subjectKey = `${verified.identity.issuer}#${verified.identity.subject}`;
    if (this.revokedSubjects.has(subjectKey)) {
      return {
        status: 403,
        body: {
          error: 'access_denied',
          error_description: `Workload '${subjectKey}' has been revoked.`,
          agent_os_code: WAG_ERROR_CODES.UNTRUSTED_ISSUER,
        },
      };
    }

    // Intersect scopes: assertion/request scopes ∩ issuer allowedScopes ∩ AS allowedScopes
    let scopes =
      verified.identity.scopes.length > 0
        ? verified.identity.scopes
        : requestedScope
          ? requestedScope.split(/\s+/).filter(Boolean)
          : [];
    if (requestedScope && verified.identity.scopes.length > 0) {
      const reqSet = new Set(requestedScope.split(/\s+/).filter(Boolean));
      scopes = scopes.filter((s) => reqSet.has(s));
    }
    if (this.allowedScopes && this.allowedScopes.length > 0) {
      scopes = scopes.filter((s) => this.allowedScopes!.includes(s));
    }

    const identity: WorkloadIdentityContext = {
      ...verified.identity,
      resource: normalizedResource,
      scopes,
    };

    const minted = mintWagAccessToken({
      issuer: this.issuer,
      resource: normalizedResource,
      identity,
      scopes,
      privateKey: this.privateKey,
      kid: this.kid,
      alg: this.alg,
      ttlSeconds: this.accessTokenTtlSeconds,
    });

    this.sessions.set(minted.payload.jti, {
      issuer: identity.issuer,
      subject: identity.subject,
      ...(identity.tenant ? { tenant: identity.tenant } : {}),
      resource: normalizedResource,
      scopes,
      assertionJti: identity.assertionJti,
      issuedAt: new Date(minted.payload.iat * 1000).toISOString(),
      expiresAt: new Date(minted.payload.exp * 1000).toISOString(),
      revoked: false,
    });

    return {
      status: 200,
      identity,
      body: {
        access_token: minted.accessToken,
        token_type: 'Bearer',
        expires_in: minted.expiresIn,
        scope: scopes.join(' '),
        resource: normalizedResource,
      },
    };
  }

  verifyBearerHeader(
    authHeader: string | undefined,
    expectedResource: string,
  ):
    | { ok: true; identity: WorkloadIdentityContext }
    | { ok: false; code: string; error: string } {
    if (!authHeader || !/^Bearer\s+/i.test(authHeader)) {
      return {
        ok: false,
        code: WAG_ERROR_CODES.ACCESS_TOKEN_INVALID,
        error: 'Missing Authorization: Bearer <token> header.',
      };
    }
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    const res = verifyWagAccessToken(token, {
      expectedIssuer: this.issuer,
      expectedResource: expectedResource.trim().replace(/\/+$/, ''),
      publicKey: this.publicKey,
      expectedKid: this.kid,
    });
    if (!res.ok) return res;
    const subjectKey = `${res.identity.issuer}#${res.identity.subject}`;
    if (this.revokedSubjects.has(subjectKey)) {
      return {
        ok: false,
        code: WAG_ERROR_CODES.UNTRUSTED_ISSUER,
        error: `Workload '${subjectKey}' has been revoked.`,
      };
    }
    return { ok: true, identity: res.identity };
  }

  /**
   * Handles RFC 8414 discovery (`GET /.well-known/oauth-authorization-server`),
   * JWKS (`GET /.well-known/jwks.json`), and token exchange (`POST /oauth/token`).
   * Returns `true` if the HTTP request was handled.
   */
  handleHttpRequest(req: IncomingMessage, res: ServerResponse): boolean {
    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify(this.getMetadata()));
      return true;
    }

    if (req.method === 'GET' && urlPath === '/.well-known/jwks.json') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'public, max-age=300',
      });
      res.end(JSON.stringify(this.getJwks()));
      return true;
    }

    if (req.method === 'POST' && urlPath === '/oauth/token') {
      const chunks: Buffer[] = [];
      let total = 0;
      const MAX_BYTES = 64 * 1024;
      let aborted = false;

      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_BYTES) {
          aborted = true;
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_request', error_description: 'Token request too large.' }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (aborted) return;
        const raw = Buffer.concat(chunks).toString('utf8');
        const params = new URLSearchParams(raw);
        void this.exchangeTokenRequest(params)
          .then((result) => {
            res.writeHead(result.status, {
              'content-type': 'application/json',
              'cache-control': 'no-store',
              pragma: 'no-cache',
            });
            res.end(JSON.stringify(result.body));
          })
          .catch((err: unknown) => {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: 'server_error',
                error_description: err instanceof Error ? err.message : String(err),
              }),
            );
          });
      });
      return true;
    }

    return false;
  }
}
