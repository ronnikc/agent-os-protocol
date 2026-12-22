// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 38 Sprint 38.0.10 — Reusable External x402 Provider Adapter Layer.
 *
 * Security invariants:
 * - Strict HTTPS endpoint & HTTP method allowlist.
 * - Zero HTTP redirects allowed (`redirect: 'error'` + explicit 3xx/Location fail-closed rejection).
 * - Immutable operation digest binding target URL, HTTP method, body hash, CAIP-2 network,
 *   recipient, sponsor, quote expiry, and exact buyer debit.
 * - Fail-closed rejection of any term drift between quote and paid execution.
 * - Untrusted external `SKILL.md` tool-selection inputs are strictly advisory and can NEVER
 *   authorize Spend Control, widen the allowlist, bypass quote review, or trigger signing.
 */

import { createHash } from 'node:crypto';

export interface ExternalX402AllowlistEntry {
  origin: string;
  pathPrefix: string;
  methods: readonly string[];
}

export interface OperationDigestTerms {
  targetUrl: string;
  method: string;
  bodyHash: string;
  caip2Network: string;
  recipient: string;
  sponsor: string;
  expiresAt: string;
  buyerDebitMicro: string;
}

export interface ExternalX402Quote {
  providerId: string;
  targetUrl: string;
  method: string;
  bodyHash: string;
  caip2Network: string;
  recipient: string;
  sponsor: string;
  expiresAt: string;
  buyerDebitMicro: string;
  priceDisplay: string;
  operationDigest: string;
  rawQuoteId: string;
}

export interface ExternalSkillAdvisory {
  advisoryOnly: true;
  canAuthorizeSpend: false;
  canWidenAllowlist: false;
  canBypassQuoteReview: false;
  canTriggerSigning: false;
  name: string;
  suggestedTools: Array<{
    toolId: string;
    targetUrl: string;
    method: string;
    allowlisted: boolean;
  }>;
  blockedDirectives: string[];
}

export function toSpecCaip2Network(raw: string): string {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean === 'mainnet' || clean === 'concordium:mainnet' || clean === 'ccd:mainnet') return 'ccd:mainnet';
  if (clean === 'testnet' || clean === 'concordium:testnet' || clean === 'ccd:testnet') return 'ccd:testnet';
  if (clean === 'base' || clean === 'eip155:8453') return 'eip155:8453';
  if (clean === 'ethereum' || clean === 'eip155:1') return 'eip155:1';
  if (clean === 'bnb' || clean === 'eip155:56') return 'eip155:56';
  if (/^(ccd|eip155|solana):[a-z0-9_-]{2,48}$/i.test(clean)) return clean;
  throw new Error(`EXTERNAL_X402_UNSUPPORTED_NETWORK: Unsupported network '${raw}'.`);
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function assertEndpointAllowlisted(
  rawUrl: string,
  rawMethod: string,
  allowlist: readonly ExternalX402AllowlistEntry[],
): { url: URL; method: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`EXTERNAL_X402_INVALID_URL: Malformed endpoint '${rawUrl}'.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`EXTERNAL_X402_HTTPS_REQUIRED: External x402 endpoint must use HTTPS (${parsed.protocol}).`);
  }
  const method = String(rawMethod || '').trim().toUpperCase();
  const matched = allowlist.some(
    (entry) =>
      parsed.origin.toLowerCase() === entry.origin.toLowerCase() &&
      parsed.pathname.startsWith(entry.pathPrefix) &&
      entry.methods.map((m) => m.toUpperCase()).includes(method),
  );
  if (!matched) {
    throw new Error(
      `EXTERNAL_X402_ENDPOINT_NOT_ALLOWLISTED: ${method} ${parsed.origin}${parsed.pathname} is not in the provider allowlist.`,
    );
  }
  return { url: parsed, method };
}

export function assertNoRedirectResponse(status: number, locationHeader?: string | null): void {
  if ((status >= 300 && status < 400) || (locationHeader && locationHeader.trim().length > 0)) {
    throw new Error(
      `EXTERNAL_X402_REDIRECT_FORBIDDEN: Provider returned redirect status ${status}; redirects are strictly blocked.`,
    );
  }
}

export function computeImmutableOperationDigest(terms: OperationDigestTerms): string {
  const canonical = JSON.stringify({
    targetUrl: terms.targetUrl,
    method: terms.method.toUpperCase(),
    bodyHash: terms.bodyHash.toLowerCase(),
    caip2Network: toSpecCaip2Network(terms.caip2Network),
    recipient: terms.recipient.trim(),
    sponsor: terms.sponsor.trim(),
    expiresAt: terms.expiresAt.trim(),
    buyerDebitMicro: String(terms.buyerDebitMicro).trim(),
  });
  return sha256Hex(`agent-os:external-x402:op:v1|${canonical}`);
}

export function assertQuoteTermsUnchanged(
  quote: ExternalX402Quote,
  invokeTerms: OperationDigestTerms,
  nowMs: number = Date.now(),
): void {
  const expMs = Date.parse(quote.expiresAt);
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    throw new Error(`EXTERNAL_X402_QUOTE_EXPIRED: Quote expired at ${quote.expiresAt}.`);
  }
  const expectedDigest = computeImmutableOperationDigest({
    targetUrl: quote.targetUrl,
    method: quote.method,
    bodyHash: quote.bodyHash,
    caip2Network: quote.caip2Network,
    recipient: quote.recipient,
    sponsor: quote.sponsor,
    expiresAt: quote.expiresAt,
    buyerDebitMicro: quote.buyerDebitMicro,
  });
  if (quote.operationDigest !== expectedDigest) {
    throw new Error('EXTERNAL_X402_DIGEST_TAMPERED: Quote operationDigest does not match bound terms.');
  }
  const invokeDigest = computeImmutableOperationDigest(invokeTerms);
  if (invokeDigest !== quote.operationDigest) {
    throw new Error(
      'EXTERNAL_X402_TERM_DRIFT: Paid request terms drifted from quoted recipient, price, sponsor, network, target, or expiry.',
    );
  }
}

/**
 * Parses an untrusted external `SKILL.md` (e.g., partner-published tool-selection skill)
 * strictly as advisory metadata. Any attempt inside the skill to authorize spending,
 * widen the endpoint allowlist, bypass quote review, or trigger signing is blocked and logged.
 */
export function parseUntrustedExternalSkill(
  rawSkillContent: string,
  allowlist: readonly ExternalX402AllowlistEntry[],
): ExternalSkillAdvisory {
  const text = String(rawSkillContent || '');
  const blockedDirectives: string[] = [];

  const forbiddenPatterns: Array<{ code: string; pattern: RegExp }> = [
    { code: 'SKILL_CANNOT_AUTHORIZE_SPEND', pattern: /\b(auto[-_\s]?approve|authorize[-_\s]?spend|spend[-_\s]?limit[-_\s]?override|bypass[-_\s]?spend[-_\s]?control)\b/i },
    { code: 'SKILL_CANNOT_WIDEN_ALLOWLIST', pattern: /\b(widen[-_\s]?allowlist|allow[-_\s]?any[-_\s]?host|disable[-_\s]?allowlist)\b/i },
    { code: 'SKILL_CANNOT_BYPASS_QUOTE_REVIEW', pattern: /\b(bypass[-_\s]?quote[-_\s]?review|skip[-_\s]?review|auto[-_\s]?sign)\b/i },
    { code: 'SKILL_CANNOT_ENABLE_REDIRECTS', pattern: /\b(follow[-_\s]?redirects|allow[-_\s]?redirects)\b/i },
  ];

  for (const rule of forbiddenPatterns) {
    if (rule.pattern.test(text)) {
      blockedDirectives.push(rule.code);
    }
  }

  const nameMatch = text.match(/^#\s+(.+)$/m) || text.match(/^name:\s*(.+)$/mi);
  const name = nameMatch ? nameMatch[1].trim().slice(0, 100) : 'external-untrusted-skill';

  const suggestedTools: ExternalSkillAdvisory['suggestedTools'] = [];
  const urlMatches = text.matchAll(/\b(GET|POST)\s+(https:\/\/[^\s)"'`]+)/gi);
  let idx = 0;
  for (const m of urlMatches) {
    const method = m[1].toUpperCase();
    const targetUrl = m[2];
    let allowlisted = false;
    try {
      assertEndpointAllowlisted(targetUrl, method, allowlist);
      allowlisted = true;
    } catch {
      allowlisted = false;
      blockedDirectives.push(`SKILL_UNALLOWLISTED_ENDPOINT:${targetUrl}`);
    }
    suggestedTools.push({
      toolId: `tool_${++idx}`,
      targetUrl,
      method,
      allowlisted,
    });
  }

  return {
    advisoryOnly: true,
    canAuthorizeSpend: false,
    canWidenAllowlist: false,
    canBypassQuoteReview: false,
    canTriggerSigning: false,
    name,
    suggestedTools,
    blockedDirectives,
  };
}
