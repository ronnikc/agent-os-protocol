// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Living Memory & Graph Inspector (Phase 6 Sprint 6.1.0).
 * Pure browser ES module rendered inside the Memory tab's `inspector` sub-tab.
 */

import { fetchJson, postJson, escapeHtml } from '../app.js';

export async function renderLivingMemoryInspector(pane) {
  if (!pane) return;
  pane.style.overflow = 'auto';
  pane.innerHTML = `
    <div id="memory-inspector-root" style="padding:12px;display:flex;flex-direction:column;gap:14px;">
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;">
        <div>
          <strong style="font-size:14px;">Living Memory &amp; Knowledge Graph Inspector</strong>
          <div id="mem-v3-stats" style="font-size:12px;color:var(--text-muted);margin-top:2px;">Loading stats…</div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <input id="mem-v3-query" type="search" placeholder="Search memories, facts, episodes…"
                 style="min-width:220px;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--bg-surface);color:var(--text);" />
          <input id="mem-v3-files" type="text" placeholder="Touched files (comma-sep)"
                 style="min-width:180px;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--bg-surface);color:var(--text);" />
          <button id="mem-v3-search-btn" class="btn btn-sm btn-primary">Hybrid Recall</button>
        </div>
      </div>

      <form id="mem-v3-add-form" style="display:flex;flex-wrap:wrap;gap:6px;padding:10px;border:1px solid var(--border);border-radius:8px;background:var(--bg-surface);">
        <input id="mem-v3-add-title" type="text" placeholder="New memory title…" required
               style="flex:1;min-width:160px;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);" />
        <input id="mem-v3-add-scope" type="text" placeholder="Scope path (optional)"
               style="width:180px;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);" />
        <input id="mem-v3-add-content" type="text" placeholder="Rule, decision, or gotcha (secrets auto-redacted)…" required
               style="flex:2;min-width:220px;padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);" />
        <label style="display:flex;align-items:center;gap:4px;font-size:12px;">
          <input id="mem-v3-add-pin" type="checkbox" /> Pin
        </label>
        <button type="submit" class="btn btn-sm btn-secondary">+ Save Memory</button>
      </form>

      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px;">
        <section style="border:1px solid var(--border);border-radius:8px;padding:10px;">
          <div style="font-weight:600;font-size:13px;margin-bottom:8px;">Ranked Recall Results</div>
          <div id="mem-v3-results" role="region" aria-label="Memory search results" style="display:flex;flex-direction:column;gap:8px;"></div>
        </section>

        <section style="border:1px solid var(--border);border-radius:8px;padding:10px;">
          <div style="font-weight:600;font-size:13px;margin-bottom:8px;">Failure Episodes (Don't Repeat Mistakes)</div>
          <div id="mem-v3-episodes" style="display:flex;flex-direction:column;gap:8px;"></div>
        </section>

        <section style="border:1px solid var(--border);border-radius:8px;padding:10px;">
          <div style="font-weight:600;font-size:13px;margin-bottom:8px;">Temporal Fact Contradictions</div>
          <div id="mem-v3-contradictions" style="display:flex;flex-direction:column;gap:8px;"></div>
        </section>

        <section style="border:1px solid var(--border);border-radius:8px;padding:10px;">
          <div style="font-weight:600;font-size:13px;margin-bottom:8px;">Dependency Graph &amp; Blast Radius</div>
          <div style="display:flex;gap:6px;margin-bottom:8px;">
            <input id="mem-v3-graph-file" type="text" placeholder="e.g. packages/memory/src/sqlite-memory-store.ts"
                   style="flex:1;padding:5px 8px;border:1px solid var(--border);border-radius:6px;background:var(--bg-surface);color:var(--text);" />
            <button id="mem-v3-graph-btn" class="btn btn-sm btn-secondary">Inspect Impact</button>
          </div>
          <div id="mem-v3-graph-out" style="font-size:12px;color:var(--text-secondary);"></div>
        </section>
      </div>
    </div>
  `;

  async function refreshAll() {
    const q = document.getElementById('mem-v3-query')?.value?.trim() || '';
    const files = document.getElementById('mem-v3-files')?.value?.trim() || '';
    const [stats, recall, conflicts, eps] = await Promise.all([
      fetchJson('/api/memory/v3/stats').catch(() => null),
      fetchJson(`/api/memory/v3/search?q=${encodeURIComponent(q)}&files=${encodeURIComponent(files)}`).catch(() => null),
      fetchJson('/api/memory/v3/contradictions').catch(() => null),
      fetchJson('/api/memory/v3/episodes').catch(() => null),
    ]);

    const statsEl = document.getElementById('mem-v3-stats');
    if (statsEl && stats?.stats) {
      const s = stats.stats;
      statsEl.textContent = `${s.memories} memories (${s.pinnedMemories} pinned) · ${s.facts} facts (${s.contradictions} conflicts) · ${s.episodes} failure episodes · ${s.graphEdges} graph edges`;
    }

    const resEl = document.getElementById('mem-v3-results');
    if (resEl) {
      const items = recall?.memories ?? [];
      if (!items.length) {
        resEl.innerHTML = '<div style="font-size:12px;color:var(--text-muted);">No matching memories yet. Add a pinned rule or run a task to populate living memory.</div>';
      } else {
        resEl.innerHTML = items.map(({ entry, score, reasons }) => `
          <div style="padding:8px;border:1px solid var(--border);border-radius:6px;background:var(--bg-surface);">
            <div style="display:flex;justify-content:space-between;gap:6px;align-items:center;">
              <strong style="font-size:12px;">${entry.pinned ? '[PINNED] ' : ''}${escapeHtml(entry.title)}</strong>
              <span style="font-size:11px;color:var(--text-muted);">score ${Number(score || 0).toFixed(2)}</span>
            </div>
            <div style="font-size:12px;margin:4px 0;">${escapeHtml(entry.content)}</div>
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;color:var(--text-muted);">
              <span>${escapeHtml(entry.scopePath || entry.agentSlug || 'workspace')} ${reasons?.length ? `· ${escapeHtml(reasons.join(', '))}` : ''}</span>
              <span style="display:flex;gap:4px;">
                <button class="btn btn-sm btn-secondary" data-pin-id="${escapeHtml(entry.id)}" data-pinned="${entry.pinned ? '0' : '1'}">${entry.pinned ? 'Unpin' : 'Pin'}</button>
                <button class="btn btn-sm btn-secondary" data-forget-id="${escapeHtml(entry.id)}">Forget</button>
              </span>
            </div>
          </div>
        `).join('');

        resEl.querySelectorAll('button[data-pin-id]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            await postJson('/api/memory/v3/pin', { id: btn.dataset.pinId, pinned: btn.dataset.pinned === '1' });
            refreshAll();
          });
        });
        resEl.querySelectorAll('button[data-forget-id]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            await postJson('/api/memory/v3/forget', { id: btn.dataset.forgetId, forgotten: true });
            refreshAll();
          });
        });
      }
    }

    const epEl = document.getElementById('mem-v3-episodes');
    if (epEl) {
      const list = eps?.episodes ?? [];
      epEl.innerHTML = list.length
        ? list.map((ep) => `
            <div style="padding:8px;border:1px solid var(--border);border-radius:6px;background:var(--bg-surface);font-size:12px;">
              <div><strong>(${escapeHtml(ep.outcome)}, ×${ep.occurrences})</strong> ${escapeHtml(ep.errorSignature)}</div>
              ${ep.fixSummary ? `<div style="color:var(--text-secondary);margin-top:3px;">Fix: ${escapeHtml(ep.fixSummary)}</div>` : ''}
              <div style="font-size:11px;color:var(--text-muted);margin-top:3px;">${escapeHtml((ep.scopePaths || []).join(', ') || ep.agentSlug)}</div>
            </div>
          `).join('')
        : '<div style="font-size:12px;color:var(--text-muted);">No failure episodes recorded yet.</div>';
    }

    const confEl = document.getElementById('mem-v3-contradictions');
    if (confEl) {
      const pairs = conflicts?.contradictions ?? [];
      confEl.innerHTML = pairs.length
        ? pairs.map((c) => `
            <div style="padding:8px;border:1px solid var(--border);border-radius:6px;background:var(--bg-surface);font-size:12px;">
              <div><strong>${escapeHtml(c.subject)} · ${escapeHtml(c.predicate)}</strong></div>
              <div style="margin-top:4px;">Old: <code>${escapeHtml(c.existing.object)}</code> vs. New: <code>${escapeHtml(c.conflicting.object)}</code></div>
              <div style="margin-top:6px;display:flex;gap:6px;">
                <button class="btn btn-sm btn-primary" data-resolve-keep="${escapeHtml(c.conflicting.id)}" data-resolve-old="${escapeHtml(c.existing.id)}">Keep New</button>
                <button class="btn btn-sm btn-secondary" data-resolve-keep="${escapeHtml(c.existing.id)}" data-resolve-old="${escapeHtml(c.conflicting.id)}">Keep Old</button>
              </div>
            </div>
          `).join('')
        : '<div style="font-size:12px;color:var(--text-muted);">No active temporal fact contradictions.</div>';

      confEl.querySelectorAll('button[data-resolve-keep]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await postJson('/api/memory/v3/contradictions/resolve', {
            keepId: btn.dataset.resolveKeep,
            supersedeId: btn.dataset.resolveOld,
          });
          refreshAll();
        });
      });
    }
  }

  document.getElementById('mem-v3-search-btn')?.addEventListener('click', refreshAll);
  document.getElementById('mem-v3-add-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = document.getElementById('mem-v3-add-title')?.value?.trim();
    const scopePath = document.getElementById('mem-v3-add-scope')?.value?.trim() || '';
    const content = document.getElementById('mem-v3-add-content')?.value?.trim();
    const pinned = Boolean(document.getElementById('mem-v3-add-pin')?.checked);
    if (!title || !content) return;
    await postJson('/api/memory/v3/entries', { title, scopePath, content, pinned, kind: 'note' });
    document.getElementById('mem-v3-add-form').reset();
    refreshAll();
  });

  document.getElementById('mem-v3-graph-btn')?.addEventListener('click', async () => {
    const file = document.getElementById('mem-v3-graph-file')?.value?.trim() || '';
    const out = document.getElementById('mem-v3-graph-out');
    if (!out) return;
    const data = await fetchJson(`/api/memory/v3/graph?file=${encodeURIComponent(file)}&hops=2`).catch(() => null);
    if (!data?.ok) {
      out.textContent = 'Unable to query dependency graph.';
      return;
    }
    const impacted = data.blastRadius?.impacted ?? [];
    out.innerHTML = impacted.length
      ? `<div><strong>${impacted.length} impacted file(s)</strong> (of ${data.edgeCount} graph edges):</div>` +
        `<ul style="margin:6px 0 0 16px;">${impacted.slice(0, 20).map((i) => `<li><code>${escapeHtml(i.file)}</code> (hop ${i.hop}, ${escapeHtml(i.direction)})</li>`).join('')}</ul>`
      : `<div>Graph indexed (${data.edgeCount} edges). ${file ? 'No 2-hop dependents found for that path.' : 'Enter a file path to inspect blast radius.'}</div>`;
  });

  await refreshAll();
}
