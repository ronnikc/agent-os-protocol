#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Workbench thread truthfulness & durable publication recovery (v5.1–v5.3 release review fixes).
 *
 * Boots the REAL Local Panel (`node --import tsx agent-os-panel-server.ts`, so a SIGKILL really kills
 * the Panel process) against a temp Git repository whose `origin` fetch URL is a github.com URL and
 * whose push URL is a local bare repository. `GIT_ALLOW_PROTOCOL=file` keeps every git call local.
 * The Panel's GitHub PR provider talks to a fake GitHub REST API on loopback
 * (`AGENT_OS_GITHUB_API_URL`), which can SIGKILL the Panel at a chosen point.
 *
 * 1. Permission modes: one thread per mode; the server's mode survives a hard restart; the UI state
 *    helper shows exactly that mode, and a neutral state for the shared workspace / unknown modes.
 * 2. Workspaces: a failed worktree creation leaves no thread, branch or worktree; dedicated threads
 *    have distinct real worktrees (a change in A is absent from B's and the shared review target);
 *    a missing worktree is `409 WORKBENCH_WORKTREE_MISSING`, recovered only by an explicit
 *    recreate or convert-to-shared.
 * 3. Interrupt after push, restart, recover through the HTTP routes only (ids come from the
 *    listing route): original branch, one commit, one PR.
 * 4. Interrupt after the remote PR was created, restart with a rotated signer: fresh approval over
 *    the SAME terms, reconcile the existing PR, no second PR.
 * 5. A v5.3-style record (no stored terms/receipt) whose terms drifted: fresh approval for the same
 *    operation and branch, never a new operation; an operation that never reached the remote can be
 *    discarded.
 * 6. Strict, loopback-only, hosted-denied routes; compiled UI carries the recovery UI and none of the
 *    internal sprint labels.
 * 7. R4 review regressions:
 *    C. a publication pushed to a remote with no PR provider (`manual_required`) is settled: listed as
 *       "pushed; open the PR manually", never recoverable, never locking the selection, dismissable;
 *    D. recreating a worktree the user deleted works on the first try; a folder at the worktree path
 *       that is not this repository's worktree is refused with a 409 and never deleted;
 *    I. abandoning a `committed` publication whose push landed before the crash reconciles it to
 *       `pushed` instead (unreachable remote: typed retryable refusal); a re-staged selection cannot
 *       publish a second branch/PR next to it.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  buildDecisionReceiptPayload,
  checkLegacyJobDefinitionCompatibility,
  COMPATIBILITY_INVENTORY_V5_TO_V6,
  computeSnapshotDigest,
  ProfileMigrationJournal,
  restoreWithAdmissionClosed,
  signDecisionReceiptEd25519,
  SUPPORTED_UPGRADE_PATHS_V6,
  verifyNoAuthorityOrBalanceRegression,
  type ProfileSnapshotState,
} from '@agent-os-protocol/protocol-core';
import {
  describeManualPr,
  describePermissionMode,
  describeWorkspace,
  deriveOperationId,
  pickRecoverablePublication,
  restorePublication,
  selectionLockedBy,
  threadOptionLabel,
} from '../../apps/workbench-ui/src/workbench-state.js';
import type { PublishOperationRecord, RecoverablePublication, WorkbenchThreadSummary } from '../../apps/workbench-ui/src/api.js';
import { handleWorkbenchRoutes } from './panel-routes/workbench-routes.js';
import { ThreadWorkbenchManager } from '@agent-os-protocol/protocol-core';
import { WorkbenchPublicationCoordinator } from '../../packages/relay/src/workbench-publisher.js';
import { createTaskWorktree, removeTaskWorktree } from '../../packages/relay/src/worktree-manager.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const PANEL_SCRIPT = join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts');
const MODES = ['supervised', 'auto-accept-edits', 'policy-auto', 'full-access'] as const;

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    failures.push(name);
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function real(p: string): string {
  return realpathSync.native(p);
}

// ── Fake GitHub REST API (the provider's injected base URL seam) ──

interface FakePr { number: number; head: string; headSha: string; base: string; title: string }

class FakeGitHub {
  server: Server;
  port = 0;
  prs: FakePr[] = [];
  createCalls = 0;
  listCalls = 0;
  authHeaders = new Set<string>();
  /** Return true when the hook handled (e.g. killed the Panel); the request then gets no answer. */
  onList: ((req: IncomingMessage, res: ServerResponse) => boolean) | null = null;
  onCreated: ((pr: FakePr, req: IncomingMessage, res: ServerResponse) => boolean) | null = null;

  constructor(private readonly headShaOf: (branch: string) => string) {
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as AddressInfo).port;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  prsFor(branch: string): FakePr[] {
    return this.prs.filter((p) => p.head === branch);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.authHeaders.add(String(req.headers.authorization ?? ''));
    const u = new URL(req.url ?? '/', this.url);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (u.pathname !== '/repos/acme/app/pulls') {
      json(404, { message: 'Not Found' });
      return;
    }
    if (req.method === 'GET') {
      this.listCalls += 1;
      if (this.onList?.(req, res)) return;
      const head = (u.searchParams.get('head') ?? '').replace(/^acme:/, '');
      json(200, this.prsFor(head).map((p) => ({ html_url: `https://github.com/acme/app/pull/${p.number}`, number: p.number, state: 'open', draft: false, head: { sha: p.headSha, ref: p.head, repo: { full_name: 'acme/app' } }, base: { ref: p.base } })));
      return;
    }
    if (req.method === 'POST') {
      this.createCalls += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { title: string; head: string; base: string };
      if (this.prsFor(body.head).length > 0) {
        json(422, { message: 'Validation Failed', errors: [{ message: 'A pull request already exists' }] });
        return;
      }
      const pr: FakePr = { number: 100 + this.prs.length, head: body.head, headSha: this.headShaOf(body.head), base: body.base, title: body.title };
      this.prs.push(pr);
      if (this.onCreated?.(pr, req, res)) return;
      json(201, { html_url: `https://github.com/acme/app/pull/${pr.number}`, number: pr.number });
      return;
    }
    json(405, { message: 'method' });
  }
}

// ── Real Panel process ──

interface Panel { child: ChildProcess; baseUrl: string; output: () => string; operatorSession?: string }

async function pairPanel(panel: Panel): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const code = /\/workbench\/pair#code=([A-Za-z0-9_~.-]+)/.exec(panel.output())?.[1];
    if (code) {
      const r = await fetch(`${panel.baseUrl}/api/workbench/operator/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: panel.baseUrl },
        body: JSON.stringify({ code }),
      });
      if (r.ok) {
        const json = (await r.json()) as { operatorSession?: string };
        if (typeof json.operatorSession === 'string') {
          panel.operatorSession = json.operatorSession;
          return;
        }
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Could not pair operator in verify-phase37-workbench-recovery');
}

async function bootPanel(env: Record<string, string>): Promise<Panel> {
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ['AGENT_OS_WORKBENCH_TRUSTED_SIGNERS_FILE', 'AGENT_OS_APPROVER_PUBKEY_PEM', 'GITHUB_TOKEN', 'GH_TOKEN']) delete base[k];
  // `--import tsx` runs the Panel in THIS child process (no tsx supervisor), so SIGKILL is a real crash.
  const child = spawn(process.execPath, ['--import', 'tsx', PANEL_SCRIPT, '--no-relay', '--port', '0'], {
    cwd: REPO_ROOT,
    env: { ...base, AGENT_OS_PANEL_NO_OPEN: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  const baseUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
    const timer = setTimeout(() => rejectUrl(new Error(`Panel did not start. Output:\n${out}`)), 40_000);
    const scan = (chunk: Buffer) => {
      out += chunk.toString('utf8');
      const m = out.match(/http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolveUrl(`http://127.0.0.1:${m[1]}`);
      }
    };
    child.stdout?.on('data', scan);
    child.stderr?.on('data', scan);
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Panel exited early (${code}). Output:\n${out}`));
    });
  });
  // Wait until the HTTP API answers.
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/workbench/capabilities`);
      if (r.ok) break;
    } catch {
      // not yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const panelObj: Panel = { child, baseUrl, output: () => out };
  await pairPanel(panelObj);
  return panelObj;
}

async function waitExit(child: ChildProcess, ms = 15_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveExit) => {
    const timer = setTimeout(resolveExit, ms);
    child.once('exit', () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}

async function hardKill(panel: Panel | null): Promise<void> {
  if (!panel) return;
  if (panel.child.exitCode === null && panel.child.signalCode === null) panel.child.kill('SIGKILL');
  await waitExit(panel.child);
}

async function api(
  panel: Panel,
  method: string,
  path: string,
  body?: unknown,
  rawBody?: string,
): Promise<{ status: number; body: Record<string, any> }> {
  const headers: Record<string, string> = {};
  if (body !== undefined || rawBody !== undefined) headers['Content-Type'] = 'application/json';
  if (panel.operatorSession) {
    headers.Origin = panel.baseUrl;
    headers['X-Agent-OS-Operator-Session'] = panel.operatorSession;
  }
  const res = await fetch(`${panel.baseUrl}${path}`, {
    method,
    headers,
    body: rawBody ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let parsed: Record<string, any> = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed };
}

/** Request with an arbitrary Origin header (fetch cannot forge some headers). */
function rawRequest(url: string, method: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolveStatus, rejectStatus) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      res.resume();
      resolveStatus(res.statusCode ?? 0);
    });
    req.on('error', rejectStatus);
    req.end();
  });
}

function signApproval(keys: { privateKey: string; publicKey: string }, planId: string, threadId: string, termsDigest: string) {
  const payload = buildDecisionReceiptPayload({
    request_id: planId,
    lobby_id: 'local',
    decision: 'approved',
    agent_id: threadId,
    terms_digest: termsDigest,
    decided_by: 'did:ccd:testnet:reviewer',
    decided_at: new Date().toISOString(),
  });
  return signDecisionReceiptEd25519(payload, { privateKey: keys.privateKey, publicKey: keys.publicKey, signerId: 'did:ccd:testnet:reviewer' });
}

function editLine(dir: string, idx: number, text: string): void {
  const lines = readFileSync(join(dir, 'app.txt'), 'utf8').trimEnd().split('\n');
  lines[idx] = text;
  writeFileSync(join(dir, 'app.txt'), `${lines.join('\n')}\n`, 'utf8');
}

function findFile(root: string, name: string): string | null {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, entry.name);
    if (entry.isFile() && entry.name === name) return p;
    if (entry.isDirectory()) {
      const hit = findFile(p, name);
      if (hit) return hit;
    }
  }
  return null;
}

async function main() {
  console.log('verify-phase37-workbench-recovery — thread modes, workspaces & durable publication recovery\n');

  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-wb-recovery-'));
  const repo = join(scratch, 'project');
  const bare = join(scratch, 'remote.git');
  const userData = join(scratch, 'user-data');
  mkdirSync(repo, { recursive: true });
  mkdirSync(userData, { recursive: true });

  git(scratch, ['init', '--bare', '-b', 'main', bare]);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@agent-os.local']);
  git(repo, ['config', 'user.name', 'Agent OS Test']);
  // Fetch URL looks like GitHub (so the PR provider serves it); pushes go to the local bare repo.
  git(repo, ['remote', 'add', 'origin', 'https://github.com/acme/app.git']);
  git(repo, ['config', 'remote.origin.pushurl', bare]);
  writeFileSync(join(repo, 'app.txt'), `${Array.from({ length: 24 }, (_, i) => `line ${i + 1}`).join('\n')}\n`, 'utf8');
  writeFileSync(join(repo, '.gitignore'), '.agent-os/\n', 'utf8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'chore: fixture']);
  git(repo, ['push', 'origin', 'main']);

  const keyA = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const keyB = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

  const github = new FakeGitHub((branch) => {
    try {
      return git(bare, ['rev-parse', `refs/heads/${branch}`]);
    } catch {
      return '';
    }
  });
  await github.start();

  const panelEnv = (signer: string): Record<string, string> => ({
    AGENT_OS_USER_DATA_DIR: userData,
    AGENT_OS_ACTIVE_WORKSPACE_DIR: repo,
    AGENT_OS_APP_RESOURCES_DIR: REPO_ROOT,
    AGENT_OS_WORKBENCH_TRUSTED_SIGNERS: signer,
    AGENT_OS_GITHUB_API_URL: github.url,
    GH_TOKEN: 'test-token',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_TERMINAL_PROMPT: '0',
  });

  let panel: Panel | null = null;
  const restart = async (signer = keyA.publicKey) => {
    await hardKill(panel);
    panel = await bootPanel(panelEnv(signer));
    return panel;
  };

  const threadByTitle = async (p: Panel, title: string): Promise<WorkbenchThreadSummary> => {
    const res = await api(p, 'GET', '/api/workbench/threads?page_size=200');
    assert.equal(res.status, 200);
    const t = (res.body.data as WorkbenchThreadSummary[]).find((x) => x.title === title);
    assert.ok(t, `thread "${title}" listed by the restarted Panel`);
    return t;
  };

  /** Create a dedicated thread, change line `idx` in ITS worktree, stage that hunk and preview it. */
  const prepareDedicatedPublication = async (p: Panel, title: string, idx: number, commitMessage: string, destination = 'origin', existing?: WorkbenchThreadSummary) => {
    let t = existing;
    if (!t) {
      const created = await api(p, 'POST', '/api/workbench/threads', { title, provider: 'claude-cli', model: 'claude-sonnet-4', permissionMode: 'policy-auto' });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      t = created.body.thread as WorkbenchThreadSummary;
    }
    editLine(t.worktreePath, idx, `line ${idx + 1} — ${title}`);
    const rev = await api(p, 'GET', `/api/workbench/threads/${t.threadId}/review`);
    assert.equal(rev.status, 200, JSON.stringify(rev.body));
    const hunkIds = (rev.body.files[0].hunks as Array<{ hunkId: string }>).map((h) => h.hunkId);
    const hunkId = hunkIds[hunkIds.length - 1];
    const sel = await api(p, 'POST', `/api/workbench/threads/${t.threadId}/selection`, { expectedHead: rev.body.headSha, hunkIds: existing ? hunkIds : [hunkId], action: 'stage-for-pr' });
    assert.equal(sel.status, 200, JSON.stringify(sel.body));
    const prev = await api(p, 'POST', `/api/workbench/threads/${t.threadId}/pr-preview`, { planId: sel.body.planId, destination, baseBranch: 'main', commitMessage });
    assert.equal(prev.status, 200, JSON.stringify(prev.body));
    return { thread: t, hunkId, plan: sel.body as { planId: string; treeOid: string }, termsDigest: prev.body.termsDigest as string };
  };

  const publishBranches = (planId: string): string[] =>
    git(bare, ['for-each-ref', '--format=%(refname:short)', `refs/heads/agent-os/publish/${planId}-*`]).split('\n').filter(Boolean);

  try {
    await check('Failed worktree creation leaves no thread entry, branch or worktree', async () => {
      // A file where the worktrees directory must go makes `createTaskWorktree` fail on every platform.
      mkdirSync(join(repo, '.agent-os'), { recursive: true });
      writeFileSync(join(repo, '.agent-os', 'worktrees'), 'not a directory\n', 'utf8');
      const p = await restart();
      const ws = await api(p, 'GET', '/api/workbench/workspace');
      assert.equal(ws.status, 200);
      assert.equal(ws.body.isGitRepo, true);
      assert.equal(ws.body.defaultWorkspaceMode, 'dedicated');
      assert.equal(ws.body.name, basename(repo));
      const res = await api(p, 'POST', '/api/workbench/threads', { title: 'doomed', provider: 'claude-cli', model: 'm', permissionMode: 'supervised', workspaceMode: 'dedicated' });
      assert.equal(res.status, 500, JSON.stringify(res.body));
      assert.equal(res.body.code, 'WORKBENCH_WORKTREE_CREATE_FAILED');
      const list = await api(p, 'GET', '/api/workbench/threads');
      assert.equal(list.body.total, 0, 'no thread recorded');
      assert.equal(git(repo, ['branch', '--list', 'agent/workbench/*']), '', 'no branch left behind');
      const stateFile = findFile(userData, 'workbench-threads.json');
      if (stateFile) assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).threads, []);
      rmSync(join(repo, '.agent-os', 'worktrees'), { force: true });
    });

    const modeTitles = MODES.map((m) => `mode ${m}`);
    await check('One thread per permission mode: the server mode is shown, and survives a hard Panel restart', async () => {
      const p = panel!;
      for (const [i, mode] of MODES.entries()) {
        const res = await api(p, 'POST', '/api/workbench/threads', { title: modeTitles[i], provider: 'claude-cli', model: 'claude-sonnet-4', permissionMode: mode });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        const t = res.body.thread as WorkbenchThreadSummary;
        assert.equal(t.permissionMode, mode);
        assert.equal(t.workspaceMode, 'dedicated', 'a Git repo with commits defaults to a dedicated worktree');
        assert.equal(t.worktreeAvailable, true);
      }
      // Switch between them (the UI fetches each selected thread) …
      const listed = (await api(p, 'GET', '/api/workbench/threads?page_size=200')).body.data as WorkbenchThreadSummary[];
      for (const [i, mode] of MODES.entries()) {
        const id = listed.find((t) => t.title === modeTitles[i])!.threadId;
        const one = await api(p, 'GET', `/api/workbench/threads/${id}`);
        assert.equal(one.status, 200);
        const shown = describePermissionMode(id, one.body.thread);
        assert.equal(shown.state, 'known');
        assert.equal(shown.state === 'known' && shown.modeId, mode, `header shows ${mode}`);
      }
      // … and reload after a crash: the threads and their modes come back from disk.
      const p2 = await restart();
      for (const [i, mode] of MODES.entries()) {
        const t = await threadByTitle(p2, modeTitles[i]);
        assert.equal(t.permissionMode, mode);
        const shown = describePermissionMode(t.threadId, (await api(p2, 'GET', `/api/workbench/threads/${t.threadId}`)).body.thread);
        assert.equal(shown.state === 'known' && shown.modeId, mode);
      }
      // Neutral states: the shared workspace, a thread not loaded, a mode the UI does not know.
      assert.deepEqual(
        [describePermissionMode('active-workspace', null).state, describePermissionMode('thr_x', undefined).state, describePermissionMode('thr_x', { permissionMode: 'turbo' }).state],
        ['neutral', 'neutral', 'neutral'],
      );
      assert.match(describePermissionMode('active-workspace', null).label, /No thread mode/);
    });

    await check('Thread routes are strict, loopback-only, and never fall back for an unknown thread', async () => {
      const p = panel!;
      const unknownField = await api(p, 'POST', '/api/workbench/threads', { title: 't', provider: 'p', model: 'm', bogus: 1 });
      assert.deepEqual([unknownField.status, unknownField.body.code], [400, 'WORKBENCH_INVALID_REQUEST']);
      const badMode = await api(p, 'POST', '/api/workbench/threads', { title: 't', provider: 'p', model: 'm', permissionMode: 'yolo' });
      assert.deepEqual([badMode.status, badMode.body.code], [400, 'WORKBENCH_INVALID_REQUEST']);
      const unpairedElevated = await fetch(`${p.baseUrl}/api/workbench/threads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: p.baseUrl },
        body: JSON.stringify({ title: 't', provider: 'p', model: 'm', permissionMode: 'full-access', workspaceMode: 'shared' }),
      });
      assert.equal(unpairedElevated.status, 403);
      assert.equal(((await unpairedElevated.json()) as { code?: string }).code, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED');
      const badJson = await api(p, 'POST', '/api/workbench/threads', undefined, '{"title":');
      assert.deepEqual([badJson.status, badJson.body.code], [400, 'WORKBENCH_INVALID_JSON']);
      const huge = await api(p, 'POST', '/api/workbench/threads', undefined, JSON.stringify({ title: 'x'.repeat(1_200_000) }));
      assert.deepEqual([huge.status, huge.body.code], [413, 'WORKBENCH_BODY_TOO_LARGE']);
      const otherDir = await api(p, 'POST', '/api/workbench/threads', { title: 't', provider: 'p', model: 'm', projectDir: scratch });
      assert.equal(otherDir.status, 403, 'threads are pinned to the active workspace');
      const unknown = await api(p, 'GET', '/api/workbench/threads/thr_nope1234/review');
      assert.deepEqual([unknown.status, unknown.body.code], [404, 'THREAD_NOT_FOUND']);
      assert.equal(await rawRequest(`${p.baseUrl}/api/workbench/threads`, 'GET', { Origin: 'https://evil.test' }), 403);
      assert.equal(await rawRequest(`${p.baseUrl}/api/workbench/workspace`, 'GET', { Host: 'evil.test' }), 403);
      const pubs = await api(p, 'GET', '/api/workbench/threads/active-workspace/publications?x=1');
      assert.deepEqual([pubs.status, pubs.body.code], [400, 'WORKBENCH_INVALID_REQUEST']);

      // Hosted surfaces refuse thread and publication routes outright.
      const manager = new ThreadWorkbenchManager();
      const publisher = new WorkbenchPublicationCoordinator(join(scratch, 'hosted-state'));
      let status = 0;
      let sent: Record<string, unknown> = {};
      const handled = await handleWorkbenchRoutes(
        {
          req: { headers: { host: '127.0.0.1:4800' }, method: 'GET' } as unknown as IncomingMessage,
          res: {} as ServerResponse,
          url: new URL('http://127.0.0.1:4800/api/workbench/threads'),
          path: '/api/workbench/threads',
          method: 'GET',
          parseBody: async () => ({}),
          sendJson: (_res, data, st = 200) => { status = st; sent = data as Record<string, unknown>; },
          isAllowedLocalMutation: () => true,
          matchRoute: () => null,
          broadcastWs: () => undefined,
        },
        { manager, publisher, getSurface: () => 'hosted', getActiveWorkspaceDir: () => repo },
      );
      assert.equal(handled, true);
      assert.deepEqual([status, sent.code], [403, 'WORKBENCH_HOSTED_DENIED']);
    });

    await check('Dedicated threads get distinct real worktrees; a change in A is absent from B and the shared target', async () => {
      const p = panel!;
      const mk = async (title: string, workspaceMode?: 'dedicated' | 'shared') => {
        const res = await api(p, 'POST', '/api/workbench/threads', { title, provider: 'codex-cli', model: 'gpt-5', permissionMode: 'auto-accept-edits', ...(workspaceMode ? { workspaceMode } : {}) });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        return res.body.thread as WorkbenchThreadSummary;
      };
      const a = await mk('thread A');
      const b = await mk('thread B', 'dedicated');
      const s = await mk('thread S', 'shared');
      assert.equal(a.workspaceMode, 'dedicated');
      assert.notEqual(a.branch, b.branch);
      assert.notEqual(real(a.worktreePath), real(b.worktreePath));
      const listedWorktrees = git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).map((l) => real(l.slice('worktree '.length)));
      assert.ok(listedWorktrees.includes(real(a.worktreePath)) && listedWorktrees.includes(real(b.worktreePath)), 'git lists both worktrees');
      assert.equal(s.workspaceMode, 'shared');
      assert.equal(s.branch, null, 'a shared thread claims no branch');
      assert.equal(real(s.worktreePath), real(repo));

      editLine(a.worktreePath, 1, 'line 2 changed only in thread A');
      const revA = await api(p, 'GET', `/api/workbench/threads/${a.threadId}/review`);
      assert.equal(revA.status, 200);
      assert.equal(real(revA.body.worktreePath), real(a.worktreePath));
      assert.equal(revA.body.branch, a.branch);
      assert.equal(revA.body.files.length, 1);
      const hunkA = revA.body.files[0].hunks[0].hunkId as string;
      const revB = await api(p, 'GET', `/api/workbench/threads/${b.threadId}/review`);
      assert.equal(revB.body.files.length, 0, "A's change is absent from B's review target");
      const revS = await api(p, 'GET', `/api/workbench/threads/${s.threadId}/review`);
      assert.equal(revS.body.files.length, 0, "A's change is absent from the shared project directory");
      const crossStage = await api(p, 'POST', `/api/workbench/threads/${b.threadId}/selection`, { expectedHead: revB.body.headSha, hunkIds: [hunkA], action: 'stage-for-pr' });
      assert.equal(crossStage.status, 409, "B cannot stage A's hunk");

      // UI labels state the real target.
      const ws = (await api(p, 'GET', '/api/workbench/workspace')).body as never;
      assert.match(threadOptionLabel(s), /shared workspace/);
      assert.ok(threadOptionLabel(b).includes(b.branch!));
      const sDisplay = describeWorkspace(s.threadId, s, ws);
      assert.equal(sDisplay.kind, 'shared');
      assert.match(sDisplay.branchLabel, /no branch of its own/);
      assert.equal(describeWorkspace(a.threadId, a, ws).branchLabel, a.branch);
    });

    await check('A missing dedicated worktree is a typed 409 with explicit recreate / convert-to-shared recovery', async () => {
      const p = panel!;
      const a = await threadByTitle(p, 'thread A');
      git(repo, ['worktree', 'remove', '--force', a.worktreePath]);
      const rev = await api(p, 'GET', `/api/workbench/threads/${a.threadId}/review`);
      assert.equal(rev.status, 409);
      assert.equal(rev.body.code, 'WORKBENCH_WORKTREE_MISSING');
      assert.deepEqual(rev.body.recovery, ['recreate-worktree', 'convert-to-shared']);
      const sel = await api(p, 'POST', `/api/workbench/threads/${a.threadId}/selection`, { expectedHead: 'x', hunkIds: ['y'] });
      assert.equal(sel.body.code, 'WORKBENCH_WORKTREE_MISSING', 'selection never falls back to the project dir');
      assert.equal((await api(p, 'GET', `/api/workbench/threads/${a.threadId}`)).body.thread.worktreeAvailable, false);

      assert.equal((await api(p, 'POST', `/api/workbench/threads/${a.threadId}/workspace`, { action: 'nuke' })).status, 400);
      assert.equal((await api(p, 'POST', `/api/workbench/threads/${a.threadId}/workspace`, { action: 'recreate-worktree', extra: true })).status, 400);
      const recreated = await api(p, 'POST', `/api/workbench/threads/${a.threadId}/workspace`, { action: 'recreate-worktree' });
      assert.equal(recreated.status, 200, JSON.stringify(recreated.body));
      assert.equal(recreated.body.thread.branch, a.branch, 'the thread keeps its branch');
      assert.equal(recreated.body.thread.worktreeAvailable, true);
      assert.equal((await api(p, 'GET', `/api/workbench/threads/${a.threadId}/review`)).status, 200);
      const present = await api(p, 'POST', `/api/workbench/threads/${a.threadId}/workspace`, { action: 'convert-to-shared' });
      assert.deepEqual([present.status, present.body.code], [409, 'WORKBENCH_WORKTREE_PRESENT']);

      git(repo, ['worktree', 'remove', '--force', a.worktreePath]);
      const converted = await api(p, 'POST', `/api/workbench/threads/${a.threadId}/workspace`, { action: 'convert-to-shared' });
      assert.equal(converted.status, 200);
      assert.equal(converted.body.thread.workspaceMode, 'shared');
      assert.equal(converted.body.thread.branch, null);
      const revShared = await api(p, 'GET', `/api/workbench/threads/${a.threadId}/review`);
      assert.equal(real(revShared.body.worktreePath), real(repo));
    });

    await check('Interrupted after push: restart, rediscover via the listing route, resume → original branch, 1 commit, 1 PR', async () => {
      let p = panel!;
      const prep = await prepareDedicatedPublication(p, 'publish after push', 3, 'feat: recover after push');
      const receipt = signApproval(keyA, prep.plan.planId, prep.thread.threadId, prep.termsDigest);
      const crashed = p;
      github.onList = () => {
        crashed.child.kill('SIGKILL'); // crash right after the push checkpoint, before any PR call returns
        return true;
      };
      const publish = await api(p, 'POST', `/api/workbench/threads/${prep.thread.threadId}/pr`, {
        operationId: deriveOperationId(prep.plan.planId, prep.termsDigest),
        planId: prep.plan.planId, treeOid: prep.plan.treeOid, baseBranch: 'main', commitMessage: 'feat: recover after push', destination: 'origin', decisionReceipt: receipt,
      }).catch((err: unknown) => err);
      assert.ok(publish instanceof Error, 'the publish response was lost');
      await waitExit(crashed.child);
      github.onList = null;
      assert.equal(github.createCalls, 0);

      p = await restart();
      const thread = await threadByTitle(p, 'publish after push');
      const listing = await api(p, 'GET', `/api/workbench/threads/${thread.threadId}/publications`);
      assert.equal(listing.status, 200);
      assert.equal(listing.body.data.length, 1);
      const rec = listing.body.data[0] as RecoverablePublication;
      assert.equal(rec.operation.stage, 'pushed');
      assert.equal(rec.resumable, true);
      assert.equal(rec.operation.approvalOnFile, true);
      assert.equal((rec.operation as unknown as Record<string, unknown>).decisionReceipt, undefined, 'the stored receipt is never echoed');
      assert.equal(rec.publishTerms?.commitMessage, 'feat: recover after push');
      const restored = restorePublication(rec);
      assert.equal(restored.action, 'resume');
      assert.deepEqual(restored.hunkIds.length, 1, 'the original staged selection is restored');
      assert.ok((await api(p, 'GET', `/api/workbench/threads/${thread.threadId}`)).body.thread.publicationOperationIds.includes(rec.operation.operationId), 'thread <-> operation binding persisted');

      // A new operation id for the same plan would target another branch: refused.
      const second = await api(p, 'POST', `/api/workbench/threads/${thread.threadId}/pr`, {
        operationId: 'op-someone-else', planId: rec.plan!.planId, treeOid: rec.plan!.treeOid, baseBranch: 'main', commitMessage: 'feat: recover after push', destination: 'origin', decisionReceipt: receipt,
      });
      assert.deepEqual([second.status, second.body.code, second.body.operationId], [409, 'OPERATION_IN_PROGRESS', rec.operation.operationId]);

      const resumed = await api(p, 'POST', `/api/workbench/threads/${thread.threadId}/operations/${rec.operation.operationId}/resume`, {});
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
      assert.equal(resumed.body.operation.stage, 'completed');
      assert.equal(resumed.body.operation.publishBranch, rec.operation.publishBranch, 'original branch');
      assert.equal(resumed.body.operation.prStatus, 'created');
      assert.deepEqual(publishBranches(rec.plan!.planId), [rec.operation.publishBranch], 'exactly one publication branch');
      assert.equal(git(bare, ['rev-list', '--count', `${rec.plan!.expectedHead}..${rec.operation.publishBranch}`]), '1', 'exactly one commit');
      assert.equal(github.prsFor(rec.operation.publishBranch).length, 1, 'exactly one PR');
      assert.equal(github.createCalls, 1);
      assert.ok(github.authHeaders.has('Bearer test-token'));
      // Idempotent: resuming again changes nothing.
      const again = await api(p, 'POST', `/api/workbench/threads/${thread.threadId}/operations/${rec.operation.operationId}/resume`, {});
      assert.equal(again.body.operation.prNumber, resumed.body.operation.prNumber);
      assert.equal(github.createCalls, 1);
      assert.equal((await api(p, 'GET', `/api/workbench/threads/${thread.threadId}/publications`)).body.data.length, 0);
    });

    await check('Interrupted after remote PR creation + rotated signer: fresh approval of the SAME terms reconciles the one PR', async () => {
      let p = panel!;
      const prep = await prepareDedicatedPublication(p, 'publish after pr', 5, 'feat: recover after pr');
      const receipt = signApproval(keyA, prep.plan.planId, prep.thread.threadId, prep.termsDigest);
      const crashed = p;
      const createsBefore = github.createCalls;
      github.onCreated = () => {
        crashed.child.kill('SIGKILL'); // the PR exists remotely; the Panel dies before hearing back
        return true;
      };
      const publish = await api(p, 'POST', `/api/workbench/threads/${prep.thread.threadId}/pr`, {
        operationId: deriveOperationId(prep.plan.planId, prep.termsDigest),
        planId: prep.plan.planId, treeOid: prep.plan.treeOid, baseBranch: 'main', commitMessage: 'feat: recover after pr', destination: 'origin', decisionReceipt: receipt,
      }).catch((err: unknown) => err);
      assert.ok(publish instanceof Error);
      await waitExit(crashed.child);
      github.onCreated = null;
      assert.equal(github.createCalls, createsBefore + 1);

      // The approver key was rotated while the Panel was down.
      p = await restart(keyB.publicKey);
      const thread = await threadByTitle(p, 'publish after pr');
      const rec = (await api(p, 'GET', `/api/workbench/threads/${thread.threadId}/publications`)).body.data[0] as RecoverablePublication;
      assert.equal(rec.operation.stage, 'pushed');
      assert.equal(rec.blocker, 'approval');
      assert.equal(restorePublication(rec).action, 'approve-again');
      const refused = await api(p, 'POST', `/api/workbench/threads/${thread.threadId}/operations/${rec.operation.operationId}/resume`, {});
      assert.deepEqual([refused.status, refused.body.code, refused.body.termsDigest], [409, 'PUBLICATION_APPROVAL_REQUIRED', rec.termsDigest]);
      const fresh = signApproval(keyB, rec.plan!.planId, thread.threadId, rec.termsDigest);
      const resumed = await api(p, 'POST', `/api/workbench/threads/${thread.threadId}/operations/${rec.operation.operationId}/resume`, { decisionReceipt: fresh });
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
      assert.equal(resumed.body.operation.stage, 'completed');
      assert.equal(resumed.body.operation.reconciliationStatus, 'reconciled_existing_pr');
      assert.equal(resumed.body.operation.publishBranch, rec.operation.publishBranch);
      assert.equal(github.createCalls, createsBefore + 1, 'no second PR');
      assert.equal(github.prsFor(rec.operation.publishBranch).length, 1);
      assert.equal(resumed.body.operation.prNumber, github.prsFor(rec.operation.publishBranch)[0].number);
      assert.deepEqual(publishBranches(rec.plan!.planId), [rec.operation.publishBranch]);
      assert.equal(git(bare, ['rev-list', '--count', `${rec.plan!.expectedHead}..${rec.operation.publishBranch}`]), '1');
    });

    await check('Drifted v5.3-style record: fresh approval for the same operation and branch; unpushed operations can be discarded', async () => {
      let p = panel!;
      const prep = await prepareDedicatedPublication(p, 'drifted publication', 7, 'feat: drift');
      const receipt = signApproval(keyB, prep.plan.planId, prep.thread.threadId, prep.termsDigest);
      // Push fails (remote unreachable): the operation stops at the local `committed` checkpoint.
      git(repo, ['config', 'remote.origin.pushurl', join(scratch, 'missing-remote.git')]);
      const failed = await api(p, 'POST', `/api/workbench/threads/${prep.thread.threadId}/pr`, {
        operationId: deriveOperationId(prep.plan.planId, prep.termsDigest),
        planId: prep.plan.planId, treeOid: prep.plan.treeOid, baseBranch: 'main', commitMessage: 'feat: drift', destination: 'origin', decisionReceipt: receipt,
      });
      assert.ok(failed.status >= 400);
      git(repo, ['config', 'remote.origin.pushurl', bare]);

      // Simulate a record written before terms/receipts were persisted (v5.1–v5.3).
      await hardKill(p);
      const stateFile = findFile(userData, 'workbench-publications.json');
      assert.ok(stateFile);
      const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { operations: Record<string, Record<string, unknown>> };
      const legacyOp = Object.values(state.operations).find((o) => o.planId === prep.plan.planId)!;
      assert.equal(legacyOp.stage, 'committed');
      delete legacyOp.publishTerms;
      delete legacyOp.decisionReceipt;
      writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
      p = await restart(keyB.publicKey);

      const thread = await threadByTitle(p, 'drifted publication');
      let rec = (await api(p, 'GET', `/api/workbench/threads/${thread.threadId}/publications`)).body.data[0] as RecoverablePublication;
      assert.equal(rec.blocker, 'approval', 'terms rebuilt from the plan still hash to the approved digest; only the receipt is missing');
      assert.equal(rec.termsDigest, legacyOp.termsDigest);

      // main moves on and the plan is previewed again: the rebuilt terms no longer match the approval.
      writeFileSync(join(repo, 'later.txt'), 'later\n', 'utf8');
      git(repo, ['add', 'later.txt']);
      git(repo, ['commit', '-m', 'chore: main moves on']);
      const repreview = await api(p, 'POST', `/api/workbench/threads/${thread.threadId}/pr-preview`, { planId: rec.plan!.planId, destination: 'origin', baseBranch: 'main', commitMessage: 'feat: drift' });
      assert.equal(repreview.status, 200);
      rec = (await api(p, 'GET', `/api/workbench/threads/${thread.threadId}/publications`)).body.data[0] as RecoverablePublication;
      assert.equal(rec.blocker, 'drift');
      assert.notEqual(rec.termsDigest, legacyOp.termsDigest);
      assert.equal(restorePublication(rec).action, 'approve-again', 'drift asks for approval, not a new operation');
      const refused = await api(p, 'POST', `/api/workbench/threads/${thread.threadId}/operations/${rec.operation.operationId}/resume`, {});
      assert.deepEqual([refused.status, refused.body.code, refused.body.termsDigest], [409, 'PUBLICATION_TERMS_DRIFT', rec.termsDigest]);
      // A receipt for the OLD digest does not satisfy the drifted terms.
      const stale = await api(p, 'POST', `/api/workbench/threads/${thread.threadId}/operations/${rec.operation.operationId}/resume`, { decisionReceipt: receipt });
      assert.equal(stale.body.code, 'PUBLICATION_TERMS_DRIFT');
      const fresh = signApproval(keyB, rec.plan!.planId, thread.threadId, rec.termsDigest);
      const resumed = await api(p, 'POST', `/api/workbench/threads/${thread.threadId}/operations/${rec.operation.operationId}/resume`, { decisionReceipt: fresh });
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
      assert.equal(resumed.body.operation.stage, 'completed');
      assert.equal(resumed.body.operation.operationId, rec.operation.operationId);
      assert.equal(resumed.body.operation.publishBranch, rec.operation.publishBranch, 'same branch as before the drift');
      assert.deepEqual(publishBranches(rec.plan!.planId), [rec.operation.publishBranch]);
      assert.equal(github.prsFor(rec.operation.publishBranch).length, 1);

      // Discard: an operation that never reached the remote.
      const prep2 = await prepareDedicatedPublication(p, 'discarded publication', 9, 'feat: discard');
      const receipt2 = signApproval(keyB, prep2.plan.planId, prep2.thread.threadId, prep2.termsDigest);
      git(repo, ['config', 'remote.origin.pushurl', join(scratch, 'missing-remote.git')]);
      const body2 = { planId: prep2.plan.planId, treeOid: prep2.plan.treeOid, baseBranch: 'main', commitMessage: 'feat: discard', destination: 'origin', decisionReceipt: receipt2 };
      assert.ok((await api(p, 'POST', `/api/workbench/threads/${prep2.thread.threadId}/pr`, { operationId: deriveOperationId(prep2.plan.planId, prep2.termsDigest), ...body2 })).status >= 400);
      git(repo, ['config', 'remote.origin.pushurl', bare]);
      const rec2 = (await api(p, 'GET', `/api/workbench/threads/${prep2.thread.threadId}/publications`)).body.data[0] as RecoverablePublication;
      assert.equal(rec2.abandonable, true);
      const dropped = await api(p, 'POST', `/api/workbench/threads/${prep2.thread.threadId}/operations/${rec2.operation.operationId}/abandon`, {});
      assert.equal(dropped.status, 200);
      assert.equal((await api(p, 'GET', `/api/workbench/threads/${prep2.thread.threadId}/publications`)).body.data.length, 0);
      assert.deepEqual(publishBranches(prep2.plan.planId), [], 'nothing reached the remote');
      const completedOp = await api(p, 'POST', `/api/workbench/threads/${thread.threadId}/operations/${rec.operation.operationId}/abandon`, {});
      assert.equal(completedOp.body.code, 'PUBLICATION_NOT_ABANDONABLE');
    });

    // ── R4 review regressions (C, D, I) ──

    await check('C: a push to a remote without a PR provider is settled ("pushed; open the PR manually"), never locks the review, and can be dismissed', async () => {
      let p = panel!;
      // A second remote whose URL no PR provider serves (a local path, like a self-hosted Git server).
      const mirror = join(scratch, 'mirror.git');
      git(scratch, ['init', '--bare', '-b', 'main', mirror]);
      git(repo, ['remote', 'add', 'mirror', mirror]);
      git(repo, ['push', 'mirror', 'main']);
      const prep = await prepareDedicatedPublication(p, 'manual pr thread', 11, 'feat: manual pr', 'mirror');
      const receipt = signApproval(keyB, prep.plan.planId, prep.thread.threadId, prep.termsDigest);
      const opId = deriveOperationId(prep.plan.planId, prep.termsDigest);
      const createsBefore = github.createCalls;
      const pub = await api(p, 'POST', `/api/workbench/threads/${prep.thread.threadId}/pr`, {
        operationId: opId, planId: prep.plan.planId, treeOid: prep.plan.treeOid, baseBranch: 'main', commitMessage: 'feat: manual pr', destination: 'mirror', decisionReceipt: receipt,
      });
      assert.equal(pub.status, 200, JSON.stringify(pub.body));
      assert.deepEqual([pub.body.operation.stage, pub.body.operation.prStatus], ['pushed', 'manual_required']);
      const branch = pub.body.operation.publishBranch as string;
      assert.ok(git(mirror, ['rev-parse', `refs/heads/${branch}`]), 'the branch is on the remote');
      assert.equal(github.createCalls, createsBefore, 'no PR provider call for that remote');

      const listing = await api(p, 'GET', `/api/workbench/threads/${prep.thread.threadId}/publications`);
      assert.equal(listing.status, 200);
      assert.deepEqual([listing.body.data.length, listing.body.total], [0, 0], 'not listed as recoverable');
      assert.equal(listing.body.manualPr.length, 1, 'listed as a pushed publication waiting for a manual PR');
      const recovery = pickRecoverablePublication(listing.body.data as RecoverablePublication[]);
      assert.equal(recovery, null);
      assert.equal(selectionLockedBy(recovery ? restorePublication(recovery) : null), false, 'the review pane selection stays unlocked');
      const shown = describeManualPr(listing.body.manualPr[0] as PublishOperationRecord);
      assert.equal(shown.headline, 'Pushed; open the PR manually');
      assert.equal(shown.publishBranch, branch);
      assert.equal(shown.target, 'mirror/main');
      assert.ok(shown.instruction.includes(branch));

      // Resume is a no-op that stays settled; abandon still refuses (the branch is on the remote).
      const resumed = await api(p, 'POST', `/api/workbench/threads/${prep.thread.threadId}/operations/${opId}/resume`, {});
      assert.deepEqual([resumed.status, resumed.body.operation.stage, resumed.body.operation.prStatus], [200, 'pushed', 'manual_required']);
      assert.equal((await api(p, 'GET', `/api/workbench/threads/${prep.thread.threadId}/publications`)).body.data.length, 0);
      const abandon = await api(p, 'POST', `/api/workbench/threads/${prep.thread.threadId}/operations/${opId}/abandon`, {});
      assert.deepEqual([abandon.status, abandon.body.code], [409, 'PUBLICATION_NOT_ABANDONABLE']);

      // The settled publication does not block the thread: stage and publish another selection.
      const prep2 = await prepareDedicatedPublication(p, 'manual pr thread', 13, 'feat: manual pr 2', 'mirror', prep.thread);
      const opId2 = deriveOperationId(prep2.plan.planId, prep2.termsDigest);
      const pub2 = await api(p, 'POST', `/api/workbench/threads/${prep.thread.threadId}/pr`, {
        operationId: opId2, planId: prep2.plan.planId, treeOid: prep2.plan.treeOid, baseBranch: 'main', commitMessage: 'feat: manual pr 2', destination: 'mirror',
        decisionReceipt: signApproval(keyB, prep2.plan.planId, prep.thread.threadId, prep2.termsDigest),
      });
      assert.equal(pub2.status, 200, JSON.stringify(pub2.body));
      assert.equal(pub2.body.operation.prStatus, 'manual_required');

      // Dismiss: strict body, typed errors, idempotent, survives a hard restart.
      const ackPath = (id: string) => `/api/workbench/threads/${prep.thread.threadId}/operations/${id}/acknowledge`;
      assert.deepEqual([(await api(p, 'POST', ackPath(opId), { x: 1 })).status], [400]);
      assert.deepEqual((await api(p, 'POST', ackPath('op-missing'), {})).status, 404);
      const ack = await api(p, 'POST', ackPath(opId), {});
      assert.equal(ack.status, 200, JSON.stringify(ack.body));
      assert.ok(ack.body.operation.manualPrAcknowledgedAt);
      assert.equal((await api(p, 'POST', ackPath(opId), {})).status, 200, 'idempotent');
      p = await restart(keyB.publicKey);
      const after = await api(p, 'GET', `/api/workbench/threads/${prep.thread.threadId}/publications`);
      assert.equal(after.body.data.length, 0);
      assert.deepEqual((after.body.manualPr as PublishOperationRecord[]).map((o) => o.operationId), [opId2], 'only the undismissed one is shown');
      assert.ok(git(mirror, ['rev-parse', `refs/heads/${branch}`]), 'dismissing never touches the remote branch');
    });

    await check('D: recreate after the user deleted the worktree folder works on the first try and keeps committed work', async () => {
      const p = panel!;
      const b = await threadByTitle(p, 'thread B');
      writeFileSync(join(b.worktreePath, 'work.txt'), 'committed on the thread branch\n', 'utf8');
      git(b.worktreePath, ['add', 'work.txt']);
      git(b.worktreePath, ['commit', '-m', 'feat: thread B work']);
      rmSync(b.worktreePath, { recursive: true, force: true }); // `rm -rf`, not `git worktree remove`
      const registered = git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length));
      assert.ok(registered.some((w) => basename(w) === basename(b.worktreePath)), 'git still has the deleted worktree registered');
      assert.equal((await api(p, 'GET', `/api/workbench/threads/${b.threadId}`)).body.thread.worktreeAvailable, false);
      const recreated = await api(p, 'POST', `/api/workbench/threads/${b.threadId}/workspace`, { action: 'recreate-worktree' });
      assert.equal(recreated.status, 200, `first attempt succeeds: ${JSON.stringify(recreated.body)}`);
      assert.equal(recreated.body.thread.branch, b.branch);
      // Line endings follow the checkout's core.autocrlf (CRLF on Windows runners); the content is what matters.
      assert.equal(readFileSync(join(b.worktreePath, 'work.txt'), 'utf8').replace(/\r\n/g, '\n'), 'committed on the thread branch\n', 'committed work is back');
    });

    await check('D: a worktree folder that is not this repository\'s worktree is refused with a typed 409 and never deleted', async () => {
      const p = panel!;
      const b = await threadByTitle(p, 'thread B');
      const precious = join(b.worktreePath, 'UNCOMMITTED-USER-WORK.txt');
      // 1. The `.git` link is gone but the folder still holds the user's uncommitted file.
      rmSync(join(b.worktreePath, '.git'), { force: true });
      writeFileSync(precious, 'precious\n', 'utf8');
      assert.equal((await api(p, 'GET', `/api/workbench/threads/${b.threadId}`)).body.thread.worktreeAvailable, false);
      const refused = await api(p, 'POST', `/api/workbench/threads/${b.threadId}/workspace`, { action: 'recreate-worktree' });
      assert.deepEqual([refused.status, refused.body.code], [409, 'WORKBENCH_WORKTREE_PATH_OCCUPIED'], JSON.stringify(refused.body));
      assert.match(refused.body.error, /Move any files you want to keep/);
      assert.equal(real(refused.body.worktreePath), real(b.worktreePath));
      assert.deepEqual(refused.body.recovery, ['convert-to-shared']);
      assert.equal(readFileSync(precious, 'utf8'), 'precious\n', 'the uncommitted file survives');
      assert.ok(existsSync(join(b.worktreePath, 'work.txt')), 'nothing else in the folder was deleted');
      // A retry still refuses and still deletes nothing.
      assert.equal((await api(p, 'POST', `/api/workbench/threads/${b.threadId}/workspace`, { action: 'recreate-worktree' })).status, 409);
      assert.ok(existsSync(precious));

      // 2. A nested repository (or a link to another one) where the worktree was: "present" is not trusted.
      git(b.worktreePath, ['init', '-q']);
      const foreign = await api(p, 'POST', `/api/workbench/threads/${b.threadId}/workspace`, { action: 'recreate-worktree' });
      assert.deepEqual([foreign.status, foreign.body.code], [409, 'WORKBENCH_WORKTREE_PATH_OCCUPIED'], JSON.stringify(foreign.body));
      assert.ok(existsSync(precious) && existsSync(join(b.worktreePath, '.git')), 'the other repository is untouched');

      // 3. Once the user moved their files out and removed the folder, recreate works.
      writeFileSync(join(scratch, 'rescued.txt'), readFileSync(precious));
      rmSync(b.worktreePath, { recursive: true, force: true });
      const ok = await api(p, 'POST', `/api/workbench/threads/${b.threadId}/workspace`, { action: 'recreate-worktree' });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.ok(existsSync(join(b.worktreePath, 'work.txt')));
    });

    await check('D: removeTaskWorktree only removes registered worktrees through git, never an arbitrary or dirty folder', async () => {
      const lib = join(scratch, 'wt-lib');
      mkdirSync(lib);
      git(lib, ['init', '-b', 'main']);
      git(lib, ['config', 'user.email', 'test@agent-os.local']);
      git(lib, ['config', 'user.name', 'Agent OS Test']);
      writeFileSync(join(lib, 'f.txt'), 'x\n', 'utf8');
      git(lib, ['add', '.']);
      git(lib, ['commit', '-m', 'init']);
      // A stray folder at a task path (not a worktree): refused, contents intact.
      const stray = join(lib, '.agent-os', 'worktrees', 'task-stray');
      mkdirSync(stray, { recursive: true });
      writeFileSync(join(stray, 'notes.txt'), 'mine\n', 'utf8');
      await assert.rejects(removeTaskWorktree(lib, 'task-stray', { deleteBranch: true }), (e: Error & { code?: string }) => e.code === 'WORKTREE_PATH_OCCUPIED');
      await assert.rejects(removeTaskWorktree(lib, 'task-stray', { discardUncommitted: true }), (e: Error & { code?: string }) => e.code === 'WORKTREE_PATH_OCCUPIED');
      assert.equal(readFileSync(join(stray, 'notes.txt'), 'utf8'), 'mine\n');
      await assert.rejects(createTaskWorktree(lib, 'task-stray', 'agent'), (e: Error & { code?: string }) => e.code === 'WORKTREE_PATH_OCCUPIED');
      assert.ok(existsSync(join(stray, 'notes.txt')));
      // A registered worktree with uncommitted work: kept unless the caller explicitly discards.
      const wt = await createTaskWorktree(lib, 'task-dirty', 'agent');
      writeFileSync(join(wt.worktreePath, 'draft.txt'), 'draft\n', 'utf8');
      await assert.rejects(removeTaskWorktree(lib, 'task-dirty', { deleteBranch: true }), (e: Error & { code?: string }) => e.code === 'WORKTREE_DIRTY');
      assert.ok(existsSync(join(wt.worktreePath, 'draft.txt')));
      assert.ok(git(lib, ['branch', '--list', wt.branch]), 'branch kept after a refused removal');
      const removed = await removeTaskWorktree(lib, 'task-dirty', { deleteBranch: true, discardUncommitted: true });
      assert.equal(removed.removedBranch, wt.branch);
      assert.equal(existsSync(wt.worktreePath), false);
      // A clean registered worktree is removed (branch too) without any flag.
      const clean = await createTaskWorktree(lib, 'task-clean', 'agent');
      await removeTaskWorktree(lib, 'task-clean', { deleteBranch: true });
      assert.equal(existsSync(clean.worktreePath), false);
      assert.equal(git(lib, ['branch', '--list', clean.branch]), '');
    });

    await check('I: abandoning a `committed` publication whose push already landed reconciles it to `pushed`; a re-staged selection cannot open a second PR', async () => {
      let p = panel!;
      const prep = await prepareDedicatedPublication(p, 'crash before pushed checkpoint', 15, 'feat: crash window');
      const receipt = signApproval(keyB, prep.plan.planId, prep.thread.threadId, prep.termsDigest);
      const opId = deriveOperationId(prep.plan.planId, prep.termsDigest);
      const crashed = p;
      const createsBefore = github.createCalls;
      github.onList = () => {
        crashed.child.kill('SIGKILL');
        return true;
      };
      const publish = await api(p, 'POST', `/api/workbench/threads/${prep.thread.threadId}/pr`, {
        operationId: opId, planId: prep.plan.planId, treeOid: prep.plan.treeOid, baseBranch: 'main', commitMessage: 'feat: crash window', destination: 'origin', decisionReceipt: receipt,
      }).catch((err: unknown) => err);
      assert.ok(publish instanceof Error);
      await waitExit(crashed.child);
      github.onList = null;
      // The push landed but the crash came before the `pushed` checkpoint was written.
      const stateFile = findFile(userData, 'workbench-publications.json')!;
      const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { operations: Record<string, Record<string, unknown>> };
      const rec0 = state.operations[opId];
      assert.equal(rec0.stage, 'pushed');
      rec0.stage = 'committed';
      rec0.reconciliationStatus = 'none';
      writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
      const branch = rec0.publishBranch as string;
      assert.deepEqual(publishBranches(prep.plan.planId), [branch], 'the branch is on the remote');
      p = await restart(keyB.publicKey);

      let rec = (await api(p, 'GET', `/api/workbench/threads/${prep.thread.threadId}/publications`)).body.data[0] as RecoverablePublication;
      assert.deepEqual([rec.operation.stage, rec.abandonable], ['committed', true]);
      const notYet = await api(p, 'POST', `/api/workbench/threads/${prep.thread.threadId}/operations/${opId}/acknowledge`, {});
      assert.deepEqual([notYet.status, notYet.body.code], [409, 'PUBLICATION_NOT_ACKNOWLEDGEABLE']);

      // Remote unreachable: refuse with a typed, retryable error; nothing is discarded.
      git(repo, ['config', 'remote.origin.pushurl', join(scratch, 'missing-remote.git')]);
      const unverified = await api(p, 'POST', `/api/workbench/threads/${prep.thread.threadId}/operations/${opId}/abandon`, {});
      git(repo, ['config', 'remote.origin.pushurl', bare]);
      assert.deepEqual([unverified.status, unverified.body.code, unverified.body.retryable], [503, 'PUBLICATION_REMOTE_UNVERIFIED', true], JSON.stringify(unverified.body));
      rec = (await api(p, 'GET', `/api/workbench/threads/${prep.thread.threadId}/publications`)).body.data[0] as RecoverablePublication;
      assert.equal(rec.operation.stage, 'committed');
      assert.equal(rec.operation.abandonedAt, undefined);

      // Remote reachable: the branch is there at this commit, so the operation is reconciled, not discarded.
      const reconciled = await api(p, 'POST', `/api/workbench/threads/${prep.thread.threadId}/operations/${opId}/abandon`, {});
      assert.deepEqual([reconciled.status, reconciled.body.code, reconciled.body.reconciled, reconciled.body.stage], [409, 'PUBLICATION_NOT_ABANDONABLE', true, 'pushed'], JSON.stringify(reconciled.body));
      rec = (await api(p, 'GET', `/api/workbench/threads/${prep.thread.threadId}/publications`)).body.data[0] as RecoverablePublication;
      assert.deepEqual([rec.operation.stage, rec.operation.reconciliationStatus, rec.abandonable, rec.resumable], ['pushed', 'reconciled_existing_push', false, true]);
      assert.equal(restorePublication(rec).action, 'resume');

      // Re-staging the thread's work as a new plan cannot publish next to the unfinished operation.
      const restaged = await prepareDedicatedPublication(p, 'crash before pushed checkpoint', 17, 'feat: crash window', 'origin', prep.thread);
      const second = await api(p, 'POST', `/api/workbench/threads/${prep.thread.threadId}/pr`, {
        operationId: deriveOperationId(restaged.plan.planId, restaged.termsDigest), planId: restaged.plan.planId, treeOid: restaged.plan.treeOid,
        baseBranch: 'main', commitMessage: 'feat: crash window', destination: 'origin',
        decisionReceipt: signApproval(keyB, restaged.plan.planId, prep.thread.threadId, restaged.termsDigest),
      });
      assert.deepEqual([second.status, second.body.code, second.body.operationId], [409, 'OPERATION_IN_PROGRESS', opId], JSON.stringify(second.body));
      assert.deepEqual(publishBranches(restaged.plan.planId), [], 'no second branch');
      assert.equal(github.createCalls, createsBefore, 'no PR yet');

      // Resume finishes the original: one branch, one PR.
      const resumed = await api(p, 'POST', `/api/workbench/threads/${prep.thread.threadId}/operations/${opId}/resume`, {});
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
      assert.deepEqual([resumed.body.operation.stage, resumed.body.operation.publishBranch], ['completed', branch]);
      assert.equal(github.prsFor(branch).length, 1);
      assert.equal(github.createCalls, createsBefore + 1);
      assert.equal(git(bare, ['rev-list', '--count', `${rec.plan!.expectedHead}..${branch}`]), '1');
    });

    await check('Compiled Workbench UI ships the recovery UI and none of the internal sprint / PR labels', () => {
      const distDir = join(REPO_ROOT, 'dist', 'workbench-ui');
      const srcDir = join(REPO_ROOT, 'apps', 'workbench-ui', 'src');
      const newestSrc = (dir: string): number => readdirSync(dir, { withFileTypes: true })
        .reduce((m, e) => Math.max(m, e.isDirectory() ? newestSrc(join(dir, e.name)) : statSync(join(dir, e.name)).mtimeMs), 0);
      const indexHtml = join(distDir, 'index.html');
      if (!existsSync(indexHtml) || statSync(indexHtml).mtimeMs < newestSrc(srcDir)) {
        console.log('    (dist/workbench-ui missing or older than its sources — running npm run build-workbench-ui)');
        execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build-workbench-ui'], {
          cwd: REPO_ROOT, stdio: 'pipe', shell: process.platform === 'win32',
        });
      }
      const js = readdirSync(join(distDir, 'assets')).filter((f) => f.endsWith('.js')).map((f) => readFileSync(join(distDir, 'assets', f), 'utf8')).join('\n');
      for (const marker of ['Resume / Reconcile', 'Approve these terms again', 'Recreate worktree', 'Confirm: switch to shared', 'Dedicated worktree (own branch)', 'Shared project directory', 'data-permission-state', '/publications', '/workspace', 'Pushed; open the PR manually', '/acknowledge', 'manual-pr']) {
        assert.ok(js.includes(marker), `compiled UI contains "${marker}"`);
      }
      for (const banned of ['Sprint 37.1.0', ' · PR 1', '(PR 3)', 'wired to publication', 'Packaged Workbench Shell']) {
        assert.equal(js.includes(banned), false, `compiled UI must not contain "${banned}"`);
      }
      const app = readFileSync(join(srcDir, 'App.tsx'), 'utf8');
      assert.equal(/mode\.id\s*===\s*'supervised'/.test(app), false, 'no constant mode highlight');
      assert.ok(/role="status"/.test(app) && /\(read-only\)/.test(app), 'the mode indicator is announced as read-only status');
      const pane = readFileSync(join(srcDir, 'components', 'WorktreeReviewPane.tsx'), 'utf8');
      assert.equal(/setOperationId\(`op_\$\{crypto\.randomUUID/.test(pane), false, 'no fresh random operation id per stage');
      assert.ok(pane.includes('listThreadPublications'), 'the pane rediscovers unfinished publications on load');
      assert.ok(pane.includes('selectionLockedBy(recovery)') && !/selectionLocked\s*=\s*recovery\s*!==\s*null/.test(pane), 'the lock follows the shared settled-state helper');
      assert.ok(pane.includes('handleAcknowledgeManualPr'), 'a manual-PR publication can be dismissed from the pane');
    });

    await check('37.8.0-1: compatibility inventory and supported upgrade matrix cover v5.0 -> v6.0', () => {
      assert.ok(COMPATIBILITY_INVENTORY_V5_TO_V6.length >= 10);
      assert.ok(SUPPORTED_UPGRADE_PATHS_V6.includes('5.6.0->6.0.0'));
      assert.ok(SUPPORTED_UPGRADE_PATHS_V6.includes('5.7.0->6.0.0'));
      assert.ok(SUPPORTED_UPGRADE_PATHS_V6.includes('5.9.0->6.0.0'));
      assert.ok(SUPPORTED_UPGRADE_PATHS_V6.includes('5.6.0->5.8.0->5.9.0->6.0.0'));
      const pllEntry = COMPATIBILITY_INVENTORY_V5_TO_V6.find((e) => e.id === 'compat-concordium-pll-asset');
      assert.ok(pllEntry && pllEntry.status === 'migrated' && pllEntry.replacement.includes('PLT'));
      const legacyUiEntry = COMPATIBILITY_INVENTORY_V5_TO_V6.find((e) => e.id === 'compat-panel-legacy-ui');
      assert.ok(legacyUiEntry && legacyUiEntry.status === 'deprecated' && legacyUiEntry.name.includes('?legacy=1'));
      assert.ok(existsSync(join(REPO_ROOT, 'docs', 'phase-37', 'v6-upgrade-and-compatibility.md')));
    });

    await check('37.8.0-2: interrupted backup/write/commit + double restart + disk exhaustion + admission-closed restore', () => {
      const baseSource: ProfileSnapshotState = {
        schemaVersion: 5,
        appVersion: '5.6.0',
        profileId: 'prof_upgrade_test',
        counts: {
          models: 3,
          projects: 2,
          approvedSkills: 8,
          policies: 4,
          grants: 2,
          revocations: 1,
          serviceVersions: 2,
          pendingPurchases: 1,
          auditEntries: 25,
        },
        authority: {
          spendControlMode: 'browse_only',
          hardLimitAtomic: '500000',
          spentTotalAtomic: '120000',
          activeGrantIds: ['grant_keep', 'grant_revoked_later'],
          revokedGrantIds: ['grant_old_revoked'],
          unresolvedOrderIds: ['order_pending_1'],
          confirmedEffectIds: ['fx_paid_1'],
          jobDefinitionVersions: ['1.0.0'],
          uncommittedWorkDigests: ['a'.repeat(64)],
        },
        legacySettingsPreserved: true,
      };

      const journal = new ProfileMigrationJournal({ migrationId: 'mig_37_8_0_1', source: baseSource });
      assert.equal(journal.runPreflight(baseSource).ok, true);

      // Disk exhaustion before backup fails recoverably without mutating state
      const diskFail = journal.createBackup({ source: baseSource, destination: '/tmp/bkp', availableBytes: 10 });
      assert.equal(diskFail.ok, false);
      if (!diskFail.ok) assert.equal(diskFail.code, 'MIGRATION_DISK_EXHAUSTED');
      assert.equal(journal.record.terminalStatus, 'failed_recoverable');

      // Retry backup with enough space
      const backupRes = journal.createBackup({ source: baseSource, destination: '/tmp/bkp', availableBytes: 10_000_000 });
      assert.equal(backupRes.ok, true);
      if (!backupRes.ok) throw new Error('expected backup ok');

      // Interrupt write step and simulate double restart by reloading journal snapshot twice
      const interrupted = journal.writeMigratedState({ source: baseSource, availableBytes: 10_000_000, simulateInterrupt: true });
      assert.equal(interrupted.ok, false);
      if (!interrupted.ok) assert.equal(interrupted.code, 'MIGRATION_INTERRUPTED_WRITE');

      const restart1 = ProfileMigrationJournal.fromSnapshot(journal.snapshot());
      const restart2 = ProfileMigrationJournal.fromSnapshot(restart1.snapshot());
      assert.equal(restart2.runPreflight(baseSource).ok, true);
      const retryBackup = restart2.createBackup({ source: baseSource, destination: '/tmp/bkp', availableBytes: 10 });
      assert.equal(retryBackup.ok, true, 'completed backup step is idempotent across restarts');

      const written = restart2.writeMigratedState({ source: baseSource, availableBytes: 10_000_000 });
      assert.equal(written.ok, true);
      if (!written.ok) throw new Error('expected write ok');
      assert.equal(written.value.schemaVersion, 6);
      assert.equal(written.value.appVersion, '6.0.0');
      assert.deepEqual(written.value.counts, baseSource.counts);

      // Commit before verify is refused
      const prematureCommit = restart2.commit();
      assert.equal(prematureCommit.ok, false);
      if (!prematureCommit.ok) assert.equal(prematureCommit.code, 'MIGRATION_VERIFY_REQUIRED_BEFORE_COMMIT');

      assert.equal(restart2.verifyMigratedState({ durableBefore: baseSource.authority, candidate: written.value }).ok, true);
      const committed = restart2.commit({ durableResolvedOrderIds: ['order_pending_1'], unresolvedOrderIds: [] });
      assert.equal(committed.ok, true);
      assert.equal(restart2.record.terminalStatus, 'completed');
      assert.equal(restart2.record.admissionClosed, false);

      // Restore old snapshot with admission closed while a newer grant was revoked & balance grew
      const restored = restoreWithAdmissionClosed({
        backup: baseSource,
        backupManifest: backupRes.value,
        durableCurrent: {
          ...baseSource.authority,
          spentTotalAtomic: '190000',
          activeGrantIds: ['grant_keep'],
          revokedGrantIds: ['grant_old_revoked', 'grant_revoked_later'],
          unresolvedOrderIds: ['order_pending_1', 'order_pending_2'],
          confirmedEffectIds: ['fx_paid_1', 'fx_paid_2'],
        },
        durableResolvedOrderIds: ['order_pending_1'],
      });
      assert.equal(restored.ok, true);
      if (!restored.ok) throw new Error('expected restore ok');
      assert.equal(restored.value.admissionClosed, true, 'admission stays closed while order_pending_2 is unresolved');
      assert.deepEqual(restored.value.replayedRevocationIds, ['grant_revoked_later']);
      assert.deepEqual(restored.value.restoredProfile.authority.activeGrantIds, ['grant_keep']);
      assert.equal(restored.value.restoredProfile.authority.spentTotalAtomic, '190000');
      assert.deepEqual(restored.value.restoredProfile.authority.confirmedEffectIds, ['fx_paid_1', 'fx_paid_2']);
      assert.equal(restored.value.duplicateEffectCount, 0);
      assert.equal(restored.value.restoredProfile.legacySettingsPreserved, true);
      restart2.recordRestore(restored.value);
      assert.equal(restart2.record.terminalStatus, 'restored');
    });

    await check('37.8.0-3: newer incompatible schema refusal and anti-widening / anti-rollback guards', () => {
      const newer: ProfileSnapshotState = {
        schemaVersion: 7,
        appVersion: '7.0.0',
        profileId: 'prof_future',
        counts: {
          models: 1, projects: 1, approvedSkills: 1, policies: 1,
          grants: 0, revocations: 0, serviceVersions: 0, pendingPurchases: 0, auditEntries: 1,
        },
        authority: {
          spendControlMode: 'browse_only',
          hardLimitAtomic: '0',
          spentTotalAtomic: '0',
          activeGrantIds: [],
          revokedGrantIds: [],
          unresolvedOrderIds: [],
          confirmedEffectIds: [],
        },
        legacySettingsPreserved: true,
      };
      const futureJournal = new ProfileMigrationJournal({ migrationId: 'mig_future', source: newer });
      const refused = futureJournal.runPreflight(newer);
      assert.equal(refused.ok, false);
      if (!refused.ok) {
        assert.equal(refused.code, 'MIGRATION_SCHEMA_NEWER_UNSUPPORTED');
        assert.ok(refused.recoveryInstruction.includes('v7'));
      }
      assert.equal(futureJournal.record.terminalStatus, 'refused');

      const baseAuthority = {
        spendControlMode: 'browse_only' as const,
        hardLimitAtomic: '1000',
        spentTotalAtomic: '500',
        activeGrantIds: ['g1'],
        revokedGrantIds: ['g_revoked'],
        unresolvedOrderIds: [],
        confirmedEffectIds: ['fx_1'],
      };
      const widenMode = verifyNoAuthorityOrBalanceRegression({
        durableCurrent: baseAuthority,
        candidate: { ...baseAuthority, spendControlMode: 'autonomous_capped' },
      });
      assert.equal(widenMode.ok, false);
      if (!widenMode.ok) assert.equal(widenMode.code, 'MIGRATION_AUTHORITY_WIDENING_BLOCKED');

      const resurrect = verifyNoAuthorityOrBalanceRegression({
        durableCurrent: baseAuthority,
        candidate: { ...baseAuthority, activeGrantIds: ['g1', 'g_revoked'] },
      });
      assert.equal(resurrect.ok, false);
      if (!resurrect.ok) assert.equal(resurrect.code, 'MIGRATION_AUTHORITY_WIDENING_BLOCKED');

      const rollbackSpent = verifyNoAuthorityOrBalanceRegression({
        durableCurrent: baseAuthority,
        candidate: { ...baseAuthority, spentTotalAtomic: '200' },
      });
      assert.equal(rollbackSpent.ok, false);
      if (!rollbackSpent.ok) assert.equal(rollbackSpent.code, 'MIGRATION_SPENT_BALANCE_ROLLBACK_BLOCKED');

      const tamperCheck = computeSnapshotDigest(newer);
      const badManifest = {
        backupId: 'bkp_bad',
        migrationId: 'mig_bad',
        createdAt: new Date().toISOString(),
        destination: '/tmp/bkp',
        sourceSchemaVersion: 7,
        sourceAppVersion: '7.0.0',
        byteLength: tamperCheck.byteLength,
        sha256: '0'.repeat(64),
      };
      const badRestore = restoreWithAdmissionClosed({
        backup: newer,
        backupManifest: badManifest,
        durableCurrent: baseAuthority,
        durableResolvedOrderIds: [],
      });
      assert.equal(badRestore.ok, false);
      if (!badRestore.ok) assert.equal(badRestore.code, 'MIGRATION_BACKUP_CHECKSUM_MISMATCH');
    });

    await check('37.8.0-4: legacy job definition compatibility verification', () => {
      const okDef = checkLegacyJobDefinitionCompatibility({
        definitionVersion: '1.2.0',
        schemaDigest: 'b'.repeat(64),
      });
      assert.equal(okDef.ok, true);

      const futureDef = checkLegacyJobDefinitionCompatibility({
        definitionVersion: '2.0.0',
        schemaDigest: 'b'.repeat(64),
      });
      assert.equal(futureDef.ok, false);
      if (!futureDef.ok) assert.equal(futureDef.code, 'LEGACY_JOB_VERSION_INCOMPATIBLE');

      const badDigest = checkLegacyJobDefinitionCompatibility({
        definitionVersion: '1.0.0',
        schemaDigest: 'not-a-sha256',
      });
      assert.equal(badDigest.ok, false);
      if (!badDigest.ok) assert.equal(badDigest.code, 'LEGACY_JOB_DIGEST_INVALID');
    });
  } finally {
    await hardKill(panel);
    await new Promise<void>((r) => github.server.close(() => r()));
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows may hold handles briefly
    }
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-phase37-workbench-recovery: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
