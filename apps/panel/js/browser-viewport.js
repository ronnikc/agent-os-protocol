// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live "Watch & Take Over" Browser Viewport & "Teach a Skill" Panel Controller
 * (`apps/panel/js/browser-viewport.js` — Phase 31 / AO-31A).
 */

export async function startBrowserTakeoverSession(
  params = { sessionId: 'panel-browser-01', allowedOrigins: ['https://example.com'] },
  fetchFn = fetch,
) {
  const res = await fetchFn('/api/ops/browser/session/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  });
  return res.json();
}

export async function triggerBrowserHumanTakeover(sessionId, reason = 'Operator login / 2FA', fetchFn = fetch) {
  const res = await fetchFn('/api/ops/browser/session/takeover', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, reason }),
  });
  return res.json();
}

export async function handBackBrowserToAgent(sessionId, note = 'Handing control back to agent', fetchFn = fetch) {
  const res = await fetchFn('/api/ops/browser/session/handback', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, note }),
  });
  return res.json();
}

export async function recordBrowserDemoStep(sessionId, step, fetchFn = fetch) {
  const res = await fetchFn('/api/ops/browser/session/record-step', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, ...step }),
  });
  return res.json();
}

export async function compileBrowserSkillFromSession(sessionId, title, whenToUse, fetchFn = fetch) {
  const res = await fetchFn('/api/ops/browser/session/compile-skill', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, title, whenToUse }),
  });
  return res.json();
}
