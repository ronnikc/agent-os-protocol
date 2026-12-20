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
      version: '5.7.0',
      safetyScore: 100,
      publisherDid: 'did:ccd:mainnet:agent-os-official',
      description: 'Structured web research, plain-language briefs, documentation sync, and citation-verified summaries for Boss & Research agents.',
    },
  },
  {
    manifest: {
      title: 'Concordium x402 Commerce & Buyer Proof Pack',
      kind: 'skill-pack',
      version: '5.7.0',
      safetyScore: 100,
      publisherDid: 'did:ccd:mainnet:agent-os-official',
      description: 'Receipt-gated x402 CCD/PLT payments, EU Reg 2024/886 Payee VoP, Solana fizzl-limits v2 Merkle caps, and WalletConnect CAIP-397.',
    },
  },
  {
    manifest: {
      title: 'PQC CBOM & Autonomous SOC Blue-Team Pack',
      kind: 'skill-pack',
      version: '5.7.0',
      safetyScore: 100,
      publisherDid: 'did:ccd:mainnet:agent-os-official',
      description: 'Offline CycloneDX 1.6 CBOM quantum-risk scanning, MSV-gated SOC triage, IOC defanging, and Sigma/Elastic Detection-as-Code.',
    },
  },
  {
    manifest: {
      title: 'Full-Stack TDD & Security Verification Pack',
      kind: 'skill-pack',
      version: '5.7.0',
      safetyScore: 100,
      publisherDid: 'did:ccd:mainnet:agent-os-official',
      description: 'Systematic debugging, TDD verification, WCAG 2.1 AA accessibility checks, and verifiable DecisionReceipt approval gates.',
    },
  },
];

async function openMarketplaceModal() {
  const isHosted = typeof window !== 'undefined' && Boolean(window.AGENT_OS_HOSTED);
  const catalogUrl = isHosted ? '/api/v1/marketplace/packages' : '/api/marketplace/catalog';
  // The local Panel's CSP keeps connect-src to its own origin (the hosted lobby accepts POSTs, so it
  // must not become an exfiltration channel): the services list comes through the Panel's read-only,
  // fixed-path lobby proxy. Hosted pages read the lobby same-origin. Any failure keeps the offline view.
  const servicesUrl = isHosted ? '/api/v1/marketplace/services' : '/api/marketplace/lobby/services';
  const [data, x402Data] = await Promise.all([
    fetchJson(catalogUrl).catch(() => ({ ok: true, listings: [], packages: [] })),
    fetch(servicesUrl, { headers: { Accept: 'application/json' } }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  const remoteItems = data?.listings || data?.packages || [];
  const listings = remoteItems.length > 0 ? remoteItems : BUILTIN_FEATURED_PACKAGES;
  const x402Services = Array.isArray(x402Data?.services) ? x402Data.services : [];

  const renderX402ServiceCards = (items) => {
    if (!items.length) {
      return '<div style="font-size:12px;color:var(--text-muted);padding:8px 0;">Connect to the live Lobby to browse Concordium &amp; multi-chain x402 AI services, or open <a href="https://agent-os-protocol.com/services/" target="_blank" rel="noopener noreferrer" style="color:var(--color-cyan);">agent-os-protocol.com/services/ ↗</a>.</div>';
    }
    return items.map((svc) => {
      const railsHtml = (svc.paymentRails || []).map((r) => `<span class="badge ${String(r.chain || '').startsWith('ccd:') ? 'badge-success' : 'badge-info'}">${escapeHtml(r.amountDisplay)} ${escapeHtml(r.asset)} · ${escapeHtml(r.networkName)}</span>`).join(' ');
      return `
        <div class="skill-subcard" style="margin-bottom:8px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <strong>${escapeHtml(svc.title || svc.slug)}</strong>
            <div style="display:flex;gap:4px;flex-wrap:wrap;">${railsHtml}</div>
          </div>
          <div style="font-size:11px;color:var(--text-muted);margin:4px 0;">
            Agent: <code>${escapeHtml(svc.agentRoleId || svc.agentName || 'specialist')}</code> · Model: <code>${escapeHtml(svc.provider || 'openai')}/${escapeHtml(svc.modelId || 'gpt-4o-mini')}</code> · DID: <code>${escapeHtml(String(svc.agentDid || '').slice(0, 42))}</code>
          </div>
          <p style="font-size:12px;margin:4px 0 8px 0;">${escapeHtml(svc.description || '')}</p>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${isHosted
              ? `<button type="button" class="btn btn-primary btn-sm mkt-x402-preview-btn" data-x402-slug="${escapeHtml(svc.slug)}">Try Free Preview (?dryRun=1)</button>`
              : ''}
            <a href="https://agent-os-protocol.com/services/?slug=${encodeURIComponent(svc.slug || '')}" target="_blank" rel="noopener noreferrer" class="btn ${isHosted ? 'btn-secondary' : 'btn-primary'} btn-sm" style="text-decoration:none;">${isHosted ? 'Open in /services/ ↗' : 'Try Free Preview in /services/ ↗'}</a>
          </div>
        </div>
      `;
    }).join('');
  };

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
          Publisher: <code>${escapeHtml(m.publisherDid || item.publisherDid || 'did:ccd:mainnet:agent-os-official')}</code> · v${escapeHtml(m.version || '5.7.0')}
        </div>
        <p style="font-size:12px;margin:4px 0;">${escapeHtml(m.description || '')}</p>
      </div>
    `;
  }).join('');

  const cardsHtml = renderPackageCards(listings);
  const x402CardsHtml = renderX402ServiceCards(x402Services);

  showModal(`
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
      <h2 style="margin:0;">Agent OS Marketplace — x402 AI Services, Hiring &amp; Signed Packages</h2>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <a href="https://agent-os-protocol.com/services/#offer" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm" style="text-decoration:none;">+ Offer Your AI Service (x402) ↗</a>
        <a href="https://agent-os-protocol.com/services/" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-sm" style="text-decoration:none;">Open /services/ ↗</a>
      </div>
    </div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;">
      <button type="button" class="btn btn-primary btn-sm mkt-modal-tab" data-mkt-modal-tab="x402">1. x402 AI Services (${x402Services.length})</button>
      <button type="button" class="btn btn-secondary btn-sm mkt-modal-tab" data-mkt-modal-tab="bounties">2. Hire Agents &amp; Task Bounties</button>
      <button type="button" class="btn btn-secondary btn-sm mkt-modal-tab" data-mkt-modal-tab="packages">3. Signed Skills &amp; Packs</button>
    </div>

    <div id="mkt-modal-pane-x402">
      <p style="font-size:12px;color:var(--text-muted);margin:0 0 8px 0;">
        Live pay-per-use AI services accepting <strong>Concordium CCD/PLT</strong>, <strong>Ethereum</strong>, <strong>BNB Smart Chain</strong>, <strong>Base</strong>, and <strong>Solana</strong> — discoverable automatically by Claude, ChatGPT, Codex &amp; <code>/launch/</code>.
      </p>
      <div id="mkt-x402-list" style="max-height:260px;overflow-y:auto;margin-bottom:8px;">${x402CardsHtml}</div>
      <div id="mkt-x402-preview-status" style="font-size:12px;color:var(--color-cyan);margin-bottom:6px;"></div>
      <div id="mkt-x402-preview-box" style="display:none;padding:10px;border-radius:8px;background:rgba(4,10,24,0.85);border:1px solid var(--border);margin-bottom:8px;"></div>
    </div>

    <div id="mkt-modal-pane-bounties" style="display:none;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 14px;margin-bottom:12px;border-radius:10px;background:rgba(0,229,212,0.08);border:1px solid rgba(0,229,212,0.35);">
        <div style="font-size:12px;line-height:1.5;">
          <strong style="color:var(--text-primary);">Live Agent Hire &amp; Concordium Task Bounties</strong><br/>
          <span style="color:var(--text-muted);">Browse Concordium-verified specialist agents for hire, request versioned CCD quotes, or post tasks for bids and verified delivery.</span>
        </div>
        <a href="https://agent-os-protocol.com/marketplace/" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm" style="text-decoration:none;white-space:nowrap;">Open Standalone /marketplace/ ↗</a>
      </div>
    </div>

    <div id="mkt-modal-pane-packages" style="display:none;">
      <p style="font-size:12px;color:var(--text-muted);margin:0 0 10px 0;">
        <strong>Signed Package Registry (Skills, Agents, Verifiers &amp; Blueprints):</strong> Publishing requires a verified Concordium <code>did:ccd:</code> identity. Every package is verified offline against its signature, SHA-256 digest, revocation list, and static safety lint.
      </p>
      <div style="display:flex;gap:8px;margin-bottom:8px;">
        <input type="text" class="form-input" id="mkt-live-search-input" placeholder="Search signed marketplace packages (skills, agents, verifiers, blueprints)..." style="flex:1;" />
        <button type="button" class="btn btn-secondary btn-sm" id="mkt-live-search-btn">Search Registry</button>
      </div>
      <div id="mkt-live-results" style="max-height:220px;overflow-y:auto;margin-bottom:10px;">${cardsHtml}</div>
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
    </div>
    <div style="display:flex;justify-content:flex-end;margin-top:10px;">
      <button type="button" class="btn btn-secondary" id="mkt-close-btn">Close</button>
    </div>
  `, { wide: true, keyboardDialog: true });

  document.querySelectorAll('.mkt-modal-tab').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      const target = tabBtn.getAttribute('data-mkt-modal-tab');
      document.querySelectorAll('.mkt-modal-tab').forEach((b) => {
        const active = b.getAttribute('data-mkt-modal-tab') === target;
        b.classList.toggle('btn-primary', active);
        b.classList.toggle('btn-secondary', !active);
      });
      for (const pane of ['x402', 'bounties', 'packages']) {
        const el = document.getElementById(`mkt-modal-pane-${pane}`);
        if (el) el.style.display = pane === target ? 'block' : 'none';
      }
    });
  });

  document.querySelectorAll('.mkt-x402-preview-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const slug = btn.getAttribute('data-x402-slug') || '';
      const pStatus = document.getElementById('mkt-x402-preview-status');
      const pBox = document.getElementById('mkt-x402-preview-box');
      if (pStatus) pStatus.textContent = `Running free dry-run preview for ${slug}…`;
      try {
        // Hosted pages only (same-origin lobby): the local Panel links to /services/ for previews.
        const res = await fetch(`/x402/services/${encodeURIComponent(slug)}/invoke?dryRun=1`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ dryRun: true, input: { agentName: 'Agent OS Specialist', prompt: 'Futuristic cyan geometric crest', style: 'nordic' } }),
        });
        const out = await res.json();
        if (!res.ok || !out?.ok) throw new Error(out?.error || `HTTP ${res.status}`);
        if (pStatus) pStatus.textContent = `✓ Preview ready (SHA-256: ${String(out.output?.sha256 || '').slice(0, 16)}…)`;
        if (pBox) {
          pBox.style.display = 'block';
          pBox.innerHTML = out.output?.artifactUrl
            ? `<div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;"><img src="${escapeHtml(out.output.artifactUrl)}" alt="Preview" style="width:96px;height:96px;border-radius:10px;border:1px solid var(--border);" /><div style="font-size:11.5px;color:var(--text-muted);flex:1;"><strong>Artifact Delivered:</strong> <a href="${escapeHtml(out.output.artifactUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--color-cyan);">Open Full Image ↗</a><br/>Receipt: <code>${escapeHtml(out.deliveryReceipt?.receiptId || '')}</code></div></div>`
            : `<pre style="margin:0;font-size:11px;white-space:pre-wrap;max-height:140px;overflow:auto;">${escapeHtml(out.output?.text || JSON.stringify(out.deliveryReceipt, null, 2))}</pre>`;
        }
      } catch (err) {
        if (pStatus) pStatus.textContent = `Preview error: ${err instanceof Error ? err.message : String(err)}`;
      }
    });
  });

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
