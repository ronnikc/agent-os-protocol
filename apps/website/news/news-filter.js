// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Interactive category, clickable tag, and search filter for /news/index.html
 * (strict CSP: zero inline scripts, zero innerHTML).
 */

function initNewsFilter() {
  const buttons = Array.from(document.querySelectorAll('.p41-news-filter-btn'));
  const tagButtons = Array.from(document.querySelectorAll('.p41-news-tag-btn'));
  const featuredCard = document.getElementById('news-featured-card');
  const cards = Array.from(document.querySelectorAll('#news-grid .p41-news-card'));
  const searchInput = document.getElementById('news-search');
  const clearBtn = document.getElementById('news-clear-btn');
  const activeFiltersEl = document.getElementById('news-active-filters');
  const countEl = document.getElementById('news-visible-count');
  const emptyEl = document.getElementById('news-empty-state');
  const archiveTitleEl = document.getElementById('news-archive-title');
  const totalReleases = cards.length + (featuredCard ? 1 : 0);

  let activeCat = 'all';
  let activeTag = '';

  function matchesCategory(el, selectedCat) {
    if (selectedCat === 'all') return true;
    const cardCat = (el && el.dataset ? el.dataset.category : '') || '';
    if (selectedCat === 'major') {
      return (el && el.dataset && el.dataset.major === 'true') || cardCat === 'major';
    }
    if (selectedCat === 'releases') {
      return cardCat === 'major' || cardCat === 'minor' || cardCat === 'patch' || cardCat === 'milestones';
    }
    return cardCat === selectedCat;
  }

  function matchesTag(el, tagLower) {
    if (!tagLower) return true;
    const rawTags = el.dataset.tags || '';
    if (rawTags.includes('|' + tagLower + '|')) return true;
    const searchBlob = el.dataset.search || '';
    return searchBlob.includes(tagLower);
  }

  function syncUrl() {
    if (typeof window === 'undefined' || !window.history || !window.history.replaceState) return;
    const url = new URL(window.location.href);
    if (activeTag) {
      url.searchParams.set('tag', activeTag);
    } else {
      url.searchParams.delete('tag');
    }
    const q = (searchInput && searchInput.value ? searchInput.value : '').trim();
    if (q) {
      url.searchParams.set('q', q);
    } else {
      url.searchParams.delete('q');
    }
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  }

  function renderActiveFilters() {
    if (!activeFiltersEl) return;
    while (activeFiltersEl.firstChild) {
      activeFiltersEl.removeChild(activeFiltersEl.firstChild);
    }
    if (!activeTag) {
      activeFiltersEl.hidden = true;
      return;
    }
    activeFiltersEl.hidden = false;
    const label = document.createElement('span');
    label.className = 'p38-muted';
    label.textContent = 'Active tag filter:';
    activeFiltersEl.appendChild(label);

    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'p41-tag-btn p41-news-tag-btn is-active';
    chip.setAttribute('aria-label', 'Remove tag filter ' + activeTag);
    chip.textContent = activeTag + ' ×';
    chip.addEventListener('click', () => {
      activeTag = '';
      applyFilter();
    });
    activeFiltersEl.appendChild(chip);
  }

  function syncTagButtons() {
    const activeLower = activeTag.toLowerCase();
    tagButtons.forEach((btn) => {
      const tagVal = (btn.dataset.newsTag || '').trim();
      const on = Boolean(activeLower) && tagVal.toLowerCase() === activeLower;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function applyFilter() {
    const q = (searchInput && searchInput.value ? searchInput.value : '').trim().toLowerCase();
    const tagLower = activeTag.trim().toLowerCase();
    const isFiltering = activeCat !== 'all' || Boolean(q) || Boolean(tagLower);

    let featuredVisible = false;
    if (featuredCard) {
      const fCatOk = matchesCategory(featuredCard, activeCat);
      const fTextOk = !q || (featuredCard.dataset.search || '').includes(q);
      const fTagOk = matchesTag(featuredCard, tagLower);
      featuredVisible = !isFiltering || (fCatOk && fTextOk && fTagOk);
      featuredCard.classList.toggle('p41-hidden', !featuredVisible);
    }

    let archiveShown = 0;
    cards.forEach((card) => {
      const catOk = matchesCategory(card, activeCat);
      const textOk = !q || (card.dataset.search || '').includes(q);
      const tagOk = matchesTag(card, tagLower);
      const visible = catOk && textOk && tagOk;
      card.classList.toggle('p41-hidden', !visible);
      if (visible) archiveShown += 1;
    });

    const totalShown = archiveShown + (featuredVisible ? 1 : 0);
    if (emptyEl) emptyEl.classList.toggle('p41-hidden', totalShown > 0);
    if (countEl) {
      if (!isFiltering) {
        countEl.textContent = 'Showing ' + archiveShown + ' of ' + cards.length + ' archive releases.';
      } else if (totalShown === 0) {
        countEl.textContent = activeTag
          ? 'No matching releases for tag "' + activeTag + '" (0 of ' + totalReleases + ').'
          : 'No matching releases (0 of ' + totalReleases + ').';
      } else {
        const suffix = activeTag ? ' matching tag "' + activeTag + '"' : '';
        countEl.textContent =
          'Showing ' +
          totalShown +
          ' of ' +
          totalReleases +
          ' releases' +
          suffix +
          (featuredVisible && archiveShown === 0 ? ' (featured latest release above).' : '.');
      }
    }

    syncTagButtons();
    renderActiveFilters();
    syncUrl();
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

  tagButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const chosen = (btn.dataset.newsTag || '').trim();
      if (!chosen) return;
      if (activeTag.toLowerCase() === chosen.toLowerCase()) {
        activeTag = '';
      } else {
        activeTag = chosen;
        activeCat = 'all';
        buttons.forEach((b) => {
          const on = b.dataset.category === 'all';
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
          b.setAttribute('aria-selected', on ? 'true' : 'false');
        });
      }
      applyFilter();
      if (activeTag && featuredCard && featuredCard.classList.contains('p41-hidden') && archiveTitleEl) {
        archiveTitleEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  });

  if (searchInput) searchInput.addEventListener('input', applyFilter);

  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      activeCat = 'all';
      activeTag = '';
      if (searchInput) searchInput.value = '';
      buttons.forEach((b) => {
        const on = b.dataset.category === 'all';
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      applyFilter();
    });
  }

  // Hydrate initial ?tag= and ?q= URL filters (e.g. clicked from an article page)
  if (typeof window !== 'undefined' && window.location && window.location.search) {
    const params = new URLSearchParams(window.location.search);
    const urlTag = (params.get('tag') || '').trim();
    const urlQ = (params.get('q') || '').trim();
    if (urlTag || urlQ) {
      activeTag = urlTag;
      if (searchInput && urlQ) searchInput.value = urlQ;
      applyFilter();
      if (activeTag && archiveTitleEl && (!featuredCard || featuredCard.classList.contains('p41-hidden'))) {
        archiveTitleEl.scrollIntoView({ behavior: 'auto', block: 'start' });
      }
    }
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initNewsFilter);
  } else {
    initNewsFilter();
  }
}
