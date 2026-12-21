// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Lobby HTTP routes for the Autonomous Agent Labor Market
 * (`packages/lobby-server/src/routes/labor-market-routes.ts` — Sprint `37.5.0` / `v5.7.0`).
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

import type { KeyObject } from 'node:crypto';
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
  resolveSimulationWorkspace?: (principalDid: string, contractId: string) => string | null;
  trustedApproverKeys?: ReadonlyArray<KeyObject | string>;
  trustedArbitratorKeys?: ReadonlyArray<KeyObject | string>;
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

    // Public specialist discovery conveys no rights over a private agreement.
    const ownerId = resolveOwnerId(req)?.trim();
    if (!ownerId) {
      sendErr(json, 401, 'LABOR_AUTH_REQUIRED', 'Authentication is required for this Labor Market operation.');
      return true;
    }
    const owned = (id: string) => {
      const record = coordinator.getContract(id);
      return record?.terms.principalDid === ownerId ? record : null;
    };
    const notFound = () => {
      sendErr(json, 404, LABOR_MARKET_ERROR_CODES.CONTRACT_NOT_FOUND, 'Contract not found.');
      return true;
    };

    if (method === 'GET' && path === '/api/v1/labor-market/contracts') {
      const page = Number(url.searchParams.get('page') ?? '1');
      const pageSize = Number(url.searchParams.get('pageSize') ?? url.searchParams.get('page_size') ?? '20');
      const status = (url.searchParams.get('status') ?? undefined) as LaborContractStatus | undefined;
      const result = coordinator.listContracts({
        principalDid: ownerId,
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
      const contract = owned(contractMatch.id);
      if (!contract) return notFound();
      json({ ok: true, contract });
      return true;
    }

    // A signed-in seller is not authority to launch a live rail. Write paths
    // here exercise synthetic agreements with a server-selected workspace.
    if (!deps.resolveSimulationWorkspace) {
      sendErr(json, 403, 'LABOR_BROWSE_ONLY', 'This Lobby supports Labor Market inspection only.');
      return true;
    }
    const action = matchPath('/api/v1/labor-market/contracts/:id/:action', path);
    if (action) {
      const target = owned(action.id);
      if (!target) return notFound();
      if (target.terms.settlementMode !== 'simulated') {
        sendErr(json, 409, LABOR_MARKET_ERROR_CODES.LIVE_TRANSPORT_UNAVAILABLE, 'Only simulated agreements can change here.');
        return true;
      }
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
      if (body.specialistDid !== ownerId) {
        sendErr(json, 403, 'LABOR_OWNER_REQUIRED', 'Only the specialist can register its listing.');
        return true;
      }
      const specialist = await coordinator.registerSpecialist(body as unknown as RegisterSpecialistInput);
      json({ ok: true, specialist }, 201);
      return true;
    }

    if (method === 'POST' && path === '/api/v1/labor-market/commitments') {
      const commitmentEvidenceId = String(body.commitmentEvidenceId ?? '');
      const existing = coordinator.getCriteriaCommitment(commitmentEvidenceId);
      if ((existing && existing.committedBy !== ownerId) || (body.committedBy !== undefined && body.committedBy !== ownerId)) {
        sendErr(json, 403, 'LABOR_OWNER_REQUIRED', 'The commitment must identify its author.');
        return true;
      }
      const commitment = coordinator.registerCriteriaCommitment({
        commitmentEvidenceId,
        criteriaHash: String(body.criteriaHash ?? ''),
        verifierContractSha256: String(body.verifierContractSha256 ?? ''),
        committedBy: ownerId,
        committedAt: typeof body.committedAt === 'string' ? body.committedAt : new Date().toISOString(),
        evidenceRef: String(body.evidenceRef ?? ''),
      });
      json({ ok: true, commitment }, 201);
      return true;
    }

    if (method === 'POST' && path === '/api/v1/labor-market/hire') {
      if (body.principalDid !== undefined && body.principalDid !== ownerId) {
        sendErr(json, 403, 'LABOR_OWNER_REQUIRED', 'Only the authenticated principal can propose its agreement.');
        return true;
      }
      if (body.parentContractId !== undefined &&
          (typeof body.parentContractId !== 'string' || !owned(body.parentContractId))) return notFound();
      if (body.settlementMode !== 'simulated') {
        sendErr(json, 409, LABOR_MARKET_ERROR_CODES.LIVE_TRANSPORT_UNAVAILABLE, 'Select an explicit simulation.');
        return true;
      }
      const hireInput: ProposeHireInput = {
        ...(body as unknown as ProposeHireInput),
        principalDid: ownerId,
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
        ...(deps.trustedApproverKeys ? { trustedApproverKeys: deps.trustedApproverKeys } : {}),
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
      const workspace = deps.resolveSimulationWorkspace(ownerId, settleMatch.id);
      if (!workspace || (body.deliverableWorkspaceDir !== undefined && body.deliverableWorkspaceDir !== workspace)) {
        sendErr(json, 403, 'LABOR_WORKSPACE_REQUIRED', 'An authorized simulation workspace is required.');
        return true;
      }
      const deliverableBytes =
        typeof body.deliverableBase64 === 'string'
          ? Buffer.from(body.deliverableBase64, 'base64')
          : undefined;
      const input: VerifyAndSettleInput = {
        contractId: settleMatch.id,
        operationId: String(body.operationId ?? ''),
        ...(deliverableBytes ? { deliverableBytes } : {}),
        ...(typeof body.deliverableSha256 === 'string' ? { deliverableSha256: body.deliverableSha256 } : {}),
        deliverableWorkspaceDir: workspace,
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
        ...(deps.trustedApproverKeys ? { trustedSigners: deps.trustedApproverKeys } : {}),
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
        ...(deps.trustedArbitratorKeys ? { trustedArbitratorKeys: deps.trustedArbitratorKeys } : {}),
      });
      json({ ok: true, contract });
      return true;
    }

    const recoveryMatch = matchPath('/api/v1/labor-market/contracts/:id/recovery-signal', path);
    if (method === 'POST' && recoveryMatch) {
      const contract = coordinator.applyX402RecoverySignal({
        ...(body as unknown as Omit<X402RecoverySignal, 'contractId'>),
        nowIso: undefined, observedAt: undefined,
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
