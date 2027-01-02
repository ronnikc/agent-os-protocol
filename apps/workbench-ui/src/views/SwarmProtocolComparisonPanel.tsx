// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 59 / Sprint 59.0.3 (`V9-17`, `E59-04`) — Strict-CSP Declarative Swarm Protocol Picker,
 * Live Message-Flow & Verified 3-Protocol Consensus Comparison Panel.
 *
 * Accessibility, CSP & Honesty Invariants:
 * - Zero inline `style=` attributes, zero external CDNs, zero third-party graph/chart libraries.
 * - Uses native `<progress>` for send-budget and vote-tally bars, semantic responsive `<table>`
 *   with `@container` stacked cards, and WAI-ARIA `role="tablist"` with keyboard arrow support.
 * - Click-to-inspect live `/api/workbench/phase59/status` & `/compare` so offline/partial views
 *   emit zero unsolicited network calls.
 * - Strictly separates `scripted_offline_fixture` from `live_model_run` and preserves Browse-Only `$0`.
 */

import { useCallback, useId, useMemo, useState, type KeyboardEvent } from 'react';
import { GitBranch, Play, RefreshCw, ShieldCheck } from 'lucide-react';
import {
  extractErrorMessage,
  fetchWorkbenchPhase59Status,
  runWorkbenchPhase59Comparison,
  type WorkbenchPhase59StatusView,
} from '../api';
import {
  buildSwarmProtocolReplayDataset,
  type ReplayProtocolKind,
} from '../lib/swarm-protocol-replay';

export interface SwarmProtocolComparisonPanelProps {
  disableLiveFetch?: boolean;
  onSnapshot?: (snapshot: WorkbenchPhase59StatusView | null) => void;
  defaultMode?: 'compare' | 'live';
}

export function SwarmProtocolComparisonPanel({
  disableLiveFetch = false,
  onSnapshot,
  defaultMode = 'compare',
}: SwarmProtocolComparisonPanelProps) {
  const tableCaptionId = useId();
  const dataset = useMemo(() => buildSwarmProtocolReplayDataset(), []);
  const [viewMode, setViewMode] = useState<'compare' | 'live'>(disableLiveFetch ? 'compare' : defaultMode);
  const [selectedProtocol, setSelectedProtocol] = useState<ReplayProtocolKind>('adversarial_debate');
  const [liveStatus, setLiveStatus] = useState<WorkbenchPhase59StatusView | null>(null);
  const [liveBusy, setLiveBusy] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>('');

  const activeScenario = useMemo(
    () => dataset.scenarios.find((s) => s.protocol === selectedProtocol) ?? dataset.scenarios[0]!,
    [dataset.scenarios, selectedProtocol],
  );

  const comparisonRows = useMemo(
    () => dataset.scenarios.filter((s) => s.protocol !== 'self_organizing'),
    [dataset.scenarios],
  );

  const nodeById = useMemo(() => {
    const map = new Map(activeScenario.nodes.map((n) => [n.id, n]));
    return map;
  }, [activeScenario.nodes]);

  const loadLiveStatus = useCallback(async () => {
    setLiveBusy(true);
    setLiveError(null);
    try {
      const data = await fetchWorkbenchPhase59Status();
      setLiveStatus(data);
      onSnapshot?.(data);
      setStatusMessage(`Loaded live Swarm Protocol status (${data.runCount} runs).`);
    } catch (err) {
      setLiveStatus(null);
      onSnapshot?.(null);
      setLiveError(extractErrorMessage(err));
    } finally {
      setLiveBusy(false);
    }
  }, [onSnapshot]);

  const triggerLiveCompare = useCallback(async () => {
    setLiveBusy(true);
    setLiveError(null);
    try {
      const res = await runWorkbenchPhase59Comparison();
      const updated = await fetchWorkbenchPhase59Status();
      setLiveStatus(updated);
      onSnapshot?.(updated);
      setStatusMessage(
        `Ran server-side 3-protocol comparison (${res.report.executionMode}, digest ${res.report.identicalInputsDigest.slice(0, 12)}).`,
      );
    } catch (err) {
      setLiveStatus(null);
      onSnapshot?.(null);
      setLiveError(extractErrorMessage(err));
    } finally {
      setLiveBusy(false);
    }
  }, [onSnapshot]);

  const handleTabKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      const order = dataset.scenarios.map((s) => s.protocol);
      const curIdx = order.indexOf(selectedProtocol);
      let nextIdx = curIdx;
      if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % order.length;
      else if (e.key === 'ArrowLeft') nextIdx = (curIdx - 1 + order.length) % order.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = order.length - 1;
      else return;
      e.preventDefault();
      const nextProto = order[nextIdx]!;
      setSelectedProtocol(nextProto);
      e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIdx]?.focus();
      setStatusMessage(`Selected ${nextProto} protocol view.`);
    },
    [dataset.scenarios, selectedProtocol],
  );

  return (
    <section
      className="p59-shell wb-panel-alt rounded-lg border"
      data-testid="p59-protocol-panel"
      aria-label="Declarative Swarm Protocols and Budgeted Message Bus Comparison"
    >
      <header className="p59-header">
        <div className="p59-title-block">
          <div className="p59-title-row">
            <GitBranch size={15} aria-hidden="true" />
            <h3 className="p59-heading">Declarative Swarm Protocols &amp; Budgeted Message Bus</h3>
            <span className="p59-badge p59-badge-mint" data-testid="p59-mode-disclosure">
              scripted_offline_fixture vs live_model_run · Browse only · $0
            </span>
          </div>
          <p className="p59-subtitle">{dataset.disclosure}</p>
        </div>

        <div className="p59-mode-bar" role="group" aria-label="Swarm protocol panel view mode">
          <button
            type="button"
            className={`wb-btn ${viewMode === 'compare' ? 'wb-btn-accent' : ''}`}
            aria-pressed={viewMode === 'compare'}
            data-testid="p59-view-compare"
            onClick={() => setViewMode('compare')}
          >
            3-Protocol Offline Compare ($0)
          </button>
          {!disableLiveFetch && (
            <button
              type="button"
              className={`wb-btn ${viewMode === 'live' ? 'wb-btn-accent' : ''}`}
              aria-pressed={viewMode === 'live'}
              data-testid="p59-view-live"
              onClick={() => setViewMode('live')}
            >
              Live Server Engine
            </button>
          )}
        </div>
      </header>

      <p className="sr-only" role="status" aria-live="polite" data-testid="p59-status-announcer">
        {statusMessage}
      </p>

      {viewMode === 'live' && !disableLiveFetch ? (
        <div className="p59-live-body" data-testid="p59-live-view">
          <div className="p59-action-row">
            <button
              type="button"
              className="wb-btn wb-btn-accent"
              disabled={liveBusy}
              data-testid="p59-load-live-btn"
              onClick={() => void loadLiveStatus()}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>{liveStatus ? 'Refresh live engine' : 'Inspect live engine'}</span>
            </button>
            <button
              type="button"
              className="wb-btn"
              disabled={liveBusy}
              data-testid="p59-run-live-compare-btn"
              onClick={() => void triggerLiveCompare()}
            >
              <Play size={13} aria-hidden="true" />
              <span>Run scripted comparison on server ($0)</span>
            </button>
            <span className="p59-pill" data-testid="p59-authority-pill">
              <ShieldCheck size={12} aria-hidden="true" /> Bus logs never count as votes
            </span>
          </div>

          {liveError && (
            <p className="p59-alert" role="alert" data-testid="p59-live-error">
              {liveError}
            </p>
          )}

          {liveStatus ? (
            <div className="p59-live-snapshot" data-testid="p59-live-snapshot">
              <dl className="p59-kpi-grid">
                <div className="p59-kpi-card">
                  <dt>Spend Posture</dt>
                  <dd data-testid="p59-live-spend">{liveStatus.defaultSpendMode}</dd>
                </div>
                <div className="p59-kpi-card">
                  <dt>Runs</dt>
                  <dd data-testid="p59-live-runs">{liveStatus.runCount}</dd>
                </div>
                <div className="p59-kpi-card">
                  <dt>Storage Boundary</dt>
                  <dd>{liveStatus.storeIsolatedFromCheckout ? 'Out-of-checkout' : 'Unverified'}</dd>
                </div>
                <div className="p59-kpi-card">
                  <dt>Last Comparison</dt>
                  <dd data-testid="p59-live-compare-mode">
                    {liveStatus.lastComparison ? liveStatus.lastComparison.executionMode : 'Not run yet'}
                  </dd>
                </div>
              </dl>

              {liveStatus.runs.length > 0 && (
                <div className="p59-live-results" data-testid="p59-run-flow">
                  {liveStatus.runs.map(run => {
                    const bus = run.busSnapshot;
                    const round = run.rounds.at(-1);
                    if (!round) return <article className="p59-mini-card" key={run.runId}>
                      <strong>{run.name} · {run.protocol} · {run.executionMode}</strong>
                      <span>Waiting for the first round</span>
                    </article>;
                    const votes = round.votes.filter(v => v.optionId !== 'abstain').length;
                    return (
                      <article className="p59-mini-card" key={run.runId}>
                        <strong>{run.name} · Round {run.currentRoundNumber}</strong>
                        <span>{run.protocol} · {run.executionMode}</span>
                        <span>{bus.messageCount}/{bus.budgets.maxRunMessages} messages · {bus.refusalCount} blocked</span>
                        <progress aria-label="Run message usage" value={bus.messageCount} max={bus.budgets.maxRunMessages} />
                        <span>{bus.spentCostMicroUsd}/{bus.budgets.maxMeteredCostMicroUsd} µUSD spent{bus.hasUncertainReservations ? ' · Reconciliation required' : ''}</span>
                        <span>{votes}/{round.tuple.quorum} votes · {round.finalized ? `${round.finalized.outcome} · ${round.finalized.dissent.length} dissenting` : 'Open'}</span>
                        <strong>Recent sends</strong>
                        {bus.recentFlow.map(m => (
                          <span key={m.seq}>R{m.roundNumber} · {m.senderAgentId} → {m.channelId} ({m.recipientCount})</span>
                        ))}
                        {!bus.recentFlow.length && <span>No messages yet</span>}
                      </article>
                    );
                  })}
                </div>
              )}

              {liveStatus.lastComparison && (
                <div className="p59-live-results" data-testid="p59-live-comparison-results">
                  {liveStatus.lastComparison.results.map((r) => (
                    <article key={r.protocol} className="p59-mini-card">
                      <strong>{r.protocol}</strong>
                      <span>Outcome: {r.outcome}</span>
                      <span>Winner: {r.winnerOptionId ?? 'unresolved'}</span>
                      <span>
                        Msgs: {r.messageCount} · Refused: {r.refusalCount} · Dissent: {r.dissentCount}
                      </span>
                    </article>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <p className="p59-note">
              Click “Inspect live engine” to query paired `/api/workbench/phase59/status` (zero unsolicited network calls).
            </p>
          )}
        </div>
      ) : (
        <div className="p59-compare-body" data-testid="p59-compare-view">
          <div className="p59-question-card">
            <div className="p59-meta-pills">
              <span className="p59-pill" data-testid="p59-exec-mode-badge">
                Execution mode: {dataset.executionMode}
              </span>
              <span className="p59-pill">Evidence: {dataset.evidenceRevision}</span>
              <span className="p59-pill">Inputs digest: {dataset.identicalInputsDigest.slice(0, 12)}</span>
              <span className="p59-pill">Cost: $0</span>
            </div>
            <p className="p59-question-text">{dataset.question}</p>
          </div>

          <div
            className="p59-tablist"
            role="tablist"
            aria-label="Choose Swarm Communication Protocol"
            data-testid="p59-protocol-tablist"
            onKeyDown={handleTabKeyDown}
          >
            {dataset.scenarios.map((s) => {
              const isSelected = s.protocol === selectedProtocol;
              return (
                <button
                  key={s.protocol}
                  id={`p59-tab-${s.protocol}`}
                  type="button"
                  role="tab"
                  className="p59-tab-btn"
                  aria-selected={isSelected}
                  tabIndex={isSelected ? 0 : -1}
                  data-testid={`p59-tab-${s.protocol}`}
                  onClick={() => {
                    setSelectedProtocol(s.protocol);
                    setStatusMessage(`Viewing ${s.title}.`);
                  }}
                >
                  {s.shortLabel}
                </button>
              );
            })}
          </div>

          <div
            role="tabpanel"
            aria-labelledby={`p59-tab-${activeScenario.protocol}`}
            className="p59-tabpanel"
            data-testid="p59-active-panel"
          >
            <div className="p59-panel-inner">
              <div className="p59-scenario-head">
                <h4 className="p59-scenario-title" data-testid="p59-active-title">
                  {activeScenario.title}
                </h4>
                <p className="p59-scenario-summary">{activeScenario.topologySummary}</p>
              </div>

              <div className="p59-visual-grid">
                <div className="p59-card-box">
                  <h5 className="p59-subhead">Message-Flow Topology (Native SVG · Zero Graph Libs)</h5>
                  <svg
                    className="p59-flow-svg"
                    viewBox="0 0 360 190"
                    role="img"
                    aria-label={`${activeScenario.shortLabel} message flow diagram`}
                  >
                    {activeScenario.edges.map((edge) => {
                      const src = nodeById.get(edge.from);
                      const dst = nodeById.get(edge.to);
                      if (!src || !dst) return null;
                      const mx = Math.round((src.x + dst.x) / 2);
                      const my = Math.round((src.y + dst.y) / 2) - 5;
                      return (
                        <g key={edge.id}>
                          <line
                            x1={src.x}
                            y1={src.y}
                            x2={dst.x}
                            y2={dst.y}
                            className={edge.blocked ? 'p59-edge p59-edge-blocked' : 'p59-edge'}
                          />
                          <text x={mx} y={my} textAnchor="middle" className="p59-edge-label">
                            {edge.label}
                          </text>
                        </g>
                      );
                    })}
                    {activeScenario.nodes.map((node) => (
                      <g key={node.id} className={`p59-node p59-node--${node.tone}`}>
                        <rect x={node.x - 58} y={node.y - 16} width="116" height="32" rx="6" />
                        <text x={node.x} y={node.y + 4} textAnchor="middle" className="p59-node-label">
                          {node.label}
                        </text>
                      </g>
                    ))}
                  </svg>
                </div>

                <div className="p59-card-box">
                  <h5 className="p59-subhead">Per-Agent Send Budgets &amp; Refusals</h5>
                  <ul className="p59-budget-list" data-testid="p59-budget-list">
                    {activeScenario.agentBudgets.map((b) => (
                      <li key={b.agentId} className="p59-budget-item">
                        <div className="p59-budget-row">
                          <label htmlFor={`p59-prog-${b.agentId}`} className="p59-budget-label">
                            {b.agentId} ({b.role})
                          </label>
                          <span className="p59-budget-stat">
                            {b.sent}/{b.cap} msgs{b.refusalCode ? ` · ${b.refusalCode}` : ''}
                          </span>
                        </div>
                        <progress
                          id={`p59-prog-${b.agentId}`}
                          className={b.refused > 0 ? 'p59-progress p59-progress-warn' : 'p59-progress'}
                          max={b.cap}
                          value={b.sent}
                        />
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="p59-card-box">
                  <h5 className="p59-subhead">Verified Cryptographic Vote Tally &amp; Dissent</h5>
                  <ul className="p59-tally-list" data-testid="p59-vote-tally">
                    {activeScenario.tally.map((row) => (
                      <li key={row.optionId} className="p59-budget-item">
                        <div className="p59-budget-row">
                          <label htmlFor={`p59-vote-${row.optionId}`} className="p59-budget-label">
                            {row.label}
                          </label>
                          <span className="p59-budget-stat">
                            {row.count} / {activeScenario.validDistinctVotes}
                          </span>
                        </div>
                        <progress
                          id={`p59-vote-${row.optionId}`}
                          className="p59-progress"
                          max={activeScenario.validDistinctVotes}
                          value={row.count}
                        />
                      </li>
                    ))}
                  </ul>
                  {activeScenario.dissent.length > 0 && (
                    <div className="p59-dissent-box" data-testid="p59-dissent-box">
                      <strong>Explicit Dissent ({activeScenario.dissent.length}):</strong>
                      {activeScenario.dissent.map((d) => (
                        <p key={d.voterAgentId} className="p59-dissent-line">
                          <code>{d.voterAgentId}</code> voted <code>{d.optionId}</code> — {d.rationale}
                        </p>
                      ))}
                    </div>
                  )}
                  <div className="p59-attack-box">
                    <strong>Policy examples</strong>
                    {activeScenario.blockedAttacks.map((a) => (
                      <p key={a.code + a.actor} className="p59-attack-line">
                        <code>{a.status} {a.code}</code> ({a.actor}): {a.summary}
                      </p>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div
            tabIndex={0}
            role="region"
            aria-labelledby={tableCaptionId}
            className="p59-table-wrapper"
            data-testid="p59-comparison-table-region"
          >
            <table className="p59-table" data-testid="p59-comparison-table">
              <caption id={tableCaptionId}>
                Side-by-Side 3-Protocol Comparison on Identical Inputs ({dataset.executionMode} · $0)
              </caption>
              <thead>
                <tr>
                  <th scope="col">Protocol</th>
                  <th scope="col">Consensus Outcome</th>
                  <th scope="col">Winner</th>
                  <th scope="col">Verified Votes / Quorum</th>
                  <th scope="col">Dissent</th>
                  <th scope="col">Bus Msgs (Refused)</th>
                  <th scope="col">Metered Spend</th>
                </tr>
              </thead>
              <tbody>
                {comparisonRows.map((row) => (
                  <tr key={row.protocol}>
                    <th scope="row">{row.shortLabel}</th>
                    <td>{row.outcome}</td>
                    <td><code>{row.winnerOptionId}</code></td>
                    <td>{row.validDistinctVotes} / {row.quorumRequired}</td>
                    <td>{row.dissent.length}</td>
                    <td>{row.messageCount} ({row.refusalCount} blocked)</td>
                    <td>$0</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
