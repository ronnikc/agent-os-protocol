// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 43 / Sprint 43.0.2 — Strict-CSP 2-Pane Hosted Threads Workspace.
 * Zero inline event handlers, zero eval, zero javascript: URLs.
 *
 * Features:
 *  - Left Pane: Bounded Thread List (limit=50 + cursor), status filters, search, #general badge,
 *    Visibility badge, Boss badge (Inherit / Boss: <name> / Direct), Archived audit indicator, + New Thread.
 *  - Right Pane: Active Thread Detail header (Assigned Team chips, Preset provenance, Boss Mode selector,
 *    Archive Thread [non-destructive], Export JSON [Owner/Admin bounded], Create Task, Watercooler toggle),
 *    bounded chronological message stream (before_seq cursor Load Older), Archived read-only banner,
 *    Unassigned-thread non-broadcast guidance, inline composer with B15 double-submit guard + 512 KB upload.
 */

function esc(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function hostedTime(value) {
  if (!value) return '';
  const when = new Date(value);
  if (!Number.isFinite(when.getTime())) return '';
  return `<time datetime="${when.toISOString()}">${esc(when.toLocaleString())}</time>`;
}

const pill = (text, tone = '') =>
  `<span class="p39-hosted-pill${tone ? ' ' + tone : ''}">${esc(text)}</span>`;

const smBtn = (action, text, variant = 'secondary', extraAttr = '') => {
  const cls = variant === 'primary'
    ? 'p39-btn-primary p39-btn-sm'
    : variant === 'danger'
      ? 'p39-btn-danger p39-btn-sm'
      : 'p39-btn-secondary p39-btn-sm';
  return `<button type="button" class="${cls}" data-action="${action}"${extraAttr ? ' ' + extraAttr : ''}>${esc(text)}</button>`;
};

function agentDisplayName(idOrSlug, m) {
  if (!idOrSlug) return '';
  const live = (m.agents || []).find((a) => a.agent_id === idOrSlug || a.agent_role === idOrSlug);
  if (live) return live.display_name || live.name || live.agent_role || idOrSlug;
  const cat = (m.catalog || []).find((c) => c.slug === idOrSlug || c.id === idOrSlug);
  if (cat) return cat.name || idOrSlug;
  return idOrSlug;
}

function bossBadgeHtml(thread, m) {
  if (thread.boss_mode === 'none') return pill('Direct · No Boss');
  if (thread.boss_mode === 'assigned' && thread.boss_agent_id) {
    return pill(`Boss: ${agentDisplayName(thread.boss_agent_id, m)}`, 'p39-pill-info');
  }
  const eff = thread.effective_boss_agent_id ? agentDisplayName(thread.effective_boss_agent_id, m) : 'Workspace Boss';
  return pill(`Inherit: ${eff}`, 'p39-hosted-status');
}

export function renderThreadsWorkspace(m) {
  const threads = Array.isArray(m.threads) ? m.threads : [];
  const activeThreadId = m.activeThreadId || threads[0]?.thread_id || 'general';
  const activeThread = threads.find((t) => t.thread_id === activeThreadId) || threads[0] || null;
  const messages = Array.isArray(m.threadMessages) ? m.threadMessages : [];
  const canManage = Boolean(m.permissions?.canManageThreads || m.permissions?.canStopAll);
  const canCreate = Boolean(canManage || (m.role === 'member' && m.room?.allow_member_threads));
  const canSend = Boolean(m.permissions?.canSendMessage);
  const canExport = Boolean(m.permissions?.canExportThreads || canManage);
  const statusFilter = m.threadStatusFilter || 'all';
  const subView = m.threadSubView || 'messages';

  const statusChips = ['all', 'active', 'paused', 'completed', 'archived']
    .map((st) => {
      const lbl = st === 'all' ? 'All' : st[0].toUpperCase() + st.slice(1);
      const isActive = statusFilter === st;
      return `<button type="button" class="p43-filter-chip${isActive ? ' is-active' : ''}" data-action="thread-filter-status" data-status="${st}" aria-pressed="${isActive ? 'true' : 'false'}">${esc(lbl)}</button>`;
    })
    .join('');

  const listItems = threads.length
    ? threads
        .map((t) => {
          const selected = activeThread && t.thread_id === activeThread.thread_id;
          const isGeneral = t.thread_id === 'general';
          const isArchived = t.status === 'archived';
          const count = typeof t.assigned_agent_count === 'number' ? t.assigned_agent_count : (t.assigned_agents?.length ?? 0);
          return `
            <button type="button" class="p43-thread-item${selected ? ' is-selected' : ''}${isArchived ? ' is-archived' : ''}" data-action="select-thread" data-thread-id="${esc(t.thread_id)}" aria-current="${selected ? 'true' : 'false'}">
              <div class="p43-thread-item-top">
                <strong class="p43-thread-title">${isGeneral ? '#general' : esc(t.title || t.name || t.thread_id)}</strong>
                <span class="p43-thread-count">${esc(String(t.message_count ?? 0))} msg</span>
              </div>
              <div class="p43-thread-badges">
                ${bossBadgeHtml(t, m)}
                ${pill(count > 0 ? `${count} agent${count === 1 ? '' : 's'}` : isGeneral ? 'Default' : 'Unassigned')}
                ${t.visibility === 'public' ? pill('Public', 'p39-pill-ok') : ''}
                ${isArchived ? pill('Archived', 'p39-pill-warn') : ''}
              </div>
              ${t.latest_preview ? `<p class="p43-thread-preview">${esc(t.latest_preview)}</p>` : ''}
              <div class="p43-thread-meta">${hostedTime(t.latest_message_at || t.updated_at || t.created_at)}</div>
            </button>
          `;
        })
        .join('')
    : '<p class="p39-empty">No threads match this filter yet.</p>';

  let detailHtml = '<div class="p43-thread-empty"><p class="p39-empty">Select a thread from the list or create a new thread to start coordinating.</p></div>';
  if (activeThread) {
    const isGeneral = activeThread.thread_id === 'general';
    const isArchived = activeThread.status === 'archived';
    const assigned = Array.isArray(activeThread.assigned_agents) ? activeThread.assigned_agents : [];
    const preset = activeThread.team_preset || null;
    const isUnassignedNonGeneral = !isGeneral && assigned.length === 0 && activeThread.boss_mode !== 'assigned';

    const teamChipsHtml = assigned.length
      ? assigned.map((slug) => pill(agentDisplayName(slug, m), 'p39-pill-info')).join('')
      : isGeneral
        ? pill('All workspace agents (#general default)')
        : pill('No agents assigned yet', 'p39-pill-warn');

    const presetName = preset ? (preset.preset_name || preset.name || preset.preset_id || preset.id || 'Custom preset') : '';
    const presetRev = preset ? String(preset.preset_revision || preset.revision_hash || '').slice(0, 8) : '';
    const presetBadge = preset
      ? pill(presetRev ? `Preset: ${presetName} (${presetRev})` : `Preset: ${presetName}`, 'p39-hosted-status')
      : '';

    const phaseLinkBadge = activeThread.linked_phase_id || activeThread.linked_sprint_id
      ? pill(`Linked: ${activeThread.linked_phase_id || activeThread.linked_sprint_id}`)
      : '';

    const reactionsByMsg = m.threadReactionsByMessage || {};
    const savedThreadsList = Array.isArray(m.savedThreads) ? m.savedThreads : [];
    const mentionsList = Array.isArray(m.collabMentions) ? m.collabMentions : [];
    const notifPrefs = Array.isArray(m.threadNotificationPrefs) ? m.threadNotificationPrefs : [];
    const activeNotifMode = notifPrefs.find((p) => p.thread_id === activeThread.thread_id)?.mode || 'follow';
    const isActiveSaved = savedThreadsList.some((s) => s.thread_id === activeThread.thread_id);
    const threadAttachments = Array.isArray(m.threadAttachments) ? m.threadAttachments : [];
    const activePreview = m.activeAttachmentPreview || null;
    const collabDrawer = m.collabDrawer || 'none';
    const collabSearchResults = m.collabSearchResults || null;
    const quickEmojis = ['👍', '✅', '👀'];

    const messageFeedHtml = messages.length
      ? messages
          .map((msg) => {
            const sender = msg.from_display_name || msg.from_name || msg.from_agent_id || 'Workspace';
            const target = msg.to_agent_id && msg.to_agent_id !== 'all' ? ` → ${agentDisplayName(msg.to_agent_id, m)}` : '';
            const msgReactions = Array.isArray(reactionsByMsg[msg.message_id]) ? reactionsByMsg[msg.message_id] : [];
            const reactionBtns = canSend && !isArchived && msg.message_id
              ? `<div class="p57-reaction-row" data-testid="hosted-msg-reactions-${esc(msg.message_id)}">${quickEmojis
                  .map((em) => {
                    const hit = msgReactions.find((r) => r.emoji === em);
                    const activeCls = hit?.reacted_by_me ? ' is-active' : '';
                    const act = hit?.reacted_by_me ? 'remove' : 'add';
                    return `<button type="button" class="p57-reaction-pill${activeCls}" data-action="toggle-reaction" data-thread-id="${esc(activeThread.thread_id)}" data-message-id="${esc(msg.message_id)}" data-emoji="${esc(em)}" data-react-mode="${act}" aria-pressed="${hit?.reacted_by_me ? 'true' : 'false'}">${esc(em)}${hit && hit.count ? ` <span>${esc(String(hit.count))}</span>` : ''}</button>`;
                  })
                  .join('')}</div>`
              : '';
            return `
              <article class="p43-msg-card">
                <div class="p39-hosted-banner">
                  <div>
                    <strong>${esc(sender)}</strong>${target ? `<span class="p43-msg-target">${esc(target)}</span>` : ''}
                    ${msg.message_type && msg.message_type !== 'chat' ? pill(msg.message_type) : ''}
                    ${msg.reply_to_request_id ? pill(`Decision reply · ${msg.reply_to_request_id}`, 'p39-pill-ok') : ''}
                  </div>
                  ${hostedTime(msg.created_at || msg.timestamp)}
                </div>
                <p class="p39-output">${esc(msg.content)}</p>
                ${msg.inline_markup?.threadId === activeThreadId && /^[a-zA-Z0-9+/]+={0,2}$/.test(msg.inline_markup.annotatedPngBase64)
                  ? '<img class="p54-shot" alt="Annotated screenshot" src="data:image/png;base64,' + esc(msg.inline_markup.annotatedPngBase64) + '">' +
                    (canSend && !isArchived ? '<button type="button" class="p39-btn-secondary" data-action="hosted-annotate-screenshot" data-source-message="' + esc(msg.message_id) + '" data-thread-id="' + esc(activeThreadId) + '">Annotate this image</button>' : '')
                  : ''}
                ${msg.attachment?.file_name ? `<p class="p43-msg-attach">${pill(`Shared file · ${msg.attachment.file_name}`, 'p39-pill-info')}</p>` : ''}
                ${reactionBtns}
              </article>
            `;
          })
          .join('')
      : '<p class="p39-empty">No messages in this thread yet. Post the first brief below.</p>';

    const collabToolbarHtml = `
      <div class="p57-collab-toolbar" data-testid="hosted-collab-toolbar">
        <button type="button" class="p39-btn-secondary p39-btn-sm" data-action="toggle-save-thread" data-thread-id="${esc(activeThread.thread_id)}" data-saved="${isActiveSaved ? 'false' : 'true'}" aria-pressed="${isActiveSaved ? 'true' : 'false'}" data-testid="hosted-thread-pin-btn">${isActiveSaved ? 'Saved / Pinned' : 'Save Thread'}</button>
        <label>
          <span class="p39-sr-only">Thread notification preference</span>
          <select aria-label="Thread notification preference" data-thread-notif-select data-thread-id="${esc(activeThread.thread_id)}" data-testid="hosted-thread-notif-select">
            <option value="follow"${activeNotifMode === 'follow' ? ' selected' : ''}>Follow</option>
            <option value="mentions_only"${activeNotifMode === 'mentions_only' ? ' selected' : ''}>Mentions only</option>
            <option value="mute"${activeNotifMode === 'mute' ? ' selected' : ''}>Mute</option>
          </select>
        </label>
        <button type="button" class="p39-btn-secondary p39-btn-sm" data-action="toggle-collab-drawer" data-drawer="saved" aria-expanded="${collabDrawer === 'saved' ? 'true' : 'false'}" data-testid="hosted-saved-threads-btn">Saved (${esc(String(savedThreadsList.length))})</button>
        <button type="button" class="p39-btn-secondary p39-btn-sm" data-action="toggle-collab-drawer" data-drawer="mentions" aria-expanded="${collabDrawer === 'mentions' ? 'true' : 'false'}" data-testid="hosted-mentions-btn">Mentions (${esc(String(mentionsList.length))})</button>
        <form class="p57-collab-search-form" data-collab-search-form>
          <input type="search" name="q" value="${esc(m.collabSearchQuery || '')}" placeholder="Search authorized messages…" aria-label="Search authorized messages" data-testid="hosted-collab-search-input">
          <button type="submit" class="p39-btn-secondary p39-btn-sm" data-testid="hosted-collab-search-btn">Search</button>
        </form>
      </div>
      ${threadAttachments.length
        ? `<div class="p57-attach-bar" data-testid="hosted-attachments-bar"><span>Artifacts:</span>${threadAttachments
            .map((att) => `<button type="button" class="p39-btn-secondary p39-btn-sm" data-action="open-attachment-preview" data-thread-id="${esc(activeThread.thread_id)}" data-attachment-id="${esc(att.attachment_id)}" data-testid="hosted-preview-btn-${esc(att.attachment_id)}">Preview ${esc(att.file_name)} (${esc(att.preview_kind)})</button>`)
            .join('')}</div>`
        : ''}
      ${collabDrawer === 'saved'
        ? `<div class="p57-collab-panel" data-testid="hosted-saved-threads-panel"><strong>Saved Threads (independent of follow/mute)</strong>${
            savedThreadsList.length
              ? savedThreadsList
                  .map((s) => `<div class="p57-collab-hit"><div class="p39-hosted-banner"><button type="button" class="p39-btn-secondary p39-btn-sm" data-action="select-thread" data-thread-id="${esc(s.thread_id)}">${esc(s.title)}</button>${pill(s.notification_mode || 'follow')}</div></div>`)
                  .join('')
              : '<p class="p39-empty">No saved threads yet.</p>'
          }</div>`
        : ''}
      ${collabDrawer === 'mentions'
        ? `<div class="p57-collab-panel" data-testid="hosted-mentions-panel"><strong>Scoped Mentions</strong>${
            mentionsList.length
              ? mentionsList
                  .map((it) => `<div class="p57-collab-hit"><div class="p39-hosted-banner"><strong>${esc(it.thread_title || it.thread_id)}</strong>${pill(it.notification_mode || 'follow')}</div><p>${esc(it.snippet)}</p></div>`)
                  .join('')
              : '<p class="p39-empty">No mentions across authorized threads.</p>'
          }</div>`
        : ''}
      ${collabSearchResults
        ? `<div class="p57-collab-panel" data-testid="hosted-collab-search-results"><div class="p39-hosted-banner"><strong>Search results (${esc(String(collabSearchResults.total ?? 0))})</strong><button type="button" class="p39-btn-secondary p39-btn-sm" data-action="clear-collab-search">Clear</button></div>${
            Array.isArray(collabSearchResults.hits) && collabSearchResults.hits.length
              ? collabSearchResults.hits
                  .map((h) => `<div class="p57-collab-hit"><strong>${esc(h.thread_title)} · ${esc(h.author_id)}</strong><p>${esc(h.snippet)}</p></div>`)
                  .join('')
              : '<p class="p39-empty">No matches in authorized threads.</p>'
          }</div>`
        : ''}
    `;

    let previewPaneHtml = '';
    if (activePreview && activePreview.attachment) {
      const att = activePreview.attachment;
      let bodyPreviewHtml = '';
      if (activePreview.loading) {
        bodyPreviewHtml = '<p role="status">Loading isolated preview…</p>';
      } else if (activePreview.error) {
        bodyPreviewHtml = `<p role="alert">${esc(activePreview.error)}</p>`;
      } else if (att.safe_download_only || att.preview_kind === 'unsupported') {
        bodyPreviewHtml = '<div data-testid="hosted-preview-fallback"><p><strong>Inline preview disabled for this format or size.</strong></p><p>Use Safe Download above to inspect this file locally.</p></div>';
      } else if (att.preview_kind === 'markdown') {
        bodyPreviewHtml = `<pre class="p57-preview-markdown" data-testid="hosted-preview-markdown">${esc(activePreview.textContent || '')}</pre>`;
      } else if (att.preview_kind === 'html') {
        bodyPreviewHtml = `<iframe class="p57-preview-iframe" sandbox="" referrerpolicy="no-referrer" srcdoc="${esc(activePreview.textContent || '')}" title="Sandboxed HTML preview of ${esc(att.file_name)}" data-testid="hosted-preview-html-iframe"></iframe>`;
      } else if (att.preview_kind === 'image' && activePreview.blobUrl) {
        bodyPreviewHtml = `<img class="p57-preview-media" src="${esc(activePreview.blobUrl)}" alt="${esc(att.file_name)}" data-testid="hosted-preview-image">`;
      } else if (att.preview_kind === 'pdf' && activePreview.blobUrl) {
        bodyPreviewHtml = `<iframe class="p57-preview-iframe" src="${esc(activePreview.blobUrl)}" title="PDF preview of ${esc(att.file_name)}" data-testid="hosted-preview-pdf"></iframe>`;
      } else if (att.preview_kind === 'audio' && activePreview.blobUrl) {
        bodyPreviewHtml = `<audio class="p57-preview-audio" controls src="${esc(activePreview.blobUrl)}" data-testid="hosted-preview-audio"></audio>`;
      } else if (att.preview_kind === 'video' && activePreview.blobUrl) {
        bodyPreviewHtml = `<video class="p57-preview-media" controls src="${esc(activePreview.blobUrl)}" data-testid="hosted-preview-video"></video>`;
      }
      previewPaneHtml = `
        <aside class="p57-preview-pane" aria-label="Artifact preview: ${esc(att.file_name)}" data-testid="hosted-artifact-preview-pane">
          <div class="p39-hosted-banner">
            <div>
              <strong>${esc(att.file_name)}</strong>
              <p class="p39-mono">${esc(att.mime_type)} · ${esc(String(att.byte_length))} bytes</p>
            </div>
            <div class="p39-hosted-actions">
              <button type="button" class="p39-btn-secondary p39-btn-sm" data-action="download-attachment-safe" data-thread-id="${esc(activeThread.thread_id)}" data-attachment-id="${esc(att.attachment_id)}" data-file-name="${esc(att.file_name)}" data-testid="hosted-preview-safe-download">Safe Download</button>
              <button type="button" class="p39-btn-secondary p39-btn-sm" data-action="close-attachment-preview" aria-label="Close artifact preview" data-testid="hosted-preview-close">Close</button>
            </div>
          </div>
          ${bodyPreviewHtml}
        </aside>
      `;
    }

    // Target selector options for composer
    const targetOptions = [];
    if (activeThread.boss_mode !== 'none' && activeThread.effective_boss_agent_id) {
      targetOptions.push({ value: 'all', label: `Thread Boss (${agentDisplayName(activeThread.effective_boss_agent_id, m)}) & Team` });
    } else {
      targetOptions.push({ value: 'all', label: assigned.length ? '@Assigned Team' : 'Thread Broadcast' });
    }
    const candidateTargets = assigned.length
      ? assigned
      : isGeneral
        ? (m.agents || []).filter((a) => a.agent_id && a.participant_type !== 'human').map((a) => a.agent_id)
        : [];
    for (const tid of candidateTargets) {
      targetOptions.push({ value: tid, label: `@${agentDisplayName(tid, m)}` });
    }

    const composerHtml = isArchived
      ? `<aside class="p39-hosted-notice is-warn" role="status">
          <span><strong>Archived thread (read-only audit).</strong> Historical messages, attachments, and receipts remain preserved immutably; new writes are disabled.</span>
          ${canExport ? smBtn('export-thread', 'Export JSON', 'secondary', `data-thread-id="${esc(activeThread.thread_id)}"`) : ''}
        </aside>`
      : canSend
        ? `
          ${
            isUnassignedNonGeneral
              ? `<aside class="p39-hosted-notice is-info" role="status">
                  <span><strong>Unassigned thread:</strong> Assign an agent, team preset, or Thread Boss before dispatching work — messages saved here will not implicitly wake unrelated workspace agents.</span>
                  ${canManage ? smBtn('edit-thread-team', 'Assign Team / Boss', 'primary', `data-thread-id="${esc(activeThread.thread_id)}"`) : ''}
                </aside>`
              : ''
          }
          <form class="p43-thread-composer" data-thread-composer data-thread-id="${esc(activeThread.thread_id)}">
            <div class="p43-composer-row">
              <label class="p43-target-label">
                <span>Route to</span>
                <select name="to_agent_id">
                  ${targetOptions.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')}
                </select>
              </label>
              ${
                canManage
                  ? `<label class="p43-upload-label">
                      <span>Attach file (<= 512 KB)</span>
                      <input type="file" name="shared_file" data-thread-file-input>
                    </label>`
                  : ''
              }
            </div>
            <label>
              <span class="p39-sr-only">Thread message</span>
              <textarea name="content" rows="3" required placeholder="Write a message or directive for ${esc(activeThread.title || activeThread.thread_id)}…"></textarea>
            </label>
            <div data-pending-markup></div>
            <p role="alert" data-composer-err></p>
            <div class="p39-hosted-banner">
              <span class="p43-composer-hint">Scoped strictly to <strong>${isGeneral ? '#general' : esc(activeThread.title || activeThread.thread_id)}</strong> · Rev: ${esc(String(activeThread.revision ?? 1))}</span>
              <div class="p39-hosted-actions">
                <button type="button" class="p39-btn-secondary" data-action="hosted-annotate-screenshot" data-thread-id="${esc(activeThread.thread_id)}" data-testid="hosted-open-markup-btn">Annotate Screenshot</button>
                <button type="submit" class="p39-btn-primary">Send to Thread</button>
              </div>
            </div>
          </form>
        `
        : `<aside class="p39-hosted-notice is-info"><span>Read-only thread view. Sign in as an active workspace member or owner to post messages.</span></aside>`;

    const blackboard = m.threadBlackboard || null;
    const deadEndEval = m.threadDeadEndEvaluation || { active: [], historical: [] };
    const blackboardHtml = subView === 'blackboard'
      ? `
        <div class="p43-watercooler-pane" data-testid="hosted-swarm-blackboard">
          <div class="p39-hosted-banner">
            <div>
              <h3>Shared Context Blackboard · ${isGeneral ? '#general' : esc(activeThread.title || activeThread.thread_id)}</h3>
              <p>Dual coordination mode (${esc(blackboard?.mode || 'boss-led')}), active claims, conflict-free file leases, independent verification findings, and revision-scoped dead-ends.</p>
            </div>
            <div class="p39-hosted-actions">
              ${canManage && blackboard ? smBtn('set-blackboard-mode', blackboard.mode === 'self-organizing' ? 'Switch to Boss-Led' : 'Switch to Self-Organizing', 'primary', `data-thread-id="${esc(activeThread.thread_id)}" data-mode="${blackboard.mode === 'self-organizing' ? 'boss-led' : 'self-organizing'}" data-rev="${esc(String(blackboard.revision ?? 1))}"`) : ''}
              ${smBtn('thread-subview', 'Back to Messages', 'secondary', 'data-subview="messages"')}
            </div>
          </div>
          <aside class="p39-hosted-notice is-info" role="note">
            <span><strong>Authority boundary:</strong> ${esc(blackboard?.authorityNotice || 'Peer blackboard entries are informational context only and never confer execution, repo, or financial authority.')}</span>
          </aside>
          <div class="p39-kpi-grid">
            <div class="p39-kpi-card"><span class="p39-kpi-label">Mode</span><span class="p39-kpi-value" style="font-size:18px;">${esc(blackboard?.mode === 'self-organizing' ? 'Self-Organizing' : 'Boss-Led')}</span><span class="p39-kpi-sub">Rev ${esc(String(blackboard?.revision ?? 1))} · Cap ${esc(String(blackboard?.maxConcurrentClaims ?? 4))}</span></div>
            <div class="p39-kpi-card"><span class="p39-kpi-label">Active Claims</span><span class="p39-kpi-value">${esc(String((blackboard?.claims || []).filter((c) => c.status === 'active').length))}</span><span class="p39-kpi-sub">Unique owner + TTL</span></div>
            <div class="p39-kpi-card"><span class="p39-kpi-label">File Leases</span><span class="p39-kpi-value">${esc(String((blackboard?.leases || []).filter((l) => l.status === 'active').length))}</span><span class="p39-kpi-sub">Path reservations</span></div>
            <div class="p39-kpi-card"><span class="p39-kpi-label">Verified Findings</span><span class="p39-kpi-value">${esc(String((blackboard?.findings || []).length))}</span><span class="p39-kpi-sub">Independent verifier</span></div>
          </div>
          <h4>Active Claims</h4>
          ${(blackboard?.claims || []).filter((c) => c.status === 'active').length
            ? (blackboard.claims || []).filter((c) => c.status === 'active').map((c) => `<article class="p43-msg-card"><div class="p39-hosted-banner"><strong>${esc(c.title)}</strong>${pill(c.ownerAgentId, 'p39-pill-info')}</div><p class="p39-mono">Unit ${esc(c.unitId)} · Branch ${esc(c.branchName)}${c.linkedTaskId ? ` · Task ${esc(c.linkedTaskId)}` : ''}${typeof c.fencingToken === 'number' ? ` · Fence #${esc(String(c.fencingToken))}` : ''} · TTL ${hostedTime(c.expiresAt)}</p></article>`).join('')
            : '<p class="p39-empty">No active claims on this thread blackboard.</p>'}
          <h4>Revision-Scoped Dead-Ends (Active: ${esc(String(deadEndEval.active?.length ?? 0))} · Historical: ${esc(String(deadEndEval.historical?.length ?? 0))})</h4>
          ${(deadEndEval.active?.length || deadEndEval.historical?.length)
            ? [...(deadEndEval.active || []), ...(deadEndEval.historical || [])].map((d) => `<article class="p43-msg-card"><div class="p39-hosted-banner"><strong>${esc(d.strategy)}</strong>${pill(d.activeForRevision ? `Active @ ${d.repoRevision}` : `Superseded (${d.repoRevision})`, d.activeForRevision ? 'p39-pill-warn' : '')}</div><p class="p39-mono">${esc(d.failingCommand)}</p><p>${esc(d.errorSummary)}</p></article>`).join('')
            : '<p class="p39-empty">No dead-ends recorded for this thread yet.</p>'}
        </div>
      `
      : '';

    const watercoolerHtml = subView === 'blackboard'
      ? blackboardHtml
      : subView === 'watercooler'
      ? `
        <div class="p43-watercooler-pane">
          <div class="p39-hosted-banner">
            <div>
              <h3>Watercooler Insights · ${isGeneral ? '#general' : esc(activeThread.title || activeThread.thread_id)}</h3>
              <p>Cross-agent observations and distilled signals scoped to this workspace room.</p>
            </div>
            ${smBtn('thread-subview', 'Back to Messages', 'secondary', 'data-subview="messages"')}
          </div>
          ${
            Array.isArray(m.watercoolerItems) && m.watercoolerItems.length
              ? m.watercoolerItems
                  .map(
                    (it) => `<article class="p43-msg-card">
                      <div class="p39-hosted-banner">
                        <strong>${esc(it.author || it.agent_id || 'Agent')}</strong>
                        ${pill(it.topic || it.category || 'insight')}
                        ${hostedTime(it.created_at || it.timestamp)}
                      </div>
                      <p class="p39-output">${esc(it.summary || it.content || it.text || '')}</p>
                    </article>`,
                  )
                  .join('')
              : '<p class="p39-empty">No Watercooler insight posts recorded for this room yet.</p>'
          }
        </div>
      `
      : `
        ${collabToolbarHtml}
        <div class="p57-preview-split${previewPaneHtml ? ' has-preview' : ''}">
          <div class="min-w-0">
            <div class="p43-msg-stream">
              ${
                m.threadNextBeforeSeq
                  ? `<div class="p43-load-older-wrap">${smBtn('load-older-thread-messages', 'Load older messages', 'secondary', `data-thread-id="${esc(activeThread.thread_id)}" data-before-seq="${esc(String(m.threadNextBeforeSeq))}"`)}</div>`
                  : ''
              }
              ${messageFeedHtml}
            </div>
            ${composerHtml}
          </div>
          ${previewPaneHtml}
        </div>
      `;

    detailHtml = `
      <div class="p43-thread-detail">
        <header class="p43-thread-header">
          <div class="p39-hosted-banner">
            <div>
              <h2>${isGeneral ? '#general' : esc(activeThread.title || activeThread.name || activeThread.thread_id)}</h2>
              ${activeThread.goal ? `<p>${esc(activeThread.goal)}</p>` : activeThread.description ? `<p>${esc(activeThread.description)}</p>` : ''}
            </div>
            <div class="p39-hosted-actions">
              ${smBtn('thread-subview', subView === 'blackboard' ? 'Messages' : 'Blackboard', 'secondary', `data-subview="${subView === 'blackboard' ? 'messages' : 'blackboard'}"`)}
              ${smBtn('thread-subview', subView === 'watercooler' ? 'Messages' : 'Watercooler', 'secondary', `data-subview="${subView === 'watercooler' ? 'messages' : 'watercooler'}"`)}
              ${canManage && !isArchived ? smBtn('edit-thread-team', 'Manage Team & Boss', 'secondary', `data-thread-id="${esc(activeThread.thread_id)}"`) : ''}
              ${m.permissions?.canCreateTask && !isArchived ? smBtn('new-task', 'Create Task', 'secondary') : ''}
              ${canExport ? smBtn('export-thread', 'Export JSON', 'secondary', `data-thread-id="${esc(activeThread.thread_id)}"`) : ''}
              ${canManage && !isGeneral && !isArchived ? smBtn('archive-thread', 'Archive', 'danger', `data-thread-id="${esc(activeThread.thread_id)}"`) : ''}
            </div>
          </div>
          <div class="p43-thread-header-meta">
            ${bossBadgeHtml(activeThread, m)}
            ${presetBadge}
            ${phaseLinkBadge}
            ${pill(activeThread.visibility === 'public' ? 'Public (Redacted)' : 'Workspace Scoped')}
            ${isArchived ? pill('Archived · Read-Only', 'p39-pill-warn') : pill(activeThread.status || 'active', 'p39-pill-ok')}
          </div>
          <div class="p43-team-chips">
            <span class="p43-team-label">Assigned team:</span>
            ${teamChipsHtml}
          </div>
        </header>
        ${watercoolerHtml}
      </div>
    `;
  }

  return `
    <div class="p39-hosted-banner">
      <div>
        <h2>Workspace Threads</h2>
        <p>Every conversation, team assignment, and per-thread Boss lives inside a scoped, auditable thread.</p>
      </div>
      <div class="p39-hosted-actions">
        ${canCreate ? smBtn('new-thread', '+ New Thread', 'primary') : ''}
      </div>
    </div>
    <div class="p43-threads-split">
      <section class="p43-thread-list-pane" aria-label="Thread list">
        <div class="p43-thread-controls">
          <label class="p43-search-label">
            <span class="p39-sr-only">Search threads</span>
            <input type="search" name="thread-search" data-thread-search autocomplete="off" placeholder="Search threads…" value="${esc(m.threadSearch || '')}">
          </label>
          <div class="p43-filter-chips" role="group" aria-label="Filter threads by status">
            ${statusChips}
          </div>
        </div>
        <div class="p43-thread-items" data-thread-list>
          ${listItems}
        </div>
        ${
          m.threadsNextCursor
            ? `<div class="p43-load-more-wrap">${smBtn('load-more-threads', 'Load more threads', 'secondary', `data-cursor="${esc(m.threadsNextCursor)}"`)}</div>`
            : ''
        }
      </section>
      <section class="p43-thread-detail-pane" aria-label="Thread detail">
        ${detailHtml}
      </section>
    </div>
  `;
}

export async function openHostedInlineMarkupDialog(options) {
  const { openInlineEditor } = await import('./inline-image-editor.js');
  if (options.root.isConnected) openInlineEditor({ ...options, hosted: true });
}

export function openNewThreadDialog(root, m, requestFn, onCreated, accessChanged) {
  const presets = Array.isArray(m.presets) ? m.presets : [];
  const roster = Array.isArray(m.agents) ? m.agents.filter((a) => a.agent_id && a.participant_type !== 'human') : [];
  const catalog = Array.isArray(m.catalog) ? m.catalog : [];
  const agentOptions = [];
  const seen = new Set();
  for (const a of roster) {
    seen.add(a.agent_id);
    agentOptions.push({ id: a.agent_id, label: `${a.display_name || a.agent_role || a.agent_id} (online)` });
  }
  for (const c of catalog.slice(0, 60)) {
    const slug = c.slug || c.id;
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    agentOptions.push({ id: slug, label: `${c.name || slug} (${slug})` });
  }

  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'new-thread-title');
  dialog.innerHTML = `<form class="p43-dialog-form">
    <h2 id="new-thread-title">Create New Thread</h2>
    <p>Assign a team preset or individual agents and choose an explicit Boss policy for this thread.</p>
    <label>Thread title<input name="title" required maxlength="100" placeholder="e.g. Sprint 43 Frontend Review"></label>
    <label>Goal / brief (optional)<textarea name="goal" rows="2" maxlength="400" placeholder="What should this thread accomplish?"></textarea></label>
    <label>Team preset (optional — captures exact member snapshot &amp; revision)
      <select name="team_preset_id">
        <option value="">None (pick individual agents below)</option>
        ${presets.map((p) => `<option value="${esc(p.preset_id)}">${esc(p.name)} (${p.agent_count} agents · rev ${esc(String(p.revision || '').slice(0, 8))})</option>`).join('')}
      </select>
    </label>
    <label>Individual agents (comma-separated slugs or IDs, optional)
      <input name="assigned_agents_csv" placeholder="e.g. frontend, backend, code-review" list="p43-agent-datalist">
      <datalist id="p43-agent-datalist">
        ${agentOptions.map((a) => `<option value="${esc(a.id)}">${esc(a.label)}</option>`).join('')}
      </datalist>
    </label>
    <label>Per-thread Boss policy
      <select name="boss_mode" data-boss-mode-select>
        <option value="inherit">Inherit workspace Boss</option>
        <option value="assigned">Assign specific Thread Boss</option>
        <option value="none">No Boss (Direct specialist mode)</option>
      </select>
    </label>
    <label data-boss-agent-wrap hidden>Assigned Thread Boss
      <select name="boss_agent_id">
        <option value="">Choose an agent…</option>
        ${agentOptions.map((a) => `<option value="${esc(a.id)}">${esc(a.label)}</option>`).join('')}
      </select>
    </label>
    ${
      m.room?.visibility === 'public' && (m.permissions?.canManageThreads || m.permissions?.canStopAll)
        ? `<label>Thread visibility
            <select name="visibility">
              <option value="workspace">Workspace members only (default)</option>
              <option value="public">Public (redacted read-only observable)</option>
            </select>
          </label>`
        : ''
    }
    <p role="alert" data-err></p>
    <div class="p39-hosted-actions">
      <button type="submit" class="p39-btn-primary">Create Thread</button>
      <button type="button" class="p39-btn-secondary" data-cancel>Cancel</button>
    </div>
  </form>`;

  root.append(dialog);
  const form = dialog.querySelector('form');
  const bossSelect = form.querySelector('[data-boss-mode-select]');
  const bossWrap = form.querySelector('[data-boss-agent-wrap]');
  const bossAgentSelect = bossWrap.querySelector('select');
  const errEl = form.querySelector('[data-err]');
  const submitBtn = form.querySelector('[type="submit"]');
  const cancelBtn = form.querySelector('[data-cancel]');

  const syncBossField = () => {
    const isAssigned = bossSelect.value === 'assigned';
    bossWrap.hidden = !isAssigned;
    bossAgentSelect.required = isAssigned;
  };
  bossSelect.addEventListener('change', syncBossField);
  syncBossField();
  cancelBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());

  const idemKey = `ui-create-thread-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    errEl.textContent = '';
    const fd = new FormData(form);
    const assigned = String(fd.get('assigned_agents_csv') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const bossMode = String(fd.get('boss_mode') || 'inherit');
    const bossAgentId = bossMode === 'assigned' ? String(fd.get('boss_agent_id') || '').trim() : undefined;
    if (bossMode === 'assigned' && !bossAgentId) {
      errEl.textContent = 'Select a Thread Boss when Boss mode is "Assign specific Thread Boss".';
      return;
    }
    submitBtn.disabled = cancelBtn.disabled = true;
    submitBtn.textContent = 'Creating…';
    try {
      const res = await requestFn(
        m.base + 'threads',
        m.session,
        AbortSignal.timeout(12000),
        {
          title: String(fd.get('title') || '').trim(),
          goal: String(fd.get('goal') || '').trim() || undefined,
          team_preset_id: String(fd.get('team_preset_id') || '').trim() || undefined,
          assigned_agents: assigned.length ? assigned : undefined,
          boss_mode: bossMode,
          ...(bossAgentId ? { boss_agent_id: bossAgentId } : {}),
          ...(fd.get('visibility') ? { visibility: String(fd.get('visibility')) } : {}),
          idempotency_key: idemKey,
        },
        'POST',
      );
      if (!dialog.isConnected) return;
      dialog.close();
      onCreated(res?.thread);
    } catch (err) {
      cancelBtn.disabled = false;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Create Thread';
      if ([401, 403].includes(err.status)) {
        dialog.close();
        accessChanged(m.session);
        return;
      }
      errEl.textContent = err.serverError || err.message || 'Could not create thread.';
    }
  });
  dialog.showModal();
}

export function openEditThreadTeamBossDialog(root, m, thread, requestFn, onSaved, accessChanged) {
  const presets = Array.isArray(m.presets) ? m.presets : [];
  const roster = Array.isArray(m.agents) ? m.agents.filter((a) => a.agent_id && a.participant_type !== 'human') : [];
  const catalog = Array.isArray(m.catalog) ? m.catalog : [];
  const agentOptions = [];
  const seen = new Set();
  for (const a of roster) {
    seen.add(a.agent_id);
    agentOptions.push({ id: a.agent_id, label: `${a.display_name || a.agent_role || a.agent_id} (online)` });
  }
  for (const c of catalog.slice(0, 60)) {
    const slug = c.slug || c.id;
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    agentOptions.push({ id: slug, label: `${c.name || slug} (${slug})` });
  }
  if (thread.boss_agent_id && !seen.has(thread.boss_agent_id)) {
    agentOptions.unshift({ id: thread.boss_agent_id, label: thread.boss_agent_id });
  }

  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'edit-thread-title');
  dialog.innerHTML = `<form class="p43-dialog-form">
    <h2 id="edit-thread-title">Manage Thread Team &amp; Boss</h2>
    <p>Assigning a Thread Boss sets coordination routing inside <strong>${esc(thread.title || thread.thread_id)}</strong> only — it never widens tool, repo, or spend permissions.</p>
    <label>Title<input name="title" required maxlength="100" value="${esc(thread.title || thread.name || thread.thread_id)}"></label>
    <label>Goal<textarea name="goal" rows="2" maxlength="400">${esc(thread.goal || '')}</textarea></label>
    <label>Apply Team Preset (optional)
      <select name="team_preset_id">
        <option value="">Keep current preset / custom team</option>
        ${presets.map((p) => `<option value="${esc(p.preset_id)}" ${thread.team_preset?.preset_id === p.preset_id ? 'selected' : ''}>${esc(p.name)} (${p.agent_count} agents)</option>`).join('')}
      </select>
    </label>
    <label>Assigned agents (comma-separated slugs or IDs)
      <input name="assigned_agents_csv" value="${esc((thread.assigned_agents || []).join(', '))}" placeholder="e.g. frontend, backend">
    </label>
    <label>Per-thread Boss policy
      <select name="boss_mode" data-boss-mode-select>
        <option value="inherit" ${thread.boss_mode === 'inherit' ? 'selected' : ''}>Inherit workspace Boss</option>
        <option value="assigned" ${thread.boss_mode === 'assigned' ? 'selected' : ''}>Assign specific Thread Boss</option>
        <option value="none" ${thread.boss_mode === 'none' ? 'selected' : ''}>No Boss (Direct specialist mode)</option>
      </select>
    </label>
    <label data-boss-agent-wrap>Assigned Thread Boss
      <select name="boss_agent_id">
        <option value="">Choose an agent…</option>
        ${agentOptions.map((a) => `<option value="${esc(a.id)}" ${thread.boss_agent_id === a.id ? 'selected' : ''}>${esc(a.label)}</option>`).join('')}
      </select>
    </label>
    <label>Lifecycle status
      <select name="status">
        <option value="active" ${thread.status === 'active' ? 'selected' : ''}>Active</option>
        <option value="paused" ${thread.status === 'paused' ? 'selected' : ''}>Paused</option>
        <option value="completed" ${thread.status === 'completed' ? 'selected' : ''}>Completed</option>
      </select>
    </label>
    <p role="alert" data-err></p>
    <div class="p39-hosted-actions">
      <button type="submit" class="p39-btn-primary">Save Changes</button>
      <button type="button" class="p39-btn-secondary" data-cancel>Cancel</button>
    </div>
  </form>`;

  root.append(dialog);
  const form = dialog.querySelector('form');
  const bossSelect = form.querySelector('[data-boss-mode-select]');
  const bossWrap = form.querySelector('[data-boss-agent-wrap]');
  const bossAgentSelect = bossWrap.querySelector('select');
  const errEl = form.querySelector('[data-err]');
  const submitBtn = form.querySelector('[type="submit"]');
  const cancelBtn = form.querySelector('[data-cancel]');

  const syncBossField = () => {
    const isAssigned = bossSelect.value === 'assigned';
    bossWrap.hidden = !isAssigned;
    bossAgentSelect.required = isAssigned;
  };
  bossSelect.addEventListener('change', syncBossField);
  syncBossField();
  cancelBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    errEl.textContent = '';
    const fd = new FormData(form);
    const assigned = String(fd.get('assigned_agents_csv') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const bossMode = String(fd.get('boss_mode') || 'inherit');
    const bossAgentId = bossMode === 'assigned' ? String(fd.get('boss_agent_id') || '').trim() : null;
    const presetChoice = String(fd.get('team_preset_id') || '').trim();
    submitBtn.disabled = cancelBtn.disabled = true;
    submitBtn.textContent = 'Saving…';
    try {
      const payload = {
        title: String(fd.get('title') || '').trim(),
        goal: String(fd.get('goal') || '').trim(),
        boss_mode: bossMode,
        boss_agent_id: bossAgentId,
        status: String(fd.get('status') || 'active'),
        expected_revision: thread.revision,
        ...(presetChoice && presetChoice !== thread.team_preset?.preset_id ? { team_preset_id: presetChoice } : {}),
        assigned_agents: assigned,
      };
      const res = await requestFn(
        m.base + 'threads/' + encodeURIComponent(thread.thread_id),
        m.session,
        AbortSignal.timeout(12000),
        payload,
        'PATCH',
      );
      if (!dialog.isConnected) return;
      dialog.close();
      onSaved(res?.thread);
    } catch (err) {
      cancelBtn.disabled = false;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Save Changes';
      if ([401, 403].includes(err.status)) {
        dialog.close();
        accessChanged(m.session);
        return;
      }
      errEl.textContent = err.status === 409
        ? 'This thread changed in another tab. Close and refresh before retrying.'
        : (err.serverError || err.message || 'Could not update thread.');
    }
  });
  dialog.showModal();
}

export function openArchiveThreadConfirmDialog(root, m, thread, requestFn, onArchived, accessChanged) {
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'archive-thread-title');
  dialog.innerHTML = `<div class="p43-dialog-form">
    <h2 id="archive-thread-title">Archive Thread · ${esc(thread.title || thread.thread_id)}</h2>
    <p>Archiving is <strong>non-destructive</strong>: all historical messages, file attachments, and audit receipts remain preserved for read-only inspection and Owner export, while new writes are disabled (<code>409 THREAD_ARCHIVED</code>).</p>
    <p role="alert" data-err></p>
    <div class="p39-hosted-actions">
      <button type="button" class="p39-btn-danger" data-confirm-archive>Archive Thread</button>
      <button type="button" class="p39-btn-secondary" data-cancel>Cancel</button>
    </div>
  </div>`;
  root.append(dialog);
  const confirmBtn = dialog.querySelector('[data-confirm-archive]');
  const cancelBtn = dialog.querySelector('[data-cancel]');
  const errEl = dialog.querySelector('[data-err]');
  cancelBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = cancelBtn.disabled = true;
    confirmBtn.textContent = 'Archiving…';
    try {
      const res = await requestFn(
        m.base + 'threads/' + encodeURIComponent(thread.thread_id),
        m.session,
        AbortSignal.timeout(12000),
        undefined,
        'DELETE',
      );
      if (!dialog.isConnected) return;
      dialog.close();
      onArchived(res?.thread);
    } catch (err) {
      confirmBtn.disabled = cancelBtn.disabled = false;
      confirmBtn.textContent = 'Archive Thread';
      if ([401, 403].includes(err.status)) {
        dialog.close();
        accessChanged(m.session);
        return;
      }
      errEl.textContent = err.serverError || err.message || 'Could not archive thread.';
    }
  });
  dialog.showModal();
}

// Bound both each response and the complete client-side Blob. Never label
// a truncated first page as a complete thread download.
export async function collectThreadExport(m, threadId, requestFn) {
  const url = m.base + 'threads/' + encodeURIComponent(threadId) + '/export?format=json&limit=500';
  const messages = [];
  let cursor = 0;
  let first;
  let bytes = 0;
  for (let page = 0; page < 20; page++) {
    const data = await requestFn(url + (cursor ? '&cursor=' + cursor : ''), m.session, AbortSignal.timeout(15000));
    first ??= data;
    if (!Array.isArray(data.messages) || data.total !== first.total) {
      throw new Error('Thread changed during export. Retry the download.');
    }
    bytes += new Blob([JSON.stringify(data.messages)]).size;
    if (bytes > 32 * 1024 * 1024) break;
    messages.push(...data.messages);
    if (!data.truncated && messages.length === first.total) {
      return { ...first, messages, returned: messages.length, truncated: false, next_cursor: null };
    }
    const next = Number(data.next_cursor);
    if (!Number.isSafeInteger(next) || next <= cursor || next !== data.messages.at(-1)?.seq) {
      throw new Error('Invalid thread export cursor. Refresh and try again.');
    }
    cursor = next;
  }
  throw new Error('Export exceeds 10,000 messages or 32 MiB. Use the paginated thread export API.');
}

export async function exportThreadBoundedJson(m, threadId, requestFn) {
  const data = await collectThreadExport(m, threadId, requestFn);
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const blobUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = `thread-${threadId}-export.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
  return data;
}
