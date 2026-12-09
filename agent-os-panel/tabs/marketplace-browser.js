/**
 * Signed Marketplace Browser (`agent-os-panel/tabs/marketplace-browser.js` — Phase 15 / AO-15B).
 *
 * Lets Desktop & Local Panel users browse cryptographically signed Skill Packs,
 * Agent Templates, Verifier Packs, and `.agent-os-setup.json` Blueprints, inspect
 * publisher DID, static safety score & requested permissions, and install only after
 * offline signature + SHA-256 verification and explicit human confirmation.
 */

import { escapeHtml, fetchJson, postJson, showModal, closeModal } from '../app.js';

async function openMarketplaceModal() {
  const data = await fetchJson('/api/marketplace/catalog').catch(() => ({ ok: true, listings: [] }));
  const listings = data?.listings || [];

  const cardsHtml = listings.length
    ? listings.map((item) => {
        const m = item.manifest;
        const priceBadge = m.x402Price
          ? `<span class="badge badge-info">${escapeHtml(m.x402Price.amount)} ${escapeHtml(m.x402Price.asset)} (x402)</span>`
          : '<span class="badge badge-success">Free / Open</span>';
        return `
          <div class="skill-subcard" style="margin-bottom:8px;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
              <strong>${escapeHtml(m.title)}</strong>
              <div style="display:flex;gap:4px;">
                <span class="badge badge-info">${escapeHtml(m.kind)}</span>
                <span class="badge badge-success">Safety ${Number(m.safetyScore || 0)}/100</span>
                ${priceBadge}
              </div>
            </div>
            <div style="font-size:11px;color:var(--text-muted);margin:4px 0;">
              Publisher: <code>${escapeHtml(m.publisherDid)}</code> · v${escapeHtml(m.version)}
            </div>
            <p style="font-size:12px;margin:4px 0;">${escapeHtml(m.description)}</p>
          </div>
        `;
      }).join('')
    : '<div style="font-size:12px;color:var(--text-muted);padding:12px 0;">No external registry feed configured yet. Paste a signed <code>agent-os-package/v1</code> manifest + artifact below to verify offline and install.</div>';

  showModal(`
    <h2 style="margin-top:0;">Signed Marketplace (Skills, Agents, Verifiers &amp; Blueprints)</h2>
    <p style="font-size:12px;color:var(--text-muted);margin:0 0 10px 0;">
      Publishing requires a verified Concordium <code>did:ccd:</code> identity. Every downloaded package is re-verified locally offline against its publisher signature, SHA-256 digest, signed revocation list, and static safety lint before installation.
    </p>
    <div style="display:flex;gap:8px;margin-bottom:8px;">
      <input type="text" class="form-input" id="mkt-live-search-input" placeholder="Search hosted signed marketplace (skills, agents, verifiers, blueprints)..." style="flex:1;" />
      <button type="button" class="btn btn-secondary btn-sm" id="mkt-live-search-btn">Search Registry</button>
    </div>
    <div id="mkt-live-results" style="max-height:200px;overflow-y:auto;margin-bottom:10px;">${cardsHtml}</div>
    <div class="skill-subcard">
      <strong style="font-size:12px;">Verify &amp; Install Signed Package (<code>agent-os-package/v1</code>)</strong>
      <label class="form-label" style="margin-top:6px;">Signed Manifest JSON
        <textarea class="form-input" id="mkt-manifest-json" rows="3" placeholder='{"schema":"agent-os-package/v1",...}'></textarea>
      </label>
      <label class="form-label" style="margin-top:6px;">Artifact Content (SKILL.md / verifier.json / .agent-os-setup.json)
        <textarea class="form-input" id="mkt-artifact-text" rows="3" placeholder="Paste package content..."></textarea>
      </label>
      <label style="display:flex;align-items:center;gap:6px;font-size:11px;margin:8px 0;">
        <input type="checkbox" id="mkt-human-confirm" />
        I reviewed the publisher DID, safety score, and requested permissions and approve installation.
      </label>
      <div style="display:flex;gap:8px;">
        <button type="button" class="btn btn-secondary btn-sm" id="mkt-btn-verify">Verify Offline</button>
        <button type="button" class="btn btn-primary btn-sm" id="mkt-btn-install">Install Verified Package</button>
      </div>
      <div id="mkt-status" style="margin-top:8px;font-size:12px;color:var(--color-cyan);"></div>
    </div>
    <div style="display:flex;justify-content:flex-end;margin-top:10px;">
      <button type="button" class="btn btn-secondary" id="mkt-close-btn">Close</button>
    </div>
  `, { wide: true, keyboardDialog: true });

  document.getElementById('mkt-close-btn')?.addEventListener('click', closeModal);
  const statusEl = document.getElementById('mkt-status');
  const resultsEl = document.getElementById('mkt-live-results');

  const runLiveSearch = async () => {
    const q = document.getElementById('mkt-live-search-input')?.value?.trim() || '';
    if (statusEl) statusEl.textContent = 'Searching live signed marketplace registry…';
    try {
      const qs = q ? `?q=${encodeURIComponent(q)}` : '';
      const res = await fetchJson(`/api/marketplace/live-search${qs}`);
      const pkgs = res?.packages || [];
      if (resultsEl) {
        resultsEl.innerHTML = pkgs.length
          ? pkgs.map((pkg) => {
              const m = pkg.manifest || {};
              const trust = Number(pkg.reputation?.trustScore ?? 0);
              return `
                <div class="skill-subcard" style="margin-bottom:8px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                    <strong>${escapeHtml(m.title || pkg.slug)}</strong>
                    <div style="display:flex;gap:4px;align-items:center;">
                      <span class="badge badge-info">${escapeHtml(m.kind || 'skill')}</span>
                      <span class="badge badge-success">Trust ${trust}/100</span>
                      <span class="badge badge-success">Safety ${Number(pkg.safetyScore ?? m.safetyScore ?? 0)}/100</span>
                      <button type="button" class="btn btn-primary btn-sm mkt-1click-install" data-slug="${escapeHtml(pkg.slug)}">Verify &amp; Install</button>
                    </div>
                  </div>
                  <div style="font-size:11px;color:var(--text-muted);margin:4px 0;">
                    Publisher: <code>${escapeHtml(pkg.publisherDid || m.publisherDid || '')}</code> · v${escapeHtml(m.version || '1.0.0')}
                  </div>
                  <p style="font-size:12px;margin:4px 0;">${escapeHtml(m.description || '')}</p>
                </div>
              `;
            }).join('')
          : '<div style="font-size:12px;color:var(--text-muted);padding:8px 0;">No matching packages found in live registry.</div>';
        resultsEl.querySelectorAll('.mkt-1click-install').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const slug = btn.getAttribute('data-slug') || '';
            const humanConfirmed = Boolean(document.getElementById('mkt-human-confirm')?.checked);
            const installRes = await postJson('/api/marketplace/install-from-registry', { slug, humanConfirmed });
            if (statusEl) {
              statusEl.textContent = installRes?.ok
                ? `✓ Offline-verified & installed ${slug}.`
                : `✗ Install blocked (${installRes?.code || 'ERROR'}): ${installRes?.error || (installRes?.errors || []).join('; ')}`;
            }
          });
        });
      }
      if (statusEl) statusEl.textContent = `Loaded ${pkgs.length} signed package(s) from live registry.`;
    } catch (err) {
      if (statusEl) statusEl.textContent = `Registry search error: ${err.message}`;
    }
  };
  document.getElementById('mkt-live-search-btn')?.addEventListener('click', () => { void runLiveSearch(); });

  const readInputs = () => {
    const manifest = JSON.parse(document.getElementById('mkt-manifest-json')?.value || '{}');
    const artifactContent = document.getElementById('mkt-artifact-text')?.value || '';
    const humanConfirmed = Boolean(document.getElementById('mkt-human-confirm')?.checked);
    return { manifest, artifactContent, humanConfirmed };
  };

  document.getElementById('mkt-btn-verify')?.addEventListener('click', async () => {
    try {
      const { manifest, artifactContent } = readInputs();
      const res = await postJson('/api/marketplace/verify', { manifest, artifactContent });
      if (statusEl) {
        statusEl.textContent = res?.valid
          ? `✓ Verified! Publisher ${manifest.publisherDid} · Safety ${res.safetyReport?.safetyScore}/100`
          : `✗ Blocked (${res?.code}): ${(res?.errors || []).join('; ')}`;
      }
    } catch (err) {
      if (statusEl) statusEl.textContent = `Invalid JSON: ${err.message}`;
    }
  });

  document.getElementById('mkt-btn-install')?.addEventListener('click', async () => {
    try {
      const payload = readInputs();
      const res = await postJson('/api/marketplace/install', payload);
      if (statusEl) {
        statusEl.textContent = res?.ok
          ? `✓ Installed ${payload.manifest.packageId}@${payload.manifest.version} safely.`
          : `✗ Install blocked (${res?.code}): ${res?.error || (res?.errors || []).join('; ')}`;
      }
    } catch (err) {
      if (statusEl) statusEl.textContent = `Install error: ${err.message}`;
    }
  });
}

document.getElementById('btn-open-marketplace')?.addEventListener('click', () => {
  void openMarketplaceModal();
});
