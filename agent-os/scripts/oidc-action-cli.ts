// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 50 / Sprint 50.0.1 — CLI driver for `actions/agent-os-action` (`agent-os github-action`).
 *
 * Authenticates short-lived GitHub Actions OIDC job identity separately from repository write
 * grants, enforces fail-closed untrusted-fork read-only posture, and upserts at most one
 * reconciled marker-backed PR comment when explicitly authorized.
 */

import { appendFileSync } from 'node:fs';
import {
  evaluateActionWriteGrant,
  executeReconciledCommentUpsert,
  GITHUB_OIDC_ISSUER,
  verifyGitHubOidcToken,
  type ActionRequestedOperation,
} from '../../packages/protocol-core/src/oidc-github-action.js';

interface ParsedCliArgs {
  repo: string;
  prNumber: number;
  headSha: string;
  audience: string;
  mode: ActionRequestedOperation;
  isFork: boolean;
  writeGrantId: string;
  issuer: string;
  apiBaseUrl: string;
  readinessStatus: string;
  summary: string;
  allowLoopbackIssuer: boolean;
  json: boolean;
}

function parseArgs(argv: readonly string[]): ParsedCliArgs {
  const getFlag = (name: string, fallback = ''): string => {
    const idx = argv.indexOf(name);
    if (idx === -1 || idx + 1 >= argv.length) return fallback;
    return String(argv[idx + 1] ?? fallback).trim();
  };
  const modeRaw = getFlag('--mode', 'read_only_observe');
  const mode: ActionRequestedOperation =
    modeRaw === 'upsert_reconciled_comment' || modeRaw === 'open_draft_pr'
      ? modeRaw
      : 'read_only_observe';

  // Fail closed on is-fork: only exact 'false' counts as non-fork!
  const isForkRaw = getFlag('--is-fork', 'true').toLowerCase();
  const isFork = isForkRaw !== 'false';

  return {
    repo: getFlag('--repo', process.env.GITHUB_REPOSITORY ?? ''),
    prNumber: Number.parseInt(getFlag('--pr', '0'), 10) || 0,
    headSha: getFlag('--sha', process.env.GITHUB_SHA ?? ''),
    audience: getFlag('--audience', 'agent-os-protocol'),
    mode,
    isFork,
    writeGrantId: getFlag('--write-grant-id', ''),
    issuer: getFlag('--issuer', process.env.AGENT_OS_OIDC_ISSUER ?? GITHUB_OIDC_ISSUER),
    apiBaseUrl: getFlag('--api-base-url', process.env.GITHUB_API_URL ?? 'https://api.github.com'),
    readinessStatus: getFlag('--readiness-status', 'observed'),
    summary: getFlag('--summary', 'Observation verified via short-lived OIDC job identity.'),
    allowLoopbackIssuer: argv.includes('--allow-loopback-issuer'),
    json: argv.includes('--json'),
  };
}

function writeGitHubOutput(key: string, value: string): void {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  appendFileSync(outPath, `${key}=${value}\n`, 'utf8');
}

function isAllowedApiBaseUrl(urlStr: string, allowLoopback: boolean): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'api.github.com') return true;
    if (
      allowLoopback &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function resolveOidcJwt(audience: string, allowLoopback: boolean): Promise<string | null> {
  if (process.env.AGENT_OS_OIDC_TOKEN?.trim()) {
    return process.env.AGENT_OS_OIDC_TOKEN.trim();
  }
  const reqUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim();
  const reqToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim();
  if (!reqUrl || !reqToken) return null;
  try {
    const parsed = new URL(reqUrl);
    const isHttps = parsed.protocol === 'https:';
    const isLoopback =
      allowLoopback &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
    if (!isHttps && !isLoopback) return null;
  } catch {
    return null;
  }
  const sep = reqUrl.includes('?') ? '&' : '?';
  const resp = await fetch(`${reqUrl}${sep}audience=${encodeURIComponent(audience)}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${reqToken}`,
      Accept: 'application/json',
    },
  });
  if (!resp.ok) return null;
  const body = (await resp.json()) as { value?: string };
  return typeof body.value === 'string' && body.value.trim() ? body.value.trim() : null;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.repo || args.prNumber <= 0) {
    console.error('Usage: agent-os github-action --repo <owner/repo> --pr <number> [--sha <40-hex>] [--mode read_only_observe|upsert_reconciled_comment] [--is-fork true|false] [--write-grant-id <id>]');
    process.exit(2);
  }
  if (!isAllowedApiBaseUrl(args.apiBaseUrl, args.allowLoopbackIssuer)) {
    console.error(`Refusing untrusted GitHub API base URL: "${args.apiBaseUrl}"`);
    process.exit(1);
  }

  const jwt = await resolveOidcJwt(args.audience, args.allowLoopbackIssuer);
  if (!jwt) {
    const out = {
      ok: false,
      code: 'OIDC_TOKEN_UNAVAILABLE',
      identityVerified: false,
      effectiveMode: 'read_only',
      reason: 'No GitHub Actions OIDC token available (configure id-token: write or AGENT_OS_OIDC_TOKEN).',
    };
    writeGitHubOutput('identity_verified', 'false');
    writeGitHubOutput('effective_mode', 'read_only');
    writeGitHubOutput('comment_action', 'skipped_read_only');
    console.log(JSON.stringify(out, null, 2));
    process.exit(1);
  }

  const oidc = await verifyGitHubOidcToken({
    token: jwt,
    expectedAudience: args.audience,
    expectedRepository: args.repo,
    expectedIssuer: args.issuer,
    allowLoopbackIssuerForTesting: args.allowLoopbackIssuer,
  });

  // Operator write grant must be explicitly provisioned via operator env + grant ID — NEVER inferred from OIDC!
  const allowedGrantIds = (process.env.AGENT_OS_APPROVED_WRITE_GRANT_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const writeToken = (process.env.AGENT_OS_GITHUB_WRITE_TOKEN ?? '').trim();
  const grantMatched = Boolean(args.writeGrantId && allowedGrantIds.includes(args.writeGrantId) && writeToken);

  const decision = evaluateActionWriteGrant({
    oidc,
    requestedOperation: args.mode,
    isFork: args.isFork,
    operatorWriteGrant: grantMatched
      ? {
          granted: true,
          grantId: args.writeGrantId,
          allowedRepository: args.repo,
          allowedOperations: ['upsert_reconciled_comment'],
        }
      : null,
  });

  writeGitHubOutput('identity_verified', String(decision.identityVerified));
  writeGitHubOutput('effective_mode', decision.effectiveMode);

  if (!decision.allowed) {
    writeGitHubOutput('comment_action', 'skipped_read_only');
    console.log(JSON.stringify({ ok: false, oidc, decision }, null, 2));
    process.exit(1);
  }

  if (args.mode === 'upsert_reconciled_comment') {
    const upsert = await executeReconciledCommentUpsert({
      apiBaseUrl: args.apiBaseUrl,
      repository: args.repo,
      subjectKind: 'pr',
      number: args.prNumber,
      headSha: args.headSha || (oidc.ok ? oidc.claims.sha : ''),
      readinessStatus: args.readinessStatus,
      summaryLines: [args.summary],
      writeToken,
      isFork: args.isFork,
      writeGrantDecision: decision,
    });
    writeGitHubOutput('comment_action', upsert.plan?.action ?? 'skipped_read_only');
    console.log(JSON.stringify({ ok: upsert.ok, oidc, decision, upsert }, null, 2));
    process.exit(upsert.ok ? 0 : 1);
  }

  writeGitHubOutput('comment_action', 'skipped_read_only');
  console.log(JSON.stringify({ ok: true, oidc, decision }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
