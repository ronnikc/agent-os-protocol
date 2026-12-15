/**
 * Signed Marketplace Browser (`agent-os-panel/tabs/marketplace-browser.js` — Phase 15 / AO-15B).
 *
 * Lets Desktop & Local Panel users browse cryptographically signed Skill Packs,
 * Agent Templates, Verifier Packs, and `.agent-os-setup.json` Blueprints, inspect
 * publisher DID, static safety score & requested permissions, and install only after
 * offline signature + SHA-256 verification and explicit human confirmation.
 */

import { escapeHtml, fetchJson, postJson, showModal, closeModal } from '../app.js';

const BUILTIN_FEATURED_PACKAGES = [
  {
    manifest: {
      title: 'Research & Writing Starter Pack',
      kind: 'skill-pack',
      version: '4.6.0',
      safetyScore: 100,
      publisherDid: 'did:ccd:mainnet:agent-os-official',
      description: 'Structured web research, plain-language briefs, documentation sync, and citation-verified summaries for Boss & Research agents.',
    },
  },
  {
    manifest: {
      title: 'Concordium x402 Commerce & Buyer Proof Pack',
      kind: 'skill-pack',
      version: '4.6.0',
      safetyScore: 100,
      publisherDid: 'did:ccd:mainnet:agent-os-official',
      description: 'Receipt-gated x402 CCD/PLT payments, EU Reg 2024/886 Payee VoP, Solana fizzl-limits v2 Merkle caps, and WalletConnect CAIP-397.',
    },
  },
  {
    manifest: {
      title: 'PQC CBOM & Autonomous SOC Blue-Team Pack',
      kind: 'skill-pack',
      version: '4.6.0',
      safetyScore: 100,
      publisherDid: 'did:ccd:mainnet:agent-os-official',
      description: 'Offline CycloneDX 1.6 CBOM quantum-risk scanning, MSV-gated SOC triage, IOC defanging, and Sigma/Elastic Detection-as-Code.',
    },
  },
  {
    manifest: {
      title: 'Full-Stack TDD & Security Verification Pack',
      kind: 'skill-pack',
      version: '4.6.0',
      safetyScore: 100,
      publisherDid: 'did:ccd:mainnet:agent-os-official',
      description: 'Systematic debugging, TDD verification, WCAG 2.1 AA accessibility checks, and verifiable DecisionReceipt approval gates.',
    },
  },
];

async function openMarketplaceModal() {
  const isHosted = typeof window !== 'undefined' && Boolean(window.AGENT_OS_HOSTED);
  const catalogUrl = isHosted ? '/api/v1/marketplace/packages' : '/api/marketplace/catalog';
  const data = await fetchJson(catalogUrl).catch(() => ({ ok: true, listings: [], packages: [] }));
  const remoteItems = data?.listings || data?.packages || [];
  const listings = remoteItems.length > 0 ? remoteItems : BUILTIN_FEATURED_PACKAGES;

  const renderPackageCards = (items) => items.map((item) => {
    const m = item.manifest || item;
    const priceBadge = m.x402Price
      ? `<span class="badge badge-info">${escapeHtml(m.x402Price.amount)} ${escapeHtml(m.x402Price.asset)} (x402)</span>`
      : '<span class="badge badge-success">Free / Open</span>';
    return `
      <div class="skill-subcard" style="margin-bottom:8px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <strong>${escapeHtml(m.title || item.slug || 'Signed Package')}</strong>
          <div style="display:flex;gap:4px;">
            <span class="badge badge-info">${escapeHtml(m.kind || 'skill-pack')}</span>
            <span class="badge badge-success">Safety ${Number(m.safetyScore ?? 100)}/100</span>
            ${priceBadge}
          </div>
        </div>
        <div style="font-size:11px;color:var(--text-muted);margin:4px 0;">
          Publisher: <code>${escapeHtml(m.publisherDid || item.publisherDid || 'did:ccd:mainnet:agent-os-official')}</code> · v${escapeHtml(m.version || '4.6.0')}
        </div>
        <p style="font-size:12px;margin:4px 0;">${escapeHtml(m.description || '')}</p>
      </div>
    `;
  }).join('');

  const cardsHtml = renderPackageCards(listings);

  showModal(`
    <h2 style="margin-top:0;">Agent OS Marketplace — Hire Agents &amp; Signed Packages</h2>
    <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 14px;margin-bottom:12px;border-radius:10px;background:rgba(0,229,212,0.08);border:1px solid rgba(0,229,212,0.35);">
      <div style="font-size:12px;line-height:1.5;">
        <strong style="color:var(--text-primary);">Looking for the Live Agent Hire &amp; CCD Task Marketplace?</strong><br/>
        <span style="color:var(--text-muted);">Browse Concordium-verified specialist agents for hire, request versioned CCD quotes, or post tasks.</span>
      </div>
      <a href="https://lobby.agent-os-protocol.com/#marketplace" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm" style="text-decoration:none;white-space:nowrap;">Open Live Agent Marketplace ↗</a>
    </div>
    <p style="font-size:12px;color:var(--text-muted);margin:0 0 10px 0;">
      <strong>Signed Package Registry (Skills, Agents, Verifiers &amp; Blueprints):</strong> Publishing requires a verified Concordium <code>did:ccd:</code> identity. Every package is verified offline against its signature, SHA-256 digest, revocation list, and static safety lint.
    </p>
    <div style="display:flex;gap:8px;margin-bottom:8px;">
      <input type="text" class="form-input" id="mkt-live-search-input" placeholder="Search signed marketplace packages (skills, agents, verifiers, blueprints)..." style="flex:1;" />
      <button type="button" class="btn btn-secondary btn-sm" id="mkt-live-search-btn">Search Registry</button>
    </div>
    <div id="mkt-live-results" style="max-height:240px;overflow-y:auto;margin-bottom:10px;">${cardsHtml}</div>
    <details class="skill-subcard">
      <summary style="cursor:pointer;font-size:12px;font-weight:600;">Advanced: Verify &amp; Install Raw Signed Package (<code>agent-os-package/v1</code>)</summary>
      <label class="form-label" style="margin-top:8px;">Signed Manifest JSON
        <textarea class="form-input" id="mkt-manifest-json" rows="3" placeholder='{"schema":"agent-os-package/v1",...}'></textarea>
      </label>
      <label class="form-label" style="margin-top:6px;">Artifact Content (SKILL.md / verifier.json / .agent-os-setup.json)
        <textarea class="form-input" id="mkt-artifact-text" rows="3" placeholder="Paste package content..."></textarea>
      </label>
      <label style="display:flex;align-items:center;gap:8px;font-size:12px;text-transform:none;letter-spacing:0;margin:8px 0;cursor:pointer;">
        <input type="checkbox" id="mkt-human-confirm" style="width:15px;height:15px;min-width:15px;flex-shrink:0;margin:0;padding:0;" />
        <span>I reviewed the publisher DID, safety score, and requested permissions and approve installation.</span>
      </label>
      <div style="display:flex;gap:8px;">
        <button type="button" class="btn btn-secondary btn-sm" id="mkt-btn-verify">Verify Offline</button>
        <button type="button" class="btn btn-primary btn-sm" id="mkt-btn-install">Install Verified Package</button>
      </div>
      <div id="mkt-status" style="margin-top:8px;font-size:12px;color:var(--color-cyan);"></div>
    </details>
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
      const searchUrl = isHosted ? `/api/v1/marketplace/packages${qs}` : `/api/marketplace/live-search${qs}`;
      const res = await fetchJson(searchUrl);
      const pkgs = res?.packages || res?.listings || [];
      if (resultsEl) {
        if (pkgs.length > 0) {
          resultsEl.innerHTML = pkgs.map((pkg) => {
            const m = pkg.manifest || pkg;
            const trust = Number(pkg.reputation?.trustScore ?? 100);
            return `
              <div class="skill-subcard" style="margin-bottom:8px;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                  <strong>${escapeHtml(m.title || pkg.slug)}</strong>
                  <div style="display:flex;gap:4px;align-items:center;">
                    <span class="badge badge-info">${escapeHtml(m.kind || 'skill')}</span>
                    <span class="badge badge-success">Trust ${trust}/100</span>
                    <span class="badge badge-success">Safety ${Number(pkg.safetyScore ?? m.safetyScore ?? 100)}/100</span>
                    ${!isHosted ? `<button type="button" class="btn btn-primary btn-sm mkt-1click-install" data-slug="${escapeHtml(pkg.slug)}">Verify &amp; Install</button>` : ''}
                  </div>
                </div>
                <div style="font-size:11px;color:var(--text-muted);margin:4px 0;">
                  Publisher: <code>${escapeHtml(pkg.publisherDid || m.publisherDid || '')}</code> · v${escapeHtml(m.version || '1.0.0')}
                </div>
                <p style="font-size:12px;margin:4px 0;">${escapeHtml(m.description || '')}</p>
              </div>
            `;
          }).join('');
        } else {
          const filteredBuiltins = q
            ? BUILTIN_FEATURED_PACKAGES.filter((p) => `${p.manifest.title} ${p.manifest.description}`.toLowerCase().includes(q.toLowerCase()))
            : BUILTIN_FEATURED_PACKAGES;
          resultsEl.innerHTML = filteredBuiltins.length
            ? renderPackageCards(filteredBuiltins)
            : '<div style="font-size:12px;color:var(--text-muted);padding:8px 0;">No matching packages found.</div>';
        }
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
      if (statusEl) statusEl.textContent = `Loaded ${pkgs.length || BUILTIN_FEATURED_PACKAGES.length} signed package(s).`;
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
