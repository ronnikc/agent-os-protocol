// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 58 / Sprint 58.0.3 (`V9-15`, `E58-04`) — Strict-CSP Elastic Slot Density & 100/20 Fleet Replay Panel.
 *
 * Security & UI Invariants:
 * - Zero inline `style=` attributes, zero external CDNs, zero third-party graph libraries.
 * - Click-to-inspect live `/api/workbench/phase58/status` (`live_measured_multiplexer`) so existing
 *   offline / partial-server views emit zero unsolicited 403/404 network errors.
 * - Built-in zero-network `100`-actor / `20`-worker Fleet Handoff Replay (`offline_synthetic_replay`),
 *   explicitly labeled `capacitySharingOnly: true` (never claiming 5x single-task speedup).
 */

import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Layers, Pause, Play, RefreshCw, RotateCcw, ShieldCheck } from 'lucide-react';
import { extractErrorMessage, fetchWorkbenchPhase58Status, type WorkbenchPhase58StatusView } from '../api';
import {
  buildFleetHandoffReplayTimeline,
  type ReplayActorState,
} from '../lib/fleet-handoff-replay';

export interface ElasticSlotDensityPanelProps {
  /** Hide live fetch button when rendered inside an explicit offline/static fixture. */
  disableLiveFetch?: boolean;
  onSnapshot?: (snapshot: WorkbenchPhase58StatusView | null) => void;
  /** Default mode ('live' or 'replay'). */
  defaultMode?: 'live' | 'replay';
}

export function ElasticSlotDensityPanel({
  disableLiveFetch = false,
  onSnapshot,
  defaultMode = 'live',
}: ElasticSlotDensityPanelProps) {
  const tableCaptionId = useId();
  const [mode, setMode] = useState<'live' | 'replay'>(disableLiveFetch ? 'replay' : defaultMode);
  const [liveStatus, setLiveStatus] = useState<WorkbenchPhase58StatusView | null>(null);
  const [liveBusy, setLiveBusy] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);

  const timeline = useMemo(() => buildFleetHandoffReplayTimeline(), []);
  const [stepIndex, setStepIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [actorFilter, setActorFilter] = useState<'all' | ReplayActorState>('all');

  const frame = timeline.frames[stepIndex] ?? timeline.frames[0]!;

  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => {
      setStepIndex((prev) => {
        if (prev >= timeline.frames.length - 1) {
          setPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, 900);
    return () => window.clearInterval(timer);
  }, [playing, timeline.frames.length]);

  const loadLiveStatus = useCallback(async () => {
    setLiveBusy(true);
    setLiveError(null);
    try {
      const data = await fetchWorkbenchPhase58Status();
      setLiveStatus(data);
      onSnapshot?.(data);
    } catch (err) {
      setLiveStatus(null);
      onSnapshot?.(null);
      setLiveError(extractErrorMessage(err));
    } finally {
      setLiveBusy(false);
    }
  }, [onSnapshot]);

  const filteredActors = useMemo(() => {
    if (actorFilter === 'all') return frame.actors;
    return frame.actors.filter((a) => a.state === actorFilter);
  }, [actorFilter, frame.actors]);

  return (
    <section
      className="p58-shell wb-panel-alt rounded-lg border"
      data-testid="p58-elastic-slot-panel"
      aria-label="Elastic Actor Hibernation and Worker-Slot Multiplexing"
    >
      <header className="p58-header">
        <div className="p58-title-block">
          <div className="p58-title-row">
            <Layers size={15} aria-hidden="true" />
            <h3 className="p58-heading">Elastic Actor Hibernation &amp; Slot Multiplexing</h3>
            <span className="p58-badge p58-badge-mint" data-testid="p58-capacity-badge">
              Capacity sharing only · Browse only · $0
            </span>
          </div>
          <p className="p58-subtitle">
            {mode === 'live'
              ? 'Live measured multiplexer telemetry (live_measured_multiplexer) — separate from the bundled 100/20 offline replay and hardware runs.'
              : timeline.disclosure}
          </p>
        </div>

        <div className="p58-mode-bar" role="group" aria-label="Elastic slot view mode">
          {!disableLiveFetch && (
            <button
              type="button"
              className={`wb-btn ${mode === 'live' ? 'wb-btn-accent' : ''}`}
              aria-pressed={mode === 'live'}
              data-testid="p58-mode-live"
              onClick={() => {
                setPlaying(false);
                setMode('live');
              }}
            >
              Live Slots
            </button>
          )}
          <button
            type="button"
            className={`wb-btn ${mode === 'replay' ? 'wb-btn-accent' : ''}`}
            aria-pressed={mode === 'replay'}
            data-testid="p58-mode-replay"
            onClick={() => setMode('replay')}
          >
            100/20 Offline Replay ($0)
          </button>
        </div>
      </header>

      {mode === 'live' && !disableLiveFetch ? (
        <div className="p58-live-body" data-testid="p58-live-view">
          <div className="p58-action-row">
            <button
              type="button"
              className="wb-btn wb-btn-accent"
              disabled={liveBusy}
              data-testid="p58-load-live-btn"
              onClick={() => void loadLiveStatus()}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>{liveStatus ? 'Refresh live slots' : 'Inspect live slots'}</span>
            </button>
            <span className="p58-kind-pill" data-testid="p58-live-kind">
              Evidence class: live_measured_multiplexer
            </span>
          </div>

          {liveError && (
            <p className="p58-alert" role="alert" data-testid="p58-live-error">
              {liveError}
            </p>
          )}

          {liveStatus ? (
            <div className="p58-live-content" data-testid="p58-live-snapshot">
              <dl className="p58-kpi-grid">
                <div className="p58-kpi-card">
                  <dt>Active / Ceiling</dt>
                  <dd data-testid="p58-live-active">
                    {liveStatus.activeLeaseCount} / {liveStatus.maxActiveSlots}
                  </dd>
                </div>
                <div className="p58-kpi-card">
                  <dt>Peak Simultaneous Leases</dt>
                  <dd data-testid="p58-live-peak">{liveStatus.peakSimultaneousLeases}</dd>
                </div>
                <div className="p58-kpi-card">
                  <dt>Total / Completed Actors</dt>
                  <dd data-testid="p58-live-actors">
                    {liveStatus.totalActors} / {liveStatus.completedActors}
                  </dd>
                </div>
                <div className="p58-kpi-card">
                  <dt>Hibernated / Fenced</dt>
                  <dd>
                    {liveStatus.hibernatedActors} / {liveStatus.fencedLeaseCount}
                  </dd>
                </div>
                <div className="p58-kpi-card">
                  <dt>Quarantined Slots</dt>
                  <dd>{liveStatus.quarantinedSlotCount}</dd>
                </div>
                <div className="p58-kpi-card">
                  <dt>Store Isolation</dt>
                  <dd>{liveStatus.storeIsolatedFromCheckout ? 'Outside checkout' : 'Unverified'}</dd>
                </div>
              </dl>

              <div className="p58-slot-grid" aria-label="Live worker slots">
                {liveStatus.slots.map((slot) => (
                  <div
                    key={slot.slotId}
                    className={`p58-slot-tile p58-slot--${slot.status}`}
                    data-testid={`p58-live-slot-${slot.slotId}`}
                  >
                    <div className="p58-slot-head">
                      <strong>{slot.nodeId}</strong>
                      <span className="p58-slot-state">{slot.status}</span>
                    </div>
                    <div className="p58-slot-meta">
                      <span>{slot.actorId ?? 'idle'}</span>
                      <span>cleanups: {slot.cleanupCount}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <p className="p58-empty-note" data-testid="p58-live-empty">
              Click “Inspect live slots” to query the local paired Desktop multiplexer (zero network calls until requested).
            </p>
          )}
        </div>
      ) : (
        <div className="p58-replay-body" data-testid="p58-replay-view">
          <div className="p58-sr-only" role="status" aria-live="polite" data-testid="p58-replay-announcement">
            Step {frame.stepIndex + 1} of {timeline.frames.length}: {frame.title}. {frame.activeLeases} of{' '}
            {timeline.maxActiveSlots} active slots, {frame.completedCount} of {timeline.totalActors} completed.
          </div>

          <div className="p58-controls-row">
            <div className="p58-playback-group" role="group" aria-label="Replay transport controls">
              <button
                type="button"
                className="wb-btn wb-btn-accent"
                data-testid="p58-replay-play"
                onClick={() => {
                  if (stepIndex >= timeline.frames.length - 1) setStepIndex(0);
                  setPlaying((p) => !p);
                }}
              >
                {playing ? <Pause size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
                <span>{playing ? 'Pause' : 'Play'}</span>
              </button>
              <button
                type="button"
                className="wb-btn"
                disabled={stepIndex <= 0}
                data-testid="p58-replay-prev"
                onClick={() => {
                  setPlaying(false);
                  setStepIndex((i) => Math.max(0, i - 1));
                }}
              >
                Prev
              </button>
              <button
                type="button"
                className="wb-btn"
                disabled={stepIndex >= timeline.frames.length - 1}
                data-testid="p58-replay-next"
                onClick={() => {
                  setPlaying(false);
                  setStepIndex((i) => Math.min(timeline.frames.length - 1, i + 1));
                }}
              >
                Next
              </button>
              <button
                type="button"
                className="wb-btn"
                data-testid="p58-replay-reset"
                onClick={() => {
                  setPlaying(false);
                  setStepIndex(0);
                  setActorFilter('all');
                }}
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>Reset</span>
              </button>
            </div>

            <span className="p58-kind-pill" data-testid="p58-replay-kind">
              offline_synthetic_replay · seed {timeline.seed} · 0 network calls
            </span>
          </div>

          <div className="p58-step-summary" data-testid="p58-replay-step-summary">
            <div className="p58-step-head">
              <strong>
                Frame {frame.stepIndex + 1}/{timeline.frames.length}: {frame.title}
              </strong>
              <span className="p58-sim-time">t+{frame.elapsedSimSeconds}s</span>
            </div>
            <p>{frame.summary}</p>
            <p className="p58-invariant-note">
              <ShieldCheck size={13} aria-hidden="true" />
              <span>{frame.invariantHighlight}</span>
            </p>
          </div>

          <dl className="p58-kpi-grid" data-testid="p58-replay-kpis">
            <div className="p58-kpi-card">
              <dt>Active / Ceiling</dt>
              <dd data-testid="p58-kpi-active">
                {frame.activeLeases} / {timeline.maxActiveSlots}
              </dd>
            </div>
            <div className="p58-kpi-card">
              <dt>Peak Leases</dt>
              <dd data-testid="p58-kpi-peak">{frame.peakSimultaneousLeases}</dd>
            </div>
            <div className="p58-kpi-card">
              <dt>Hibernated</dt>
              <dd data-testid="p58-kpi-hibernated">{frame.hibernatedCount}</dd>
            </div>
            <div className="p58-kpi-card">
              <dt>Completed</dt>
              <dd data-testid="p58-kpi-completed">
                {frame.completedCount} / {timeline.totalActors}
              </dd>
            </div>
            <div className="p58-kpi-card">
              <dt>Quarantined / Fenced</dt>
              <dd>
                {frame.quarantinedSlotCount} / {frame.fencedLeaseCount}
              </dd>
            </div>
            <div className="p58-kpi-card">
              <dt>Ratio (Capacity Sharing)</dt>
              <dd>{timeline.actorToSlotRatio}:1</dd>
            </div>
          </dl>

          <div className="p58-slots-section">
            <h4 className="p58-subhead">20 Worker Slots (Hard Ceiling = 20)</h4>
            <div className="p58-slot-grid" data-testid="p58-replay-slot-grid">
              {frame.slots.map((slot) => (
                <div
                  key={slot.slotId}
                  className={`p58-slot-tile p58-slot--${slot.state}`}
                  data-slot-state={slot.state}
                >
                  <div className="p58-slot-head">
                    <strong>{slot.nodeId}</strong>
                    <span className="p58-slot-state">{slot.state}</span>
                  </div>
                  <div className="p58-slot-meta">
                    <span>{slot.actorId ?? (slot.state === 'quarantined' ? 'quarantined' : 'idle')}</span>
                    <span>{slot.clusterLabel}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="p58-actors-section">
            <div className="p58-actors-head">
              <h4 className="p58-subhead">100 Multiplexed Actors</h4>
              <div className="p58-filter-row" role="group" aria-label="Filter 100 actors">
                {(['all', 'running', 'hibernated', 'queued', 'completed'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    className={`wb-btn ${actorFilter === f ? 'wb-btn-accent' : ''}`}
                    aria-pressed={actorFilter === f}
                    onClick={() => setActorFilter(f)}
                  >
                    {f}
                  </button>
                ))}
              </div>
            </div>
            <div className="p58-actor-matrix" data-testid="p58-replay-actor-matrix">
              {filteredActors.map((actor) => (
                <span
                  key={actor.actorId}
                  className={`p58-actor-chip p58-actor--${actor.state}`}
                  title={`${actor.actorId} · ${actor.state}${actor.nodeId ? ` on ${actor.nodeId}` : ''}`}
                >
                  {actor.actorId.replace('actor-', 'A')}
                </span>
              ))}
            </div>
          </div>

          {frame.migrations.length > 0 && (
            <div
              className="p58-table-wrapper"
              tabIndex={0}
              role="region"
              aria-labelledby={tableCaptionId}
              data-testid="p58-replay-migrations"
            >
              <table className="p58-table">
                <caption id={tableCaptionId}>
                  Verified Cross-Worker Migration Hops ({frame.migrations.length})
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Actor</th>
                    <th scope="col">Route</th>
                    <th scope="col">Gen</th>
                    <th scope="col">Verified Files / Rows</th>
                    <th scope="col">Note</th>
                  </tr>
                </thead>
                <tbody>
                  {frame.migrations.slice(-8).map((hop) => (
                    <tr key={hop.hopId}>
                      <th scope="row">{hop.actorId}</th>
                      <td>
                        {hop.fromNodeId} &rarr; {hop.toNodeId}
                      </td>
                      <td>g{hop.checkpointGeneration}</td>
                      <td>
                        {hop.verifiedFiles} files · {hop.verifiedRows} rows
                      </td>
                      <td>{hop.note}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
