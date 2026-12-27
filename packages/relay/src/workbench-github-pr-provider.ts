// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * GitHub pull-request provider for the Workbench exact-tree publisher.
 *
 * - Serves only remotes whose URL points at github.com (HTTPS, SSH or scp-style).
 * - Uses a token from GH_TOKEN / GITHUB_TOKEN, or `gh auth token` when the GitHub CLI
 *   is installed and signed in. Without a token the provider reports itself unsupported
 *   and the publisher leaves the operation at `pushed` with a manual compare link.
 * - Reconciles an existing PR for the same head branch before creating a new one.
 * - The token never leaves this process except in the Authorization header to the API.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { WorkbenchPrProvider, WorkbenchPrRecord, WorkbenchPrTarget } from './workbench-publisher.js';

const execFileAsync = promisify(execFile);

export interface GitHubRepoRef {
  owner: string;
  repo: string;
}

/** Parse a github.com remote URL into owner/repo, or null for any other host. */
export function parseGitHubRemote(remoteUrl: string): GitHubRepoRef | null {
  const url = remoteUrl.trim();
  const patterns = [
    /^https:\/\/(?:[^@/]+@)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i,
    /^ssh:\/\/git@github\.com(?::22)?\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i,
    /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i,
  ];
  for (const rx of patterns) {
    const m = url.match(rx);
    if (m) return { owner: m[1], repo: m[2] };
  }
  return null;
}

export interface GitHubPrProviderOptions {
  /** Returns a token or null. Defaults to GH_TOKEN / GITHUB_TOKEN, then `gh auth token`. */
  getToken?: () => Promise<string | null>;
  /** Injected fetch for tests. */
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
  timeoutMs?: number;
}

async function defaultGetToken(): Promise<string | null> {
  const fromEnv = (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const { stdout } = await execFileAsync('gh', ['auth', 'token'], { timeout: 5_000, windowsHide: true });
    const token = stdout.trim();
    return token || null;
  } catch {
    return null;
  }
}

/**
 * Validate an operator-supplied GitHub REST API base URL (`AGENT_OS_GITHUB_API_URL`): an API proxy or
 * a local test double. Only `https://` URLs, or `http://` on a loopback host, are accepted, without
 * credentials, query or fragment. Returns undefined (use api.github.com) for an empty or invalid value.
 */
export function resolveGitHubApiBaseUrl(raw: string | undefined | null): string | undefined {
  const text = (raw ?? '').trim();
  if (!text) return undefined;
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    console.warn('[workbench] Ignoring AGENT_OS_GITHUB_API_URL: not a URL.');
    return undefined;
  }
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  if ((u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) || u.username || u.password || u.search || u.hash) {
    console.warn('[workbench] Ignoring AGENT_OS_GITHUB_API_URL: use https:// (or http:// on loopback) without credentials, query or fragment.');
    return undefined;
  }
  return u.toString().replace(/\/+$/, '');
}

export function createGitHubPrProvider(options: GitHubPrProviderOptions = {}): WorkbenchPrProvider {
  const getToken = options.getToken ?? defaultGetToken;
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBase = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 30_000;

  const call = async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> => {
    const token = await getToken();
    if (!token) throw new Error('GITHUB_TOKEN_UNAVAILABLE: no GitHub token is available for PR creation.');
    const res = await fetchImpl(`${apiBase}${path}`, {
      method,
      redirect: 'error',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'agent-os-workbench',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 500);
      try {
        const parsed = JSON.parse(text) as { message?: string; errors?: Array<{ message?: string }> };
        message = [parsed.message, ...(parsed.errors ?? []).map((e) => e.message)].filter(Boolean).join('; ');
      } catch {
        // keep raw text
      }
      throw new Error(`GITHUB_API_ERROR: ${method} ${path} -> ${res.status}: ${message}`);
    }
    return (text ? JSON.parse(text) : null) as T;
  };

  const repoOf = (target: { remoteUrl: string }): GitHubRepoRef => {
    const ref = parseGitHubRemote(target.remoteUrl);
    if (!ref) throw new Error('GITHUB_REMOTE_UNSUPPORTED: destination remote is not a github.com repository.');
    return ref;
  };

  return {
    repositoryUrl(remoteUrl) {
      const ref = parseGitHubRemote(remoteUrl);
      if (!ref || [ref.owner, ref.repo].some(s => s === '.' || s === '..')
          || /^https:\/\/[^/]*@/i.test(remoteUrl)) return null;
      return 'https://github.com/' + ref.owner + '/' + ref.repo;
    },
    async supports(target) {
      if (!parseGitHubRemote(target.remoteUrl)) return false;
      return Boolean(await getToken());
    },

    async findExistingPr(target: WorkbenchPrTarget): Promise<WorkbenchPrRecord | null> {
      const { owner, repo } = repoOf(target);
      const qs = new URLSearchParams({ head: `${owner}:${target.headBranch}`, state: 'all', per_page: '10' });
      const prs = await call<Array<{
        html_url: string; number: number; state: string; draft: boolean;
        head: { sha: string; ref: string; repo?: { full_name?: string } }; base: { ref: string };
      }>>(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?${qs.toString()}`,
      );
      if (!Array.isArray(prs)) throw new Error('GITHUB_PR_TARGET_MISMATCH: invalid pull request list');
      if (!prs.length) return null;
      const match = prs.find(pr => pr.state === 'open' && pr.head?.sha === target.headSha
        && pr.head.ref === target.headBranch && pr.base?.ref === target.baseBranch
        && pr.head.repo?.full_name?.toLowerCase() === (owner + '/' + repo).toLowerCase()
        && (target.draft === undefined || pr.draft === target.draft));
      // A reused branch is ambiguous. Neither adopt a different PR nor create a second one.
      if (!match) throw new Error('GITHUB_PR_TARGET_MISMATCH: reconcile the existing branch before retrying');
      return { prUrl: match.html_url, prNumber: match.number };
    },

    async createPr(input) {
      const { owner, repo } = repoOf(input);
      const pr = await call<{ html_url: string; number: number }>(
        'POST',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
        {
          title: input.title,
          head: input.headBranch,
          base: input.baseBranch,
          body: input.body,
          ...(input.draft !== undefined ? { draft: input.draft } : {}),
        },
      );
      return { prUrl: pr.html_url, prNumber: pr.number };
    },

    compareUrl(target) {
      const ref = parseGitHubRemote(target.remoteUrl);
      if (!ref) return null;
      const enc = (branch: string) => branch.split('/').map(encodeURIComponent).join('/');
      return `https://github.com/${ref.owner}/${ref.repo}/compare/${enc(target.baseBranch)}...${enc(target.headBranch)}?expand=1`;
    },
  };
}
