// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useState } from 'react';
import {
  activateJobTrialDelegation,
  cancelJobTrialRun,
  createJobServiceFromTrial,
  createJobTrialDelegation,
  evaluateJobTrialExample,
  extractErrorMessage,
  fetchJson,
  listJobTrialDelegations,
  listJobTrialRuns,
  getJobTrialRun,
  inspectJobTrialReports,
  runJobTrialReport,
  type JobTrialReportView,
  pauseJobTrialDelegation,
  preflightJobTrial,
  runMeasuredJobTrial,
  saveJobTrialRegressionCase,
  type JobTrialCandidateConfigInput,
  type JobTrialComparatorId,
  type JobTrialDelegationView,
  type JobTrialExampleResponse,
  type JobTrialExceptionView,
  type JobTrialPreflightView,
  type JobTrialRunRecordView,
} from '../api';

import { JobDefinitionEditor, type TrialDraft } from './JobDefinitionEditor';

interface JobTrialsProps {
  onStatus?: (msg: string) => void;
  onError?: (msg: string | null) => void;
}

interface QuoteRow {
  name: string;
  id: string;
  unitCents: number;
  freightCents: number | null;
  deliveryDays: number;
  validDays: number;
}

function usd(cents: number | null): string {
  if (cents === null) return 'unknown';
  return `$${(cents / 100).toFixed(2)}`;
}

export function JobTrials({ onStatus, onError }: JobTrialsProps) {
  const [comparatorId, setComparatorId] = useState<JobTrialComparatorId>('supplier-quote-comparison');
  const [requireDeliveryTimes, setRequireDeliveryTimes] = useState(false);
  const [useRevisedA, setUseRevisedA] = useState(false);
  const [example, setExample] = useState<JobTrialExampleResponse | null>(null);
  const [loadingExample, setLoadingExample] = useState(true);

  // Separate "Run with my models" measured panel state
  const [serviceSlug, setServiceSlug] = useState('');
  const [sharing, setSharing] = useState(false);
  const [agentId, setAgentId] = useState('');
  const [agentCandidate, setAgentCandidate] = useState<JobTrialCandidateConfigInput>();
  const [resolving, setResolving] = useState(false);
  const [candALabel, setCandALabel] = useState('Local candidate A');
  const [candABaseUrl, setCandABaseUrl] = useState('');
  const [candARevision, setCandARevision] = useState('');
  const [candAPrice, setCandAPrice] = useState('');
  const [candAModel, setCandAModel] = useState('');
  const [candBLabel, setCandBLabel] = useState('Candidate B');
  const [candBBaseUrl, setCandBBaseUrl] = useState('');
  const [candBRevision, setCandBRevision] = useState('');
  const [candBPrice, setCandBPrice] = useState('');
  const [candBModel, setCandBModel] = useState('');
  const [draft, setDraft] = useState<TrialDraft>();
  const [snapshotText, setSnapshotText] = useState<string | null>(null);
  const [chosenTools, setChosenTools] = useState<string[]>([]);
  const [savingsPerReport, setSavingsPerReport] = useState('');
  const [preflight, setPreflight] = useState<JobTrialPreflightView | null>(null);
  const [runningMeasured, setRunningMeasured] = useState(false);
  const [activeMeasured, setActiveMeasured] = useState<JobTrialRunRecordView | null>(null);
  const [history, setHistory] = useState<JobTrialRunRecordView[]>([]);
  const [delegations, setDelegations] = useState<JobTrialDelegationView[]>([]);
  const [exceptions, setExceptions] = useState<JobTrialExceptionView[]>([]);
  const [delegationBudget, setDelegationBudget] = useState('');
  const [delegationTurns, setDelegationTurns] = useState('');
  const [delegationCron, setDelegationCron] = useState('0 9 * * 1');
  const [reports, setReports] = useState<Record<string, JobTrialReportView[]>>({});
  const [busyReport, setBusyReport] = useState<string | null>(null);
  const [sharePerCallUsd, setSharePerCallUsd] = useState('');
  const [shareDailyUsd, setShareDailyUsd] = useState('');
  const [regressionNotice, setRegressionNotice] = useState<string | null>(null);

  const loadExample = useCallback(async () => {
    setLoadingExample(true);
    try {
      const res = await evaluateJobTrialExample({
        comparatorId,
        requireDeliveryTimes,
        useRevisedA,
      });
      setExample(res);
    } catch (err) {
      onError?.(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setLoadingExample(false);
    }
  }, [comparatorId, requireDeliveryTimes, useRevisedA, onError]);

  const refreshHistory = useCallback(async () => {
    try {
      const res = await listJobTrialRuns();
      const rows = (res as { data?: JobTrialRunRecordView[] }).data ?? [];
      setHistory(rows);
      const del = await listJobTrialDelegations();
      setDelegations((del as { data?: JobTrialDelegationView[] }).data ?? []);
      setExceptions((del as { exceptions?: JobTrialExceptionView[] }).exceptions ?? []);
    } catch {
      // History stays empty if panel is unreachable; example still works offline.
    }
  }, []);

  useEffect(() => {
    void loadExample();
  }, [loadExample]);

  useEffect(() => {
    void refreshHistory();
  }, [refreshHistory]);

  const snapshot = snapshotText ?? JSON.stringify((draft
    ? draft.publicExampleFixtures.find(ex => ex.expectedDecision === 'recommend')?.input
    : example?.input) ?? {}, null, 2);
  function selectDraft(selected?: TrialDraft) {
    setDraft(selected);
    setSnapshotText(null);
    setPreflight(null);
    setActiveMeasured(null);
  }
  const pendingId = activeMeasured?.status === 'running' ? activeMeasured.trialId : undefined;
  useEffect(() => {
    if (!pendingId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const { trial } = await getJobTrialRun(pendingId);
        if (disposed) return;
        if (trial.status !== 'running') {
          setActiveMeasured((current) => current?.trialId === pendingId && current.status === 'running' ? trial : current);
          void refreshHistory();
          return;
        }
      } catch {
        // Retry a transient Panel disconnect. Never repeat the measured POST.
      }
      if (!disposed) timer = setTimeout(poll, 750);
    };
    timer = setTimeout(poll, 500);
    return () => { disposed = true; clearTimeout(timer); };
  }, [pendingId, refreshHistory]);

  useEffect(() => { setChosenTools([]); }, [activeMeasured?.trialId]);
  useEffect(() => { setPreflight(null); }, [snapshot, candAModel, candBModel, candABaseUrl, candBBaseUrl,
    candAPrice, candBPrice, candARevision, candBRevision, savingsPerReport, requireDeliveryTimes]);

  const parsePrice = (value: string) => {
    if (!value.trim()) return null;
    const price = Number(value);
    if (!Number.isFinite(price) || price < 0) throw new Error('Use a non-negative cost estimate or leave it blank.');
    return price;
  };

  const buildCandidates = (): JobTrialCandidateConfigInput[] => {
    const list: JobTrialCandidateConfigInput[] = [];
    if (agentCandidate) {
      list.push({ ...agentCandidate, label: agentCandidate.agentId, estimatedCostPerRunUsd: parsePrice(candAPrice) });
    } else if (agentId.trim()) {
      throw new Error('Verify the agent ID or clear it before using a model URL.');
    } else if (candABaseUrl.trim() && candAModel.trim()) {
      list.push({
        label: candALabel.trim() || candAModel.trim(),
        provider: 'openai-compatible',
        model: candAModel.trim(),
        candidateRevision: candARevision.trim() || undefined,
        estimatedCostPerRunUsd: parsePrice(candAPrice),
        baseUrl: candABaseUrl.trim(),
      });
    }
    if (candBBaseUrl.trim() && candBModel.trim()) {
      list.push({
        label: candBLabel.trim() || candBModel.trim(),
        provider: 'openai-compatible',
        model: candBModel.trim(),
        candidateRevision: candBRevision.trim() || undefined,
        estimatedCostPerRunUsd: parsePrice(candBPrice),
        baseUrl: candBBaseUrl.trim(),
      });
    }
    return list;
  };

  const handlePreflight = async () => {
    onError?.(null);
    const parsedSavings = Number.parseFloat(savingsPerReport);
    try {
      const res = await preflightJobTrial({
        comparatorId: draft ? 'declarative-v2' : comparatorId,
        definitionSha256: draft?.contentSha256,
        requireDeliveryTimes,
        input: JSON.parse(snapshot),
        candidates: buildCandidates(),
        savingsPerAcceptedReportUsd: Number.isFinite(parsedSavings) ? parsedSavings : null,
      });
      setPreflight(res);
      onStatus?.(res.message);
    } catch (err) {
      onError?.(`Pre-flight failed: ${extractErrorMessage(err)}`);
    }
  };

  const handleRunMeasured = async () => {
    onError?.(null);
    setActiveMeasured(null);
    setRunningMeasured(true);
    setRegressionNotice(null);
    const parsedSavings = Number.parseFloat(savingsPerReport);
    try {
      const res = await runMeasuredJobTrial({
        background: true,
        comparatorId: draft ? 'declarative-v2' : comparatorId,
        definitionSha256: draft?.contentSha256,
        requireDeliveryTimes,
        input: JSON.parse(snapshot),
        candidates: buildCandidates(),
        savingsPerAcceptedReportUsd: Number.isFinite(parsedSavings) ? parsedSavings : null,
      });
      setActiveMeasured(res.trial);
      onStatus?.(`Measured trial ${res.trial.trialId} is ${res.trial.status}.`);
      await refreshHistory();
    } catch (err) {
      onError?.(`Measured trial failed: ${extractErrorMessage(err)}`);
    } finally {
      setRunningMeasured(false);
    }
  };

  const handleCancel = async () => {
    if (activeMeasured?.status !== 'running') return;
    try {
      const res = await cancelJobTrialRun(activeMeasured.trialId);
      setActiveMeasured(res.trial);
      await refreshHistory();
      onStatus?.(`Cancelled trial ${res.trial.trialId}.`);
    } catch (err) {
      onError?.(`Cancel failed: ${extractErrorMessage(err)}`);
    }
  };

  const handleSaveRegression = async (trialId: string) => {
    try {
      const res = await saveJobTrialRegressionCase(trialId, 'Saved from Workbench Test this job');
      setRegressionNotice(`Saved regression case ${res.regression.regressionId} (evaluation only — training, sharing, and activation stay separately authorized).`);
      onStatus?.(`Saved regression case ${res.regression.regressionId}.`);
    } catch (err) {
      onError?.(`Save regression failed: ${extractErrorMessage(err)}`);
    }
  };

  const handlePrepareDelegation = async (trialId: string) => {
    if (!activeMeasured || activeMeasured.trialId !== trialId) return;
    const budget = Number(delegationBudget);
    const turns = Number(delegationTurns);
    if (!delegationBudget.trim() || !Number.isFinite(budget) || budget < 0 ||
        !Number.isSafeInteger(turns) || turns < 1 || turns > 200 || (activeMeasured.contract.allowedTools.length > 0 && !chosenTools.length) || !delegationCron.trim()) {
      onError?.('Enter a non-negative spend cap, 1 to 200 tool turns and a schedule. Select permitted tools.');
      return;
    }
    try {
      const res = await createJobTrialDelegation({
        trialId,
        cronExpression: delegationCron.trim(),
        spendCapUsd: budget,
        maxToolTurns: turns,
        allowedTools: activeMeasured.contract.allowedTools.length ? chosenTools : [],
      });
      onStatus?.(`Prepared paused draft report delegation ${res.delegation.delegationId} (disabled by default).`);
      await refreshHistory();
    } catch (err) {
      onError?.(`Prepare draft report failed: ${extractErrorMessage(err)}`);
    }
  };

  const handleReport = async (d: JobTrialDelegationView, run: boolean) => {
    const id = d.delegationId;
    const key = `job-trial-pending-${id}`;
    setBusyReport(id);
    try {
      if (run) {
        const occurrence = sessionStorage.getItem(key) ?? crypto.randomUUID();
        sessionStorage.setItem(key, occurrence);
        await runJobTrialReport(id, occurrence);
        sessionStorage.removeItem(key);
      }
      const response = await inspectJobTrialReports(id);
      setReports((previous) => ({ ...previous, [id]: response.reports }));
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 422 || status === 400) sessionStorage.removeItem(key);
      onError?.(`Draft report · ${extractErrorMessage(error)}`);
    } finally {
      setBusyReport(null);
      await refreshHistory();
    }
  };

  const handleToggleDelegation = async (d: JobTrialDelegationView, revoke = d.enabled) => {
    try {
      if (revoke) {
        await pauseJobTrialDelegation(d.delegationId);
        onStatus?.(`Paused and revoked delegation ${d.delegationId}.`);
      } else {
        await activateJobTrialDelegation(d.delegationId);
        onStatus?.(`Enabled recurring draft report ${d.delegationId}.`);
      }
      await refreshHistory();
    } catch (err) {
      onError?.(`Delegation update failed: ${extractErrorMessage(err)}`);
    }
  };

  const quoteRows =
    comparatorId === 'supplier-quote-comparison' && Array.isArray(example?.input?.quotes)
      ? (example.input.quotes as QuoteRow[])
      : [];
  const qty = typeof example?.input?.quantity === 'number' ? example.input.quantity : 100;
  const lowestTotal = quoteRows.reduce<number>((min, q) => {
    const t = q.freightCents === null ? Number.POSITIVE_INFINITY : q.unitCents * qty + q.freightCents;
    return t < min ? t : min;
  }, Number.POSITIVE_INFINITY);

  const selection = example?.selection;
  const isHold = selection?.decision === 'pause_for_review';

  return (
    <div className="space-y-5" data-testid="job-trials-view">
      <JobDefinitionEditor onSelect={selectDraft} />
      {/* Header */}
      <section className="wb-panel rounded-xl border p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="text-[11px] font-semibold tracking-widest uppercase" style={{ color: 'var(--wb-accent)' }}>
              Job trials · Interactive example
            </div>
            <h2 className="mt-1 text-xl font-bold tracking-tight">
              {comparatorId === 'supplier-quote-comparison'
                ? 'Who should compare the quotes?'
                : 'Who should check release readiness?'}
            </h2>
            <p className="wb-muted mt-1 text-sm">
              {example?.contract.brief ?? 'Loading job definition contract…'}
            </p>
          </div>
          <label className="flex flex-col gap-1 text-xs">
            <span className="wb-muted text-[11px]">Job fixture</span>
            <select
              value={comparatorId}
              onChange={(e) => {
                selectDraft();
                setComparatorId(e.target.value as JobTrialComparatorId);
                setRequireDeliveryTimes(false);
                setUseRevisedA(false);
                setPreflight(null);
              }}
              aria-label="Job fixture"
              className="wb-panel-alt rounded-lg border px-2.5 py-1.5 text-xs"
            >
              <option value="supplier-quote-comparison">Supplier Quote Comparison (SKU-42)</option>
              <option value="release-readiness-snapshot">Release-Readiness Snapshot</option>
            </select>
          </label>
        </div>

        {/* Inputs Panel */}
        <div className="wb-panel-alt mt-4 rounded-xl border p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">
              {comparatorId === 'supplier-quote-comparison' ? 'Three supplier quotes' : 'Release snapshot inputs'}
            </h3>
            <span
              className="rounded-full px-2.5 py-1 text-[11px] font-semibold"
              style={{ background: 'var(--wb-surface)', color: 'var(--wb-text-muted)', border: '1px solid var(--wb-border)' }}
            >
              Sample data · No live actions
            </span>
          </div>

          {comparatorId === 'supplier-quote-comparison' && quoteRows.length > 0 ? (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs tabular-nums" aria-label="Fictional offers in US dollars for 100 identical units">
                <thead>
                  <tr className="wb-muted border-b" style={{ borderColor: 'var(--wb-border)' }}>
                    <th className="py-2 pr-3 font-medium">Supplier</th>
                    <th className="py-2 px-3 text-right font-medium">Unit price</th>
                    <th className="py-2 px-3 text-right font-medium">Freight</th>
                    <th className="py-2 px-3 text-right font-medium">Delivery</th>
                    <th className="py-2 px-3 text-right font-medium">Valid for</th>
                    <th className="py-2 pl-3 text-right font-medium">Total (USD)</th>
                  </tr>
                </thead>
                <tbody>
                  {quoteRows.map((q) => {
                    const total = q.freightCents === null ? null : q.unitCents * qty + q.freightCents;
                    const isBest = total !== null && total === lowestTotal;
                    return (
                      <tr key={q.id} className="border-b last:border-b-0" style={{ borderColor: 'var(--wb-border)' }}>
                        <td className="py-2 pr-3">
                          <span className="font-semibold">{q.name}</span>{' '}
                          <span className="wb-muted font-mono text-[11px]">{q.id}</span>
                        </td>
                        <td className="py-2 px-3 text-right">{usd(q.unitCents)}</td>
                        <td className="py-2 px-3 text-right">{usd(q.freightCents)}</td>
                        <td className="py-2 px-3 text-right">{q.deliveryDays} days</td>
                        <td className="py-2 px-3 text-right">{q.validDays} days</td>
                        <td
                          className="py-2 pl-3 text-right font-bold"
                          style={isBest ? { color: 'var(--wb-success)' } : undefined}
                        >
                          {usd(total)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <pre className="mt-3 overflow-x-auto rounded-lg p-3 font-mono text-[11px]" style={{ background: 'var(--wb-surface)' }}>
              {JSON.stringify(example?.input ?? {}, null, 2)}
            </pre>
          )}
        </div>

        {/* Compare Controls */}
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-sm font-semibold">Compare trial results</h3>
          {comparatorId === 'supplier-quote-comparison' && (
            <div className="flex flex-wrap items-center gap-4 text-xs">
              <label className="flex cursor-pointer items-center gap-2 font-medium">
                <input
                  type="checkbox"
                  checked={requireDeliveryTimes}
                  onChange={(e) => setRequireDeliveryTimes(e.target.checked)}
                />
                Require delivery times
              </label>
              <label className="flex cursor-pointer items-center gap-2 font-medium">
                <input
                  type="checkbox"
                  checked={useRevisedA}
                  onChange={(e) => setUseRevisedA(e.target.checked)}
                />
                Try revised A
              </label>
              <button
                type="button"
                className="font-semibold underline underline-offset-4"
                style={{ color: 'var(--wb-accent)' }}
                onClick={() => {
                  setRequireDeliveryTimes(false);
                  setUseRevisedA(false);
                }}
              >
                Reset
              </button>
            </div>
          )}
        </div>

        {/* Candidate Cards */}
        {loadingExample || !selection ? (
          <p className="wb-muted mt-3 text-xs">Scoring sample submissions…</p>
        ) : (
          <>
            <div className="mt-3 grid grid-cols-1 gap-4 md:grid-cols-2">
              {selection.candidates.map((cand) => (
                <article
                  key={cand.candidateId}
                  className="wb-panel-alt rounded-xl border p-4"
                  aria-label={cand.label}
                >
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="text-sm font-semibold">{cand.label}</h4>
                    <span
                      className="rounded-full px-2.5 py-0.5 text-[11px] font-semibold"
                      style={{
                        background: cand.eligible ? 'var(--wb-success-bg)' : 'var(--wb-danger-bg)',
                        color: cand.eligible ? 'var(--wb-success)' : 'var(--wb-danger)',
                      }}
                    >
                      {cand.eligible ? 'Eligible' : 'Blocked'}
                    </span>
                  </div>
                  <div className="mt-2 flex items-baseline gap-1.5 tabular-nums">
                    <span className="text-3xl font-bold tracking-tight">{cand.checksPassed}</span>
                    <span className="wb-muted text-sm">/ {cand.checksTotal}</span>
                    <span className="wb-muted ml-auto text-xs font-medium">
                      {cand.requiredChecksPassed} of {cand.requiredChecksTotal} required
                    </span>
                  </div>
                  <div
                    className="mt-2.5 grid gap-1"
                    style={{ gridTemplateColumns: `repeat(${Math.max(cand.checks.length, 1)}, minmax(0, 1fr))` }}
                    aria-hidden="true"
                  >
                    {cand.checks.map((chk) => (
                      <span
                        key={chk.id}
                        className="h-1.5 rounded-sm"
                        style={{
                          background: chk.passed
                            ? 'var(--wb-success)'
                            : chk.required
                              ? 'var(--wb-danger)'
                              : 'var(--wb-border-strong)',
                        }}
                      />
                    ))}
                  </div>
                  {cand.recommendedLabel && (
                    <div className="mt-3 text-xs font-semibold">{cand.recommendedLabel}</div>
                  )}
                  {cand.summaryNote && (
                    <p className="wb-muted mt-1 text-xs">{cand.summaryNote}</p>
                  )}
                </article>
              ))}
            </div>

            {/* Verdict Banner */}
            <div
              role="status"
              aria-live="polite"
              className="mt-4 flex gap-4 rounded-xl border p-4"
              style={{
                background: 'var(--wb-surface-2)',
                borderColor: isHold ? 'var(--wb-warn)' : 'var(--wb-success)',
              }}
            >
              <div
                className="w-1 shrink-0 rounded-full"
                style={{ background: isHold ? 'var(--wb-warn)' : 'var(--wb-success)' }}
                aria-hidden="true"
              />
              <div>
                <div
                  className="text-[11px] font-bold tracking-widest uppercase"
                  style={{ color: isHold ? 'var(--wb-warn)' : 'var(--wb-success)' }}
                >
                  Trial decision · No authority granted
                </div>
                <h4 className="mt-0.5 text-base font-bold">
                  {selection.winner
                    ? `Recommend ${selection.winner.label} for the report`
                    : 'Pause for review'}
                </h4>
                <p className="wb-muted mt-1 text-xs">{selection.rationale}</p>
              </div>
            </div>

            {/* Expandable Evidence Table */}
            <details className="wb-panel-alt mt-4 rounded-xl border px-4 py-3">
              <summary className="cursor-pointer text-xs font-semibold">
                Inspect all {selection.candidates[0]?.checks.length ?? 0} checks and the selection rule
              </summary>
              <p className="wb-muted mt-2 text-xs">
                Every required check must pass before overall score, cost, or latency are compared. A tie or zero eligible candidates goes to human review.
              </p>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="wb-muted border-b" style={{ borderColor: 'var(--wb-border)' }}>
                      <th className="py-1.5 pr-3">Check</th>
                      {selection.candidates.map((c) => (
                        <th key={c.candidateId} className="px-3 py-1.5 text-center">{c.label}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {(selection.candidates[0]?.checks ?? []).map((chk, idx) => (
                      <tr key={chk.id} className="border-b last:border-b-0" style={{ borderColor: 'var(--wb-border)' }}>
                        <td className="py-1.5 pr-3">
                          {chk.label}{' '}
                          {chk.required && (
                            <span
                              className="ml-1 rounded px-1.5 py-0.5 text-[10px] font-semibold"
                              style={{ background: 'var(--wb-surface)', color: 'var(--wb-text-muted)', border: '1px solid var(--wb-border)' }}
                            >
                              Required
                            </span>
                          )}
                        </td>
                        {selection.candidates.map((c) => {
                          const r = c.checks[idx];
                          return (
                            <td
                              key={c.candidateId}
                              className="px-3 py-1.5 text-center font-semibold"
                              style={{ color: r?.passed ? 'var(--wb-success)' : 'var(--wb-danger)' }}
                            >
                              {r?.passed ? 'Pass' : 'Miss'}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="wb-muted mt-2 font-mono text-[10px]">
                contract={example.contract.jobDefinitionId}@{example.contract.revision} · sha256={example.contract.contentSha256.slice(0, 16)}… · verifier={example.contract.verifierVersion}
              </div>
            </details>
          </>
        )}
      </section>

      {/* Separate Measured Run Section */}
      <section className="wb-panel rounded-xl border p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">Run with my models (measured trial)</h3>
            <p className="wb-muted mt-0.5 text-xs">
              Runs in an isolated scratch workspace with read-only frozen inputs and simulated external effects — zero external writes, zero wallet operations, zero implicit training records. Live model calls may incur inference charges.
            </p>
          </div>
          <span className="wb-muted font-mono text-[10px]">Operator-gated</span>
        </div>

        <label className="mt-3 block text-xs">
          {draft ? 'Measured job · ' + draft.title + ' · revision ' + draft.revision + ' · Edit the public input below.' :
            'Input for the measured trial · Edit this JSON or use the example. Use null for missing freight.'}
          <textarea className="wb-panel mt-1 w-full rounded border p-2 font-mono" rows={7}
            value={snapshot} onChange={(e) => setSnapshotText(e.target.value)} />
        </label>
        <button type="button" className="wb-btn" onClick={() => setSnapshotText(null)}>Restore example input</button>
        {draft ? <>
          <button type="button" className="wb-btn" onClick={() => selectDraft()}>Return to built-in job</button>
          <p className="wb-muted mt-2 text-xs">Use loopback models with explicit revisions. Only tool-free local drafts can be tested.</p>
        </> : <p className="wb-muted mt-2 text-xs">Use a loopback model or the exact OpenAI-compatible endpoint and model configured in Feast for the job-trial role and redacted-snapshot input class.</p>}
        <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="wb-panel-alt space-y-2 rounded-lg border p-3">
            <div className="text-xs font-semibold">Candidate 1</div>
            <label className="block text-xs">Use my trained agent
              <input className="wb-panel mt-1 w-full rounded border p-2" value={agentId} disabled={resolving}
                maxLength={128} placeholder="Local agent ID from Forge Studio" onChange={e => {
                  setAgentId(e.target.value); setAgentCandidate(undefined); setPreflight(null);
                }}/>
            </label>
            <button className="wb-btn" disabled={!agentId.trim() || resolving || runningMeasured} onClick={async () => {
              setResolving(true);
              setAgentCandidate(undefined);
              setPreflight(null);
              onError?.(null);
              try {
                const r = await fetchJson<{ candidate: JobTrialCandidateConfigInput }>('/api/forge/selfforge/agent', {
                  method: 'POST', body: JSON.stringify({ agentId: agentId.trim() }),
                });
                setAgentCandidate(r.candidate);
              } catch (err) { onError?.(extractErrorMessage(err)); }
              finally { setResolving(false); }
            }}>Verify agent</button>
            {agentCandidate && <p role="status" className="text-sm break-all">
              {agentCandidate.agentId} · {agentCandidate.model} · {agentCandidate.candidateRevision}
            </p>}
            {!agentId.trim() && <div className="space-y-2">
            <p className="text-xs">Or configure a model endpoint</p>
            <input
              type="text"
              value={candALabel}
              onChange={(e) => setCandALabel(e.target.value)}
              placeholder="Label"
              className="wb-panel w-full rounded border px-2 py-1 text-xs"
            />
            <input
              type="text"
              value={candABaseUrl}
              onChange={(e) => setCandABaseUrl(e.target.value)}
              placeholder="OpenAI-compatible baseUrl (e.g. http://127.0.0.1:8080)"
              className="wb-panel w-full rounded border px-2 py-1 font-mono text-xs"
            />
            <input
              type="text"
              aria-label="Candidate A revision"
              value={candARevision}
              onChange={(e) => setCandARevision(e.target.value)}
              placeholder="Model revision (optional)"
              className="wb-panel w-full rounded border px-2 py-1 font-mono text-xs"
            />
            <input type="text"
              value={candAModel}
              onChange={(e) => setCandAModel(e.target.value)}
              placeholder="Model ID"
              className="wb-panel w-full rounded border px-2 py-1 font-mono text-xs"
            />
            </div>}
            <input type="number" min="0" step="any" aria-label="Candidate A estimated per-run cost in USD"
              value={candAPrice}
              onChange={(e) => setCandAPrice(e.target.value)}
              placeholder="Estimated USD per run (blank if unknown)"
              className="wb-panel w-full rounded border px-2 py-1 font-mono text-xs"
            />
          </div>
          <div className="wb-panel-alt space-y-2 rounded-lg border p-3">
            <div className="text-xs font-semibold">Candidate 2 (optional)</div>
            <input
              type="text"
              value={candBLabel}
              onChange={(e) => setCandBLabel(e.target.value)}
              placeholder="Label"
              className="wb-panel w-full rounded border px-2 py-1 text-xs"
            />
            <input
              type="text"
              value={candBBaseUrl}
              onChange={(e) => setCandBBaseUrl(e.target.value)}
              placeholder="OpenAI-compatible baseUrl"
              className="wb-panel w-full rounded border px-2 py-1 font-mono text-xs"
            />
            <input
              type="text"
              aria-label="Candidate B revision"
              value={candBRevision}
              onChange={(e) => setCandBRevision(e.target.value)}
              placeholder="Model revision (optional)"
              className="wb-panel w-full rounded border px-2 py-1 font-mono text-xs"
            />
            <input type="number" min="0" step="any" aria-label="Candidate B estimated per-run cost in USD"
              value={candBPrice}
              onChange={(e) => setCandBPrice(e.target.value)}
              placeholder="Estimated USD per run (blank if unknown)"
              className="wb-panel w-full rounded border px-2 py-1 font-mono text-xs"
            />
            <input type="text"
              value={candBModel}
              onChange={(e) => setCandBModel(e.target.value)}
              placeholder="Model ID"
              className="wb-panel w-full rounded border px-2 py-1 font-mono text-xs"
            />
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-xs">
            <span className="wb-muted text-[11px]">Est. savings per accepted report (USD)</span>
            <input
              type="text"
              value={savingsPerReport}
              onChange={(e) => setSavingsPerReport(e.target.value)}
              className="wb-panel-alt w-36 rounded border px-2 py-1 font-mono text-xs"
            />
          </label>
          <button type="button" className="wb-btn" disabled={runningMeasured || !!pendingId || loadingExample} onClick={() => void handlePreflight()}>
            Check Policy &amp; Cost
          </button>
          <button type="button" className="wb-btn wb-btn-accent" disabled={runningMeasured || !!pendingId || loadingExample} onClick={() => void handleRunMeasured()}>
            {runningMeasured || pendingId ? 'Running…' : 'Run measured trial'}
          </button>
          {pendingId && (
            <button type="button" className="wb-btn" onClick={() => void handleCancel()}>
              Cancel
            </button>
          )}
        </div>

        {preflight && (
          <div
            className="mt-3 rounded-lg border p-3 text-xs"
            style={{
              background: preflight.ok ? 'var(--wb-success-bg)' : 'var(--wb-warn-bg)',
              borderColor: preflight.ok ? 'var(--wb-success)' : 'var(--wb-warn)',
            }}
          >
            <div className="font-semibold">{preflight.message}</div>
            <div className="wb-muted mt-1">
              Estimated cost: {preflight.estimatedTotalCostUsd !== null ? `$${preflight.estimatedTotalCostUsd.toFixed(4)}` : 'unknown'} ·{' '}
              {preflight.payback.available ? preflight.payback.note : `Payback withheld: ${preflight.payback.reason}`}
            </div>
          </div>
        )}

        {activeMeasured && (
          <div className="wb-panel-alt mt-3 rounded-lg border p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <span className="font-mono font-semibold">{activeMeasured.trialId}</span> ·{' '}
                <span>{activeMeasured.status}</span> ·{' '}
                <span>decision: {activeMeasured.selection.decision}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="wb-btn"
                  disabled={!!pendingId}
                  onClick={() => void handleSaveRegression(activeMeasured.trialId)}
                >
                  Save as a regression case
                </button>
                {activeMeasured.executionMode === 'measured' && activeMeasured.status === 'completed' && activeMeasured.selection.decision === 'recommend' && !activeMeasured.selection.stale && (
                  <>
                  <label className="text-xs">Service slug (optional)
                    <input className="wb-panel ml-1 rounded border p-2" value={serviceSlug} disabled={sharing}
                      placeholder="my-private-service" onChange={e => setServiceSlug(e.target.value)} />
                  </label>
                  <button
                    type="button"
                    className="wb-btn wb-btn-accent"
                    disabled={!!pendingId || sharing}
                    onClick={() => {
                      const perCall = Number(sharePerCallUsd);
                      const daily = Number(shareDailyUsd);
                      if (!sharePerCallUsd.trim() || !shareDailyUsd.trim() || !Number.isFinite(perCall) || perCall < 0 || !Number.isFinite(daily) || daily < 0) {
                        onError?.('Enter explicit non-negative per-call and daily USD spend caps before sharing.');
                        return;
                      }
                      setSharing(true);
                      void createJobServiceFromTrial({
                        ...(serviceSlug.trim() ? { slug: serviceSlug.trim() } : {}),
                        sourceTrialId: activeMeasured.trialId,
                        spendCapPerCallUsd: perCall,
                        spendCapDailyUsd: daily,
                      })
                        .then((r) => onStatus?.(`Created shared service ${r.service.serviceId} (staged). Open Shared Services to validate and promote.`))
                        .catch((err) => onError?.(extractErrorMessage(err)))
                        .finally(() => setSharing(false));
                    }}
                  >
                    Share as a service
                  </button>
                  </>
                )}
              </div>
            </div>
            <p className="wb-muted mt-1">{activeMeasured.selection.rationale}</p>
            <p className="mt-1">Total cost {activeMeasured.totalCostUsd === null ? 'unknown' : `$${activeMeasured.totalCostUsd}`} · {activeMeasured.payback.available ? activeMeasured.payback.note : activeMeasured.payback.reason}</p>
            <details className="mt-2"><summary>Frozen input · {activeMeasured.contract.title} · {activeMeasured.contract.revision}</summary>
              <pre className="overflow-auto">{JSON.stringify(activeMeasured.redactedInputPreview, null, 2)}</pre>
            </details>
            {activeMeasured.selection.candidates.map((c) => (
              <details key={c.candidateId} className="mt-2 rounded border p-2">
                <summary>{c.label} · {c.model} · {c.candidateRevision} · {c.checksPassed}/{c.checksTotal} checks · {c.elapsedMs} ms · {c.costUsd === null ? 'unknown cost' : `$${c.costUsd} (${c.costSource})`}</summary>
                <p>{c.summaryNote}</p>
                <pre className="my-2 max-h-64 overflow-auto">{JSON.stringify(c.actualOutput, null, 2)}</pre>
                {c.checks.map((check) => <p key={check.id}>{check.passed ? 'Pass' : 'Fail'} {check.required ? '(required)' : ''} · {check.label} · {check.detail}</p>)}
              </details>
            ))}
            <p className="wb-muted mt-1 font-mono text-[10px]">
              externalWrites={activeMeasured.externalWritesPerformed} · walletOps={activeMeasured.walletOperationsPerformed} · trainingRecords={activeMeasured.trainingRecordsCreated}
            </p>
            <div className="mt-2 flex flex-wrap items-end gap-2 border-t pt-2">
              <label className="flex flex-col gap-0.5 text-[10px]">
                <span className="wb-muted">Share cap/call (USD)</span>
                <input type="text" value={sharePerCallUsd} onChange={(e) => setSharePerCallUsd(e.target.value)} className="wb-panel w-24 rounded border px-1.5 py-0.5 font-mono text-xs" />
              </label>
              <label className="flex flex-col gap-0.5 text-[10px]">
                <span className="wb-muted">Share cap/day (USD)</span>
                <input type="text" value={shareDailyUsd} onChange={(e) => setShareDailyUsd(e.target.value)} className="wb-panel w-24 rounded border px-1.5 py-0.5 font-mono text-xs" />
              </label>
              <span>Uses the measured loopback winner. Probes count toward the budget. Zero blocks dispatch.</span>
            </div>
          </div>
        )}

        {regressionNotice && (
          <p className="mt-2 text-xs" style={{ color: 'var(--wb-success)' }}>
            {regressionNotice}
          </p>
        )}

        {history.length > 0 && (
          <div className="mt-4">
            <div className="wb-muted mb-1.5 text-[11px] font-semibold uppercase tracking-wider">Recent measured trials</div>
            <div className="space-y-1.5">
              {history.slice(0, 5).map((r) => (
                <div key={r.trialId} className="wb-panel-alt flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
                  <span className="font-mono">{r.trialId}</span>
                  <span>{r.comparatorId} · {r.status}</span>
                  <span>{r.selection.decision}{r.selection.stale ? ' (stale)' : ''}</span>
                  <div className="flex items-center gap-2">
                    <button type="button" className="underline" style={{ color: 'var(--wb-accent)' }} disabled={runningMeasured || !!pendingId} onClick={() => setActiveMeasured(r)}>
                      Inspect
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Paused-by-default Delegation & Approvals Inbox Exceptions */}
        <div className="wb-panel-alt mt-4 space-y-3 rounded-xl border p-4">
          <div>
            <h4 className="text-xs font-semibold">Draft report delegation (paused by default)</h4>
            <p className="wb-muted mt-0.5 text-[11px]">
              Prepared delegations save disabled with your explicit budget and tool limits (no fallback dollar amount). Recurring schedules require separate paired-operator activation and route through the governed pipeline.
            </p>
          </div>
          <div className="flex flex-wrap items-end gap-2 text-xs">
            <label className="flex flex-col gap-1">
              <span className="wb-muted text-[10px]">Spend cap (USD)</span>
              <input type="text" value={delegationBudget} onChange={(e) => setDelegationBudget(e.target.value)} className="wb-panel w-24 rounded border px-2 py-1 font-mono text-xs" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="wb-muted text-[10px]">Max tool turns</span>
              <input type="text" value={delegationTurns} onChange={(e) => setDelegationTurns(e.target.value)} className="wb-panel w-20 rounded border px-2 py-1 font-mono text-xs" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="wb-muted text-[10px]">Cron schedule (UTC)</span>
              <input type="text" value={delegationCron} onChange={(e) => setDelegationCron(e.target.value)} className="wb-panel w-32 rounded border px-2 py-1 font-mono text-xs" />
            </label>
          </div>
          {activeMeasured?.status === 'completed' && activeMeasured.selection.qualifiesForRouting ? (
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <strong>{activeMeasured.trialId} · {activeMeasured.selection.winner?.model}</strong>
              {!activeMeasured.contract.allowedTools.length && <span>Tool-free draft. No tool calls permitted.</span>}
              {activeMeasured.contract.allowedTools.map((tool) => (
                <label key={tool}><input type="checkbox" checked={chosenTools.includes(tool)}
                  onChange={(e) => setChosenTools(e.target.checked ? [...chosenTools, tool] : chosenTools.filter((t) => t !== tool))} /> {tool}</label>
              ))}
              <button type="button" className="wb-btn" onClick={() => void handlePrepareDelegation(activeMeasured.trialId)}>Prepare draft report</button>
            </div>
          ) : <p className="wb-muted text-xs">Inspect a completed measured trial with a current winner to select tools and prepare a report.</p>}
          {delegations.length > 0 && (
            <div className="space-y-1.5">
              {delegations.map((d) => (
                <div key={d.delegationId} className="wb-panel flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
                  <div>
                    <span className="font-semibold">{d.name}</span>{' '}
                    <span className="wb-muted font-mono text-[10px]">{d.delegationId}</span>
                    <div className="wb-muted text-[11px]">
                      cap ${d.spendCapUsd.toFixed(2)} · {d.maxToolTurns} turns · {d.enabled ? 'active' : d.revoked ? 'revoked' : 'paused (draft)'}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className="wb-btn" disabled={d.revoked || !!busyReport}
                      onClick={() => void handleReport(d, true)}>{busyReport === d.delegationId ? 'Working…' : 'Run now'}</button>
                    <button type="button" className="wb-btn" disabled={!!busyReport}
                      onClick={() => void handleReport(d, false)}>View reports</button>
                    {!d.enabled && !d.revoked && (
                      <button type="button" className="wb-btn" onClick={() => void handleToggleDelegation(d, true)}>Revoke</button>
                    )}
                  </div>
                  <button
                    type="button"
                    className={d.enabled ? 'wb-btn' : 'wb-btn wb-btn-accent'}
                    disabled={d.revoked}
                    onClick={() => void handleToggleDelegation(d)}
                  >
                    {d.enabled ? 'Pause / Revoke' : d.revoked ? 'Revoked' : 'Enable recurring draft report'}
                  </button>
                  {reports[d.delegationId]?.length === 0 && <p>No committed reports yet.</p>}
                  {reports[d.delegationId]?.map((report) => (
                    <details key={report.reportId} className="w-full" open>
                      <summary>{report.triggerKind} · {report.committedAt} · {report.checksPassed}/{report.checksTotal} checks · {report.costUsd == null ? 'Unknown cost' : `$${report.costUsd} (${report.costSource})`}</summary>
                      <pre className="max-h-60 overflow-auto">{JSON.stringify(report.redactedOutput, null, 2)}</pre>
                    </details>
                  ))}
                </div>
              ))}
            </div>
          )}
          {exceptions.length > 0 && (
            <div className="rounded-lg border p-2.5 text-xs" style={{ borderColor: 'var(--wb-warn)', background: 'var(--wb-warn-bg)' }}>
              <div className="font-semibold" style={{ color: 'var(--wb-warn)' }}>
                {exceptions.length} exception{exceptions.length === 1 ? '' : 's'} surfaced in Approvals Inbox
              </div>
              <p className="wb-muted mt-0.5 text-[11px]">
                {exceptions[0].title}: {exceptions[0].reason}{' '}
                <a href="/?legacy=1#requests" className="underline" style={{ color: 'var(--wb-accent)' }}>
                  Open Approvals Inbox
                </a>
              </p>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
