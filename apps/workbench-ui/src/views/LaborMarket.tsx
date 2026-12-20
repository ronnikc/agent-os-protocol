// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Briefcase,
  CheckCircle2,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import {
  approveLaborMarketHire,
  extractErrorMessage,
  listLaborMarketContracts,
  listLaborMarketSpecialists,
  listModelProvenanceCards,
  openLaborContractDispute,
  previewModelProvenanceCard,
  proposeLaborMarketHire,
  publishModelProvenanceCardApi,
  signModelProvenanceCardApi,
  verifyAndSettleLaborContract,
  type LaborContractView,
  type ModelProvenanceCardView,
  type SpecialistListingView,
} from '../api';
import { toast } from '../components/Toast';

interface LaborMarketProps {
  onStatus?: (msg: string) => void;
  onError?: (msg: string | null) => void;
}

type ConfirmModalAction =
  | { kind: 'hire'; title: string; termsPreview: string }
  | { kind: 'approve'; contractId: string; title: string; termsPreview: string }
  | { kind: 'settle'; contractId: string; title: string; termsPreview: string }
  | { kind: 'dispute'; contractId: string; title: string; termsPreview: string }
  | { kind: 'sign_provenance'; title: string; termsPreview: string }
  | { kind: 'publish_provenance'; cardId: string; title: string; termsPreview: string };

const SPEND_POLICIES = [
  { id: 'browse-only', label: 'Browse Only (Spending Off — Default)' },
  { id: 'ask-every-time', label: 'Ask Every Time (Owner Receipt Required)' },
  { id: 'auto-within-limits', label: 'Auto Within Owner-Signed Limits' },
];

const VERIFIER_CONTRACTS = [
  { id: 'supplier-quote-comparison', label: 'supplier-quote-comparison (deterministic)' },
  { id: 'release-readiness-snapshot', label: 'release-readiness-snapshot (deterministic)' },
  { id: 'file-exists', label: 'file-exists (artifact check)' },
];

const MODEL_GENERATIONS = [
  { id: 'gen_local_latest', label: 'Local Forge Latest (evaluate before signing)' },
  { id: 'gen_rocm_sft_v1', label: 'ROCm LoRA SFT v1' },
];

export function LaborMarket({ onStatus, onError }: LaborMarketProps) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [specialists, setSpecialists] = useState<SpecialistListingView[]>([]);
  const [contracts, setContracts] = useState<LaborContractView[]>([]);
  const [cards, setCards] = useState<ModelProvenanceCardView[]>([]);
  const [announcement, setAnnouncement] = useState('Loading Labor Market…');

  // Hire form controls (<select> entity refs per C.2)
  const [selectedSpecialistDid, setSelectedSpecialistDid] = useState('');
  const [selectedPolicyId, setSelectedPolicyId] = useState(SPEND_POLICIES[0].id);
  const [selectedVerifierId, setSelectedVerifierId] = useState(VERIFIER_CONTRACTS[0].id);
  const [taskSpec, setTaskSpec] = useState('');
  const [maxBudgetAtomic, setMaxBudgetAtomic] = useState('');
  const [commitmentEvidenceId, setCommitmentEvidenceId] = useState('');
  const [settlementMode, setSettlementMode] = useState<'simulated' | 'verified_live'>('simulated');

  // Provenance form controls
  const [selectedGenerationId, setSelectedGenerationId] = useState(MODEL_GENERATIONS[0].id);
  const [modelFamily, setModelFamily] = useState('');
  const [baseModelRef, setBaseModelRef] = useState('');
  const [previewSummary, setPreviewSummary] = useState<{
    summary: ModelProvenanceCardView['summary'];
    summaryDigest: string;
    privateFieldsExcluded: string[];
  } | null>(null);
  const [receiptJson, setReceiptJson] = useState('');

  // Accessible DecisionReceipt confirmation modal
  const [modalAction, setModalAction] = useState<ConfirmModalAction | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    onError?.(null);
    try {
      const [specRes, conRes, cardRes] = await Promise.all([
        listLaborMarketSpecialists(),
        listLaborMarketContracts(),
        listModelProvenanceCards(),
      ]);
      // R-23 paginated unwrap
      const specRows = ((specRes as { data?: SpecialistListingView[] }).data) ?? [];
      const conRows = ((conRes as { data?: LaborContractView[] }).data) ?? [];
      const cardRows = ((cardRes as { data?: ModelProvenanceCardView[] }).data) ?? [];
      setSpecialists(specRows);
      setContracts(conRows);
      setCards(cardRows);
      if (!selectedSpecialistDid && specRows.length > 0) {
        setSelectedSpecialistDid(specRows[0].specialistDid);
      }
      const msg = `Loaded ${specRows.length} specialists, ${conRows.length} contracts, ${cardRows.length} provenance cards.`;
      setAnnouncement(msg);
      onStatus?.(msg);
    } catch (err) {
      const msg = extractErrorMessage(err);
      toast.error(msg);
      onError?.(msg);
      setAnnouncement(`Error: ${msg}`);
    } finally {
      setLoading(false);
    }
  }, [onError, onStatus, selectedSpecialistDid]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Modal focus trap + Escape dismissal (WCAG 2.1 AA B5)
  useEffect(() => {
    if (!modalAction) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const container = modalRef.current;
    const focusables = container?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    focusables?.[0]?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setModalAction(null);
        return;
      }
      if (e.key === 'Tab' && container) {
        const items = Array.from(
          container.querySelectorAll<HTMLElement>(
            'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      previousFocusRef.current?.focus();
    };
  }, [modalAction]);

  const handlePreviewProvenance = async () => {
    setSaving(true);
    try {
      const res = await previewModelProvenanceCard({
        generationId: selectedGenerationId,
        modelFamily: modelFamily || 'local-lora',
        baseModelRef: baseModelRef || 'local-base-model',
        recipeKind: 'sft-lora',
        hardwareTarget: 'rocm-8060s',
        gpuRunVerified: false,
        evalSummary: { passRatePct: 0, criticalRegressions: 0, qualificationTasksPassed: 0, qualificationTasksTotal: 20 },
        licenseSummary: 'Apache-2.0',
      });
      setPreviewSummary(res);
      setAnnouncement('Previewed safe public provenance summary. Private dataset fingerprints and local paths excluded.');
    } catch (err) {
      toast.error(extractErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const confirmModal = async () => {
    if (!modalAction) return;
    setSaving(true);
    try {
      const parsedReceipt = receiptJson.trim() ? JSON.parse(receiptJson) : undefined;
      if (modalAction.kind === 'hire') {
        const res = await proposeLaborMarketHire({
          purchaseId: `pur_${Date.now()}`,
          specialistDid: selectedSpecialistDid,
          taskSpec,
          maxBudgetAtomic,
          commitmentEvidenceId,
          settlementPath: 'escrow_funding',
          settlementMode,
          spendPolicyId: selectedPolicyId,
          verifierId: selectedVerifierId,
        });
        setAnnouncement(`Sub-hire ${res.contract.contractId} status: ${res.contract.status}.`);
      } else if (modalAction.kind === 'approve') {
        const res = await approveLaborMarketHire(modalAction.contractId, {
          operationId: `op_app_${Date.now()}`,
          decisionReceipt: parsedReceipt,
        });
        setAnnouncement(`Approved contract ${res.contract.contractId}: ${res.contract.status}.`);
      } else if (modalAction.kind === 'settle') {
        const res = await verifyAndSettleLaborContract(modalAction.contractId, {
          operationId: `op_set_${Date.now()}`,
        });
        setAnnouncement(`Settlement check for ${res.contract.contractId}: ${res.contract.status}.`);
      } else if (modalAction.kind === 'dispute') {
        const res = await openLaborContractDispute(modalAction.contractId, {
          operationId: `op_disp_${Date.now()}`,
          reason: 'Owner requested dispute review',
          evidenceBundleSha256: '0'.repeat(64),
          decisionReceipt: parsedReceipt,
        });
        setAnnouncement(`Dispute opened on ${res.contract.contractId}: ${res.contract.status}.`);
      } else if (modalAction.kind === 'sign_provenance' && previewSummary) {
        const res = await signModelProvenanceCardApi({
          summary: previewSummary.summary,
          decisionReceipt: parsedReceipt,
        });
        setAnnouncement(`Signed draft provenance card ${res.card.summary.cardId} (Ed25519 + ML-DSA-65).`);
      } else if (modalAction.kind === 'publish_provenance') {
        const res = await publishModelProvenanceCardApi(modalAction.cardId, {
          publicationReceipt: parsedReceipt,
        });
        setAnnouncement(`Published provenance card ${res.card.summary.cardId}.`);
      }
      setModalAction(null);
      setReceiptJson('');
      await loadAll();
    } catch (err) {
      toast.error(extractErrorMessage(err));
      setAnnouncement(`Action refused: ${extractErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-labelledby="labor-market-heading" className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id="labor-market-heading" className="flex items-center gap-2 text-lg font-semibold">
            <Briefcase size={18} aria-hidden="true" />
            Autonomous Agent Labor Market &amp; Provenance
          </h2>
          <p className="text-xs opacity-75">
            Spend Control enforces owner-signed limits strictly; hard-limit breaches cannot be overridden without a newly signed policy.
          </p>
        </div>
        <button type="button" className="wb-btn" disabled={loading || saving} onClick={() => void loadAll()}>
          <RefreshCw size={14} aria-hidden="true" />
          Refresh
        </button>
      </div>

      <p role="status" aria-live="polite" className="text-xs opacity-80">
        {announcement}
      </p>

      {/* Specialist Discovery & Propose Sub-Hire */}
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="wb-card space-y-3 p-4">
          <h3 className="text-sm font-semibold">Verified Specialists ({specialists.length})</h3>
          {specialists.length === 0 ? (
            <p className="text-xs opacity-70">No specialists registered yet.</p>
          ) : (
            <ul className="space-y-2">
              {specialists.map((sp) => (
                <li key={sp.specialistDid} className="rounded border border-[var(--wb-border)] p-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{sp.displayName}</span>
                    <span className="flex items-center gap-1 opacity-80">
                      {sp.passportVerified ? (
                        <><ShieldCheck size={12} aria-hidden="true" /> Passport v2</>
                      ) : (
                        <><ShieldAlert size={12} aria-hidden="true" /> No Passport</>
                      )}
                      · Score {sp.reputation.trustScore} ({sp.reputation.verifiedBuyerCount} verified buyers)
                    </span>
                  </div>
                  <div className="mt-1 opacity-70">{sp.specialistDid}</div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="wb-card space-y-3 p-4">
          <h3 className="text-sm font-semibold">Propose Sub-Hire</h3>
          <div className="grid gap-2 text-xs">
            <label className="grid gap-1">
              <span>Specialist DID</span>
              <select
                className="wb-input"
                value={selectedSpecialistDid}
                onChange={(e) => setSelectedSpecialistDid(e.target.value)}
              >
                <option value="">Select a verified specialist…</option>
                {specialists.map((s) => (
                  <option key={s.specialistDid} value={s.specialistDid}>
                    {s.displayName} ({s.specialistDid.slice(0, 28)}…)
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1">
              <span>Spend Control Policy</span>
              <select
                className="wb-input"
                value={selectedPolicyId}
                onChange={(e) => setSelectedPolicyId(e.target.value)}
              >
                {SPEND_POLICIES.map((p) => (
                  <option key={p.id} value={p.id}>{p.label}</option>
                ))}
              </select>
            </label>
            <label className="grid gap-1">
              <span>Verifier Contract</span>
              <select
                className="wb-input"
                value={selectedVerifierId}
                onChange={(e) => setSelectedVerifierId(e.target.value)}
              >
                {VERIFIER_CONTRACTS.map((v) => (
                  <option key={v.id} value={v.id}>{v.label}</option>
                ))}
              </select>
            </label>
            <label className="grid gap-1">
              <span>Settlement Mode</span>
              <select
                className="wb-input"
                value={settlementMode}
                onChange={(e) => setSettlementMode(e.target.value === 'verified_live' ? 'verified_live' : 'simulated')}
              >
                <option value="simulated">Simulated (sim_ references — offline safe)</option>
                <option value="verified_live">Verified Live (requires live transport verifier)</option>
              </select>
            </label>
            <label className="grid gap-1">
              <span>Task Specification</span>
              <input className="wb-input" value={taskSpec} onChange={(e) => setTaskSpec(e.target.value)} placeholder="Describe deliverable and acceptance check" />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="grid gap-1">
                <span>Max Budget (atomic units)</span>
                <input className="wb-input" value={maxBudgetAtomic} onChange={(e) => setMaxBudgetAtomic(e.target.value)} placeholder="Owner-entered integer" />
              </label>
              <label className="grid gap-1">
                <span>Pre-Payment Commitment ID</span>
                <input className="wb-input" value={commitmentEvidenceId} onChange={(e) => setCommitmentEvidenceId(e.target.value)} placeholder="cmt_..." />
              </label>
            </div>
            <button
              type="button"
              className="wb-btn wb-btn-primary mt-1"
              disabled={saving || loading || !selectedSpecialistDid || !taskSpec.trim() || !maxBudgetAtomic.trim()}
              onClick={() =>
                setModalAction({
                  kind: 'hire',
                  title: 'Confirm Sub-Hire Terms',
                  termsPreview: JSON.stringify(
                    {
                      specialistDid: selectedSpecialistDid,
                      spendPolicyId: selectedPolicyId,
                      verifierId: selectedVerifierId,
                      settlementMode,
                      maxBudgetAtomic,
                      commitmentEvidenceId,
                      taskSpec,
                    },
                    null,
                    2,
                  ),
                })
              }
            >
              Propose Sub-Hire
            </button>
          </div>
        </div>
      </div>

      {/* Active Contracts with 5 Independent Observations */}
      <div className="wb-card space-y-3 p-4">
        <h3 className="text-sm font-semibold">Contracts &amp; Independent Observations ({contracts.length})</h3>
        {contracts.length === 0 ? (
          <p className="text-xs opacity-70">No sub-hire contracts recorded.</p>
        ) : (
          <div className="space-y-3">
            {contracts.map((c) => (
              <div key={c.contractId} className="rounded border border-[var(--wb-border)] p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium">
                    {c.contractId} · {c.status}
                    <span className="ml-2 rounded border border-[var(--wb-border)] px-1.5 py-0.5 text-[10px] uppercase">
                      {c.terms.settlementMode}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="wb-btn"
                      disabled={saving || loading || c.status !== 'approval_pending'}
                      onClick={() =>
                        setModalAction({
                          kind: 'approve',
                          contractId: c.contractId,
                          title: `Approve Escrow (${c.contractId})`,
                          termsPreview: `termsDigest: ${c.termsDigest}\nmaxBudgetAtomic: ${c.terms.maxBudgetAtomic}\nmode: ${c.terms.settlementMode}`,
                        })
                      }
                    >
                      Approve Escrow
                    </button>
                    <button
                      type="button"
                      className="wb-btn"
                      disabled={saving || loading}
                      onClick={() =>
                        setModalAction({
                          kind: 'settle',
                          contractId: c.contractId,
                          title: `Verify & Settle (${c.contractId})`,
                          termsPreview: `Runs independent verification before any release.\nCurrent payment: ${c.paymentObservation}\nCurrent escrow: ${c.escrowDispositionObservation}`,
                        })
                      }
                    >
                      Verify &amp; Settle
                    </button>
                    <button
                      type="button"
                      className="wb-btn"
                      disabled={saving || loading || c.status === 'released' || c.status === 'returned'}
                      onClick={() =>
                        setModalAction({
                          kind: 'dispute',
                          contractId: c.contractId,
                          title: `Open Dispute (${c.contractId})`,
                          termsPreview: `Freezes escrow settlement pending M-of-N arbitration.`,
                        })
                      }
                    >
                      Open Dispute
                    </button>
                  </div>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-1 opacity-80 sm:grid-cols-5">
                  <span>Payment: {c.paymentObservation}</span>
                  <span>Fulfillment: {c.fulfillmentObservation}</span>
                  <span>Acceptance: {c.buyerAcceptanceObservation}</span>
                  <span>Artifact: {c.artifactAvailabilityObservation}</span>
                  <span>Escrow: {c.escrowDispositionObservation}</span>
                </div>
                {c.criteriaTimingStatus && (
                  <div className="mt-1 opacity-75">Criteria timing: {c.criteriaTimingStatus}</div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Verifiable Model Provenance Cards (Open Protocol v2.0) */}
      <div className="wb-card space-y-3 p-4">
        <div className="flex items-center gap-2">
          <Lock size={15} aria-hidden="true" />
          <h3 className="text-sm font-semibold">Model Provenance Cards (Ed25519 + ML-DSA-65)</h3>
        </div>
        <p className="text-xs opacity-75">
          Private dataset fingerprints, prompts, and local paths remain strictly on this machine. Signing creates a draft; publishing requires separate authorization.
        </p>
        <div className="grid gap-2 text-xs sm:grid-cols-3">
          <label className="grid gap-1">
            <span>Model Generation</span>
            <select
              className="wb-input"
              value={selectedGenerationId}
              onChange={(e) => setSelectedGenerationId(e.target.value)}
            >
              {MODEL_GENERATIONS.map((g) => (
                <option key={g.id} value={g.id}>{g.label}</option>
              ))}
            </select>
          </label>
          <label className="grid gap-1">
            <span>Model Family</span>
            <input className="wb-input" value={modelFamily} onChange={(e) => setModelFamily(e.target.value)} placeholder="e.g. qwen-coder" />
          </label>
          <label className="grid gap-1">
            <span>Base Model Reference</span>
            <input className="wb-input" value={baseModelRef} onChange={(e) => setBaseModelRef(e.target.value)} placeholder="e.g. base-model-pinned" />
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="wb-btn" disabled={saving || loading} onClick={() => void handlePreviewProvenance()}>
            Preview Public Fields
          </button>
          <button
            type="button"
            className="wb-btn wb-btn-primary"
            disabled={saving || loading || !previewSummary}
            onClick={() =>
              previewSummary &&
              setModalAction({
                kind: 'sign_provenance',
                title: 'Sign Provenance Card (Draft)',
                termsPreview: JSON.stringify(previewSummary.summary, null, 2),
              })
            }
          >
            Sign Provenance Card
          </button>
        </div>

        {cards.length > 0 && (
          <ul className="space-y-2">
            {cards.map((card) => (
              <li key={card.summary.cardId} className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--wb-border)] p-2.5 text-xs">
                <div>
                  <span className="font-medium">{card.summary.cardId}</span> · {card.summary.generationId} ·{' '}
                  <span className="uppercase">{card.publicationStatus}</span>
                  {card.pqCosignature && (
                    <span className="ml-2 inline-flex items-center gap-1 opacity-80">
                      <CheckCircle2 size={12} aria-hidden="true" /> Ed25519 + {card.pqCosignature.algorithm}
                    </span>
                  )}
                </div>
                {card.publicationStatus === 'draft' && (
                  <button
                    type="button"
                    className="wb-btn"
                    disabled={saving || loading}
                    onClick={() =>
                      setModalAction({
                        kind: 'publish_provenance',
                        cardId: card.summary.cardId,
                        title: `Publish Provenance Card (${card.summary.cardId})`,
                        termsPreview: `summaryDigest: ${card.summaryDigest}\nRequires a separate publication DecisionReceipt (signing receipt cannot be reused).`,
                      })
                    }
                  >
                    Publish Card
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Accessible DecisionReceipt Confirmation Dialog (Focus-Trapped) */}
      {modalAction && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="lm-dialog-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <div ref={modalRef} className="wb-card w-full max-w-lg space-y-3 p-5">
            <h3 id="lm-dialog-title" className="text-sm font-semibold">{modalAction.title}</h3>
            <pre className="max-h-48 overflow-auto rounded border border-[var(--wb-border)] p-2 text-[11px]">{modalAction.termsPreview}</pre>
            <label className="grid gap-1 text-xs">
              <span>Signed DecisionReceipt JSON (optional for initial proposal)</span>
              <textarea
                className="wb-input min-h-[84px] font-mono text-[11px]"
                value={receiptJson}
                onChange={(e) => setReceiptJson(e.target.value)}
                placeholder='{"payload":{...},"signature":"..."}'
              />
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" className="wb-btn" disabled={saving} onClick={() => setModalAction(null)}>
                Cancel
              </button>
              <button type="button" className="wb-btn wb-btn-primary" disabled={saving || loading} onClick={() => void confirmModal()}>
                Confirm
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
