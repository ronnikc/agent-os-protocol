// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Modular lobby HTTP routes for Finalized Agent ID Operation Reconciliation
 * and Cross-Chain Key-Control Proof Verification:
 *
 *   POST /api/v1/agent-lobby/registry/operations
 *   POST /api/v1/agent-lobby/registry/operations/:id/submit
 *   POST /api/v1/agent-lobby/registry/operations/:id/reconcile
 *   GET  /api/v1/agent-lobby/registry/operations/:id
 *   POST /api/v1/agent-lobby/registry/cross-chain/verify
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  RegistryOperationTracker,
  verifyCrossChainKeyProof,
  type CrossChainKeyProofRequest,
  type CrossChainVerifierHooks,
  type FinalizedRegistryChainRecord,
  type RegistryOperationKind,
  type RegistryOperationRecord,
} from '@agent-os/identity-derived';

const REGISTRY_OPS_PREFIX = '/api/v1/agent-lobby/registry/operations';
const CROSS_CHAIN_VERIFY_PATH = '/api/v1/agent-lobby/registry/cross-chain/verify';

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

export async function handleRegistryOpsRoutes(params: {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  url: URL;
  tracker: RegistryOperationTracker;
  readFinalizedChain?: (op: Readonly<RegistryOperationRecord>) => Promise<FinalizedRegistryChainRecord>;
  crossChainHooks?: CrossChainVerifierHooks;
}): Promise<boolean> {
  const { req, res, path, url, tracker, readFinalizedChain, crossChainHooks } = params;
  if (!path.startsWith(REGISTRY_OPS_PREFIX) && path !== CROSS_CHAIN_VERIFY_PATH) {
    return false;
  }

  try {
    if (req.method === 'POST' && path === REGISTRY_OPS_PREFIX) {
      const body = await readJson(req);
      const kind: RegistryOperationKind = body.kind === 'badge-update' ? 'badge-update' : 'mint';
      const resPrep = tracker.prepare({
        tenant: resolveTenant(req, url, body),
        ownerId: String(body.ownerId ?? ''),
        idempotencyKey: String(body.idempotencyKey ?? ''),
        kind,
        network: String(body.network ?? ''),
        expectedGenesisHash: typeof body.expectedGenesisHash === 'string' ? body.expectedGenesisHash : undefined,
        cardUrl: String(body.cardUrl ?? ''),
        cardHashHex: String(body.cardHashHex ?? ''),
      });
      sendJson(res, resPrep.deduplicated ? 200 : 201, resPrep);
      return true;
    }

    const submitMatch = path.match(/^\/api\/v1\/agent-lobby\/registry\/operations\/([^/]+)\/submit$/);
    if (req.method === 'POST' && submitMatch) {
      const opId = decodeURIComponent(submitMatch[1]);
      const body = await readJson(req);
      const op = tracker.markSubmitted(
        opId,
        String(body.ownerId ?? ''),
        typeof body.txHash === 'string' ? body.txHash : undefined,
      );
      sendJson(res, 200, { operation: op });
      return true;
    }

    const reconcileMatch = path.match(/^\/api\/v1\/agent-lobby\/registry\/operations\/([^/]+)\/reconcile$/);
    if (req.method === 'POST' && reconcileMatch) {
      if (!readFinalizedChain) {
        sendJson(res, 501, { error: 'Chain finalization reader is not configured on this lobby' });
        return true;
      }
      const opId = decodeURIComponent(reconcileMatch[1]);
      const body = await readJson(req).catch(() => ({} as Record<string, unknown>));
      const tenant = resolveTenant(req, url, body);
      const op = await tracker.reconcile(opId, tenant, readFinalizedChain);
      sendJson(res, 200, { operation: op });
      return true;
    }

    const getMatch = path.match(/^\/api\/v1\/agent-lobby\/registry\/operations\/([^/]+)$/);
    if (req.method === 'GET' && getMatch) {
      const opId = decodeURIComponent(getMatch[1]);
      const tenant = resolveTenant(req, url);
      const op = tracker.get(opId, tenant);
      if (!op) {
        sendJson(res, 404, { error: 'Registry operation not found' });
        return true;
      }
      sendJson(res, 200, { operation: op });
      return true;
    }

    if (req.method === 'POST' && path === CROSS_CHAIN_VERIFY_PATH) {
      const body = await readJson(req);
      const result = await verifyCrossChainKeyProof(body as unknown as CrossChainKeyProofRequest, crossChainHooks);
      sendJson(res, result.verified ? 200 : 422, result);
      return true;
    }

    return false;
  } catch (err) {
    const status = (err as { statusCode?: number })?.statusCode ?? 400;
    sendJson(res, status, { error: (err as Error).message });
    return true;
  }
}
