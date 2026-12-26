// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { createHash } from 'node:crypto';

/**
 * GitHubRepoClient — lightweight wrapper for the GitHub REST API using the
 * installation token from the lobby's GitHub integration. No external Octokit dependency.
 */
export class GitHubRepoClient {
  /**
   * The branch reads default to and writes commit to when a caller doesn't pass one explicitly.
   * The default for callers that do not pass a ref. Hosted task tools pass their
   * authorized work-session branch explicitly.
   */
  public readonly activeBranch: string;

  /**
   * The auth token, or a provider that returns a FRESH one. Long-lived clients (a hosted agent's
   * repo tools) must pass a provider: GitHub installation tokens expire after ~1h, so a snapshot
   * taken at spawn goes stale and every repo call then 401s "Bad credentials". A provider (backed by
   * the token cache) always yields a valid token and is refreshed on a 401.
   */
  private readonly tokenSource: string | (() => Promise<string>);

  constructor(
    public readonly owner: string,
    public readonly repo: string,
    token: string | (() => Promise<string>),
    private readonly fetchFn: typeof fetch = globalThis.fetch,
    activeBranch = 'main',
  ) {
    this.tokenSource = token;
    this.activeBranch = activeBranch;
  }

  private async resolveToken(): Promise<string> {
    return typeof this.tokenSource === 'function' ? await this.tokenSource() : this.tokenSource;
  }

  /** Fetch the immutable source archive on the control plane for sandbox staging. */
  async readSourceArchive(revision: string, signal: AbortSignal): Promise<Uint8Array> {
    if (!/^[a-f0-9]{40}$/i.test(revision)) throw new Error('A full source commit is required.');
    const url = 'https://api.github.com/repos/' + encodeURIComponent(this.owner) + '/' +
      encodeURIComponent(this.repo) + '/tarball/' + revision;
    const response = await this.fetchFn(url, {
      headers: { Authorization: 'Bearer ' + await this.resolveToken(), 'User-Agent': 'Agent-OS-Lobby' },
      redirect: 'manual',
      signal,
    });
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (response.status !== 302 || !location) throw new Error('GitHub did not return a source archive.');
    const download = new URL(location);
    if (download.origin !== 'https://codeload.github.com' || download.username || download.password) {
      throw new Error('GitHub returned an unexpected archive host.');
    }
    const archive = await this.fetchFn(download, { redirect: 'error', signal });
    if (!archive.ok || !archive.body) {
      await archive.body?.cancel();
      throw new Error('GitHub source archive download failed.');
    }
    const limit = 32 * 1024 * 1024;
    const reader = archive.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) return Buffer.concat(chunks, size);
        size += value.byteLength;
        if (size > limit) throw new Error('GitHub source archive exceeds 32 MiB.');
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
  }

  private async request(path: string, options: RequestInit = {}, retriedOn401 = false): Promise<any> {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    const url = `https://api.github.com/repos/${this.owner}/${this.repo}${cleanPath}`;
    const token = await this.resolveToken();
    const headers = {
      'Authorization': `token ${token}`,
      'Accept': 'application/vnd.github.v3+json',
      'User-Agent': 'Agent-OS-Lobby',
      'Content-Type': 'application/json',
      ...options.headers,
    };
    const res = await this.fetchFn(url, { ...options, headers });
    if (!res.ok) {
      // A 401 on a long-lived client means the installation token expired — force one fresh mint and
      // retry once. (A provider mints anew; a static token can't be refreshed, so it just fails.)
      if (res.status === 401 && !retriedOn401 && typeof this.tokenSource === 'function') {
        return this.request(path, options, true);
      }
      const errText = await res.text().catch(() => '');
      throw new Error(`GitHub API error (${res.status}): ${errText || res.statusText}`);
    }
    if (res.status === 204) return null;
    return res.json();
  }

  private encodeRepoPath(path: string): string {
    const norm = path.replace(/^\/+/, '');
    if (!norm || norm.includes('\0') || norm.split('/').some((seg) => seg === '..' || seg === '.')) {
      throw new Error(`Invalid repository path "${path}".`);
    }
    return norm.split('/').map(encodeURIComponent).join('/');
  }

  /** Read a file from the repository, decoding the base64 content. Defaults to `activeBranch`. */
  async readFile(path: string, ref?: string): Promise<string> {
    const encoded = this.encodeRepoPath(path);
    const useRef = ref ?? this.activeBranch;
    const pathWithQuery = useRef ? `/contents/${encoded}?ref=${encodeURIComponent(useRef)}` : `/contents/${encoded}`;
    const data = await this.request(pathWithQuery);
    if (data.type !== 'file') {
      throw new Error(`Path ${path} is not a file`);
    }
    return Buffer.from(data.content, 'base64').toString('utf8');
  }

  /** Read raw file bytes (base64 decoded) so callers can reject binary/NUL blobs cleanly. */
  async readFileBytes(path: string, ref?: string): Promise<Buffer> {
    const encoded = this.encodeRepoPath(path);
    const useRef = ref ?? this.activeBranch;
    const pathWithQuery = useRef ? `/contents/${encoded}?ref=${encodeURIComponent(useRef)}` : `/contents/${encoded}`;
    const data = await this.request(pathWithQuery);
    if (data.type !== 'file' || typeof data.content !== 'string') {
      throw new Error(`Path ${path} is not a file`);
    }
    return Buffer.from(data.content, 'base64');
  }

  /** Read contents of a directory, returning details for each item. Defaults to `activeBranch`. */
  async readDir(path: string, ref?: string): Promise<any[]> {
    const encoded = path.replace(/^\/+/, '') ? this.encodeRepoPath(path) : '';
    const useRef = ref ?? this.activeBranch;
    const suffix = encoded ? `/${encoded}` : '';
    const pathWithQuery = useRef ? `/contents${suffix}?ref=${encodeURIComponent(useRef)}` : `/contents${suffix}`;
    const data = await this.request(pathWithQuery);
    if (!Array.isArray(data)) {
      return [];
    }
    return data;
  }

  /**
   * Create or update a file and commit it, resolving the current file SHA if it exists. Commits to
   * `branch` when given, else `activeBranch`.
   */
  async writeFile(path: string, content: string, message: string, branch?: string): Promise<string> {
    const target = branch ?? this.activeBranch;
    let sha: string | undefined;
    try {
      const pathWithQuery = target ? `/contents/${path}?ref=${encodeURIComponent(target)}` : `/contents/${path}`;
      const existing = await this.request(pathWithQuery);
      if (existing && existing.sha) {
        sha = existing.sha;
      }
    } catch (err: any) {
      // Ignore 404 (file doesn't exist yet)
      if (!err.message.includes('404')) {
        throw err;
      }
    }

    const body = {
      message,
      content: Buffer.from(content, 'utf8').toString('base64'),
      ...(sha ? { sha } : {}),
      ...(target ? { branch: target } : {}),
    };

    const res = await this.request(`/contents/${path}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
    return res.commit.sha;
  }

  /** True for the errors GitHub returns when a repo has no commits / the branch ref is absent. */
  private static isEmptyRepoError(err: unknown): boolean {
    const msg = String((err as Error)?.message ?? err);
    return msg.includes('Git Repository is empty') || (msg.includes('409') && msg.toLowerCase().includes('empty'));
  }

  /**
   * Every file path in the repo at `branch`, in one recursive-tree call (existence checks).
   * An EMPTY repository (no commits yet — a fresh test repo) has no branch ref at all; that is
   * simply "no files", not an error.
   */
  async listTreePaths(branch = 'main'): Promise<Set<string>> {
    let ref: any;
    try {
      ref = await this.request(`/git/ref/heads/${encodeURIComponent(branch)}`);
    } catch (err) {
      if (GitHubRepoClient.isEmptyRepoError(err) || String((err as Error)?.message ?? '').includes('404')) return new Set();
      throw err;
    }
    const commit = await this.request(`/git/commits/${encodeURIComponent(String(ref.object.sha))}`);
    const tree = await this.request(`/git/trees/${encodeURIComponent(String(commit.tree.sha))}?recursive=1`);
    return new Set<string>(
      (tree.tree ?? [])
        .filter((e: any) => e.type === 'blob' && e.mode !== '120000')
        .map((e: any) => e.path),
    );
  }

  /** Every regular non-symlink blob path in the repo at an exact immutable 40-char commit SHA. */
  async listTreePathsAtCommit(commitSha: string): Promise<Set<string>> {
    if (!/^[a-f0-9]{40}$/i.test(commitSha)) {
      throw new Error('listTreePathsAtCommit requires a full 40-char commit SHA.');
    }
    const commit = await this.request(`/git/commits/${commitSha}`);
    const tree = await this.request(`/git/trees/${commit.tree.sha}?recursive=1`);
    if (tree.truncated === true) {
      throw new Error('GitHub recursive tree response was truncated; cannot verify complete repository snapshot.');
    }
    return new Set<string>(
      (tree.tree ?? [])
        .filter((e: any) => e.type === 'blob' && e.mode !== '120000')
        .map((e: any) => e.path),
    );
  }

  /**
   * Commit many files atomically as ONE commit via the Git Data API (blobs → tree → commit → ref).
   * The contents API (`writeFile`) creates one commit per file — initializing the Agent OS
   * structure writes ~140 files, and 140 commits would spam history and take minutes. Blobs are
   * created in parallel chunks; existing files at the same paths are updated in the same commit.
   *
   * EMPTY repositories (no commits yet) have no ref to anchor the batch on and the Git Data API
   * rejects them (409 "Git Repository is empty"). Bootstrap: write the FIRST file through the
   * contents API — which works on empty repos and creates `branch` with the initial commit — then
   * batch the remainder on top. A fresh, empty test repo is the common first-connect case.
   */
  async commitFiles(files: Array<{ path: string; content: string }>, message: string, branch = 'main'): Promise<string> {
    if (files.length === 0) throw new Error('commitFiles requires at least one file');
    let ref: any;
    let remaining = files;
    try {
      ref = await this.request(`/git/ref/heads/${encodeURIComponent(branch)}`);
    } catch (err) {
      if (!GitHubRepoClient.isEmptyRepoError(err)) throw err;
      // Bootstrap the branch with the first file via the contents API. A concurrent/previous
      // attempt may have just created the branch — GitHub then answers 409 "reference already
      // exists"; treat that as "branch is there now" rather than a failure.
      try {
        const firstSha = await this.writeFile(files[0].path, files[0].content, message, branch);
        remaining = files.slice(1);
        if (remaining.length === 0) return firstSha;
      } catch (bootErr) {
        if (!String((bootErr as Error)?.message ?? '').includes('reference already exists')) throw bootErr;
      }
      // The new ref is not instantly readable (GitHub replication) — the old code fell back to a
      // second contents-API write here, which raced the branch creation and 409'd. Poll instead.
      for (let attempt = 0; attempt < 6 && !ref; attempt++) {
        try { ref = await this.request(`/git/ref/heads/${encodeURIComponent(branch)}`); } catch { /* not yet */ }
        if (!ref) await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
      }
      if (!ref) throw new Error(`branch "${branch}" not readable after bootstrap commit — retry initialization`);
    }
    const baseCommitSha = ref.object.sha;
    const baseCommit = await this.request(`/git/commits/${baseCommitSha}`);
    files = remaining;

    // Inline each file's UTF-8 content directly in the tree entries. GitHub creates the blob for
    // every entry with a `content` field implicitly, so N files cost ONE tree call instead of N
    // separate blob POSTs — initializing ~140 seed files went from ~140 API calls to ~1, which is
    // what kept re-initialization from exhausting the installation's hourly rate limit. All seed
    // files are text; a binary path would need the blob route, but the seeder writes none.
    const treeItems = files.map(f => ({ path: f.path, mode: '100644', type: 'blob', content: f.content }));

    const tree = await this.request('/git/trees', {
      method: 'POST',
      body: JSON.stringify({ base_tree: baseCommit.tree.sha, tree: treeItems }),
    });
    const commit = await this.request('/git/commits', {
      method: 'POST',
      body: JSON.stringify({ message, tree: tree.sha, parents: [baseCommitSha] }),
    });
    await this.request(`/git/refs/heads/${encodeURIComponent(branch)}`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commit.sha }),
    });
    return commit.sha;
  }

  /** Publish a reviewed snapshot as a new ref only. Never update an existing branch.
   * Read the file and build the tree against the same immutable parent. */
  async commitSnapshot(path: string, content: string, message: string, base: string, branch: string, expected: string | null) {
    const ref = await this.request('/git/ref/heads/' + encodeURIComponent(base));
    const parent = ref.object.sha;
    let actual: string | null = null;
    try {
      const previous = await this.readFile(path, parent);
      actual = createHash('sha256').update(previous).digest('hex');
    } catch (err) {
      if (!(err instanceof Error && err.message.startsWith('GitHub API error (404)'))) throw err;
    }
    if (expected !== actual) throw new Error('SYNC_CONFLICT');
    const baseCommit = await this.request('/git/commits/' + parent);
    const tree = await this.request('/git/trees', {
      method: 'POST',
      body: JSON.stringify({ base_tree: baseCommit.tree.sha, tree: [{ path, mode: '100644', type: 'blob', content }] }),
    });
    const commit = await this.request('/git/commits', {
      method: 'POST', body: JSON.stringify({ message, tree: tree.sha, parents: [parent] }),
    });
    try {
      await this.request('/git/refs', {
        method: 'POST', body: JSON.stringify({ ref: 'refs/heads/' + branch, sha: commit.sha }),
      });
    } catch (err) {
      if (err instanceof Error && /GitHub API error \((409|422)\)/.test(err.message)) throw new Error('SYNC_CONFLICT');
      throw err;
    }
    return commit.sha;
  }

  /** Create `newBranch` pointing at the tip of `fromBranch`. Idempotent-ish: existing ref is fine. */
  async createBranch(newBranch: string, fromBranch: string): Promise<void> {
    const ref = await this.request(`/git/ref/heads/${encodeURIComponent(fromBranch)}`);
    try {
      await this.request('/git/refs', {
        method: 'POST',
        body: JSON.stringify({ ref: `refs/heads/${newBranch}`, sha: ref.object.sha }),
      });
    } catch (err) {
      if (!String((err as Error)?.message ?? '').includes('reference already exists')) throw err;
    }
  }

  /** How many commits `branch` is ahead of `base` — used to skip empty PRs. */
  async aheadBy(base: string, branch: string): Promise<number> {
    const cmp = await this.request(`/compare/${encodeURIComponent(base)}...${encodeURIComponent(branch)}`);
    return typeof cmp.ahead_by === 'number' ? cmp.ahead_by : 0;
  }

  /** Delete a branch ref (used to clean up a task branch the agent never wrote to). */
  async deleteBranch(branch: string): Promise<void> {
    try { await this.request(`/git/refs/heads/${encodeURIComponent(branch)}`, { method: 'DELETE' }); } catch { /* best effort */ }
  }

  /**
   * CI check-run summary for a ref (branch or SHA): the overall status/conclusion plus per-run
   * detail. `status` is 'completed' only when every run has finished; `conclusion` is 'success' when
   * all completed runs succeeded, 'failure' if any failed, else null (still running / none yet).
   */
  async getCheckRunsForRef(ref: string): Promise<{
    status: 'queued' | 'in_progress' | 'completed' | 'none';
    conclusion: 'success' | 'failure' | null;
    total: number;
    runs: Array<{
      id?: number;
      name: string;
      status: string;
      conclusion: string | null;
      html_url: string | null;
      head_sha?: string | null;
      completed_at?: string | null;
      app_slug?: string | null;
      output_title?: string | null;
      output_summary?: string | null;
    }>;
  }> {
    const data = await this.request(`/commits/${encodeURIComponent(ref)}/check-runs`);
    const runs = (data.check_runs ?? []).map((r: any) => ({
      ...(typeof r.id === 'number' ? { id: r.id } : {}),
      name: r.name,
      status: r.status,
      conclusion: r.conclusion ?? null,
      html_url: r.html_url ?? null,
      head_sha: typeof r.head_sha === 'string' ? r.head_sha : null,
      completed_at: typeof r.completed_at === 'string' ? r.completed_at : null,
      app_slug: typeof r.app?.slug === 'string' ? r.app.slug : null,
      output_title: typeof r.output?.title === 'string' ? r.output.title : null,
      output_summary: typeof r.output?.summary === 'string' ? r.output.summary : null,
    }));
    if (runs.length === 0) return { status: 'none', conclusion: null, total: 0, runs };
    const allDone = runs.every((r: any) => r.status === 'completed');
    const anyFailed = runs.some((r: any) => r.conclusion && !['success', 'neutral', 'skipped'].includes(r.conclusion));
    return {
      status: allDone ? 'completed' : (runs.some((r: any) => r.status === 'in_progress') ? 'in_progress' : 'queued'),
      conclusion: allDone ? (anyFailed ? 'failure' : 'success') : null,
      total: runs.length,
      runs,
    };
  }

  /** The failing job/step logs for a ref's check runs — fed back to an agent to fix a red CI run. */
  async getFailingCheckLogs(ref: string, maxChars = 4000): Promise<string> {
    const data = await this.request(`/commits/${encodeURIComponent(ref)}/check-runs`);
    const failed = (data.check_runs ?? []).filter((r: any) => r.conclusion && !['success', 'neutral', 'skipped'].includes(r.conclusion));
    if (failed.length === 0) return '';
    const lines = failed.map((r: any) => {
      const summary = r.output?.summary || r.output?.text || r.output?.title || '(no output captured)';
      return `### ${r.name} — ${r.conclusion}\n${String(summary).slice(0, 1500)}`;
    });
    return lines.join('\n\n').slice(0, maxChars);
  }

  /** Fetch a PR's merge state — used to trigger the self-learning pass when a task PR merges. */
  async getPullRequest(number: number): Promise<{
    merged: boolean;
    state: string;
    merge_commit_sha: string | null;
    merged_at: string | null;
    base_ref: string | null;
    head_sha: string | null;
    mergeable: boolean | null;
    draft: boolean;
    html_url: string | null;
  }> {
    const pr = await this.request(`/pulls/${number}`);
    return {
      merged: !!pr.merged,
      state: pr.state ?? 'unknown',
      merge_commit_sha: pr.merge_commit_sha ?? null,
      merged_at: pr.merged_at ?? null,
      base_ref: typeof pr.base?.ref === 'string' ? pr.base.ref : null,
      head_sha: typeof pr.head?.sha === 'string' ? pr.head.sha : null,
      mergeable: typeof pr.mergeable === 'boolean' ? pr.mergeable : null,
      draft: Boolean(pr.draft),
      html_url: typeof pr.html_url === 'string' ? pr.html_url : null,
    };
  }

  async getReviewRevisions(number: number): Promise<{ base: string; head: string }> {
    const pr = await this.request(`/pulls/${number}`);
    const base = pr.base?.sha;
    const head = pr.head?.sha;
    if (!/^[a-f0-9]{40}$/i.test(base) || !/^[a-f0-9]{40}$/i.test(head)) {
      throw new Error('GitHub did not return full review revisions.');
    }
    return { base, head };
  }

  async readReviewPatch(base: string, revision: string): Promise<string> {
    if (!/^[a-f0-9]{40}$/i.test(base) || !/^[a-f0-9]{40}$/i.test(revision)) {
      throw new Error('Review requires immutable Git revisions.');
    }
    const data = await this.request(`/compare/${base}...${revision}?per_page=1`);
    if (!Array.isArray(data.files) || data.files.length === 0 || data.files.length >= 300) {
      throw new Error('GitHub did not return a complete review file list.');
    }
    const patch = data.files.map((file: { filename: string; status: string; patch?: string; additions?: number; deletions?: number }) => {
      if (!file.patch && ((file.additions ?? 0) + (file.deletions ?? 0) > 0)) {
        throw new Error('GitHub omitted part of the textual review patch.');
      }
      return `${file.status} ${file.filename}\n${file.patch ?? '[no textual diff available]'}`;
    }).join('\n\n');
    if (Buffer.byteLength(patch) > 64_000) throw new Error('The review patch exceeds the hosted review limit.');
    return patch;
  }

  /** Append `addition` to a text file (create it if absent), committing to `branch`/activeBranch. */
  async appendToFile(path: string, addition: string, message: string, branch?: string): Promise<string> {
    let existing = '';
    try { existing = await this.readFile(path, branch); } catch { /* new file */ }
    return this.writeFile(path, existing + addition, message, branch);
  }

  /** Create a new Pull Request. Returns the HTML URL of the PR. */
  async createPullRequest(title: string, head: string, base: string, body?: string): Promise<string> {
    const payload = { title, head, base, body };
    const res = await this.request('/pulls', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return res.html_url;
  }

  /** List file paths inside a directory path in the repository. */
  async listFiles(path: string = '', ref = this.activeBranch): Promise<string[]> {
    const data = await this.request(`/contents/${path}?ref=${encodeURIComponent(ref)}`);
    if (!Array.isArray(data)) {
      return [data.path];
    }
    return data.map((item: any) => item.path);
  }

  /** Fetch authoritative repository metadata (full name, private flag, default branch). */
  async getRepoInfo(): Promise<{ fullName: string; isPrivate: boolean; defaultBranch: string }> {
    const data = await this.request('');
    return {
      fullName: typeof data.full_name === 'string' ? data.full_name : `${this.owner}/${this.repo}`,
      isPrivate: data.private !== false,
      defaultBranch: typeof data.default_branch === 'string' && data.default_branch ? data.default_branch : this.activeBranch,
    };
  }

  /** Resolve a branch name, tag, or commit prefix into an immutable 40-char commit SHA. */
  async resolveCommitSha(ref?: string): Promise<string> {
    const target = (ref || this.activeBranch || 'main').trim();
    const data = await this.request(`/commits/${encodeURIComponent(target)}`);
    const sha = typeof data?.sha === 'string' ? data.sha : '';
    if (!/^[a-f0-9]{40}$/i.test(sha)) {
      throw new Error(`GitHub did not return a full 40-char commit SHA for ref "${target}".`);
    }
    return sha;
  }

  /**
   * Commit multiple files atomically onto a brand-new branch pinned strictly to `baseSha`.
   * NEVER updates an existing branch (fails closed on HTTP 409/422 if `newBranch` already exists).
   */
  async commitFilesToNewBranch(
    baseSha: string,
    newBranch: string,
    files: Array<{ path: string; content: string }>,
    message: string,
  ): Promise<string> {
    if (!/^[a-f0-9]{40}$/i.test(baseSha)) {
      throw new Error('commitFilesToNewBranch requires a full 40-char base commit SHA.');
    }
    if (
      !newBranch ||
      newBranch.length > 160 ||
      newBranch.startsWith('-') ||
      newBranch.startsWith('/') ||
      newBranch.endsWith('/') ||
      newBranch.startsWith('.') ||
      newBranch.endsWith('.') ||
      newBranch.endsWith('.lock') ||
      newBranch.includes('..') ||
      newBranch.includes('//') ||
      newBranch.includes('@{') ||
      /[\s~^:?*[\]\\\x00-\x1f\x7f]/.test(newBranch) ||
      /^(?:HEAD|refs\/|main|master|production|prod|release(?:s)?(?:\/.*)?)$/i.test(newBranch)
    ) {
      throw new Error(`Invalid or protected branch name "${newBranch}".`);
    }
    if (!files.length) {
      throw new Error('commitFilesToNewBranch requires at least one file.');
    }
    const baseCommit = await this.request(`/git/commits/${baseSha}`);
    const treeItems = files.map((f) => {
      const clean = f.path.replace(/\\/g, '/').replace(/^\/+/, '');
      if (
        !clean ||
        clean.includes('\0') ||
        clean.split('/').some((seg) => seg === '..' || seg === '.' || seg === '.git') ||
        clean.toLowerCase().startsWith('.github/workflows/')
      ) {
        throw new Error(`Refused unsafe file path "${f.path}" in commitFilesToNewBranch.`);
      }
      return {
        path: clean,
        mode: '100644',
        type: 'blob',
        content: f.content,
      };
    });
    const tree = await this.request('/git/trees', {
      method: 'POST',
      body: JSON.stringify({ base_tree: baseCommit.tree.sha, tree: treeItems }),
    });
    const commit = await this.request('/git/commits', {
      method: 'POST',
      body: JSON.stringify({ message, tree: tree.sha, parents: [baseSha] }),
    });
    try {
      await this.request('/git/refs', {
        method: 'POST',
        body: JSON.stringify({ ref: `refs/heads/${newBranch}`, sha: commit.sha }),
      });
    } catch (err) {
      if (err instanceof Error && /GitHub API error \((409|422)\)/.test(err.message)) {
        throw new Error(`Target review branch "${newBranch}" already exists or cannot be created.`);
      }
      throw err;
    }
    return commit.sha;
  }
}
