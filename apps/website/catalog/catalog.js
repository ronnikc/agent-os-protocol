// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Interactive Phase 41 Catalog Explorer (/catalog/):
 *  - Loads canonical /catalog/{agents,skills,teams}.json with defensive R-23 unwrap.
 *  - Syncs tab, query, group filter, and page into URL search params so links are
 *    shareable and browser Back/Forward restores state seamlessly (W64-18).
 *  - Uses strictly DOM createElement + textContent (zero innerHTML).
 */

const PAGE_SIZE = 24;
const cache = { agents: null, skills: null, teams: null };
let state = { tab: 'agents', q: '', group: 'all', page: 1 };
let loading = false;

function unwrapItems(payload) {
  if (Array.isArray(payload)) return payload;
  return payload?.items ?? payload?.data ?? [];
}

function readStateFromUrl() {
  const params = new URLSearchParams(location.search);
  const rawTab = (params.get('tab') || 'agents').toLowerCase();
  const tab = ['agents', 'skills', 'teams'].includes(rawTab) ? rawTab : 'agents';
  const q = (params.get('q') || '').trim();
  const group = (params.get('group') || 'all').trim() || 'all';
  const page = Math.max(1, Number.parseInt(params.get('page') || '1', 10) || 1);
  return { tab, q, group, page };
}

function syncUrl(replace = false) {
  const params = new URLSearchParams();
  if (state.tab !== 'agents') params.set('tab', state.tab);
  if (state.q) params.set('q', state.q);
  if (state.group && state.group !== 'all') params.set('group', state.group);
  if (state.page > 1) params.set('page', String(state.page));
  const qs = params.toString();
  const next = '/catalog/' + (qs ? '?' + qs : '');
  if (replace) {
    history.replaceState(null, '', next);
  } else if (location.pathname + location.search !== next) {
    history.pushState(null, '', next);
  }
}

async function loadTabData(tab) {
  if (cache[tab]) return cache[tab];
  const res = await fetch('/catalog/' + tab + '.json', { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error('Unable to load ' + tab + ' catalog (HTTP ' + res.status + ')');
  const parsed = await res.json();
  cache[tab] = unwrapItems(parsed);
  return cache[tab];
}

function makeEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = String(text);
  return el;
}

function groupValue(tab, item) {
  if (tab === 'agents') return item.cohort || 'other';
  if (tab === 'skills') return item.category || 'Bundled Skill';
  return 'All teams';
}

function groupLabel(tab, item) {
  if (tab === 'agents') return item.cohortLabel || item.cohort || 'Specialist';
  if (tab === 'skills') return item.category || 'Bundled Skill';
  return (item.memberCount || 0) + ' Specialists';
}

function matchesQuery(tab, item, q) {
  if (!q) return true;
  const hay = [
    item.slug,
    item.name,
    item.scope,
    item.summary,
    item.description,
    item.cohort,
    item.cohortLabel,
    item.category,
    ...(item.keywords || []),
    ...(item.assignedSkills || []),
    ...(item.assignedAgents || []),
    ...(item.relatedAgentRoles || []),
    ...(item.descriptiveRoleTags || []),
    ...((item.members || []).map((m) => m.slug + ' ' + m.name)),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return q.toLowerCase().split(/\s+/).every((tok) => hay.includes(tok));
}

function populateGroups(selectEl, tab, items) {
  const groups = new Map();
  for (const item of items) {
    const val = groupValue(tab, item);
    if (!groups.has(val)) groups.set(val, tab === 'agents' ? groupLabel(tab, item) : val);
  }
  selectEl.textContent = '';
  const allOpt = makeEl('option', '', tab === 'agents' ? 'All cohorts' : tab === 'skills' ? 'All categories' : 'All teams');
  allOpt.value = 'all';
  selectEl.appendChild(allOpt);
  if (tab !== 'teams') {
    for (const [val, label] of [...groups.entries()].sort((a, b) => a[1].localeCompare(b[1]))) {
      const opt = makeEl('option', '', label);
      opt.value = val;
      selectEl.appendChild(opt);
    }
  }
  selectEl.value = groups.has(state.group) ? state.group : 'all';
  if (selectEl.value !== state.group) state.group = 'all';
}

function renderCard(tab, item) {
  const card = makeEl('article', 'p41-card');
  const meta = makeEl('div', 'p41-meta-row');
  meta.appendChild(makeEl('span', tab === 'skills' ? 'p41-tag purple' : 'p41-tag mint', groupLabel(tab, item)));
  if (tab === 'skills' && (!item.assignedAgents || item.assignedAgents.length === 0)) {
    meta.appendChild(makeEl('span', 'p41-tag amber', 'Explicit invocation'));
  }
  card.appendChild(meta);

  const h = makeEl('h2', 'p38-h3');
  const a = makeEl('a', '', item.name);
  a.setAttribute('href', item.url);
  h.appendChild(a);
  card.appendChild(h);

  const desc = item.scope || item.summary || item.description || '';
  card.appendChild(makeEl('p', '', desc));

  const foot = makeEl('p', 'p38-muted', 'Slug: ' + item.slug);
  card.appendChild(foot);
  return card;
}

async function render(pushHistory = false) {
  const resultsEl = document.getElementById('p41-cat-results');
  const statusEl = document.getElementById('p41-cat-status');
  const qInput = document.getElementById('p41-cat-q');
  const groupSel = document.getElementById('p41-cat-group');
  const prevBtn = document.getElementById('p41-cat-prev');
  const nextBtn = document.getElementById('p41-cat-next');
  const pageLabel = document.getElementById('p41-cat-page-label');
  const clearBtn = document.getElementById('p41-cat-clear');
  if (!resultsEl || !statusEl) return;

  document.querySelectorAll('[data-cat-tab]').forEach((btn) => {
    const active = btn.dataset.catTab === state.tab;
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.disabled = loading;
  });

  if (qInput && qInput.value !== state.q) qInput.value = state.q;
  loading = true;
  if (prevBtn) prevBtn.disabled = true;
  if (nextBtn) nextBtn.disabled = true;
  if (clearBtn) clearBtn.disabled = true;

  try {
    const items = await loadTabData(state.tab);
    if (groupSel) populateGroups(groupSel, state.tab, items);

    const filtered = items.filter((item) => {
      if (state.group !== 'all' && groupValue(state.tab, item) !== state.group) return false;
      return matchesQuery(state.tab, item, state.q);
    });

    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (state.page > totalPages) state.page = totalPages;
    const start = (state.page - 1) * PAGE_SIZE;
    const slice = filtered.slice(start, start + PAGE_SIZE);

    if (pushHistory) syncUrl(false);

    resultsEl.textContent = '';
    if (slice.length === 0) {
      const empty = makeEl('section', 'p41-card');
      empty.appendChild(makeEl('h2', 'p38-h3', 'No matches found'));
      empty.appendChild(
        makeEl(
          'p',
          '',
          'No ' + state.tab + ' matched "' + state.q + '". Clear filters or switch between Agents, Skills, and Teams.',
        ),
      );
      const reset = makeEl('button', 'p41-btn-secondary', 'Clear filters');
      reset.type = 'button';
      reset.addEventListener('click', () => {
        state = { ...state, q: '', group: 'all', page: 1 };
        void render(true);
      });
      empty.appendChild(reset);
      resultsEl.appendChild(empty);
      statusEl.textContent = '0 matching ' + state.tab + ' found.';
    } else {
      for (const item of slice) {
        resultsEl.appendChild(renderCard(state.tab, item));
      }
      statusEl.textContent =
        'Showing ' +
        (start + 1) +
        '–' +
        (start + slice.length) +
        ' of ' +
        filtered.length +
        ' ' +
        state.tab +
        (state.q ? ' matching "' + state.q + '"' : '') +
        '.';
    }

    if (prevBtn && nextBtn && pageLabel) {
      prevBtn.hidden = totalPages <= 1;
      nextBtn.hidden = totalPages <= 1;
      prevBtn.disabled = state.page <= 1;
      nextBtn.disabled = state.page >= totalPages;
      pageLabel.textContent = totalPages > 1 ? 'Page ' + state.page + ' of ' + totalPages : '';
    }
  } catch (err) {
    const msg = err?.response?.data?.error || err?.message || 'Catalog could not be loaded.';
    resultsEl.textContent = '';
    const errCard = makeEl('section', 'p41-card');
    errCard.setAttribute('role', 'alert');
    errCard.appendChild(makeEl('h2', 'p38-h3', 'Catalog load paused'));
    errCard.appendChild(makeEl('p', '', msg + ' You can browse the static /agents/, /skills/, and /teams/ directories directly.'));
    resultsEl.appendChild(errCard);
    statusEl.textContent = msg;
  } finally {
    loading = false;
    document.querySelectorAll('[data-cat-tab]').forEach((btn) => {
      btn.disabled = false;
    });
    if (clearBtn) clearBtn.disabled = false;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  state = readStateFromUrl();

  document.querySelectorAll('[data-cat-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state = { tab: btn.dataset.catTab || 'agents', q: state.q, group: 'all', page: 1 };
      void render(true);
    });
  });

  const qInput = document.getElementById('p41-cat-q');
  const groupSel = document.getElementById('p41-cat-group');
  const clearBtn = document.getElementById('p41-cat-clear');
  const prevBtn = document.getElementById('p41-cat-prev');
  const nextBtn = document.getElementById('p41-cat-next');
  const form = document.getElementById('p41-catalog-filters');

  if (form) form.addEventListener('submit', (e) => e.preventDefault());
  if (qInput) {
    qInput.addEventListener('input', () => {
      state = { ...state, q: qInput.value.trim(), page: 1 };
      syncUrl(true);
      void render(false);
    });
  }
  if (groupSel) {
    groupSel.addEventListener('change', () => {
      state = { ...state, group: groupSel.value || 'all', page: 1 };
      void render(true);
    });
  }
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      state = { ...state, q: '', group: 'all', page: 1 };
      void render(true);
    });
  }
  if (prevBtn) {
    prevBtn.addEventListener('click', () => {
      if (state.page > 1) {
        state = { ...state, page: state.page - 1 };
        void render(true);
      }
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener('click', () => {
      state = { ...state, page: state.page + 1 };
      void render(true);
    });
  }

  window.addEventListener('popstate', () => {
    state = readStateFromUrl();
    void render(false);
  });

  void render(false);
});
