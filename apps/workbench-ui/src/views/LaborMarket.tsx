// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Briefcase, RefreshCw, ShieldAlert } from 'lucide-react';
import {
  OPERATOR_PAIR_PATH,
  approveLaborMarketHire,
  describeApiError,
  extractErrorMessage,
  getOperatorStatus,
  listLaborMarketContracts,
  listLaborMarketSpecialists,
  listModelProvenanceCards,
  openLaborContractDispute,
  previewModelProvenanceCard,
  proposeLaborMarketHire,
  publishModelProvenanceCardApi,
  recordLaborMarketFunding,
  registerLaborMarketCommitment,
  resolveLaborContractDispute,
  sendLaborContractRecoverySignal,
  signModelProvenanceCardApi,
  verifyAndSettleLaborContract,
  verifyModelProvenanceCardApi,
  withdrawModelProvenanceCardApi,
  type LaborContractView,
  type ModelProvenanceCardView,
  type PaginatedResponse,
  type SpecialistListingView,
} from '../api';
import { toast } from '../components/Toast';

const SHA256_RE = /^[a-f0-9]{64}$/i;
const ALL_ZERO_SHA256_RE = /^0{64}$/;

function isValidNonPlaceholderSha256(value: string): boolean {
  const trimmed = value.trim();
  return SHA256_RE.test(trimmed) && !ALL_ZERO_SHA256_RE.test(trimmed);
}

function makeOperationId(prefix: string): string {
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 12)
    : Math.random().toString(16).slice(2, 14);
  return `${prefix}_${rand}`;
}

interface RecordsProps<T> {
  title: string;
  read: (page: number, signal: AbortSignal) => Promise<PaginatedResponse<T>>;
  refreshKey?: number;
  onPageLoaded?: (response: PaginatedResponse<T>) => void;
  children: (item: T) => ReactNode;
}

// Independent requests keep contracts visible even if a card store needs repair.
// Invalidate the previous result when reloading so it cannot look current on failure.
function Records<T>({ title, read, refreshKey = 0, onPageLoaded, children }: RecordsProps<T>) {
  const [page, setPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<PaginatedResponse<T> | null>(null);
  const [error, setError] = useState('');
  const loading = !result && !error;

  useEffect(() => {
    const request = new AbortController();
    void read(page, request.signal).then((response) => {
      if (request.signal.aborted) return;
      const { data, total, page_size } = response;
      if (!response.ok || !Array.isArray(data) || !Number.isSafeInteger(total) || total < 0 ||
          !Number.isSafeInteger(page_size) || page_size < 1 || response.page !== page) {
        throw new Error('Invalid page of records.');
      }
      const last = Math.max(1, Math.ceil(total / page_size));
      if (page > last) {
        setPage(last);
      } else {
        setResult(response);
        onPageLoaded?.(response);
      }
    }).catch((err: unknown) => {
      if (request.signal.aborted) return;
      const message = describeApiError(err);
      setError(message);
      toast.error(title + ': ' + message);
    });
    return () => request.abort();
  }, [read, page, refresh, refreshKey, title, onPageLoaded]);

  function load(next: number) {
    setError('');
    setResult(null);
    setPage(next);
    setRefresh((value) => value + 1);
  }

  const pages = result ? Math.max(1, Math.ceil(result.total / result.page_size)) : 1;
  return (
    <section aria-label={title} className="wb-card space-y-3 p-4 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">{title}</h3>
        <button type="button" className="wb-btn focus-visible:outline focus-visible:outline-2" aria-label={'Refresh ' + title} disabled={loading} onClick={() => load(page)}>
          <RefreshCw size={14} aria-hidden="true" /> Refresh
        </button>
      </div>
      <p role="status" aria-live="polite" className="text-xs">
        <span className="sr-only">{title}. </span>
        {error ? 'Unavailable. ' + error : !result ? 'Loading…' : result.total === 0 ? 'No records.' :
          result.total + (result.total === 1 ? ' record' : ' records') + ' · Page ' + page + ' of ' + pages}
      </p>
      {result && result.data.length > 0 && <ul className="space-y-3">{result.data.map(children)}</ul>}
      {pages > 1 && (
        <div className="flex gap-2">
          <button type="button" className="wb-btn focus-visible:outline focus-visible:outline-2" disabled={page <= 1} onClick={() => load(page - 1)}
            aria-label={'Previous page of ' + title}>Previous</button>
          <button type="button" className="wb-btn focus-visible:outline focus-visible:outline-2" disabled={page >= pages} onClick={() => load(page + 1)}
            aria-label={'Next page of ' + title}>Next</button>
        </div>
      )}
    </section>
  );
}

type ContractActionTab = 'approve' | 'fund' | 'verify' | 'dispute' | 'resolve' | 'recovery';

export function LaborMarket() {
  const [paired, setPaired] = useState<boolean | null>(null);
  const [specialists, setSpecialists] = useState<SpecialistListingView[]>([]);
  const [contracts, setContracts] = useState<LaborContractView[]>([]);
  const [refreshTick, setRefreshTick] = useState(0);

  const [selectedSpecialistDid, setSelectedSpecialistDid] = useState('');
  const [selectedContractId, setSelectedContractId] = useState('');
  const [activeTab, setActiveTab] = useState<ContractActionTab>('approve');

  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [actionError, setActionError] = useState('');

  // Stable operation IDs per draft intent prevent double-submit side effects.
  const opIdsRef = useRef<Record<string, string>>({});
  function stableOpId(key: string, prefix: string): string {
    if (!opIdsRef.current[key]) opIdsRef.current[key] = makeOperationId(prefix);
    return opIdsRef.current[key];
  }
  function resetOpId(key: string): void {
    delete opIdsRef.current[key];
  }

  // Criteria commitment form state
  const [cmtId, setCmtId] = useState('');
  const [cmtCriteriaHash, setCmtCriteriaHash] = useState('');
  const [cmtVerifierSha, setCmtVerifierSha] = useState('');
  const [cmtEvidenceRef, setCmtEvidenceRef] = useState('');

  // Propose hire form state
  const [hirePurchaseId, setHirePurchaseId] = useState('');
  const [hirePrincipalDid, setHirePrincipalDid] = useState('');
  const [hireTaskSpec, setHireTaskSpec] = useState('');
  const [hireNetwork, setHireNetwork] = useState('ccd:testnet');
  const [hireAssetId, setHireAssetId] = useState('CCD');
  const [hireBudgetAtomic, setHireBudgetAtomic] = useState('');
  const [assetBalance, setAssetBalance] = useState('');
  const [feeBalance, setFeeBalance] = useState('');
  const [hireExpiry, setHireExpiry] = useState('');
  const [arbiterIds, setArbiterIds] = useState('');
  const [quorum, setQuorum] = useState('');
  const [hireFeeAtomic, setHireFeeAtomic] = useState('0');
  const [hireCriteriaHash, setHireCriteriaHash] = useState('');
  const [hireCommitmentId, setHireCommitmentId] = useState('');
  const [hireSettlementPath, setHireSettlementPath] = useState<'escrow_funding' | 'immediate_x402'>('escrow_funding');
  const [hireParentContractId, setHireParentContractId] = useState('');
  const [hirePolicyJson, setHirePolicyJson] = useState('');
  const [hireVerifierJson, setHireVerifierJson] = useState('');

  // Contract action form states
  const [approveReceiptJson, setApproveReceiptJson] = useState('');
  const [fundOutcome, setFundOutcome] = useState<'pending_finality' | 'confirmed' | 'uncertain' | 'confirmed_absent' | 'failed'>('confirmed');
  const [fundLockRef, setFundLockRef] = useState('');
  const [verifyDeliverableSha, setVerifyDeliverableSha] = useState('');
  const [verifyActiveWorkspace, setVerifyActiveWorkspace] = useState(false);
  const [disputeReason, setDisputeReason] = useState('');
  const [disputeEvidenceSha, setDisputeEvidenceSha] = useState('');
  const [disputeReceiptJson, setDisputeReceiptJson] = useState('');
  const [resolveDecision, setResolveDecision] = useState<'refund_buyer' | 'release_seller' | 'partial_settlement'>('refund_buyer');
  const [resolveSellerPct, setResolveSellerPct] = useState('0');
  const [resolveEvidenceSha, setResolveEvidenceSha] = useState('');
  const [resolveDigest, setResolveDigest] = useState('');
  const [resolveReceiptsJson, setResolveReceiptsJson] = useState('[]');
  const [recoveryHttpStatus, setRecoveryHttpStatus] = useState<'409' | '503' | '202'>('409');
  const [recoveryRetryAfter, setRecoveryRetryAfter] = useState('');

  // Model provenance lifecycle state
  const [provCards, setProvCards] = useState<ModelProvenanceCardView[]>([]);
  const [selectedCardId, setSelectedCardId] = useState('');
  const [workspaceAgentId, setWorkspaceAgentId] = useState('');
  const [provPreviewJson, setProvPreviewJson] = useState('');
  const [provPreviewDigest, setProvPreviewDigest] = useState('');
  const [provSignReceiptJson, setProvSignReceiptJson] = useState('');
  const [provPubDest, setProvPubDest] = useState('');
  const [provPubReceiptJson, setProvPubReceiptJson] = useState('');
  const [provWithdrawReason, setProvWithdrawReason] = useState('');
  const [provWithdrawReceiptJson, setProvWithdrawReceiptJson] = useState('');
  const [provVerifyResult, setProvVerifyResult] = useState('');

  useEffect(() => { setProvVerifyResult(''); setProvPubReceiptJson(''); setProvWithdrawReceiptJson(''); }, [selectedCardId, refreshTick]);

  const onProvenanceLoaded = useCallback((page: PaginatedResponse<ModelProvenanceCardView>) => {
    setProvCards(page.data);
    setSelectedCardId((prev) => page.data.some(c => c.summary.cardId === prev) ? prev : page.data[0]?.summary.cardId || '');
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    void getOperatorStatus(ac.signal)
      .then((st) => setPaired(st.paired))
      .catch(() => setPaired(null));
    return () => ac.abort();
  }, [refreshTick]);

  const onSpecialistsLoaded = useCallback((page: PaginatedResponse<SpecialistListingView>) => {
    setSpecialists(page.data);
    setSelectedSpecialistDid((prev) => page.data.some(s => s.specialistDid === prev) ? prev : page.data[0]?.specialistDid || '');
  }, []);

  const onContractsLoaded = useCallback((page: PaginatedResponse<LaborContractView>) => {
    setContracts(page.data);
    setSelectedContractId((prev) => page.data.some(c => c.contractId === prev) ? prev : page.data[0]?.contractId || '');
  }, []);

  const selectedContract = contracts.find((c) => c.contractId === selectedContractId) ?? null;
  const hasPendingDisposition = !selectedContract || Boolean(selectedContract.pendingDisposition) ||
    selectedContract.terms.settlementMode !== 'simulated' || Boolean(selectedContract.finalDisposition);

  async function runAction(label: string, fn: () => Promise<void | LaborContractView>) {
    setSaving(true);
    setActionError('');
    setStatusMessage('');
    try {
      const result = await fn();
      const message = result
        ? `Simulation · ${result.status} · Payment ${result.paymentObservation} · Delivery ${result.fulfillmentObservation}${result.nextPermittedAction ? ' · ' + result.nextPermittedAction : ''}`
        : `${label} completed.`;
      setStatusMessage(message);
      if (!result || result.finalDisposition) toast.success(message);
      if (label !== 'Verify provenance card') setRefreshTick((t) => t + 1);
    } catch (err: unknown) {
      const message = describeApiError(err);
      setActionError(message);
      setRefreshTick(t => t + 1);
      toast.error(`${label}: ${message}`);
    } finally {
      setSaving(false);
    }
  }

  async function submitCommitment(e: FormEvent) {
    e.preventDefault();
    if (!hirePrincipalDid.trim() || !cmtId.trim() || !cmtEvidenceRef.trim()) {
      setActionError('Principal DID, commitment evidence ID and reference are required.');
      return;
    }
    if (!isValidNonPlaceholderSha256(cmtCriteriaHash) || !isValidNonPlaceholderSha256(cmtVerifierSha)) {
      setActionError('Criteria hash and verifier SHA-256 must be valid non-placeholder 64-hex digests.');
      return;
    }
    await runAction('Register criteria commitment', async () => {
      await registerLaborMarketCommitment({
        commitmentEvidenceId: cmtId.trim(),
        committedBy: hirePrincipalDid.trim(),
        criteriaHash: cmtCriteriaHash.trim().toLowerCase(),
        verifierContractSha256: cmtVerifierSha.trim().toLowerCase(),
        evidenceRef: cmtEvidenceRef.trim(),
      });
      setHireCommitmentId(cmtId.trim());
      setHireCriteriaHash(cmtCriteriaHash.trim().toLowerCase());
    });
  }

  async function submitHire(e: FormEvent) {
    e.preventDefault();
    if (!selectedSpecialistDid) {
      setActionError('Select an authorized specialist from the server list.');
      return;
    }
    if (!isValidNonPlaceholderSha256(hireCriteriaHash)) {
      setActionError('Criteria hash must be a valid non-placeholder 64-hex SHA-256 digest.');
      return;
    }
    if (!hirePurchaseId.trim() || !hirePrincipalDid.trim() || !hireTaskSpec.trim() || !hireBudgetAtomic.trim()) {
      setActionError('Purchase ID, principal DID, task spec, and atomic budget are required.');
      return;
    }
    let spendPolicy: unknown;
    let verifierContract: unknown;
    try {
      spendPolicy = JSON.parse(hirePolicyJson);
      verifierContract = JSON.parse(hireVerifierJson);
    } catch (err: unknown) {
      setActionError(`Invalid JSON in policy or verifier contract: ${extractErrorMessage(err)}`);
      return;
    }
    await runAction('Propose simulated hire', async () => {
      const res = await proposeLaborMarketHire({
        purchaseId: hirePurchaseId.trim(),
        principalDid: hirePrincipalDid.trim(),
        specialistDid: selectedSpecialistDid,
        taskSpec: hireTaskSpec.trim(),
        network: hireNetwork.trim(),
        assetId: hireAssetId.trim(),
        maxBudgetAtomic: hireBudgetAtomic.trim(),
        feeTerms: { maxFeeAtomic: hireFeeAtomic.trim() || '0' },
        expiresAt: new Date(hireExpiry).toISOString(),
        spendPolicy,
        payerAvailableAssetAtomic: assetBalance.trim(),
        ...(feeBalance.trim() ? { payerAvailableFeeAtomic: feeBalance.trim() } : {}),
        arbitrators: arbiterIds.split(',').map(did => did.trim()).filter(Boolean),
        ...(quorum ? { requiredArbitratorQuorum: Number(quorum) } : {}),
        verifierContract,
        criteriaHash: hireCriteriaHash.trim().toLowerCase(),
        commitmentEvidenceId: hireCommitmentId.trim(),
        settlementPath: hireSettlementPath,
        settlementMode: 'simulated',
        ...(hireParentContractId ? { parentContractId: hireParentContractId } : {}),
      });
      setSelectedContractId(res.contract.contractId);
      return res.contract;
    });
  }

  async function submitApprove(e: FormEvent) {
    e.preventDefault();
    if (!selectedContractId) return;
    let receipt: unknown;
    try {
      receipt = JSON.parse(approveReceiptJson);
    } catch (err: unknown) {
      setActionError(`Invalid approval receipt JSON: ${extractErrorMessage(err)}`);
      return;
    }
    const opKey = `approve:${selectedContractId}:${approveReceiptJson.trim()}`;
    await runAction('Approve hire', async () => {
      const response = await approveLaborMarketHire(selectedContractId, {
        operationId: stableOpId(opKey, 'op_approve'),
        decisionReceipt: receipt,
      });
      resetOpId(opKey);
      return response.contract;
    });
  }

  async function submitFund(e: FormEvent) {
    e.preventDefault();
    if (!selectedContractId) return;
    if (selectedContract?.terms.settlementMode === 'simulated' && fundLockRef.trim() && !fundLockRef.trim().startsWith('sim_')) {
      setActionError('Simulated funding references must start with "sim_".');
      return;
    }
    const opKey = `fund:${selectedContractId}:${fundOutcome}:${fundLockRef.trim()}`;
    await runAction('Record funding observation', async () => {
      const response = await recordLaborMarketFunding(selectedContractId, {
        operationId: stableOpId(opKey, 'op_fund'),
        outcome: fundOutcome,
        ...(fundLockRef.trim() ? { lockRef: fundLockRef.trim() } : {}),
      });
      resetOpId(opKey);
      return response.contract;
    });
  }

  async function submitVerify(e: FormEvent) {
    e.preventDefault();
    if (!selectedContractId) return;
    if (!isValidNonPlaceholderSha256(verifyDeliverableSha)) {
      setActionError('Deliverable SHA-256 must be a valid non-placeholder 64-hex digest.');
      return;
    }
    const opKey = `verify:${selectedContractId}:${verifyDeliverableSha.trim()}:${verifyActiveWorkspace}`;
    await runAction('Verify and settle contract', async () => {
      const response = await verifyAndSettleLaborContract(selectedContractId, {
        operationId: stableOpId(opKey, 'op_verify'),
        deliverableSha256: verifyDeliverableSha.trim().toLowerCase(),
        verifyActiveWorkspace,
      });
      resetOpId(opKey);
      return response.contract;
    });
  }

  async function submitDispute(e: FormEvent) {
    e.preventDefault();
    if (!selectedContractId) return;
    if (!disputeReason.trim() || !isValidNonPlaceholderSha256(disputeEvidenceSha)) {
      setActionError('Dispute reason and non-placeholder 64-hex evidence digest are required.');
      return;
    }
    let receipt: unknown;
    try {
      receipt = JSON.parse(disputeReceiptJson);
    } catch (err: unknown) {
      setActionError(`Invalid dispute receipt JSON: ${extractErrorMessage(err)}`);
      return;
    }
    const opKey = `dispute:${selectedContractId}:${disputeEvidenceSha.trim()}`;
    await runAction('Open dispute', async () => {
      const response = await openLaborContractDispute(selectedContractId, {
        operationId: stableOpId(opKey, 'op_dispute'),
        reason: disputeReason.trim(),
        evidenceBundleSha256: disputeEvidenceSha.trim().toLowerCase(),
        decisionReceipt: receipt,
      });
      resetOpId(opKey);
      return response.contract;
    });
  }

  async function submitResolve(e: FormEvent) {
    e.preventDefault();
    if (!selectedContractId) return;
    if (!isValidNonPlaceholderSha256(resolveEvidenceSha) || !isValidNonPlaceholderSha256(resolveDigest)) {
      setActionError('Evidence digest and resolution digest must be valid non-placeholder 64-hex SHA-256 values.');
      return;
    }
    let receipts: unknown[];
    try {
      const parsed = JSON.parse(resolveReceiptsJson) as unknown;
      if (!Array.isArray(parsed)) throw new Error('Expected a JSON array of arbitrator DecisionReceipts.');
      receipts = parsed;
    } catch (err: unknown) {
      setActionError(`Invalid arbitrator receipts JSON: ${extractErrorMessage(err)}`);
      return;
    }
    const pct = resolveDecision === 'release_seller' ? 100 : resolveDecision === 'refund_buyer' ? 0 : Number(resolveSellerPct);
    const opKey = `resolve:${selectedContractId}:${resolveDigest.trim()}`;
    await runAction('Resolve dispute', async () => {
      const response = await resolveLaborContractDispute(selectedContractId, {
        operationId: stableOpId(opKey, 'op_resolve'),
        decision: resolveDecision,
        sellerSharePct: pct,
        evidenceBundleSha256: resolveEvidenceSha.trim().toLowerCase(),
        resolutionDigest: resolveDigest.trim().toLowerCase(),
        authorityReceipts: receipts,
      });
      resetOpId(opKey);
      return response.contract;
    });
  }

  async function submitRecovery(e: FormEvent) {
    e.preventDefault();
    if (!selectedContractId) return;
    const status = Number(recoveryHttpStatus) as 409 | 503 | 202;
    const opKey = `recovery:${selectedContractId}:${status}:${recoveryRetryAfter}`;
    await runAction('Record recovery signal', async () => {
      const response = await sendLaborContractRecoverySignal(selectedContractId, {
        operationId: stableOpId(opKey, 'op_recovery'),
        httpStatus: status,
        ...(status === 409 ? { errorCode: 'operation_in_flight' as const } : {}),
        ...(status === 503 ? { errorCode: 'payment_unresolved' as const } : {}),
        ...(status === 202 ? { reconciliationRequired: true } : {}),
        ...(status === 409 && recoveryRetryAfter.trim() ? { retryAfterSec: Number(recoveryRetryAfter) } : {}),
      });
      resetOpId(opKey);
      return response.contract;
    });
  }

  return (
    <section aria-labelledby="labor-market-heading" className="space-y-4">
      <h2 id="labor-market-heading" className="flex items-center gap-2 text-lg font-semibold">
        <Briefcase size={18} aria-hidden="true" /> Labor Market &amp; Model Provenance
      </h2>
      <p className="text-sm">
        <strong>Simulation mode · Live payments disabled.</strong> Actions submit directly to the local Panel
        with server-side authority checks and paired-operator consent. Live execution rails remain disabled
        until verified testnet finality is enabled.
      </p>

      {paired === false && (
        <div role="status" aria-live="polite" className="wb-card flex items-start gap-2 border border-amber-500/40 p-3 text-xs">
          <ShieldAlert size={16} aria-hidden="true" className="mt-0.5 shrink-0" />
          <span>
            Operator session not paired. Read-only inspection works; mutating actions require pairing at{' '}
            <code>{OPERATOR_PAIR_PATH}</code>.
          </span>
        </div>
      )}

      <div aria-live="polite" role="status" className="sr-only">
        {statusMessage}
      </div>
      {actionError && (
        <div role="alert" aria-live="assertive" className="wb-card border border-red-500/40 p-3 text-xs text-red-300">
          {actionError}
        </div>
      )}

      <Records title="Specialists" read={listLaborMarketSpecialists} refreshKey={refreshTick} onPageLoaded={onSpecialistsLoaded}>
        {(s) => (
          <li key={s.specialistDid} className="space-y-1 border-t border-[var(--wb-border)] pt-3">
            <strong>{s.displayName}</strong>
            <p className="text-xs">{s.specialistDid}</p>
            <p className="text-xs">
              {s.passportVerified ? 'Passport verified' : 'Passport unverified'} · Recorded trust score {s.reputation.trustScore}
              {' '}· Verified buyers {s.reputation.verifiedBuyerCount}
            </p>
            <p className="text-xs">
              Networks: {s.supportedNetworks.join(', ')} · Assets: {s.supportedAssetIds.join(', ')}
            </p>
          </li>
        )}
      </Records>

      <Records title="Contracts" read={listLaborMarketContracts} refreshKey={refreshTick} onPageLoaded={onContractsLoaded}>
        {(c) => (
          <li key={c.contractId} className="space-y-2 border-t border-[var(--wb-border)] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p><strong>{c.contractId}</strong> · {c.status}</p>
              <button
                type="button"
                className="wb-btn text-xs focus-visible:outline focus-visible:outline-2"
                aria-pressed={selectedContractId === c.contractId}
                onClick={() => setSelectedContractId(c.contractId)}
              >
                {selectedContractId === c.contractId ? 'Selected' : 'Select for actions'}
              </button>
            </div>
            <p>{c.terms.settlementMode === 'simulated' ? 'Simulation · No funds moved' : 'Recorded agreement · Live execution unavailable'}</p>
            <p className="text-xs">{c.terms.specialistDid} · {c.terms.network} · Budget {c.terms.maxBudgetAtomic} {c.terms.assetId} (atomic units)</p>
            {c.pendingDisposition && <p className="text-xs font-medium text-amber-300">Disposition pending reconciliation · conflicting actions disabled</p>}
            {c.autoRetryPaused && <p className="text-xs font-medium text-amber-300">Delivery reconciliation required · automatic fulfillment paused</p>}
            {(c.paymentObservation === 'pending_finality' || c.paymentObservation === 'uncertain') && (
              <p className="text-xs font-medium text-amber-300">
                Settlement uncertainty ({c.paymentObservation}) — separate from delivery reconciliation
                {c.retryAfterSec ? ` · Retry-After: ${c.retryAfterSec}s` : ' · No Retry-After'}
              </p>
            )}
            <dl className="grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
              {[
                ['Payment', c.paymentObservation], ['Fulfillment', c.fulfillmentObservation],
                ['Acceptance', c.buyerAcceptanceObservation], ['Artifact', c.artifactAvailabilityObservation],
                ['Escrow', c.escrowDispositionObservation], ['Criteria timing', c.criteriaTimingStatus],
                ['Last observed ref', c.lastObservedRef ?? c.settlementRef], ['Observed at', c.lastObservedAt ?? c.updatedAt],
                ['Reason', c.lastObservationReason], ['Next permitted action', c.nextPermittedAction],
                ['Unresolved amount', c.unresolvedAmountAtomic !== undefined ? `${c.unresolvedAmountAtomic} ${c.terms.assetId}` : undefined],
              ].map(([label, value]) => (
                <div key={label}><dt className="font-medium">{label}</dt><dd>{value ?? 'Unknown'}</dd></div>
              ))}
            </dl>
          </li>
        )}
      </Records>

      <form onSubmit={(e) => void submitCommitment(e)} className="wb-card space-y-3 p-4 text-sm">
        <fieldset disabled={paired !== true || saving} className="space-y-3">
          <legend className="font-semibold">Register Criteria Commitment</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            <label htmlFor="lm-cmt-principal" className="space-y-1 text-xs">
              <span>Committing principal DID (shared with the hire)</span>
              <input id="lm-cmt-principal" className="wb-input w-full" value={hirePrincipalDid} onChange={(e) => setHirePrincipalDid(e.target.value)} required />
            </label>
            <label htmlFor="lm-cmt-id" className="space-y-1 text-xs">
              <span>Commitment Evidence ID</span>
              <input id="lm-cmt-id" className="wb-input w-full" value={cmtId} onChange={(e) => setCmtId(e.target.value)} required />
            </label>
            <label htmlFor="lm-cmt-ref" className="space-y-1 text-xs">
              <span>Evidence Reference</span>
              <input id="lm-cmt-ref" className="wb-input w-full" value={cmtEvidenceRef} onChange={(e) => setCmtEvidenceRef(e.target.value)} required />
            </label>
            <label htmlFor="lm-cmt-hash" className="space-y-1 text-xs">
              <span>Criteria SHA-256 (non-placeholder 64-hex)</span>
              <input id="lm-cmt-hash" className="wb-input w-full font-mono" value={cmtCriteriaHash} onChange={(e) => setCmtCriteriaHash(e.target.value)} required />
            </label>
            <label htmlFor="lm-cmt-verifier" className="space-y-1 text-xs">
              <span>Verifier Contract SHA-256 (non-placeholder 64-hex)</span>
              <input id="lm-cmt-verifier" className="wb-input w-full font-mono" value={cmtVerifierSha} onChange={(e) => setCmtVerifierSha(e.target.value)} required />
            </label>
          </div>
          <button type="submit" disabled={saving} className="wb-btn focus-visible:outline focus-visible:outline-2">
            {saving ? 'Saving…' : 'Register Commitment'}
          </button>
        </fieldset>
      </form>

      <form onSubmit={(e) => void submitHire(e)} className="wb-card space-y-3 p-4 text-sm">
        <fieldset disabled={paired !== true || saving} className="space-y-3">
          <legend className="font-semibold">Propose Simulated Hire</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            <label htmlFor="lm-hire-specialist" className="space-y-1 text-xs">
              <span>Specialist (from authorized records)</span>
              <select id="lm-hire-specialist" className="wb-input w-full" value={selectedSpecialistDid} onChange={(e) => setSelectedSpecialistDid(e.target.value)} required>
                <option value="">Select a specialist…</option>
                {specialists.map((s) => (
                  <option key={s.specialistDid} value={s.specialistDid}>{s.displayName} ({s.specialistDid})</option>
                ))}
              </select>
            </label>
            <label htmlFor="lm-hire-parent" className="space-y-1 text-xs">
              <span>Parent Contract (optional sub-hire)</span>
              <select id="lm-hire-parent" className="wb-input w-full" value={hireParentContractId} onChange={(e) => setHireParentContractId(e.target.value)}>
                <option value="">None (top-level contract)</option>
                {contracts.map((c) => (
                  <option key={c.contractId} value={c.contractId}>{c.contractId} ({c.status})</option>
                ))}
              </select>
            </label>
            <label htmlFor="lm-hire-purchase" className="space-y-1 text-xs">
              <span>Purchase ID</span>
              <input id="lm-hire-purchase" className="wb-input w-full" value={hirePurchaseId} onChange={(e) => setHirePurchaseId(e.target.value)} required />
            </label>
            <label htmlFor="lm-hire-principal" className="space-y-1 text-xs">
              <span>Principal DID</span>
              <input id="lm-hire-principal" className="wb-input w-full" value={hirePrincipalDid} onChange={(e) => setHirePrincipalDid(e.target.value)} required />
            </label>
            <label htmlFor="lm-hire-spec" className="space-y-1 text-xs">
              <span>Task Spec</span>
              <input id="lm-hire-spec" className="wb-input w-full" value={hireTaskSpec} onChange={(e) => setHireTaskSpec(e.target.value)} required />
            </label>
            <label htmlFor="lm-hire-path" className="space-y-1 text-xs">
              <span>Settlement Path</span>
              <select id="lm-hire-path" className="wb-input w-full" value={hireSettlementPath} onChange={(e) => setHireSettlementPath(e.target.value as 'escrow_funding' | 'immediate_x402')}>
                <option value="escrow_funding">Escrow funding (simulated)</option>
                <option value="immediate_x402">Immediate x402 (simulated)</option>
              </select>
            </label>
            <label htmlFor="lm-hire-network" className="space-y-1 text-xs">
              <span>Network</span>
              <input id="lm-hire-network" className="wb-input w-full" value={hireNetwork} onChange={(e) => setHireNetwork(e.target.value)} required />
            </label>
            <label htmlFor="lm-hire-asset" className="space-y-1 text-xs">
              <span>Asset ID</span>
              <input id="lm-hire-asset" className="wb-input w-full" value={hireAssetId} onChange={(e) => setHireAssetId(e.target.value)} required />
            </label>
            <label htmlFor="lm-hire-budget" className="space-y-1 text-xs">
              <span>Max Budget (atomic integer)</span>
              <input id="lm-hire-budget" className="wb-input w-full" value={hireBudgetAtomic} onChange={(e) => setHireBudgetAtomic(e.target.value)} required />
            </label>
            <label htmlFor="lm-hire-fee" className="space-y-1 text-xs">
              <span>Max Fee (atomic integer)</span>
              <input id="lm-hire-fee" className="wb-input w-full" value={hireFeeAtomic} onChange={(e) => setHireFeeAtomic(e.target.value)} required />
            </label>
            <label>Simulated available balance (atomic)
              <input id="lm-hire-balance" pattern="0|[1-9][0-9]*" className="wb-input w-full" value={assetBalance} onChange={e => setAssetBalance(e.target.value)} required />
            </label>
            <label>Separate fee asset balance (atomic, if applicable)
              <input id="lm-hire-fee-balance" pattern="0|[1-9][0-9]*" className="wb-input w-full" value={feeBalance} onChange={e => setFeeBalance(e.target.value)} />
            </label>
            <label>Expiry (local time)
              <input type="datetime-local" id="lm-hire-expiry" className="wb-input w-full" value={hireExpiry} onChange={e => setHireExpiry(e.target.value)} required />
            </label>
            <label>Independent arbitrators (comma-separated DIDs)
              <input id="lm-hire-arbitrators" className="wb-input w-full" value={arbiterIds} onChange={e => setArbiterIds(e.target.value)} />
            </label>
            <label>Required votes
              <input id="lm-hire-quorum" className="wb-input w-full" type="number" min="1" step="1" value={quorum} onChange={e => setQuorum(e.target.value)} required={Boolean(arbiterIds.trim())} />
            </label>
            <label htmlFor="lm-hire-cmt" className="space-y-1 text-xs">
              <span>Commitment Evidence ID</span>
              <input id="lm-hire-cmt" className="wb-input w-full" value={hireCommitmentId} onChange={(e) => setHireCommitmentId(e.target.value)} required />
            </label>
            <label htmlFor="lm-hire-criteria" className="space-y-1 text-xs">
              <span>Criteria SHA-256 (non-placeholder 64-hex)</span>
              <input id="lm-hire-criteria" className="wb-input w-full font-mono" value={hireCriteriaHash} onChange={(e) => setHireCriteriaHash(e.target.value)} required />
            </label>
          </div>
          <label htmlFor="lm-hire-policy" className="block space-y-1 text-xs">
            <span>Signed Spend Control Policy (JSON)</span>
            <textarea id="lm-hire-policy" rows={3} className="wb-input w-full font-mono" value={hirePolicyJson} onChange={(e) => setHirePolicyJson(e.target.value)} required />
          </label>
          <label htmlFor="lm-hire-verifier" className="block space-y-1 text-xs">
            <span>Task Verifier Contract (JSON)</span>
            <textarea id="lm-hire-verifier" rows={3} className="wb-input w-full font-mono" value={hireVerifierJson} onChange={(e) => setHireVerifierJson(e.target.value)} required />
          </label>
          <button type="submit" disabled={saving} className="wb-btn focus-visible:outline focus-visible:outline-2">
            {saving ? 'Saving…' : 'Propose Simulated Hire'}
          </button>
        </fieldset>
      </form>

      <section aria-label="Contract Transitions" className="wb-card space-y-3 p-4 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">Contract Transitions</h3>
          <label htmlFor="lm-selected-contract" className="flex items-center gap-2 text-xs">
            <span>Active Contract</span>
            <select id="lm-selected-contract" className="wb-input" value={selectedContractId} onChange={(e) => setSelectedContractId(e.target.value)}>
              <option value="">Select a contract…</option>
              {contracts.map((c) => (
                <option key={c.contractId} value={c.contractId}>{c.contractId} · {c.status}</option>
              ))}
            </select>
          </label>
        </div>

        <div role="tablist" aria-label="Contract action tabs" className="flex flex-wrap gap-2">
          {([
            ['approve', 'Approve'],
            ['fund', 'Fund'],
            ['verify', 'Verify & Settle'],
            ['dispute', 'Dispute'],
            ['resolve', 'Resolve Dispute'],
            ['recovery', 'Recovery Signal'],
          ] as const).map(([tab, label]) => (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={activeTab === tab}
              className="wb-btn text-xs focus-visible:outline focus-visible:outline-2"
              onClick={() => setActiveTab(tab)}
            >
              {label}
            </button>
          ))}
        </div>

        {activeTab === 'approve' && (
          <form onSubmit={(e) => void submitApprove(e)} className="space-y-2">
            <fieldset disabled={paired !== true || saving || !selectedContractId || hasPendingDisposition} className="space-y-2">
              <legend className="text-xs font-medium">Scoped Owner Approval</legend>
              <label htmlFor="lm-approve-receipt" className="block space-y-1 text-xs">
                <span>Signed DecisionReceipt (JSON)</span>
                <textarea id="lm-approve-receipt" rows={3} className="wb-input w-full font-mono" value={approveReceiptJson} onChange={(e) => setApproveReceiptJson(e.target.value)} required />
              </label>
              <button type="submit" disabled={saving || !selectedContractId || hasPendingDisposition} className="wb-btn focus-visible:outline focus-visible:outline-2">
                {saving ? 'Saving…' : 'Approve Hire'}
              </button>
            </fieldset>
          </form>
        )}

        {activeTab === 'fund' && (
          <form onSubmit={(e) => void submitFund(e)} className="space-y-2">
            <fieldset disabled={paired !== true || saving || !selectedContractId || hasPendingDisposition} className="space-y-2">
              <legend className="text-xs font-medium">Funding Observation</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                <label htmlFor="lm-fund-outcome" className="space-y-1 text-xs">
                  <span>Observation Outcome</span>
                  <select id="lm-fund-outcome" className="wb-input w-full" value={fundOutcome} onChange={(e) => setFundOutcome(e.target.value as typeof fundOutcome)}>
                    <option value="confirmed">confirmed</option>
                    <option value="pending_finality">pending_finality</option>
                    <option value="uncertain">uncertain</option>
                    <option value="confirmed_absent">confirmed_absent</option>
                    <option value="failed">failed</option>
                  </select>
                </label>
                <label htmlFor="lm-fund-ref" className="space-y-1 text-xs">
                  <span>Lock Reference (prefix sim_ for simulation)</span>
                  <input id="lm-fund-ref" className="wb-input w-full font-mono" value={fundLockRef} onChange={(e) => setFundLockRef(e.target.value)} />
                </label>
              </div>
              <button type="submit" disabled={saving || !selectedContractId || hasPendingDisposition} className="wb-btn focus-visible:outline focus-visible:outline-2">
                {saving ? 'Saving…' : 'Record Funding Observation'}
              </button>
            </fieldset>
          </form>
        )}

        {activeTab === 'verify' && (
          <form onSubmit={(e) => void submitVerify(e)} className="space-y-2">
            <fieldset disabled={paired !== true || saving || !selectedContractId || hasPendingDisposition} className="space-y-2">
              <legend className="text-xs font-medium">Independent Verification &amp; Settlement</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                <label htmlFor="lm-verify-sha" className="space-y-1 text-xs">
                  <span>Deliverable SHA-256 (non-placeholder 64-hex)</span>
                  <input id="lm-verify-sha" className="wb-input w-full font-mono" value={verifyDeliverableSha} onChange={(e) => setVerifyDeliverableSha(e.target.value)} required />
                </label>
                <label htmlFor="lm-verify-ws" className="space-y-1 text-xs">
                  <input id="lm-verify-ws" type="checkbox" checked={verifyActiveWorkspace} onChange={e => setVerifyActiveWorkspace(e.target.checked)} />
                  Run the verifier in the active workspace. Without evidence the result stays on hold.
                </label>
              </div>
              <button type="submit" disabled={saving || !selectedContractId || hasPendingDisposition} className="wb-btn focus-visible:outline focus-visible:outline-2">
                {saving ? 'Saving…' : 'Verify & Settle'}
              </button>
            </fieldset>
          </form>
        )}

        {activeTab === 'dispute' && (
          <form onSubmit={(e) => void submitDispute(e)} className="space-y-2">
            <fieldset disabled={paired !== true || saving || !selectedContractId || hasPendingDisposition} className="space-y-2">
              <legend className="text-xs font-medium">Open Signed Dispute</legend>
              <label htmlFor="lm-dispute-reason" className="block space-y-1 text-xs">
                <span>Reason</span>
                <input id="lm-dispute-reason" className="wb-input w-full" value={disputeReason} onChange={(e) => setDisputeReason(e.target.value)} required />
              </label>
              <label htmlFor="lm-dispute-sha" className="block space-y-1 text-xs">
                <span>Evidence Bundle SHA-256 (non-placeholder 64-hex)</span>
                <input id="lm-dispute-sha" className="wb-input w-full font-mono" value={disputeEvidenceSha} onChange={(e) => setDisputeEvidenceSha(e.target.value)} required />
              </label>
              <label htmlFor="lm-dispute-receipt" className="block space-y-1 text-xs">
                <span>Signed Dispute DecisionReceipt (JSON)</span>
                <textarea id="lm-dispute-receipt" rows={3} className="wb-input w-full font-mono" value={disputeReceiptJson} onChange={(e) => setDisputeReceiptJson(e.target.value)} required />
              </label>
              <button type="submit" disabled={saving || !selectedContractId || hasPendingDisposition} className="wb-btn focus-visible:outline focus-visible:outline-2">
                {saving ? 'Saving…' : 'Open Dispute'}
              </button>
            </fieldset>
          </form>
        )}

        {activeTab === 'resolve' && (
          <form onSubmit={(e) => void submitResolve(e)} className="space-y-2">
            <fieldset disabled={paired !== true || saving || !selectedContractId || hasPendingDisposition} className="space-y-2">
              <legend className="text-xs font-medium">M-of-N Dispute Resolution</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                <label htmlFor="lm-resolve-decision" className="space-y-1 text-xs">
                  <span>Decision</span>
                  <select id="lm-resolve-decision" className="wb-input w-full" value={resolveDecision} onChange={(e) => setResolveDecision(e.target.value as typeof resolveDecision)}>
                    <option value="refund_buyer">refund_buyer (0% seller)</option>
                    <option value="release_seller">release_seller (100% seller)</option>
                    <option value="partial_settlement">partial_settlement</option>
                  </select>
                </label>
                {resolveDecision === 'partial_settlement' && (
                  <label htmlFor="lm-resolve-pct" className="space-y-1 text-xs">
                    <span>Seller Share %</span>
                    <input id="lm-resolve-pct" type="number" min={0} max={100} className="wb-input w-full" value={resolveSellerPct} onChange={(e) => setResolveSellerPct(e.target.value)} required />
                  </label>
                )}
                <label htmlFor="lm-resolve-ev" className="space-y-1 text-xs">
                  <span>Frozen Evidence SHA-256</span>
                  <input id="lm-resolve-ev" className="wb-input w-full font-mono" value={resolveEvidenceSha} onChange={(e) => setResolveEvidenceSha(e.target.value)} required />
                </label>
                <label htmlFor="lm-resolve-digest" className="space-y-1 text-xs">
                  <span>Resolution Terms Digest SHA-256</span>
                  <input id="lm-resolve-digest" className="wb-input w-full font-mono" value={resolveDigest} onChange={(e) => setResolveDigest(e.target.value)} required />
                </label>
              </div>
              <label htmlFor="lm-resolve-receipts" className="block space-y-1 text-xs">
                <span>Arbitrator DecisionReceipts (JSON array)</span>
                <textarea id="lm-resolve-receipts" rows={3} className="wb-input w-full font-mono" value={resolveReceiptsJson} onChange={(e) => setResolveReceiptsJson(e.target.value)} required />
              </label>
              <button type="submit" disabled={saving || !selectedContractId || hasPendingDisposition} className="wb-btn focus-visible:outline focus-visible:outline-2">
                {saving ? 'Saving…' : 'Resolve Dispute'}
              </button>
            </fieldset>
          </form>
        )}

        {activeTab === 'recovery' && (
          <form onSubmit={(e) => void submitRecovery(e)} className="space-y-2">
            <fieldset disabled={paired !== true || saving || !selectedContractId} className="space-y-2">
              <legend className="text-xs font-medium">x402 Recovery Signal (x402-recovery-profile/v1-local)</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                <label htmlFor="lm-recovery-status" className="space-y-1 text-xs">
                  <span>Signal</span>
                  <select id="lm-recovery-status" className="wb-input w-full" value={recoveryHttpStatus} onChange={(e) => setRecoveryHttpStatus(e.target.value as '409' | '503' | '202')}>
                    <option value="409">409 operation_in_flight (payment pending)</option>
                    <option value="503">503 payment_unresolved (payment uncertain)</option>
                    <option value="202">202 reconciliationRequired (delivery paused)</option>
                  </select>
                </label>
                {recoveryHttpStatus === '409' && (
                  <label htmlFor="lm-recovery-retry" className="space-y-1 text-xs">
                    <span>Retry-After (seconds, optional)</span>
                    <input id="lm-recovery-retry" type="number" min={1} className="wb-input w-full" value={recoveryRetryAfter} onChange={(e) => setRecoveryRetryAfter(e.target.value)} />
                  </label>
                )}
              </div>
              <button type="submit" disabled={saving || !selectedContractId} className="wb-btn focus-visible:outline focus-visible:outline-2">
                {saving ? 'Saving…' : 'Record Recovery Signal'}
              </button>
            </fieldset>
          </form>
        )}
      </section>

      <Records title="Model provenance cards" read={listModelProvenanceCards} refreshKey={refreshTick} onPageLoaded={onProvenanceLoaded}>
        {(card) => (
          <li key={card.summary.cardId} className="space-y-2 border-t border-[var(--wb-border)] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p>
                <strong>{card.summary.modelFamily}</strong> · Publication status: {card.publicationStatus}
                {card.summary.publicRef ? ` · ${card.summary.publicRef}` : ''}
              </p>
              <button
                type="button"
                className="wb-btn text-xs focus-visible:outline focus-visible:outline-2"
                aria-pressed={selectedCardId === card.summary.cardId}
                onClick={() => setSelectedCardId(card.summary.cardId)}
              >
                {selectedCardId === card.summary.cardId ? 'Selected' : 'Select card'}
              </button>
            </div>
            <dl className="grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
              <div><dt className="font-medium">Card ID</dt><dd>{card.summary.cardId}</dd></div>
              <div><dt className="font-medium">Evidence level</dt><dd>{card.summary.evidenceLevel ?? 'unverified'}</dd></div>
              <div><dt className="font-medium">Issuer key</dt><dd className="font-mono">{card.issuerPublicKeyPem ? `${card.issuerPublicKeyPem.slice(0, 32)}…` : 'Unverified'}</dd></div>
              <div><dt className="font-medium">Recorded expiry</dt><dd>{card.summary.expiresAt}</dd></div>
              <div><dt className="font-medium">Evaluation</dt><dd>{card.summary.evalSummary.qualificationTasksPassed}/{card.summary.evalSummary.qualificationTasksTotal} ({card.summary.evalSummary.passRatePct}%)</dd></div>
              <div><dt className="font-medium">GPU verified</dt><dd>{card.summary.gpuRunVerified ? 'Yes' : 'No'}</dd></div>
              {card.publishedDestination && <div><dt className="font-medium">Destination</dt><dd>{card.publishedDestination}</dd></div>}
              {card.withdrawnAt && <div><dt className="font-medium">Withdrawn</dt><dd>{card.withdrawnAt} · {card.withdrawalReason ?? 'Withdrawn'}</dd></div>}
            </dl>
            <p className="text-xs">
              Moderation, external publication, signature validity, and withdrawal are tracked separately.
              Never rely on a sample score in a production decision.
            </p>
          </li>
        )}
      </Records>

      <section aria-label="Model Provenance Actions" className="wb-card space-y-3 p-4 text-sm">
        <h3 className="font-semibold">Model Provenance Lifecycle</h3>
        <p className="text-xs">
          Preview the exact public payload before signing. Signing, publication, and withdrawal each require separate signed receipts.
        </p>
        <div className="space-y-2">
          <label htmlFor="prov-agent" className="block space-y-1 text-xs">
            <span>Local agent ID for verified evidence</span>
            <input id="prov-agent" className="wb-input w-full" value={workspaceAgentId} onChange={e => {
              setWorkspaceAgentId(e.target.value); setProvPreviewDigest(''); setProvPreviewJson(''); setProvSignReceiptJson('');
            }} />
          </label>
          <p className="text-xs">Keep the approved model running and complete a task first. Leave the ID empty for a simulation. Publishing records a local authorization only. It does not send the card to a registry.</p>
          <label htmlFor="prov-preview-json" className="block space-y-1 text-xs">
            <span>Simulation input or server-generated preview (JSON)</span>
            <textarea id="prov-preview-json" rows={3} className="wb-input w-full font-mono" value={provPreviewJson} readOnly={Boolean(workspaceAgentId.trim())} onChange={(e) => { setProvPreviewJson(e.target.value); setProvPreviewDigest(''); }} />
          </label>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={saving || (workspaceAgentId.trim() ? paired !== true : !provPreviewJson.trim())}
              className="wb-btn text-xs focus-visible:outline focus-visible:outline-2"
              onClick={() => void runAction('Preview provenance summary', async () => {
                const payload = workspaceAgentId.trim() ? { workspaceAgentId: workspaceAgentId.trim() } : JSON.parse(provPreviewJson) as Record<string, unknown>;
                const res = await previewModelProvenanceCard(payload);
                setProvPreviewJson(JSON.stringify(res.summary, null, 2));
                setProvPreviewDigest(res.summaryDigest);
              })}
            >
              Preview Payload
            </button>
            <button
              type="button"
              disabled={paired !== true || saving || !provPreviewDigest || !provSignReceiptJson.trim()}
              className="wb-btn text-xs focus-visible:outline focus-visible:outline-2"
              onClick={() => void runAction('Sign provenance card', async () => {
                const summary = JSON.parse(provPreviewJson) as ModelProvenanceCardView['summary'];
                const decisionReceipt = JSON.parse(provSignReceiptJson) as unknown;
                const res = await signModelProvenanceCardApi({ summary, decisionReceipt, workspaceAgentId: workspaceAgentId.trim() || undefined });
                setSelectedCardId(res.card.summary.cardId);
              })}
            >
              Sign Draft Card
            </button>
          </div>
          {provPreviewDigest && <p className="font-mono text-xs">Preview digest: {provPreviewDigest}</p>}
          <label htmlFor="prov-sign-receipt" className="block space-y-1 text-xs">
            <span>Signing DecisionReceipt (JSON)</span>
            <textarea id="prov-sign-receipt" rows={2} className="wb-input w-full font-mono" value={provSignReceiptJson} onChange={(e) => setProvSignReceiptJson(e.target.value)} />
          </label>
        </div>

        <fieldset disabled={paired !== true || saving || !selectedCardId} className="space-y-2 border-t border-[var(--wb-border)] pt-3">
          <legend className="text-xs font-medium">Selected Card: {selectedCardId || 'None'}</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            <label htmlFor="prov-pub-dest" className="space-y-1 text-xs">
              <span>Publish Destination (optional)</span>
              <input id="prov-pub-dest" className="wb-input w-full" value={provPubDest} onChange={(e) => setProvPubDest(e.target.value)} />
            </label>
            <label htmlFor="prov-withdraw-reason" className="space-y-1 text-xs">
              <span>Withdrawal Reason</span>
              <input id="prov-withdraw-reason" className="wb-input w-full" value={provWithdrawReason} onChange={(e) => setProvWithdrawReason(e.target.value)} />
            </label>
          </div>
          <label htmlFor="prov-pub-receipt" className="block space-y-1 text-xs">
            <span>Separate Publication DecisionReceipt (JSON)</span>
            <textarea id="prov-pub-receipt" rows={2} className="wb-input w-full font-mono" value={provPubReceiptJson} onChange={(e) => setProvPubReceiptJson(e.target.value)} />
          </label>
          <label htmlFor="prov-withdraw-receipt" className="block space-y-1 text-xs">
            <span>Separate Withdrawal DecisionReceipt (JSON)</span>
            <textarea id="prov-withdraw-receipt" rows={2} className="wb-input w-full font-mono" value={provWithdrawReceiptJson} onChange={(e) => setProvWithdrawReceiptJson(e.target.value)} />
          </label>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={paired !== true || saving || !selectedCardId || !provPubReceiptJson.trim()}
              className="wb-btn text-xs focus-visible:outline focus-visible:outline-2"
              onClick={() => void runAction('Record publication authorization', async () => {
                await publishModelProvenanceCardApi(selectedCardId, {
                  workspaceAgentId: workspaceAgentId.trim() || undefined,
                  publicationReceipt: JSON.parse(provPubReceiptJson) as unknown,
                  ...(provPubDest.trim() ? { destination: provPubDest.trim() } : {}),
                });
              })}
            >
              Publish Card
            </button>
            <button
              type="button"
              disabled={paired !== true || saving || !selectedCardId || !provWithdrawReason.trim() || !provWithdrawReceiptJson.trim()}
              className="wb-btn text-xs focus-visible:outline focus-visible:outline-2"
              onClick={() => void runAction('Withdraw provenance card', async () => {
                await withdrawModelProvenanceCardApi(selectedCardId, {
                  withdrawalReceipt: JSON.parse(provWithdrawReceiptJson) as unknown,
                  reason: provWithdrawReason.trim(),
                });
              })}
            >
              Withdraw Card
            </button>
            <button
              type="button"
              disabled={saving || !selectedCardId}
              className="wb-btn text-xs focus-visible:outline focus-visible:outline-2"
              onClick={() => void runAction('Verify provenance card', async () => {
                const selected = provCards.find((c) => c.summary.cardId === selectedCardId);
                if (!selected) throw new Error('Selected card not loaded.');
                const res = await verifyModelProvenanceCardApi({ card: selected, rejectWithdrawn: true });
                setProvVerifyResult(`valid=${res.valid} · pqVerified=${res.pqVerified} · issuerPinned=${Boolean(res.issuerPinned)} · status=${res.publicationStatus ?? 'unknown'} · evidence=${res.evidenceLevel ?? 'unverified'}`);
              })}
            >
              Verify Card
            </button>
          </div>
          {provVerifyResult && <p role="status" aria-live="polite" className="font-mono text-xs">{provVerifyResult}</p>}
        </fieldset>
      </section>

      <section aria-label="Journey Evidence Timeline" className="wb-card space-y-2 p-4 text-sm [overflow-wrap:anywhere]">
        <h3 className="font-semibold">Journey Evidence Timeline (local, redacted)</h3>
        <p className="text-xs">
          Shows the selected local records. Matching a card to a contract and verifying settlement require separate evidence.
          Private source snippets, prompts, and training lineage remain on this device and are never exposed through a public endpoint.
        </p>
        <ul className="space-y-1 text-xs">
          <li>
            <strong>Governance mode:</strong>{' '}
            {paired === true ? 'paired_operator (writes authorized per signed receipt)' : 'read_only (writes disabled until operator pairs)'}
          </li>
          <li>
            <strong>Model provenance card:</strong>{' '}
            {selectedCardId
              ? `${selectedCardId} · evidence=${provCards.find((c) => c.summary.cardId === selectedCardId)?.summary.evidenceLevel ?? 'unverified'} · status=${provCards.find((c) => c.summary.cardId === selectedCardId)?.publicationStatus ?? 'unknown'}`
              : 'No card selected yet'}
          </li>
          <li>
            <strong>Contract settlement:</strong>{' '}
            {selectedContract
              ? `${selectedContract.contractId} · evidence=${selectedContract.terms.settlementMode === 'simulated' ? 'simulated' : 'external verification required'} · payment=${selectedContract.paymentObservation} · delivery=${selectedContract.fulfillmentObservation}`
              : 'No contract selected yet'}
          </li>
          <li>
            <strong>Owner learning run (W01–W13):</strong>{' '}
            Scheduled for owner testing after v6.0.0 publication (deferred_owner_run).
          </li>
        </ul>
      </section>
    </section>
  );
}
