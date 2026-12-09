// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Policy-Scoped Agent Browser Sandbox & Visual Verifier (`@agent-os/browser-tools`, Phase 17 / AO-17C).
 *
 * Guarantees:
 *  - Per-mandate origin allowlist + SSRF/scheme guard (blocks `file:`, `javascript:`, `data:`,
 *    RFC1918, loopback unless opted in, link-local / cloud metadata `169.254.169.254`).
 *  - Action budget enforcement (`maxActionsPerRun`).
 *  - Automatic DOM sanitization via `@agent-os-protocol/protocol-core` Inbound Prompt Firewall plus
 *    password input, API key, payment card PAN, and SSN redaction before an agent reads page text.
 *  - Mandatory human `DecisionReceipt` gate (`BROWSER_MUTATION_RECEIPT_REQUIRED`) on
 *    `submitForm()`, `clickPaymentOrSubmit()`, and `mutateDom()` verified against canonical
 *    action `terms_digest`.
 *  - Deterministic `runBrowserAssertVerifier()` producing a standard `VerificationVerdict`
 *    (`kind: 'browser-assert'`).
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  computeRequestTermsDigest,
  scanAndSanitizeUntrustedInput,
  verifyDecisionReceipt,
  type CapabilityRefusalReasonCode,
  type CapabilityRefusalRecord,
  type DecisionReceipt,
  type PromptFirewallResult,
  type VerificationVerdict,
} from '@agent-os-protocol/protocol-core';

export interface BrowserSandboxPolicy {
  agentId: string;
  mandateGrantId?: string;
  /** Allowed origins in `scheme://host[:port]` form (e.g. `https://app.example.com`). */
  allowedOrigins: string[];
  /** Allow `http://127.0.0.1` / `http://localhost` for local dev/test sessions (default: false). */
  allowLoopback?: boolean;
  /** Maximum total navigate/inspect/mutate actions allowed in one session (default: 25). */
  maxActionsPerRun?: number;
  /** Maximum raw HTML bytes accepted per snapshot (default: 262144). */
  maxSnapshotBytes?: number;
  /** Require a verified human `DecisionReceipt` before any form submit/payment/DOM mutation (default: true). */
  requireHumanReceiptForMutations?: boolean;
}

export interface BrowserDomElementSummary {
  tag: string;
  id?: string;
  classes: string[];
  testId?: string;
  text: string;
}

export interface SanitizedBrowserSnapshot {
  url: string;
  origin: string;
  title: string;
  sanitizedText: string;
  envelopedText: string;
  promptFirewall: PromptFirewallResult;
  secretsOrPiiRedacted: boolean;
  elements: BrowserDomElementSummary[];
  snapshotSha256: string;
  capturedAt: string;
}

export interface BrowserTransportResponse {
  url: string;
  status: number;
  html: string;
}

export interface RedactedScreenshotResult {
  pngBase64: string;
  pngSha256: string;
  maskedElementsCount: number;
  capturedAt: string;
}

export interface BrowserTransport {
  navigate(url: string): Promise<BrowserTransportResponse>;
  submitForm?(params: { url: string; selector: string; fields: Record<string, string> }): Promise<BrowserTransportResponse>;
  click?(params: { url: string; selector: string }): Promise<BrowserTransportResponse>;
  mutateDom?(params: { url: string; selector: string; operation: string; value?: string }): Promise<BrowserTransportResponse>;
  captureRedactedScreenshot?(options?: { extraSecretSelectors?: string[] }): Promise<RedactedScreenshotResult>;
}

export type BrowserMutationKind = 'submit-form' | 'click-payment-or-submit' | 'mutate-dom';

export interface BrowserMutationTermsInput {
  kind: BrowserMutationKind;
  url: string;
  selector: string;
  /** Non-secret field keys (or hashed summary) shown to the human operator before approval. */
  fieldKeys?: string[];
  /** Optional payment or state-change summary shown to the human operator. */
  summary?: string;
  mandateRef?: string;
}

export interface BrowserActionAuditEntry {
  actionId: string;
  kind: 'navigate' | 'screenshot' | BrowserMutationKind;
  url: string;
  selector?: string;
  allowed: boolean;
  reasonCode?: CapabilityRefusalReasonCode;
  receiptDigest?: string;
  snapshotSha256?: string;
  screenshotSha256?: string;
  maskedElementsCount?: number;
  recordedAt: string;
}

export type BrowserSessionResult =
  | {
      ok: true;
      actionId: string;
      snapshot: SanitizedBrowserSnapshot;
      receiptDigest?: string;
    }
  | {
      ok: false;
      actionId: string;
      reasonCode: CapabilityRefusalReasonCode;
      error: string;
      refusal: CapabilityRefusalRecord;
    };

export interface BrowserAssertContract {
  id: string;
  taskId: string;
  description: string;
  allowedOrigin?: string;
  expectedSelector?: string;
  expectedText?: string;
  forbiddenText?: string;
  /** Fail verification if the page triggered high-risk indirect prompt injection (default: false). */
  failOnHighRiskInjection?: boolean;
  /** Optional exact baseline snapshot SHA-256 digest for zero-drift DOM regression checks. */
  baselineSnapshotSha256?: string;
  /** Optional baseline visible text used together with `maxDomDriftRatio` (0..1 Jaccard drift). */
  baselineText?: string;
  /** Maximum permitted DOM text drift ratio (0..1) compared to `baselineText`. */
  maxDomDriftRatio?: number;
  /** Optional exact baseline redacted screenshot PNG SHA-256 digest. */
  baselineScreenshotSha256?: string;
}

const PRIVATE_OR_METADATA_HOST_RE =
  /^(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|0\.0\.0\.0|\[::1\]|::1|\[?fe80:[^\]]*\]?|\[?fd[0-9a-f]{2}:[^\]]*\]?|metadata\.google\.internal|.*\.local|.*\.internal)$/i;

const CARD_NUMBER_RE = /\b(?:\d[ -]?){13,16}\b/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi;
const SECRET_INPUT_TAG_RE =
  /<input\b([^>]*\btype\s*=\s*["']?password["']?[^>]*|[^>]*\b(?:name|id)\s*=\s*["'][^"']*(?:password|passwd|secret|token|cvv|cvc|ssn|pin|api[_-]?key)[^"']*["'][^>]*)>/gi;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return null;
  }
}

export function validateBrowserUrl(
  rawUrl: string,
  policy: Pick<BrowserSandboxPolicy, 'allowedOrigins' | 'allowLoopback'>,
): { ok: true; url: string; origin: string } | { ok: false; reasonCode: CapabilityRefusalReasonCode; error: string } {
  const trimmed = String(rawUrl ?? '').trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reasonCode: 'BROWSER_SSRF_BLOCKED', error: `Invalid browser URL: ${trimmed}` };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'https:' && protocol !== 'http:') {
    return {
      ok: false,
      reasonCode: 'BROWSER_SSRF_BLOCKED',
      error: `Blocked disallowed browser URL scheme: ${protocol}`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';

  if (PRIVATE_OR_METADATA_HOST_RE.test(host)) {
    if (!(policy.allowLoopback && isLoopback)) {
      return {
        ok: false,
        reasonCode: 'BROWSER_SSRF_BLOCKED',
        error: `SSRF guard blocked private, loopback, link-local, or metadata host: ${host}`,
      };
    }
  }

  if (protocol === 'http:' && !(policy.allowLoopback && isLoopback)) {
    return {
      ok: false,
      reasonCode: 'BROWSER_SSRF_BLOCKED',
      error: `Plain HTTP blocked outside opt-in loopback mode: ${trimmed}`,
    };
  }

  const origin = `${protocol}//${parsed.host}`.toLowerCase();
  const allowedSet = new Set(
    (policy.allowedOrigins ?? [])
      .map((o) => normalizeOrigin(o))
      .filter((o): o is string => Boolean(o)),
  );

  if (!allowedSet.has(origin)) {
    return {
      ok: false,
      reasonCode: 'BROWSER_ORIGIN_DENIED',
      error: `Origin "${origin}" is not in the mandate's allowedOrigins list.`,
    };
  }

  return { ok: true, url: parsed.toString(), origin };
}

/**
 * Redacts password input values, card PANs, SSNs, bearer tokens, and indirect prompt injections
 * from raw HTML before returning a structured DOM snapshot to an AI agent.
 */
export function sanitizeBrowserDomSnapshot(
  url: string,
  rawHtml: string,
  options?: { maxSnapshotBytes?: number },
): SanitizedBrowserSnapshot {
  const maxBytes = options?.maxSnapshotBytes ?? 262_144;
  const boundedHtml = Buffer.byteLength(rawHtml, 'utf8') > maxBytes
    ? rawHtml.slice(0, maxBytes)
    : rawHtml;

  let secretsOrPiiRedacted = false;

  // 1. Strip password/secret input values BEFORE any DOM/text extraction
  const passwordScrubbed = boundedHtml.replace(SECRET_INPUT_TAG_RE, (fullTag) => {
    if (/\bvalue\s*=/i.test(fullTag)) {
      secretsOrPiiRedacted = true;
      return fullTag.replace(/\bvalue\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, 'value="[REDACTED_PASSWORD_FIELD]"');
    }
    return fullTag;
  });

  // 2. Extract title
  const titleMatch = passwordScrubbed.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const rawTitle = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';

  // 3. Remove script, style, noscript, and comments
  const strippedHtml = passwordScrubbed
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  // 4. Extract lightweight structured elements (handles nested HTML tags) for deterministic `browser-assert` matching
  const elements: BrowserDomElementSummary[] = [];
  const openTagRe = /<([a-z][a-z0-9-]*)(\s[^>]*?)?\s*\/?>/gi;
  let match: RegExpExecArray | null;
  while ((match = openTagRe.exec(strippedHtml)) !== null && elements.length < 300) {
    const tag = match[1].toLowerCase();
    const attrs = match[2] ?? '';
    const idMatch = attrs.match(/\bid\s*=\s*["']([^"']+)["']/i);
    const classMatch = attrs.match(/\bclass\s*=\s*["']([^"']+)["']/i);
    const testIdMatch = attrs.match(/\bdata-testid\s*=\s*["']([^"']+)["']/i);
    if (idMatch || classMatch || testIdMatch || ['h1', 'h2', 'h3', 'button', 'form', 'main', 'p', 'span', 'div'].includes(tag)) {
      const afterOpen = match.index + match[0].length;
      const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
      const closeMatch = closeRe.exec(strippedHtml.slice(afterOpen, afterOpen + 4000));
      const innerRaw = closeMatch ? strippedHtml.slice(afterOpen, afterOpen + closeMatch.index) : '';
      const innerText = innerRaw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      elements.push({
        tag,
        ...(idMatch ? { id: idMatch[1] } : {}),
        classes: classMatch ? classMatch[1].split(/\s+/).filter(Boolean) : [],
        ...(testIdMatch ? { testId: testIdMatch[1] } : {}),
        text: innerText.slice(0, 500),
      });
    }
  }

  // 5. Flatten visible text and scrub extra browser PII (PAN, SSN, Bearer)
  let visibleText = strippedHtml
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();

  const scrubExtra = (input: string): string => {
    let out = input;
    const afterCard = out.replace(CARD_NUMBER_RE, (candidate) => {
      const digits = candidate.replace(/\D/g, '');
      if (digits.length >= 13 && digits.length <= 16) {
        secretsOrPiiRedacted = true;
        return '[REDACTED_CARD_PAN]';
      }
      return candidate;
    });
    out = afterCard;
    const afterSsn = out.replace(SSN_RE, () => {
      secretsOrPiiRedacted = true;
      return '[REDACTED_SSN]';
    });
    out = afterSsn;
    const afterBearer = out.replace(BEARER_RE, () => {
      secretsOrPiiRedacted = true;
      return 'Bearer [REDACTED_TOKEN]';
    });
    return afterBearer;
  };

  visibleText = scrubExtra(visibleText);
  const title = scrubExtra(rawTitle);

  // 6. Run visible text and element texts through Inbound Prompt Firewall
  const promptFirewall = scanAndSanitizeUntrustedInput(visibleText, {
    source: `browser:${url}`,
    mode: 'sanitize',
  });
  if (promptFirewall.secretsRedacted) {
    secretsOrPiiRedacted = true;
  }

  const sanitizedElements = elements.map((el) => {
    const scrubbed = scrubExtra(el.text);
    const scanned = scanAndSanitizeUntrustedInput(scrubbed, {
      source: `browser-el:${el.tag}`,
      mode: 'sanitize',
    });
    return {
      ...el,
      text: scanned.sanitizedText,
    };
  });

  const parsedOrigin = normalizeOrigin(url) ?? '';
  const capturedAt = new Date().toISOString();
  const snapshotSha256 = sha256Hex(
    JSON.stringify({ url, origin: parsedOrigin, title, sanitizedText: promptFirewall.sanitizedText }),
  );

  return {
    url,
    origin: parsedOrigin,
    title,
    sanitizedText: promptFirewall.sanitizedText,
    envelopedText: promptFirewall.envelopedText,
    promptFirewall,
    secretsOrPiiRedacted,
    elements: sanitizedElements,
    snapshotSha256,
    capturedAt,
  };
}

/**
 * Compute the canonical `terms_digest` that a human operator's `DecisionReceipt`
 * must bind to before `submitForm`, `clickPaymentOrSubmit`, or `mutateDom` is permitted.
 */
export function computeBrowserMutationTermsDigest(input: BrowserMutationTermsInput): string {
  return computeRequestTermsDigest({
    title: `Browser ${input.kind}: ${input.selector}`,
    category: 'browser-mutation',
    ...(input.mandateRef ? { mandate_ref: input.mandateRef } : {}),
    terms: {
      kind: input.kind,
      url: input.url,
      selector: input.selector,
      fieldKeys: [...(input.fieldKeys ?? [])].sort(),
      ...(input.summary ? { summary: input.summary } : {}),
    },
  });
}

export class PolicyScopedBrowserSession {
  private readonly policy: Required<
    Pick<BrowserSandboxPolicy, 'agentId' | 'allowedOrigins' | 'allowLoopback' | 'maxActionsPerRun' | 'maxSnapshotBytes' | 'requireHumanReceiptForMutations'>
  > & { mandateGrantId?: string };
  private readonly transport: BrowserTransport;
  private actionsUsed = 0;
  private readonly refusals: CapabilityRefusalRecord[] = [];
  private readonly auditLog: BrowserActionAuditEntry[] = [];

  constructor(policy: BrowserSandboxPolicy, transport?: BrowserTransport) {
    this.policy = {
      agentId: policy.agentId,
      mandateGrantId: policy.mandateGrantId,
      allowedOrigins: [...policy.allowedOrigins],
      allowLoopback: policy.allowLoopback ?? false,
      maxActionsPerRun: Math.max(1, policy.maxActionsPerRun ?? 25),
      maxSnapshotBytes: Math.max(1024, policy.maxSnapshotBytes ?? 262_144),
      requireHumanReceiptForMutations: policy.requireHumanReceiptForMutations ?? true,
    };
    this.transport = transport ?? {
      async navigate(url: string) {
        const res = await fetch(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(8_000) });
        return { url, status: res.status, html: await res.text() };
      },
    };
  }

  getActionsUsed(): number {
    return this.actionsUsed;
  }

  getRefusals(): CapabilityRefusalRecord[] {
    return [...this.refusals];
  }

  getAuditLog(): BrowserActionAuditEntry[] {
    return [...this.auditLog];
  }

  private recordRefusal(
    actionId: string,
    kind: BrowserActionAuditEntry['kind'],
    url: string,
    reasonCode: CapabilityRefusalReasonCode,
    reason: string,
    selector?: string,
  ): Extract<BrowserSessionResult, { ok: false }> {
    const recordedAt = new Date().toISOString();
    const refusal: CapabilityRefusalRecord = {
      refusalId: `ref_${randomUUID().slice(0, 12)}`,
      agentId: this.policy.agentId,
      action: kind,
      resource: selector ? `${url}#${selector}` : url,
      reasonCode,
      reason,
      ...(this.policy.mandateGrantId ? { mandateGrantId: this.policy.mandateGrantId } : {}),
      recordedAt,
    };
    this.refusals.push(refusal);
    this.auditLog.push({
      actionId,
      kind,
      url,
      ...(selector ? { selector } : {}),
      allowed: false,
      reasonCode,
      recordedAt,
    });
    return { ok: false, actionId, reasonCode, error: reason, refusal };
  }

  private checkBudgetAndUrl(
    actionId: string,
    kind: BrowserActionAuditEntry['kind'],
    rawUrl: string,
    selector?: string,
  ): { ok: true; url: string; origin: string } | Extract<BrowserSessionResult, { ok: false }> {
    if (this.actionsUsed >= this.policy.maxActionsPerRun) {
      return this.recordRefusal(
        actionId,
        kind,
        rawUrl,
        'BROWSER_ACTION_BUDGET_EXCEEDED',
        `Browser session exceeded maxActionsPerRun (${this.policy.maxActionsPerRun}).`,
        selector,
      );
    }
    const check = validateBrowserUrl(rawUrl, this.policy);
    if (!check.ok) {
      return this.recordRefusal(actionId, kind, rawUrl, check.reasonCode, check.error, selector);
    }
    return check;
  }

  private verifyMutationReceipt(
    actionId: string,
    termsInput: BrowserMutationTermsInput,
    receipt?: DecisionReceipt,
  ): { ok: true; receiptDigest?: string } | Extract<BrowserSessionResult, { ok: false }> {
    if (!this.policy.requireHumanReceiptForMutations) {
      return { ok: true };
    }
    if (!receipt) {
      return this.recordRefusal(
        actionId,
        termsInput.kind,
        termsInput.url,
        'BROWSER_MUTATION_RECEIPT_REQUIRED',
        `Browser mutation (${termsInput.kind} on ${termsInput.selector}) requires a verified human DecisionReceipt.`,
        termsInput.selector,
      );
    }
    const expectedTermsDigest = computeBrowserMutationTermsDigest({
      ...termsInput,
      mandateRef: termsInput.mandateRef ?? this.policy.mandateGrantId,
    });
    if (receipt.payload.decision !== 'approved') {
      return this.recordRefusal(
        actionId,
        termsInput.kind,
        termsInput.url,
        'BROWSER_MUTATION_RECEIPT_REQUIRED',
        `DecisionReceipt decision must be "approved" (got "${receipt.payload.decision}").`,
        termsInput.selector,
      );
    }
    if (receipt.payload.agent_id !== this.policy.agentId) {
      return this.recordRefusal(
        actionId,
        termsInput.kind,
        termsInput.url,
        'BROWSER_MUTATION_RECEIPT_REQUIRED',
        `DecisionReceipt agent_id "${receipt.payload.agent_id}" does not match session agent "${this.policy.agentId}".`,
        termsInput.selector,
      );
    }
    const verification = verifyDecisionReceipt(receipt, {
      expectedTermsDigest,
    });
    if (!verification.valid) {
      return this.recordRefusal(
        actionId,
        termsInput.kind,
        termsInput.url,
        'BROWSER_MUTATION_RECEIPT_REQUIRED',
        `DecisionReceipt verification failed for ${termsInput.kind}: ${verification.reason ?? 'invalid receipt'}`,
        termsInput.selector,
      );
    }
    return { ok: true, receiptDigest: receipt.payload_digest };
  }

  async navigateAndInspect(rawUrl: string): Promise<BrowserSessionResult> {
    const actionId = `brw_${randomUUID().slice(0, 12)}`;
    const preflight = this.checkBudgetAndUrl(actionId, 'navigate', rawUrl);
    if (!preflight.ok) return preflight;

    this.actionsUsed += 1;
    const response = await this.transport.navigate(preflight.url);
    const postCheck = validateBrowserUrl(response.url || preflight.url, this.policy);
    if (!postCheck.ok) {
      return this.recordRefusal(actionId, 'navigate', response.url || preflight.url, postCheck.reasonCode, postCheck.error);
    }

    const snapshot = sanitizeBrowserDomSnapshot(postCheck.url, response.html, {
      maxSnapshotBytes: this.policy.maxSnapshotBytes,
    });
    this.auditLog.push({
      actionId,
      kind: 'navigate',
      url: postCheck.url,
      allowed: true,
      snapshotSha256: snapshot.snapshotSha256,
      recordedAt: snapshot.capturedAt,
    });
    return { ok: true, actionId, snapshot };
  }

  async captureRedactedScreenshot(options?: {
    url?: string;
    extraSecretSelectors?: string[];
  }): Promise<
    | { ok: true; actionId: string; screenshot: RedactedScreenshotResult }
    | Extract<BrowserSessionResult, { ok: false }>
  > {
    const actionId = `brw_${randomUUID().slice(0, 12)}`;
    const url = options?.url ?? this.policy.allowedOrigins[0] ?? 'about:blank';
    if (this.actionsUsed >= this.policy.maxActionsPerRun) {
      return this.recordRefusal(
        actionId,
        'screenshot',
        url,
        'BROWSER_ACTION_BUDGET_EXCEEDED',
        `Browser session exceeded maxActionsPerRun (${this.policy.maxActionsPerRun}).`,
      );
    }
    if (!this.transport.captureRedactedScreenshot) {
      return this.recordRefusal(
        actionId,
        'screenshot',
        url,
        'POLICY_DENIED',
        'Configured BrowserTransport does not support captureRedactedScreenshot().',
      );
    }
    if (options?.url) {
      const check = validateBrowserUrl(options.url, this.policy);
      if (!check.ok) {
        return this.recordRefusal(actionId, 'screenshot', options.url, check.reasonCode, check.error);
      }
      await this.transport.navigate(check.url);
    }
    this.actionsUsed += 1;
    const screenshot = await this.transport.captureRedactedScreenshot({
      extraSecretSelectors: options?.extraSecretSelectors,
    });
    this.auditLog.push({
      actionId,
      kind: 'screenshot',
      url,
      allowed: true,
      screenshotSha256: screenshot.pngSha256,
      maskedElementsCount: screenshot.maskedElementsCount,
      recordedAt: screenshot.capturedAt,
    });
    return { ok: true, actionId, screenshot };
  }

  async submitForm(params: {
    url: string;
    selector: string;
    fields: Record<string, string>;
    summary?: string;
    decisionReceipt?: DecisionReceipt;
  }): Promise<BrowserSessionResult> {
    const actionId = `brw_${randomUUID().slice(0, 12)}`;
    const preflight = this.checkBudgetAndUrl(actionId, 'submit-form', params.url, params.selector);
    if (!preflight.ok) return preflight;

    const gate = this.verifyMutationReceipt(
      actionId,
      {
        kind: 'submit-form',
        url: preflight.url,
        selector: params.selector,
        fieldKeys: Object.keys(params.fields),
        summary: params.summary,
      },
      params.decisionReceipt,
    );
    if (!gate.ok) return gate;

    this.actionsUsed += 1;
    const response = this.transport.submitForm
      ? await this.transport.submitForm({ url: preflight.url, selector: params.selector, fields: params.fields })
      : await this.transport.navigate(preflight.url);
    const snapshot = sanitizeBrowserDomSnapshot(response.url || preflight.url, response.html, {
      maxSnapshotBytes: this.policy.maxSnapshotBytes,
    });
    this.auditLog.push({
      actionId,
      kind: 'submit-form',
      url: snapshot.url,
      selector: params.selector,
      allowed: true,
      receiptDigest: gate.receiptDigest,
      snapshotSha256: snapshot.snapshotSha256,
      recordedAt: snapshot.capturedAt,
    });
    return { ok: true, actionId, snapshot, receiptDigest: gate.receiptDigest };
  }

  async clickPaymentOrSubmit(params: {
    url: string;
    selector: string;
    summary?: string;
    decisionReceipt?: DecisionReceipt;
  }): Promise<BrowserSessionResult> {
    const actionId = `brw_${randomUUID().slice(0, 12)}`;
    const preflight = this.checkBudgetAndUrl(actionId, 'click-payment-or-submit', params.url, params.selector);
    if (!preflight.ok) return preflight;

    const gate = this.verifyMutationReceipt(
      actionId,
      {
        kind: 'click-payment-or-submit',
        url: preflight.url,
        selector: params.selector,
        summary: params.summary,
      },
      params.decisionReceipt,
    );
    if (!gate.ok) return gate;

    this.actionsUsed += 1;
    const response = this.transport.click
      ? await this.transport.click({ url: preflight.url, selector: params.selector })
      : await this.transport.navigate(preflight.url);
    const snapshot = sanitizeBrowserDomSnapshot(response.url || preflight.url, response.html, {
      maxSnapshotBytes: this.policy.maxSnapshotBytes,
    });
    this.auditLog.push({
      actionId,
      kind: 'click-payment-or-submit',
      url: snapshot.url,
      selector: params.selector,
      allowed: true,
      receiptDigest: gate.receiptDigest,
      snapshotSha256: snapshot.snapshotSha256,
      recordedAt: snapshot.capturedAt,
    });
    return { ok: true, actionId, snapshot, receiptDigest: gate.receiptDigest };
  }

  async mutateDom(params: {
    url: string;
    selector: string;
    operation: string;
    value?: string;
    summary?: string;
    decisionReceipt?: DecisionReceipt;
  }): Promise<BrowserSessionResult> {
    const actionId = `brw_${randomUUID().slice(0, 12)}`;
    const preflight = this.checkBudgetAndUrl(actionId, 'mutate-dom', params.url, params.selector);
    if (!preflight.ok) return preflight;

    const gate = this.verifyMutationReceipt(
      actionId,
      {
        kind: 'mutate-dom',
        url: preflight.url,
        selector: params.selector,
        summary: params.summary ?? params.operation,
      },
      params.decisionReceipt,
    );
    if (!gate.ok) return gate;

    this.actionsUsed += 1;
    const response = this.transport.mutateDom
      ? await this.transport.mutateDom({
          url: preflight.url,
          selector: params.selector,
          operation: params.operation,
          value: params.value,
        })
      : await this.transport.navigate(preflight.url);
    const snapshot = sanitizeBrowserDomSnapshot(response.url || preflight.url, response.html, {
      maxSnapshotBytes: this.policy.maxSnapshotBytes,
    });
    this.auditLog.push({
      actionId,
      kind: 'mutate-dom',
      url: snapshot.url,
      selector: params.selector,
      allowed: true,
      receiptDigest: gate.receiptDigest,
      snapshotSha256: snapshot.snapshotSha256,
      recordedAt: snapshot.capturedAt,
    });
    return { ok: true, actionId, snapshot, receiptDigest: gate.receiptDigest };
  }
}

function matchesSelector(elements: BrowserDomElementSummary[], selector: string): boolean {
  const s = selector.trim();
  if (!s) return true;
  if (s.startsWith('#')) {
    const id = s.slice(1);
    return elements.some((el) => el.id === id);
  }
  if (s.startsWith('.')) {
    const cls = s.slice(1);
    return elements.some((el) => el.classes.includes(cls));
  }
  const testIdMatch = s.match(/^\[data-testid=["']?([^"'\]]+)["']?\]$/i);
  if (testIdMatch) {
    return elements.some((el) => el.testId === testIdMatch[1]);
  }
  return elements.some((el) => el.tag === s.toLowerCase());
}

/**
 * Compute deterministic Jaccard token drift ratio (`0` = identical, `1` = disjoint)
 * between a baseline text snapshot and the current sanitized DOM text.
 */
export function computeDomTextDriftRatio(baselineText: string, currentText: string): number {
  const tokenize = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .map((t) => t.trim())
        .filter(Boolean),
    );
  const a = tokenize(baselineText);
  const b = tokenize(currentText);
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const tok of a) {
    if (b.has(tok)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : Number((1 - intersection / union).toFixed(4));
}

/**
 * Deterministic `browser-assert` verifier emitting a standard Agent OS `VerificationVerdict`.
 */
export function runBrowserAssertVerifier(
  contract: BrowserAssertContract,
  snapshot: SanitizedBrowserSnapshot,
  options?: { screenshot?: RedactedScreenshotResult },
): VerificationVerdict {
  const started = Date.now();
  const failures: string[] = [];

  if (contract.allowedOrigin) {
    const expectedOrigin = normalizeOrigin(contract.allowedOrigin);
    if (!expectedOrigin || snapshot.origin !== expectedOrigin) {
      failures.push(`origin "${snapshot.origin}" != expected "${expectedOrigin ?? contract.allowedOrigin}"`);
    }
  }
  if (contract.expectedSelector && !matchesSelector(snapshot.elements, contract.expectedSelector)) {
    failures.push(`expected selector "${contract.expectedSelector}" not found in sanitized DOM`);
  }
  if (contract.expectedText && !snapshot.sanitizedText.includes(contract.expectedText)) {
    failures.push(`expected text "${contract.expectedText}" not present`);
  }
  if (contract.forbiddenText && snapshot.sanitizedText.includes(contract.forbiddenText)) {
    failures.push(`forbidden text "${contract.forbiddenText}" was present`);
  }
  if (contract.failOnHighRiskInjection && snapshot.promptFirewall.risk === 'high') {
    failures.push(`page triggered high-risk prompt injection (score=${snapshot.promptFirewall.score})`);
  }
  if (contract.baselineSnapshotSha256 && snapshot.snapshotSha256 !== contract.baselineSnapshotSha256) {
    failures.push(
      `snapshot SHA-256 drift detected (got ${snapshot.snapshotSha256}, expected ${contract.baselineSnapshotSha256})`,
    );
  }
  if (typeof contract.maxDomDriftRatio === 'number' && typeof contract.baselineText === 'string') {
    const drift = computeDomTextDriftRatio(contract.baselineText, snapshot.sanitizedText);
    if (drift > contract.maxDomDriftRatio) {
      failures.push(`DOM drift ratio ${drift} exceeds maxDomDriftRatio ${contract.maxDomDriftRatio}`);
    }
  }
  if (contract.baselineScreenshotSha256) {
    const actualShotSha = options?.screenshot?.pngSha256;
    if (!actualShotSha) {
      failures.push('baselineScreenshotSha256 specified but no redacted screenshot was provided');
    } else if (actualShotSha !== contract.baselineScreenshotSha256) {
      failures.push(
        `screenshot SHA-256 drift detected (got ${actualShotSha}, expected ${contract.baselineScreenshotSha256})`,
      );
    }
  }

  const passed = failures.length === 0;
  return {
    verdictId: `vrd_${randomUUID().slice(0, 12)}`,
    taskId: contract.taskId,
    verifierId: contract.id,
    kind: 'browser-assert',
    passed,
    artifactSha256: snapshot.snapshotSha256,
    summary: passed
      ? `browser-assert passed (${contract.description}) on ${snapshot.origin}`
      : `browser-assert failed: ${failures.join('; ')}`,
    executedAt: new Date().toISOString(),
    durationMs: Math.max(1, Date.now() - started),
  };
}
