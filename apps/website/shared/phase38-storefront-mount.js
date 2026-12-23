// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 38 Sprints 38.0.4–38.0.7 — Live DOM Wiring for Storefront Hubs & Shared Orders
 * (`/launch/`, `/marketplace/`, `/services/`).
 *
 * Uses strictly safe DOM builders (`textContent`, zero `innerHTML`) and zero third-party URLs.
 */

import {
  CREATOR_HANDOFF,
  EDITABLE_CREATOR_EXAMPLES,
  buildFreeServicePreview,
  inspectForgeExample,
  readLaunchResumeProgress,
  runDisconnectedCreatorDryRun,
  saveLaunchResumeProgress,
} from './phase38-storefront.js?review=38';
import { mountBrowserOrders } from './browser-orders.js';

function $(id) {
  return typeof document !== 'undefined' ? document.getElementById(id) : null;
}

export function initPhase38StorefrontUi() {
  if (typeof document === 'undefined') return;

  // 1. Sprint 38.0.4: /launch/ resume banner & 4-tile goal persistence
  const launchHub = $('p38-launch-hub');
  if (launchHub) {
    const resume = readLaunchResumeProgress(globalThis.localStorage);
    const banner = $('p38-launch-resume-banner');
    const textEl = $('p38-launch-resume-text');
    if (resume && banner && textEl) {
      textEl.textContent = 'Review your saved setup.';
      banner.hidden = false;
      const tile = Array.from(launchHub.querySelectorAll('[data-p38-tile]'))
        .find(el => el.dataset.p38Tile === resume.selectedTask);
      if (tile) {
        const link = document.createElement('a');
        link.href = tile.href;
        link.textContent = ' Resume ' + tile.querySelector('.p38-tile-title').textContent;
        banner.appendChild(link);
      }
    }
    for (const tile of launchHub.querySelectorAll('[data-p38-tile]')) {
      tile.addEventListener('click', () => {
        saveLaunchResumeProgress(globalThis.localStorage, {
          lastStep: 'launch',
          selectedTask: tile.getAttribute('data-p38-tile') || '',
          agentName: $('agent-name')?.value || '',
        });
      });
    }
  }

  // 2. Sprint 38.0.5: /marketplace/ discovery tiles & strictly disconnected 4-step Creator dry run
  const marketHub = $('p38-market-hub');
  if (marketHub) {
    const tabMap = {
      specialists: 'tab-btn-specialists',
      task: 'tab-btn-bounties',
      packs: 'tab-btn-packages',
    };
    for (const tile of marketHub.querySelectorAll('[data-p38-discovery]')) {
      const kind = tile.getAttribute('data-p38-discovery') || '';
      const targetTabId = tabMap[kind];
      if (targetTabId) {
        tile.addEventListener('click', (ev) => {
          const btn = $(targetTabId);
          if (btn) {
            ev.preventDefault();
            btn.click();
            btn.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
          }
        });
      }
    }

    let exampleIdx = 0;
    const loadExBtn = $('p38-creator-load-example');
    const dryRunBtn = $('p38-creator-dryrun-btn');
    const statusEl = $('p38-creator-status');

    const handoff = $('p38-creator-continue');
    const invalidate = () => { if (handoff) handoff.hidden = true; };
    for (const input of marketHub.querySelectorAll('#p38-creator-wizard input')) input.addEventListener('input', invalidate);
    loadExBtn?.addEventListener('click', () => {
      invalidate();
      const ex = EDITABLE_CREATOR_EXAMPLES[exampleIdx % EDITABLE_CREATOR_EXAMPLES.length];
      exampleIdx += 1;
      if ($('p38-creator-agent-id') && !$('p38-creator-agent-id').value.trim()) {
        $('p38-creator-agent-id').value = 'agent-custom-reviewer';
      }
      if ($('p38-creator-title')) $('p38-creator-title').value = ex.title;
      if ($('p38-creator-inputs')) $('p38-creator-inputs').value = ex.inputs;
      if ($('p38-creator-deliverable')) $('p38-creator-deliverable').value = ex.deliverable;
      if ($('p38-creator-price')) $('p38-creator-price').value = ex.priceDisplay;
      if (statusEl) {
        statusEl.textContent = `Loaded editable example "${ex.label}". Customize any field and run a free disconnected dry run ($0).`;
      }
    });

    dryRunBtn?.addEventListener('click', () => {
      try {
        invalidate();
        const res = runDisconnectedCreatorDryRun({
          agentId: $('p38-creator-agent-id')?.value || '',
          title: $('p38-creator-title')?.value || '',
          inputs: $('p38-creator-inputs')?.value || '',
          deliverable: $('p38-creator-deliverable')?.value || '',
          permissions: $('p38-creator-permissions')?.value || '',
          terms: $('p38-creator-terms')?.value || '',
          priceDisplay: $('p38-creator-price')?.value || '',
        });
        if (handoff) {
          handoff.hidden = false;
          handoff.onclick = () => {
            try {
              sessionStorage.setItem(CREATOR_HANDOFF, JSON.stringify(res.previewSummary));
              location.assign('/services/#creator-draft');
            } catch { statusEl.textContent = 'Session storage unavailable. Copy your draft to Seller Studio.'; }
          };
        }
        if (statusEl) {
          statusEl.textContent = `✓ ${res.previewSummary.sampleOutput} (${res.previewSummary.priceDisplay}; 0 network calls; publishing requires verified agent control).`;
        }
      } catch (err) {
        if (statusEl) {
          statusEl.textContent = err instanceof Error ? err.message : String(err);
        }
        $('p38-creator-agent-id')?.focus?.();
      }
    });
  }

  // 3. Sprint 38.0.6: /services/ wallet-free sample preview & mobile checkout draft preservation
  const servicesHub = $('p38-services-ux-hub');
  if (servicesHub) {
    const inspect = $('p38-inspect-forge');
    const status = $('p38-forge-status');
    let exampleTimer;
    if (inspect && status) inspect.addEventListener('click', () => {
      if (inspect.disabled) return;
      clearTimeout(exampleTimer);
      inspect.disabled = true;
      inspect.setAttribute('aria-busy', 'true');
      try {
        const example = { amountCcd: '1', callPriceMicroCcd: '50000', expiresAt: Date.now() + 60000 };
        status.textContent = inspectForgeExample(example);
        exampleTimer = setTimeout(() => {
          status.textContent = 'Example expired. Inspect a new example quote.';
        }, 60000);
      } catch (err) {
        status.textContent = err instanceof Error ? err.message : 'Example quote unavailable.';
      } finally {
        inspect.disabled = false;
        inspect.removeAttribute('aria-busy');
      }
    });
    const previewBtn = $('p38-btn-free-sample-preview');
    const previewOut = $('p38-free-preview-output');
    previewBtn?.addEventListener('click', () => {
      const sample = buildFreeServicePreview({
        slug: 'supplier-quote-check',
        title: 'Supplier Quote Shortlist (Sample)',
        priceDisplay: '1.50 CCD',
        sampleOutput:
          'Free sample output ($0, no wallet connected): 2 of 3 quotes meet budget & deadline; 1 late quote flagged.',
      });
      if (previewOut) {
        previewOut.textContent = `${sample.chargeDisplay} · ${sample.sampleOutput} Illustrative price only: ${sample.indicativePaidPrice}.`;
      }
    });

  }

  // 4. Sprint 38.0.7: Shared Orders mount rendered consistently across Launch, Marketplace & Services
  const ordersMount = $('p38-orders-mount');
  if (ordersMount) {
    mountBrowserOrders(ordersMount);
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initPhase38StorefrontUi());
  } else {
    initPhase38StorefrontUi();
  }
}
