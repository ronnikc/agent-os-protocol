// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Visual v4 Governance Cockpit Client (`apps/panel/js/v4-cockpit.js` — Phase 30 / AO-30D).
 *
 * Connects the Agent OS Panel & Desktop UI to loopback `/api/ops/*` routes for:
 *  - 1-Click 60-Probe Red-Team Arena & GovernanceResilienceCertificate export
 *  - Deterministic Natural-Language-to-Policy Compiler preview
 *  - AgentPassport v2 (`agent-os-passport/v2`) Ed25519 + ML-DSA-65 Inspector
 *  - Autonomous Commit-Reveal RFQ Preview
 *  - Live `SwarmSessionRuntime` DAG Execution & < 50 ms Kill-Switch Halt
 */

export async function runPanelRedTeamArena(workspaceLabel = 'local-panel-workspace', fetchFn = fetch) {
  const res = await fetchFn('/api/ops/redteam/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspaceLabel }),
  });
  return res.json();
}

export async function compilePanelNaturalLanguagePolicy(intentText, baseline = undefined, fetchFn = fetch) {
  const res = await fetchFn('/api/ops/policy/compile', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ intentText, baseline }),
  });
  return res.json();
}

export async function inspectPanelAgentPassport(passport, options = {}, fetchFn = fetch) {
  const res = await fetchFn('/api/ops/passport/inspect', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ passport, options }),
  });
  return res.json();
}

export async function previewPanelGovernedRfq(params = {}, fetchFn = fetch) {
  const res = await fetchFn('/api/ops/rfq/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  });
  return res.json();
}

export async function runPanelSwarmSession(params = {}, fetchFn = fetch) {
  const res = await fetchFn('/api/ops/swarm/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  });
  return res.json();
}

export async function haltPanelSwarmSession(sessionId, reason = 'Operator kill-switch', fetchFn = fetch) {
  const res = await fetchFn('/api/ops/swarm/halt', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, reason }),
  });
  return res.json();
}
