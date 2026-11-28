// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { fetchJson, escapeHtml } from '../app.js';

const base = '/api/lobby/remote';
const providerNames = { e2b: 'E2B', agent37: 'Agent37', daytona: 'Daytona', modal: 'Modal',
  'upstash-box': 'Upstash Box', 'vercel-sandbox': 'Vercel Sandbox' };
const fields = [
  ['periodHours', 'Rolling budget period (hours)', 1, 744, 24],
  ['modelPerRun', 'Model tokens per run', 0, 1000000000, 100000],
  ['modelPerPeriod', 'Model tokens per period', 0, 1000000000, 1000000],
  ['computePerRun', 'Compute per run (millionths of USD)', 0, 1000000000, 0],
  ['computePerPeriod', 'Compute per period (millionths of USD)', 0, 1000000000, 0],
  ['concurrency', 'Concurrent hosted runs', 1, 100, 4],
  ['deadlineMs', 'Run deadline (milliseconds)', 1, 86400000, 120000],
];

function request(path, method, body) {
  return fetchJson(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

function errorMessage(response, fallback) {
  const error = response?.error;
  if (typeof error === 'string' && error.trim()) return error;
  return typeof error?.message === 'string' && error.message.trim() ? error.message : fallback;
}

export async function mountHostedControls(root) {
  root.innerHTML = '<h2>Hosted limits and cloud workspaces</h2><p role="status">Loading workspace controls…</p>';
  const settings = await request('/hosted-controls', 'GET');
  if (!root.isConnected) return;
  if (!Array.isArray(settings?.providers)) {
    const message = errorMessage(settings, 'Could not load workspace controls. Connect to a lobby and try again.');
    root.innerHTML = `<h2>Hosted limits and cloud workspaces</h2>
      <p role="status" tabindex="-1">${escapeHtml(message)}</p>
      <button class="btn btn-secondary btn-sm" type="button">Retry loading workspace controls</button>`;
    root.querySelector('button').addEventListener('click', async () => {
      await mountHostedControls(root);
      root.querySelector('[tabindex="-1"], form input')?.focus();
    });
    return;
  }
  const policy = settings.policy ?? {};
  root.innerHTML = `
    <h2>Hosted limits and cloud workspaces</h2>
    <form data-policy>
      <label><input type="checkbox" name="workspaceEnabled" ${policy.workspaceEnabled ? 'checked' : ''}> Enable workspace execution</label>
      ${fields.map(([name, label, min, max, fallback]) => `
        <label class="form-label">${label}
          <input class="form-input" type="number" required name="${name}" min="${min}" max="${max}" value="${policy[name] ?? fallback}">
        </label>`).join('')}
      <button class="btn btn-secondary btn-sm" type="submit">Save limits</button>
      <p role="status" data-status></p>
    </form>
    <h3 id="workspace-provider-connections">Provider connections</h3>
    <form data-provider>
      <label>Provider <select name="provider">${settings.providers.map(({ id, capabilities }) =>
        `<option value="${escapeHtml(id)}">${escapeHtml(providerNames[id] || id)}${capabilities ? '' : ' (adapter unavailable)'}</option>`).join('')}</select></label>
      <label>Action <select name="action"></select></label>
      <fieldset data-vercel hidden disabled>
        <legend>Vercel Sandbox project</legend>
        <label data-vercel-target hidden>Project target <select name="vercelTarget"><option value="custom">Enter a project</option><option value="existing">Existing deployment project</option></select></label>
        <label>Team ID <input name="vercelTeam" pattern="team_[a-zA-Z0-9_\\x2d]+" required></label>
        <label>Project ID <input name="vercelProject" pattern="prj_[a-zA-Z0-9_\\x2d]+" required></label>
        <label>Authentication <select name="vercelAuth"><option value="token">Owner access token</option><option value="oidc">Project OIDC</option></select></label>
      </fieldset>
      <label data-credential>Credential <input name="credential" type="password" autocomplete="new-password" maxlength="8192"></label>
      <button class="btn btn-secondary btn-sm" type="submit">Apply provider change</button>
      <p role="status" data-status></p>
      <p data-connection></p>
      <div data-capabilities hidden>
        <label>Approved profile <select data-profile></select></label>
        <p data-profile-details></p>
      </div>
    </form>
    <h3>Launch a workspace</h3>
    <form data-launch>
      <label>Lobby task <select name="taskId" required></select></label>
      <label>Connection <select name="connectionId" required></select></label>
      <label>Resource profile <select name="profileId" required></select></label>
      <label>Region <select name="region" required></select></label>
      <p data-launch-controls></p>
      <label>Required outbound network <select name="requiredEgress">
        <option value="">Use selected profile</option>
        <option value="none">No outbound access</option>
        <option value="allowlist">Allowlisted destinations</option>
        <option value="unrestricted">Unrestricted</option>
      </select></label>
      <label>Required isolation <select name="requiredIsolation">
        <option value="">Use selected profile</option>
        <option value="container">Container</option>
        <option value="microvm">MicroVM</option>
        <option value="vm">VM</option>
      </select></label>
      <label>Source commit <input name="sourceRevision" required pattern="[0-9a-fA-F]{40}" maxlength="40"></label>
      <button class="btn btn-secondary btn-sm" type="submit" disabled>Launch workspace</button>
      <p role="status" data-status></p>
    </form>
    <h3 data-history-heading tabindex="-1">Hosted run history</h3>
    <p role="status" data-history-status></p>
    <div data-runs></div>
    <button class="btn btn-secondary btn-sm" type="button" data-refresh>Refresh history</button>
    <button class="btn btn-secondary btn-sm" type="button" data-recover>Retry recovery</button>
    <button class="btn btn-secondary btn-sm" type="button" data-prev>Previous page</button>
    <button class="btn btn-secondary btn-sm" type="button" data-next>Next page</button>
    <details data-hosted-audit>
      <summary>Hosted audit history</summary>
      <p role="status" data-audit-status></p>
      <ul data-audit-events></ul>
      <button class="btn btn-secondary btn-sm" type="button" data-audit-more hidden>Load older events</button>
    </details>
  `;
  const policyForm = root.querySelector('[data-policy]');
  const providerForm = root.querySelector('[data-provider]');
  const provider = providerForm.elements.provider;
  const action = providerForm.elements.action;
  const credential = providerForm.elements.credential;
  const vercel = providerForm.querySelector('[data-vercel]');
  const { vercelTeam, vercelProject, vercelAuth, vercelTarget } = providerForm.elements;
  const existingProject = settings.providers.find(entry => entry.id === 'vercel-sandbox')?.project;
  providerForm.querySelector('[data-vercel-target]').hidden = !existingProject;
  const capabilities = providerForm.querySelector('[data-capabilities]');
  const profile = providerForm.querySelector('[data-profile]');
  let profiles = [];
  let connections = settings.connections;
  const launch = root.querySelector('[data-launch]');
  const launchFields = launch.elements;
  let workspaceEnabled = Boolean(policy.workspaceEnabled);
  let workspaceDeadlineMs = policy.deadlineMs;
  let attemptId;
  let attemptInput;
  let launching = false;
  function syncLaunchOptions() {
    const available = connections.filter(connection => connection.status === 'active' &&
      settings.providers.some(entry => entry.id === connection.provider && entry.capabilities?.profiles.length));
    const selected = launchFields.connectionId.value;
    launchFields.connectionId.replaceChildren(...available.map(connection => new Option(connection.provider, connection.id)));
    if (available.some(connection => connection.id === selected)) launchFields.connectionId.value = selected;
    syncLaunchProfiles();
  }
  function syncLaunchProfiles() {
    const connection = connections.find(entry => entry.id === launchFields.connectionId.value);
    const available = settings.providers.find(entry => entry.id === connection?.provider)?.capabilities?.profiles ?? [];
    launchFields.profileId.replaceChildren(...available.map(entry => new Option(entry.id, entry.id)));
    const updateRegion = () => {
      const selected = available.find(entry => entry.id === launchFields.profileId.value);
      launchFields.region.replaceChildren(...(selected?.regions ?? []).map(region => new Option(region, region)));
      launch.querySelector('[data-launch-controls]').textContent = selected
        ? `Isolation ${selected.isolation} · Egress ${selected.egress} · Maximum ${Math.min(selected.maxRuntimeMs, workspaceDeadlineMs)} ms · Provider credentials stay in the control plane.`
        : '';
    };
    launchFields.profileId.onchange = updateRegion;
    updateRegion();
    launch.querySelector('button').disabled = launching || !workspaceEnabled || !available.length || !launchFields.taskId.value;
  }
  launchFields.connectionId.addEventListener('change', syncLaunchProfiles);
  launch.addEventListener('submit', event => {
    event.preventDefault();
    if (launching) return;
    void submit(launch, async status => {
      launching = true;
      const body = Object.fromEntries(new FormData(launch));
      const input = JSON.stringify(body);
      if (attemptInput !== input || !attemptId) {
        attemptInput = input;
        attemptId = crypto.randomUUID();
      }
      body.attemptId = attemptId;
      const result = await request('/hosted-runs', 'POST', body);
      if (result?.run) {
        attemptId = undefined;
        status.textContent = 'Workspace queued.';
        await history(0);
      } else {
        status.textContent = result?.error || 'Unable to launch workspace. Retry to check the same attempt.';
      }
    }).finally(() => {
      launching = false;
      syncLaunchProfiles();
    });
  });
  void request('/tasks', 'GET').then(result => {
    if (!Array.isArray(result?.coordination_tasks)) {
      launch.querySelector('[data-status]').textContent = result?.error || 'Unable to load lobby tasks.';
      return;
    }
    const available = result.coordination_tasks.filter(task => task.assigned_to &&
      !['completed', 'cancelled'].includes(task.status));
    launchFields.taskId.replaceChildren(...available.map(task =>
      new Option(task.title || task.task_id, task.task_id)));
    syncLaunchOptions();
  });
  function showProfile() {
    const selected = profiles.find(entry => entry.id === profile.value);
    providerForm.querySelector('[data-profile-details]').textContent = selected
      ? [selected.cpu + ' vCPU', selected.memoryMiB + ' MiB memory', selected.diskMiB + ' MiB disk',
          selected.isolation, 'Egress ' + selected.egress, 'Maximum ' + selected.maxRuntimeMs + ' ms',
          'Regions ' + selected.regions.join(', '), ...(provider.value === 'upstash-box' ? ['Active CPU billing'] : [])].join(' · ')
      : '';
  }
  profile.addEventListener('change', showProfile);
  function showConnection() {
    profiles = settings.providers.find(entry => entry.id === provider.value)?.capabilities?.profiles ?? [];
    capabilities.hidden = profiles.length === 0;
    profile.replaceChildren(...profiles.map(entry => new Option(entry.id, entry.id)));
    showProfile();
    const connection = connections.find(entry => entry.provider === provider.value);
    action.innerHTML = connection
      ? (connection.status === 'active' && settings.providers.some(entry => entry.id === provider.value && entry.canVerify)
        ? '<option value="verify">Verify connection</option>' : '') +
        '<option value="rotate">Rotate credential and enable</option><option value="disable">Disable</option><option value="disconnect">Disconnect</option>'
      : '<option value="connect">Connect</option>';
    providerForm.querySelector('[data-connection]').textContent = connection
      ? `${connection.status === 'active' ? 'Enabled' : 'Disabled'} ${connection.hint || ''}`
      : 'Disconnected';
    showCredential();
  }
  function showCredential() {
    const updating = action.value === 'connect' || action.value === 'rotate';
    vercel.hidden = vercel.disabled = provider.value !== 'vercel-sandbox' || !updating;
    credential.required = updating && (vercel.disabled || vercelAuth.value === 'token');
    credential.disabled = !credential.required;
    providerForm.querySelector('[data-credential]').hidden = credential.disabled;
    if (credential.disabled) credential.value = '';
  }
  async function submit(form, work) {
    const button = form.querySelector('button[type="submit"]');
    const status = form.querySelector('[data-status]');
    if (button.disabled) return;
    const restoreFocus = document.activeElement === button;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'Saving…';
    status.textContent = 'Saving…';
    try { await work(status); }
    finally {
      button.textContent = label;
      button.disabled = false;
      if (restoreFocus && button.isConnected && document.activeElement === document.body) button.focus();
    }
  }
  policyForm.addEventListener('submit', event => {
    event.preventDefault();
    void submit(policyForm, async status => {
      const values = Object.fromEntries(fields.map(([name]) => [name, policyForm.elements[name].valueAsNumber]));
      values.workspaceEnabled = policyForm.elements.workspaceEnabled.checked;
      const result = await request('/hosted-controls', 'PUT', values);
      status.textContent = result?.policy ? 'Hosted limits saved.' : result?.error || 'Unable to save hosted limits. Try again.';
      if (result?.policy) {
        workspaceEnabled = result.policy.workspaceEnabled;
        workspaceDeadlineMs = result.policy.deadlineMs;
        syncLaunchProfiles();
        void history(offset);
      }
    });
  });
  provider.addEventListener('change', showConnection);
  action.addEventListener('change', showCredential);
  vercelAuth.addEventListener('change', showCredential);
  vercelTarget.addEventListener('change', () => {
    const selected = vercelTarget.value === 'existing' ? existingProject : undefined;
    vercelTeam.value = selected?.teamId || '';
    vercelProject.value = selected?.projectId || '';
    vercelTeam.readOnly = vercelProject.readOnly = Boolean(selected);
  });
  providerForm.addEventListener('submit', event => {
    event.preventDefault();
    void submit(providerForm, async status => {
      const body = { action: action.value };
      if (!vercel.disabled) {
        body.credential = [vercelTeam.value, vercelProject.value, vercelAuth.value, credential.value].join(':');
      } else if (!credential.disabled) {
        body.credential = credential.value;
      }
      const result = await request('/integrations/cloud-workspaces/' + encodeURIComponent(provider.value), 'POST', body);
      if (result?.verified) {
        status.textContent = 'Provider connection verified.';
        return;
      }
      if (!Array.isArray(result?.connections)) {
        status.textContent = errorMessage(result, 'Unable to change the provider connection. Try again.');
        return;
      }
      status.textContent = 'Provider connection updated.';
      credential.value = '';
      connections = result.connections;
      syncLaunchOptions();
      showConnection();
    });
  });
  showConnection();

  const runs = root.querySelector('[data-runs]');
  const status = root.querySelector('[data-history-status]');
  const historyHeading = root.querySelector('[data-history-heading]');
  const refresh = root.querySelector('[data-refresh]');
  const recover = root.querySelector('[data-recover]');
  const previous = root.querySelector('[data-prev]');
  const next = root.querySelector('[data-next]');
  let offset = 0;
  const pageSize = 20;
  let version = 0;
  let pending = false;
  let failedTarget;
  const controls = [previous, next, refresh];
  async function history(target, message, trigger) {
    const current = ++version;
    pending = true;
    controls.forEach(control => control.setAttribute('aria-disabled', 'true'));
    status.textContent = 'Loading hosted runs…';
    const page = await request(`/hosted-runs?limit=${pageSize}&offset=${target}`, 'GET');
    if (current !== version) return;
    pending = false;
    controls.forEach(control => control.removeAttribute('aria-disabled'));
    if (!Array.isArray(page?.data)) {
      failedTarget = target;
      refresh.textContent = 'Retry loading hosted runs';
      status.textContent = errorMessage(page, 'Unable to load hosted runs.');
      return;
    }
    failedTarget = undefined;
    refresh.textContent = 'Refresh history';
    const moveFocus = trigger && document.activeElement === trigger;
    offset = page.offset;
    previous.disabled = offset === 0;
    next.disabled = !page.data.length || offset + page.data.length >= page.total;
    status.textContent = message || (page.data.length ? `Showing ${offset + 1}–${offset + page.data.length} of ${page.total} runs.` : 'No hosted runs on this page.');
    runs.innerHTML = page.data.map(run => {
      const unit = run.kind === 'model' ? 'tokens' : 'millionths of USD';
      const reserved = run.usage.reduce((total, item) => total + item.reserved, 0);
      const actual = run.usage.reduce((total, item) => total + (item.actual ?? 0), 0);
      const pending = run.usage.some(item => item.actual === undefined);
      return `<article>
        <h4>${escapeHtml(run.kind)} · ${escapeHtml(run.taskId || run.id)}</h4>
        <p>${escapeHtml(run.state)} · Cleanup ${escapeHtml(run.cleanup)} · Estimated ${reserved} ${unit} · Reported ${pending && !run.usage.some(item => item.actual !== undefined) ? 'pending' : actual + ' ' + unit}${pending && actual > 0 ? ' (partial)' : ''}</p>
        ${Number.isInteger(run.artifacts?.exitCode) ? `<p>Command exit code ${run.artifacts.exitCode}</p>` : ''}
        ${run.artifacts?.patchUnavailable === 'size_limit' ? '<p>Patch exceeds the artifact size limit.</p>' : ''}
        ${run.artifacts?.patchUnavailable === 'credential_redacted' ? '<p>Patch withheld because it contains a provider credential.</p>' : ''}
        ${['logs', 'tests', 'patch'].filter(key => run.artifacts?.[key]).map(key =>
          `<details><summary>${key === 'logs' ? 'Workspace logs' : key === 'tests' ? 'Test results' : 'Patch'}</summary><pre>${escapeHtml(run.artifacts[key])}</pre></details>`).join('')}
        ${run.failure ? `<p>${escapeHtml(run.failure)}</p>` : ''}
        ${run.canCancel === false || ['succeeded', 'failed', 'cancelled'].includes(run.state) ? '' :
          `<button class="btn btn-secondary btn-sm" data-cancel="${escapeHtml(run.id)}" type="button">Cancel run</button>`}
      </article>`;
    }).join('');
    if (moveFocus && trigger.disabled) historyHeading.focus();
  }
  runs.addEventListener('click', async event => {
    const button = event.target.closest('[data-cancel]');
    if (!button || button.disabled) return;
    if (!window.confirm('Cancel this hosted run? Any workspace will be queued for cleanup.')) {
      button.focus();
      return;
    }
    button.disabled = true;
    const result = await request('/hosted-runs/' + encodeURIComponent(button.dataset.cancel), 'DELETE');
    if (result?.accepted) {
      await history(offset, 'Cancellation requested. Refresh to check cleanup.');
      refresh.focus();
    } else {
      status.textContent = errorMessage(result, 'Unable to cancel the run. Try again.');
      button.disabled = false;
      button.focus();
    }
  });
  recover.addEventListener('click', async () => {
    recover.disabled = true;
    const result = await request('/hosted-runs/recover', 'POST');
    recover.disabled = false;
    if (result?.accepted) await history(offset, 'Recovery requested. Refresh to check cleanup.');
    else status.textContent = errorMessage(result, 'Unable to request recovery. Try again.');
    recover.focus();
  });
  refresh.addEventListener('click', () => { if (!pending) void history(failedTarget ?? offset); });
  previous.addEventListener('click', () => { if (!pending) void history(Math.max(0, offset - pageSize), undefined, previous); });
  next.addEventListener('click', () => { if (!pending) void history(offset + pageSize, undefined, next); });
  const audit = root.querySelector('[data-hosted-audit]');
  const auditStatus = audit.querySelector('[data-audit-status]');
  const auditEvents = audit.querySelector('[data-audit-events]');
  const auditMore = audit.querySelector('[data-audit-more]');
  let auditOffset = 0;
  let auditSnapshot;
  let auditLoading = false;
  async function loadAudit() {
    if (auditLoading) return;
    auditLoading = true;
    auditMore.setAttribute('aria-disabled', 'true');
    auditStatus.textContent = 'Loading audit events…';
    try {
      const snapshot = auditSnapshot === undefined ? '' : `&snapshot=${auditSnapshot}`;
      const page = await request(`/hosted-runs/audit?limit=${pageSize}&offset=${auditOffset}${snapshot}`, 'GET');
      if (!audit.isConnected) return;
      if (!Array.isArray(page?.data)) {
        auditStatus.textContent = errorMessage(page, 'Unable to load audit events.');
        auditMore.textContent = 'Retry loading audit events';
        auditMore.hidden = false;
        return;
      }
      for (const event of page.data) {
        const item = document.createElement('li');
        const label = event.action === 'training_context_prepared' ? 'Training context prepared' : event.action;
        item.textContent = [new Date(event.at).toLocaleString(), label, event.actor, event.subject,
          Array.isArray(event.lessonIds) ? 'Lessons ' + event.lessonIds.join(', ') : ''].filter(Boolean).join(' · ');
        auditEvents.append(item);
      }
      auditSnapshot = page.snapshot;
      auditOffset = page.offset + page.data.length;
      auditStatus.textContent = auditOffset ? `${auditOffset} of ${page.total} audit events loaded.` : 'No audit events.';
      auditMore.textContent = 'Load older events';
      const hadFocus = document.activeElement === auditMore;
      auditMore.hidden = !page.data.length || auditOffset >= page.total;
      if (auditMore.hidden && hadFocus) audit.querySelector('summary').focus();
    } finally {
      auditLoading = false;
      auditMore.removeAttribute('aria-disabled');
    }
  }
  audit.addEventListener('toggle', () => {
    if (audit.open && !auditLoading) {
      auditOffset = 0;
      auditSnapshot = undefined;
      auditEvents.replaceChildren();
      void loadAudit();
    }
  });
  auditMore.addEventListener('click', () => void loadAudit());
  await history(0);
}
