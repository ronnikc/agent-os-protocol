// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Modular lobby HTTP routes for Scoped Agent Delegations & Agentic Consent Relay:
 *
 *   POST /api/v1/agent-lobby/agent-delegations
 *   GET  /api/v1/agent-lobby/agent-delegations?principal=<id>&tenant=<t>&offset=0&limit=50
 *   POST /api/v1/agent-lobby/agent-delegations/:id/revoke
 *   POST /api/v1/agent-lobby/agent-delegations/freeze
 *   POST /api/v1/agent-lobby/consent/choices
 *   POST /api/v1/agent-lobby/consent/choices/:id/withdraw
 *   POST /api/v1/agent-lobby/consent/relay
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { JsonWebKey } from 'node:crypto';
import {
  AgentDelegationManager,
  type AgentActionProof,
  type DelegationAction,
  type DelegationSpendingCap,
  type DerivedPasskeyAttestation,
  type PasskeyAlgorithm,
  type TrustQuality,
} from '@agent-os/identity-derived';

const DELEGATIONS_PREFIX = '/api/v1/agent-lobby/agent-delegations';
const CONSENT_PREFIX = '/api/v1/agent-lobby/consent';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage, maxBytes = 65_536): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error('Request payload too large') as Error & { statusCode?: number };
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('Expected JSON object body');
  }
  return parsed as Record<string, unknown>;
}

function resolveTenant(req: IncomingMessage, url: URL, body?: Record<string, unknown>): string {
  const fromBody = typeof body?.tenant === 'string' ? body.tenant.trim() : '';
  const fromQuery = url.searchParams.get('tenant')?.trim() ?? '';
  const fromHeader = typeof req.headers['x-lobby-id'] === 'string' ? req.headers['x-lobby-id'].trim() : '';
  return fromBody || fromQuery || fromHeader || 'default';
}

export async function handleAgentDelegationRoutes(params: {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  url: URL;
  manager: AgentDelegationManager;
}): Promise<boolean> {
  const { req, res, path, url, manager } = params;
  if (!path.startsWith(DELEGATIONS_PREFIX) && !path.startsWith(CONSENT_PREFIX)) {
    return false;
  }

  try {
    if (req.method === 'POST' && path === DELEGATIONS_PREFIX) {
      const body = await readJson(req);
      const alg: PasskeyAlgorithm = body.agentHolderAlg === 'ES256' ? 'ES256' : 'EdDSA';
      const allowedResources = Array.isArray(body.allowedResources)
        ? body.allowedResources.filter((r): r is string => typeof r === 'string')
        : [];
      const allowedActions = Array.isArray(body.allowedActions)
        ? body.allowedActions.filter((a): a is DelegationAction => typeof a === 'string')
        : [];

      const grant = body.attestation
        ? manager.issueFromDerivedPasskey({
            attestation: body.attestation as DerivedPasskeyAttestation,
            agentDid: String(body.agentDid ?? ''),
            agentHolderPublicJwk: body.agentHolderPublicJwk as JsonWebKey,
            agentHolderAlg: alg,
            allowedResources,
            allowedActions,
            purpose: String(body.purpose ?? ''),
            policyVersion: String(body.policyVersion ?? '1.0'),
            minTrustQuality: body.minTrustQuality as TrustQuality | undefined,
            spendingCap: body.spendingCap as DelegationSpendingCap | undefined,
            ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
          })
        : manager.issueFromConcordiumOwner({
            tenant: resolveTenant(req, url, body),
            ownerDid: String(body.ownerDid ?? ''),
            accountAuthorityFingerprint: String(body.accountAuthorityFingerprint ?? ''),
            agentDid: String(body.agentDid ?? ''),
            agentHolderPublicJwk: body.agentHolderPublicJwk as JsonWebKey,
            agentHolderAlg: alg,
            allowedResources,
            allowedActions,
            purpose: String(body.purpose ?? ''),
            policyVersion: String(body.policyVersion ?? '1.0'),
            spendingCap: body.spendingCap as DelegationSpendingCap | undefined,
            ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
          });
      sendJson(res, 201, { grant });
      return true;
    }

    if (req.method === 'GET' && path === DELEGATIONS_PREFIX) {
      const principal = url.searchParams.get('principal')?.trim() ?? '';
      if (!principal) {
        sendJson(res, 400, { error: 'principal query parameter is required' });
        return true;
      }
      const tenant = resolveTenant(req, url);
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '50');
      sendJson(res, 200, manager.listGrants(principal, tenant, Number.isFinite(offset) ? offset : 0, Number.isFinite(limit) ? limit : 50));
      return true;
    }

    if (req.method === 'POST' && path === `${DELEGATIONS_PREFIX}/freeze`) {
      const body = await readJson(req);
      const principalId = String(body.principalId ?? '').trim();
      if (!principalId) {
        sendJson(res, 400, { error: 'principalId is required' });
        return true;
      }
      const tenant = resolveTenant(req, url, body);
      const frozenCount = manager.freezePrincipalGrants(
        principalId,
        tenant,
        typeof body.reason === 'string' ? body.reason : undefined,
      );
      sendJson(res, 200, { principalId, frozenCount });
      return true;
    }

    const revokeMatch = path.match(/^\/api\/v1\/agent-lobby\/agent-delegations\/([^/]+)\/revoke$/);
    if (req.method === 'POST' && revokeMatch) {
      const grantId = decodeURIComponent(revokeMatch[1]);
      const body = await readJson(req);
      const principalId = String(body.principalId ?? '').trim();
      const tenant = resolveTenant(req, url, body);
      const revoked = manager.revokeGrant(
        grantId,
        principalId,
        tenant,
        typeof body.reason === 'string' ? body.reason : undefined,
      );
      sendJson(res, revoked ? 200 : 404, { grantId, revoked });
      return true;
    }

    if (req.method === 'POST' && path === `${CONSENT_PREFIX}/choices`) {
      const body = await readJson(req);
      const tenant = resolveTenant(req, url, body);
      const decision = body.decision === 'deny' ? 'deny' : 'allow';
      const choice = manager.recordHumanChoice({
        tenant,
        controllerOrigin: String(body.controllerOrigin ?? ''),
        principalId: String(body.principalId ?? ''),
        purpose: String(body.purpose ?? ''),
        policyVersion: String(body.policyVersion ?? '1.0'),
        decision,
      });
      sendJson(res, 201, { choice });
      return true;
    }

    const withdrawMatch = path.match(/^\/api\/v1\/agent-lobby\/consent\/choices\/([^/]+)\/withdraw$/);
    if (req.method === 'POST' && withdrawMatch) {
      const choiceId = decodeURIComponent(withdrawMatch[1]);
      const body = await readJson(req);
      const principalId = String(body.principalId ?? '').trim();
      const tenant = resolveTenant(req, url, body);
      const choice = manager.withdrawHumanChoice(choiceId, principalId, tenant);
      if (!choice) {
        sendJson(res, 404, { error: 'Consent choice not found for this principal' });
        return true;
      }
      sendJson(res, 200, { choice });
      return true;
    }

    if (req.method === 'POST' && path === `${CONSENT_PREFIX}/relay`) {
      const body = await readJson(req);
      const tenant = resolveTenant(req, url, body);
      const outcome = await manager.relayConsent({
        tenant,
        choiceId: String(body.choiceId ?? ''),
        idempotencyKey: String(body.idempotencyKey ?? ''),
        proof: body.proof as AgentActionProof,
      });
      if (!outcome.ok) {
        sendJson(res, 403, outcome);
        return true;
      }
      sendJson(res, 200, outcome);
      return true;
    }

    return false;
  } catch (err) {
    const status = (err as { statusCode?: number })?.statusCode ?? 400;
    sendJson(res, status, { error: (err as Error).message });
    return true;
  }
}
