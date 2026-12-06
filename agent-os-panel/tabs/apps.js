/**
 * Apps Tab — deploy, CI, and chat/data integrations for the connected repo.
 *
 * Everything here is OWNER-CONNECTED (bring-your-own credentials): Agent OS scaffolds the setup and
 * orchestrates, but deploys/DBs/bots run on YOUR accounts. The GitHub repo connection itself stays
 * in the Lobby tab; this tab is where you turn that repo into something that ships and talks.
 *
 *   Deploy & CI:  Vercel deploy scaffold · GitHub Actions CI scaffold
 *   Chat apps:    Slack · Discord · Telegram (owner-connected bot token, sealed per-lobby)
 *   Data & stats: Supabase (hosted DB + migrations scaffold) · dreambase.io (stats, on Supabase)
 *
 * Every integration is owner-connected: the owner brings their own credential, the lobby seals it
 * per-lobby and never shares it; status endpoints return only a masked hint.
 */
import { fetchJson, postJson, registerTab, escapeHtml, showAlert, showHtmlAlert } from '../app.js';
import { mountHostedControls } from './hosted-controls.js';

const JOG_CI_REFERRAL_URL = 'https://usejog.com/join/ronnikc';

let github = null;

// Owner-connected chat/data integrations: the owner brings their own credential, the lobby seals it
// per-lobby and never shares it. Status/connect/disconnect all go through /integrations/<provider>.
async function integStatus(provider) {
  return fetchJson(`/api/lobby/remote/integrations/${provider}`).catch(() => ({ connected: false }));
}

function connectRow(provider, fields) {
  const inputs = fields.map(f => `
    <input id="int-${provider}-${f.key}" type="${f.type || 'text'}" placeholder="${escapeHtml(f.placeholder)}"
      style="flex:1 1 180px; min-width:0; padding:6px 8px; font-size:12px; border:1px solid var(--color-border); border-radius:6px; background:var(--bg-input,rgba(0,0,0,0.2)); color:var(--text-primary);" />`).join('');
  return `
    <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center; width:100%;">
      ${inputs}
      <button class="btn btn-secondary btn-sm" id="int-${provider}-connect">Connect</button>
    </div>`;
}

function connectedRow(provider, status) {
  const hint = status.secret_hint ? ` <code>${escapeHtml(status.secret_hint)}</code>` : '';
  const where = status.account || status.external_id || '';
  return `
    <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; width:100%;">
      <span class="badge badge-success" style="font-size:10px;">Connected</span>
      <span style="font-size:12px; color:var(--text-secondary);">${where ? escapeHtml(where) : 'credential set'}${hint}</span>
      <button class="btn btn-ghost btn-sm" id="int-${provider}-disconnect" style="margin-left:auto;">Disconnect</button>
    </div>`;
}

// Wire a connect/disconnect card: POST the owner's credential (never leaves their control unsealed),
// or DELETE to revoke. Re-render on success so the card reflects the new connected state.
function wireOwnerIntegration(provider, fields) {
  document.getElementById(`int-${provider}-connect`)?.addEventListener('click', async () => {
    const payload = {};
    for (const f of fields) {
      const v = document.getElementById(`int-${provider}-${f.key}`)?.value?.trim();
      if (v) payload[f.key] = v;
    }
    if (!payload[fields[0].key]) { showAlert('Missing credential', `Enter the ${fields[0].placeholder}.`); return; }
    const btn = document.getElementById(`int-${provider}-connect`);
    if (btn) { btn.disabled = true; btn.textContent = 'Connecting…'; }
    const res = await fetchJson(`/api/lobby/remote/integrations/${provider}`, { method: 'POST', body: JSON.stringify(payload) });
    if (res && res.ok) { render(); }
    else { if (btn) { btn.disabled = false; btn.textContent = 'Connect'; } showAlert('Connect failed', res?.error || 'Unknown error'); }
  });
  document.getElementById(`int-${provider}-disconnect`)?.addEventListener('click', async () => {
    const res = await fetchJson(`/api/lobby/remote/integrations/${provider}`, { method: 'DELETE' });
    if (res && res.ok) render(); else showAlert('Disconnect failed', res?.error || 'Unknown error');
  });
}

function card({ accent, badge, title, body, actions = '', foot = '' }) {
  return `
    <div style="border:1px solid var(--color-border); border-left:3px solid ${accent}; border-radius:8px; padding:14px; margin-bottom:12px; background:var(--bg-surface,rgba(16,27,49,0.35));">
      <div style="display:flex; align-items:center; gap:8px; margin-bottom:6px;">
        <strong style="font-size:14px;">${title}</strong>
        ${badge}
      </div>
      <div style="font-size:12px; color:var(--text-secondary); line-height:1.55;">${body}</div>
      ${actions ? `<div style="margin-top:10px; display:flex; gap:8px; flex-wrap:wrap;">${actions}</div>` : ''}
      ${foot ? `<div style="margin-top:8px; font-size:11px; color:var(--text-muted); line-height:1.5;">${foot}</div>` : ''}
    </div>`;
}

const liveBadge = '<span class="badge badge-success" style="font-size:10px;">Live</span>';
const foundationBadge = '<span class="badge badge-warning" style="font-size:10px;">Foundation</span>';
const plannedBadge = '<span class="badge badge-muted" style="font-size:10px;">Planned</span>';

function sectionTitle(t, sub) {
  return `<div style="margin:6px 0 10px;"><span style="font-size:12px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em; color:var(--text-muted);">${t}</span>${sub ? ` <span style="font-size:11px; color:var(--text-muted);">· ${sub}</span>` : ''}</div>`;
}

async function renderLocalAppsHub(el) {
  const status = await fetchJson('/api/apps/local/status').catch(() => null);
  const wsName = status?.workspaceName || 'Active Workspace';
  const jog = status?.jogCi || { referralUrl: JOG_CI_REFERRAL_URL, tiers: [], workflows: [] };
  const tiers = jog.tiers?.length ? jog.tiers : [
    { id: 'jog', label: 'jog (Standard)', description: 'Drop-in ubuntu-latest replacement (~80% cheaper, per-second billing).' },
    { id: 'jog-max', label: 'jog-max (Fast Zen 5)', description: 'Fast AMD Zen 5 runner for TypeScript, Rust & test suites.' },
    { id: 'jog-max-4vcpu', label: 'jog-max-4vcpu', description: '4-vCPU runner for parallel monorepo CI.' },
    { id: 'jog-max-8vcpu', label: 'jog-max-8vcpu', description: '8-vCPU heavy runner for large builds.' },
  ];
  const workflows = jog.workflows || [];
  const mcpServers = status?.mcpServers || [];
  const localModels = status?.localAi?.allModels || [];

  const jogCard = card({
    accent: '#f59e0b',
    badge: '<span class="badge badge-success" style="font-size:10px;">Partner CI · Drop-In</span>',
    title: '⚡ Jog CI — Fast, Affordable GitHub Actions Runners',
    body: `Replace expensive GitHub-hosted private runners with drop-in <strong>Jog CI</strong> runners (up to ~80% lower cost, per-second billing, built-in host caching for npm/Go/containers). Pick a runner tier below to scaffold <code>.github/workflows/jog-ci.yml</code> or convert an existing workflow in <strong>${escapeHtml(wsName)}</strong>.`,
    actions: `
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;width:100%;">
        <select id="local-jog-tier" style="padding:5px 8px;font-size:12px;border:1px solid var(--color-border);border-radius:6px;background:var(--bg-input,rgba(0,0,0,0.2));color:var(--text-primary);">
          ${tiers.map(t => `<option value="${escapeHtml(t.id)}" ${t.id === 'jog-max' ? 'selected' : ''}>${escapeHtml(t.label)}</option>`).join('')}
        </select>
        <button class="btn btn-primary btn-sm" id="btn-local-jog-scaffold">Scaffold Jog CI Workflow</button>
        ${workflows.length ? `
          <select id="local-jog-wf-select" style="padding:5px 8px;font-size:12px;border:1px solid var(--color-border);border-radius:6px;background:var(--bg-input,rgba(0,0,0,0.2));color:var(--text-primary);">
            ${workflows.map(w => `<option value="${escapeHtml(w.path)}">${escapeHtml(w.path)}${w.usesJog ? ' ✓ Jog' : ''}</option>`).join('')}
          </select>
          <button class="btn btn-secondary btn-sm" id="btn-local-jog-convert">Convert runs-on → Jog</button>
        ` : ''}
        <a class="btn btn-secondary btn-sm" href="${escapeHtml(jog.referralUrl || JOG_CI_REFERRAL_URL)}" target="_blank" rel="noopener" style="margin-left:auto;">Get Jog CI Runners →</a>
      </div>
      <div id="local-jog-output" style="width:100%;font-size:11px;color:var(--text-secondary);"></div>
    `,
    foot: `Sign up with Agent OS referral link: <a href="${escapeHtml(jog.referralUrl || JOG_CI_REFERRAL_URL)}" target="_blank" rel="noopener">${escapeHtml(jog.referralUrl || JOG_CI_REFERRAL_URL)}</a>`,
  });

  const mcpCard = card({
    accent: 'var(--color-cyan)',
    badge: `<span class="badge badge-info" style="font-size:10px;">${mcpServers.filter(s => s.enabled).length} Enabled</span>`,
    title: '🔌 Local MCP Server Manager',
    body: `Manage local Model Context Protocol servers for your agents and export zero-secret IDE configs (env variable references only — never raw keys).`,
    actions: `
      <div style="display:flex;flex-direction:column;gap:8px;width:100%;">
        ${mcpServers.map(s => `
          <div style="display:flex;align-items:center;gap:8px;padding:6px 8px;border:1px solid var(--color-border);border-radius:6px;">
            <input type="checkbox" class="local-mcp-toggle" data-id="${escapeHtml(s.id)}" ${s.enabled ? 'checked' : ''} />
            <div style="flex:1;min-width:0;">
              <strong style="font-size:12px;">${escapeHtml(s.name)}</strong>
              <span class="badge badge-muted" style="font-size:9px;margin-left:4px;">${escapeHtml(s.transport)}</span>
              <div style="font-size:11px;color:var(--text-muted);">${escapeHtml(s.description || '')} ${s.envVarNames?.length ? `· env: <code>${escapeHtml(s.envVarNames.join(', '))}</code>` : ''}</div>
            </div>
          </div>
        `).join('')}
        <form id="local-mcp-add-form" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:4px;">
          <input name="name" placeholder="MCP name (e.g. Postgres)" required style="flex:1 1 130px;padding:5px 7px;font-size:11px;border:1px solid var(--color-border);border-radius:6px;background:var(--bg-input,rgba(0,0,0,0.2));color:var(--text-primary);" />
          <input name="command" placeholder="Command (e.g. npx)" required style="flex:1 1 110px;padding:5px 7px;font-size:11px;border:1px solid var(--color-border);border-radius:6px;background:var(--bg-input,rgba(0,0,0,0.2));color:var(--text-primary);" />
          <input name="args" placeholder="Args (space-separated)" style="flex:1 1 150px;padding:5px 7px;font-size:11px;border:1px solid var(--color-border);border-radius:6px;background:var(--bg-input,rgba(0,0,0,0.2));color:var(--text-primary);" />
          <input name="envVars" placeholder="Env var names (e.g. DB_URL)" style="flex:1 1 140px;padding:5px 7px;font-size:11px;border:1px solid var(--color-border);border-radius:6px;background:var(--bg-input,rgba(0,0,0,0.2));color:var(--text-primary);" />
          <button type="submit" class="btn btn-secondary btn-sm">+ Add MCP</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-local-mcp-export">Export IDE JSON</button>
        </form>
        <pre id="local-mcp-export-preview" style="display:none;background:var(--bg-base);padding:8px;border-radius:6px;font-size:11px;max-height:180px;overflow:auto;"></pre>
      </div>
    `,
  });

  const localAiCard = card({
    accent: '#22c55e',
    badge: localModels.length ? liveBadge : foundationBadge,
    title: '🧠 Local Offline AI (Ollama & LM Studio)',
    body: localModels.length
      ? `Discovered <strong>${localModels.length}</strong> local model(s): ${localModels.slice(0, 6).map(m => `<code>${escapeHtml(m.model)}</code>`).join(', ')}`
      : `No local Ollama (<code>127.0.0.1:11434</code>) or LM Studio (<code>127.0.0.1:1234</code>) runtime detected yet. Start either app locally for zero-cost private inference.`,
    actions: `<button class="btn btn-secondary btn-sm" id="btn-local-ai-refresh">Re-scan Local Runtimes</button>`,
  });

  const scaffoldsCard = card({
    accent: '#3ECF8E',
    badge: liveBadge,
    title: '🚀 Local Workspace Scaffolds',
    body: `Generate starter configs safely inside <strong>${escapeHtml(wsName)}</strong> (never overwrites existing files without confirmation):`,
    actions: `
      <button class="btn btn-secondary btn-sm local-scaffold-btn" data-kind="github-ci">Scaffold GitHub CI</button>
      <button class="btn btn-secondary btn-sm local-scaffold-btn" data-kind="vercel">Scaffold vercel.json</button>
      <button class="btn btn-secondary btn-sm local-scaffold-btn" data-kind="supabase">Scaffold Supabase SQL</button>
    `,
  });

  el.innerHTML = `
    <div style="padding:12px;max-width:980px;">
      ${sectionTitle('Local & Desktop Apps Hub', `workspace: ${wsName}`)}
      ${jogCard}
      ${mcpCard}
      ${localAiCard}
      ${scaffoldsCard}
    </div>
  `;

  document.getElementById('btn-local-jog-scaffold')?.addEventListener('click', async () => {
    const tier = document.getElementById('local-jog-tier')?.value || 'jog-max';
    const out = document.getElementById('local-jog-output');
    const res = await postJson('/api/apps/local/jog-ci', { action: 'scaffold', runnerTier: tier });
    if (res?.ok) {
      if (out) {
        out.textContent = res.filesWritten?.length
          ? `Created ${res.filesWritten.join(', ')} with runs-on: ${tier}.`
          : `Skipped existing ${res.filesSkipped?.join(', ') || '.github/workflows/jog-ci.yml'} (already present).`;
      }
      render();
    } else {
      showAlert('Jog CI Scaffold Failed', res?.error || 'Could not write workflow.');
    }
  });

  document.getElementById('btn-local-jog-convert')?.addEventListener('click', async () => {
    const tier = document.getElementById('local-jog-tier')?.value || 'jog-max';
    const wf = document.getElementById('local-jog-wf-select')?.value || '';
    const out = document.getElementById('local-jog-output');
    if (!wf) return;
    const preview = await postJson('/api/apps/local/jog-ci', { action: 'convert', workflowPath: wf, runnerTier: tier, previewOnly: true });
    if (!preview?.ok) { showAlert('Jog CI Convert Failed', preview?.error || 'Unknown error'); return; }
    if (!preview.changed) {
      if (out) out.textContent = `${wf} has no ubuntu-* runs-on entries to convert.`;
      return;
    }
    if (!window.confirm(`Update ${preview.replacements} runs-on entry(s) in ${wf} to "${tier}"?\n\n${(preview.diffPreview || []).join('\n')}`)) return;
    const applied = await postJson('/api/apps/local/jog-ci', { action: 'convert', workflowPath: wf, runnerTier: tier, previewOnly: false });
    if (applied?.ok && out) {
      out.textContent = `Updated ${wf} (${applied.replacements} runner(s) switched to ${tier}).`;
      render();
    }
  });

  el.querySelectorAll('.local-mcp-toggle').forEach((chk) => {
    chk.addEventListener('change', async () => {
      await postJson('/api/apps/local/mcp', { action: 'toggle', id: chk.dataset.id, enabled: chk.checked });
      render();
    });
  });

  document.getElementById('local-mcp-add-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    const name = String(fd.get('name') || '').trim();
    const res = await postJson('/api/apps/local/mcp', {
      id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      name,
      transport: 'stdio',
      command: String(fd.get('command') || '').trim(),
      args: String(fd.get('args') || '').trim().split(/\s+/).filter(Boolean),
      envVarNames: String(fd.get('envVars') || '').split(/[,\s]+/).map(s => s.trim()).filter(Boolean),
      enabled: true,
    });
    if (res?.ok) render();
    else showAlert('MCP Server Rejected', res?.error || 'Invalid MCP server config.');
  });

  document.getElementById('btn-local-mcp-export')?.addEventListener('click', async () => {
    const res = await fetchJson('/api/apps/local/mcp?client=claude-desktop');
    const pre = document.getElementById('local-mcp-export-preview');
    if (pre && res?.ideConfig) {
      pre.style.display = 'block';
      pre.textContent = JSON.stringify(res.ideConfig, null, 2);
    }
  });

  document.getElementById('btn-local-ai-refresh')?.addEventListener('click', () => render());

  el.querySelectorAll('.local-scaffold-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const kind = btn.dataset.kind;
      const res = await postJson('/api/apps/local/scaffold', { kind });
      if (res?.ok) {
        const msg = res.filesWritten?.length
          ? `Created: ${res.filesWritten.join(', ')}`
          : `Already present (skipped): ${(res.filesSkipped || []).join(', ')}`;
        showAlert('Workspace Scaffold', msg);
      } else {
        showAlert('Scaffold Failed', res?.error || 'Unknown error');
      }
    });
  });
}

async function render() {
  const el = document.getElementById('apps-content');
  if (!el) return;
  const isHosted = typeof window !== 'undefined' && !!window.AGENT_OS_HOSTED;
  if (!isHosted) {
    await renderLocalAppsHub(el);
    return;
  }
  const [gh, slackStatus, discordStatus, telegramStatus, supabaseStatus, dreambaseStatus] = await Promise.all([
    fetchJson('/api/lobby/remote/integrations/github').catch(() => null),
    integStatus('slack'),
    integStatus('discord'),
    integStatus('telegram'),
    integStatus('supabase'),
    integStatus('dreambase'),
  ]);
  github = gh;
  const repo = github?.connected && github.repo ? github.repo : '';
  const repoLabel = repo ? `${escapeHtml(repo)}@${escapeHtml(github.branch || 'main')}` : '';

  const needsRepo = `<div style="font-size:11px; color:var(--color-yellow);">Connect a GitHub repository in the <strong>Lobby</strong> tab first.</div>`;

  // ── Deploy & CI (live, repo-scaffold) ──
  const vercel = card({
    accent: 'var(--color-cyan)', badge: liveBadge, title: '▲ Vercel — deploy',
    body: `Scaffold <code>vercel.json</code> + a GitHub Actions deploy workflow into ${repo ? `<strong>${repoLabel}</strong>` : 'your repo'}. Deploys run on <strong>your own</strong> Vercel, from your repo — Agent OS never holds your Vercel token (it lives in your repo's Actions secrets).`,
    actions: repo ? `<button class="btn btn-secondary btn-sm" id="btn-app-vercel">Set up Vercel deploy</button>` : needsRepo,
    foot: 'Push to your working branch → production deploy; open a PR → preview deploy.',
  });
  const ci = card({
    accent: 'var(--color-green)', badge: liveBadge, title: '✓ GitHub CI — build &amp; test',
    body: `Scaffold a GitHub Actions workflow so every push and PR — including the agents' <code>agent-os/session/*</code> work-session branch — runs install → lint → build → test on GitHub's runners. The lobby reads the results back to guide the agents (no shell on this host).`,
    actions: repo ? `<button class="btn btn-secondary btn-sm" id="btn-app-ci">Set up CI (build &amp; test)</button>` : needsRepo,
    foot: 'Steps use <code>--if-present</code>, so a repo without those scripts still passes until you add them.',
  });
  const jogHosted = card({
    accent: '#f59e0b', badge: '<span class="badge badge-success" style="font-size:10px;">Partner CI</span>', title: '⚡ Jog CI — fast drop-in GitHub Actions runners',
    body: `Cut private-repo GitHub Actions runner costs by up to ~80% with per-second billing and built-in caching. Set <code>runs-on: jog-max</code> (or <code>jog</code> / <code>jog-max-4vcpu</code>) in your workflow YAML.`,
    actions: `<a class="btn btn-primary btn-sm" href="${JOG_CI_REFERRAL_URL}" target="_blank" rel="noopener">Connect Jog CI →</a>`,
    foot: `Drop-in runner replacement for GitHub Actions · <a href="${JOG_CI_REFERRAL_URL}" target="_blank" rel="noopener">${JOG_CI_REFERRAL_URL}</a>`,
  });

  // ── Chat apps ──
  const slackFields = [
    { key: 'bot_token', placeholder: 'Slack bot token (xoxb-…)', type: 'password' },
    { key: 'external_id', placeholder: 'Channel ID — e.g. C0123ABC (required to relay)' },
  ];
  const slack = card({
    accent: '#611f69', badge: slackStatus?.connected ? liveBadge : foundationBadge, title: 'Slack',
    body: `Mirror the swarm's messages into a Slack channel so you can watch the fleet from where your team works. Paste a <strong>bot token</strong> from your own Slack app and the <strong>channel ID</strong> to post into (invite the bot to that channel first). Sealed per-lobby, never shared.`,
    actions: slackStatus?.connected ? connectedRow('slack', slackStatus) : connectRow('slack', slackFields),
    foot: 'Outbound relay (swarm → your channel). Owner-connected. <a href="https://api.slack.com/apps" target="_blank" rel="noopener">Create an app →</a>',
  });
  const discordFields = [
    { key: 'bot_token', placeholder: 'Discord bot token', type: 'password' },
    { key: 'external_id', placeholder: 'Channel ID (required to relay)' },
  ];
  const discord = card({
    accent: '#5865F2', badge: discordStatus?.connected ? liveBadge : foundationBadge, title: 'Discord',
    body: `Mirror the swarm's messages into a Discord channel. Paste a <strong>bot token</strong> from your own Discord app and the <strong>channel ID</strong> to post into (the bot must be in that server/channel). Sealed per-lobby, never shared.`,
    actions: discordStatus?.connected ? connectedRow('discord', discordStatus) : connectRow('discord', discordFields),
    foot: 'Outbound relay (swarm → your channel). Owner-connected. <a href="https://discord.com/developers/applications" target="_blank" rel="noopener">Create a bot →</a>',
  });
  const telegramFields = [
    { key: 'bot_token', placeholder: 'Telegram bot token', type: 'password' },
    { key: 'external_id', placeholder: 'Chat ID — e.g. -1001234567890 (required to relay)' },
  ];
  const telegram = card({
    accent: '#229ED9', badge: telegramStatus?.connected ? liveBadge : foundationBadge, title: 'Telegram',
    body: `Mirror the swarm's messages into a Telegram chat/channel for mobile-first visibility. Paste a <strong>bot token</strong> from <code>@BotFather</code> and the <strong>chat ID</strong> to post into (add the bot to the chat first). Sealed per-lobby, never shared.`,
    actions: telegramStatus?.connected ? connectedRow('telegram', telegramStatus) : connectRow('telegram', telegramFields),
    foot: 'Outbound relay (swarm → your chat). Owner-connected. <a href="https://core.telegram.org/bots#botfather" target="_blank" rel="noopener">Create a bot →</a>',
  });

  // ── Data & stats ──
  const supabaseConnected = !!supabaseStatus?.connected;
  const supabaseUrl = (supabaseStatus?.scopes || []).find(s => String(s).startsWith('url:'))?.slice(4) || '';
  const supabaseFields = [
    { key: 'service_key', placeholder: 'Supabase service key', type: 'password' },
    { key: 'project_url', placeholder: 'https://<ref>.supabase.co' },
  ];
  const supabaseActions = supabaseConnected
    ? `${connectedRow('supabase', { ...supabaseStatus, account: supabaseStatus.account || supabaseUrl })}
       ${repo ? `<button class="btn btn-secondary btn-sm" id="btn-app-supabase-scaffold" style="margin-top:8px;">Scaffold schema &amp; migrations</button>` : needsRepo}`
    : connectRow('supabase', supabaseFields);
  const supabase = card({
    accent: '#3ECF8E', badge: supabaseConnected ? liveBadge : foundationBadge, title: 'Supabase — hosted DB',
    body: `Connect <strong>your own</strong> Supabase project as the hosted database for what the swarm builds. Paste your project's <strong>service key</strong> + <strong>URL</strong>; Agent OS seals them per-lobby (never shared) and can scaffold a <code>supabase/</code> migrations folder into your repo.`,
    actions: supabaseActions,
    foot: 'Owner-connected: your Supabase project + service key, scoped to this lobby. <a href="https://supabase.com/dashboard" target="_blank" rel="noopener">Open dashboard →</a>',
  });
  const dreambaseConnected = !!dreambaseStatus?.connected;
  const dreambaseFields = [
    { key: 'api_key', placeholder: 'dreambase API key', type: 'password' },
    { key: 'project_id', placeholder: 'Project ID (optional)' },
  ];
  const dreambaseActions = !supabaseConnected
    ? `<div style="font-size:11px; color:var(--color-yellow);">Connect <strong>Supabase</strong> above first — dreambase surfaces stats on top of it.</div>`
    : dreambaseConnected ? connectedRow('dreambase', dreambaseStatus) : connectRow('dreambase', dreambaseFields);
  const dreambase = card({
    accent: '#7c5cff', badge: dreambaseConnected ? liveBadge : supabaseConnected ? foundationBadge : plannedBadge, title: 'dreambase.io — stats',
    body: `Surface project stats and analytics on top of your connected Supabase — usage, growth and health at a glance. Paste your <strong>dreambase API key</strong> (and optionally a project ID); sealed per-lobby, never shared.`,
    actions: dreambaseActions,
    foot: 'Owner-connected: your dreambase account, scoped to this lobby. <a href="https://dreambase.io" target="_blank" rel="noopener">dreambase.io →</a>',
  });

  el.innerHTML = `
    <section id="apps-workspace-controls" data-hosted-controls tabindex="-1"></section>
    ${sectionTitle('Deploy &amp; CI', repo ? repoLabel : 'no repo connected')}
    ${vercel}
    ${card({ accent: 'var(--color-border)', badge: '', title: 'Vercel Sandbox', body: 'Connect a Vercel project to run lobby tasks in disposable workspaces.',
      actions: '<button class="btn btn-secondary btn-sm" type="button" id="btn-app-vercel-sandbox" aria-controls="apps-workspace-controls">Set up Vercel Sandbox</button>' })}
    ${ci}
    ${jogHosted}
    ${sectionTitle('Chat apps', 'reach the swarm where your team is')}
    ${slack}${discord}${telegram}
    ${sectionTitle('Data &amp; stats')}
    ${supabase}${dreambase}
  `;

  void mountHostedControls(el.querySelector('[data-hosted-controls]'));
  el.querySelector('#btn-app-vercel-sandbox').addEventListener('click', () => {
    const provider = el.querySelector('[data-provider] select[name="provider"]');
    if (!provider?.querySelector('option[value="vercel-sandbox"]')) {
      el.querySelector('[data-hosted-controls]').focus();
      return;
    }
    provider.value = 'vercel-sandbox';
    provider.dispatchEvent(new Event('change'));
    provider.focus();
  });
  document.getElementById('btn-app-vercel')?.addEventListener('click', () => scaffold('scaffold-vercel', 'Vercel deploy', el));
  document.getElementById('btn-app-ci')?.addEventListener('click', () => scaffold('scaffold-ci', 'CI', el));
  wireOwnerIntegration('slack', slackFields);
  wireOwnerIntegration('discord', discordFields);
  wireOwnerIntegration('telegram', telegramFields);
  wireOwnerIntegration('supabase', supabaseFields);
  wireOwnerIntegration('dreambase', dreambaseFields);
  document.getElementById('btn-app-supabase-scaffold')?.addEventListener('click', () => scaffold('scaffold-supabase', 'Supabase migrations', el));
}

async function scaffold(endpoint, label, el) {
  const btnSel = endpoint === 'scaffold-vercel' ? '#btn-app-vercel'
    : endpoint === 'scaffold-ci' ? '#btn-app-ci'
    : '#btn-app-supabase-scaffold';
  const btn = el.querySelector(btnSel);
  const original = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = `Scaffolding ${label}…`; }
  const res = await fetchJson(`/api/lobby/remote/repo/${endpoint}`, { method: 'POST' });
  if (res && res.ok) {
    if (endpoint === 'scaffold-supabase') {
      const filesNote = res.files_committed
        ? `Committed ${res.files_committed} file(s) to ${res.repo}@${res.branch}: a <code>supabase/</code> migrations folder + <code>agent-os/SUPABASE-SETUP.md</code>.`
        : `The Supabase scaffold is already present in ${res.repo}@${res.branch}.`;
      showHtmlAlert('Supabase Scaffolded', `
        <div style="text-align:left; font-size:13px; line-height:1.6;">
          <p>${filesNote}</p>
          <p style="margin-top:10px;">Migrations run against <strong>your own</strong> Supabase project. Your service key stays sealed per-lobby and is never committed — the setup doc shows how to add it as a repo Actions secret if you want CI to apply migrations.</p>
        </div>`);
      render();
      return;
    }
    if (endpoint === 'scaffold-vercel') {
      const secrets = (res.required_secrets || []).map(s => `<code>${s}</code>`).join(', ');
      const filesNote = res.files_committed
        ? `Committed ${res.files_committed} file(s) to ${res.repo}@${res.branch}: <code>vercel.json</code>, <code>.github/workflows/deploy-vercel.yml</code>, <code>agent-os/VERCEL-SETUP.md</code>.`
        : `The Vercel deploy scaffold is already present in ${res.repo}@${res.branch}.`;
      showHtmlAlert('Vercel Deploy Scaffolded', `
        <div style="text-align:left; font-size:13px; line-height:1.6;">
          <p>${filesNote}</p>
          <p style="margin-top:10px;">Deploys run on <strong>your own</strong> Vercel, from your repo. Add these three <strong>GitHub Actions secrets</strong> (Settings → Secrets and variables → Actions) from your Vercel account:</p>
          <p style="margin:8px 0;">${secrets}</p>
          <p style="font-size:12px; color:var(--text-muted);">Full steps in <code>agent-os/VERCEL-SETUP.md</code>. Agent OS never stores your Vercel token.</p>
        </div>`);
    } else {
      const filesNote = res.files_committed
        ? `Committed ${res.files_committed} file(s) to ${res.repo}@${res.branch}: <code>.github/workflows/ci.yml</code>, <code>agent-os/CI.md</code>.`
        : `CI is already set up in ${res.repo}@${res.branch}.`;
      showHtmlAlert('CI Scaffolded', `
        <div style="text-align:left; font-size:13px; line-height:1.6;">
          <p>${filesNote}</p>
          <p style="margin-top:10px;">Every push and pull request — including the agents' <code>agent-os/session/*</code> work-session branch — now runs <strong>install → lint → build → test</strong> on GitHub's runners.</p>
          <p style="font-size:12px; color:var(--text-muted);">Details in <code>agent-os/CI.md</code>; the lobby reads these results back so agents can fix a red run.</p>
        </div>`);
    }
    render();
  } else {
    if (btn) { btn.disabled = false; btn.textContent = original || `Set up ${label}`; }
    showAlert(`${label} Scaffold Failed`, res?.error || 'Unknown error');
  }
}

registerTab('apps', { onActivate: render });
