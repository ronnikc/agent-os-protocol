// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Interactive tablist & fragment restoration for `/features/` (`W64-19`).
 * Restores `#showcase/<id>`, `#doc-<topic>`, and `#mode-<mode>` cleanly.
 */

function wireTablist(tablistEl, onSelect) {
  if (!tablistEl) return;
  const tabs = Array.from(tablistEl.querySelectorAll('[role="tab"]'));
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => onSelect(tab, true));
  });
  tablistEl.addEventListener('keydown', (ev) => {
    const idx = tabs.indexOf(document.activeElement);
    if (idx < 0) return;
    let next = idx;
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') next = (idx + 1) % tabs.length;
    else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') next = (idx - 1 + tabs.length) % tabs.length;
    else if (ev.key === 'Home') next = 0;
    else if (ev.key === 'End') next = tabs.length - 1;
    else return;
    ev.preventDefault();
    tabs[next].focus();
    onSelect(tabs[next], true);
  });
}

document.addEventListener('DOMContentLoaded', () => {
  const tourTabs = document.getElementById('p41-tour-tabs');
  const tourImg = document.getElementById('p41-tour-img');
  const tourCaption = document.getElementById('p41-tour-caption');
  const tourOpen = document.getElementById('p41-tour-open');

  function activateTour(tab, updateHash) {
    if (!tab || !tourTabs) return;
    tourTabs.querySelectorAll('[role="tab"]').forEach((t) => {
      const sel = t === tab;
      t.setAttribute('aria-selected', sel ? 'true' : 'false');
      t.setAttribute('tabindex', sel ? '0' : '-1');
    });
    const img = tab.dataset.img || '';
    const cap = tab.dataset.caption || tab.textContent || '';
    if (tourImg && img) {
      tourImg.setAttribute('src', img);
      tourImg.setAttribute('alt', cap);
    }
    if (tourCaption) tourCaption.textContent = cap;
    if (tourOpen && img) tourOpen.setAttribute('href', img);
    if (updateHash && tab.dataset.tourId) {
      history.replaceState(null, '', '#showcase/' + tab.dataset.tourId);
    }
  }

  wireTablist(tourTabs, activateTour);

  const docTabs = document.getElementById('p41-doc-tabs');
  function activateDoc(tab, updateHash) {
    if (!tab || !docTabs) return;
    docTabs.querySelectorAll('[role="tab"]').forEach((t) => {
      const sel = t === tab;
      t.setAttribute('aria-selected', sel ? 'true' : 'false');
      t.setAttribute('tabindex', sel ? '0' : '-1');
    });
    const targetId = tab.dataset.docId;
    document.querySelectorAll('[data-doc-pane]').forEach((pane) => {
      const match = pane.id === targetId;
      pane.style.borderColor = match ? 'var(--mint, #4ce4cd)' : '';
    });
    if (updateHash && targetId) {
      history.replaceState(null, '', '#' + targetId);
    }
  }

  wireTablist(docTabs, activateDoc);

  function restoreFromHash() {
    const hash = location.hash.replace(/^#/, '');
    if (!hash) return;
    if (hash.startsWith('showcase/')) {
      const rawId = hash.slice('showcase/'.length);
      const id = rawId === 'card' ? 'agent-id' : rawId;
      const tab = tourTabs?.querySelector(`[data-tour-id="${CSS.escape(id)}"]`);
      if (tab) {
        activateTour(tab, false);
        document.getElementById('showcase')?.scrollIntoView({ behavior: 'auto' });
      }
      return;
    }
    if (hash.startsWith('doc-')) {
      const tab = docTabs?.querySelector(`[data-doc-id="${CSS.escape(hash)}"]`);
      if (tab) {
        activateDoc(tab, false);
        document.getElementById(hash)?.scrollIntoView({ behavior: 'auto' });
      }
    }
  }

  window.addEventListener('hashchange', restoreFromHash);
  restoreFromHash();
});
