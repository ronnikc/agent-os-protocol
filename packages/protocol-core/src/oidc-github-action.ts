// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 50 / Sprint 50.0.1 — Short-Lived OIDC GitHub Action Authenticator &
 * Separate Write-Grant Gate (`P09`).
 *
 * Security Invariants (fail-closed):
 * 1. Verifies RS256 / EdDSA GitHub Actions OIDC JWTs against a pinned JWKS (strictly
 *    `https://token.actions.githubusercontent.com` in production, or explicit loopback
 *    `http://127.0.0.1:<port>` ONLY when `allowLoopbackIssuerForTesting: true`).
 * 2. Validates `iss`, `aud`, `exp`, `nbf`, `sub`, `repository`, `sha`, `event_name`,
 *    and `job_workflow_ref`. Expired, not-yet-valid, wrong-audience, wrong-repo, or
 *    badly signed JWTs fail closed.
 * 3. Strictly separates **OIDC Job Identity** from **Repository Write Grants**:
 *    - `identityVerified: true` NEVER implies `writeGrantAuthorized: true`.
 *    - Write operations (`upsert_comment`, `open_draft_pr`) require an explicit
 *      separate operator write grant (`writeGrantTokenPresent && operatorWriteGrantApproved`)
 *      AND `isFork === false` AND safe event triggers (refuses `pull_request_target` on forks).
 *    - Untrusted fork PRs stay strictly `read_only` (`FORK_PR_READ_ONLY`).
 * 4. Reconciles at most ONE marker-backed comment per PR/issue via GitHub REST API,
 *    keeping close/merge strictly as human proposals.
 */

import { createPublicKey, verify as cryptoVerify, type JsonWebKey as NodeJsonWebKey } from 'node:crypto';
import {
  planReconciledMarkerComment,
  type ExistingGitHubComment,
  type ReconciledCommentPlan,
} from './github-queue-autopilot.js';

export const GITHUB_OIDC_ISSUER = 'https://token.actions.githubusercontent.com';

export interface GitHubOidcClaims {
  iss: string;
  aud: string | string[];
  sub: string;
  exp: number;
  nbf?: number;
  iat?: number;
  repository: string;
  repository_owner?: string;
  sha: string;
  ref?: string;
  event_name: string;
  workflow_ref?: string;
  job_workflow_ref?: string;
  actor?: string;
  head_ref?: string;
  base_ref?: string;
}

export interface JwkKeyRecord extends NodeJsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

export interface JwksDocument {
  keys: readonly JwkKeyRecord[];
}

export interface VerifyGitHubOidcOptions {
  token: string;
  expectedAudience: string;
  expectedRepository: string;
  expectedIssuer?: string;
  /** Pinned JWKS document (or fetched from verified issuer's `/.well-known/jwks`). */
  jwks?: JwksDocument;
  jwksUrl?: string;
  allowLoopbackIssuerForTesting?: boolean;
  fetchImpl?: typeof fetch;
  nowSec?: number;
  clockSkewSec?: number;
}

export interface VerifyGitHubOidcSuccess {
  ok: true;
  identityVerified: true;
  /** Always false at the OIDC verification boundary — write grants are evaluated separately! */
  writeGrantImplied: false;
  claims: GitHubOidcClaims;
  kid: string | null;
  alg: 'RS256' | 'EdDSA';
}

export interface VerifyGitHubOidcFailure {
  ok: false;
  identityVerified: false;
  writeGrantImplied: false;
  code:
    | 'OIDC_MALFORMED_JWT'
    | 'OIDC_UNSUPPORTED_ALG'
    | 'OIDC_UNTRUSTED_ISSUER'
    | 'OIDC_JWKS_UNAVAILABLE'
    | 'OIDC_KEY_NOT_FOUND'
    | 'OIDC_SIGNATURE_INVALID'
    | 'OIDC_EXPIRED'
    | 'OIDC_NOT_YET_VALID'
    | 'OIDC_AUDIENCE_MISMATCH'
    | 'OIDC_REPOSITORY_MISMATCH'
    | 'OIDC_MISSING_CLAIMS';
  reason: string;
}

export type VerifyGitHubOidcResult = VerifyGitHubOidcSuccess | VerifyGitHubOidcFailure;

function base64UrlDecodeToBuffer(segment: string): Buffer {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
  const rem = padded.length % 4;
  const full = rem === 0 ? padded : padded + '='.repeat(4 - rem);
  return Buffer.from(full, 'base64');
}

function isAllowedIssuerUrl(urlStr: string, allowLoopback: boolean): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.origin !== urlStr) return false;
    if (parsed.protocol === 'https:' && parsed.origin === GITHUB_OIDC_ISSUER) return true;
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

/**
 * Cryptographically verifies a short-lived GitHub Actions OIDC JWT.
 * Proves job identity ONLY (`writeGrantImplied: false`).
 */
export async function verifyGitHubOidcToken(opts: VerifyGitHubOidcOptions): Promise<VerifyGitHubOidcResult> {
  const expectedIssuer = (opts.expectedIssuer ?? GITHUB_OIDC_ISSUER).replace(/\/+$/, '');
  const allowLoopback = opts.allowLoopbackIssuerForTesting === true;

  if (!isAllowedIssuerUrl(expectedIssuer, allowLoopback)) {
    return {
      ok: false,
      identityVerified: false,
      writeGrantImplied: false,
      code: 'OIDC_UNTRUSTED_ISSUER',
      reason: `Refusing untrusted OIDC issuer "${expectedIssuer}".`,
    };
  }

  const parts = String(opts.token ?? '').trim().split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[\w-]+$/.test(p))) {
    return {
      ok: false,
      identityVerified: false,
      writeGrantImplied: false,
      code: 'OIDC_MALFORMED_JWT',
      reason: 'OIDC token must be a compact 3-part JWS.',
    };
  }

  let header: { alg?: string; kid?: string; typ?: string };
  let claims: Partial<GitHubOidcClaims>;
  try {
    header = JSON.parse(base64UrlDecodeToBuffer(parts[0]!).toString('utf8')) as {
      alg?: string;
      kid?: string;
      typ?: string;
    };
    claims = JSON.parse(base64UrlDecodeToBuffer(parts[1]!).toString('utf8')) as Partial<GitHubOidcClaims>;
  } catch {
    return {
      ok: false,
      identityVerified: false,
      writeGrantImplied: false,
      code: 'OIDC_MALFORMED_JWT',
      reason: 'Failed to decode OIDC JWT header or payload JSON.',
    };
  }

  if (!header || !claims || typeof header.kid !== 'string' || !header.kid ||
      header.alg !== 'RS256' && header.alg !== 'EdDSA') {
    return {
      ok: false,
      identityVerified: false,
      writeGrantImplied: false,
      code: 'OIDC_UNSUPPORTED_ALG',
      reason: `Unsupported OIDC JWT algorithm "${String(header?.alg ?? 'none')}" (only RS256 and EdDSA permitted).`,
    };
  }

  // Resolve JWKS (pinned inline or fetched from trusted issuer JWKS URL)
  let jwks: JwksDocument | undefined = opts.jwks;
  if (!jwks) {
    const jwksUrl = opts.jwksUrl ?? `${expectedIssuer}/.well-known/jwks`;
    if (jwksUrl !== `${expectedIssuer}/.well-known/jwks`) {
      return {
        ok: false,
        identityVerified: false,
        writeGrantImplied: false,
        code: 'OIDC_UNTRUSTED_ISSUER',
        reason: `Refusing untrusted JWKS origin "${jwksUrl}".`,
      };
    }
    const fetchFn = opts.fetchImpl ?? globalThis.fetch;
    try {
      const resp = await fetchFn(jwksUrl, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10000), headers: { Accept: 'application/json' } });
      if (!resp.ok) {
        return {
          ok: false,
          identityVerified: false,
          writeGrantImplied: false,
          code: 'OIDC_JWKS_UNAVAILABLE',
          reason: `JWKS endpoint returned HTTP ${resp.status}.`,
        };
      }
      jwks = (await resp.json()) as JwksDocument;
    } catch (err) {
      return {
        ok: false,
        identityVerified: false,
        writeGrantImplied: false,
        code: 'OIDC_JWKS_UNAVAILABLE',
        reason: `Failed to fetch JWKS: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const keys = Array.isArray(jwks?.keys) ? jwks.keys : [];
  const matches = keys.filter((key) => key?.kid === header.kid);
  const matchingKey = matches[0];
  if (!matchingKey || matches.length !== 1 || (matchingKey.use && matchingKey.use !== 'sig') ||
      (matchingKey.alg && matchingKey.alg !== header.alg) ||
      (header.alg === 'RS256' ? matchingKey.kty !== 'RSA' :
        matchingKey.kty !== 'OKP' || matchingKey.crv !== 'Ed25519')) {
    return {
      ok: false,
      identityVerified: false,
      writeGrantImplied: false,
      code: 'OIDC_KEY_NOT_FOUND',
      reason: `No JWKS key matched kid="${String(header.kid ?? '')}".`,
    };
  }

  // Verify cryptographic signature
  try {
    const pubKey = createPublicKey({ key: matchingKey, format: 'jwk' });
    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'ascii');
    const signature = base64UrlDecodeToBuffer(parts[2]!);
    const verified =
      header.alg === 'EdDSA'
        ? cryptoVerify(null, signingInput, pubKey, signature)
        : cryptoVerify('sha256', signingInput, pubKey, signature);
    if (!verified) {
      return {
        ok: false,
        identityVerified: false,
        writeGrantImplied: false,
        code: 'OIDC_SIGNATURE_INVALID',
        reason: 'OIDC JWT cryptographic signature verification failed.',
      };
    }
  } catch (err) {
    return {
      ok: false,
      identityVerified: false,
      writeGrantImplied: false,
      code: 'OIDC_SIGNATURE_INVALID',
      reason: `OIDC key/signature verification error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // Validate claims
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const skew = opts.clockSkewSec ?? 30;
  if (claims.iss !== expectedIssuer) {
    return {
      ok: false,
      identityVerified: false,
      writeGrantImplied: false,
      code: 'OIDC_UNTRUSTED_ISSUER',
      reason: `OIDC iss="${String(claims.iss ?? '')}" does not match expected issuer "${expectedIssuer}".`,
    };
  }
  const audList = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : [];
  if (!audList.includes(opts.expectedAudience)) {
    return {
      ok: false,
      identityVerified: false,
      writeGrantImplied: false,
      code: 'OIDC_AUDIENCE_MISMATCH',
      reason: `OIDC aud does not contain expected audience "${opts.expectedAudience}".`,
    };
  }
  if (typeof claims.exp !== 'number' || !Number.isSafeInteger(claims.exp) || nowSec >= claims.exp ||
      typeof claims.iat !== 'number' || !Number.isSafeInteger(claims.iat) || claims.iat > nowSec + skew ||
      claims.exp <= claims.iat || claims.exp - claims.iat > 600) {
    return {
      ok: false,
      identityVerified: false,
      writeGrantImplied: false,
      code: 'OIDC_EXPIRED',
      reason: 'OIDC JWT has expired.',
    };
  }
  if (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || nowSec + skew < claims.nbf)) {
    return {
      ok: false,
      identityVerified: false,
      writeGrantImplied: false,
      code: 'OIDC_NOT_YET_VALID',
      reason: 'OIDC JWT is not yet valid (nbf in future).',
    };
  }
  if (typeof claims.repository !== 'string' || typeof claims.sha !== 'string' || !/^[a-f0-9]{40}$/.test(claims.sha) ||
      [claims.sub, claims.event_name, claims.workflow_ref].some((v) => typeof v !== 'string' || !v.trim())) {
    return {
      ok: false,
      identityVerified: false,
      writeGrantImplied: false,
      code: 'OIDC_MISSING_CLAIMS',
      reason: 'OIDC JWT missing required claims (sub, repository, sha, event_name).',
    };
  }
  if (claims.repository.toLowerCase() !== opts.expectedRepository.toLowerCase()) {
    return {
      ok: false,
      identityVerified: false,
      writeGrantImplied: false,
      code: 'OIDC_REPOSITORY_MISMATCH',
      reason: `OIDC repository "${claims.repository}" does not match "${opts.expectedRepository}".`,
    };
  }

  const result: VerifyGitHubOidcSuccess = {
    ok: true,
    identityVerified: true,
    writeGrantImplied: false,
    claims: claims as GitHubOidcClaims,
    kid: header.kid ?? null,
    alg: header.alg,
  };
  Object.freeze(result.claims);
  verifiedIdentities.add(result);
  return Object.freeze(result);
}

const verifiedIdentities = new WeakSet<VerifyGitHubOidcSuccess>();
const commentAuthority = new WeakMap<EvaluateActionWriteGrantDecision, {
  repository: string; number: number; head: string; until: number; author: string; issuer: string;
}>();

export type ActionRequestedOperation = 'read_only_observe' | 'upsert_reconciled_comment' | 'open_draft_pr';

export interface EvaluateActionWriteGrantInput {
  oidc: VerifyGitHubOidcResult;
  requestedOperation: ActionRequestedOperation;
  /** Resolved authoritatively from GitHub PR metadata (headRepo !== baseRepo || pr.head.repo.fork). */
  isFork: boolean;
  /** Explicit separate operator write grant (NEVER inferred from OIDC token alone). */
  operatorWriteGrant: {
    granted: boolean;
    allowedOperations: readonly ActionRequestedOperation[];
    allowedRepository: string;
    grantId?: string;
    expiresAtIso?: string;
    workflowRef?: string;
    jobSha?: string;
    prNumber?: number;
    headSha?: string;
    commentAuthor?: string;
  } | null;
  nowMs?: number;
}

export interface EvaluateActionWriteGrantDecision {
  allowed: boolean;
  effectiveMode: 'read_only' | 'authorized_write';
  identityVerified: boolean;
  writeGrantAuthorized: boolean;
  code:
    | 'ALLOWED_READ_ONLY'
    | 'ALLOWED_AUTHORIZED_WRITE'
    | 'OIDC_IDENTITY_REQUIRED'
    | 'FORK_PR_READ_ONLY'
    | 'OIDC_WRITE_GRANT_SEPARATE'
    | 'WRITE_GRANT_EXPIRED'
    | 'WRITE_GRANT_SCOPE_DENIED';
  reason: string;
}

/**
 * Enforces strict separation between OIDC job identity and repository write grants (`P09`).
 * Untrusted forks ALWAYS stay strictly `read_only`.
 */
export function evaluateActionWriteGrant(
  input: EvaluateActionWriteGrantInput,
): EvaluateActionWriteGrantDecision {
  if (!input.oidc.ok) {
    return {
      allowed: false,
      effectiveMode: 'read_only',
      identityVerified: false,
      writeGrantAuthorized: false,
      code: 'OIDC_IDENTITY_REQUIRED',
      reason: `OIDC job identity verification failed (${input.oidc.code}): ${input.oidc.reason}`,
    };
  }

  // Read-only observation is always permitted once OIDC identity is valid (including on forks!).
  if (input.requestedOperation === 'read_only_observe') {
    return {
      allowed: true,
      effectiveMode: 'read_only',
      identityVerified: true,
      writeGrantAuthorized: false,
      code: 'ALLOWED_READ_ONLY',
      reason: input.isFork
        ? 'Untrusted fork verified in strict read-only observation mode (zero write grants).'
        : 'Job identity verified for read-only observation.',
    };
  }

  // Untrusted forks are ALWAYS strictly read-only, even if an operator grant exists or pull_request_target fired!
  if (input.isFork !== false) {
    return {
      allowed: false,
      effectiveMode: 'read_only',
      identityVerified: true,
      writeGrantAuthorized: false,
      code: 'FORK_PR_READ_ONLY',
      reason: `Untrusted fork PRs are strictly read-only; refusing write operation "${input.requestedOperation}".`,
    };
  }

  // Separate explicit operator write grant is mandatory — OIDC job identity NEVER grants write authority!
  const grant = input.operatorWriteGrant;
  if (!grant || grant.granted !== true) {
    return {
      allowed: false,
      effectiveMode: 'read_only',
      identityVerified: true,
      writeGrantAuthorized: false,
      code: 'OIDC_WRITE_GRANT_SEPARATE',
      reason: `OIDC job identity verified for "${input.oidc.claims.repository}", but write operation "${input.requestedOperation}" requires a separate explicit operator write grant.`,
    };
  }

  const nowMs = input.nowMs ?? Date.now();
  const until = Math.min(Date.parse(grant.expiresAtIso ?? ''), input.oidc.claims.exp * 1000);
  if (!Number.isFinite(until) || until <= nowMs) {
    return {
      allowed: false,
      effectiveMode: 'read_only',
      identityVerified: true,
      writeGrantAuthorized: false,
      code: 'WRITE_GRANT_EXPIRED',
      reason: `Separate operator write grant "${grant.grantId ?? 'unnamed'}" has expired.`,
    };
  }

  if (
    !verifiedIdentities.has(input.oidc) || !grant.grantId || !grant.commentAuthor ||
    !grant.prNumber || !Number.isSafeInteger(grant.prNumber) || grant.prNumber < 1 ||
    !grant.headSha || !/^[a-f0-9]{40}$/.test(grant.headSha) ||
    grant.workflowRef !== input.oidc.claims.workflow_ref || grant.jobSha !== input.oidc.claims.sha ||
    input.oidc.claims.event_name !== 'pull_request' || input.oidc.claims.ref !== `refs/pull/${grant.prNumber}/merge` ||
    input.requestedOperation !== 'upsert_reconciled_comment' ||
    typeof grant.allowedRepository !== 'string' || !Array.isArray(grant.allowedOperations) ||
    grant.allowedRepository.toLowerCase() !== input.oidc.claims.repository.toLowerCase() ||
    !grant.allowedOperations.includes(input.requestedOperation)
  ) {
    return {
      allowed: false,
      effectiveMode: 'read_only',
      identityVerified: true,
      writeGrantAuthorized: false,
      code: 'WRITE_GRANT_SCOPE_DENIED',
      reason: `Operator write grant does not authorize "${input.requestedOperation}" on "${input.oidc.claims.repository}".`,
    };
  }

  const decision: EvaluateActionWriteGrantDecision = {
    allowed: true,
    effectiveMode: 'authorized_write',
    identityVerified: true,
    writeGrantAuthorized: true,
    code: 'ALLOWED_AUTHORIZED_WRITE',
    reason: `OIDC identity and separate operator write grant (${grant.grantId ?? 'verified'}) authorized "${input.requestedOperation}".`,
  };
  commentAuthority.set(decision, {
    repository: grant.allowedRepository, number: grant.prNumber, head: grant.headSha,
    author: grant.commentAuthor, issuer: input.oidc.claims.iss, until,
  });
  return Object.freeze(decision);
}

/**
 * Executes a reconciled marker-backed comment upsert against the GitHub Issues Comments API
 * (or loopback mock GitHub API during native verification). Strictly updates the single
 * marker-backed comment in place and never posts duplicate status spam.
 */
export async function executeReconciledCommentUpsert(params: {
  apiBaseUrl: string;
  repository: string;
  subjectKind: 'issue' | 'pr';
  number: number;
  headSha: string | null;
  readinessStatus: string;
  summaryLines: readonly string[];
  humanProposals?: readonly string[];
  writeToken: string;
  readToken?: string;
  isFork: boolean;
  writeGrantDecision: EvaluateActionWriteGrantDecision;
  fetchImpl?: typeof fetch;
}): Promise<{
  ok: boolean;
  plan?: ReconciledCommentPlan;
  commentId?: number | null;
  httpStatus?: number;
  code?: string;
  error?: string;
}> {
  if (!params.writeGrantDecision.allowed || !params.writeGrantDecision.writeGrantAuthorized) {
    return {
      ok: false,
      code: params.writeGrantDecision.code,
      error: params.writeGrantDecision.reason,
    };
  }

  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const base = params.apiBaseUrl.replace(/\/+$/, '');
  const scope = commentAuthority.get(params.writeGrantDecision);
  const fixture = scope && /^http:\/\/127\.0\.0\.1:\d+$/.test(scope.issuer) && base === scope.issuer &&
    params.writeToken === 'mock-write-token' && !params.readToken;
  if (!scope || scope.until <= Date.now() || params.isFork !== false || params.subjectKind !== 'pr' ||
      scope.head !== params.headSha || scope.number !== params.number || scope.repository !== params.repository ||
      !/^[\w.-]+\/[\w.-]+$/.test(params.repository) || !params.writeToken ||
      (!fixture && (scope.issuer !== GITHUB_OIDC_ISSUER || base !== 'https://api.github.com'))) {
    return { ok: false, code: 'WRITE_GRANT_SCOPE_DENIED' };
  }
  const request = (url: string, init: RequestInit) => fetchFn(url, {
    ...init, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  const liveHeadMatches = async () => {
    const res = await request(`${base}/repos/${params.repository}/pulls/${params.number}`, {
      method: 'GET', headers: { Accept: 'application/vnd.github+json',
        ...(params.readToken ? { Authorization: `Bearer ${params.readToken}` } : {}) },
    });
    if (!res.ok) return false;
    const pr = await res.json() as { number?: number; state?: string;
      head?: { sha?: string; repo?: { full_name?: string } }; base?: { repo?: { full_name?: string } } };
    return pr?.number === scope.number && pr.state === 'open' &&
      pr.head?.repo?.full_name === scope.repository && pr.base?.repo?.full_name === scope.repository &&
      pr.head.sha === scope.head && Date.now() < scope.until;
  };
  if (!await liveHeadMatches()) return { ok: false, code: 'FORK_OR_STALE_PR_READ_ONLY' };
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${params.writeToken}`,
    'Content-Type': 'application/json',
    'User-Agent': 'agent-os-action',
  };

  // 1. Fetch existing comments on the issue/PR to locate any prior marker comment
  const listUrl = `${base}/repos/${params.repository}/issues/${params.number}/comments?per_page=100`;
  const existing: ExistingGitHubComment[] = [];
  for (let page = 1; ; page++) {
    if (page > 20 || Date.now() >= scope.until) return { ok: false, code: 'COMMENT_SCAN_INCOMPLETE' };
    const listResp = await request(`${listUrl}&page=${page}`, { method: 'GET', headers });
    if (!listResp.ok) return { ok: false, httpStatus: listResp.status, code: 'GITHUB_COMMENTS_LIST_FAILED' };
    const items = await listResp.json() as (ExistingGitHubComment & { user?: { login?: string } })[];
    if (!Array.isArray(items) || items.some((c) => typeof c?.body !== 'string' || !Number.isSafeInteger(c.id))) {
      return { ok: false, code: 'COMMENT_SCAN_INCOMPLETE' };
    }
    existing.push(...items.filter((c) => c.user?.login === scope.author));
    if (items.length < 100 && !listResp.headers.get('link')?.includes('rel="next"')) break;
  }
  const plan = planReconciledMarkerComment({
    repository: params.repository,
    subjectKind: params.subjectKind,
    number: params.number,
    headSha: params.headSha,
    readinessStatus: params.readinessStatus,
    summaryLines: params.summaryLines,
    humanProposals: params.humanProposals,
    existingComments: Array.isArray(existing) ? existing : [],
    isFork: params.isFork,
  });

  if (existing.filter((c) => c.body.split('\n', 1)[0] === plan.marker).length > 1) {
    return { ok: false, code: 'AMBIGUOUS_MARKER' };
  }
  if (!await liveHeadMatches()) return { ok: false, code: 'FORK_OR_STALE_PR_READ_ONLY' };
  if (plan.action === 'noop') {
    return { ok: true, plan, commentId: plan.existingCommentId, httpStatus: 200 };
  }

  if (plan.action === 'update' && plan.existingCommentId !== null) {
    const patchUrl = `${base}/repos/${params.repository}/issues/comments/${plan.existingCommentId}`;
    const patchResp = await request(patchUrl, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ body: plan.body }),
    });
    if (!patchResp.ok) {
      return { ok: false, plan, httpStatus: patchResp.status, code: 'GITHUB_COMMENT_UPDATE_FAILED', error: `HTTP ${patchResp.status}` };
    }
    return { ok: true, plan, commentId: plan.existingCommentId, httpStatus: patchResp.status };
  }

  const createUrl = `${base}/repos/${params.repository}/issues/${params.number}/comments`;
  const createResp = await request(createUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ body: plan.body }),
  });
  if (!createResp.ok) {
    return { ok: false, plan, httpStatus: createResp.status, code: 'GITHUB_COMMENT_CREATE_FAILED', error: `HTTP ${createResp.status}` };
  }
  const created = (await createResp.json()) as { id?: number };
  return { ok: true, plan, commentId: created.id ?? null, httpStatus: createResp.status };
}
