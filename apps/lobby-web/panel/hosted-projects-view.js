// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 (WP-B) — Strict-CSP Hosted Panel Projects Workspace (`DESIGN.md` native).
 *
 * Zero inline event handlers, zero eval, zero javascript: URLs.
 * - Left Pane: Bounded Project list (with Private / Public-Redacted, Status & Boss badges, search, + New Project)
 * - Right Pane: Project Header (Goal, Appointed Boss + runtime, Roster chips, Cost / $0 boundary,
 *   "Hosted cloud · continues server-side" boundary pill, 1-click Pause / Resume / Complete / Archive)
 *   + Progressive Disclosure Sub-views:
 *     1. Root Thread (interactive coordination feed + composer)
 *     2. Child Threads & Work Units (DAG / durable Outbox workers with truthful states, assignee, reviewer, lease/revision)
 *     3. Requests & Approvals (Boss coordination triage vs. Human-only single-use DecisionReceipt boundary)
 *     4. Shared Context & Forge Dataset (extensible slot for WP-C)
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
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  return `<time datetime="${d.toISOString()}">${esc(d.toLocaleString())}</time>`;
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

function estimateUsd(value) {
  return value > 0 && value < 0.000001
    ? 'Est. < $0.000001'
    : 'Est. $' + Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
}

function statusTone(status) {
  switch (String(status || '').toLowerCase()) {
    case 'active':
    case 'completed':
    case 'approved':
      return 'p39-pill-ok';
    case 'paused':
    case 'blocked':
    case 'in_review':
    case 'pending':
      return 'p39-pill-warn';
    case 'failed':
    case 'cancelled':
    case 'rejected':
    case 'archived':
      return 'p39-pill-danger';
    default:
      return '';
  }
}

export function renderProjectsWorkspace(m) {
  const projects = Array.isArray(m.projects) ? m.projects : [];
  const activeProjectId = m.activeProjectId || projects[0]?.project_id || null;
  const board = m.activeProjectBoard || null;
  const activeProject = board?.project || projects.find((p) => p.project_id === activeProjectId) || null;
  const subView = m.projectSubView || 'root';
  const canCreate = Boolean(m.permissions?.canManageThreads || m.permissions?.canStopAll || m.role === 'owner' || m.role === 'admin');
  const canManage = board?.permissions?.can_manage === true;
  const canWrite = board?.permissions?.can_write === true;
  const searchVal = m.projectSearch || '';

  const listHtml = projects.length
    ? projects
        .map((p) => {
          const selected = activeProject && p.project_id === activeProject.project_id;
          return `
            <button type="button" class="p43-thread-item${selected ? ' is-selected' : ''}" data-action="select-project" data-project-id="${esc(p.project_id)}" aria-current="${selected ? 'true' : 'false'}">
              <div class="p43-thread-item-top">
                <strong class="p43-thread-title">${esc(p.name)}</strong>
                ${pill(p.status || 'active', statusTone(p.status))}
              </div>
              <p class="p43-thread-preview">${esc(p.goal || '')}</p>
              <div class="p43-thread-badges">
                ${p.visibility === 'public_redacted' ? pill('Public Redacted', 'p39-pill-info') : pill('Private')}
                ${p.redacted ? pill('Read-only Summary') : pill(p.boss_agent_id ? `Boss: ${p.boss_agent_id}` : 'Direct Roster')}
                ${!p.redacted && Array.isArray(p.selected_roster_ids) ? pill(`${p.selected_roster_ids.length} specialists`) : ''}
              </div>
              <div class="p43-thread-meta">rev ${esc(String(p.revision ?? 1))} · ${hostedTime(p.updated_at || p.created_at)}</div>
            </button>
          `;
        })
        .join('')
    : '<p class="p39-empty">No projects yet. Create a Project to coordinate specialists from a single Root Thread with scoped DAG tasks and approvals.</p>';

  let detailHtml = '<div class="p43-thread-empty"><p class="p39-empty">Select a Project on the left or create a new Project to start orchestrating work.</p></div>';

  if (activeProject) {
    const isRedacted = activeProject.redacted === true;
    const isArchived = activeProject.status === 'archived';
    const isPaused = activeProject.status === 'paused';
    const rosterIds = Array.isArray(activeProject.selected_roster_ids) ? activeProject.selected_roster_ids : [];
    const outbox = Array.isArray(board?.outbox) ? board.outbox : [];
    const childThreads = Array.isArray(board?.child_threads) ? board.child_threads : [];
    const requests = Array.isArray(board?.requests) ? board.requests : [];
    const rootMessages = Array.isArray(m.projectRootMessages) ? m.projectRootMessages : [];
    const readiness = board?.completion_readiness || { ready: true, blocking_work_units: [], blocking_requests: [] };
    const totalEstCost = outbox.reduce((acc, o) => acc + (Number(o.estimated_cost_usd) || 0), 0);
    const activeCount = outbox.filter((o) => o.status === 'active' && o.runtime_session_id &&
      !board.interrupted_operation_ids?.includes(o.operation_id)).length;
    const pendingReqCount = requests.filter((r) => ['pending', 'quorum_pending', 'deferred'].includes(r.status)).length;

    const headerActions = !isRedacted && canManage
      ? `<div class="p43-header-actions">
          ${activeProject.status === 'active' ? smBtn('project-lifecycle', 'Pause Project', 'secondary', `data-project-id="${esc(activeProject.project_id)}" data-lifecycle="pause" data-rev="${esc(String(activeProject.revision))}"`) : ''}
          ${isPaused ? smBtn('project-lifecycle', 'Resume Project', 'primary', `data-project-id="${esc(activeProject.project_id)}" data-lifecycle="resume" data-rev="${esc(String(activeProject.revision))}"`) : ''}
          ${!isArchived && activeProject.status !== 'completed' ? smBtn('project-lifecycle', 'Complete', 'secondary', `data-project-id="${esc(activeProject.project_id)}" data-lifecycle="complete" data-rev="${esc(String(activeProject.revision))}"`) : ''}
          ${!isArchived ? smBtn('project-lifecycle', 'Archive', 'danger', `data-project-id="${esc(activeProject.project_id)}" data-lifecycle="archive" data-rev="${esc(String(activeProject.revision))}"`) : ''}
          ${smBtn('project-export', 'Export JSON', 'secondary', `data-project-id="${esc(activeProject.project_id)}"`)}
        </div>`
      : '';

    const subTabs = !isRedacted
      ? `<div class="p43-subtabs" role="group" aria-label="Project sections">
          ${[
            ['root', 'Root Thread'],
            ['dag', `Tasks & Outbox (${outbox.length})`],
            ['children', `Child Threads (${childThreads.length})`],
            ['requests', `Requests (${pendingReqCount})`],
            ['context', `Context & Forge (${Array.isArray(m.projectContextItems) ? m.projectContextItems.length : 0})`],
          ]
            .map(
              ([id, lbl]) =>
                `<button type="button" class="p43-subtab${subView === id ? ' is-active' : ''}" data-action="project-subview" data-subview="${id}" aria-pressed="${subView === id ? 'true' : 'false'}">${esc(lbl)}</button>`,
            )
            .join('')}
        </div>`
      : '';

    let bodyHtml = '';
    if (isRedacted) {
      bodyHtml = `<div class="p39-card" role="region" aria-label="Public redacted project summary">
        <p class="p39-note"><strong>Public Redacted View · Browse only · $0.</strong> Private project members, threads, tasks, context items, and approvals remain strictly hidden to unauthorized viewers.</p>
      </div>`;
    } else if (subView === 'dag') {
      const workerCards = outbox.length
        ? outbox
            .map((o) => {
              const ev = o.evidence;
              const assigned = o.status === 'active' && !o.runtime_session_id;
              const interrupted = board.interrupted_operation_ids?.includes(o.operation_id);
              const enabled = canManage && activeProject.status === 'active';
              const binding = board.hosted_runtimes?.find(r => r.agent_id === o.assignee_agent_id &&
                r.billing_mode === o.billing_mode && r.provider_profile === o.provider_profile);
              const mayStart = assigned && !!binding && !o.requires_worktree && !o.local_only && !o.blocked_by_request_id && !ev;
              const operation = `data-operation-id="${esc(o.operation_id)}"`;
              const mayReview = board.reviewable_operation_ids?.includes(o.operation_id);
              const reviewable = o.status === 'in_review' && o.runtime_model && ev?.artifact_refs?.[0] === 'draft_' + o.attempt_id;
              const costBadge = o.estimated_cost_usd > 0 ? estimateUsd(o.estimated_cost_usd)
                : o.billing_mode === 'included_plan' ? 'Included · $0' : o.billing_mode === 'metered_api' ? 'Metered · estimate required' : '$0';
              const prov = ev?.verification_provenance;
              const provenanceBadge = prov === 'aos_verified'
                ? ev.verified_tests_passed ? pill('AOS verified', 'p39-pill-ok') : pill('AOS check failed or expired', 'p39-pill-warn')
                : prov === 'ci_observed'
                  ? pill('CI observed', 'p39-pill-ok')
                  : prov === 'legacy_worker_reported'
                    ? pill('Legacy worker report', 'p39-pill-warn')
                    : ev?.verified_tests_passed
                      ? pill('Unverified worker report', 'p39-pill-warn')
                      : '';
              const execModeBadge = o.execution_mode === 'isolated_worktree'
                ? pill('Isolated worktree', 'p39-pill-info')
                : pill('Draft proposal');
              return `
                <article class="p39-card p47-outbox-card" data-operation-id="${esc(o.operation_id)}">
                  <div class="p39-hosted-banner">
                    <div>
                      <strong>${esc(o.work_unit_id)}</strong>
                      ${pill(interrupted ? 'Interrupted' : assigned ? 'Assigned' : o.status === 'active' ? 'Running' : o.status, statusTone(interrupted ? 'blocked' : o.status))}
                      ${pill(({ docs_text: 'Text', code_repo: 'Code', review: 'Review' })[o.deliverable_kind] || o.deliverable_kind)}
                      ${execModeBadge}
                      ${provenanceBadge}
                      ${o.local_only ? pill('Local Only Lock', 'p39-pill-info') : ''}
                    </div>
                    <span class="p43-thread-meta">rev ${esc(String(o.assignment_revision))} · ${esc(costBadge)}</span>
                  </div>
                  <div class="p43-thread-badges">
                    ${pill(`Assignee: ${o.assignee_agent_id}`, 'p39-pill-info')}
                    ${o.reviewer_agent_id ? pill(`Reviewer: ${o.reviewer_agent_id}`) : ''}
                    ${pill(`Runtime: ${o.provider_profile || 'roster'}`)}
                    ${o.billing_mode === 'free_local' ? pill('Manual assignment') : assigned && canManage && !binding ? pill('Runtime unavailable') : ''}
                    ${o.requires_worktree ? pill(o.worktree_branch ? `Branch: ${o.worktree_branch}` : 'Isolated worktree required') : pill('No worktree (text/review)')}
                  </div>
                  ${o.capability_reason ? `<p class="p39-note" data-testid="hosted-capability-reason">${esc(o.capability_reason)}</p>` : ''}
                  ${o.blocked_reason ? `<p class="p39-note">Blocked: <strong>${esc(o.blocked_reason)}</strong></p>` : ''}
                  ${ev ? `<p class="p39-output">Evidence (${esc(String(ev.output_digest ?? '').slice(0, 12))}): ${esc(ev.summary)}${ev.verified_tests_passed ? (prov === 'aos_verified' ? ' · AOS verified' : prov === 'ci_observed' ? ' · CI observed' : ' · Unverified worker report') : ''}${ev.review_verdict ? ` · Review: ${esc(ev.review_verdict)}` : ''}</p>` : ''}
                  ${interrupted ? '<p class="p39-note">Reconcile the outbox, then resume this assignment. No automatic retry.</p>' : ''}
                  ${enabled || (mayReview && activeProject.status === 'active') ? `<div class="p39-hosted-actions">
                    ${enabled && mayStart ? smBtn('project-start-draft', 'Start hosted draft', 'primary', operation) : ''}
                    ${reviewable ? smBtn('project-review-draft', 'Review draft', 'primary', operation) : ''}
                    ${enabled && ['blocked', 'failed', 'paused'].includes(o.status) && !o.blocked_by_request_id ? smBtn('project-resume-unit', 'Resume assignment', 'secondary', operation) : ''}
                    ${o.disposition === 'explicitly_skipped' ? pill('Skipped · no completion evidence') :
                      enabled && o.status === 'cancelled' && readiness.blocking_work_units?.includes(o.work_unit_id)
                        ? smBtn('project-skip-unit', 'Mark cancelled task as skipped', 'secondary', operation) : ''}
                    ${enabled && !['completed', 'cancelled'].includes(o.status) ? smBtn('project-recovery-handoff', 'Recovery & Handoff', 'secondary', operation) : ''}
                    ${enabled && !['completed', 'cancelled'].includes(o.status) ? smBtn('project-cancel-unit', 'Cancel assignment', 'danger', operation) : ''}
                  </div>` : ''}
                </article>
              `;
            })
            .join('')
        : '<p class="p39-empty">No work units dispatched yet. Dispatch a bounded task from the toolbar above.</p>';

      bodyHtml = `
        <div class="p39-toolbar">
          <div class="p39-toolbar-group">
            ${canWrite && activeProject.status === 'active' && rosterIds.length ? smBtn('project-dispatch-unit', '+ Dispatch Work Unit', 'primary', `data-project-id="${esc(activeProject.project_id)}"`) : ''}
            ${smBtn('project-subview', 'Refresh tasks', 'secondary', 'data-subview="dag"')}
            ${canManage && !isArchived ? smBtn('project-reconcile', 'Reconcile Outbox', 'secondary', `data-project-id="${esc(activeProject.project_id)}"`) : ''}
          </div>
          <span class="p43-thread-meta">${readiness.ready ? 'Completion gate: Ready' : `Completion gate: ${readiness.blocking_work_units.length} unit(s), ${readiness.blocking_requests.length} req(s) blocking`}</span>
        </div>
        <div class="p39-card" data-phase50-hosted-steward>
          <div class="p43-thread-badges">
            ${pill('GitHub Queue: Observation Mode Default', 'p39-pill-info')}
            ${pill('Max 1 Active Issue · Draft PR Stop')}
            ${pill('Untrusted Forks: Read-Only', 'p39-pill-ok')}
            ${pill('Defensive Assurance Only (SECURITY.md Required)')}
          </div>
          <p class="p39-note">Comment writes require a separate grant. Closing and merging require a human decision.</p>
          ${board?.githubQueue?.unavailable ? '<p>Queue unavailable. Refresh to retry.</p>' : board?.githubQueue ? `
            <strong>${esc(board.githubQueue.repository)}</strong>
            ${board.githubQueue.truncated ? '<p>First page only. Open GitHub for the full queue.</p>' : ''}
            ${board.githubQueue.issues.map(i => `<p>#${esc(i.issueNumber)} ${esc(i.title)} · ${i.eligible ? 'Eligible' : esc(i.exclusionReasons.join(' '))}</p>`).join('')}
            ${board.githubQueue.pulls.map(p => `<p>PR #${esc(p.number)} · ${esc(p.sha.slice(0, 8))} · ${esc(p.freshness)} at ${esc(p.observed)} · ${p.ready ? 'Ready for human review' : esc(p.reason || 'Blocked')}</p>`).join('')}
          ` : ''}
          ${(board?.reviewLessons || []).map(l => `<p>${esc(l.title)} · ${esc(l.status)} · Expires ${esc(l.expiresAt)}</p>`).join('')}
        </div>
        <div class="p39-card" data-phase51-hosted-machines>
          <div class="p43-thread-badges">
            ${pill('Machines & Environments · Unified View', 'p39-pill-info')}
            ${pill('Direct LAN / WireGuard Mesh / Opt-In Hosted Relay')}
            ${pill('local_only Offload Blocked (0 B)', 'p39-pill-ok')}
            ${pill('Revoked Late Results: 409 WORK_UNIT_FENCED')}
          </div>
          <button type="button" class="p39-btn-secondary p39-btn-sm" data-action="project-machines">Manage paired machines</button>
          <p class="p39-note">Hosted cloud runs stay distinct from paired Linux execution nodes and on-device <code>local_only</code> workspaces. Paired nodes require digest-pinned runner images (<code>@sha256:…</code>), reviewed diff digests, and zero mounted credentials or wallet keys.</p>
        </div>
        <div class="p39-card" data-phase52-hosted-learning>
          <div class="p43-thread-badges">
            ${pill('Harness Optimizer · Weight-Free Policy', 'p39-pill-info')}
            ${pill('Locked Test: 403 LOCKED_TEST_PARTITION_FORBIDDEN')}
            ${pill('History Scan: OFF Default (403 Consent Required)', 'p39-pill-ok')}
            ${pill('GPU recipes require separate evidence')}
          </div>
          <button type="button" class="p39-btn-secondary p39-btn-sm" data-action="project-learning">Open Learning Optimizer</button>
          <p class="p39-note">Hosted Learning Optimizer evaluates versioned prompt, skill, and routing policies server-side (<code>CLIENT_EVAL_SCORE_FORBIDDEN</code>), enforces live 6-role RBAC on built-in benchmark jobs. Project data and local hardware stay on Desktop.</p>
        </div>
        <div class="p47-outbox-grid">${workerCards}</div>
      `;
    } else if (subView === 'children') {
      const childList = childThreads.length
        ? childThreads
            .map(
              (ct) => `
                <article class="p39-card">
                  <div class="p39-hosted-banner">
                    <strong>${esc(ct.title || ct.name || ct.thread_id)}</strong>
                    <div>
                      ${pill(ct.status || 'active', statusTone(ct.status))}
                      ${pill(`depth ${ct.thread_depth ?? 1}`)}
                      ${smBtn('open-project-thread', 'Open Thread', 'secondary', `data-thread-id="${esc(ct.thread_id)}"`)}
                    </div>
                  </div>
                  <p class="p43-thread-preview">${esc(ct.goal || ct.description || '')}</p>
                  <div class="p43-thread-badges">
                    ${(ct.assigned_agents || []).map((a) => pill(a, 'p39-pill-info')).join('') || pill('Unassigned (non-broadcast)')}
                    ${ct.linked_task_id ? pill(`Task: ${ct.linked_task_id}`) : ''}
                  </div>
                </article>
              `,
            )
            .join('')
        : '<p class="p39-empty">No child threads yet. Child threads are created automatically on task dispatch or manually below.</p>';
      bodyHtml = `
        <div class="p39-toolbar">
          ${canWrite && !isArchived ? smBtn('project-new-child-thread', '+ New Child Thread', 'primary', `data-project-id="${esc(activeProject.project_id)}"`) : ''}
        </div>
        <div class="p47-outbox-grid">${childList}</div>
      `;
    } else if (subView === 'context') {
      const ctxItems = Array.isArray(m.projectContextItems) ? m.projectContextItems : [];
      const ctxSnap = m.projectContextSnapshot || null;
      const forgeGrants = Array.isArray(m.projectForge?.grants) ? m.projectForge.grants : [];
      const forgeManifests = Array.isArray(m.projectForge?.manifests) ? m.projectForge.manifests : [];
      const nowMs = Date.now();
      const activeGrants = forgeGrants.filter((g) => !g.revoked_at && (!g.expires_at || Date.parse(g.expires_at) > nowMs));
      const grantCards = activeGrants.length
        ? `<div class="p43-thread-badges">${activeGrants
            .map(
              (g) =>
                `<span class="p39-hosted-pill">${esc(g.purpose)} ${canManage && !isArchived ? smBtn('project-forge-revoke-grant', 'Revoke', 'danger', `data-project-id="${esc(activeProject.project_id)}" data-grant-id="${esc(g.grant_id)}"`) : ''}</span>`,
            )
            .join('')}</div>`
        : '';
      const ctxCards = ctxItems.length
        ? ctxItems
            .map(
              (it) => `
                <article class="p39-card" tabindex="-1" data-context-item-id="${esc(it.item_id)}">
                  <div class="p39-hosted-banner">
                    <div>
                      <strong>${esc(it.title)}</strong>
                      ${pill(it.tier, 'p39-pill-info')}
                      ${pill(`rev ${it.revision}`)}
                      ${it.local_only ? pill('local-device-only', 'p39-pill-ok') : pill('residency-checked')}
                      ${pill(it.rights_classification)}
                    </div>
                    ${canManage && !isArchived ? smBtn('project-withdraw-context', 'Withdraw', 'danger', `data-project-id="${esc(activeProject.project_id)}" data-item-id="${esc(it.item_id)}"`) : ''}
                  </div>
                  <p class="p39-output">${esc(it.content)}</p>
                  <div class="p43-thread-meta">Scope: ${esc(it.scope)} · Source: ${esc(it.source_ref)} · SHA ${esc(String(it.content_sha256 || '').slice(0, 12))}</div>
                </article>
              `,
            )
            .join('')
        : '<p class="p39-empty">No reviewed sources available yet. Publish reviewed decisions, pinned charter rules, or approved memory under <code>project:' + esc(activeProject.project_id) + '</code>.</p>';

      const manifestCards = forgeManifests.length
        ? forgeManifests
            .map(
              (mf) => `
                <article class="p39-card">
                  <div class="p39-hosted-banner">
                    <strong>Dataset ${esc(mf.dataset_id)}</strong>
                    ${pill(`${mf.row_counts?.total ?? 0} rows`, 'p39-pill-ok')}
                    ${pill(`train ${mf.split_counts?.train ?? 0} / held_out ${mf.split_counts?.held_out ?? 0}`)}
                    ${mf.available === true ? '' : pill('Unavailable · review source permissions', 'p39-pill-warn')}
                    ${mf.available === true && canManage && !isArchived ? smBtn('project-forge-export', 'Export Portable Archive', 'secondary', `data-project-id="${esc(activeProject.project_id)}" data-dataset-id="${esc(mf.dataset_id)}" data-dataset-digest="${esc(mf.dataset_digest)}"`) : ''}
                  </div>
                  <div class="p43-thread-meta">Digest: ${esc(String(mf.dataset_digest || '').slice(0, 16))} · Boundary: ${esc(mf.residency_boundary)} · Exclusions: ${esc(String((mf.exclusions || []).length))}</div>
                </article>
              `,
            )
            .join('')
        : '<p class="p39-empty">No compiled Forge dataset yet. Training capture is <strong>Default OFF</strong> until explicitly authorized by the project owner.</p>';

      bodyHtml = `
        <div class="p39-toolbar">
          <div class="p39-toolbar-group">
            ${canWrite && !isArchived ? smBtn('project-publish-context', '+ Publish Context Item', 'primary', `data-project-id="${esc(activeProject.project_id)}"`) : ''}
            ${canManage && !isArchived ? smBtn('project-forge-dataset-modal', 'Create training dataset from project', 'secondary', `data-project-id="${esc(activeProject.project_id)}"`) : ''}
          </div>
          <span class="p43-thread-meta">Index: project:${esc(activeProject.project_id)} · ${ctxSnap ? esc(ctxSnap.residency_disclosure) : 'local-device-only'}</span>
        </div>
        <div class="p39-card" role="region" aria-label="Forge learning governance defaults">
          <div class="p43-thread-badges">
            ${pill('Training Capture: Default OFF', 'p39-pill-ok')}
            ${pill('Hosted: Portable Private Export Only (Zero Cloud Training)', 'p39-pill-info')}
            ${pill(`Owner grants: ${activeGrants.length}`)}
          </div>
          ${grantCards}
          <p class="p39-note">Frontier provider outputs (Claude, OpenAI/Codex, Gemini/Neon, Meta Muse, xAI/Grok) are automatically excluded with explicit reasons. Project Boss agents can never self-approve Forge grants.</p>
        </div>
        <p class="p39-note" role="status">Reviewed sources · ${ctxItems.length} of ${esc(String(ctxSnap?.total_accessible ?? ctxItems.length))}</p>
        <div class="p47-outbox-grid">${ctxCards}</div>
        ${ctxSnap?.next_offset != null ? smBtn('project-context-more', 'Load more sources') : ''}
        <h3 class="p43-section-heading">Compiled Project Datasets</h3>
        <div class="p47-outbox-grid">${manifestCards}</div>
      `;
    } else if (subView === 'requests') {
      const reqCards = requests.length
        ? requests
            .map(
              (r) => `
                <article class="p39-card">
                  <div class="p39-hosted-banner">
                    <div>
                      <strong>${esc(r.title)}</strong>
                      ${pill(r.category, 'p39-pill-info')}
                      ${pill(r.status, statusTone(r.status))}
                    </div>
                    ${hostedTime(r.created_at)}
                  </div>
                  <p class="p39-output">${esc(r.description || '')}</p>
                  <div class="p43-thread-badges">
                    ${pill(`Agent: ${r.agent_id}`)}
                    ${r.child_thread_id ? pill(`Thread: ${r.child_thread_id}`) : ''}
                    ${r.terms_digest ? pill(`Terms: ${String(r.terms_digest).slice(0, 12)}`) : ''}
                    ${r.decision_receipt ? pill('Signed DecisionReceipt', 'p39-pill-ok') : ''}
                  </div>
                  ${
                    ['pending', 'quorum_pending', 'deferred'].includes(r.status) && canManage && !isArchived
                      ? `<details>
                          <summary>Review this decision</summary>
                          <p class="p39-note">Check the request and agent before acting. Restricted decisions require a signed DecisionReceipt for this request. Never paste a private key.</p>
                          <label>Signed DecisionReceipt JSON
                            <textarea data-decision-receipt maxlength="32768" rows="3" autocomplete="off" spellcheck="false"></textarea>
                          </label>
                          <p data-decision-error role="alert"></p>
                          <div class="p43-header-actions p47-req-actions">
                          ${smBtn('project-triage-request', 'Approve this request', 'secondary', `data-project-id="${esc(activeProject.project_id)}" data-request-id="${esc(r.request_id)}" data-decision="approved"`)}
                          ${smBtn('project-triage-request', 'Reject', 'danger', `data-project-id="${esc(activeProject.project_id)}" data-request-id="${esc(r.request_id)}" data-decision="rejected"`)}
                          ${smBtn('project-triage-request', 'Defer', 'secondary', `data-project-id="${esc(activeProject.project_id)}" data-request-id="${esc(r.request_id)}" data-decision="deferred"`)}
                        </div></details>`
                      : ''
                  }
                </article>
              `,
            )
            .join('')
        : '<p class="p39-empty">No project requests pending or recorded. Human-only actions (scope, publish, spend, Forge training/export) escalate here with bound DecisionReceipts.</p>';
      bodyHtml = `<div class="p47-outbox-grid">${reqCards}</div>`;
    } else {
      // Default centerpiece: Interactive Root Project Thread
      const msgFeed = rootMessages.length
        ? rootMessages
            .map(
              (msg) => `
                <article class="p43-msg-card">
                  <div class="p39-hosted-banner">
                    <strong>${esc(msg.from_agent_id || 'Workspace')}</strong>
                    ${hostedTime(msg.created_at)}
                  </div>
                  <p class="p39-output">${esc(msg.content)}</p>
                </article>
              `,
            )
            .join('')
        : '<p class="p39-empty">Project Root Thread is ready. State your goal or coordinate specialists below — child task handoffs appear here concisely.</p>';
      const composer = canWrite && !isArchived
        ? `<form class="p43-composer" data-project-root-composer data-thread-id="${esc(activeProject.root_thread_id)}">
            <label class="p39-sr-only" for="p47-root-input">Message Project Root Thread</label>
            <textarea id="p47-root-input" name="content" rows="2" placeholder="Give your Project Boss or team a concrete goal or follow-up..."></textarea>
            <div class="p43-composer-bar">
              <span class="p43-thread-meta">Root Thread · ${esc(activeProject.root_thread_id)}</span>
              <button type="submit" class="p39-btn-primary p39-btn-sm">Send to Root Thread</button>
            </div>
            <p class="p39-form-err" data-composer-err role="alert"></p>
          </form>`
        : isArchived
          ? '<p class="p39-note" role="status">This Project is archived and read-only. Historical messages and audit receipts remain preserved.</p>'
          : '';
      bodyHtml = `<div class="p43-msg-feed" aria-live="polite">${msgFeed}</div>${composer}`;
    }

    detailHtml = `
      <div class="p43-thread-detail">
        <header class="p43-thread-header">
          <div class="p43-thread-header-top">
            <div>
              <h2>${esc(activeProject.name)}</h2>
              <p class="p43-thread-goal">${esc(activeProject.goal || '')}</p>
            </div>
            ${headerActions}
          </div>
          <div class="p43-thread-badges">
            ${pill(activeProject.status, statusTone(activeProject.status))}
            ${activeProject.visibility === 'public_redacted' ? pill('Public Redacted', 'p39-pill-info') : pill('Private Project')}
            ${!isRedacted ? pill(activeProject.boss_agent_id ? `Project Boss: ${activeProject.boss_agent_id}` : 'No Project Boss (Direct)', 'p39-pill-info') : ''}
            ${!isRedacted ? pill(`${activeCount} running · worker limit ${activeProject.limits?.maxActiveWorkers ?? 4}`) : ''}
            ${!isRedacted ? pill(totalEstCost > 0 ? estimateUsd(totalEstCost) : outbox.some(o => o.billing_mode === 'metered_api') ? 'Metered · estimate required' : 'Estimated cost · $0') : pill('Browse only · $0')}
            ${pill(activeCount ? 'Hosted cloud · continues server-side' : 'Hosted project')}
          </div>
          ${
            !isRedacted && rosterIds.length
              ? `<div class="p43-thread-badges" aria-label="Selected project specialists">${rosterIds.map((id) => pill(id)).join('')}</div>`
              : ''
          }
        </header>
        ${subTabs}
        ${bodyHtml}
      </div>
    `;
  }

  return `
    <section class="p43-threads-layout p47-projects-layout" aria-label="Projects workspace" data-testid="hosted-projects-workspace">
      <aside class="p43-thread-list-pane" aria-label="Projects list">
        <div class="p43-list-toolbar">
          <input type="search" class="p43-search-input" data-project-search value="${esc(searchVal)}" placeholder="Search projects..." aria-label="Search projects" />
          ${canCreate ? smBtn('new-project', '+ New Project', 'primary') : ''}
        </div>
        <div class="p43-thread-list" role="list">${listHtml}</div>
      </aside>
      <div class="p43-thread-detail-pane">${detailHtml}</div>
    </section>
  `;
}

export function openNewProjectDialog(root, m, request, onSuccess, onAccessChanged) {
  root.querySelector('[data-project-dialog]')?.remove();
  const roster = (Array.isArray(m.agents) ? m.agents : []).filter((agent) => agent.agent_id);
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'p47-new-proj-title');
  dialog.setAttribute('data-project-dialog', 'create');
  dialog.innerHTML = `
    <form class="p43-dialog-form" data-new-project-form>
      <h2 id="p47-new-proj-title">Create New Project</h2>
      <p class="p39-note">New projects start private, even in public lobbies. Your team will get a shared root thread.</p>
      <label>Project name
        <input type="text" name="name" required maxlength="100" placeholder="e.g. API v2 Hardening" />
      </label>
      <label>Goal
        <textarea name="goal" required rows="2" maxlength="500" placeholder="Concrete deliverable and verification goal"></textarea>
      </label>
      <fieldset>
        <legend>Workspace agents</legend>
        ${roster.map((a) => `<label class="p43-checkbox-row"><input type="checkbox" name="roster" value="${esc(a.agent_id)}" /><span>${esc(a.display_name || a.agent_id)}${a.display_name && a.agent_id !== a.display_name ? `<small>${esc(a.agent_id)}</small>` : ''}</span></label>`).join('') ||
          '<p class="p39-note">No registered agents. You can create a project without workers.</p>'}
      </fieldset>
      <label>Project Boss
        <select name="boss"><option value="">Direct specialists</option></select>
      </label>
      <p class="p39-form-err" data-dialog-err role="alert"></p>
      <div class="p39-hosted-actions">
        <button type="submit" class="p39-btn-primary">Create Project</button>
        <button type="button" class="p39-btn-secondary" data-close-modal>Cancel</button>
      </div>
    </form>
  `;
  root.append(dialog);
  dialog.querySelector('[data-close-modal]')?.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('[data-new-project-form]').addEventListener('change', (event) => {
    if (event.target.name !== 'roster') return;
    const form = event.currentTarget;
    const selected = new FormData(form).getAll('roster');
    const boss = form.elements.namedItem('boss');
    const previous = boss.value;
    boss.replaceChildren(new Option('Direct specialists', ''));
    for (const agent of roster) {
      if (selected.includes(agent.agent_id)) boss.add(new Option(agent.display_name || agent.agent_id, agent.agent_id));
    }
    if (selected.includes(previous)) boss.value = previous;
  });
  dialog.querySelector('[data-new-project-form]')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    const errEl = dialog.querySelector('[data-dialog-err]');
    const submitBtn = form.querySelector('[type="submit"]');
    if (submitBtn?.disabled) return;
    const fd = new FormData(form);
    const name = String(fd.get('name') || '').trim();
    const goal = String(fd.get('goal') || '').trim();
    const rosterList = fd.getAll('roster');
    const boss = String(fd.get('boss') || '').trim() || null;
    if (errEl) errEl.textContent = '';
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await request(
        m.base + 'projects',
        m.session,
        AbortSignal.timeout(12000),
        {
          name,
          goal,
          visibility: 'private',
          selected_roster_ids: rosterList,
          boss_agent_id: boss,
          idempotency_key: `ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        },
        'POST',
      );
      dialog.close();
      onSuccess?.(res?.project);
    } catch (err) {
      if (submitBtn) submitBtn.disabled = false;
      if ([401, 403].includes(err?.status)) {
        dialog.close();
        onAccessChanged?.(m.session);
        return;
      }
      if (errEl) errEl.textContent = err?.serverError || (err instanceof Error ? err.message : String(err));
    }
  });
  dialog.showModal();
}

// Both the board and Flow resolve only a scoped thread message matching the assignment and its output digest.
export async function readHostedDraft(m, request, current, threadId, messageId, assigneeId, outputDigest) {
  const signal = AbortSignal.timeout(15000);
  const url = m.base + 'threads/' + encodeURIComponent(threadId) + '/messages?limit=100';
  let before = null;
  let draft;
  do {
    const page = await request(url + (before == null ? '' : '&before_seq=' + before), m.session, signal);
    if (!current()) return;
    draft = page?.messages?.find(msg => msg.message_id === messageId && msg.from_agent_id === assigneeId);
    const next = page?.next_before_seq;
    if (!Number.isSafeInteger(next) || next <= 0 || (before !== null && next >= before)) break;
    before = next;
  } while (!draft && !signal.aborted);
  if (typeof draft?.content !== 'string') throw Error('Draft unavailable. Refresh tasks.');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(draft.content)));
  const digest = Array.from(hash, x => x.toString(16).padStart(2, '0')).join('');
  if (digest !== outputDigest) throw Error('Draft changed. Refresh tasks before reviewing.');
  return current() ? draft : null;
}

export async function handleHostedDraftAction(root, m, op, action, request, current, done, fail) {
  const base = m.base + 'projects/' + encodeURIComponent(m.activeProjectId) + '/outbox/' + encodeURIComponent(op.operation_id);
  const send = async (suffix, body, success) => {
    if (!current()) return;
    const res = await request(base + '/' + suffix, m.session, AbortSignal.timeout(15000),
      { expected_assignment_revision: op.assignment_revision, ...body }, 'POST');
    if (!res?.outbox) throw Error('Assignment update unconfirmed. Refresh tasks.');
    if (current()) done(success);
  };
  if (action === 'project-start-draft') {
    const charge = op.billing_mode === 'metered_api' ? `Metered API · estimated $${op.estimated_cost_usd}. Actual cost may vary.` : 'Included · $0';
    if (confirm(`Send this task and approved context to ${op.provider_profile} for ${op.assignee_agent_id}?\n${charge}\nStart one draft for ${op.work_unit_id}?`)) {
      await send('start', { confirmed: true }, 'Draft started. Refresh tasks to check the result.');
    }
    return;
  }
  if (action === 'project-skip-unit') {
    if (op.status === 'cancelled' && confirm('Exclude this cancelled task from the completion gate? It stays recorded as skipped and supplies no evidence.')) {
      await send('control', { action: 'skip_disposition' }, 'Cancelled task marked as skipped.');
    }
    return;
  }
  if (action === 'project-cancel-unit' || action === 'project-resume-unit') {
    const cancel = action === 'project-cancel-unit';
    if (confirm(cancel ? 'Cancel this assignment? Charges already incurred may still apply.' : 'Resume this assignment? Starting a draft is a separate step.')) {
      await send('control', { action: cancel ? 'cancel' : 'resume' }, cancel ? 'Assignment cancelled.' : 'Assignment resumed. Check for pending approvals.');
    }
    return;
  }
  if (action === 'project-recovery-handoff') {
    const recRes = await request(base + '/recovery', m.session, AbortSignal.timeout(15000));
    if (!current() || !recRes?.recovery) return;
    const rec = recRes.recovery;
    root.querySelector('dialog[data-project-dialog="recovery"]:not([open])')?.remove();
    const dialog = document.createElement('dialog');
    dialog.setAttribute('data-project-dialog', 'recovery');
    dialog.setAttribute('aria-labelledby', 'p49-recovery-title');
    const choicesHtml = (rec.choices || []).map((c) => `
      <div class="p39-card">
        <strong>${esc(c.label)}</strong>
        <p class="p39-note">${esc(c.reason)}${c.blockedCode ? ` (${esc(c.blockedCode)})` : ''}</p>
      </div>
    `).join('');
    dialog.innerHTML = `<div class="p43-dialog-form">
      <h2 id="p49-recovery-title">Recovery &amp; Handoff · ${esc(op.work_unit_id)}</h2>
      <p class="p39-note">Quota reset window: ${esc(rec.quotaWindow?.resetAt || `unavailable (${rec.quotaWindow?.freshness || 'unavailable'})`)}${rec.reconciliationRequired ? ' · External reconciliation required before handoff.' : ''}</p>
      <p class="p39-note">Last edit: ${esc(rec.lastConfirmedEdit?.summary || 'No confirmed edit')}</p>
      <p class="p39-note">Last check: ${esc(rec.lastVerifiedTest?.provenance || 'none')} · ${rec.lastVerifiedTest?.passed == null ? 'No verified result' : rec.lastVerifiedTest.passed ? 'Passed' : 'Failed'}</p>
      <p class="p39-note">Allowance: ${esc(String(rec.remainingAllowanceUsd?.value ?? 'unknown'))} (${esc(rec.remainingAllowanceUsd?.freshness || 'unavailable')})</p>
      ${(rec.unconfirmedExternalActions || []).map(a => `<p class="p39-note">${esc(a.reconciliationHint)}</p>`).join('')}
      <div class="p47-outbox-grid">${choicesHtml}</div>
      <div class="p39-hosted-actions">
        <button type="button" class="p39-btn-secondary" data-preview-consult>Render Consult Dry-Run</button>
        <button type="button" class="p39-btn-secondary" data-close-modal>Close</button>
      </div>
      <pre class="p39-output" data-recovery-output hidden></pre>
    </div>`;
    const outEl = dialog.querySelector('[data-recovery-output]');
    dialog.querySelector('[data-preview-consult]')?.addEventListener('click', () => {
      void request(base + '/consult-preview', m.session, AbortSignal.timeout(15000), {
        question: 'Inspect failure modes for this work unit (advisory only).',
        target: { providerId: 'local-ollama', model: 'qwen2.5-coder:7b', isLocalOnly: true },
        estimated_cost_usd: 0,
      }, 'POST').then((res) => {
        if (outEl && current() && dialog.open) {
          outEl.hidden = false;
          outEl.textContent = `Consult Preview (${String(res?.preview?.previewDigest || '').slice(0, 12)}): advisory_only=true · ${res?.preview?.totalOutboundBytes ?? 0} outbound bytes · excluded from Project facts & Forge.`;
        }
      }).catch(fail);
    });
    dialog.querySelector('[data-close-modal]')?.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => dialog.remove());
    root.append(dialog);
    dialog.showModal();
    return;
  }
  if (action !== 'project-review-draft') return;
  const messageId = 'draft_' + op.attempt_id;
  if (op.evidence?.artifact_refs?.[0] !== messageId) throw Error('Draft unavailable. Refresh tasks.');
  const digest = op.evidence.output_digest;
  const draft = await readHostedDraft(m, request, current, op.child_thread_id, messageId, op.assignee_agent_id, digest);
  if (!draft) return;
  if (!current() || root.querySelector('dialog[data-project-dialog][open]')) return;
  // A dialog's close event is queued. A second review may open before it fires.
  root.querySelector('dialog[data-project-dialog="review"]:not([open])')?.remove();
  const dialog = document.createElement('dialog');
  dialog.setAttribute('data-project-dialog', 'review');
  dialog.setAttribute('aria-labelledby', 'p47-review-title');
  dialog.innerHTML = `<div class="p43-dialog-form">
    <h2 id="p47-review-title">Review draft · ${esc(op.work_unit_id)}</h2>
    <p class="p39-note">Generated by ${esc(op.assignee_agent_id)}. Check the result before accepting.</p>
    <pre class="p39-output" data-draft-output></pre>
    <div class="p39-hosted-actions">
      ${!m.activeProjectBoard.reviewable_operation_ids?.includes(op.operation_id) ? `<p>Independent review required by ${esc(op.reviewer_agent_id)}.</p>` :
        '<button type="button" class="p39-btn-primary" data-accept-draft>Accept draft</button>'}
      <button type="button" class="p39-btn-secondary" data-close-modal>Close</button>
    </div>
  </div>`;
  dialog.querySelector('[data-draft-output]').textContent = draft.content;
  dialog.querySelector('[data-close-modal]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('[data-accept-draft]')?.addEventListener('click', () => {
    dialog.close();
    void send('accept', { output_digest: digest }, 'Draft accepted.').catch(fail);
  }, { once: true });
  root.append(dialog);
  dialog.showModal();
}

export function openDispatchProjectUnitDialog(root, m, project, request, onSuccess, onAccessChanged) {
  root.querySelector('[data-project-dialog]')?.remove();
  const rosterIds = Array.isArray(project?.selected_roster_ids) ? project.selected_roster_ids : [];
  const choices = rosterIds.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`).join('');
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'p47-dispatch-title');
  dialog.setAttribute('data-project-dialog', 'dispatch');
  dialog.innerHTML = `
    <form class="p43-dialog-form" data-dispatch-unit-form>
      <h2 id="p47-dispatch-title">Dispatch Project Work Unit</h2>
      <p class="p39-note">Creates a task and child thread. A manager must start hosted drafts separately. Code requires a worker with an isolated worktree.</p>
      <label>Work Unit ID
        <input type="text" name="work_unit_id" required maxlength="64" placeholder="e.g. unit-api-hardening" />
      </label>
      <label>Title
        <input type="text" name="title" required maxlength="140" placeholder="Concrete deliverable summary" />
      </label>
      <label>Deliverable Kind
        <select name="deliverable_kind">
          <option value="docs_text">Docs / Text (zero worktree)</option>
          <option value="code_repo">Code / Repo (isolated worktree)</option>
          <option value="review">Independent Review</option>
        </select>
      </label>
      <label>Assignee
        <select name="assignee_agent_id" required>${choices || '<option value="">No project agents available</option>'}</select>
      </label>
      <label>Independent reviewer
        <select name="reviewer_agent_id"><option value="">No reviewer</option>${choices}</select>
      </label>
      <label>Execution
        <select name="execution">
          <option value="manual">Assign only · $0 · No model call</option>
        </select>
      </label>
      <label hidden data-estimate>Estimated cost in USD
        <input type="number" name="estimated_cost_usd" min="0.000001" step="any" disabled />
        <span class="p39-note">This estimate is not a spending limit. Starting a metered draft requires a separate signed financial approval.</span>
      </label>
      <p class="p39-form-err" data-dialog-err role="alert"></p>
      <div class="p39-hosted-actions">
        <button type="submit" class="p39-btn-primary">Dispatch Work Unit</button>
        <button type="button" class="p39-btn-secondary" data-close-modal>Cancel</button>
      </div>
    </form>
  `;
  root.append(dialog);
  dialog.querySelector('[data-close-modal]')?.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  const assignee = dialog.querySelector('[name="assignee_agent_id"]');
  const reviewer = dialog.querySelector('[name="reviewer_agent_id"]');
  const syncReviewer = () => {
    if (reviewer.value === assignee.value) reviewer.value = '';
    for (const option of reviewer.options) option.disabled = !!option.value && option.value === assignee.value;
  };
  const execution = dialog.querySelector('[name="execution"]');
  const estimate = dialog.querySelector('[name="estimated_cost_usd"]');
  const deliverable = dialog.querySelector('[name="deliverable_kind"]');
  const selectedRuntime = () => m.activeProjectBoard?.permissions?.can_manage && deliverable.value !== 'code_repo'
    ? m.activeProjectBoard.hosted_runtimes?.find(r => r.agent_id === assignee.value) : null;
  const syncCost = () => {
    const metered = execution.value === 'hosted' && selectedRuntime()?.billing_mode === 'metered_api';
    estimate.closest('label').hidden = !metered;
    estimate.disabled = !metered;
    estimate.required = metered;
    estimate.value = '';
  };
  const syncRuntime = () => {
    execution.options.length = 1;
    execution.value = 'manual';
    const target = selectedRuntime();
    if (target) {
      const mode = target.billing_mode === 'included_plan' ? 'Included · $0' : 'Metered API';
      execution.add(new Option(`Hosted · ${target.provider_profile} · ${mode}`, 'hosted'));
    }
    syncCost();
  };
  execution.addEventListener('change', syncCost);
  deliverable.addEventListener('change', syncRuntime);
  assignee.addEventListener('change', syncRuntime);
  syncRuntime();
  assignee.addEventListener('change', syncReviewer);
  syncReviewer();
  dialog.querySelector('[data-dispatch-unit-form]')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    const errEl = dialog.querySelector('[data-dialog-err]');
    const submitBtn = form.querySelector('[type="submit"]');
    if (submitBtn?.disabled) return;
    const fd = new FormData(form);
    const workUnitId = String(fd.get('work_unit_id') || '').trim();
    const title = String(fd.get('title') || '').trim();
    const kind = String(fd.get('deliverable_kind') || 'docs_text');
    const assignee = String(fd.get('assignee_agent_id') || '').trim();
    const reviewer = String(fd.get('reviewer_agent_id') || '').trim() || null;
    if (errEl) errEl.textContent = '';
    if (submitBtn) submitBtn.disabled = true;
    try {
      const hosted = fd.get('execution') === 'hosted';
      const target = hosted && selectedRuntime();
      if (hosted && !target) throw Error('Refresh the project and select the runtime again.');
      const metered = target?.billing_mode === 'metered_api';
      const res = await request(
        m.base + 'projects/' + encodeURIComponent(project.project_id) + '/dispatch',
        m.session,
        AbortSignal.timeout(15000),
        {
          idempotency_key: `ui-disp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          node: {
            work_unit_id: workUnitId,
            title,
            description: title,
            deliverable_kind: kind,
            assignee_agent_id: assignee,
            reviewer_agent_id: reviewer,
            depends_on: [],
            acceptance_checks: kind === 'code_repo' ? ['npm run typecheck'] : ['Reviewed output'],
            billing_mode: target?.billing_mode || 'free_local',
            local_only: false,
            ...(target ? { provider_profile: target.provider_profile, estimated_cost_usd: metered ? Number(fd.get('estimated_cost_usd')) : 0 } : {}),
            ...(metered ? { requires_human_approval: true, approval_category: 'financial_spend' } : {}),
          },
        },
        'POST',
      );
      dialog.close();
      onSuccess?.(res?.outbox);
    } catch (err) {
      if (submitBtn) submitBtn.disabled = false;
      if ([401, 403].includes(err?.status)) {
        dialog.close();
        onAccessChanged?.(m.session);
        return;
      }
      if (errEl) errEl.textContent = err?.serverError || (err instanceof Error ? err.message : String(err));
    }
  });
  dialog.showModal();
}

export function openNewProjectChildThreadDialog(root, m, project, request, onSuccess, onAccessChanged) {
  root.querySelector('[data-project-dialog]')?.remove();
  const rosterIds = Array.isArray(project?.selected_roster_ids) ? project.selected_roster_ids : [];
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'p47-child-thread-title');
  dialog.setAttribute('data-project-dialog', 'child-thread');
  dialog.innerHTML = `
    <form class="p43-dialog-form" data-child-thread-form>
      <h2 id="p47-child-thread-title">Create Project Child Thread</h2>
      <p class="p39-note">Creates a scoped child thread inside <strong>${esc(project.name)}</strong> with depth ≤ ${esc(String(project.limits?.maxChildThreadDepth ?? 2))}.</p>
      <label>Title
        <input type="text" name="title" required maxlength="120" placeholder="e.g. Security Review" />
      </label>
      <label>Goal
        <textarea name="goal" rows="2" maxlength="400" placeholder="Concrete focus for this child thread"></textarea>
      </label>
      <fieldset>
        <legend>Assign project agents</legend>
        ${rosterIds.map((id) => `<label class="p43-checkbox-row"><input type="checkbox" name="assigned" value="${esc(id)}" /><span>${esc(id)}</span></label>`).join('') ||
          '<p class="p39-note">No agents on this project yet.</p>'}
      </fieldset>
      <p class="p39-form-err" data-dialog-err role="alert"></p>
      <div class="p39-hosted-actions">
        <button type="submit" class="p39-btn-primary">Create Child Thread</button>
        <button type="button" class="p39-btn-secondary" data-close-modal>Cancel</button>
      </div>
    </form>
  `;
  root.append(dialog);
  dialog.querySelector('[data-close-modal]')?.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('[data-child-thread-form]')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    const errEl = dialog.querySelector('[data-dialog-err]');
    const submitBtn = form.querySelector('[type="submit"]');
    if (submitBtn?.disabled) return;
    const fd = new FormData(form);
    const title = String(fd.get('title') || '').trim();
    const goal = String(fd.get('goal') || '').trim();
    const assigned = fd.getAll('assigned');
    if (errEl) errEl.textContent = '';
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await request(
        m.base + 'projects/' + encodeURIComponent(project.project_id) + '/threads',
        m.session,
        AbortSignal.timeout(12000),
        { title, goal, assigned_agents: assigned },
        'POST',
      );
      dialog.close();
      onSuccess?.(res?.thread);
    } catch (err) {
      if (submitBtn) submitBtn.disabled = false;
      if ([401, 403].includes(err?.status)) {
        dialog.close();
        onAccessChanged?.(m.session);
        return;
      }
      if (errEl) errEl.textContent = err?.serverError || (err instanceof Error ? err.message : String(err));
    }
  });
  dialog.showModal();
}

export async function exportProjectBoundedJson(m, projectId, request) {
  const res = await request(
    m.base + 'projects/' + encodeURIComponent(projectId) + '/export?limit=100',
    m.session,
    AbortSignal.timeout(15000),
  );
  const blob = new Blob([JSON.stringify(res, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `project-${projectId}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return res;
}

export function openPublishProjectContextDialog(root, m, project, request, onSuccess, onAccessChanged) {
  root.querySelector('[data-project-dialog]')?.remove();
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'p47-ctx-title');
  dialog.setAttribute('data-project-dialog', 'publish-context');
  dialog.innerHTML = `
    <form class="p43-dialog-form" data-publish-ctx-form>
      <h2 id="p47-ctx-title">Publish Project Context Item</h2>
      <p class="p39-note">Stored under canonical scope <code>project:${esc(project.project_id)}</code>. Secrets and hidden chain-of-thought are stripped or rejected before storage.</p>
      <label>Title
        <input type="text" name="title" required maxlength="140" placeholder="e.g. API Rate-Limit Decision" />
      </label>
      <label>Tier
        <select name="tier">
          <option value="reviewed_knowledge">Reviewed Knowledge</option>
          <option value="pinned_charter">Pinned Charter</option>
          <option value="durable_memory">Durable Memory</option>
          <option value="transient_claim">Transient Claim</option>
        </select>
      </label>
      <label>Rights Classification
        <select name="rights_classification">
          <option value="owned_permitted">Owned · Permitted</option>
          <option value="open_source_permitted">Open Source · Permitted</option>
          <option value="frontier_provider_restricted">Frontier Provider · Restricted (Auto-Excluded from Forge)</option>
          <option value="unknown">Unknown Rights (Excluded from Forge)</option>
        </select>
      </label>
      <label>Source thread
        <select name="context_source">
          <option value="${esc(project.root_thread_id)}">Project root</option>
          ${(m.activeProjectBoard?.child_threads || []).map((thread) =>
            `<option value="${esc(thread.thread_id)}">${esc(thread.title || thread.thread_id)}</option>`).join('')}
        </select>
      </label>
      <label>Content
        <textarea name="content" required rows="4" maxlength="4000" placeholder="Verified decision, architecture rule, or summarized project evidence"></textarea>
      </label>
      <p class="p39-form-err" data-dialog-err role="alert"></p>
      <div class="p39-hosted-actions">
        <button type="submit" class="p39-btn-primary">Publish Context Item</button>
        <button type="button" class="p39-btn-secondary" data-close-modal>Cancel</button>
      </div>
    </form>
  `;
  root.append(dialog);
  dialog.querySelector('[data-close-modal]')?.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('[data-publish-ctx-form]')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    const errEl = dialog.querySelector('[data-dialog-err]');
    const submitBtn = form.querySelector('[type="submit"]');
    if (submitBtn?.disabled) return;
    const fd = new FormData(form);
    if (errEl) errEl.textContent = '';
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await request(
        m.base + 'projects/' + encodeURIComponent(project.project_id) + '/context',
        m.session,
        AbortSignal.timeout(12000),
        {
          title: String(fd.get('title') || '').trim(),
          tier: String(fd.get('tier') || 'reviewed_knowledge'),
          rights_classification: String(fd.get('rights_classification') || 'owned_permitted'),
          content: String(fd.get('content') || '').trim(),
          source_thread_id: fd.get('context_source') || project.root_thread_id,
          source_ref: `thread:${fd.get('context_source') || project.root_thread_id}`,
        },
        'POST',
      );
      dialog.close();
      onSuccess?.(res?.item);
    } catch (err) {
      if (submitBtn) submitBtn.disabled = false;
      if ([401, 403].includes(err?.status)) {
        dialog.close();
        onAccessChanged?.(m.session);
        return;
      }
      if (errEl) errEl.textContent = err?.serverError || (err instanceof Error ? err.message : String(err));
    }
  });
  dialog.showModal();
}

export function openCreateProjectDatasetDialog(root, m, project, request, onSuccess, onAccessChanged) {
  root.querySelector('[data-project-dialog]')?.remove();
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'p47-forge-ds-title');
  dialog.setAttribute('data-project-dialog', 'forge-dataset');
  dialog.innerHTML = `
    <form class="p43-dialog-form" data-forge-dataset-form>
      <h2 id="p47-forge-ds-title">Create training dataset from project</h2>
      <p class="p39-note"><strong>Training is off.</strong> Choose sources and review any exclusions. Creating a dataset does not start training.</p>
      ${m.projectContextSnapshot?.next_offset != null ? '<p class="p39-note">More sources are available on the Context tab. Load them before choosing additional items here.</p>' : ''}
      <fieldset data-source-items>
        <legend>Select context items to include</legend>
        ${(m.projectContextItems || []).map((it) =>
          `<label class="p43-checkbox-row"><input type="checkbox" name="source" value="${esc(it.item_id)}" /><span>${esc(it.title)}<small>Revision ${esc(String(it.revision))} · ${esc(String(it.rights_classification || 'unknown').replaceAll('_', ' '))}</small></span></label>`
        ).join('') || '<p class="p39-note">Publish reviewed project context before creating a dataset.</p>'}
      </fieldset>
      <div class="p39-card" data-forge-preview-box role="status">
        <p class="p39-note">Click <strong>Run Redacted Preview</strong> to inspect eligible rows, frozen splits, and per-row exclusion reasons before granting curation.</p>
      </div>
      <label class="p43-checkbox-row">
        <input type="checkbox" name="grant_curate" />
        <span>I authorize creating this dataset from the reviewed selection.</span>
      </label>
      <p class="p39-form-err" data-dialog-err role="alert"></p>
      <div class="p39-hosted-actions">
        <button type="button" class="p39-btn-secondary" data-forge-preview-btn>Run Redacted Preview</button>
        <button type="submit" class="p39-btn-primary">Compile Immutable Dataset</button>
        <button type="button" class="p39-btn-secondary" data-close-modal>Cancel</button>
      </div>
    </form>
  `;
  root.append(dialog);
  const previewBox = dialog.querySelector('[data-forge-preview-box]');
  const errEl = dialog.querySelector('[data-dialog-err]');
  dialog.querySelector('[data-close-modal]')?.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  const form = dialog.querySelector('[data-forge-dataset-form]');
  const preview = form.querySelector('[data-forge-preview-btn]');
  const authorize = form.elements.namedItem('grant_curate');
  const submit = form.querySelector('[type="submit"]');
  const sources = form.querySelector('[data-source-items]');
  let reviewed = null;
  let saving = false;
  const selected = () => new FormData(form).getAll('source');
  const update = () => {
    preview.disabled = saving || !selected().length;
    authorize.disabled = saving || !reviewed;
    submit.disabled = authorize.disabled || !authorize.checked;
  };
  const reset = () => {
    reviewed = null;
    authorize.checked = false;
    previewBox.textContent = 'Preview the selected items before authorizing compilation.';
    update();
  };
  sources.addEventListener('change', reset);
  authorize.addEventListener('change', update);
  form.addEventListener('input', () => { errEl.textContent = ''; });
  update();
  preview.addEventListener('click', async () => {
    if (saving || !selected().length) return;
    const ids = selected();
    saving = true;
    sources.disabled = true;
    reset();
    previewBox.textContent = 'Preparing redacted preview…';
    errEl.textContent = '';
    try {
      const res = await request(
        m.base + 'projects/' + encodeURIComponent(project.project_id) + '/forge/dataset/preview',
        m.session,
        AbortSignal.timeout(12000),
        { selected_item_ids: ids },
        'POST',
      );
      const mf = res?.manifest;
      if (!dialog.open || !dialog.isConnected) return;
      if (!mf?.dataset_digest) throw new Error('Invalid dataset preview. Please retry.');
      if (mf.row_counts?.total > 0) reviewed = { ids, digest: mf.dataset_digest };
      if (previewBox && mf) {
        const exclHtml = (mf.exclusions || []).length
          ? `<ul class="p39-list">${mf.exclusions.map((e) => `<li><code>${esc(e.source_id)}</code>: ${esc(e.reason)} — ${esc(e.detail)}</li>`).join('')}</ul>`
          : '<p class="p39-note">0 excluded items.</p>';
        previewBox.innerHTML = `
          <p class="p39-note"><strong>Preview ready · SHA ${esc(mf.dataset_digest.slice(0, 12))}</strong> ${esc(String(mf.row_counts?.total ?? 0))} eligible row(s) · Splits: train=${esc(String(mf.split_counts?.train ?? 0))}, val=${esc(String(mf.split_counts?.validation ?? 0))}, held_out=${esc(String(mf.split_counts?.held_out ?? 0))}</p>
          ${exclHtml}
        `;
      }
    } catch (err) {
      previewBox.textContent = 'Preview unavailable.';
      if ([401, 403].includes(err?.status)) {
        dialog.close();
        onAccessChanged?.(m.session);
      } else errEl.textContent = err?.serverError || (err instanceof Error ? err.message : String(err));
    } finally {
      saving = false;
      sources.disabled = false;
      update();
    }
  });
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (saving || !reviewed || !authorize.checked || !dialog.open) return;
    const { ids, digest } = reviewed;
    saving = true;
    sources.disabled = true;
    update();
    errEl.textContent = '';
    try {
      const grantRes = await request(
        m.base + 'projects/' + encodeURIComponent(project.project_id) + '/forge/grants',
        m.session,
        AbortSignal.timeout(12000),
        { purpose: 'project:dataset_curate', actor_kind: 'human' },
        'POST',
      );
      if (!dialog.open || !dialog.isConnected) return;
      const compRes = await request(
        m.base + 'projects/' + encodeURIComponent(project.project_id) + '/forge/dataset/compile',
        m.session,
        AbortSignal.timeout(12000),
        { curate_grant_id: grantRes?.grant?.grant_id, selected_item_ids: ids, expected_dataset_digest: digest },
        'POST',
      );
      dialog.close();
      onSuccess?.(compRes?.manifest);
    } catch (err) {
      saving = false;
      sources.disabled = false;
      reset();
      if ([401, 403].includes(err?.status)) {
        dialog.close();
        onAccessChanged?.(m.session);
        return;
      }
      if (errEl) errEl.textContent = err?.serverError || (err instanceof Error ? err.message : String(err));
    }
  });
  dialog.showModal();
}

// Use text nodes for worker-supplied names, keys and pairing data. Authorization is
// resolved again on the server for every action, including after a slow request body.
export async function openHostedMachines(root, m, request, current) {
  const base = m.base + 'machines-environments';
  const dialog = document.createElement('dialog');
  dialog.className = 'p39-card';
  const add = (tag, text = '') => {
    const el = document.createElement(tag);
    el.textContent = text;
    dialog.append(el);
    return el;
  };
  const button = (label, action) => {
    const btn = add('button', label);
    btn.type = 'button';
    btn.className = 'p39-btn-secondary p39-btn-sm';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try { if (current()) await action(); }
      catch { status.textContent = 'Action refused or pairing expired. Refresh and check your access.'; }
      finally { btn.disabled = false; }
    });
    return btn;
  };
  const send = (suffix, body) => request(base + suffix, m.session, AbortSignal.timeout(10000), body);
  const draw = async () => {
    const data = await send('');
    if (!current() || !dialog.open) return dialog.close();
    dialog.replaceChildren();
    add('h3', 'Machines & Environments');
    button('Close', () => dialog.close());
    add('p', data.persistence === 'private_state' ? 'Pairings are saved in private server storage.' : 'Pairings last for this server session.');
    add('p', 'The workstation owner controls source review and execution on Desktop.');
    dialog.append(status);
    status.textContent = '';
    for (const n of data.pairedNodes) {
      add('p', [n.displayName, n.transport, n.status, n.heartbeatFreshness].join(' · '));
      if (data.canManageNodes) {
        add('p', [n.endpoint, n.keyFingerprintSha256, ...n.pinnedRunnerImages].join(' · '));
        if (n.status !== 'revoked') button('Revoke ' + n.displayName, async () => {
          await send('/nodes/' + encodeURIComponent(n.nodeId) + '/revoke', {});
          await draw();
        });
      }
    }
    if (!data.canManageNodes) return;
    const select = add('select');
    select.setAttribute('aria-label', 'Transport');
    for (const t of data.supportedTransports) select.append(new Option(t, t));
    button('Start 60s pairing', async () => {
      const { challenge } = await send('/pair-challenge', { transport: select.value });
      if (!current() || !dialog.open) return;
      add('p', 'Sign this challenge on the worker and compare its fingerprint and limits.');
      const raw = add('textarea');
      raw.readOnly = true;
      raw.value = JSON.stringify(challenge);
      const reply = add('textarea');
      reply.placeholder = 'Signed worker response';
      button('Confirm pairing', async () => {
        const proof = JSON.parse(reply.value);
        if (proof.challengeId !== challenge.challengeId || !confirm('Confirm worker, public key and limits?\\n' + JSON.stringify(proof, null, 2))) return;
        await send('/pair-complete', proof);
        await draw();
      });
    });
  };
  const status = add('p', 'Checking access…');
  status.setAttribute('role', 'status');
  button('Close', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  root.append(dialog);
  dialog.showModal();
  try { await draw(); } catch { status.textContent = 'Machines unavailable for this account.'; }
}


// Use text nodes even for policy labels and server-proposed diffs.
export async function openHostedLearning(root, m, request, current) {
  const base = m.base + 'learning-optimizer';
  const dialog = document.createElement('dialog');
  dialog.className = 'p39-card';
  const add = (tag, text) => {
    const el = document.createElement(tag);
    el.textContent = text;
    dialog.append(el);
    return el;
  };
  const send = (path, body) => request(base + path, m.session, AbortSignal.timeout(10000), body);
  const status = add('p', 'Checking access…');
  status.setAttribute('role', 'status');
  const close = add('button', 'Close');
  close.type = 'button';
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  root.append(dialog);
  dialog.showModal();
  let busy = false;
  const action = (title, path, body) => {
    const button = add('button', title);
    button.type = 'button';
    button.className = 'p39-btn-secondary p39-btn-sm';
    button.addEventListener('click', async () => {
      if (!dialog.open || busy || !current()) return;
      busy = true;
      try { await send(path, body); await draw(); }
      catch { status.textContent = 'Request refused. Refresh and check the current policy and permissions.'; }
      finally { busy = false; }
    });
  };
  const draw = async () => {
    const data = await send('');
    if (!dialog.open || !current()) return dialog.close();
    dialog.replaceChildren(close, status);
    status.textContent = data.canManageOptimizer ? 'Manager access' : 'Read only';
    add('h3', 'Learning Optimizer');
    add('p', 'Active version ' + (data.activePolicy || data.activePolicySummary).versionId);
    if (!data.canManageOptimizer) return;
    add('p', data.persistence === 'private_state' ? 'Private server storage' : 'Server session only');
    add('p', 'Compare local CI failures and Markdown checklists on built-in jobs. No model training or provider charges.');
    for (const skill of ['v1', 'v2']) {
      action('Evaluate ' + skill, '/evaluate', { candidateSpec: {
        label: 'CI and checklist ' + skill, promptTemplate: 'List failures or unfinished tasks from {{input}}',
        skillBundleRef: 'skills/core-verified@' + skill,
        routingPolicy: { primaryProfile: 'local-specialist-default', fallbackProfile: 'human-review',
          localOnlyPreferred: true, maxCostPerTaskUsd: 0, escalationConfidenceThreshold: 0.85 },
      } });
    }
    if (data.activePolicy.versionId !== data.baselinePolicy.versionId) {
      action('Roll back to baseline', '/rollback', { targetVersionId: data.baselinePolicy.versionId });
    }
    for (const report of data.reports) {
      if (report.quarantined) continue;
      const v = data.versions.find(item => item.versionId === report.candidateVersionId);
      if (!v) continue;
      add('p', v.spec.label + ' · ' + report.decision + ' · passed ' + report.candidateMetrics.casesPassed
        + '/' + report.candidateMetrics.casesTotal + ' vs ' + report.baselineMetrics.casesPassed + ' baseline');
      const details = add('details', '');
      const summary = document.createElement('summary');
      summary.textContent = 'Review policy and digest';
      details.append(summary, document.createTextNode(JSON.stringify(v.spec) + ' ' + report.candidatePolicyDigest));
      const evalReportId = report.evalReportId;
      if (report.decision === 'candidate_improved' && report.approvalEpoch === data.approvalEpoch) {
        action('Activate reviewed policy', '/activate', { evalReportId, candidatePolicyDigest: report.candidatePolicyDigest });
      }
      if (report.blockCode && !data.reviewedFailureIds.includes(evalReportId)) action('Mark failure reviewed', '/review', { evalReportId });
    }
    if (!data.canInspectHistory) return;
    const { consent, recommendations } = data.skillRecommendations;
    action(consent.enabled ? 'Revoke inspection consent' : 'Allow inspection of reviewed failures', '/consent', { enabled: !consent.enabled });
    if (consent.enabled) action('Analyze reviewed failures', '/analyze', {});
    for (const rec of recommendations) {
      add('p', rec.proposedManagedRuleDiff + ' · ' + rec.status);
      if (rec.status === 'proposed') for (const decision of ['approved', 'rejected']) {
        action('Record as ' + decision, '/decide', { recommendationId: rec.recommendationId, decision });
      }
    }
  };
  try { await draw(); } catch { status.textContent = 'Learning Optimizer unavailable.'; }
}
