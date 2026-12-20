// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useEffect, useState, type ReactNode } from 'react';
import { Briefcase, RefreshCw } from 'lucide-react';
import {
  extractErrorMessage,
  listLaborMarketContracts,
  listLaborMarketSpecialists,
  listModelProvenanceCards,
  type PaginatedResponse,
} from '../api';
import { toast } from '../components/Toast';

interface RecordsProps<T> {
  title: string;
  read: (page: number, signal: AbortSignal) => Promise<PaginatedResponse<T>>;
  children: (item: T) => ReactNode;
}

// Independent requests keep contracts visible even if a card store needs repair.
// Invalidate the previous result when reloading so it cannot look current on failure.
function Records<T>({ title, read, children }: RecordsProps<T>) {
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
      if (page > last) setPage(last);
      else setResult(response);
    }).catch((err: unknown) => {
      if (request.signal.aborted) return;
      const message = extractErrorMessage(err);
      setError(message);
      toast.error(title + ': ' + message);
    });
    return () => request.abort();
  }, [read, page, refresh, title]);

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
        <button type="button" className="wb-btn" aria-label={'Refresh ' + title} disabled={loading} onClick={() => load(page)}>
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
          <button type="button" className="wb-btn" disabled={page <= 1} onClick={() => load(page - 1)}
            aria-label={'Previous page of ' + title}>Previous</button>
          <button type="button" className="wb-btn" disabled={page >= pages} onClick={() => load(page + 1)}
            aria-label={'Next page of ' + title}>Next</button>
        </div>
      )}
    </section>
  );
}

export function LaborMarket() {
  return (
    <section aria-labelledby="labor-market-heading" className="space-y-4">
      <h2 id="labor-market-heading" className="flex items-center gap-2 text-lg font-semibold">
        <Briefcase size={18} aria-hidden="true" /> Labor Market &amp; Model Provenance
      </h2>
      <p className="text-sm">
        <strong>Browse only.</strong> You can inspect local records here. Hiring, escrow approvals,
        settlement, disputes, card signing and publication are unavailable in this view.
        Live payments are disabled for the Labor Market.
      </p>

      <Records title="Specialists" read={listLaborMarketSpecialists}>
        {(s) => (
          <li key={s.specialistDid} className="space-y-1 border-t border-[var(--wb-border)] pt-3">
            <strong>{s.displayName}</strong>
            <p className="text-xs">{s.specialistDid}</p>
            <p className="text-xs">
              {s.passportVerified ? 'Passport verified' : 'Passport unverified'} · Recorded trust score {s.reputation.trustScore}
              {' '}· Verified buyers {s.reputation.verifiedBuyerCount}
            </p>
          </li>
        )}
      </Records>

      <Records title="Contracts" read={listLaborMarketContracts}>
        {(c) => (
          <li key={c.contractId} className="space-y-2 border-t border-[var(--wb-border)] pt-3">
            <p><strong>{c.contractId}</strong> · {c.status}</p>
            <p>{c.terms.settlementMode === 'simulated' ? 'Simulation · No funds moved' : 'Recorded agreement · Live execution unavailable'}</p>
            <p className="text-xs">{c.terms.specialistDid} · {c.terms.network} · Budget {c.terms.maxBudgetAtomic} {c.terms.assetId} (atomic units)</p>
            {c.pendingDisposition && <p>Disposition pending reconciliation</p>}
            {c.autoRetryPaused && <p>Automatic retries paused</p>}
            <dl className="grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
              {[
                ['Payment', c.paymentObservation], ['Fulfillment', c.fulfillmentObservation],
                ['Acceptance', c.buyerAcceptanceObservation], ['Artifact', c.artifactAvailabilityObservation],
                ['Escrow', c.escrowDispositionObservation], ['Criteria timing', c.criteriaTimingStatus],
              ].map(([label, value]) => (
                <div key={label}><dt className="font-medium">{label}</dt><dd>{value ?? 'Unknown'}</dd></div>
              ))}
            </dl>
          </li>
        )}
      </Records>

      <Records title="Model provenance cards" read={listModelProvenanceCards}>
        {({ summary, publicationStatus }) => (
          <li key={summary.cardId} className="space-y-1 border-t border-[var(--wb-border)] pt-3">
            <p><strong>{summary.modelFamily}</strong> · Local status {publicationStatus}</p>
            <p className="text-xs">{summary.cardId} · Generation {summary.generationId}</p>
            <p className="text-xs">Recorded expiry {summary.expiresAt}</p>
            <p className="text-xs">This view does not verify signatures, measured performance or external publication.</p>
          </li>
        )}
      </Records>
    </section>
  );
}
