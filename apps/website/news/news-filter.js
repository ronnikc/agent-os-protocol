// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Interactive category & search filter for /news/index.html (zero inline scripts).
 */

function initNewsFilter() {
  const buttons = Array.from(document.querySelectorAll('.p41-news-filter-btn'));
  const cards = Array.from(document.querySelectorAll('#news-grid .p41-news-card'));
  const searchInput = document.getElementById('news-search');
  const clearBtn = document.getElementById('news-clear-btn');
  const countEl = document.getElementById('news-visible-count');
  const emptyEl = document.getElementById('news-empty-state');
  let activeCat = 'all';

  function matchesCategory(cardCat, selectedCat) {
    if (selectedCat === 'all') return true;
    if (selectedCat === 'releases') {
      return cardCat === 'major' || cardCat === 'minor' || cardCat === 'patch' || cardCat === 'milestones';
    }
    return cardCat === selectedCat;
  }

  function applyFilter() {
    const q = (searchInput && searchInput.value ? searchInput.value : '').trim().toLowerCase();
    let shown = 0;
    cards.forEach((card) => {
      const catOk = matchesCategory(card.dataset.category || '', activeCat);
      const textOk = !q || (card.dataset.search || '').includes(q);
      const visible = catOk && textOk;
      card.classList.toggle('p41-hidden', !visible);
      if (visible) shown += 1;
    });
    if (emptyEl) emptyEl.classList.toggle('p41-hidden', shown > 0);
    if (countEl) {
      countEl.textContent =
        shown === 0
          ? 'No matching archive releases (0 of ' + cards.length + ').'
          : 'Showing ' + shown + ' of ' + cards.length + ' archive releases.';
    }
  }

  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      activeCat = btn.dataset.category || 'all';
      buttons.forEach((b) => {
        const on = b === btn;
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      applyFilter();
    });
  });

  if (searchInput) searchInput.addEventListener('input', applyFilter);
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      activeCat = 'all';
      if (searchInput) searchInput.value = '';
      buttons.forEach((b) => {
        const on = b.dataset.category === 'all';
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      applyFilter();
    });
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initNewsFilter);
  } else {
    initNewsFilter();
  }
}
