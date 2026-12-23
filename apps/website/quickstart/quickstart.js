// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Plain-text clipboard Copy controller with selection fallback for /quickstart/.
 */

import { copyCodeWithFallback } from '../shared/site-shell.js';

export function initQuickstartCopy(doc = globalThis.document) {
  if (!doc) return;
  const statusRegion = doc.getElementById('p41-qs-copy-status');
  const buttons = Array.from(doc.querySelectorAll('[data-copy-target]'));
  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-copy-target');
      const codeEl = targetId ? doc.getElementById(targetId) : null;
      if (codeEl) {
        void copyCodeWithFallback(btn, codeEl, statusRegion);
      }
    });
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initQuickstartCopy(document));
  } else {
    initQuickstartCopy(document);
  }
}
