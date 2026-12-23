// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 41 Sprint 41.0.4 — Isolated Illustrative What-If Quote Calculator (W64-06).
 *
 * Strictly synthetic, client-side only:
 *  - ZERO network calls (`POST`/`PUT`/`PATCH` impossible).
 *  - NEVER mutates any source task, live Lobby record, or order.
 *  - Every output carries persistent illustrative labeling.
 *
 * Verified deterministic outcomes (W64-06):
 *  - $750 & 12 days -> Birch Paper ($620, 8 days, $130 under budget)
 *  - $750 &  7 days -> Fjord Print ($710, 6 days, $40 under budget)
 *  - $650 &  7 days -> No quote qualifies (Cedar Late, Birch Late, Fjord Over budget)
 *  - $650 & 17 days -> Cedar Pack ($560, 16 days, $90 under budget)
 */

export const WHATIF_ILLUSTRATIVE_LABEL = 'Illustrative example — original task stays unchanged';

export const WHATIF_DEFAULT_LIMITS = Object.freeze({
  maxBudgetUsd: 750,
  maxDeliveryDays: 12,
});

export const WHATIF_SAMPLE_QUOTES = Object.freeze([
  Object.freeze({ id: 'cedar', name: 'Cedar Pack', totalUsd: 560, deliveryDays: 16 }),
  Object.freeze({ id: 'birch', name: 'Birch Paper', totalUsd: 620, deliveryDays: 8 }),
  Object.freeze({ id: 'fjord', name: 'Fjord Print', totalUsd: 710, deliveryDays: 6 }),
]);

export function evaluateWhatIfQuotes({
  maxBudgetUsd = WHATIF_DEFAULT_LIMITS.maxBudgetUsd,
  maxDeliveryDays = WHATIF_DEFAULT_LIMITS.maxDeliveryDays,
  quotes = WHATIF_SAMPLE_QUOTES,
} = {}) {
  const budget = Math.max(0, Number(maxBudgetUsd));
  const deadline = Math.max(1, Number(maxDeliveryDays));
  if (!Number.isFinite(budget) || !Number.isFinite(deadline)) {
    throw new Error('WHATIF_INVALID_LIMITS: budget and delivery deadline must be finite numbers');
  }

  const evaluated = quotes.map((q) => {
    const overBudget = q.totalUsd > budget;
    const late = q.deliveryDays > deadline;
    const qualifies = !overBudget && !late;
    let status = 'Qualifies';
    if (overBudget && late) status = 'Over budget & Late';
    else if (overBudget) status = 'Over budget';
    else if (late) status = 'Late';
    return {
      id: q.id,
      name: q.name,
      totalUsd: q.totalUsd,
      deliveryDays: q.deliveryDays,
      qualifies,
      status,
      underBudgetUsd: qualifies ? budget - q.totalUsd : 0,
    };
  });

  const qualifying = evaluated
    .filter((q) => q.qualifies)
    .sort((a, b) => a.totalUsd - b.totalUsd || a.deliveryDays - b.deliveryDays);

  const winner = qualifying[0] ?? null;
  const headline = winner
    ? `${winner.name} wins at $${winner.totalUsd} (${winner.deliveryDays} days, $${winner.underBudgetUsd} under budget)`
    : 'No quote qualifies under these limits.';

  return {
    illustrativeOnly: true,
    label: WHATIF_ILLUSTRATIVE_LABEL,
    networkWritesMade: 0,
    limits: { maxBudgetUsd: budget, maxDeliveryDays: deadline },
    winner,
    headline,
    rows: evaluated,
  };
}

function makeEl(doc, tag, className, text) {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = String(text);
  return el;
}

export function initWhatIfCalculator(doc = globalThis.document) {
  if (!doc) return null;
  const root = doc.getElementById('p41-whatif-exercise');
  if (!root) return null;

  const budgetInput = doc.getElementById('p41-whatif-budget');
  const budgetRange = doc.getElementById('p41-whatif-budget-range');
  const daysInput = doc.getElementById('p41-whatif-days');
  const daysRange = doc.getElementById('p41-whatif-days-range');
  const resetBtn = doc.getElementById('p41-whatif-reset');
  const headlineEl = doc.getElementById('p41-whatif-headline');
  const tbodyEl = doc.getElementById('p41-whatif-rows');
  if (!budgetInput || !daysInput || !headlineEl || !tbodyEl) return null;

  function render(budgetVal, daysVal) {
    const budget = Math.min(1200, Math.max(400, Number(budgetVal) || WHATIF_DEFAULT_LIMITS.maxBudgetUsd));
    const days = Math.min(24, Math.max(3, Number(daysVal) || WHATIF_DEFAULT_LIMITS.maxDeliveryDays));

    budgetInput.value = String(budget);
    daysInput.value = String(days);
    if (budgetRange) {
      budgetRange.value = String(budget);
      budgetRange.setAttribute('aria-valuetext', `$${budget} USD maximum budget`);
    }
    if (daysRange) {
      daysRange.value = String(days);
      daysRange.setAttribute('aria-valuetext', `${days} days maximum delivery deadline`);
    }

    const result = evaluateWhatIfQuotes({ maxBudgetUsd: budget, maxDeliveryDays: days });
    headlineEl.textContent = `${result.headline} (${result.label})`;

    tbodyEl.textContent = '';
    for (const row of result.rows) {
      const tr = doc.createElement('tr');
      const isWinner = result.winner && result.winner.id === row.id;
      if (isWinner) tr.dataset.winner = 'true';
      tr.appendChild(makeEl(doc, 'td', '', isWinner ? `${row.name} (Recommended)` : row.name));
      tr.appendChild(makeEl(doc, 'td', '', `$${row.totalUsd}`));
      tr.appendChild(makeEl(doc, 'td', '', `${row.deliveryDays} days`));
      tr.appendChild(
        makeEl(
          doc,
          'td',
          '',
          row.qualifies ? `Qualifies ($${row.underBudgetUsd} under budget)` : row.status,
        ),
      );
      tbodyEl.appendChild(tr);
    }
    return result;
  }

  budgetInput.addEventListener('input', () => render(budgetInput.value, daysInput.value));
  daysInput.addEventListener('input', () => render(budgetInput.value, daysInput.value));
  budgetRange?.addEventListener('input', () => render(budgetRange.value, daysInput.value));
  daysRange?.addEventListener('input', () => render(budgetInput.value, daysRange.value));

  resetBtn?.addEventListener('click', () => {
    render(WHATIF_DEFAULT_LIMITS.maxBudgetUsd, WHATIF_DEFAULT_LIMITS.maxDeliveryDays);
  });

  render(WHATIF_DEFAULT_LIMITS.maxBudgetUsd, WHATIF_DEFAULT_LIMITS.maxDeliveryDays);
  return { render };
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      initWhatIfCalculator(document);
    }, { once: true });
  } else {
    initWhatIfCalculator(document);
  }
}
