// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Strict-CSP browser controls for /try/mission-control.html.
 */

function initMissionControlDemo() {
  const subNode = document.getElementById('subNode');
  const subStatus = document.getElementById('subStatus');
  const mcLog = document.getElementById('mcLog');
  const killBtn = document.getElementById('killBtn');
  const rewindBtn = document.getElementById('rewindBtn');
  if (!subNode || !subStatus || !mcLog || !killBtn || !rewindBtn) return;

  killBtn.addEventListener('click', () => {
    subNode.setAttribute('stroke', '#ff8698');
    subNode.setAttribute('fill', '#3b0d14');
    subStatus.textContent = 'HALTED: KILL_SWITCH_ACTIVE';
    subStatus.setAttribute('fill', '#ffb3be');
    mcLog.textContent = 'KILL_SWITCH_ACTIVE broadcast in 12 ms (simulated) — RFQ Buyer Sub-Agent branch halted fail-closed.';
  });

  rewindBtn.addEventListener('click', () => {
    subNode.setAttribute('stroke', '#bcb1ff');
    subNode.setAttribute('fill', '#101e31');
    subStatus.textContent = 'Forked at Step 1 (Clean)';
    subStatus.setAttribute('fill', '#4ce4cd');
    mcLog.textContent = 'Time-Travel scrubbed to Step 1 (digest 5103903c2db2f39f) — forked clean simulated execution state.';
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initMissionControlDemo);
  } else {
    initMissionControlDemo();
  }
}
