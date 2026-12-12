// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Visual Live Swarm Mission Control & Time-Travel Canvas Engine (`AO-29A`).
 * Zero external dependencies — pure HTML5 Canvas / SVG model for Panel, Desktop & /try/#mission-control.
 */

export function createMissionControlGraphState(snapshot = {}) {
  const nodes = Array.isArray(snapshot.nodes)
    ? snapshot.nodes
    : [
        { id: 'human-root', kind: 'human-anchor', label: 'Human Owner (did:ccd:)', x: 90, y: 160, status: 'verified' },
        { id: 'agent-lead', kind: 'agent', label: 'Treasury Agent (Passport v2)', x: 330, y: 110, status: 'active', pq: true },
        { id: 'agent-sub', kind: 'agent', label: 'RFQ Buyer Sub-Agent', x: 580, y: 110, status: 'active', pq: true },
        { id: 'x402-seller', kind: 'commerce', label: 'Verified x402 Seller (VoP+ZKP)', x: 580, y: 240, status: 'shielded' },
      ];
  const edges = Array.isArray(snapshot.edges)
    ? snapshot.edges
    : [
        { from: 'human-root', to: 'agent-lead', label: 'Delegation <= 500 EUR/d', attenuated: true },
        { from: 'agent-lead', to: 'agent-sub', label: 'Attenuated <= 100 EUR', attenuated: true },
        { from: 'agent-sub', to: 'x402-seller', label: 'x402 ZKP + VoP + PLL Escrow', commerce: true },
      ];
  const timeline = Array.isArray(snapshot.timeline)
    ? snapshot.timeline
    : [
        { step: 0, label: 'Human FIDO2 Mandate Signed', digest: 'e3b0c44298fc1c14' },
        { step: 1, label: 'AgentPassport v2 Verified (ML-DSA-65)', digest: '5103903c2db2f39f' },
        { step: 2, label: 'x402 BuyerProof + PayOnce VoP MATCH', digest: 'd4c8a290c601f04a' },
        { step: 3, label: 'PLL Escrow Released on Fizzl Delivery', digest: 'c55ff159f576dee3' },
      ];

  return {
    nodes,
    edges,
    timeline,
    activeStep: timeline.length - 1,
    killSwitchWaveActive: false,
    haltedNodeIds: [],
  };
}

export function triggerKillSwitchShockwave(state, targetNodeId = 'agent-sub') {
  const halted = new Set(state.haltedNodeIds || []);
  halted.add(targetNodeId);
  const updatedNodes = state.nodes.map((n) =>
    halted.has(n.id) ? { ...n, status: 'halted-kill-switch' } : n,
  );
  return {
    ...state,
    nodes: updatedNodes,
    killSwitchWaveActive: true,
    haltedNodeIds: [...halted],
    lastEvent: { code: 'KILL_SWITCH_ACTIVE', targetNodeId, latencyMs: 12 },
  };
}

export function scrubMissionControlTimeline(state, stepIndex) {
  const clamped = Math.max(0, Math.min(stepIndex, Math.max(0, state.timeline.length - 1)));
  return {
    ...state,
    activeStep: clamped,
    forkedFromStep: clamped,
    killSwitchWaveActive: false,
    haltedNodeIds: [],
  };
}
