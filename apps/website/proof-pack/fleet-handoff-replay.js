// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 58 / Sprint 58.0.3 (`V9-15`, `E58-04`) — Standalone Offline 100-Actor / 20-Worker
 * Fleet Handoff Replay Controller (`connect-src 'none'`, zero network calls, zero inline styles).
 */

(function () {
  'use strict';

  const TOTAL_ACTORS = 100;
  const MAX_SLOTS = 20;
  const SEED = 'agent-os-p58-fleet-100x20-v1';

  const CLUSTERS = [
    { id: 'local_desktop', label: 'Local Desktop' },
    { id: 'direct_lan', label: 'Direct LAN' },
    { id: 'wireguard_a', label: 'WireGuard Pool A' },
    { id: 'wireguard_b', label: 'WireGuard Pool B' },
  ];

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function pad3(n) {
    return String(n).padStart(3, '0');
  }

  function esc(val) {
    return String(val ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function buildTimeline() {
    const slots = [];
    for (let i = 1; i <= MAX_SLOTS; i++) {
      const c = CLUSTERS[Math.floor((i - 1) / 5)];
      slots.push({
        slotIndex: i,
        slotId: `worker-${pad2(i)}:slot-1`,
        nodeId: `worker-${pad2(i)}`,
        cluster: c.id,
        clusterLabel: c.label,
        state: 'idle',
        actorId: null,
        leaseEpoch: 0,
        quarantineReason: null,
      });
    }

    const actors = [];
    for (let i = 1; i <= TOTAL_ACTORS; i++) {
      actors.push({
        actorIndex: i,
        actorId: `actor-${pad3(i)}`,
        state: 'queued',
        slotId: null,
        nodeId: null,
        checkpointGeneration: 0,
        pendingGate: null,
        migrationCount: 0,
      });
    }

    const migrations = [];
    const counters = { peak: 0, fenced: 0, canaries: 0, cleanupFailures: 0 };
    const frames = [];

    function assign(actorNum, slotNum) {
      const actor = actors[actorNum - 1];
      const slot = slots[slotNum - 1];
      slot.state = 'busy';
      slot.actorId = actor.actorId;
      slot.leaseEpoch += 1;
      actor.state = 'running';
      actor.slotId = slot.slotId;
      actor.nodeId = slot.nodeId;
      actor.pendingGate = null;
    }

    function hibernate(actorNum, gate) {
      const actor = actors[actorNum - 1];
      const slot = slots.find((s) => s.actorId === actor.actorId);
      if (slot) {
        slot.state = 'idle';
        slot.actorId = null;
        counters.fenced += 1;
        counters.canaries += 1;
      }
      actor.state = 'hibernated';
      actor.slotId = null;
      actor.nodeId = null;
      actor.checkpointGeneration += 1;
      actor.pendingGate = gate;
    }

    function complete(actorNum, cleanupPassed = true) {
      const actor = actors[actorNum - 1];
      const slot = slots.find((s) => s.actorId === actor.actorId);
      if (slot) {
        slot.state = 'idle';
        slot.actorId = null;
        counters.fenced += 1;
        if (cleanupPassed) counters.canaries += 1;
      }
      actor.state = 'completed';
      actor.slotId = null;
      actor.nodeId = null;
      actor.pendingGate = null;
    }

    function snapshot(stepIndex, title, summary, invariantHighlight, elapsedSimSeconds) {
      const activeLeases = slots.filter((s) => s.state === 'busy').length;
      if (activeLeases > counters.peak) counters.peak = activeLeases;
      frames.push({
        stepIndex,
        title,
        summary,
        invariantHighlight,
        elapsedSimSeconds,
        activeLeases,
        peakSimultaneousLeases: counters.peak,
        runningCount: actors.filter((a) => a.state === 'running').length,
        hibernatedCount: actors.filter((a) => a.state === 'hibernated').length,
        queuedCount: actors.filter((a) => a.state === 'queued').length,
        completedCount: actors.filter((a) => a.state === 'completed').length,
        quarantinedSlotCount: slots.filter((s) => s.state === 'quarantined').length,
        fencedLeaseCount: counters.fenced,
        canaryScansPassed: counters.canaries,
        cleanupFailures: counters.cleanupFailures,
        slots: slots.map((s) => Object.assign({}, s)),
        actors: actors.map((a) => Object.assign({}, a)),
        migrations: migrations.map((m) => Object.assign({}, m)),
      });
    }

    // Frame 0
    for (let i = 1; i <= 20; i++) assign(i, i);
    snapshot(
      0,
      'Wave 1 Cold Start (20 / 20 Slots Filled)',
      'Actors 001–020 claim all 20 paired worker slots across 4 pools. Actors 021–100 stay queued under the hard 20-slot ceiling.',
      'Hard ceiling enforced: activeLeases = 20 / 20 (never exceeds maxActiveSlots).',
      0
    );

    // Frame 1
    for (let i = 1; i <= 10; i++) hibernate(i, `gate-${pad3(i)}`);
    for (let i = 1; i <= 10; i++) assign(20 + i, i);
    snapshot(
      1,
      'Wait-Gate Hibernation & Verified Zeroization',
      'Actors 001–010 suspend on human gates, write signed AES-256-GCM + Ed25519 checkpoints, fence stale leases (409 WORK_UNIT_FENCED), zeroize slots 01–10, and yield them to actors 021–030.',
      '10 slots canary-verified clean before reuse; waiting actors hold 0 active slots.',
      18
    );

    // Frame 2
    for (let i = 11; i <= 20; i++) complete(i);
    for (let i = 11; i <= 20; i++) assign(20 + i, i);
    snapshot(
      2,
      'Wave 1 Completions & Queue Advance (Actors 031–040)',
      'Actors 011–020 finish on workers 11–20 and hand zeroized slots to actors 031–040 while 001–010 wait hibernated.',
      '10 completed, 20 running, 10 hibernated, 60 queued — peak leases stay 20.',
      42
    );

    // Frame 3
    for (let i = 21; i <= 30; i++) hibernate(i, null);
    for (let i = 31; i <= 40; i++) complete(i);
    for (let i = 1; i <= 10; i++) {
      const targetSlot = 21 - i;
      assign(i, targetSlot);
      actors[i - 1].migrationCount += 1;
      migrations.push({
        hopId: `hop-w1-${pad2(i)}`,
        actorId: `actor-${pad3(i)}`,
        fromNodeId: `worker-${pad2(i)}`,
        toNodeId: `worker-${pad2(targetSlot)}`,
        checkpointGeneration: actors[i - 1].checkpointGeneration,
        verifiedFiles: 3 + (i % 4),
        verifiedRows: 50 + i * 5,
        note: 'Gate cleared; byte + per-row SHA-256 manifest verified on target slot.',
      });
    }
    for (let i = 1; i <= 10; i++) assign(40 + i, i);
    snapshot(
      3,
      'Cross-Worker Migration After Gate Clearance',
      'Human gates clear for actors 001–010. Each actor resumes via atomic generation CAS on a DIFFERENT worker pool (e.g. actor-001: worker-01 -> worker-20) with exact byte & CSV row digest verification.',
      'Exact byte & row integrity verified; stale worker-01 lease returns 409 WORK_UNIT_FENCED.',
      67
    );

    // Frame 4: Quarantine worker-09
    complete(49, false);
    const slot9 = slots[8];
    slot9.state = 'quarantined';
    slot9.actorId = null;
    slot9.quarantineReason = 'Canary scan detected residual temp artifact — slot quarantined (500 SLOT_CLEANUP_FAILED)';
    counters.cleanupFailures += 1;
    for (let i = 1; i <= 10; i++) complete(i);
    for (let i = 11; i <= 20; i++) {
      const actorNum = 10 + i;
      assign(actorNum, i);
      actors[actorNum - 1].migrationCount += 1;
      migrations.push({
        hopId: `hop-w2-${pad2(i - 10)}`,
        actorId: `actor-${pad3(actorNum)}`,
        fromNodeId: `worker-${pad2(i - 10)}`,
        toNodeId: `worker-${pad2(i)}`,
        checkpointGeneration: actors[actorNum - 1].checkpointGeneration,
        verifiedFiles: 4,
        verifiedRows: 80 + i * 2,
        note: 'Preempted actor migrated onto clean pool while worker-09 stayed quarantined.',
      });
    }
    snapshot(
      4,
      'Cleanup-Failure Quarantine on worker-09 (Fail-Closed)',
      'Post-run zeroization fails on worker-09. The multiplexer immediately quarantines worker-09 (refusing reuse) while migrating hibernated actors 021–030 onto healthy slots 11–20 (19 active leases).',
      'Quarantined slot refused reuse; 0 cross-tenant leaks across remaining 19 healthy slots.',
      94
    );

    // Frame 5
    slot9.state = 'idle';
    slot9.quarantineReason = null;
    counters.canaries += 1;
    for (let i = 41; i <= 50; i++) {
      if (i !== 49) complete(i);
    }
    for (let i = 1; i <= 10; i++) assign(50 + i, i);
    snapshot(
      5,
      'Operator Quarantine Release & Wave 3 (Actors 051–060)',
      'Operator re-scrubs and verifies worker-09 clean, restoring all 20 slots while queued actors 051–060 launch.',
      'All 20 slots healthy again; 40/100 completed with peak leases = 20.',
      121
    );

    // Frame 6
    for (let i = 21; i <= 30; i++) complete(i);
    for (let i = 51; i <= 55; i++) hibernate(i, `gate-${pad3(i)}`);
    for (let i = 1; i <= 5; i++) assign(60 + i, i);
    for (let i = 11; i <= 20; i++) assign(55 + i, i);
    snapshot(
      6,
      'Mid-Fleet Multiplexing Wave (50 Completed · 5 Hibernated)',
      'Actors 021–030 finish; actors 051–055 hibernate on clarification gates while 061–075 take freed slots.',
      '50/100 completed; live ACL, trust, and budget rechecked before every resume.',
      148
    );

    // Frame 7
    for (let i = 56; i <= 65; i++) complete(i);
    for (let i = 1; i <= 5; i++) {
      const actorNum = 50 + i;
      const targetSlot = 5 + i;
      assign(actorNum, targetSlot);
      actors[actorNum - 1].migrationCount += 1;
      migrations.push({
        hopId: `hop-w3-${pad2(i)}`,
        actorId: `actor-${pad3(actorNum)}`,
        fromNodeId: `worker-${pad2(i)}`,
        toNodeId: `worker-${pad2(targetSlot)}`,
        checkpointGeneration: actors[actorNum - 1].checkpointGeneration,
        verifiedFiles: 6,
        verifiedRows: 120 + i * 4,
        note: 'Clarification answered; migrated from Local Desktop to Direct LAN slot.',
      });
    }
    for (let i = 1; i <= 5; i++) assign(75 + i, i);
    snapshot(
      7,
      'Clarification Resumes & Wave 4 (Actors 076–080)',
      'Clarification gates clear for actors 051–055, migrating them onto Direct LAN slots 06–10 while actors 076–080 launch.',
      '60/100 completed; 20 active across 4 pools; zero dual-owner conflicts.',
      176
    );

    // Frame 8
    for (let i = 66; i <= 75; i++) complete(i);
    for (let i = 11; i <= 20; i++) assign(70 + i, i);
    snapshot(
      8,
      'Wave 5 Advance (Actors 081–090 Active)',
      'Actors 066–075 finish on WireGuard pools A & B, handing slots 11–20 to actors 081–090.',
      '70/100 completed; 10 remaining in queue (091–100).',
      204
    );

    // Frame 9
    for (let i = 51; i <= 55; i++) complete(i);
    for (let i = 76; i <= 80; i++) complete(i);
    for (let i = 1; i <= 10; i++) assign(90 + i, i);
    snapshot(
      9,
      'Final Queue Drain (Actors 091–100 Launched)',
      'Final 10 queued actors (091–100) claim slots 01–10 as 051–055 and 076–080 finish.',
      '80/100 completed, 20/20 active, 0 queued — 5:1 slot multiplexing sustained.',
      232
    );

    // Frame 10
    for (let i = 81; i <= 90; i++) complete(i);
    for (let i = 91; i <= 95; i++) hibernate(i, null);
    for (let i = 1; i <= 5; i++) {
      const actorNum = 90 + i;
      const targetSlot = 10 + i;
      assign(actorNum, targetSlot);
      actors[actorNum - 1].migrationCount += 1;
      migrations.push({
        hopId: `hop-w4-${pad2(i)}`,
        actorId: `actor-${pad3(actorNum)}`,
        fromNodeId: `worker-${pad2(i)}`,
        toNodeId: `worker-${pad2(targetSlot)}`,
        checkpointGeneration: actors[actorNum - 1].checkpointGeneration,
        verifiedFiles: 5,
        verifiedRows: 96 + i * 3,
        note: 'Final tail rebalance migrated off local desktop onto WireGuard Pool A.',
      });
    }
    snapshot(
      10,
      'Tail Rebalance & Final Migration Verification',
      'Actors 081–090 finish; tail actors 091–095 migrate cleanly off Local Desktop onto WireGuard Pool A.',
      '90/100 completed; 10/20 active; 30 cross-worker hops verified byte-for-byte.',
      259
    );

    // Frame 11
    for (let i = 91; i <= 100; i++) complete(i);
    snapshot(
      11,
      '100 / 100 Completed — All 20 Slots Zeroized & Idle',
      'All 100 actors completed across the 20-slot pool with peakSimultaneousLeases = 20, zero dual-owner conflicts, one quarantined cleanup fault isolated and recovered, and 30 verified cross-worker migrations.',
      'Capacity sharing only (5:1 ratio) — NOT a 5x single-task speedup. Offline synthetic replay.',
      284
    );

    return frames;
  }

  const frames = buildTimeline();
  const state = {
    stepIndex: 0,
    filter: 'all',
    playing: false,
    timerId: null,
  };

  const root = document.getElementById('fleet-replay-root');
  if (!root) return;

  function stopPlayback() {
    state.playing = false;
    if (state.timerId !== null) {
      window.clearInterval(state.timerId);
      state.timerId = null;
    }
  }

  function syncTopControls() {
    const playBtn = document.querySelector('[data-testid="fhr-play-btn"]');
    if (playBtn) playBtn.textContent = state.playing ? 'Pause' : 'Play';
    const prevBtn = document.querySelector('[data-testid="fhr-prev-btn"]');
    if (prevBtn) prevBtn.disabled = state.stepIndex <= 0;
    const nextBtn = document.querySelector('[data-testid="fhr-next-btn"]');
    if (nextBtn) nextBtn.disabled = state.stepIndex >= frames.length - 1;
    document.querySelectorAll('[data-step]').forEach((btn) => {
      const idx = Number(btn.getAttribute('data-step'));
      const active = idx === state.stepIndex;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function render() {
    const frame = frames[state.stepIndex];
    const filteredActors =
      state.filter === 'all' ? frame.actors : frame.actors.filter((a) => a.state === state.filter);

    const slotCards = frame.slots
      .map((s) => {
        const cls = s.state === 'busy' ? 'is-busy' : s.state === 'quarantined' ? 'is-quarantined' : 'is-idle';
        return `<div class="fhr-slot-card ${cls}" data-slot-state="${esc(s.state)}" data-testid="fhr-slot-${esc(s.nodeId)}">
          <div class="fhr-slot-top">
            <strong>${esc(s.nodeId)}</strong>
            <span class="fhr-slot-state">${esc(s.state)}</span>
          </div>
          <div class="fhr-slot-actor">${esc(s.actorId || (s.state === 'quarantined' ? 'quarantined' : 'idle'))}</div>
          <div class="fhr-slot-cluster">${esc(s.clusterLabel)}</div>
        </div>`;
      })
      .join('');

    const actorPills = filteredActors
      .map(
        (a) =>
          `<span class="fhr-actor-pill is-${esc(a.state)}" title="${esc(a.actorId)} (${esc(a.state)})">${esc(a.actorId.replace('actor-', 'A'))}</span>`
      )
      .join('');

    const filterBtns = ['all', 'running', 'hibernated', 'queued', 'completed']
      .map(
        (f) =>
          `<button type="button" class="fhr-btn${state.filter === f ? ' is-active' : ''}" data-filter="${esc(f)}" aria-pressed="${state.filter === f ? 'true' : 'false'}" data-testid="fhr-filter-${esc(f)}">${esc(f)}</button>`
      )
      .join('');

    const migRows = frame.migrations
      .slice(-10)
      .map(
        (m) => `<tr>
          <th scope="row">${esc(m.actorId)}</th>
          <td>${esc(m.fromNodeId)} &rarr; ${esc(m.toNodeId)}</td>
          <td>g${esc(m.checkpointGeneration)}</td>
          <td>${esc(m.verifiedFiles)} files · ${esc(m.verifiedRows)} rows</td>
          <td>${esc(m.note)}</td>
        </tr>`
      )
      .join('');

    root.innerHTML = `
      <div class="fhr-sr-only" role="status" aria-live="polite" data-testid="fhr-live-status">
        Frame ${esc(frame.stepIndex + 1)} of ${esc(frames.length)}: ${esc(frame.title)}. Active slots ${esc(frame.activeLeases)} of ${esc(MAX_SLOTS)}. Completed ${esc(frame.completedCount)} of ${esc(TOTAL_ACTORS)}.
      </div>

      <section class="fhr-panel fhr-step-banner" data-testid="fhr-step-banner">
        <div class="fhr-step-head">
          <h2>Frame ${esc(frame.stepIndex + 1)} / ${esc(frames.length)} — ${esc(frame.title)}</h2>
          <span class="fhr-sim-time">t+${esc(frame.elapsedSimSeconds)}s · seed ${esc(SEED)}</span>
        </div>
        <p>${esc(frame.summary)}</p>
        <p class="fhr-invariant" data-testid="fhr-invariant">${esc(frame.invariantHighlight)}</p>
      </section>

      <section class="fhr-panel" aria-label="Measured replay metrics">
        <dl class="fhr-kpi-grid" data-testid="fhr-kpis">
          <div class="fhr-kpi"><dt>Active / Slot Ceiling</dt><dd data-testid="fhr-kpi-active">${esc(frame.activeLeases)} / ${esc(MAX_SLOTS)}</dd></div>
          <div class="fhr-kpi"><dt>Peak Simultaneous Leases</dt><dd data-testid="fhr-kpi-peak">${esc(frame.peakSimultaneousLeases)}</dd></div>
          <div class="fhr-kpi"><dt>Hibernated (0 Slots Held)</dt><dd data-testid="fhr-kpi-hibernated">${esc(frame.hibernatedCount)}</dd></div>
          <div class="fhr-kpi"><dt>Completed Actors</dt><dd data-testid="fhr-kpi-completed">${esc(frame.completedCount)} / ${esc(TOTAL_ACTORS)}</dd></div>
          <div class="fhr-kpi"><dt>Quarantined / Fenced</dt><dd data-testid="fhr-kpi-fenced">${esc(frame.quarantinedSlotCount)} / ${esc(frame.fencedLeaseCount)}</dd></div>
          <div class="fhr-kpi"><dt>Canary Cleanups Passed</dt><dd data-testid="fhr-kpi-canaries">${esc(frame.canaryScansPassed)}</dd></div>
        </dl>
      </section>

      <section class="fhr-panel" aria-label="20 worker slots">
        <div class="fhr-section-head">
          <h3>20 Paired Worker Slots (Hard Active Ceiling = 20)</h3>
          <span class="fhr-badge fhr-badge-neutral">capacitySharingOnly: true</span>
        </div>
        <div class="fhr-slot-grid" data-testid="fhr-slot-grid">${slotCards}</div>
      </section>

      <section class="fhr-panel" aria-label="100 multiplexed actors">
        <div class="fhr-section-head">
          <h3>100 Multiplexed Actors (${esc(filteredActors.length)} shown)</h3>
          <div class="fhr-filter-group" role="group" aria-label="Filter actors by state">${filterBtns}</div>
        </div>
        <div class="fhr-actor-grid" data-testid="fhr-actor-grid">${actorPills}</div>
      </section>

      ${
        frame.migrations.length > 0
          ? `<section class="fhr-panel" aria-label="Cross-worker migration log">
              <div class="fhr-table-wrap" tabindex="0" role="region" aria-labelledby="fhr-mig-caption" data-testid="fhr-migrations-table">
                <table class="fhr-table">
                  <caption id="fhr-mig-caption">Verified Cross-Worker Migrations (${esc(frame.migrations.length)} total; showing latest)</caption>
                  <thead>
                    <tr>
                      <th scope="col">Actor</th>
                      <th scope="col">Route</th>
                      <th scope="col">Gen</th>
                      <th scope="col">Verified Artifacts</th>
                      <th scope="col">Note</th>
                    </tr>
                  </thead>
                  <tbody>${migRows}</tbody>
                </table>
              </div>
            </section>`
          : ''
      }

      <footer class="fhr-disclosure" data-testid="fhr-disclosure">
        <strong>Evidence Boundary:</strong> <code>replayKind: "offline_synthetic_replay"</code> ·
        <code>capacitySharingOnly: true</code> · <code>networkRequired: false</code>.
        This zero-network replay visualizes deterministic 5:1 elastic slot multiplexing across 100 actors on 20 slots and does NOT represent a 5x single-task speedup or a hardware benchmark. Live <code>20/4</code> multiplexer runs are verified separately in <code>verify-phase58-slot-multiplexer.ts</code> (<code>live_measured_multiplexer</code>).
      </footer>
    `;

    syncTopControls();
  }

  document.addEventListener('click', (ev) => {
    const target = ev.target instanceof Element ? ev.target.closest('button') : null;
    if (!target) return;

    const action = target.getAttribute('data-action');
    const stepAttr = target.getAttribute('data-step');
    const filterAttr = target.getAttribute('data-filter');

    if (action === 'toggle-play') {
      if (state.playing) {
        stopPlayback();
      } else {
        if (state.stepIndex >= frames.length - 1) state.stepIndex = 0;
        state.playing = true;
        state.timerId = window.setInterval(() => {
          if (state.stepIndex >= frames.length - 1) {
            stopPlayback();
            syncTopControls();
            return;
          }
          state.stepIndex += 1;
          render();
        }, 850);
      }
      syncTopControls();
      return;
    }
    if (action === 'prev-step') {
      stopPlayback();
      state.stepIndex = Math.max(0, state.stepIndex - 1);
      render();
      return;
    }
    if (action === 'next-step') {
      stopPlayback();
      state.stepIndex = Math.min(frames.length - 1, state.stepIndex + 1);
      render();
      return;
    }
    if (action === 'reset') {
      stopPlayback();
      state.stepIndex = 0;
      state.filter = 'all';
      render();
      return;
    }
    if (stepAttr !== null) {
      stopPlayback();
      const idx = Number(stepAttr);
      if (Number.isInteger(idx) && idx >= 0 && idx < frames.length) {
        state.stepIndex = idx;
        render();
      }
      return;
    }
    if (filterAttr !== null) {
      state.filter = filterAttr;
      render();
    }
  });

  render();
})();
