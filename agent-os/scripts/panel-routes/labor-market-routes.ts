// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Autonomous Agent Labor Market & Verifiable Model Provenance Cards
 * (`agent-os/scripts/panel-routes/labor-market-routes.ts` — Sprint `37.5.0` / `v5.7.0`).
 *
 * Routes:
 *   - `/api/v1/labor-market/*`
 *   - `POST /api/forge/provenance/preview`
 *   - `POST /api/forge/provenance/sign`         (operator-gated; hybrid Ed25519 + ML-DSA-65)
 *   - `POST /api/forge/provenance/:id/publish`  (operator-gated; SEPARATE publication receipt!)
 *   - `GET  /api/forge/provenance/cards`        (paginated `{ data, total, page, page_size }`)
 *   - `POST /api/forge/provenance/verify`       (requires real ML-DSA-65 PQ verification)
 *
 * Security invariants:
 *   - Hosted surface denied `403` strictly BEFORE `parseBody()`.
 *   - Loopback Origin/Host check on all non-GET mutations (`403`).
 *   - Paired-operator consent (`refuseWithoutOperator`) on every mutation.
 *   - Strict JSON (`400`) & body size (`413`).
 */

import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { computeVerifierContractSha256, type ExecutionSurface } from '@agent-os-protocol/protocol-core';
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
import {
  ModelProvenanceError,
  PROVENANCE_ERROR_CODES,
  computeModelProvenanceSummaryDigest,
  previewModelProvenanceSummary,
  publishModelProvenanceCard,
  signModelProvenanceCard,
  verifyModelProvenanceCard,
  withdrawModelProvenanceCard,
  type LocalModelProvenanceCard,
  type ModelProvenanceStore,
  type ModelProvenanceSummaryPayload,
  type PreviewModelProvenanceInput,
  type ProvenancePublicationStatus,
  type PreviewModelProvenanceResult,
} from '@agent-os/forge';
import { createMlDsa65Provider, generateMlDsa65KeyPair, type PqKeyPairBytes } from '@agent-os-protocol/pq-crypto';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import type { PanelRouteContext } from './types.js';

export const LABOR_MARKET_HOSTED_DENIED_CODE = 'LABOR_MARKET_HOSTED_DENIED' as const;
export const FORGE_PROVENANCE_HOSTED_DENIED_CODE = 'FORGE_PROVENANCE_HOSTED_DENIED' as const;
export const LABOR_MARKET_LOOPBACK_REQUIRED_CODE = 'LABOR_MARKET_LOOPBACK_REQUIRED' as const;

export interface LocalLaborMarketRouteDeps {
  getSurface?: () => ExecutionSurface;
  coordinator: AgentLaborMarketCoordinator;
  provenanceStore: ModelProvenanceStore;
  activeWorkspace?: string;
  workspaceProvenance?: (agentId: string, prior?: ModelProvenanceSummaryPayload) => Promise<PreviewModelProvenanceResult>;
  operator?: OperatorRequestCheck;
  trustedApproverKeys?: ReadonlyArray<KeyObject | string>;
  getTrustedApprovers?: () => ReadonlyArray<KeyObject | string>;
  getProvenanceApprovers?: () => ReadonlyArray<KeyObject | string>;
  /** Optional issuer signing keys; generated once per Panel process when unset. */
  issuerKeyPair?: { privateKey: KeyObject; publicKey: KeyObject };
  pqKeyPair?: PqKeyPairBytes;
}

const pqProvider = createMlDsa65Provider();
let processIssuerKp: { privateKey: KeyObject; publicKey: KeyObject } | null = null;
let processPqKp: PqKeyPairBytes | null = null;

function getIssuerKeyPair(deps: LocalLaborMarketRouteDeps) {
  if (deps.issuerKeyPair) return deps.issuerKeyPair;
  if (!processIssuerKp) processIssuerKp = generateKeyPairSync('ed25519');
  return processIssuerKp;
}

function getPqKeyPair(deps: LocalLaborMarketRouteDeps) {
  if (deps.pqKeyPair) return deps.pqKeyPair;
  if (!processPqKp) processPqKp = generateMlDsa65KeyPair();
  return processPqKp;
}

function sendErr(ctx: PanelRouteContext, status: number, code: string, error: string): void {
  ctx.sendJson(ctx.res, { ok: false, code, error }, status, ctx.req);
}

function httpStatusForLaborError(code: string): number {
  if (code === LABOR_MARKET_ERROR_CODES.CONTRACT_NOT_FOUND || code === LABOR_MARKET_ERROR_CODES.SPECIALIST_NOT_FOUND) return 404;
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

function parseBigIntOpt(v: unknown): bigint | null {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === 'string' && /^(0|[1-9]\d*)$/.test(v.trim())) return BigInt(v.trim());
  return null;
}

export async function handleLocalLaborMarketRoutes(
  ctx: PanelRouteContext,
  deps: LocalLaborMarketRouteDeps,
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute, url } = ctx;
  const isLabor = path.startsWith('/api/v1/labor-market');
  const isProvenance = path.startsWith('/api/forge/provenance');
  if (!isLabor && !isProvenance) return false;

  // Hosted surface denied STRICTLY BEFORE parseBody() or any state touch.
  const surface = deps.getSurface?.() ?? 'local';
  if (surface === 'hosted') {
    sendErr(
      ctx,
      403,
      isProvenance ? FORGE_PROVENANCE_HOSTED_DENIED_CODE : LABOR_MARKET_HOSTED_DENIED_CODE,
      isProvenance
        ? 'Local Forge provenance card routes are disabled on the hosted surface.'
        : 'Local Labor Market management is disabled on the hosted surface.',
    );
    return true;
  }

  // Loopback Origin / Host guard on every mutation.
  if (method !== 'GET' && !isAllowedLocalMutation(req)) {
    sendErr(ctx, 403, LABOR_MARKET_LOOPBACK_REQUIRED_CODE, 'Cross-origin or non-loopback requests are blocked.');
    return true;
  }

  const readJson = async (): Promise<Record<string, unknown>> => {
    const body = await parseBody(req);
    if (body.__invalid_json === true) {
      throw new LaborMarketError(LABOR_MARKET_ERROR_CODES.INVALID_INPUT, 'Request body is not valid JSON.');
    }
    if (body.__body_too_large === true) {
      throw Object.assign(new Error('Request body exceeds maximum allowed size.'), { statusCode: 413, code: 'BODY_TOO_LARGE' });
    }
    return body;
  };

  try {
    // ── Provenance Routes ──
    if (isProvenance) {
      const workspaceEvidence = async (id: unknown, prior?: ModelProvenanceSummaryPayload) => {
        if (!deps.workspaceProvenance || typeof id !== 'string' || !id.trim()) {
          throw new ModelProvenanceError(PROVENANCE_ERROR_CODES.INVALID_SUMMARY, 'Select a local agent ID.');
        }
        try {
          const rebuilt = await deps.workspaceProvenance(id.trim(), prior);
          if (prior && rebuilt.summaryDigest !== computeModelProvenanceSummaryDigest(prior)) throw new Error('Changed');
          return rebuilt;
        } catch {
          throw new ModelProvenanceError(PROVENANCE_ERROR_CODES.INVALID_SUMMARY,
            'No matching approved generation, serving artifact, evaluation and inference receipt. Refresh the preview.');
        }
      };
      if (method === 'GET' && path === '/api/forge/provenance/cards') {
        const page = Number(url.searchParams.get('page') ?? '1');
        const pageSize = Number(url.searchParams.get('pageSize') ?? url.searchParams.get('page_size') ?? '20');
        const statusParam = url.searchParams.get('publicationStatus') as ProvenancePublicationStatus | null;
        const result = deps.provenanceStore.list({
          publicationStatus: statusParam === 'draft' || statusParam === 'published' || statusParam === 'withdrawn' ? statusParam : undefined,
          page,
          pageSize,
        });
        sendJson(res, { ok: true, storeCacheVersion: deps.provenanceStore.getCacheVersion(), ...result }, 200, req);
        return true;
      }

      if (method === 'POST' && path === '/api/forge/provenance/preview') {
        const body = await readJson();
        if ('workspaceRecord' in body || body.evidenceLevel === 'workspace_verified') {
          sendErr(ctx, 400, PROVENANCE_ERROR_CODES.INVALID_SUMMARY, 'Supply a workspaceAgentId instead of client measurements.');
          return true;
        }
        if ('workspaceAgentId' in body && deps.operator && await refuseWithoutOperator(ctx, deps.operator, 'forge-provenance-preview')) return true;
        const preview = 'workspaceAgentId' in body
          ? await workspaceEvidence(body.workspaceAgentId)
          : previewModelProvenanceSummary(body as unknown as PreviewModelProvenanceInput);
        sendJson(res, { ok: true, ...preview }, 200, req);
        return true;
      }

      if (method === 'POST' && path === '/api/forge/provenance/verify') {
        const body = await readJson();
        const card = body.card as LocalModelProvenanceCard;
        const result = await verifyModelProvenanceCard(card, {
          pqProvider,
          trustedIssuerPublicKeyPems: Array.isArray(body.trustedIssuerPublicKeyPems)
            ? body.trustedIssuerPublicKeyPems.map(String)
            : undefined,
          trustedPqKeyHashes: Array.isArray(body.trustedPqKeyHashes)
            ? body.trustedPqKeyHashes.map(String)
            : undefined,
        });
        const local = card?.summary?.cardId ? deps.provenanceStore.get(card.summary.cardId) : undefined;
        const known = local && local.summaryDigest === card.summaryDigest &&
          local.signatureBase64Url === card.signatureBase64Url &&
          local.pqCosignature?.signatureBase64Url === card.pqCosignature?.signatureBase64Url;
        const withdrawnRejected = card?.publicationStatus === 'withdrawn' || (known && local?.publicationStatus === 'withdrawn');
        const effectiveValid = result.valid && !withdrawnRejected;
        // Signature integrity does not establish generation or publication evidence.
        const independentlyPinned = Array.isArray(body.trustedIssuerPublicKeyPems) && body.trustedIssuerPublicKeyPems.length > 0 &&
          Array.isArray(body.trustedPqKeyHashes) && body.trustedPqKeyHashes.length > 0;
        const evidenceLevel = effectiveValid && (known || independentlyPinned) ? card.summary.evidenceLevel ?? 'unverified' : 'unverified';
        sendJson(res, {
          ok: effectiveValid,
          ...result,
          valid: effectiveValid,
          ...(withdrawnRejected ? { code: PROVENANCE_ERROR_CODES.ALREADY_WITHDRAWN, reason: 'Card has been withdrawn.' } : {}),
          evidenceLevel,
          issuerPublicKeyPem: card?.issuerPublicKeyPem,
          publicationStatus: known ? local!.publicationStatus : 'unverified',
          issuerPinned: effectiveValid && independentlyPinned,
          expiresAt: card?.summary?.expiresAt,
          withdrawnAt: card?.withdrawnAt,
          storeCacheVersion: deps.provenanceStore.getCacheVersion(),
        }, effectiveValid ? 200 : 400, req);
        return true;
      }

      if (method === 'POST' && path === '/api/forge/provenance/sign') {
        if (deps.operator && (await refuseWithoutOperator(ctx, deps.operator, 'forge-provenance-sign'))) {
          return true;
        }
        const body = await readJson();
        const summary = body.summary as ModelProvenanceSummaryPayload;
        if (summary?.evidenceLevel === 'workspace_verified') await workspaceEvidence(body.workspaceAgentId, summary);
        const trustedApproverKeys = deps.getProvenanceApprovers?.() ?? deps.trustedApproverKeys;
        if (!trustedApproverKeys?.length) {
          sendErr(ctx, 403, PROVENANCE_ERROR_CODES.SIGN_RECEIPT_INVALID, 'Configure a trusted local approver before signing.');
          return true;
        }
        const issuerKp = getIssuerKeyPair(deps);
        const pqKp = getPqKeyPair(deps);
        const card = await signModelProvenanceCard({
          summary,
          decisionReceipt: body.decisionReceipt as Parameters<typeof signModelProvenanceCard>[0]['decisionReceipt'],
          trustedApproverKeys,
          issuerPrivateKey: issuerKp.privateKey,
          issuerPublicKey: issuerKp.publicKey,
          pq: {
            provider: pqProvider,
            privateKey: pqKp.secretKey,
            publicKey: pqKp.publicKey,
          },
        });
        deps.provenanceStore.save(card);
        sendJson(res, { ok: true, card }, 201, req);
        return true;
      }

      const pubMatch = matchRoute('/api/forge/provenance/:id/publish', path);
      if (method === 'POST' && pubMatch) {
        if (deps.operator && (await refuseWithoutOperator(ctx, deps.operator, 'forge-provenance-publish'))) {
          return true;
        }
        const existing = deps.provenanceStore.get(pubMatch.id);
        if (!existing) {
          sendErr(ctx, 404, PROVENANCE_ERROR_CODES.CARD_NOT_FOUND, `Provenance card "${pubMatch.id}" not found.`);
          return true;
        }
        const body = await readJson();
        const integrity = await verifyModelProvenanceCard(existing, { pqProvider });
        if (!integrity.valid) {
          sendErr(ctx, 409, integrity.code ?? PROVENANCE_ERROR_CODES.SIGNATURE_INVALID, 'The stored card could not be verified.');
          return true;
        }
        const trustedApproverKeys = deps.getProvenanceApprovers?.() ?? deps.trustedApproverKeys;
        if (!trustedApproverKeys?.length) {
          sendErr(ctx, 403, PROVENANCE_ERROR_CODES.PUBLISH_RECEIPT_INVALID, 'Configure a trusted local approver before publishing.');
          return true;
        }
        if (existing.summary.evidenceLevel === 'workspace_verified') await workspaceEvidence(body.workspaceAgentId, existing.summary);
        const published = publishModelProvenanceCard({
          card: existing,
          publicationReceipt: body.publicationReceipt as Parameters<typeof publishModelProvenanceCard>[0]['publicationReceipt'],
          trustedApproverKeys,
          ...(typeof body.destination === 'string' && body.destination.trim() ? { destination: body.destination } : {}),
        });
        deps.provenanceStore.save(published);
        sendJson(res, { ok: true, card: published, storeCacheVersion: deps.provenanceStore.getCacheVersion() }, 200, req);
        return true;
      }

      const withdrawMatch = matchRoute('/api/forge/provenance/:id/withdraw', path);
      if (method === 'POST' && withdrawMatch) {
        if (deps.operator && (await refuseWithoutOperator(ctx, deps.operator, 'forge-provenance-withdraw'))) {
          return true;
        }
        const existing = deps.provenanceStore.get(withdrawMatch.id);
        if (!existing) {
          sendErr(ctx, 404, PROVENANCE_ERROR_CODES.CARD_NOT_FOUND, `Provenance card "${withdrawMatch.id}" not found.`);
          return true;
        }
        const body = await readJson();
        const integrity = await verifyModelProvenanceCard(existing, { pqProvider, nowIso: existing.summary.issuedAt });
        if (!integrity.valid) {
          sendErr(ctx, 409, integrity.code ?? PROVENANCE_ERROR_CODES.SIGNATURE_INVALID, 'The stored card could not be verified.');
          return true;
        }
        const trustedApproverKeys = deps.getProvenanceApprovers?.() ?? deps.trustedApproverKeys;
        if (!trustedApproverKeys?.length) {
          sendErr(ctx, 403, PROVENANCE_ERROR_CODES.WITHDRAW_RECEIPT_INVALID, 'Configure a trusted local approver before withdrawing.');
          return true;
        }
        const withdrawn = withdrawModelProvenanceCard({
          card: existing,
          withdrawalReceipt: body.withdrawalReceipt as Parameters<typeof withdrawModelProvenanceCard>[0]['withdrawalReceipt'],
          trustedApproverKeys,
          reason: String(body.reason ?? ''),
        });
        deps.provenanceStore.save(withdrawn);
        sendJson(res, { ok: true, card: withdrawn, storeCacheVersion: deps.provenanceStore.getCacheVersion() }, 200, req);
        return true;
      }

      sendErr(ctx, 404, 'FORGE_PROVENANCE_ROUTE_NOT_FOUND', `Unknown provenance route: ${method} ${path}`);
      return true;
    }

    // ── Labor Market Routes ──
    if (method === 'GET' && path === '/api/v1/labor-market/specialists') {
      const page = Number(url.searchParams.get('page') ?? '1');
      const pageSize = Number(url.searchParams.get('pageSize') ?? url.searchParams.get('page_size') ?? '20');
      const minScoreRaw = url.searchParams.get('minReputationScore');
      const result = deps.coordinator.listSpecialists({
        query: url.searchParams.get('query') ?? undefined,
        capability: url.searchParams.get('capability') ?? undefined,
        network: url.searchParams.get('network') ?? undefined,
        assetId: url.searchParams.get('assetId') ?? undefined,
        jobDefinitionId: url.searchParams.get('jobDefinitionId') ?? undefined,
        minReputationScore: minScoreRaw ? Number(minScoreRaw) : undefined,
        page,
        pageSize,
      });
      sendJson(res, { ok: true, recoveryProfile: X402_RECOVERY_PROFILE, ...result }, 200, req);
      return true;
    }

    if (method === 'GET' && path === '/api/v1/labor-market/contracts') {
      const page = Number(url.searchParams.get('page') ?? '1');
      const pageSize = Number(url.searchParams.get('pageSize') ?? url.searchParams.get('page_size') ?? '20');
      const status = (url.searchParams.get('status') ?? undefined) as LaborContractStatus | undefined;
      const result = deps.coordinator.listContracts({
        budgetId: url.searchParams.get('budgetId') ?? undefined,
        status,
        page,
        pageSize,
      });
      sendJson(res, { ok: true, recoveryProfile: X402_RECOVERY_PROFILE, ...result }, 200, req);
      return true;
    }

    const contractMatch = matchRoute('/api/v1/labor-market/contracts/:id', path);
    if (method === 'GET' && contractMatch) {
      const contract = deps.coordinator.getContract(contractMatch.id);
      if (!contract) {
        sendErr(ctx, 404, LABOR_MARKET_ERROR_CODES.CONTRACT_NOT_FOUND, `Contract "${contractMatch.id}" not found.`);
        return true;
      }
      sendJson(res, { ok: true, contract }, 200, req);
      return true;
    }

    // All Labor Market mutations require paired operator consent.
    if (deps.operator && (await refuseWithoutOperator(ctx, deps.operator, 'labor-market-mutation'))) {
      return true;
    }
    const body = await readJson();

    const targetId = path.match(/^\/api\/v1\/labor-market\/contracts\/([^/]+)\//)?.[1];
    const target = targetId && deps.coordinator.getContract(decodeURIComponent(targetId));
    if ((target && target.terms.settlementMode !== 'simulated') ||
        (path === '/api/v1/labor-market/hire' && body.settlementMode !== 'simulated')) {
      sendErr(ctx, 409, LABOR_MARKET_ERROR_CODES.LIVE_TRANSPORT_UNAVAILABLE, 'Only explicit simulations are available here.');
      return true;
    }
    // Local simulation still uses the Panel clock and the operator's selected workspace.
    delete body.nowIso;
    delete body.observedAt;
    delete body.deliveredAt;
    delete body.finalizedAt;
    delete body.committedAt;

    if (method === 'POST' && path === '/api/v1/labor-market/specialists') {
      const specialist = await deps.coordinator.registerSpecialist(body as unknown as RegisterSpecialistInput);
      sendJson(res, { ok: true, specialist }, 201, req);
      return true;
    }

    if (method === 'POST' && path === '/api/v1/labor-market/commitments') {
      const commitment = deps.coordinator.registerCriteriaCommitment({
        commitmentEvidenceId: String(body.commitmentEvidenceId ?? ''),
        criteriaHash: String(body.criteriaHash ?? ''),
        verifierContractSha256: String(body.verifierContractSha256 ?? ''),
        committedBy: typeof body.committedBy === 'string' ? body.committedBy : '',
        committedAt: new Date().toISOString(),
        evidenceRef: String(body.evidenceRef ?? ''),
      });
      sendJson(res, { ok: true, commitment }, 201, req);
      return true;
    }

    if (method === 'POST' && path === '/api/v1/labor-market/hire') {
      const hireInput: ProposeHireInput = {
        ...(body as unknown as ProposeHireInput),
        payerAvailableAssetAtomic: parseBigIntOpt(body.payerAvailableAssetAtomic),
        payerAvailableFeeAtomic:
          body.payerAvailableFeeAtomic !== undefined ? parseBigIntOpt(body.payerAvailableFeeAtomic) : undefined,
      };
      // A mismatched commitment can never satisfy the subsequent timing check.
      // Reject it before a local operator reserves funds in the simulation.
      const commitment = typeof body.commitmentEvidenceId === 'string'
        ? deps.coordinator.getCriteriaCommitment(body.commitmentEvidenceId) : null;
      if (!commitment || typeof body.principalDid !== 'string' || commitment.committedBy !== body.principalDid.trim() ||
          typeof body.criteriaHash !== 'string' || commitment.criteriaHash !== body.criteriaHash.trim().toLowerCase() ||
          !hireInput.verifierContract?.id || commitment.verifierContractSha256 !== computeVerifierContractSha256(hireInput.verifierContract)) {
        sendErr(ctx, 400, LABOR_MARKET_ERROR_CODES.INVALID_INPUT, 'Register matching criteria for this principal and verifier before proposing a hire.');
        return true;
      }
      const contract = deps.coordinator.proposeHire(hireInput);
      const httpStatus = contract.status === 'denied' ? 403 : contract.status === 'approval_pending' ? 202 : 201;
      sendJson(res, { ok: contract.status !== 'denied', contract }, httpStatus, req);
      return true;
    }

    const approveMatch = matchRoute('/api/v1/labor-market/contracts/:id/approve', path);
    if (method === 'POST' && approveMatch) {
      const trustedApproverKeys = deps.getTrustedApprovers?.() ?? deps.trustedApproverKeys;
      const contract = deps.coordinator.approveHire({
        contractId: approveMatch.id,
        operationId: String(body.operationId ?? ''),
        decisionReceipt: body.decisionReceipt as Parameters<AgentLaborMarketCoordinator['approveHire']>[0]['decisionReceipt'],
        trustedApproverKeys,
      });
      sendJson(res, { ok: true, contract }, 200, req);
      return true;
    }

    const fundMatch = matchRoute('/api/v1/labor-market/contracts/:id/fund', path);
    if (method === 'POST' && fundMatch) {
      const contract = await deps.coordinator.recordFundingObservation({
        ...(body as unknown as Omit<RecordFundingObservationInput, 'contractId'>),
        contractId: fundMatch.id,
      });
      sendJson(res, { ok: true, contract }, 200, req);
      return true;
    }

    const settleMatch = matchRoute('/api/v1/labor-market/contracts/:id/verify-and-settle', path);
    if (method === 'POST' && settleMatch) {
      const deliverableBytes =
        typeof body.deliverableBase64 === 'string'
          ? Buffer.from(body.deliverableBase64, 'base64')
          : undefined;
      if (body.deliverableWorkspaceDir && body.deliverableWorkspaceDir !== deps.activeWorkspace) {
        sendErr(ctx, 403, 'LABOR_WORKSPACE_REQUIRED', 'Select the active workspace before verifying a delivery.');
        return true;
      }
      const input: VerifyAndSettleInput = {
        contractId: settleMatch.id,
        operationId: String(body.operationId ?? ''),
        ...(deliverableBytes ? { deliverableBytes } : {}),
        ...(typeof body.deliverableSha256 === 'string' ? { deliverableSha256: body.deliverableSha256 } : {}),
        ...((body.verifyActiveWorkspace === true || body.deliverableWorkspaceDir) && deps.activeWorkspace
          ? { deliverableWorkspaceDir: deps.activeWorkspace } : {}),
        trustedAttestationKeys: deps.getTrustedApprovers?.() ?? deps.trustedApproverKeys,
        ...(typeof body.evidenceBundleId === 'string' ? { evidenceBundleId: body.evidenceBundleId } : {}),
        ...(body.verifierAttestation ? { verifierAttestation: body.verifierAttestation as VerifyAndSettleInput['verifierAttestation'] } : {}),
        ...(body.callerClaimedVerdict !== undefined ? { callerClaimedVerdict: body.callerClaimedVerdict } : {}),
        ...(typeof body.deliveredAt === 'string' ? { deliveredAt: body.deliveredAt } : {}),
      };
      const contract = await deps.coordinator.verifyAndSettle(input);
      sendJson(res, { ok: true, contract }, 200, req);
      return true;
    }

    const disputeMatch = matchRoute('/api/v1/labor-market/contracts/:id/dispute', path);
    if (method === 'POST' && disputeMatch) {
      const trustedSigners = deps.getTrustedApprovers?.() ?? deps.trustedApproverKeys;
      const contract = deps.coordinator.openDispute({
        contractId: disputeMatch.id,
        operationId: String(body.operationId ?? ''),
        reason: String(body.reason ?? ''),
        evidenceBundleSha256: String(body.evidenceBundleSha256 ?? ''),
        decisionReceipt: body.decisionReceipt as Parameters<AgentLaborMarketCoordinator['openDispute']>[0]['decisionReceipt'],
        trustedSigners,
      });
      sendJson(res, { ok: true, contract }, 200, req);
      return true;
    }

    const resolveMatch = matchRoute('/api/v1/labor-market/contracts/:id/resolve-dispute', path);
    if (method === 'POST' && resolveMatch) {
      // Never allow a caller payload to override or clear server-configured trusted arbitrator keys.
      const trustedArbitratorKeys = deps.getTrustedApprovers?.() ?? deps.trustedApproverKeys;
      const contract = await deps.coordinator.resolveDispute({
        contractId: resolveMatch.id,
        operationId: String(body.operationId ?? ''),
        decision: body.decision as Parameters<AgentLaborMarketCoordinator['resolveDispute']>[0]['decision'],
        sellerSharePct: Number(body.sellerSharePct ?? 0),
        evidenceBundleSha256: String(body.evidenceBundleSha256 ?? ''),
        resolutionDigest: String(body.resolutionDigest ?? ''),
        authorityReceipts: Array.isArray(body.authorityReceipts) ? body.authorityReceipts : [],
        trustedArbitratorKeys,
      });
      sendJson(res, { ok: true, contract }, 200, req);
      return true;
    }

    const recoveryMatch = matchRoute('/api/v1/labor-market/contracts/:id/recovery-signal', path);
    if (method === 'POST' && recoveryMatch) {
      const contract = deps.coordinator.applyX402RecoverySignal({
        ...(body as unknown as Omit<X402RecoverySignal, 'contractId'>),
        contractId: recoveryMatch.id,
      });
      sendJson(res, { ok: true, contract }, 200, req);
      return true;
    }

    sendErr(ctx, 404, 'LABOR_MARKET_ROUTE_NOT_FOUND', `Unknown labor-market route: ${method} ${path}`);
    return true;
  } catch (err) {
    if (err instanceof LaborMarketError) {
      sendErr(ctx, httpStatusForLaborError(err.code), err.code, err.message);
      return true;
    }
    if (err instanceof ModelProvenanceError) {
      const status = err.code === PROVENANCE_ERROR_CODES.CARD_NOT_FOUND
        ? 404
        : err.code === PROVENANCE_ERROR_CODES.ALREADY_PUBLISHED ||
            err.code === PROVENANCE_ERROR_CODES.ALREADY_WITHDRAWN ||
            err.code === PROVENANCE_ERROR_CODES.CARD_CONFLICT
          ? 409
          : err.code === PROVENANCE_ERROR_CODES.STORE_UNAVAILABLE
            ? 503
            : err.code === PROVENANCE_ERROR_CODES.PRIVATE_DATA_LEAK || err.code === PROVENANCE_ERROR_CODES.INVALID_SUMMARY
            ? 400
            : 403;
      sendErr(ctx, status, err.code, err.message);
      return true;
    }
    const statusCode = (err as { statusCode?: number }).statusCode ?? 500;
    const code = (err as { code?: string }).code ?? 'LABOR_MARKET_INTERNAL_ERROR';
    sendErr(ctx, statusCode, code, (err as Error).message || 'Internal error.');
    return true;
  }
}
