#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Deterministically generates the Agent OS Protocol website News & Releases blog:
 *   - apps/website/news/index.html
 *   - apps/website/news/v1.0.0.html ... apps/website/news/v6.3.0.html
 *   - apps/website/news/rss.xml
 *   - apps/website/sitemap.xml
 *
 * Uses the unified Phase 41 DESIGN.md shell (phase38-design-system.css + site-shell.css
 * + site-shell.js) with zero external CDNs, always-visible 320px GitHub, real skip link,
 * accessible Site menu <dialog>, and preserved historical dates/URLs/evidence.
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

function shortPhaseBadge(phase) {
  const clean = String(phase || '').replace(/\s+/g, ' ').trim();
  if (!clean) return 'Release';
  if (clean.length <= 44) return clean;
  const emDash = clean.indexOf(' — ');
  if (emDash > 0 && emDash <= 44) return clean.slice(0, emDash).trim();
  const phaseMatch = clean.match(/^Phase\s+\d+(?:\.\d+)?/i);
  if (phaseMatch) return phaseMatch[0];
  return truncateMeta(clean, 40);
}

function renderSummaryParagraphs(summary) {
  const clean = String(summary || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= 440) {
    return `<p class="p41-release-lead">${escHtml(clean)}</p>`;
  }
  const sentences = clean.split(/(?<=[.!?])\s+(?=[A-Z0-9])/);
  if (sentences.length <= 1) {
    return `<p class="p41-release-lead">${escHtml(clean)}</p>`;
  }
  const leadParts = [];
  let leadLen = 0;
  let splitIdx = 0;
  for (let i = 0; i < sentences.length; i += 1) {
    leadParts.push(sentences[i]);
    leadLen += sentences[i].length;
    splitIdx = i + 1;
    if (leadLen >= 220 || i >= 1) break;
  }
  const restText = sentences.slice(splitIdx).join(' ').trim();
  if (!restText) {
    return `<p class="p41-release-lead">${escHtml(clean)}</p>`;
  }
  return `<p class="p41-release-lead">${escHtml(leadParts.join(' '))}</p>\n      <p class="p41-release-lead-sub">${escHtml(restText)}</p>`;
}

function estimateReadMinutes(post) {
  const text = [
    post.headline,
    post.summary,
    post.whyItMatters,
    ...post.highlights.map((h) => `${h.title} ${h.body}`),
    ...(Array.isArray(post.disclosures) ? post.disclosures.map((d) => `${d.label} ${d.text}`) : []),
  ].join(' ');
  const words = text.trim().split(/\s+/).length;
  return Math.max(2, Math.ceil(words / 180));
}

function renderBrandSvg() {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" width="28" height="28">
          <defs>
            <linearGradient id="p41-g1" x1="0%" y1="100%" x2="100%" y2="0%"><stop offset="0%" stop-color="#00E5D4"/><stop offset="100%" stop-color="#318CFF"/></linearGradient>
            <linearGradient id="p41-g2" x1="0%" y1="100%" x2="100%" y2="0%"><stop offset="0%" stop-color="#318CFF"/><stop offset="100%" stop-color="#9B5CFF"/></linearGradient>
            <linearGradient id="p41-g3" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#9B5CFF"/><stop offset="100%" stop-color="#C85BFF"/></linearGradient>
            <linearGradient id="p41-g4" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#00E5D4"/><stop offset="100%" stop-color="#00C0B0"/></linearGradient>
          </defs>
          <path d="M 6.5,19.5 L 2.5,12.5 L 6.8,12.5 L 9.3,16.8 Z" fill="url(#p41-g4)"/>
          <path d="M 2.5,11.5 L 6.5,4.5 L 9.3,7.2 L 6.8,11.5 Z" fill="url(#p41-g1)"/>
          <path d="M 7.5,3.5 L 16.5,3.5 L 14.2,7.0 L 9.8,7.0 Z" fill="url(#p41-g2)"/>
          <path d="M 17.5,4.5 L 21.5,11.5 L 17.2,11.5 L 14.7,7.2 Z" fill="url(#p41-g3)"/>
          <path d="M 21.5,12.5 L 17.5,19.5 L 14.7,16.8 L 17.2,12.5 Z" fill="url(#p41-g2)"/>
          <path d="M 16.5,20.5 L 7.5,20.5 L 9.8,17.0 L 14.2,17.0 Z" fill="url(#p41-g1)"/>
          <path d="M 14.2,7.0 L 17.2,11.5 L 14.2,17.0 L 11.2,11.5 Z" fill="rgba(155, 92, 255, 0.15)" stroke="#9B5CFF" stroke-width="0.5"/>
        </svg>`;
}

function renderHeader(isNewsIndex) {
  return `  <a class="p38-skip-link" href="#main-content">Skip to main content</a>

  <header class="p41-site-header">
    <div class="p41-header-inner">
      <a class="p41-brand" href="/">
        ${renderBrandSvg()}
        <span class="p41-brand-text">Agent OS Protocol</span>
      </a>
      <nav class="p41-nav" aria-label="Primary navigation">
        <a href="/features/">Features</a>
        <a href="/catalog/">Catalog</a>
        <a href="/quickstart/">Quickstart</a>
        <a href="https://lobby.agent-os-protocol.com/" target="_blank" rel="noopener noreferrer">Lobby</a>
        <a href="/launch/">Create</a>
        <a href="/agent-os-wallet/">Wallet</a>
        <a href="/services/">Services</a>
        <a href="/marketplace/">Marketplace</a>
        <a href="/resources/">Resources</a>
        <a href="/news/"${isNewsIndex ? ' aria-current="page"' : ''}>News</a>
      </nav>
      <div class="p41-header-actions">
        <a class="p41-github-link" href="https://github.com/ronnikc/agent-os-protocol" target="_blank" rel="noopener noreferrer">GitHub <span class="sr-only">(opens in a new tab)</span></a>
        <a class="p41-download-link" href="/download/">Download</a>
        <button id="p41-site-menu-btn" type="button" class="p41-menu-btn" aria-haspopup="dialog" aria-controls="p41-site-menu-dialog" aria-expanded="false">Site menu</button>
      </div>
    </div>
  </header>

  <dialog id="p41-site-menu-dialog" class="p41-menu-dialog" aria-labelledby="p41-menu-title">
    <div class="p41-menu-dialog-inner">
      <div class="p41-menu-head">
        <h2 id="p41-menu-title">Site menu</h2>
        <button type="button" class="p41-menu-close" data-p41-menu-close>Close</button>
      </div>
      <div>
        <p class="p41-menu-group-label">Primary destinations</p>
        <ul class="p41-menu-list">
          <li><a href="/">Home</a></li>
          <li><a href="/features/">Features</a></li>
          <li><a href="/catalog/">Catalog</a></li>
          <li><a href="/quickstart/">Quickstart</a></li>
          <li><a href="https://lobby.agent-os-protocol.com/" target="_blank" rel="noopener noreferrer">Lobby</a></li>
          <li><a href="/launch/">Create</a></li>
          <li><a href="/agent-os-wallet/">Agent OS Wallet</a></li>
          <li><a href="/services/">Services</a></li>
          <li><a href="/marketplace/">Marketplace</a></li>
          <li><a href="/resources/">Resources</a></li>
          <li><a href="/download/">Download</a></li>
        </ul>
      </div>
      <div>
        <p class="p41-menu-group-label">Trust, Wallet &amp; News</p>
        <ul class="p41-menu-list">
          <li><a href="/trust/">Trust &amp; Evidence</a></li>
          <li><a href="/verify/">Offline Verifier</a></li>
          <li><a href="/wallet/">Wallet Guide</a></li>
          <li><a href="/news/"${isNewsIndex ? ' aria-current="page"' : ''}>Release News</a></li>
          <li><a href="https://lobby.agent-os-protocol.com/panel/" target="_blank" rel="noopener noreferrer">Guest Panel</a></li>
          <li><a href="https://github.com/ronnikc/agent-os-protocol" target="_blank" rel="noopener noreferrer">GitHub</a></li>
        </ul>
      </div>
    </div>
  </dialog>`;
}

function renderFooter() {
  return `  <footer class="p41-site-footer">
    <div class="p41-footer-inner">
      <nav class="p41-footer-nav" aria-label="Project resources">
        <a href="/features/">Features</a>
        <a href="/catalog/">Catalog (315)</a>
        <a href="/quickstart/">Quickstart</a>
        <a href="/download/">Download</a>
        <a href="/launch/">Create Agent</a>
        <a href="/agent-os-wallet/">Agent OS Wallet</a>
        <a href="/wallet/">Wallet Guide</a>
        <a href="/services/">Services</a>
        <a href="/marketplace/">Marketplace</a>
        <a href="/trust/">Trust &amp; Evidence</a>
        <a href="/verify/">Verify Proof</a>
        <a href="/news/">News</a>
        <a href="/news/rss.xml">RSS Feed</a>
        <a href="/resources/">Resources</a>
      </nav>
      <div class="p41-footer-meta">
        <div>
          <p>Agent OS Protocol is open source under the Apache License 2.0. Release announcements document shipped versions separately from engineering plans.</p>
          <p>Copyright © 2026 R Digital. All rights reserved.</p>
        </div>
        <a class="p41-footer-credit" href="https://r-digital.tech/" target="_blank" rel="noopener noreferrer">
          <img src="/images/r-digital-logo.svg" alt="" width="24" height="24">
          <span>Powered by R Digital</span>
        </a>
      </div>
    </div>
  </footer>`;
}

function isMajorRelease(post) {
  return post.category === 'major' || /^\d+\.0\.0$/.test(String(post.version || '').trim());
}

function renderInlineVideoFigure(post, isAboveFold) {
  if (!post.video) return '';
  const lazyAttr = isAboveFold ? '' : '\n            loading="lazy"';
  const preloadVal = isAboveFold ? 'metadata' : 'none';
  return `        <div class="p41-news-major-media">
          <div class="p41-news-video-head">
            <span class="p41-tag mint">${escHtml(post.video.badge || 'Release Video')}</span>
            <span class="p41-tag">${escHtml(post.video.meta || '1080p · Captions')}</span>
          </div>
          <video
            class="p41-release-video-player"
            controls
            playsinline${lazyAttr}
            preload="${preloadVal}"
            width="1920"
            height="1080"
            poster="${escHtml(post.video.poster)}"
            aria-label="${escHtml(post.video.title)}"
          >
            <source src="${escHtml(post.video.src)}" type="video/mp4">
            ${post.video.vtt ? `<track kind="captions" srclang="en" label="English" src="${escHtml(post.video.vtt)}">` : ''}
          </video>
        </div>`;
}

function renderNewsIndex(posts) {
  const featured = posts[0];
  const rest = posts.slice(1);
  const counts = {
    all: posts.length,
    majors: posts.filter((p) => isMajorRelease(p)).length,
    releases: posts.filter((p) => ['major', 'minor', 'patch', 'milestones'].includes(p.category)).length,
    governance: posts.filter((p) => p.category === 'governance').length,
    desktop: posts.filter((p) => p.category === 'desktop').length,
    swarms: posts.filter((p) => p.category === 'swarms').length,
  };

  const encodeTagsAttr = (tags) =>
    escHtml(`|${(Array.isArray(tags) ? tags : []).map((t) => String(t).trim().toLowerCase()).join('|')}|`);

  const renderFilterTagBtn = (t) =>
    `<button type="button" class="p41-tag-btn p41-news-tag-btn" data-news-tag="${escHtml(t)}" aria-pressed="false">${escHtml(t)}</button>`;

  const featuredSearchText = escHtml(
    `${featured.version} ${featured.phase} ${featured.headline} ${featured.summary} ${featured.tags.join(' ')}`.toLowerCase(),
  );
  const featuredIsMajor = isMajorRelease(featured);

  const cardsHtml = rest
    .map((p) => {
      const searchText = escHtml(
        `${p.version} ${p.phase} ${p.headline} ${p.summary} ${p.tags.join(' ')}`.toLowerCase(),
      );
      const major = isMajorRelease(p);
      if (major) {
        const videoMarkup = renderInlineVideoFigure(p, false);
        const majorClasses = p.video
          ? 'p41-card p41-news-card p41-news-card-major p41-news-card-has-video'
          : 'p41-card p41-news-card p41-news-card-major';
        return `        <article class="${majorClasses}" data-category="${escHtml(p.category)}" data-major="true" data-search="${searchText}" data-tags="${encodeTagsAttr(p.tags)}">
          <div class="p41-news-major-layout">
            <div class="p41-news-major-copy">
              <div class="p41-meta-row">
                <span class="p41-tag mint">Major Release · v${escHtml(p.version)}</span>
                <time class="p41-tag" datetime="${escHtml(p.date)}">${escHtml(formatHumanDate(p.date))}</time>
                <span class="p41-tag">${estimateReadMinutes(p)} min read</span>
              </div>
              <h3 class="p38-h2"><a href="/news/${escHtml(p.slug)}.html">${escHtml(p.headline)}</a></h3>
              <p>${escHtml(truncateMeta(p.summary, p.video ? 260 : 340))}</p>
              <div class="p41-meta-row" role="group" aria-label="Filter by v${escHtml(p.version)} tags">
                ${p.tags.slice(0, 5).map(renderFilterTagBtn).join('')}
              </div>
              <div class="p41-news-card-cta">
                <a class="p41-btn-primary" href="/news/${escHtml(p.slug)}.html">Read v${escHtml(p.version)} release notes →</a>
                ${p.version === '7.0.0' || p.version === '8.0.0' ? `<a class="p41-btn-secondary" href="${p.version === '8.0.0' ? '/proof-pack/#v8-examples' : '/proof-pack/'}">Proof Pack</a>` : ''}
              </div>
            </div>
${videoMarkup}
          </div>
        </article>`;
      }
      return `        <article class="p41-card p41-news-card p41-news-card-minor" data-category="${escHtml(p.category)}" data-major="false" data-search="${searchText}" data-tags="${encodeTagsAttr(p.tags)}">
          <div class="p41-meta-row">
            <span class="p41-tag mint">v${escHtml(p.version)}</span>
            <time class="p41-tag" datetime="${escHtml(p.date)}">${escHtml(formatHumanDate(p.date))}</time>
          </div>
          <h3 class="p38-h3"><a href="/news/${escHtml(p.slug)}.html">${escHtml(p.headline)}</a></h3>
          <p>${escHtml(truncateMeta(p.summary, 132))}</p>
          <div class="p41-news-minor-foot">
            <div class="p41-meta-row" role="group" aria-label="Filter by v${escHtml(p.version)} tags">
              ${p.tags.slice(0, 2).map(renderFilterTagBtn).join('')}
            </div>
            <a class="p41-news-minor-link" href="/news/${escHtml(p.slug)}.html">Read notes&nbsp;<span aria-hidden="true">→</span><span class="sr-only"> for v${escHtml(p.version)}</span></a>
          </div>
        </article>`;
    })
    .join('\n');

  const indexDesc = `Release announcements and technical retrospectives for every shipped Agent OS Protocol release from v1.0.0 through v${featured.version}.`;
  const indexTitle = 'News & Releases — Agent OS Protocol';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'self';">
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
  <meta name="twitter:site" content="@VikingTechGuy">
  <meta name="twitter:creator" content="@VikingTechGuy">
  <meta name="twitter:title" content="${escHtml(indexTitle)}">
  <meta name="twitter:description" content="${escHtml(indexDesc)}">
  <meta name="twitter:image" content="${OG_IMAGE_URL}">
  <meta name="twitter:image:alt" content="${escHtml(OG_IMAGE_ALT)}">
  <link rel="icon" href="/favicon.ico" sizes="any">
  <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png">
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
  <link rel="manifest" href="/site.webmanifest">
  <meta name="theme-color" content="#080f1d">
  <script type="application/ld+json">
  ${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: indexTitle,
    url: `${SITE_ORIGIN}/news/`,
    description: indexDesc,
    image: OG_IMAGE_URL,
  })}
  </script>
  <link rel="stylesheet" href="/shared/phase38-design-system.css">
  <link rel="stylesheet" href="/shared/site-shell.css?v=8.0.2">
  <link rel="stylesheet" href="/verify/verifier.css">
</head>
<body>
${renderHeader(true)}

  <main id="main-content" class="p41-page">
    <nav class="p41-breadcrumbs" aria-label="Breadcrumb">
      <a href="/">Home</a>
      <span aria-hidden="true">/</span>
      <span aria-current="page">News &amp; Releases</span>
    </nav>

    <section class="p41-page-hero">
      <div class="p41-meta-row">
        <span class="p41-tag mint">${posts.length} Shipped Releases (v1.0.0 – v${escHtml(featured.version)})</span>
        <span class="p41-tag">Historical Dates &amp; Evidence Preserved</span>
      </div>
      <h1 class="p38-h1">Agent OS Protocol Release News</h1>
      <p>Release announcements and engineering retrospectives covering every shipped version from <strong>v1.0.0</strong> through <strong>v${escHtml(featured.version)}</strong>. Shipped release records stay strictly separate from forward-looking engineering plans.</p>
      <div class="p41-cta-row">
        <a href="/news/${escHtml(featured.slug)}.html" class="p41-btn-primary">Read Latest: v${escHtml(featured.version)} →</a>
        <a href="/news/rss.xml" class="p41-btn-secondary">RSS Feed (XML)</a>
        <a href="/download/" class="p41-btn-secondary">Download v${escHtml(featured.version)} Desktop</a>
        <a href="https://github.com/ronnikc/agent-os-protocol/releases" class="p41-btn-secondary" target="_blank" rel="noopener noreferrer">GitHub Releases</a>
      </div>
    </section>

    <section id="news-featured-card" class="p41-card p41-release-featured${featured.video ? ' p41-news-card-has-video' : ''} p41-section-gap" aria-labelledby="featured-release-title" data-category="${escHtml(featured.category)}" data-major="${featuredIsMajor ? 'true' : 'false'}" data-search="${featuredSearchText}" data-tags="${encodeTagsAttr(featured.tags)}">
      <div class="p41-news-major-layout">
        <div class="p41-news-major-copy">
          <div class="p41-meta-row">
            <span class="p41-tag mint">Latest · ${featuredIsMajor ? 'Major Release · ' : ''}v${escHtml(featured.version)}</span>
            <time class="p41-tag" datetime="${escHtml(featured.date)}">${escHtml(formatHumanDate(featured.date))}</time>
            <span class="p41-tag">${estimateReadMinutes(featured)} min read</span>
          </div>
          <h2 id="featured-release-title" class="p38-h2"><a href="/news/${escHtml(featured.slug)}.html">${escHtml(featured.headline)}</a></h2>
          <p>${escHtml(truncateMeta(featured.summary, featured.video ? 300 : 520))}</p>
          <div class="p41-meta-row" role="group" aria-label="Filter by v${escHtml(featured.version)} tags">
            ${featured.tags.slice(0, 6).map(renderFilterTagBtn).join('')}
          </div>
          <div class="p41-cta-row">
            <a class="p41-btn-primary" href="/news/${escHtml(featured.slug)}.html">Read full v${escHtml(featured.version)} announcement →</a>
            ${featured.version === '8.0.0' ? '<a class="p41-btn-secondary" href="/proof-pack/#v8-examples">Proof Pack v2</a>' : ''}
          </div>
        </div>
${renderInlineVideoFigure(featured, true)}
      </div>
    </section>

    <section aria-labelledby="news-archive-title">
      <h2 id="news-archive-title" class="p38-h2">Release Timeline (v1.0.0 – v${escHtml(featured.version)})</h2>
      <div class="p41-filter-bar">
        <div class="p41-tablist" role="group" aria-label="Filter release categories">
          <button type="button" class="p41-tab p41-news-filter-btn" data-category="all" aria-pressed="true" aria-selected="true">All (${counts.all})</button>
          <button type="button" class="p41-tab p41-news-filter-btn" data-category="major" aria-pressed="false" aria-selected="false">Major Releases (${counts.majors})</button>
          <button type="button" class="p41-tab p41-news-filter-btn" data-category="releases" aria-pressed="false" aria-selected="false">Major &amp; Minor (${counts.releases})</button>
          <button type="button" class="p41-tab p41-news-filter-btn" data-category="governance" aria-pressed="false" aria-selected="false">Governance &amp; Security (${counts.governance})</button>
          <button type="button" class="p41-tab p41-news-filter-btn" data-category="desktop" aria-pressed="false" aria-selected="false">Desktop &amp; Local AI (${counts.desktop})</button>
          <button type="button" class="p41-tab p41-news-filter-btn" data-category="swarms" aria-pressed="false" aria-selected="false">Swarms &amp; Commerce (${counts.swarms})</button>
        </div>
        <div class="p41-field">
          <label for="news-search">Search release notes</label>
          <input type="search" id="news-search" class="p41-input" placeholder="Search by version, feature, or tag...">
        </div>
        <div>
          <button type="button" id="news-clear-btn" class="p41-btn-secondary">Clear</button>
        </div>
      </div>
      <div id="news-active-filters" class="p41-active-filters" hidden role="region" aria-label="Active release tag filters"></div>
      <p id="news-visible-count" class="p38-muted p41-section-gap" role="status" aria-live="polite">Showing ${rest.length} of ${rest.length} archive releases.</p>

      <div class="p41-grid" id="news-grid">
${cardsHtml}
      </div>

      <div id="news-empty-state" class="p41-callout warn p41-hidden" role="status">
        <strong>No matches found.</strong> Clear your filter to browse all ${rest.length} archived release posts.
      </div>
    </section>
  </main>

${renderFooter()}

  <script type="module" src="/shared/site-shell.js"></script>
  <script type="module" src="/news/news-filter.js"></script>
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
  const metaDesc = truncateMeta(post.summary, 156);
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
      ...(post.video
        ? {
            video: {
              '@type': 'VideoObject',
              name: post.video.title,
              description: post.video.caption,
              thumbnailUrl: `${SITE_ORIGIN}${post.video.poster}`,
              contentUrl: `${SITE_ORIGIN}${post.video.src}`,
              uploadDate: isoTimestamp,
              ...(post.video.durationIso ? { duration: post.video.durationIso } : {}),
            },
          }
        : {}),
    },
    null,
    2,
  );

  const highlightsHtml = post.highlights
    .map(
      (h, hIdx) => `          <article class="p41-card p41-release-highlight">
            <span class="p41-release-highlight-num">${String(hIdx + 1).padStart(2, '0')} · Highlight</span>
            <h3 class="p38-h3">${escHtml(h.title)}</h3>
            <p>${escHtml(h.body)}</p>
          </article>`,
    )
    .join('\n');

  const videoSectionHtml = post.video
    ? `
    <section class="p41-card p41-release-video-card p41-section-gap" aria-labelledby="release-video-title">
      <div class="p41-meta-row">
        <span class="p41-tag mint">${escHtml(post.video.badge || '45s Walkthrough')}</span>
        <span class="p41-tag">${escHtml(post.video.meta || '1080p · Captions Included')}</span>
      </div>
      <h2 id="release-video-title" class="p38-h2">${escHtml(post.video.title)}</h2>
      <p class="p38-muted">${escHtml(post.video.caption)}</p>
      <video
        class="p41-release-video-player"
        controls
        playsinline
        preload="metadata"
        width="1920"
        height="1080"
        poster="${escHtml(post.video.poster)}"
        aria-label="${escHtml(post.video.title)}"
      >
        <source src="${escHtml(post.video.src)}" type="video/mp4">
        ${post.video.vtt ? `<track kind="captions" srclang="en" label="English" src="${escHtml(post.video.vtt)}">` : ''}
      </video>
    </section>
`
    : '';

  const disclosuresHtml =
    Array.isArray(post.disclosures) && post.disclosures.length > 0
      ? `
    <section class="p41-card p41-release-disclosures p41-section-gap" aria-labelledby="release-disclosures-title">
      <h2 id="release-disclosures-title" class="p38-h2">Release Scope &amp; Honest Disclosures</h2>
      <ul class="p41-release-disclosure-list">
${post.disclosures.map((d) => `        <li><strong>${escHtml(d.label)}:</strong> ${escHtml(d.text)}</li>`).join('\n')}
      </ul>
    </section>
`
      : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'self';">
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
  <meta name="twitter:site" content="@VikingTechGuy">
  <meta name="twitter:creator" content="@VikingTechGuy">
  <meta name="twitter:title" content="${escHtml(metaTitle)}">
  <meta name="twitter:description" content="${escHtml(metaDesc)}">
  <meta name="twitter:image" content="${OG_IMAGE_URL}">
  <meta name="twitter:image:alt" content="${escHtml(OG_IMAGE_ALT)}">
  <link rel="icon" href="/favicon.ico" sizes="any">
  <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png">
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
  <link rel="manifest" href="/site.webmanifest">
  <meta name="theme-color" content="#080f1d">
  <link rel="stylesheet" href="/shared/phase38-design-system.css">
  <link rel="stylesheet" href="/shared/site-shell.css?v=8.0.2">
  <link rel="stylesheet" href="/verify/verifier.css">
  <script type="application/ld+json">
${jsonLd}
  </script>
</head>
<body>
${renderHeader(false)}

  <main id="main-content" class="p41-page">
    <nav class="p41-breadcrumbs" aria-label="Breadcrumb">
      <a href="/">Home</a>
      <span aria-hidden="true">/</span>
      <a href="/news/">News</a>
      <span aria-hidden="true">/</span>
      <span aria-current="page">v${escHtml(post.version)}</span>
    </nav>

    <article class="p41-release-hero">
      <div class="p41-meta-row">
        <span class="p41-tag mint">v${escHtml(post.version)}</span>
        <span class="p41-tag">${escHtml(shortPhaseBadge(post.phase))}</span>
        <time class="p41-tag" datetime="${escHtml(post.date)}">${escHtml(formatHumanDate(post.date))}</time>
        <span class="p41-tag">${readMins} min read</span>
      </div>
      <h1 class="p38-h1">${escHtml(post.headline)}</h1>
      ${renderSummaryParagraphs(post.summary)}
      <div class="p41-cta-row">
        <a href="/download/" class="p41-btn-primary">${idx === 0 ? `Download v${escHtml(post.version)} Desktop →` : 'Download Latest Desktop →'}</a>
        <a href="https://lobby.agent-os-protocol.com/" class="p41-btn-secondary" target="_blank" rel="noopener noreferrer">Try Hosted Web Lobby</a>
        <a href="${ghReleaseUrl}" class="p41-btn-secondary" target="_blank" rel="noopener noreferrer">GitHub Release</a>
        ${post.version === '8.0.0' ? '<a href="/proof-pack/#v8-examples" class="p41-btn-secondary">Proof Pack v2</a>' : ''}
        ${post.version === '7.0.0' ? '<a href="/proof-pack/" class="p41-btn-secondary">Public Proof Pack</a>' : ''}
      </div>
      <div class="p41-meta-row p41-release-tags" role="group" aria-label="Browse related release notes by tag">
        ${post.tags.map((t) => `<a class="p41-tag-btn p41-news-tag-link" href="/news/?tag=${encodeURIComponent(t)}">${escHtml(t)}</a>`).join('')}
      </div>
    </article>
${videoSectionHtml}
    <section class="p41-card p41-release-why p41-section-gap">
      <h2 class="p38-h2">Why It Matters</h2>
      <p>${escHtml(post.whyItMatters)}</p>
    </section>

    <section class="p41-section-gap">
      <h2 class="p38-h2 p41-release-section-head">What Shipped in v${escHtml(post.version)}</h2>
      <div class="p41-release-highlights">
${highlightsHtml}
      </div>
    </section>
${disclosuresHtml}
    <section class="p41-card p41-section-gap">
      <h2 class="p38-h2">Verify &amp; Explore</h2>
      <p>Every capability in <strong>v${escHtml(post.version)}</strong> is backed by automated deterministic verification gates:</p>
      <pre class="p41-pre"><code>${escHtml(post.verifyCmd)}</code></pre>
      <div class="p41-cta-row">
        <a href="${ghReleaseUrl}" class="p41-btn-primary" target="_blank" rel="noopener noreferrer">View GitHub Release v${escHtml(post.version)}</a>
        <a href="https://github.com/ronnikc/agent-os-protocol/blob/main/CHANGELOG.md" class="p41-btn-secondary" target="_blank" rel="noopener noreferrer">Full Changelog</a>
        <a href="/news/" class="p41-btn-secondary">← All Release News</a>
      </div>
    </section>

    <nav class="p41-cta-row" aria-label="Release navigation">
      ${[
        older ? `<a class="p41-btn-secondary" href="/news/${escHtml(older.slug)}.html">← Previous: v${escHtml(older.version)}</a>` : '',
        newer ? `<a class="p41-btn-secondary" href="/news/${escHtml(newer.slug)}.html">Next: v${escHtml(newer.version)} →</a>` : '',
      ].filter(Boolean).join('\n      ')}
    </nav>
  </main>

${renderFooter()}

  <script type="module" src="/shared/site-shell.js"></script>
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
  const latestDate = posts[0].date;
  const topLevelRoutes = [
    '/',
    '/features/',
    '/catalog/',
    '/agents/',
    '/skills/',
    '/teams/',
    '/quickstart/',
    '/download/',
    '/resources/',
    '/trust/',
    '/proof-pack/',
    '/verify/',
    '/mainnet-proof/',
    '/wallet/',
    '/concordium-agent-wallet/',
    '/agent-os-wallet/',
    '/launch/',
    '/services/',
    '/marketplace/',
    '/try/',
    '/try/mission-control.html',
    '/apps/age-of-jarls/',
    '/demo/persona-concordium/',
    '/llms.txt',
    '/news/',
  ];

  const urls = [
    ...topLevelRoutes.map((route) =>
      route === '/'
        ? `  <url>\n    <loc>${SITE_ORIGIN}/</loc>\n  </url>`
        : `  <url>\n    <loc>${SITE_ORIGIN}${route}</loc>\n    <lastmod>${latestDate}</lastmod>\n  </url>`,
    ),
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
