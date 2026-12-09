// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * UI Assist v2 Rich Diagnostics & Sandboxed Preview-Diff Gate (`@agent-os/ui-assist-core`).
 *
 * - Captures structured DOM/WCAG/console/network diagnostics while stripping leaked tokens/cookies
 *   and defanging indirect prompt injections before transmission (`R7-05`).
 * - Enforces `suggest -> preview_diff -> applied | undone` state transitions so UI Assist never
 *   mutates host project files without an explicit diff preview step.
 */

import { redactSensitiveText, scanAndSanitizeUntrustedInput } from '@agent-os-protocol/protocol-core';

export interface UiAssistConsoleError {
  level: 'error' | 'warn';
  message: string;
  source?: string;
}

export interface UiAssistNetworkError {
  method: string;
  url: string;
  status: number;
  detail?: string;
}

export interface UiAssistA11yViolation {
  ruleId: string;
  impact: 'minor' | 'moderate' | 'serious' | 'critical';
  selector: string;
  summary: string;
}

export interface UiAssistDiagnostics {
  url?: string;
  selector?: string;
  viewport?: { width: number; height: number };
  consoleErrors?: UiAssistConsoleError[];
  networkErrors?: UiAssistNetworkError[];
  a11yViolations?: UiAssistA11yViolation[];
}

function cleanDiagText(raw: string | undefined, source: string, maxLen = 400): string {
  if (!raw) return '';
  const fw = scanAndSanitizeUntrustedInput(raw, { source, mode: 'sanitize' });
  const red = redactSensitiveText(fw.sanitizedText).text;
  return red.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function stripUrlSecrets(rawUrl: string | undefined): string {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    for (const key of [...u.searchParams.keys()]) {
      if (/(?:token|key|secret|auth|password|sig|session|cookie)/i.test(key)) {
        u.searchParams.set(key, '[REDACTED]');
      }
    }
    return redactSensitiveText(u.toString()).text;
  } catch {
    return cleanDiagText(rawUrl, 'ui-assist:url', 240);
  }
}

export function sanitizeUiAssistDiagnostics(diag: UiAssistDiagnostics): UiAssistDiagnostics {
  return {
    ...(diag.url ? { url: stripUrlSecrets(diag.url) } : {}),
    ...(diag.selector ? { selector: cleanDiagText(diag.selector, 'ui-assist:selector', 160) } : {}),
    ...(diag.viewport
      ? {
          viewport: {
            width: Math.max(0, Math.floor(diag.viewport.width)),
            height: Math.max(0, Math.floor(diag.viewport.height)),
          },
        }
      : {}),
    ...(diag.consoleErrors
      ? {
          consoleErrors: diag.consoleErrors.slice(0, 15).map((e) => ({
            level: e.level === 'warn' ? 'warn' : 'error',
            message: cleanDiagText(e.message, 'ui-assist:console', 300),
            ...(e.source ? { source: stripUrlSecrets(e.source) } : {}),
          })),
        }
      : {}),
    ...(diag.networkErrors
      ? {
          networkErrors: diag.networkErrors.slice(0, 15).map((n) => ({
            method: (n.method || 'GET').toUpperCase().slice(0, 10),
            url: stripUrlSecrets(n.url),
            status: Number(n.status) || 0,
            ...(n.detail ? { detail: cleanDiagText(n.detail, 'ui-assist:network', 200) } : {}),
          })),
        }
      : {}),
    ...(diag.a11yViolations
      ? {
          a11yViolations: diag.a11yViolations.slice(0, 20).map((a) => ({
            ruleId: cleanDiagText(a.ruleId, 'ui-assist:a11y', 64),
            impact: a.impact,
            selector: cleanDiagText(a.selector, 'ui-assist:a11y', 120),
            summary: cleanDiagText(a.summary, 'ui-assist:a11y', 220),
          })),
        }
      : {}),
  };
}

export function formatDiagnosticsForPrompt(diag: UiAssistDiagnostics): string {
  const safe = sanitizeUiAssistDiagnostics(diag);
  const lines: string[] = ['## UI Assist Diagnostics'];
  if (safe.url) lines.push(`- URL: ${safe.url}`);
  if (safe.selector) lines.push(`- Target selector: \`${safe.selector}\``);
  if (safe.viewport) lines.push(`- Viewport: ${safe.viewport.width}x${safe.viewport.height}`);
  if (safe.consoleErrors?.length) {
    lines.push('- Console errors:');
    for (const c of safe.consoleErrors) lines.push(`  - [${c.level}] ${c.message}`);
  }
  if (safe.networkErrors?.length) {
    lines.push('- Failed network requests:');
    for (const n of safe.networkErrors) lines.push(`  - ${n.method} ${n.url} -> HTTP ${n.status}`);
  }
  if (safe.a11yViolations?.length) {
    lines.push('- Accessibility violations:');
    for (const a of safe.a11yViolations) lines.push(`  - [${a.impact}] ${a.ruleId} (${a.selector}): ${a.summary}`);
  }
  return lines.join('\n');
}

export type PreviewGateState = 'suggest' | 'preview_diff' | 'applied' | 'undone';

export interface PreviewDiffRecord {
  sandboxTaskId: string;
  changedFiles: string[];
  previewedAt: string;
  undoId?: string;
}

/**
 * Enforces Suggest -> Preview Diff -> Apply / 1-Click Undo gating for UI Assist edits.
 */
export class UiAssistSandboxPreviewGate {
  private state: PreviewGateState = 'suggest';
  private record: PreviewDiffRecord | null = null;

  public getState(): PreviewGateState {
    return this.state;
  }

  public getRecord(): PreviewDiffRecord | null {
    return this.record ? { ...this.record, changedFiles: [...this.record.changedFiles] } : null;
  }

  public presentPreview(sandboxTaskId: string, changedFiles: string[]): PreviewDiffRecord {
    this.record = {
      sandboxTaskId,
      changedFiles: [...changedFiles],
      previewedAt: new Date().toISOString(),
    };
    this.state = 'preview_diff';
    return this.getRecord()!;
  }

  public approveApply(undoId: string): { ok: true; record: PreviewDiffRecord } | { ok: false; error: string } {
    if (this.state !== 'preview_diff' || !this.record) {
      return { ok: false, error: `Cannot apply in state "${this.state}" — diff preview must be inspected first.` };
    }
    this.record.undoId = undoId;
    this.state = 'applied';
    return { ok: true, record: this.getRecord()! };
  }

  public markUndone(): { ok: true; undoId: string } | { ok: false; error: string } {
    if (this.state !== 'applied' || !this.record?.undoId) {
      return { ok: false, error: 'Nothing applied to undo.' };
    }
    const undoId = this.record.undoId;
    this.state = 'undone';
    return { ok: true, undoId };
  }
}
