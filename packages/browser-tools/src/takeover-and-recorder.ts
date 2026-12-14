// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live "Watch & Take Over" Browser Viewport & "Teach a Skill" Recorder (Phase 31 / AO-31A).
 *
 * Complements `CdpBrowserTransport` & `BrowserSandbox`:
 *  - Lets operators watch live redacted CDP viewport snapshots in the Panel
 *  - Provides 1-click Human Take Over (`BROWSER_HUMAN_TAKEOVER_ACTIVE` pauses autonomous agent tools)
 *    and Hand Back (restoring agent execution strictly under `BROWSER_MUTATION_RECEIPT_REQUIRED`)
 *  - Records demonstrated browser workflows with automatic password/secret/token scrubbing
 *    and compiles them into Test-Before-Admit Skill Studio `SKILL.md` v1.1.0 candidates
 */

import { createHash } from 'node:crypto';

export const BROWSER_HUMAN_TAKEOVER_ACTIVE_CODE = 'BROWSER_HUMAN_TAKEOVER_ACTIVE' as const;
export const BROWSER_TAKEOVER_ORIGIN_BLOCKED_CODE = 'BROWSER_TAKEOVER_ORIGIN_BLOCKED' as const;
export const BROWSER_TAKEOVER_RECEIPT_REQUIRED_CODE = 'BROWSER_MUTATION_RECEIPT_REQUIRED' as const;
export const RECORDER_SKILL_SAFETY_LINT_FAILED_CODE = 'SKILL_SAFETY_LINT_FAILED' as const;

export type BrowserTakeoverMode = 'watching' | 'human_takeover' | 'closed';

export interface BrowserViewportFrame {
  frameSeq: number;
  url: string;
  title: string;
  capturedAt: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  imageBase64: string;
  maskedPasswordFields: true;
  mode: BrowserTakeoverMode;
}

export interface BrowserTakeoverEvent {
  seq: number;
  type: 'session_started' | 'frame_updated' | 'takeover_started' | 'handback_completed' | 'step_recorded' | 'session_closed';
  sessionId: string;
  timestamp: string;
  detail?: Record<string, unknown>;
}

export interface RecordedBrowserStep {
  stepIndex: number;
  actor: 'human' | 'agent';
  action: 'navigate' | 'click' | 'type' | 'select' | 'assert';
  url: string;
  selector?: string;
  value?: string;
  secretRedacted: boolean;
  recordedAt: string;
}

export interface CompiledBrowserSkillCandidate {
  slug: string;
  title: string;
  version: '1.1.0';
  stepCount: number;
  redactedStepsCount: number;
  markdown: string;
  skillSha256: string;
  safetyLintPassed: true;
}

const SENSITIVE_SELECTOR_RE = /(?:password|passwd|pwd|secret|token|api[_-]?key|cvv|cvc|ssn|otp|mfa|pin)/i;
const SENSITIVE_VALUE_RE =
  /(?:-----BEGIN [A-Z0-9 ]+ PRIVATE KEY-----|sk-[A-Za-z0-9_-]{18,}|sk-ant-[A-Za-z0-9_-]{16,}|(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})/i;
const UNSAFE_SKILL_CONTENT_RE = /(?:javascript:|<script\b|\beval\s*\(|curl\s+[^\n]*\|\s*(?:sh|bash))/i;

function isOriginAllowed(rawUrl: string, allowedOrigins: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  const host = parsed.hostname.toLowerCase();
  if (host === '169.254.169.254' || host === 'metadata.google.internal') return false;
  if (allowedOrigins.length === 0) return parsed.protocol === 'https:';
  return allowedOrigins.some((o) => {
    try {
      return new URL(o).origin.toLowerCase() === parsed.origin.toLowerCase();
    } catch {
      return false;
    }
  });
}

function sanitizeRecordedValue(
  action: RecordedBrowserStep['action'],
  selector: string | undefined,
  rawValue: string | undefined,
): { value?: string; secretRedacted: boolean } {
  if (rawValue === undefined) return { value: undefined, secretRedacted: false };
  if (action === 'type' && selector && SENSITIVE_SELECTOR_RE.test(selector)) {
    return { value: '[REDACTED_INPUT]', secretRedacted: true };
  }
  if (SENSITIVE_VALUE_RE.test(rawValue)) {
    return { value: '[REDACTED_SECRET]', secretRedacted: true };
  }
  return { value: rawValue, secretRedacted: false };
}

function slugifySkillName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'recorded-browser-skill'
  );
}

export class BrowserTakeoverSession {
  readonly sessionId: string;
  readonly allowedOrigins: string[];
  private mode: BrowserTakeoverMode = 'watching';
  private activeOperatorId: string | null = null;
  private lastFrame: BrowserViewportFrame | null = null;
  private frameSeq = 0;
  private eventSeq = 0;
  private readonly steps: RecordedBrowserStep[] = [];
  private readonly listeners = new Set<(ev: BrowserTakeoverEvent) => void>();

  constructor(options: { sessionId: string; allowedOrigins: string[] }) {
    this.sessionId = options.sessionId;
    this.allowedOrigins = [...options.allowedOrigins];
    this.emit('session_started', { allowedOrigins: this.allowedOrigins });
  }

  onEvent(listener: (ev: BrowserTakeoverEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(type: BrowserTakeoverEvent['type'], detail?: Record<string, unknown>): void {
    const ev: BrowserTakeoverEvent = {
      seq: ++this.eventSeq,
      type,
      sessionId: this.sessionId,
      timestamp: new Date().toISOString(),
      ...(detail ? { detail } : {}),
    };
    for (const listener of this.listeners) {
      try {
        listener(ev);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  getMode(): BrowserTakeoverMode {
    return this.mode;
  }

  getActiveOperatorId(): string | null {
    return this.activeOperatorId;
  }

  getLastFrame(): BrowserViewportFrame | null {
    return this.lastFrame;
  }

  getRecordedSteps(): RecordedBrowserStep[] {
    return this.steps.map((s) => ({ ...s }));
  }

  pushViewportFrame(input: {
    url: string;
    title: string;
    imageBase64: string;
    mimeType?: 'image/png' | 'image/jpeg' | 'image/webp';
  }): { ok: true; frame: BrowserViewportFrame } | { ok: false; code: string; reason: string } {
    if (this.mode === 'closed') {
      return { ok: false, code: 'BROWSER_SESSION_CLOSED', reason: 'Browser session is closed.' };
    }
    if (!isOriginAllowed(input.url, this.allowedOrigins)) {
      return {
        ok: false,
        code: BROWSER_TAKEOVER_ORIGIN_BLOCKED_CODE,
        reason: `Origin "${input.url}" is outside session allowedOrigins.`,
      };
    }
    const frame: BrowserViewportFrame = {
      frameSeq: ++this.frameSeq,
      url: input.url,
      title: String(input.title || '').slice(0, 140),
      capturedAt: new Date().toISOString(),
      mimeType: input.mimeType ?? 'image/png',
      imageBase64: input.imageBase64,
      maskedPasswordFields: true,
      mode: this.mode,
    };
    this.lastFrame = frame;
    this.emit('frame_updated', { frameSeq: frame.frameSeq, url: frame.url, mode: frame.mode });
    return { ok: true, frame };
  }

  /**
   * Immediately pauses autonomous agent actions so a human operator can sign in,
   * complete 2FA/CAPTCHA, or demonstrate a task directly in the live browser viewport.
   */
  requestHumanTakeover(operatorId: string, reason = 'Operator takeover'): { ok: true; mode: 'human_takeover' } {
    this.mode = 'human_takeover';
    this.activeOperatorId = operatorId.trim() || 'operator';
    this.emit('takeover_started', { operatorId: this.activeOperatorId, reason });
    return { ok: true, mode: 'human_takeover' };
  }

  /**
   * Hands viewport control back to the governed agent (mutations still require signed receipts).
   */
  handBackToAgent(operatorId: string, note = 'Resumed governed agent execution'): { ok: true; mode: 'watching' } {
    this.mode = 'watching';
    this.activeOperatorId = null;
    this.emit('handback_completed', { operatorId: operatorId.trim() || 'operator', note });
    return { ok: true, mode: 'watching' };
  }

  /**
   * Gate invoked before every autonomous agent browser tool action.
   * Fails closed while human takeover is active OR when a mutating action lacks a verified receipt digest.
   */
  assertAgentActionAllowed(params: {
    url: string;
    mutating: boolean;
    verifiedReceiptDigest?: string;
  }): { allowed: true } | { allowed: false; code: string; reason: string } {
    if (this.mode === 'closed') {
      return { allowed: false, code: 'BROWSER_SESSION_CLOSED', reason: 'Session is closed.' };
    }
    if (this.mode === 'human_takeover') {
      return {
        allowed: false,
        code: BROWSER_HUMAN_TAKEOVER_ACTIVE_CODE,
        reason: `Autonomous browser actions are paused while "${this.activeOperatorId}" holds live takeover control.`,
      };
    }
    if (!isOriginAllowed(params.url, this.allowedOrigins)) {
      return {
        allowed: false,
        code: BROWSER_TAKEOVER_ORIGIN_BLOCKED_CODE,
        reason: `Blocked browser action on disallowed origin "${params.url}".`,
      };
    }
    if (params.mutating && !params.verifiedReceiptDigest?.trim()) {
      return {
        allowed: false,
        code: BROWSER_TAKEOVER_RECEIPT_REQUIRED_CODE,
        reason: 'Mutating browser actions require a verified human DecisionReceipt digest.',
      };
    }
    return { allowed: true };
  }

  recordStep(input: {
    actor: 'human' | 'agent';
    action: RecordedBrowserStep['action'];
    url: string;
    selector?: string;
    value?: string;
  }): { ok: true; step: RecordedBrowserStep } | { ok: false; code: string; reason: string } {
    if (!isOriginAllowed(input.url, this.allowedOrigins)) {
      return {
        ok: false,
        code: BROWSER_TAKEOVER_ORIGIN_BLOCKED_CODE,
        reason: `Cannot record step on disallowed origin "${input.url}".`,
      };
    }
    const { value, secretRedacted } = sanitizeRecordedValue(input.action, input.selector, input.value);
    const step: RecordedBrowserStep = {
      stepIndex: this.steps.length + 1,
      actor: input.actor,
      action: input.action,
      url: input.url,
      ...(input.selector ? { selector: input.selector } : {}),
      ...(value !== undefined ? { value } : {}),
      secretRedacted,
      recordedAt: new Date().toISOString(),
    };
    this.steps.push(step);
    this.emit('step_recorded', {
      stepIndex: step.stepIndex,
      action: step.action,
      secretRedacted: step.secretRedacted,
    });
    return { ok: true, step };
  }

  /**
   * Compiles the recorded workflow into a Skill Studio `SKILL.md` v1.1.0 candidate
   * with mandatory fail-closed safety linting (`SKILL_SAFETY_LINT_FAILED`).
   */
  compileRecordedSkill(input: {
    title: string;
    whenToUse: string;
    agents?: string[];
  }): { ok: true; candidate: CompiledBrowserSkillCandidate } | { ok: false; code: string; reason: string } {
    if (this.steps.length === 0) {
      return {
        ok: false,
        code: RECORDER_SKILL_SAFETY_LINT_FAILED_CODE,
        reason: 'Cannot compile browser skill from 0 recorded steps.',
      };
    }

    const slug = slugifySkillName(input.title);
    const agents = (input.agents && input.agents.length > 0 ? input.agents : ['browser-automation', 'qa']).join(', ');
    const stepLines = this.steps.map((s) => {
      const sel = s.selector ? ` selector=\`${s.selector}\`` : '';
      const val = s.value !== undefined ? ` value=\`${s.value}\`` : '';
      const red = s.secretRedacted ? ' *(sensitive input redacted — prompt operator or inject from local env at runtime)*' : '';
      return `${s.stepIndex}. **${s.action.toUpperCase()}** \`${s.url}\`${sel}${val}${red}`;
    });

    const markdown = [
      `Title: ${input.title.trim()}`,
      `Keywords: browser-workflow, ${slug}, teach-a-skill, cdp-takeover`,
      `Agents: ${agents}`,
      `When to use: ${input.whenToUse.trim()}`,
      `Version: 1.1.0`,
      `Last updated: ${new Date().toISOString().slice(0, 10)}`,
      '',
      `# ${input.title.trim()}`,
      '',
      '## Recorded Workflow Steps',
      '',
      ...stepLines,
      '',
      '## Governance & Safety',
      '',
      '- Mutating clicks/submissions require a verified `DecisionReceipt` (`BROWSER_MUTATION_RECEIPT_REQUIRED`).',
      '- Any login or credential step must pause via `requestHumanTakeover()` — never store plaintext secrets in skills.',
      '',
    ].join('\n');

    if (UNSAFE_SKILL_CONTENT_RE.test(markdown) || SENSITIVE_VALUE_RE.test(markdown)) {
      return {
        ok: false,
        code: RECORDER_SKILL_SAFETY_LINT_FAILED_CODE,
        reason: 'Compiled browser skill failed Test-Before-Admit safety lint (unsafe script or secret pattern detected).',
      };
    }

    const skillSha256 = createHash('sha256').update(markdown, 'utf8').digest('hex');
    return {
      ok: true,
      candidate: {
        slug,
        title: input.title.trim(),
        version: '1.1.0',
        stepCount: this.steps.length,
        redactedStepsCount: this.steps.filter((s) => s.secretRedacted).length,
        markdown,
        skillSha256,
        safetyLintPassed: true,
      },
    };
  }

  close(): void {
    this.mode = 'closed';
    this.activeOperatorId = null;
    this.emit('session_closed');
  }
}

export const BROWSER_DOUBLE_SUBMIT_BLOCKED_CODE = 'BROWSER_DOUBLE_SUBMIT_BLOCKED' as const;
export const BROWSER_LOCALHOST_REMOTE_UNREACHABLE_CODE = 'BROWSER_LOCALHOST_REMOTE_UNREACHABLE' as const;

export interface BrowserSubmitRecord {
  submitKey: string;
  url: string;
  selector: string;
  state: 'in_flight' | 'timed_out_unknown' | 'confirmed_succeeded' | 'confirmed_not_submitted';
  attempts: number;
  lastAttemptAt: string;
}

/**
 * Prevents clicking submit twice after a browser timeout (Phase 32 / AO-32E).
 * Once a form submit times out in an unknown state, retries fail closed until the
 * caller inspects the page/server and calls `confirmNotSubmitted()` or `confirmSucceeded()`.
 */
export class BrowserSubmitGuard {
  private readonly submits = new Map<string, BrowserSubmitRecord>();

  static buildSubmitKey(url: string, selector: string, formFingerprint = ''): string {
    return createHash('sha256')
      .update(`${url.trim()}|${selector.trim()}|${formFingerprint}`)
      .digest('hex')
      .slice(0, 24);
  }

  beginSubmit(input: {
    url: string;
    selector: string;
    formFingerprint?: string;
  }):
    | { allowed: true; submitKey: string; record: BrowserSubmitRecord }
    | { allowed: false; code: typeof BROWSER_DOUBLE_SUBMIT_BLOCKED_CODE; submitKey: string; reason: string; record: BrowserSubmitRecord } {
    const submitKey = BrowserSubmitGuard.buildSubmitKey(input.url, input.selector, input.formFingerprint);
    const existing = this.submits.get(submitKey);
    if (existing) {
      if (existing.state === 'in_flight') {
        return {
          allowed: false,
          code: BROWSER_DOUBLE_SUBMIT_BLOCKED_CODE,
          submitKey,
          reason: `Submit "${input.selector}" on "${input.url}" is already in flight.`,
          record: { ...existing },
        };
      }
      if (existing.state === 'timed_out_unknown') {
        return {
          allowed: false,
          code: BROWSER_DOUBLE_SUBMIT_BLOCKED_CODE,
          submitKey,
          reason: `Submit "${input.selector}" timed out with unknown outcome; inspect page/server state and call confirmNotSubmitted() before clicking submit again.`,
          record: { ...existing },
        };
      }
      if (existing.state === 'confirmed_succeeded') {
        return {
          allowed: false,
          code: BROWSER_DOUBLE_SUBMIT_BLOCKED_CODE,
          submitKey,
          reason: `Submit "${input.selector}" already succeeded; duplicate submission blocked.`,
          record: { ...existing },
        };
      }
    }

    const record: BrowserSubmitRecord = {
      submitKey,
      url: input.url,
      selector: input.selector,
      state: 'in_flight',
      attempts: (existing?.attempts ?? 0) + 1,
      lastAttemptAt: new Date().toISOString(),
    };
    this.submits.set(submitKey, record);
    return { allowed: true, submitKey, record: { ...record } };
  }

  markTimedOut(submitKey: string): void {
    const rec = this.submits.get(submitKey);
    if (rec) rec.state = 'timed_out_unknown';
  }

  confirmSucceeded(submitKey: string): void {
    const rec = this.submits.get(submitKey);
    if (rec) rec.state = 'confirmed_succeeded';
  }

  confirmNotSubmitted(submitKey: string): void {
    const rec = this.submits.get(submitKey);
    if (rec) rec.state = 'confirmed_not_submitted';
  }

  getRecord(submitKey: string): BrowserSubmitRecord | undefined {
    const rec = this.submits.get(submitKey);
    return rec ? { ...rec } : undefined;
  }
}

/**
 * Ensures loopback URLs (`localhost`, `127.0.0.1`, `[::1]`) are routed to a browser
 * executing on the same host/network namespace that can actually reach them.
 */
export function selectReachableBrowserRuntime(
  rawUrl: string,
  availableBrowsers: { localAvailable: boolean; remoteAvailable: boolean },
):
  | { ok: true; target: 'local' | 'remote'; isLoopback: boolean }
  | { ok: false; code: typeof BROWSER_LOCALHOST_REMOTE_UNREACHABLE_CODE | 'NO_BROWSER_AVAILABLE'; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, code: 'NO_BROWSER_AVAILABLE', reason: `Invalid URL "${rawUrl}".` };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host.endsWith('.localhost');
  if (isLoopback) {
    if (availableBrowsers.localAvailable) {
      return { ok: true, target: 'local', isLoopback: true };
    }
    return {
      ok: false,
      code: BROWSER_LOCALHOST_REMOTE_UNREACHABLE_CODE,
      reason: `Loopback URL "${rawUrl}" requires a local browser; a remote browser cannot reach the user's localhost.`,
    };
  }
  if (availableBrowsers.localAvailable) return { ok: true, target: 'local', isLoopback: false };
  if (availableBrowsers.remoteAvailable) return { ok: true, target: 'remote', isLoopback: false };
  return { ok: false, code: 'NO_BROWSER_AVAILABLE', reason: 'No local or remote browser runtime is available.' };
}
