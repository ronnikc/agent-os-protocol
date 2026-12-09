// SPDX-License-Identifier: Apache-2.0
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isAllowedLoopbackOrigin, redactSensitiveText } from '@agent-os-protocol/protocol-core';

const run = promisify(execFile);
const slugPattern = /^[a-z0-9][a-z0-9-]{0,59}$/;
const customAgentSlugPattern = /^[a-z][a-z0-9-]{1,63}$/;
const pending = new Set<string>();

function formatCustomAgentMarkdown(slug: string, title: string, tools: string, content: string, source?: string): string {
  const cleanTitle = title.replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
  const cleanTools = tools === 'standard' ? 'standard' : 'read-only';
  const trimmed = content.trim();
  if (/^Title:\s*.+$/m.test(trimmed) && /^Slug:\s*.+$/m.test(trimmed)) {
    return trimmed + '\n';
  }
  const lines = [
    `Title: ${cleanTitle}`,
    `Slug: ${slug}`,
    `Scope: Local custom agent (${cleanTools} tools)`,
    `Tools: ${cleanTools}`,
  ];
  if (source) lines.push(`Source: ${source.replace(/[\r\n]+/g, ' ').trim().slice(0, 200)}`);
  lines.push('', trimmed, '');
  return lines.join('\n');
}

export async function handleLocalTraining(
  req: IncomingMessage,
  res: ServerResponse,
  workspace: string,
  userDataDir?: string,
) {
  function json(status: number, value: object) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  }
  const host = req.headers.host ?? '';
  if (!/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host) ||
      !isAllowedLoopbackOrigin(req.headers.origin, host) ||
      req.headers['sec-fetch-site'] === 'cross-site') return json(403, { error: 'Use the local Panel to manage training.' });
  const dataRoot = userDataDir?.trim() || process.env.AGENT_OS_USER_DATA_DIR?.trim() || join(workspace, 'agent-os');
  const inbox = join(dataRoot, 'training', 'inbox');
  const trained = userDataDir?.trim() || process.env.AGENT_OS_USER_DATA_DIR?.trim()
    ? join(dataRoot, 'training', 'skills-trained')
    : join(workspace, 'agent-os', 'sub-agents', 'skills', 'trained');
  const customAgentInbox = join(dataRoot, 'training', 'inbox', 'agents');
  const customAgentActive = join(dataRoot, 'training', 'agents');

  async function getDraft(agent: string, skill: string) {
    const [draft, active] = await Promise.all([
      readFile(join(inbox, agent, skill, 'SKILL.md'), 'utf8').catch(() => ''),
      readFile(join(trained, agent, skill, 'SKILL.md'), 'utf8').catch(() => ''),
    ]);
    if (!draft && !active) return;
    return { id: agent + '/' + skill, slug: agent, title: skill, kind: 'train',
      status: active ? 'active' : 'draft', content: (active || draft).slice(0, 24000) };
  }

  async function getCustomAgentDraft(slug: string) {
    const [draft, active] = await Promise.all([
      readFile(join(customAgentInbox, `${slug}.md`), 'utf8').catch(() => ''),
      readFile(join(customAgentActive, `${slug}.md`), 'utf8').catch(() => ''),
    ]);
    const raw = active || draft;
    if (!raw) return;
    const title = raw.match(/^Title:\s*(.+)$/m)?.[1]?.trim() || slug;
    const tools = raw.match(/^Tools:\s*(.+)$/m)?.[1]?.trim() === 'standard' ? 'standard' : 'read-only';
    const source = raw.match(/^Source:\s*(.+)$/m)?.[1]?.trim();
    return {
      id: `agent/${slug}`,
      slug,
      title,
      kind: source ? 'import' : 'create',
      tools,
      ...(source ? { source } : {}),
      status: active ? 'active' : 'draft',
      content: raw.slice(0, 24000),
    };
  }

  try {
    if (req.method === 'GET') {
      const drafts = new Map();
      for (const base of [inbox, trained]) {
        for (const agent of await readdir(base, { withFileTypes: true }).catch(() => [])) {
          if (!agent.isDirectory() || agent.name === 'agents' || !slugPattern.test(agent.name)) continue;
          for (const skill of await readdir(join(base, agent.name), { withFileTypes: true }).catch(() => [])) {
            if (!skill.isDirectory() || !slugPattern.test(skill.name)) continue;
            const draft = await getDraft(agent.name, skill.name);
            if (draft) drafts.set(draft.id, draft);
          }
        }
      }
      for (const base of [customAgentInbox, customAgentActive]) {
        for (const entry of await readdir(base, { withFileTypes: true }).catch(() => [])) {
          if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
          const slug = entry.name.slice(0, -3);
          if (!customAgentSlugPattern.test(slug)) continue;
          const draft = await getCustomAgentDraft(slug);
          if (draft) drafts.set(draft.id, draft);
        }
      }
      return json(200, { drafts: [...drafts.values()] });
    }
    if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(415, { error: 'Expected JSON.' });
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length <= 24000) chunks.push(chunk);
    }
    if (length > 24000) return json(413, { error: 'Training request is too large.' });
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const saving = body.action === 'save';

    // Handle local custom agent creation / import / activation / retirement
    const isCustomAgent = (saving && (body.kind === 'create' || body.kind === 'import'))
      || (!saving && typeof body.id === 'string' && body.id.startsWith('agent/'));
    if (isCustomAgent) {
      const slug = saving ? String(body.slug || '').trim() : String(body.id).slice('agent/'.length);
      if (!customAgentSlugPattern.test(slug)) {
        return json(400, { error: 'Enter a lowercase slug starting with a letter (2-64 chars, letters/numbers/hyphens).' });
      }
      const operation = join(workspace, 'agent', slug);
      if (pending.has(operation)) return json(409, { error: 'Another action is running for this agent.' });
      pending.add(operation);
      try {
        const existing = await getCustomAgentDraft(slug);
        if (saving) {
          if (existing) return json(409, { error: 'A local agent draft with this slug already exists.' });
          const title = typeof body.title === 'string' ? body.title.trim() : '';
          const content = typeof body.content === 'string' ? body.content.trim() : '';
          if (!title || title.length > 120) return json(400, { error: 'Enter an agent name (max 120 chars).' });
          if (!content || content.length > 16000) return json(400, { error: 'Enter agent instructions (max 16000 chars).' });
          const scanned = redactSensitiveText(content);
          if (scanned.redacted) {
            return json(400, { error: `Agent instructions appear to contain sensitive credentials (${scanned.categories.join(', ')}). Remove secrets before saving.` });
          }
          const tools = body.tools === 'standard' ? 'standard' : 'read-only';
          const source = typeof body.source === 'string' && body.source.trim() ? body.source.trim() : undefined;
          await mkdir(customAgentInbox, { recursive: true });
          const formatted = formatCustomAgentMarkdown(slug, title, tools, content, source);
          await writeFile(join(customAgentInbox, `${slug}.md`), formatted, { encoding: 'utf8', mode: 0o600 });
          return json(201, { draft: await getCustomAgentDraft(slug) });
        }
        if (body.action === 'activate' && existing?.status === 'draft') {
          if (body.confirmTools !== true) {
            return json(400, { error: 'Approve tool access before activating this custom agent.' });
          }
          await mkdir(customAgentActive, { recursive: true });
          const draftContent = await readFile(join(customAgentInbox, `${slug}.md`), 'utf8');
          await writeFile(join(customAgentActive, `${slug}.md`), draftContent, { encoding: 'utf8', mode: 0o600 });
          return json(200, { ok: true, draft: await getCustomAgentDraft(slug) });
        }
        if (body.action === 'retire' && existing?.status === 'active') {
          await mkdir(customAgentInbox, { recursive: true });
          const activeContent = await readFile(join(customAgentActive, `${slug}.md`), 'utf8');
          await writeFile(join(customAgentInbox, `${slug}.md`), activeContent, { encoding: 'utf8', mode: 0o600 });
          await unlink(join(customAgentActive, `${slug}.md`)).catch(() => {});
          return json(200, { ok: true, draft: await getCustomAgentDraft(slug) });
        }
        return json(409, { error: 'That action is unavailable for this agent draft.' });
      } finally {
        pending.delete(operation);
      }
    }

    const [agent, skill, extra] = saving
      ? [body.slug, typeof body.title === 'string' ? body.title.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') : '']
      : typeof body.id === 'string' ? body.id.split('/') : [];
    if (extra !== undefined || typeof agent !== 'string' || typeof skill !== 'string' ||
        !slugPattern.test(agent) || !slugPattern.test(skill)) return json(400, { error: 'Select a role and enter a valid lesson title.' });
    const cli = join(workspace, 'agent-os', 'scripts', 'train.mjs');
    const invoke = (args: string[]) => run(process.execPath, [cli, agent, ...args], { cwd: workspace, timeout: 10000 });
    const operation = join(workspace, agent, skill);
    if (pending.has(operation)) return json(409, { error: 'Another action is running for this lesson.' });
    pending.add(operation);
    try {
      const draft = await getDraft(agent, skill);
      if (saving) {
        if (draft) return json(409, { error: 'A lesson with this name already exists.' });
        if (body.kind !== 'train' || typeof body.content !== 'string' || !body.content.trim() || body.content.length > 16000)
          return json(400, { error: 'Enter training guidance.' });
        const dir = await mkdtemp(join(tmpdir(), 'agent-os-panel-training-'));
        const source = join(dir, 'guidance.md');
        try {
          await writeFile(source, body.content, { mode: 0o600 });
          await invoke(['--source', source, '--skill', skill]);
          return json(201, { draft: await getDraft(agent, skill) });
        } finally {
          await unlink(source).catch(() => {});
          await rmdir(dir).catch(() => {});
        }
      }
      if (body.action === 'activate' && draft?.status === 'draft') await invoke(['--activate', skill]);
      else if (body.action === 'retire' && draft?.status === 'active') await invoke(['--deactivate', skill]);
      else return json(409, { error: 'That action is unavailable for this lesson.' });
      return json(200, { ok: true });
    } finally {
      pending.delete(operation);
    }
  } catch (error) {
    const result = error as { stderr?: string };
    return json(400, { error: result.stderr?.split(/\r?\n/)[0] || 'Local training could not be completed.' });
  }
}
