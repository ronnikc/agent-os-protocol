// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

document.addEventListener('DOMContentLoaded', () => {
  // Mobile Menu Toggle
  const menuToggle = document.querySelector('.mobile-menu-toggle');
  const navLinks = document.querySelector('.nav-links');

  if (menuToggle && navLinks) {
    const closeMobileMenu = () => {
      menuToggle.classList.remove('active');
      navLinks.classList.remove('mobile-active');
      document.body.classList.remove('mobile-nav-open');
      menuToggle.setAttribute('aria-expanded', 'false');
    };

    const toggleMobileMenu = () => {
      const isOpen = navLinks.classList.toggle('mobile-active');
      menuToggle.classList.toggle('active', isOpen);
      document.body.classList.toggle('mobile-nav-open', isOpen);
      menuToggle.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    };

    menuToggle.setAttribute('aria-expanded', 'false');
    menuToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleMobileMenu();
    });

    // Close mobile nav when clicking a link
    navLinks.querySelectorAll('a').forEach(link => {
      link.addEventListener('click', closeMobileMenu);
    });

    // Close on Escape key
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && navLinks.classList.contains('mobile-active')) {
        closeMobileMenu();
        menuToggle.focus();
      }
    });

    // Close when clicking outside the header/nav
    document.addEventListener('click', (e) => {
      if (
        navLinks.classList.contains('mobile-active') &&
        !navLinks.contains(e.target) &&
        !menuToggle.contains(e.target)
      ) {
        closeMobileMenu();
      }
    });

    // Close if resized to wide desktop
    window.addEventListener('resize', () => {
      if (window.innerWidth > 1320 && navLinks.classList.contains('mobile-active')) {
        closeMobileMenu();
      }
    });
  }

  // Visual Showcase Gallery Handler
  const galleryButtons = document.querySelectorAll('.gallery-tab-btn');
  const galleryImg = document.getElementById('gallery-active-img');
  const galleryUrl = document.getElementById('gallery-url');
  const galleryDesc = document.getElementById('gallery-desc-text');

  galleryButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      // Active tab styling & accessibility state
      galleryButtons.forEach(b => {
        const isActive = b === btn;
        b.classList.toggle('active', isActive);
        b.setAttribute('aria-selected', isActive ? 'true' : 'false');
        b.setAttribute('tabindex', isActive ? '0' : '-1');
      });

      const newImgSrc = btn.getAttribute('data-img');
      const newUrl = btn.getAttribute('data-url');
      const newDesc = btn.getAttribute('data-desc');

      // Smooth image transition
      if (galleryImg) {
        galleryImg.classList.add('fade-out');
        setTimeout(() => {
          galleryImg.setAttribute('src', newImgSrc);
          const screenshotDescriptions = {
            'tour-tab-proof-pack-v3': 'v9.0.0 Proof Pack v3 section showing five Delivery Record v1.1 offline verification buttons, pinned witness key disclosure, and three zero-network replay cards',
            'tour-tab-agents': 'My Agents workspace showing scoped local agent creation ($0 Browse-Only) and the 142-role specialist catalog',
            'tour-tab-apps': 'Local Apps Hub showing zero-secret MCP connectors, CI runner options, and signed capability packs',
            'tour-tab-tasks': 'Unified Worktree Coding Threads showing Per-Thread Boss assignment, team preset provenance, and isolated worktree history',
            'tour-tab-identity': 'Concordium Agent ID & Verified DIDs panel showing did:ccd:mainnet derivation, owner anchor, WAG delegation guard, and Browse-Only $0 boundary',
            'tour-tab-uiassist': 'UI Assist Sessions & Overlay Gate showing Suggest-Only default posture, active Inbound Prompt Firewall, inspected sessions, and embeddable tag',
            'tour-tab-marketplace': 'Live x402 AI Services & Marketplace showing multi-chain filters (Concordium, Ethereum, BNB, Base, Solana), verified Concordium DID publisher listings, and preview/quote actions',
          };
          galleryImg.setAttribute('alt', screenshotDescriptions[btn.id] ?? btn.textContent.trim());
          galleryImg.classList.remove('fade-out');
        }, 150);
      }

      document.getElementById('tour-screenshot')?.setAttribute('aria-labelledby', btn.id);
      const imageLink = document.getElementById('gallery-image-link');
      if (imageLink) imageLink.href = newImgSrc;
      if (galleryUrl) galleryUrl.textContent = newUrl;
      if (galleryDesc) galleryDesc.textContent = newDesc;
    });
  });

  // Keyboard navigation for visual tour gallery tabs
  const galleryTablist = document.querySelector('.gallery-tabs[role="tablist"]');
  if (galleryTablist) {
    galleryTablist.addEventListener('keydown', (e) => {
      const activeTab = document.activeElement;
      if (!activeTab || activeTab.getAttribute('role') !== 'tab') return;

      const tabs = Array.from(galleryButtons);
      if (tabs.length === 0) return;
      const index = tabs.indexOf(activeTab);
      let nextIndex = index;

      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        nextIndex = (index + 1) % tabs.length;
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        nextIndex = (index - 1 + tabs.length) % tabs.length;
      } else if (e.key === 'Home') {
        nextIndex = 0;
      } else if (e.key === 'End') {
        nextIndex = tabs.length - 1;
      } else {
        return;
      }

      e.preventDefault();
      tabs[nextIndex].focus();
      tabs[nextIndex].click();
    });
  }

  // Tabbed Documentation Handler
  const docButtons = document.querySelectorAll('.docs-side-btn');
  const docPanes = document.querySelectorAll('.docs-pane');

  docButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      const docId = btn.getAttribute('data-doc');

      // Update active button state and accessibility attributes
      docButtons.forEach(b => {
        const isActive = b === btn;
        b.classList.toggle('active', isActive);
        b.setAttribute('aria-selected', isActive ? 'true' : 'false');
        b.setAttribute('tabindex', isActive ? '0' : '-1');
      });

      // Show active pane
      docPanes.forEach(pane => {
        pane.classList.toggle('active', pane.getAttribute('id') === `doc-${docId}`);
      });
    });
  });

  // Keyboard navigation for documentation tabs
  const docsTablist = document.querySelector('.docs-sidebar[role="tablist"]');
  if (docsTablist) {
    docsTablist.addEventListener('keydown', (e) => {
      const activeTab = document.activeElement;
      if (!activeTab || activeTab.getAttribute('role') !== 'tab') return;

      const tabs = Array.from(docButtons);
      if (tabs.length === 0) return;
      const index = tabs.indexOf(activeTab);
      let nextIndex = index;

      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
        nextIndex = (index + 1) % tabs.length;
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
        nextIndex = (index - 1 + tabs.length) % tabs.length;
      } else if (e.key === 'Home') {
        nextIndex = 0;
      } else if (e.key === 'End') {
        nextIndex = tabs.length - 1;
      } else {
        return;
      }

      e.preventDefault();
      tabs[nextIndex].focus();
      tabs[nextIndex].click();
    });
  }

  // Operating Modes tab switcher
  const modeButtons = document.querySelectorAll('.mode-tab-btn');
  const modePanels = document.querySelectorAll('.mode-panel');

  modeButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      const mode = btn.getAttribute('data-mode');

      // Update active button state and ARIA attributes
      modeButtons.forEach(b => {
        const isActive = b === btn;
        b.classList.toggle('active', isActive);
        b.setAttribute('aria-selected', isActive ? 'true' : 'false');
        b.setAttribute('tabindex', isActive ? '0' : '-1');
      });

      // Show the selected panel and update hidden state
      modePanels.forEach(panel => {
        const panelMode = panel.getAttribute('id');
        const isActive = panelMode === `mode-${mode}`;
        panel.classList.toggle('active', isActive);
        if (isActive) {
          panel.removeAttribute('hidden');
        } else {
          panel.setAttribute('hidden', '');
        }
      });
    });
  });

  // Keyboard navigation for tablist
  const tablist = document.querySelector('.modes-switcher[role="tablist"]');
  if (tablist) {
    tablist.addEventListener('keydown', (e) => {
      const activeTab = document.activeElement;
      if (!activeTab || activeTab.getAttribute('role') !== 'tab') return;

      const tabs = Array.from(modeButtons);
      if (tabs.length === 0) return;
      const index = tabs.indexOf(activeTab);
      let nextIndex = index;

      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        nextIndex = (index + 1) % tabs.length;
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        nextIndex = (index - 1 + tabs.length) % tabs.length;
      } else if (e.key === 'Home') {
        nextIndex = 0;
      } else if (e.key === 'End') {
        nextIndex = tabs.length - 1;
      } else {
        return; // Allow other keys to propagate
      }

      e.preventDefault();
      tabs[nextIndex].focus();
      tabs[nextIndex].click(); // Auto-activates the tab on arrow focus
    });
  }

  // Code Copy Utility
  const copyBtn = document.querySelector('.copy-btn');
  const codeBlock = document.querySelector('.code-block code');

  if (copyBtn && codeBlock) {
    copyBtn.addEventListener('click', async () => {
      const text = codeBlock.textContent;
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.textContent = 'Copied!';
        setTimeout(() => {
          copyBtn.textContent = 'Copy';
        }, 2000);
      } catch {
        const commands = document.createRange();
        commands.selectNodeContents(codeBlock);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(commands);
        copyBtn.textContent = 'Selected. Copy manually.';
      }
    });
  }

  // Shared Expand/Fold + Filter + Live Search Controller (Default 20 visible)
  const CATALOG_FOLD_LIMIT = 20;

  function initFoldableCatalog({
    sectionId,
    cardsSelector,
    filterButtonsSelector,
    filterAttr,
    searchInputId,
    countLabelId,
    emptyStateId,
    gridWrapId,
    expandWrapId,
    expandBtnId,
    visibleDisplay,
    nounPlural,
    nounTitle,
  }) {
    const cards = Array.from(document.querySelectorAll(cardsSelector));
    if (!cards.length) return;

    const filterButtons = Array.from(document.querySelectorAll(filterButtonsSelector));
    const searchInput = document.getElementById(searchInputId);
    const countLabel = document.getElementById(countLabelId);
    const emptyState = document.getElementById(emptyStateId);
    const gridWrap = document.getElementById(gridWrapId);
    const expandWrap = document.getElementById(expandWrapId);
    const expandBtn = document.getElementById(expandBtnId);
    const sectionEl = document.getElementById(sectionId);

    let activeFilter = 'all';
    let activeTag = '';
    let isExpanded = false;

    const tagChip = document.createElement('button');
    tagChip.type = 'button';
    tagChip.className = 'catalog-active-tag-chip';
    tagChip.hidden = true;
    tagChip.setAttribute('aria-label', 'Clear active tag filter');
    if (countLabel && countLabel.parentNode) {
      countLabel.parentNode.insertBefore(tagChip, countLabel);
    }

    const allTagButtons = sectionEl
      ? Array.from(sectionEl.querySelectorAll('.skills-tags .catalog-tag-btn, .skills-tags span'))
      : [];

    function syncTagHighlights(currentTag) {
      for (const el of allTagButtons) {
        const val = (el.getAttribute('data-tag') || el.textContent || '').trim().toLowerCase();
        const isMatch = Boolean(currentTag) && val === currentTag;
        el.classList.toggle('is-active', isMatch);
        if (el.tagName === 'BUTTON') {
          el.setAttribute('aria-pressed', String(isMatch));
        }
      }
      if (currentTag) {
        tagChip.textContent = `Tag: ${currentTag} ×`;
        tagChip.hidden = false;
      } else {
        tagChip.hidden = true;
      }
    }

    function applyState() {
      const query = (searchInput?.value || '').trim().toLowerCase();
      if (activeTag && query !== activeTag) {
        activeTag = '';
      }
      syncTagHighlights(activeTag);
      const matching = [];

      for (const card of cards) {
        const group = card.getAttribute(filterAttr);
        const hay = (card.getAttribute('data-search') || card.textContent || '').toLowerCase();
        const matchGroup = activeFilter === 'all' || group === activeFilter;
        const matchQuery = !query || query.split(/\s+/).every((tok) => hay.includes(tok));
        if (matchGroup && matchQuery) {
          matching.push(card);
        } else {
          card.style.display = 'none';
        }
      }

      const bypassFold = Boolean(query) || isExpanded || matching.length <= CATALOG_FOLD_LIMIT;
      const limit = bypassFold ? matching.length : CATALOG_FOLD_LIMIT;

      matching.forEach((card, idx) => {
        card.style.display = idx < limit ? visibleDisplay : 'none';
      });

      const shown = Math.min(matching.length, limit);
      const hiddenRemainder = Math.max(0, matching.length - shown);

      if (countLabel) {
        if (query || activeFilter !== 'all') {
          countLabel.textContent =
            hiddenRemainder > 0
              ? `Showing ${shown} of ${matching.length} matching ${nounPlural}`
              : `Showing ${shown} of ${matching.length} matching ${nounPlural} (${cards.length} total)`;
        } else {
          countLabel.textContent = `Showing ${shown} of ${cards.length} ${nounPlural}`;
        }
      }

      if (emptyState) {
        emptyState.hidden = matching.length > 0;
      }

      const canFold = !query && matching.length > CATALOG_FOLD_LIMIT;
      if (gridWrap) {
        gridWrap.classList.toggle('is-folded', canFold && !isExpanded);
      }

      if (expandWrap && expandBtn) {
        expandWrap.hidden = !canFold;
        expandBtn.setAttribute('aria-expanded', String(isExpanded));
        if (isExpanded) {
          expandBtn.textContent = `Show fewer ${nounTitle} (top ${CATALOG_FOLD_LIMIT}) ↑`;
        } else {
          expandBtn.textContent = `Show all ${matching.length} ${nounTitle} (+${hiddenRemainder} more) ↓`;
        }
      }
    }

    function applyTagFilter(rawTag) {
      const normalized = String(rawTag || '').trim().toLowerCase();
      if (!normalized) return;
      if (activeTag === normalized) {
        activeTag = '';
        if (searchInput) searchInput.value = '';
      } else {
        activeTag = normalized;
        if (searchInput) searchInput.value = normalized;
      }
      applyState();
      if (sectionEl) {
        sectionEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }

    tagChip.addEventListener('click', () => {
      activeTag = '';
      if (searchInput) searchInput.value = '';
      applyState();
    });

    if (sectionEl) {
      sectionEl.addEventListener('click', (event) => {
        const tagBtn = event.target.closest('.catalog-tag-btn');
        if (!tagBtn) return;
        applyTagFilter(tagBtn.getAttribute('data-tag') || tagBtn.textContent);
      });
    }

    filterButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        activeFilter = btn.getAttribute(filterAttr) || 'all';
        filterButtons.forEach(button => {
          button.classList.toggle('active', button === btn);
          button.setAttribute('aria-pressed', String(button === btn));
        });
        applyState();
      });
    });

    if (searchInput) {
      searchInput.addEventListener('input', applyState);
    }

    if (expandBtn) {
      expandBtn.addEventListener('click', () => {
        const wasExpanded = isExpanded;
        isExpanded = !isExpanded;
        applyState();
        if (wasExpanded && sectionEl) {
          sectionEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    }

    applyState();
  }

  // Swarm Roster (Default 20 + Expand/Fold + Cohort Filters + Live Search)
  initFoldableCatalog({
    sectionId: 'swarm-roster',
    cardsSelector: '.roster-card',
    filterButtonsSelector: '.roster-filter-btn',
    filterAttr: 'data-cohort',
    searchInputId: 'roster-catalog-search',
    countLabelId: 'roster-visible-count',
    emptyStateId: 'roster-empty-state',
    gridWrapId: 'roster-grid-wrap',
    expandWrapId: 'roster-expand-wrap',
    expandBtnId: 'roster-expand-btn',
    visibleDisplay: 'flex',
    nounPlural: 'agents',
    nounTitle: 'Agents',
  });

  // Bundled Skills Catalog (Default 20 + Expand/Fold + Category Filters + Live Search)
  initFoldableCatalog({
    sectionId: 'skills-catalog',
    cardsSelector: '.skill-card',
    filterButtonsSelector: '.skills-filter-btn',
    filterAttr: 'data-category',
    searchInputId: 'skills-catalog-search',
    countLabelId: 'skills-visible-count',
    emptyStateId: 'skills-empty-state',
    gridWrapId: 'skills-grid-wrap',
    expandWrapId: 'skills-expand-wrap',
    expandBtnId: 'skills-expand-btn',
    visibleDisplay: 'flex',
    nounPlural: 'skills',
    nounTitle: 'Skills',
  });

  // OS Auto-Detection for Phase 5 Desktop Download Hub
  const osBanner = document.getElementById('desktop-os-detected');
  const osCards = document.querySelectorAll('.desktop-os-card');
  if (osCards.length) {
    const ua = (navigator.userAgent || '').toLowerCase();
    const detected = ua.includes('mac') ? 'macos' : ua.includes('win') ? 'windows' : ua.includes('linux') ? 'linux' : null;
    if (detected) {
      osCards.forEach(card => {
        card.classList.toggle('recommended', card.getAttribute('data-os') === detected);
      });
      if (osBanner) {
        const label = detected === 'macos' ? 'macOS' : detected === 'windows' ? 'Windows' : 'Linux';
        osBanner.textContent = `Detected ${label} — highlighted your recommended installer below (all builds are Apache-2.0 with SHA256SUMS.txt).`;
      }
    }
  }

  // Phase 41 Illustrative 4-Agent Hero Team Showcase (strictly separate from 142-agent catalog)
  const sampleRoles = {
    shopper: {
      badge: 'Step 01 · Brief & Guardrails',
      spend: 'Spend: $0 (Browse only)',
      heading: 'Nordic Shopper defines the brief and hard limits',
      body: 'Sets the target ($750 ceiling, 12-day delivery limit), assigns Scout, Ledger, and Proof, and keeps spending locked at $0 so no agent can purchase without an explicit human approval receipt.',
      outcome: 'Outcome: Birch Paper recommended at $620 (8 days, $130 under budget) — human reviews before ordering.',
    },
    scout: {
      badge: 'Step 02 · Structured Research',
      spend: 'Spend: $0 (Read-only)',
      heading: 'Scout collects three supplier quotes in a uniform format',
      body: 'Gathers Cedar Pack ($560 / 16 days), Birch Paper ($620 / 8 days), and Fjord Print ($710 / 6 days) with normalized freight, unit pricing, and delivery windows so nothing is hidden in prose.',
      outcome: 'Outcome: 3 comparable supplier records handed to Ledger for rule evaluation.',
    },
    ledger: {
      badge: 'Step 03 · Deterministic Comparison',
      spend: 'Spend: $0 (Evaluation)',
      heading: 'Ledger checks each quote against budget and deadline',
      body: 'Rejects Cedar Pack (16 days exceeds 12-day deadline), confirms Birch Paper ($620, 8 days) and Fjord Print ($710, 6 days) qualify, and ranks Birch Paper first ($130 under budget).',
      outcome: 'Outcome: Decision table ready for Proof to verify independently.',
    },
    proof: {
      badge: 'Step 04 · Independent Audit & Sign-Off',
      spend: 'Spend: $0 (Review complete)',
      heading: 'Proof verifies arithmetic, constraints, and zero unauthorized spend',
      body: 'Cross-checks every subtotal and policy constraint, confirms zero external payments were initiated, and attaches a verifiable DecisionReceipt summary ready for human sign-off or offline verification.',
      outcome: 'Outcome: Auditable recommendation delivered — inspect proofs offline in /verify/ or observe live rooms in the Public Lobby.',
    },
  };

  const sampleTablist = document.getElementById('p41-hero-team-tabs');
  if (sampleTablist) {
    const roleBtns = Array.from(sampleTablist.querySelectorAll('[data-sample-role]'));
    const badgeEl = document.getElementById('p41-sample-badge');
    const spendEl = document.getElementById('p41-sample-spend');
    const headEl = document.getElementById('p41-sample-heading');
    const bodyEl = document.getElementById('p41-sample-body');
    const outEl = document.getElementById('p41-sample-outcome');

    const activateSampleRole = (btn) => {
      const data = sampleRoles[btn.getAttribute('data-sample-role')];
      if (!data) return;
      roleBtns.forEach((b) => {
        const active = b === btn;
        b.setAttribute('aria-selected', active ? 'true' : 'false');
        b.setAttribute('tabindex', active ? '0' : '-1');
      });
      if (badgeEl) badgeEl.textContent = data.badge;
      if (spendEl) spendEl.textContent = data.spend;
      if (headEl) headEl.textContent = data.heading;
      if (bodyEl) bodyEl.textContent = data.body;
      if (outEl) outEl.textContent = data.outcome;
    };

    roleBtns.forEach((btn) => btn.addEventListener('click', () => activateSampleRole(btn)));
    sampleTablist.addEventListener('keydown', (e) => {
      const idx = roleBtns.indexOf(document.activeElement);
      if (idx < 0) return;
      let next = idx;
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') next = (idx + 1) % roleBtns.length;
      else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') next = (idx - 1 + roleBtns.length) % roleBtns.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = roleBtns.length - 1;
      else return;
      e.preventDefault();
      roleBtns[next].focus();
      activateSampleRole(roleBtns[next]);
    });
  }

  // Restore #doc-*, #mode-*, and #showcase/* fragments on load & hashchange (W64-19)
  const restoreHomepageFragment = () => {
    const hash = location.hash.replace(/^#/, '');
    if (!hash) return;
    if (hash.startsWith('doc-')) {
      const topic = hash.slice(4);
      const btn = document.querySelector(`.docs-side-btn[data-doc="${CSS.escape(topic)}"]`);
      if (btn) btn.click();
    } else if (hash.startsWith('mode-')) {
      const mode = hash.slice(5);
      const btn = document.querySelector(`.mode-tab-btn[data-mode="${CSS.escape(mode)}"]`);
      if (btn) btn.click();
    } else if (hash.startsWith('showcase/')) {
      const view = hash.slice('showcase/'.length);
      const btn = document.getElementById(`tour-tab-${view}`);
      if (btn) btn.click();
    }
  };
  window.addEventListener('hashchange', restoreHomepageFragment);
  restoreHomepageFragment();
});
