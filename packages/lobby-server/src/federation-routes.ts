// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Federated Cross-Org A2A Discovery & Verifiable Handoff Routes
 * (`@agent-os/lobby-server` — Phase 15 / AO-15A):
 *
 *   GET  /.well-known/agent-os-federation.json
 *   POST /api/v1/agent-lobby/federation/handoff
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  FEDERATION_SCHEMA,
  FEDERATION_WELL_KNOWN_PATH,
  scanFederatedPayloadForSecrets,
  verifyFederatedAgentCard,
  verifyFederatedOfferReceipts,
  type FederatedHandoffOffer,
  type FederatedHandoffResult,
  type FederationDiscoveryDocument,
  type SignedFederatedAgentCard,
  type VerificationVerdict,
} from '@agent-os-protocol/protocol-core';

export type ExecuteFederatedHandoffFn = (
  offer: FederatedHandoffOffer,
  card: SignedFederatedAgentCard,
) => Promise<{
  artifactSummary: string;
  artifactSha256: string;
  verificationVerdict: VerificationVerdict;
}>;

export interface FederationRegistryOptions {
  orgId: string;
  lobbyId: string;
  displayName: string;
  handoffUrl: string;
  agents?: SignedFederatedAgentCard[];
  revokedDids?: string[];
  onExecuteHandoff?: ExecuteFederatedHandoffFn;
}

export class FederationRegistry {
  private readonly orgId: string;
  private readonly lobbyId: string;
  private readonly displayName: string;
  private handoffUrl: string;
  private readonly agents = new Map<string, SignedFederatedAgentCard>();
  private readonly revokedDids: Set<string>;
  private readonly onExecuteHandoff?: ExecuteFederatedHandoffFn;
  private readonly completedHandoffs = new Map<string, FederatedHandoffResult>();

  constructor(options: FederationRegistryOptions) {
    this.orgId = options.orgId;
    this.lobbyId = options.lobbyId;
    this.displayName = options.displayName;
    this.handoffUrl = options.handoffUrl;
    this.revokedDids = new Set(options.revokedDids ?? []);
    this.onExecuteHandoff = options.onExecuteHandoff;
    for (const card of options.agents ?? []) {
      this.agents.set(card.agentDid, structuredClone(card));
    }
  }

  setHandoffUrl(url: string): void {
    this.handoffUrl = url;
  }

  registerAgentCard(card: SignedFederatedAgentCard): void {
    this.agents.set(card.agentDid, structuredClone(card));
  }

  revokeAgentDid(agentDid: string): void {
    this.revokedDids.add(agentDid);
  }

  isRevoked(agentDid: string): boolean {
    return this.revokedDids.has(agentDid);
  }

  buildDiscoveryDocument(): FederationDiscoveryDocument {
    return {
      schema: FEDERATION_SCHEMA,
      orgId: this.orgId,
      lobbyId: this.lobbyId,
      displayName: this.displayName,
      handoffUrl: this.handoffUrl,
      agents: [...this.agents.values()]
        .filter((c) => !this.revokedDids.has(c.agentDid))
        .map((c) => structuredClone(c)),
      publishedAt: new Date().toISOString(),
    };
  }

  async processIncomingOffer(
    offer: FederatedHandoffOffer,
  ): Promise<
    | { ok: true; status: 200; result: FederatedHandoffResult }
    | { ok: false; status: number; code: string; error: string }
  > {
    const check = verifyFederatedOfferReceipts(offer);
    if (!check.ok) {
      const status =
        check.code === 'VERIFIER_CONTRACT_MISMATCH'
          ? 409
          : check.code === 'INVALID_BUYER_RECEIPT'
            ? 403
            : 400;
      return { ok: false, status, code: check.code, error: check.error };
    }

    const card = this.agents.get(offer.sellerAgentDid);
    if (!card || this.revokedDids.has(offer.sellerAgentDid)) {
      return {
        ok: false,
        status: 403,
        code: 'AGENT_REVOKED_OR_UNKNOWN',
        error: `Seller agent DID "${offer.sellerAgentDid}" is unknown or revoked.`,
      };
    }

    const cardValid = await verifyFederatedAgentCard(card, {
      isRevoked: (did) => this.revokedDids.has(did),
    });
    if (!cardValid.valid) {
      return {
        ok: false,
        status: 403,
        code: cardValid.code ?? 'INVALID_SELLER_CARD',
        error: cardValid.reason ?? 'Seller Agent Card failed verification.',
      };
    }

    if (!this.onExecuteHandoff) {
      return {
        ok: false,
        status: 503,
        code: 'FEDERATION_EXECUTOR_UNCONFIGURED',
        error: 'Seller lobby has not configured an isolated federated task executor.',
      };
    }

    const execOut = await this.onExecuteHandoff(offer, card);
    const outSecretHit = scanFederatedPayloadForSecrets(execOut, 'federated_result');
    if (outSecretHit) {
      return {
        ok: false,
        status: 500,
        code: 'SECRET_MATERIAL_FORBIDDEN',
        error: `Outbound cross-org boundary blocked secret leak: ${outSecretHit}`,
      };
    }

    if (!execOut.verificationVerdict?.passed) {
      return {
        ok: false,
        status: 409,
        code: 'VERIFICATION_REQUIRED',
        error: 'Mutually agreed TaskVerifierContract did not pass; cross-org completion blocked.',
      };
    }

    const result: FederatedHandoffResult = {
      offerId: offer.offerId,
      sellerOrgId: this.orgId,
      sellerAgentDid: card.agentDid,
      status: 'completed',
      artifactSummary: execOut.artifactSummary,
      artifactSha256: execOut.artifactSha256,
      verifierContractSha256: offer.verifierContractSha256,
      verificationVerdict: execOut.verificationVerdict,
      completedAt: new Date().toISOString(),
    };
    this.completedHandoffs.set(offer.offerId, result);
    return { ok: true, status: 200, result: structuredClone(result) };
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage, maxBytes = 262_144): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const buf = typeof c === 'string' ? Buffer.from(c) : c;
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error('Payload too large') as Error & { statusCode?: number };
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

export async function handleFederationRoutes(params: {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  registry?: FederationRegistry;
}): Promise<boolean> {
  const { req, res, path, registry } = params;

  if (req.method === 'GET' && path === FEDERATION_WELL_KNOWN_PATH) {
    if (!registry) {
      sendJson(res, 200, {
        schema: FEDERATION_SCHEMA,
        orgId: 'local',
        lobbyId: 'default',
        displayName: 'Agent OS Lobby',
        handoffUrl: '',
        agents: [],
        publishedAt: new Date().toISOString(),
      });
      return true;
    }
    sendJson(res, 200, registry.buildDiscoveryDocument());
    return true;
  }

  if (req.method === 'POST' && path === '/api/v1/agent-lobby/federation/handoff') {
    if (!registry) {
      sendJson(res, 404, { ok: false, code: 'FEDERATION_NOT_ENABLED', error: 'Federation is not enabled on this lobby.' });
      return true;
    }
    try {
      const body = (await readJsonBody(req)) as unknown as FederatedHandoffOffer;
      const outcome = await registry.processIncomingOffer(body);
      if (!outcome.ok) {
        sendJson(res, outcome.status, { ok: false, code: outcome.code, error: outcome.error });
        return true;
      }
      sendJson(res, 200, { ok: true, result: outcome.result });
      return true;
    } catch (err: any) {
      const status = typeof err?.statusCode === 'number' ? err.statusCode : 400;
      sendJson(res, status, { ok: false, error: err?.message ?? 'Invalid federation payload' });
      return true;
    }
  }

  return false;
}
