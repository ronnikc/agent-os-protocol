#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Deterministically generates the Agent OS Protocol website News & Releases blog:
 *   - apps/website/news/index.html
 *   - apps/website/news/v1.0.0.html ... apps/website/news/v3.0.0.html
 *   - apps/website/news/rss.xml
 *   - apps/website/sitemap.xml
 *
 * Run: node scripts/generate-website-news.mjs
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NEWS_POSTS } from '../apps/website/news-posts.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');
const WEBSITE_DIR = join(REPO_ROOT, 'apps', 'website');
const NEWS_DIR = join(WEBSITE_DIR, 'news');
const SITE_ORIGIN = 'https://agent-os-protocol.com';
const OG_IMAGE_URL = `${SITE_ORIGIN}/images/og-card.jpg`;
const OG_IMAGE_ALT = 'Agent OS Protocol — Accountable AI Agent Orchestration (Open Protocol v2.0, Cryptographic Receipts, Apache-2.0)';

function truncateMeta(str, maxLen) {
  const clean = String(str).replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace > Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:\-–—\s]+$/, '')}…`;
}

function escHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escXml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function formatHumanDate(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const months = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];
  return `${months[(m || 1) - 1]} ${d}, ${y}`;
}

function formatRfc822(isoDate) {
  const dt = new Date(`${isoDate}T12:00:00Z`);
  return dt.toUTCString();
}

function estimateReadMinutes(post) {
  const text = [
    post.headline,
    post.summary,
    post.whyItMatters,
    ...post.highlights.map((h) => `${h.title} ${h.body}`),
  ].join(' ');
  const words = text.trim().split(/\s+/).length;
  return Math.max(2, Math.ceil(words / 180));
}

function renderBrandSvg() {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" width="28" height="28" style="vertical-align: middle;">
        <defs>
          <linearGradient id="grad-cyan-blue" x1="0%" y1="100%" x2="100%" y2="0%">
            <stop offset="0%" stop-color="#00E5D4" />
            <stop offset="100%" stop-color="#318CFF" />
          </linearGradient>
          <linearGradient id="grad-blue-violet" x1="0%" y1="100%" x2="100%" y2="0%">
            <stop offset="0%" stop-color="#318CFF" />
            <stop offset="100%" stop-color="#9B5CFF" />
          </linearGradient>
          <linearGradient id="grad-violet-purple" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stop-color="#9B5CFF" />
            <stop offset="100%" stop-color="#C85BFF" />
          </linearGradient>
          <linearGradient id="grad-cyan" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stop-color="#00E5D4" />
            <stop offset="100%" stop-color="#00C0B0" />
          </linearGradient>
        </defs>
        <path d="M 6.5,19.5 L 2.5,12.5 L 6.8,12.5 L 9.3,16.8 Z" fill="url(#grad-cyan)" />
        <path d="M 2.5,11.5 L 6.5,4.5 L 9.3,7.2 L 6.8,11.5 Z" fill="url(#grad-cyan-blue)" />
        <path d="M 7.5,3.5 L 16.5,3.5 L 14.2,7.0 L 9.8,7.0 Z" fill="url(#grad-blue-violet)" />
        <path d="M 17.5,4.5 L 21.5,11.5 L 17.2,11.5 L 14.7,7.2 Z" fill="url(#grad-violet-purple)" />
        <path d="M 21.5,12.5 L 17.5,19.5 L 14.7,16.8 L 17.2,12.5 Z" fill="url(#grad-blue-violet)" />
        <path d="M 16.5,20.5 L 7.5,20.5 L 9.8,17.0 L 14.2,17.0 Z" fill="url(#grad-cyan-blue)" />
        <path d="M 14.2,7.0 L 17.2,11.5 L 14.2,17.0 L 11.2,11.5 Z" fill="rgba(155, 92, 255, 0.15)" stroke="#9B5CFF" stroke-width="0.5" />
      </svg>`;
}

function renderHeader(isNewsIndex) {
  return `  <a href="#main-content" class="skip-link">Skip to content</a>

  <header>
    <a class="header-left" href="/" style="text-decoration: none; color: inherit;">
      ${renderBrandSvg()}
      <span class="brand-title" style="font-weight: bold; font-size: 20px;">Agent OS Protocol</span>
    </a>
    <nav id="primary-nav" class="nav-links" aria-label="Main Navigation">
      <a href="/#problem">The Problem</a>
      <a href="/#solution">The Solution</a>
      <a href="/launch/">Launch Agent</a>
      <a href="/services/">Services</a>
      <a href="/marketplace/">Marketplace</a>
      <a href="/try/">Try Live</a>
      <a href="/#docs-detail">Documentation</a>
      <a href="/news/" class="nav-link-active"${isNewsIndex ? ' aria-current="page"' : ''}>News</a>
      <a href="/#supported-apps">Apps</a>
      <a href="/#modes">Operating Modes</a>
      <a href="/#run-workflows">Run Workflows</a>
      <a href="https://lobby.agent-os-protocol.com" class="btn-lobby" target="_blank" rel="noopener noreferrer">
        <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="currentColor" style="vertical-align: middle;">
          <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z"/>
        </svg>
        Swarm Lobby <span class="sr-only">(opens in a new tab)</span>
      </a>
      <a href="https://github.com/ronnikc/agent-os-protocol" class="btn-github" target="_blank" rel="noopener noreferrer">
        <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="currentColor" style="vertical-align: middle;">
          <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"></path>
        </svg>
        GitHub <span class="sr-only">(opens in a new tab)</span>
      </a>
    </nav>
    <button type="button" class="mobile-menu-toggle" aria-label="Toggle Menu" aria-expanded="false" aria-controls="primary-nav">
      <span></span>
      <span></span>
      <span></span>
    </button>
  </header>`;
}

function renderFooter() {
  return `  <footer>
    <nav class="footer-links" aria-label="Project resources">
      <a href="/#quickstart">Quickstart</a>
      <a href="/news/">News</a>
      <a href="/news/rss.xml">RSS Feed</a>
      <a href="https://lobby.agent-os-protocol.com/">Public swarm</a>
      <a href="https://github.com/ronnikc/agent-os-protocol/blob/main/docs/security.md">Security model</a>
      <a href="https://github.com/ronnikc/agent-os-protocol/releases">Releases</a>
      <a href="https://github.com/ronnikc/agent-os-protocol/issues">Report an issue</a>
    </nav>
    <p>Agent OS Protocol is open source under the Apache License 2.0.</p>
    <p>Copyright © 2026 R Digital. All rights reserved.</p>
    <p>
      <a class="footer-credit" href="https://r-digital.tech/">
        <img src="/images/r-digital-logo.svg" alt="" width="24" height="24">
        <span>Powered by R Digital</span>
      </a>
    </p>
  </footer>`;
}

function renderNewsIndex(posts) {
  const featured = posts[0];
  const rest = posts.slice(1);
  const counts = {
    all: posts.length,
    milestones: posts.filter((p) => p.category === 'milestones').length,
    governance: posts.filter((p) => p.category === 'governance').length,
    desktop: posts.filter((p) => p.category === 'desktop').length,
    swarms: posts.filter((p) => p.category === 'swarms').length,
  };

  const cardsHtml = rest
    .map((p) => {
      const searchText = escHtml(
        `${p.version} ${p.phase} ${p.headline} ${p.summary} ${p.tags.join(' ')}`.toLowerCase(),
      );
      return `        <article class="news-card glass-panel" data-category="${escHtml(p.category)}" data-search="${searchText}">
          <div class="news-card-meta">
            <span class="news-version-pill">v${escHtml(p.version)}</span>
            <span class="news-phase-pill">${escHtml(p.phase)}</span>
            <time datetime="${escHtml(p.date)}">${escHtml(formatHumanDate(p.date))}</time>
          </div>
          <h3><a href="/news/${escHtml(p.slug)}.html">${escHtml(p.headline)}</a></h3>
          <p>${escHtml(p.summary)}</p>
          <div class="news-card-footer">
            <div class="skills-tags">${p.tags.slice(0, 4).map((t) => `<span>${escHtml(t)}</span>`).join('')}</div>
            <a class="news-read-more" href="/news/${escHtml(p.slug)}.html">Read release notes →</a>
          </div>
        </article>`;
    })
    .join('\n');

  const indexDesc = `Release announcements and technical retrospectives for every Agent OS Protocol release from v1.0.0 through v${featured.version}.`;
  const indexTitle = 'News & Releases — Agent OS Protocol';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>News &amp; Releases | Agent OS Protocol</title>
  <meta name="description" content="${escHtml(indexDesc)}">
  <link rel="canonical" href="${SITE_ORIGIN}/news/">
  <link rel="alternate" type="application/rss+xml" title="Agent OS Protocol — Release News" href="${SITE_ORIGIN}/news/rss.xml">
  <meta property="og:site_name" content="Agent OS Protocol">
  <meta property="og:locale" content="en_US">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${SITE_ORIGIN}/news/">
  <meta property="og:title" content="${escHtml(indexTitle)}">
  <meta property="og:description" content="${escHtml(indexDesc)}">
  <meta property="og:image" content="${OG_IMAGE_URL}">
  <meta property="og:image:secure_url" content="${OG_IMAGE_URL}">
  <meta property="og:image:type" content="image/jpeg">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="${escHtml(OG_IMAGE_ALT)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escHtml(indexTitle)}">
  <meta name="twitter:description" content="${escHtml(indexDesc)}">
  <meta name="twitter:image" content="${OG_IMAGE_URL}">
  <meta name="twitter:image:alt" content="${escHtml(OG_IMAGE_ALT)}">
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="stylesheet" href="/styles.css?v=mobile-menu">
</head>
<body>
${renderHeader(true)}

  <main id="main-content" class="news-main">
    <section class="news-hero">
      <div class="hero-glow"></div>
      <span class="news-eyebrow">Release News &amp; Engineering Chronicle</span>
      <h1>Agent OS Protocol News</h1>
      <p class="news-hero-lead">Release announcements and technical retrospectives covering every shipped milestone from <strong>v1.0.0</strong> through <strong>v${escHtml(featured.version)}</strong>.</p>
      <div class="news-hero-actions">
        <a href="/news/${escHtml(featured.slug)}.html" class="btn-primary">Read Latest: v${escHtml(featured.version)} →</a>
        <a href="/news/rss.xml" class="btn-secondary">RSS Feed (XML)</a>
        <a href="https://github.com/ronnikc/agent-os-protocol/releases" class="btn-secondary" target="_blank" rel="noopener noreferrer">GitHub Releases</a>
      </div>
    </section>

    <section class="news-featured glass-panel" aria-labelledby="featured-release-title">
      <div class="news-card-meta">
        <span class="news-version-pill featured">Latest · v${escHtml(featured.version)}</span>
        <span class="news-phase-pill">${escHtml(featured.phase)}</span>
        <time datetime="${escHtml(featured.date)}">${escHtml(formatHumanDate(featured.date))}</time>
        <span class="news-read-time">${estimateReadMinutes(featured)} min read</span>
      </div>
      <h2 id="featured-release-title"><a href="/news/${escHtml(featured.slug)}.html">${escHtml(featured.headline)}</a></h2>
      <p class="news-featured-summary">${escHtml(featured.summary)}</p>
      <div class="news-card-footer">
        <div class="skills-tags">${featured.tags.map((t) => `<span>${escHtml(t)}</span>`).join('')}</div>
        <a class="news-read-more" href="/news/${escHtml(featured.slug)}.html">Read full announcement →</a>
      </div>
    </section>

    <section class="news-archive" aria-labelledby="news-archive-title">
      <div class="news-archive-header">
        <h2 id="news-archive-title" class="section-title" style="margin-bottom: 12px;">All Releases (v1.0.0 – v${escHtml(featured.version)})</h2>
        <div class="skills-toolbar" style="margin-bottom: 24px;">
          <div class="roster-filters" style="margin-bottom: 0;">
            <button class="news-filter-btn active" data-category="all" aria-pressed="true">All (${counts.all})</button>
            <button class="news-filter-btn" data-category="milestones" aria-pressed="false">Major Milestones (${counts.milestones})</button>
            <button class="news-filter-btn" data-category="governance" aria-pressed="false">Governance &amp; Security (${counts.governance})</button>
            <button class="news-filter-btn" data-category="desktop" aria-pressed="false">Desktop &amp; Local AI (${counts.desktop})</button>
            <button class="news-filter-btn" data-category="swarms" aria-pressed="false">Swarms &amp; Commerce (${counts.swarms})</button>
          </div>
          <div class="skills-search-wrap">
            <input type="search" id="news-search" class="skills-search-input" placeholder="Search releases by version, phase, or feature..." aria-label="Search release posts" />
            <span id="news-visible-count" class="skills-count-meta" aria-live="polite">Showing ${rest.length} archive releases</span>
          </div>
        </div>
      </div>

      <div class="news-grid" id="news-grid">
${cardsHtml}
      </div>
    </section>
  </main>

${renderFooter()}

  <script src="/app.js?v=mobile-menu"></script>
  <script>
    (function () {
      const buttons = document.querySelectorAll('.news-filter-btn');
      const cards = Array.from(document.querySelectorAll('#news-grid .news-card'));
      const searchInput = document.getElementById('news-search');
      const countEl = document.getElementById('news-visible-count');
      let activeCat = 'all';

      function applyFilter() {
        const q = (searchInput && searchInput.value ? searchInput.value : '').trim().toLowerCase();
        let shown = 0;
        cards.forEach((card) => {
          const catOk = activeCat === 'all' || card.dataset.category === activeCat;
          const textOk = !q || (card.dataset.search || '').includes(q);
          const visible = catOk && textOk;
          card.style.display = visible ? '' : 'none';
          if (visible) shown += 1;
        });
        if (countEl) {
          countEl.textContent = 'Showing ' + shown + ' of ' + cards.length + ' archive releases';
        }
      }

      buttons.forEach((btn) => {
        btn.addEventListener('click', () => {
          activeCat = btn.dataset.category || 'all';
          buttons.forEach((b) => {
            const on = b === btn;
            b.classList.toggle('active', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
          });
          applyFilter();
        });
      });

      if (searchInput) searchInput.addEventListener('input', applyFilter);
    })();
  </script>
</body>
</html>
`;
}

function renderPostPage(post, idx, allPosts) {
  const newer = idx > 0 ? allPosts[idx - 1] : null;
  const older = idx < allPosts.length - 1 ? allPosts[idx + 1] : null;
  const readMins = estimateReadMinutes(post);
  const canonicalUrl = `${SITE_ORIGIN}/news/${post.slug}.html`;
  const ghReleaseUrl = `https://github.com/ronnikc/agent-os-protocol/releases/tag/${post.slug}`;

  const isoTimestamp = `${post.date}T12:00:00Z`;
  const metaTitle = truncateMeta(post.headline, 95);
  const metaDesc = truncateMeta(post.summary, 195);
  const articleTagsHtml = post.tags
    .map((t) => `  <meta property="article:tag" content="${escHtml(t)}">`)
    .join('\n');

  const jsonLd = JSON.stringify(
    {
      '@context': 'https://schema.org',
      '@type': 'BlogPosting',
      mainEntityOfPage: {
        '@type': 'WebPage',
        '@id': canonicalUrl,
      },
      headline: post.headline,
      description: post.summary,
      image: {
        '@type': 'ImageObject',
        url: OG_IMAGE_URL,
        width: 1200,
        height: 630,
      },
      datePublished: isoTimestamp,
      dateModified: isoTimestamp,
      url: canonicalUrl,
      author: {
        '@type': 'Organization',
        name: 'Agent OS Protocol / R Digital',
        url: SITE_ORIGIN,
      },
      publisher: {
        '@type': 'Organization',
        name: 'R Digital',
        url: 'https://r-digital.tech/',
      },
      keywords: post.tags.join(', '),
    },
    null,
    2,
  );

  const highlightsHtml = post.highlights
    .map(
      (h) => `          <div class="news-highlight-item">
            <h3>${escHtml(h.title)}</h3>
            <p>${escHtml(h.body)}</p>
          </div>`,
    )
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escHtml(post.headline)} | Agent OS Protocol</title>
  <meta name="description" content="${escHtml(metaDesc)}">
  <link rel="canonical" href="${canonicalUrl}">
  <link rel="alternate" type="application/rss+xml" title="Agent OS Protocol — Release News" href="${SITE_ORIGIN}/news/rss.xml">
  <meta property="og:site_name" content="Agent OS Protocol">
  <meta property="og:locale" content="en_US">
  <meta property="og:type" content="article">
  <meta property="og:url" content="${canonicalUrl}">
  <meta property="og:title" content="${escHtml(metaTitle)}">
  <meta property="og:description" content="${escHtml(metaDesc)}">
  <meta property="og:image" content="${OG_IMAGE_URL}">
  <meta property="og:image:secure_url" content="${OG_IMAGE_URL}">
  <meta property="og:image:type" content="image/jpeg">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="${escHtml(OG_IMAGE_ALT)}">
  <meta property="article:published_time" content="${escHtml(isoTimestamp)}">
  <meta property="article:modified_time" content="${escHtml(isoTimestamp)}">
  <meta property="article:author" content="https://agent-os-protocol.com/">
  <meta property="article:section" content="Releases">
${articleTagsHtml}
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escHtml(metaTitle)}">
  <meta name="twitter:description" content="${escHtml(metaDesc)}">
  <meta name="twitter:image" content="${OG_IMAGE_URL}">
  <meta name="twitter:image:alt" content="${escHtml(OG_IMAGE_ALT)}">
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="stylesheet" href="/styles.css?v=mobile-menu">
  <script type="application/ld+json">
${jsonLd}
  </script>
</head>
<body>
${renderHeader(false)}

  <main id="main-content" class="news-main">
    <nav class="news-breadcrumb" aria-label="Breadcrumb">
      <a href="/">Home</a>
      <span aria-hidden="true">/</span>
      <a href="/news/">News</a>
      <span aria-hidden="true">/</span>
      <span aria-current="page">v${escHtml(post.version)}</span>
    </nav>

    <article class="news-article glass-panel">
      <div class="news-article-header">
        <div class="news-card-meta">
          <span class="news-version-pill featured">v${escHtml(post.version)}</span>
          <span class="news-phase-pill">${escHtml(post.phase)}</span>
          <time datetime="${escHtml(post.date)}">${escHtml(formatHumanDate(post.date))}</time>
          <span class="news-read-time">${readMins} min read</span>
        </div>
        <h1>${escHtml(post.headline)}</h1>
        <p class="news-article-lead">${escHtml(post.summary)}</p>
        <div class="skills-tags">${post.tags.map((t) => `<span>${escHtml(t)}</span>`).join('')}</div>
      </div>

      <div class="news-article-section">
        <h2>Why It Matters</h2>
        <p>${escHtml(post.whyItMatters)}</p>
      </div>

      <div class="news-article-section">
        <h2>What Shipped in v${escHtml(post.version)}</h2>
        <div class="news-highlights-list">
${highlightsHtml}
        </div>
      </div>

      <div class="news-article-section" style="margin-bottom: 0;">
        <h2>Verify &amp; Explore</h2>
        <p>Every capability in <strong>v${escHtml(post.version)}</strong> is backed by automated deterministic verification gates:</p>
        <pre class="news-code-block"><code>${escHtml(post.verifyCmd)}</code></pre>
        <div class="news-article-cta">
          <a href="${ghReleaseUrl}" class="btn-primary" target="_blank" rel="noopener noreferrer">View GitHub Release v${escHtml(post.version)}</a>
          <a href="https://github.com/ronnikc/agent-os-protocol/blob/main/CHANGELOG.md" class="btn-secondary" target="_blank" rel="noopener noreferrer">Full Changelog</a>
          <a href="/news/" class="btn-secondary">← All Release News</a>
        </div>
      </div>
    </article>

    <nav class="news-pager" aria-label="Release navigation">
      <div>
        ${older ? `<a class="news-pager-link" href="/news/${escHtml(older.slug)}.html"><span class="news-pager-label">← Previous Release</span><strong>v${escHtml(older.version)} · ${escHtml(older.phase)}</strong></a>` : '<span></span>'}
      </div>
      <div style="text-align: right;">
        ${newer ? `<a class="news-pager-link" href="/news/${escHtml(newer.slug)}.html"><span class="news-pager-label">Next Release →</span><strong>v${escHtml(newer.version)} · ${escHtml(newer.phase)}</strong></a>` : '<span></span>'}
      </div>
    </nav>
  </main>

${renderFooter()}

  <script src="/app.js?v=mobile-menu"></script>
</body>
</html>
`;
}

function renderRss(posts) {
  const items = posts
    .map(
      (p) => `    <item>
      <title>${escXml(p.headline)}</title>
      <link>${SITE_ORIGIN}/news/${escXml(p.slug)}.html</link>
      <guid isPermaLink="true">${SITE_ORIGIN}/news/${escXml(p.slug)}.html</guid>
      <pubDate>${escXml(formatRfc822(p.date))}</pubDate>
      <description>${escXml(`${p.summary} ${p.whyItMatters}`)}</description>
      ${p.tags.map((t) => `<category>${escXml(t)}</category>`).join('\n      ')}
    </item>`,
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Agent OS Protocol — Release News</title>
    <link>${SITE_ORIGIN}/news/</link>
    <atom:link href="${SITE_ORIGIN}/news/rss.xml" rel="self" type="application/rss+xml" />
    <description>Release announcements and technical retrospectives for Agent OS Protocol (v1.0.0 onwards).</description>
    <language>en-us</language>
    <lastBuildDate>${escXml(formatRfc822(posts[0].date))}</lastBuildDate>
${items}
  </channel>
</rss>
`;
}

function renderSitemap(posts) {
  const urls = [
    `  <url>\n    <loc>${SITE_ORIGIN}/</loc>\n  </url>`,
    `  <url>\n    <loc>${SITE_ORIGIN}/launch/</loc>\n    <lastmod>${posts[0].date}</lastmod>\n  </url>`,
    `  <url>\n    <loc>${SITE_ORIGIN}/services/</loc>\n    <lastmod>${posts[0].date}</lastmod>\n  </url>`,
    `  <url>\n    <loc>${SITE_ORIGIN}/marketplace/</loc>\n    <lastmod>${posts[0].date}</lastmod>\n  </url>`,
    `  <url>\n    <loc>${SITE_ORIGIN}/try/</loc>\n    <lastmod>${posts[0].date}</lastmod>\n  </url>`,
    `  <url>\n    <loc>${SITE_ORIGIN}/try/mission-control.html</loc>\n    <lastmod>${posts[0].date}</lastmod>\n  </url>`,
    `  <url>\n    <loc>${SITE_ORIGIN}/verify/</loc>\n    <lastmod>${posts[0].date}</lastmod>\n  </url>`,
    `  <url>\n    <loc>${SITE_ORIGIN}/apps/age-of-jarls/</loc>\n    <lastmod>${posts[0].date}</lastmod>\n  </url>`,
    `  <url>\n    <loc>${SITE_ORIGIN}/demo/persona-concordium/</loc>\n    <lastmod>${posts[0].date}</lastmod>\n  </url>`,
    `  <url>\n    <loc>${SITE_ORIGIN}/llms.txt</loc>\n    <lastmod>${posts[0].date}</lastmod>\n  </url>`,
    `  <url>\n    <loc>${SITE_ORIGIN}/news/</loc>\n    <lastmod>${posts[0].date}</lastmod>\n  </url>`,
    ...posts.map(
      (p) =>
        `  <url>\n    <loc>${SITE_ORIGIN}/news/${p.slug}.html</loc>\n    <lastmod>${p.date}</lastmod>\n  </url>`,
    ),
  ];

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join('\n')}
</urlset>
`;
}

function main() {
  mkdirSync(NEWS_DIR, { recursive: true });

  writeFileSync(join(NEWS_DIR, 'index.html'), renderNewsIndex(NEWS_POSTS), 'utf8');
  NEWS_POSTS.forEach((post, idx) => {
    writeFileSync(join(NEWS_DIR, `${post.slug}.html`), renderPostPage(post, idx, NEWS_POSTS), 'utf8');
  });
  writeFileSync(join(NEWS_DIR, 'rss.xml'), renderRss(NEWS_POSTS), 'utf8');
  writeFileSync(join(WEBSITE_DIR, 'sitemap.xml'), renderSitemap(NEWS_POSTS), 'utf8');

  console.log(
    `Generated Agent OS Protocol News blog: index.html + ${NEWS_POSTS.length} release posts (v${NEWS_POSTS[NEWS_POSTS.length - 1].version}..v${NEWS_POSTS[0].version}) + rss.xml + sitemap.xml`,
  );
}

main();
