// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Desktop Release Platform & Architecture Chooser (/download/).
 *
 * Security & Honesty invariants (W64-10):
 *  - Only enables direct download links for verified, published assets with a valid 64-hex SHA-256.
 *  - Withholds broken, stale, or missing assets fail-closed and links to GitHub Releases.
 *  - Never suggests bypassing OS Gatekeeper/SmartScreen warnings.
 *  - Zero innerHTML; all dynamic DOM built via document.createElement + textContent.
 */

import { copyCodeWithFallback } from '../shared/site-shell.js';

const RELEASES_HISTORY_URL = 'https://github.com/ronnikc/agent-os-protocol/releases';
const SHA256_RE = /^[0-9a-f]{64}$/i;

export function evaluateReleaseAsset(asset, expectedVersion) {
  if (!asset || typeof asset !== 'object') {
    return { allowed: false, reason: 'Asset record missing; direct download withheld.' };
  }
  if (asset.status !== 'published') {
    return { allowed: false, reason: `Asset status is "${asset.status || 'unknown'}"; direct download withheld.` };
  }
  if (typeof asset.url !== 'string' || !asset.url.startsWith('https://github.com/ronnikc/agent-os-protocol/releases/download/')) {
    return { allowed: false, reason: 'Asset URL is outside verified GitHub Release downloads; direct download withheld.' };
  }
  if (expectedVersion && !asset.url.includes(`/v${expectedVersion}/`)) {
    return { allowed: false, reason: `Asset version does not match released v${expectedVersion}; stale download withheld.` };
  }
  if (typeof asset.sha256 !== 'string' || !SHA256_RE.test(asset.sha256)) {
    return { allowed: false, reason: 'Missing valid 64-character SHA-256 checksum; direct download withheld.' };
  }
  return { allowed: true, reason: 'Verified release asset with published SHA-256 checksum.' };
}

function renderWithheldCard(doc, assetName, reason) {
  const card = doc.createElement('div');
  card.className = 'p41-card';
  const badge = doc.createElement('span');
  badge.className = 'p41-verdict stale';
  badge.textContent = '⏱ Download withheld (fail-closed)';
  const title = doc.createElement('h4');
  title.className = 'p38-h3';
  title.textContent = assetName || 'Installer unavailable';
  const desc = doc.createElement('p');
  desc.textContent = reason;
  const actions = doc.createElement('div');
  actions.className = 'p41-cta-row';
  const link = doc.createElement('a');
  link.className = 'p41-btn-secondary';
  link.href = RELEASES_HISTORY_URL;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = 'Open GitHub Release History';
  actions.appendChild(link);
  card.append(badge, title, desc, actions);
  return card;
}

function renderAssetCard(doc, asset, version, isPrimary, statusRegion) {
  const verdict = evaluateReleaseAsset(asset, version);
  if (!verdict.allowed) {
    return renderWithheldCard(doc, asset?.filename, verdict.reason);
  }

  const card = doc.createElement('div');
  card.className = 'p41-card';

  const kindTag = doc.createElement('span');
  kindTag.className = 'p41-tag';
  kindTag.textContent = asset.kind;

  const title = doc.createElement('h4');
  title.className = 'p38-h3';
  title.textContent = asset.filename;

  const hashEl = doc.createElement('p');
  hashEl.className = 'p41-hash-code';
  hashEl.textContent = asset.sha256;

  const actions = doc.createElement('div');
  actions.className = 'p41-cta-row';

  const dlLink = doc.createElement('a');
  dlLink.className = isPrimary ? 'p41-btn-primary' : 'p41-btn-secondary';
  dlLink.href = asset.url;
  dlLink.target = '_blank';
  dlLink.rel = 'noopener noreferrer';
  dlLink.textContent = `Download ${asset.filename}`;

  const copyHashBtn = doc.createElement('button');
  copyHashBtn.type = 'button';
  copyHashBtn.className = 'p41-copy-btn';
  copyHashBtn.textContent = 'Copy SHA-256';
  copyHashBtn.addEventListener('click', () => {
    void copyCodeWithFallback(copyHashBtn, hashEl, statusRegion);
  });

  actions.append(dlLink, copyHashBtn);
  card.append(kindTag, title, hashEl, actions);
  return card;
}

export async function initDownloadChooser(doc = globalThis.document) {
  if (!doc) return;
  const tablist = doc.getElementById('p41-platform-tabs');
  const panel = doc.getElementById('p41-platform-panel');
  const statusEl = doc.getElementById('p41-download-status');
  const versionTag = doc.getElementById('p41-dl-version-tag');
  const archTag = doc.getElementById('p41-dl-arch-tag');
  const titleEl = doc.getElementById('p41-dl-title');
  const signingEl = doc.getElementById('p41-dl-signing');
  const assetsEl = doc.getElementById('p41-dl-assets');
  const pkgCmdEl = doc.getElementById('p41-pkg-cmd');
  const verifyCmdEl = doc.getElementById('p41-verify-cmd');
  const copyPkgBtn = doc.getElementById('p41-copy-pkg-btn');
  const copyVerifyBtn = doc.getElementById('p41-copy-verify-btn');
  const copyStatus = doc.getElementById('p41-dl-copy-status');

  if (!tablist || !panel || !assetsEl) return;

  if (copyPkgBtn && pkgCmdEl) {
    copyPkgBtn.addEventListener('click', () => {
      void copyCodeWithFallback(copyPkgBtn, pkgCmdEl, copyStatus);
    });
  }
  if (copyVerifyBtn && verifyCmdEl) {
    copyVerifyBtn.addEventListener('click', () => {
      void copyCodeWithFallback(copyVerifyBtn, verifyCmdEl, copyStatus);
    });
  }

  let manifest = null;
  try {
    const res = await fetch('/download/release-manifest.json', { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`Release manifest HTTP ${res.status}`);
    manifest = await res.json();
  } catch (err) {
    assetsEl.textContent = '';
    assetsEl.appendChild(
      renderWithheldCard(
        doc,
        'Release metadata unavailable',
        `${err?.message || 'Unable to load release manifest.'} Direct downloads are withheld; inspect verified releases on GitHub.`,
      ),
    );
    if (statusEl) statusEl.textContent = 'Direct downloads withheld because release metadata could not be verified.';
    return;
  }

  const platforms = Array.isArray(manifest?.platforms) ? manifest.platforms : [];
  const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));

  function selectPlatform(platformId, moveFocus) {
    const platform = platforms.find((p) => p.id === platformId) || platforms[0];
    if (!platform) return;

    tabs.forEach((tab) => {
      const active = tab.getAttribute('data-platform') === platform.id;
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.setAttribute('tabindex', active ? '0' : '-1');
      if (active) {
        panel.setAttribute('aria-labelledby', tab.id);
        if (moveFocus) tab.focus();
      }
    });

    if (versionTag) {
      versionTag.textContent = `${manifest.tag} (${manifest.publishedAt}) · Verified GitHub Release`;
    }
    if (archTag) {
      archTag.textContent = `${platform.os} · ${platform.arch}`;
    }
    if (titleEl) {
      titleEl.textContent = platform.label;
    }
    if (signingEl) {
      signingEl.textContent = '';
      const strong = doc.createElement('strong');
      strong.textContent = 'Signing & Updater Disclosure: ';
      signingEl.appendChild(strong);
      signingEl.appendChild(doc.createTextNode(`${platform.signingStatus} ${manifest.autoUpdaterDisclosure || ''}`));
    }

    assetsEl.textContent = '';
    const assets = Array.isArray(platform.assets) ? platform.assets : [];
    if (assets.length === 0) {
      assetsEl.appendChild(renderWithheldCard(doc, platform.label, 'No published installers found for this platform.'));
    } else {
      assets.forEach((asset, idx) => {
        assetsEl.appendChild(renderAssetCard(doc, asset, manifest.version, idx === 0, copyStatus));
      });
    }

    if (pkgCmdEl) pkgCmdEl.textContent = platform.packageManagerCmd || '';
    if (verifyCmdEl) verifyCmdEl.textContent = platform.verifyCmd || '';
    if (statusEl) {
      statusEl.textContent = `Showing ${platform.label} installers for ${manifest.tag} (${assets.length} published package${assets.length === 1 ? '' : 's'}).`;
    }
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => {
      selectPlatform(tab.getAttribute('data-platform'), false);
    });
    tab.addEventListener('keydown', (ev) => {
      let next = -1;
      if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') next = (index + 1) % tabs.length;
      else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') next = (index - 1 + tabs.length) % tabs.length;
      else if (ev.key === 'Home') next = 0;
      else if (ev.key === 'End') next = tabs.length - 1;
      if (next >= 0) {
        ev.preventDefault();
        selectPlatform(tabs[next].getAttribute('data-platform'), true);
      }
    });
  });

  // Auto-select matching OS on load without hiding any other option
  const ua = (globalThis.navigator?.userAgent || '').toLowerCase();
  let defaultId = 'windows-x64';
  if (ua.includes('mac')) defaultId = 'macos-arm64';
  else if (ua.includes('linux')) defaultId = 'linux-x64';
  selectPlatform(defaultId, false);
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      void initDownloadChooser(document);
    });
  } else {
    void initDownloadChooser(document);
  }
}
