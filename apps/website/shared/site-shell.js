// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 41 Shared Public Website Navigation & Accessible Site Menu Dialog.
 *
 * Security & Accessibility invariants:
 *  - Zero `innerHTML` with dynamic data; uses DOM APIs + `textContent` only.
 *  - Native `<a href>` links work cleanly even when JavaScript is disabled.
 *  - Labeled GitHub link (`rel="noopener noreferrer"`) stays visible at 320px.
 *  - Mobile Site menu `<dialog>` traps focus, closes on Escape / backdrop click,
 *    and restores focus cleanly to the triggering menu button.
 *  - Never puts secrets, wallet addresses, or untrusted return URLs in nav links.
 */

export const PHASE41_PRIMARY_NAV = Object.freeze([
  { id: 'features', label: 'Features', href: '/features/' },
  { id: 'catalog', label: 'Catalog', href: '/catalog/' },
  { id: 'quickstart', label: 'Quickstart', href: '/quickstart/' },
  { id: 'lobby', label: 'Lobby', href: 'https://lobby.agent-os-protocol.com/', external: true },
  { id: 'launch', label: 'Create', href: '/launch/' },
  { id: 'agent-os-wallet', label: 'Wallet', href: '/agent-os-wallet/' },
  { id: 'services', label: 'Services', href: '/services/' },
  { id: 'marketplace', label: 'Marketplace', href: '/marketplace/' },
  { id: 'resources', label: 'Resources', href: '/resources/' },
]);

export const PHASE41_SECONDARY_DESTINATIONS = Object.freeze([
  { id: 'download', label: 'Download Desktop', href: '/download/' },
  { id: 'trust', label: 'Trust & Evidence', href: '/trust/' },
  { id: 'verify', label: 'Offline Verifier', href: '/verify/' },
  { id: 'wallet', label: 'Wallet Guide', href: '/wallet/' },
  { id: 'news', label: 'Release News', href: '/news/' },
  { id: 'guest-panel', label: 'Guest Panel', href: 'https://lobby.agent-os-protocol.com/panel/', external: true },
  { id: 'try', label: 'Try Live (60s)', href: '/try/' },
  { id: 'github', label: 'GitHub Repository', href: 'https://github.com/ronnikc/agent-os-protocol', external: true },
]);

function getFocusable(container) {
  return Array.from(
    container.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => !el.hasAttribute('hidden'));
}

export function initSiteMenuDialog(doc = globalThis.document) {
  if (!doc) return null;
  const openBtn = doc.getElementById('p41-site-menu-btn');
  const dialog = doc.getElementById('p41-site-menu-dialog');
  if (!openBtn || !dialog) return null;

  const closeBtn = dialog.querySelector('[data-p41-menu-close]');

  function closeMenu() {
    if (typeof dialog.close === 'function' && dialog.open) {
      dialog.close();
    } else {
      dialog.removeAttribute('open');
    }
    openBtn.setAttribute('aria-expanded', 'false');
    openBtn.focus();
  }

  function openMenu() {
    openBtn.setAttribute('aria-expanded', 'true');
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
    const focusables = getFocusable(dialog);
    if (closeBtn) {
      closeBtn.focus();
    } else if (focusables.length > 0) {
      focusables[0].focus();
    }
  }

  openBtn.addEventListener('click', () => {
    if (dialog.open) {
      closeMenu();
    } else {
      openMenu();
    }
  });

  if (closeBtn) {
    closeBtn.addEventListener('click', closeMenu);
  }

  dialog.addEventListener('cancel', (ev) => {
    ev.preventDefault();
    closeMenu();
  });

  dialog.addEventListener('click', (ev) => {
    if (ev.target === dialog) {
      closeMenu();
    }
  });

  dialog.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeMenu();
      return;
    }
    if (ev.key !== 'Tab') return;
    const focusables = getFocusable(dialog);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (ev.shiftKey && doc.activeElement === first) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && doc.activeElement === last) {
      ev.preventDefault();
      first.focus();
    }
  });

  dialog.querySelectorAll('a[href]').forEach((link) => {
    link.addEventListener('click', () => {
      if (dialog.open) {
        if (typeof dialog.close === 'function') dialog.close();
        openBtn.setAttribute('aria-expanded', 'false');
      }
    });
  });

  return { openMenu, closeMenu };
}

/**
 * Plain-text clipboard helper with automatic text selection fallback if
 * navigator.clipboard is unavailable or denied (W64-16).
 */
export async function copyCodeWithFallback(button, codeElement, statusRegion) {
  if (!button || !codeElement) return false;
  const text = (codeElement.textContent || '').trim();
  if (!text) return false;
  const originalLabel = button.dataset.originalLabel || button.textContent || 'Copy';
  button.dataset.originalLabel = originalLabel;
  button.disabled = true;

  let copied = false;
  try {
    if (globalThis.navigator?.clipboard?.writeText) {
      await globalThis.navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    try {
      const doc = codeElement.ownerDocument || globalThis.document;
      const selection = doc?.getSelection?.();
      if (doc && selection) {
        const range = doc.createRange();
        range.selectNodeContents(codeElement);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } catch {
      // Selection fallback best-effort
    }
  }

  button.textContent = copied ? 'Copied' : 'Selected — press Ctrl+C';
  if (statusRegion) {
    statusRegion.textContent = copied
      ? 'Command copied to clipboard.'
      : 'Clipboard access unavailable. The command text is selected so you can press Ctrl+C or Cmd+C.';
  }

  globalThis.setTimeout(() => {
    button.textContent = originalLabel;
    button.disabled = false;
  }, 1800);

  return copied;
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      initSiteMenuDialog(document);
    });
  } else {
    initSiteMenuDialog(document);
  }
}
