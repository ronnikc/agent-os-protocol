// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Lobby HTTP routes for the Autonomous Agent Labor Market
 * (`packages/lobby-server/src/routes/labor-market-routes.ts` — Sprint `37.5.0` / `v6.0.0` PR 2).
 *
 * Endpoints:
 *   GET  /api/v1/labor-market/specialists
 *   POST /api/v1/labor-market/specialists
 *   POST /api/v1/labor-market/commitments
 *   POST /api/v1/labor-market/hire
 *   GET  /api/v1/labor-market/contracts
 *   GET  /api/v1/labor-market/contracts/:id
 *   POST /api/v1/labor-market/contracts/:id/approve
 *   POST /api/v1/labor-market/contracts/:id/fund
 *   POST /api/v1/labor-market/contracts/:id/verify-and-settle
 *   POST /api/v1/labor-market/contracts/:id/dispute
 *   POST /api/v1/labor-market/contracts/:id/resolve-dispute
 *   POST /api/v1/labor-market/contracts/:id/recovery-signal
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  LABOR_MARKET_ERROR_CODES,
  LaborMarketError,
  X402_RECOVERY_PROFILE,
  type AgentLaborMarketCoordinator,
  type LaborContractStatus,
  type ProposeHireInput,
  type RecordFundingObservationInput,
  type RegisterSpecialistInput,
  type VerifyAndSettleInput,
  type X402RecoverySignal,
} from '@agent-os-protocol/concordium-commerce';

export interface LaborMarketRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  url: URL;
  coordinator: AgentLaborMarketCoordinator;
  readBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  json: (data: unknown, status?: number) => void;
  resolveOwnerId: (req: IncomingMessage) => string | null;
}

function matchPath(pattern: string, path: string): Record<string, string> | null {
  const pParts = pattern.split('/');
  const aParts = path.split('/');
  if (pParts.length !== aParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pParts.length; i++) {
    if (pParts[i].startsWith(':')) {
      params[pParts[i].slice(1)] = decodeURIComponent(aParts[i]);
    } else if (pParts[i] !== aParts[i]) {
      return null;
    }
  }
  return params;
}

function httpStatusForError(code: string): number {
  if (code === LABOR_MARKET_ERROR_CODES.CONTRACT_NOT_FOUND || code === LABOR_MARKET_ERROR_CODES.SPECIALIST_NOT_FOUND) {
    return 404;
  }
  if (
    code === LABOR_MARKET_ERROR_CODES.PURCHASE_TERMS_MISMATCH ||
    code === LABOR_MARKET_ERROR_CODES.DISPOSITION_ALREADY_FINALIZED ||
    code === LABOR_MARKET_ERROR_CODES.ESCROW_DISPUTE_HELD ||
    code === LABOR_MARKET_ERROR_CODES.INVALID_STATE ||
    code === LABOR_MARKET_ERROR_CODES.RECOVERY_REQUIRES_CONFIRMED_PAYMENT ||
    code === LABOR_MARKET_ERROR_CODES.LIVE_TRANSPORT_UNAVAILABLE
  ) {
    return 409;
  }
  if (
    code === LABOR_MARKET_ERROR_CODES.HARD_LIMIT_DENIED ||
    code === LABOR_MARKET_ERROR_CODES.DELEGATION_ATTENUATION_VIOLATION ||
    code === LABOR_MARKET_ERROR_CODES.ARBITRATOR_UNAUTHORIZED ||
    code === LABOR_MARKET_ERROR_CODES.CALLER_VERDICT_FORBIDDEN ||
    code === LABOR_MARKET_ERROR_CODES.RECEIPT_INVALID ||
    code === LABOR_MARKET_ERROR_CODES.ARBITRATOR_QUORUM_NOT_MET ||
    code === LABOR_MARKET_ERROR_CODES.SIMULATED_REF_FORBIDDEN_IN_LIVE
  ) {
    return 403;
  }
  return 400;
}

function sendErr(json: (d: unknown, s?: number) => void, status: number, code: string, error: string): void {
  json({ ok: false, code, error }, status);
}

function parseBigIntOpt(v: unknown): bigint | null {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === 'string' && /^(0|[1-9]\d*)$/.test(v.trim())) return BigInt(v.trim());
  return null;
}

export async function handleLaborMarketRoutes(deps: LaborMarketRouteDeps): Promise<boolean> {
  const { req, path, url, coordinator, readBody, json, resolveOwnerId } = deps;
  if (!path.startsWith('/api/v1/labor-market')) return false;
  const method = req.method || 'GET';

  try {
    if (method === 'GET' && path === '/api/v1/labor-market/specialists') {
      const page = Number(url.searchParams.get('page') ?? '1');
      const pageSize = Number(url.searchParams.get('pageSize') ?? url.searchParams.get('page_size') ?? '20');
      const minScoreRaw = url.searchParams.get('minReputationScore');
      const result = coordinator.listSpecialists({
        query: url.searchParams.get('query') ?? undefined,
        capability: url.searchParams.get('capability') ?? undefined,
        network: url.searchParams.get('network') ?? undefined,
        assetId: url.searchParams.get('assetId') ?? undefined,
        jobDefinitionId: url.searchParams.get('jobDefinitionId') ?? undefined,
        minReputationScore: minScoreRaw ? Number(minScoreRaw) : undefined,
        page,
        pageSize,
      });
      json({ ok: true, recoveryProfile: X402_RECOVERY_PROFILE, ...result });
      return true;
    }

    if (method === 'GET' && path === '/api/v1/labor-market/contracts') {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'LABOR_AUTH_REQUIRED', 'Authentication is required to list labor-market contracts.');
        return true;
      }
      const page = Number(url.searchParams.get('page') ?? '1');
      const pageSize = Number(url.searchParams.get('pageSize') ?? url.searchParams.get('page_size') ?? '20');
      const status = (url.searchParams.get('status') ?? undefined) as LaborContractStatus | undefined;
      const result = coordinator.listContracts({
        budgetId: url.searchParams.get('budgetId') ?? undefined,
        status,
        page,
        pageSize,
      });
      json({ ok: true, recoveryProfile: X402_RECOVERY_PROFILE, ...result });
      return true;
    }

    const contractMatch = matchPath('/api/v1/labor-market/contracts/:id', path);
    if (method === 'GET' && contractMatch) {
      const ownerId = resolveOwnerId(req);
      if (!ownerId) {
        sendErr(json, 401, 'LABOR_AUTH_REQUIRED', 'Authentication is required to inspect a labor-market contract.');
        return true;
      }
      const contract = coordinator.getContract(contractMatch.id);
      if (!contract) {
        sendErr(json, 404, LABOR_MARKET_ERROR_CODES.CONTRACT_NOT_FOUND, `Contract "${contractMatch.id}" not found.`);
        return true;
      }
      json({ ok: true, contract });
      return true;
    }

    // All mutations require authenticated owner/principal identity.
    const ownerId = resolveOwnerId(req);
    if (!ownerId) {
      sendErr(json, 401, 'LABOR_AUTH_REQUIRED', 'Authentication is required for labor-market mutations.');
      return true;
    }

    const body = await readBody(req);
    if (body.__invalid_json === true) {
      sendErr(json, 400, LABOR_MARKET_ERROR_CODES.INVALID_INPUT, 'Request body is not valid JSON.');
      return true;
    }
    if (body.__body_too_large === true) {
      sendErr(json, 413, 'LABOR_BODY_TOO_LARGE', 'Request body exceeds maximum allowed size.');
      return true;
    }

    if (method === 'POST' && path === '/api/v1/labor-market/specialists') {
      const specialist = await coordinator.registerSpecialist(body as unknown as RegisterSpecialistInput);
      json({ ok: true, specialist }, 201);
      return true;
    }

    if (method === 'POST' && path === '/api/v1/labor-market/commitments') {
      const commitment = coordinator.registerCriteriaCommitment({
        commitmentEvidenceId: String(body.commitmentEvidenceId ?? ''),
        criteriaHash: String(body.criteriaHash ?? ''),
        verifierContractSha256: String(body.verifierContractSha256 ?? ''),
        committedBy: typeof body.committedBy === 'string' ? body.committedBy : ownerId,
        committedAt: typeof body.committedAt === 'string' ? body.committedAt : new Date().toISOString(),
        evidenceRef: String(body.evidenceRef ?? ''),
      });
      json({ ok: true, commitment }, 201);
      return true;
    }

    if (method === 'POST' && path === '/api/v1/labor-market/hire') {
      const hireInput: ProposeHireInput = {
        ...(body as unknown as ProposeHireInput),
        principalDid: typeof body.principalDid === 'string' && body.principalDid.trim() ? body.principalDid.trim() : ownerId,
        payerAvailableAssetAtomic: parseBigIntOpt(body.payerAvailableAssetAtomic),
        payerAvailableFeeAtomic:
          body.payerAvailableFeeAtomic !== undefined ? parseBigIntOpt(body.payerAvailableFeeAtomic) : undefined,
      };
      const contract = coordinator.proposeHire(hireInput);
      const httpStatus = contract.status === 'denied' ? 403 : contract.status === 'approval_pending' ? 202 : 201;
      json({ ok: contract.status !== 'denied', contract }, httpStatus);
      return true;
    }

    const approveMatch = matchPath('/api/v1/labor-market/contracts/:id/approve', path);
    if (method === 'POST' && approveMatch) {
      const contract = coordinator.approveHire({
        contractId: approveMatch.id,
        operationId: String(body.operationId ?? ''),
        decisionReceipt: body.decisionReceipt as Parameters<AgentLaborMarketCoordinator['approveHire']>[0]['decisionReceipt'],
      });
      json({ ok: true, contract });
      return true;
    }

    const fundMatch = matchPath('/api/v1/labor-market/contracts/:id/fund', path);
    if (method === 'POST' && fundMatch) {
      const contract = await coordinator.recordFundingObservation({
        ...(body as unknown as Omit<RecordFundingObservationInput, 'contractId'>),
        contractId: fundMatch.id,
      });
      json({ ok: true, contract });
      return true;
    }

    const settleMatch = matchPath('/api/v1/labor-market/contracts/:id/verify-and-settle', path);
    if (method === 'POST' && settleMatch) {
      const deliverableBytes =
        typeof body.deliverableBase64 === 'string'
          ? Buffer.from(body.deliverableBase64, 'base64')
          : undefined;
      const input: VerifyAndSettleInput = {
        contractId: settleMatch.id,
        operationId: String(body.operationId ?? ''),
        ...(deliverableBytes ? { deliverableBytes } : {}),
        ...(typeof body.deliverableSha256 === 'string' ? { deliverableSha256: body.deliverableSha256 } : {}),
        ...(typeof body.deliverableWorkspaceDir === 'string' ? { deliverableWorkspaceDir: body.deliverableWorkspaceDir } : {}),
        ...(typeof body.evidenceBundleId === 'string' ? { evidenceBundleId: body.evidenceBundleId } : {}),
        ...(body.verifierAttestation ? { verifierAttestation: body.verifierAttestation as VerifyAndSettleInput['verifierAttestation'] } : {}),
        ...(body.callerClaimedVerdict !== undefined ? { callerClaimedVerdict: body.callerClaimedVerdict } : {}),
        ...(typeof body.deliveredAt === 'string' ? { deliveredAt: body.deliveredAt } : {}),
      };
      const contract = await coordinator.verifyAndSettle(input);
      json({ ok: true, contract });
      return true;
    }

    const disputeMatch = matchPath('/api/v1/labor-market/contracts/:id/dispute', path);
    if (method === 'POST' && disputeMatch) {
      const contract = coordinator.openDispute({
        contractId: disputeMatch.id,
        operationId: String(body.operationId ?? ''),
        reason: String(body.reason ?? ''),
        evidenceBundleSha256: String(body.evidenceBundleSha256 ?? ''),
        decisionReceipt: body.decisionReceipt as Parameters<AgentLaborMarketCoordinator['openDispute']>[0]['decisionReceipt'],
      });
      json({ ok: true, contract });
      return true;
    }

    const resolveMatch = matchPath('/api/v1/labor-market/contracts/:id/resolve-dispute', path);
    if (method === 'POST' && resolveMatch) {
      const contract = await coordinator.resolveDispute({
        contractId: resolveMatch.id,
        operationId: String(body.operationId ?? ''),
        decision: body.decision as Parameters<AgentLaborMarketCoordinator['resolveDispute']>[0]['decision'],
        sellerSharePct: Number(body.sellerSharePct ?? 0),
        evidenceBundleSha256: String(body.evidenceBundleSha256 ?? ''),
        resolutionDigest: String(body.resolutionDigest ?? ''),
        authorityReceipts: Array.isArray(body.authorityReceipts) ? body.authorityReceipts : [],
      });
      json({ ok: true, contract });
      return true;
    }

    const recoveryMatch = matchPath('/api/v1/labor-market/contracts/:id/recovery-signal', path);
    if (method === 'POST' && recoveryMatch) {
      const contract = coordinator.applyX402RecoverySignal({
        ...(body as unknown as Omit<X402RecoverySignal, 'contractId'>),
        contractId: recoveryMatch.id,
      });
      json({ ok: true, contract });
      return true;
    }

    sendErr(json, 404, 'LABOR_MARKET_ROUTE_NOT_FOUND', `Unknown labor-market route: ${method} ${path}`);
    return true;
  } catch (err) {
    if (err instanceof LaborMarketError) {
      sendErr(json, httpStatusForError(err.code), err.code, err.message);
      return true;
    }
    sendErr(json, 500, 'LABOR_MARKET_INTERNAL_ERROR', (err as Error).message || 'Internal labor-market error.');
    return true;
  }
}
