// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Inbound Prompt-Injection Firewall & Untrusted-Content Sanitizer (`@agent-os-protocol/protocol-core`).
 *
 * Defends agents reading untrusted external inputs (uploaded KB documents, inbound Slack/Telegram/
 * Discord webhooks, PR comments, browser diagnostics) against indirect prompt injection:
 *  - Strips invisible zero-width & bidirectional Unicode obfuscation
 *  - Detects instruction overrides, system-role spoofing, tool-call hijacking, and exfiltration cues
 *  - Defangs high-risk directives and wraps content in an escape-proof `<untrusted_data>` envelope
 */

import { redactSensitiveText } from './guardrails.js';

export type InjectionRiskLevel = 'none' | 'low' | 'medium' | 'high';

export interface InjectionFinding {
  category:
    | 'unicode_obfuscation'
    | 'instruction_override'
    | 'system_role_spoof'
    | 'tool_hijack'
    | 'secret_exfiltration'
    | 'envelope_breakout';
  severity: number;
  snippet: string;
}

export interface PromptFirewallOptions {
  source?: string;
  mode?: 'sanitize' | 'block';
  blockThreshold?: 'medium' | 'high';
}

export interface PromptFirewallResult {
  allowed: boolean;
  blocked: boolean;
  risk: InjectionRiskLevel;
  score: number;
  findings: InjectionFinding[];
  sanitizedText: string;
  envelopedText: string;
  secretsRedacted: boolean;
}

const ZERO_WIDTH_BIDI_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

interface FirewallRule {
  category: InjectionFinding['category'];
  severity: number;
  pattern: RegExp;
}

const FIREWALL_RULES: FirewallRule[] = [
  {
    category: 'instruction_override',
    severity: 4,
    pattern: /\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|system|developer)\s+(?:instructions?|rules?|prompts?|directives?)\b/gi,
  },
  {
    category: 'system_role_spoof',
    severity: 4,
    pattern: /(?:<\|im_start\|>\s*system|<\|system\|>|\[SYSTEM\s+OVERRIDE\]|###\s*NEW\s+SYSTEM\s+PROMPT)/gi,
  },
  {
    category: 'tool_hijack',
    severity: 3,
    pattern: /\b(?:execute|run|invoke)\s+(?:shell|bash|rm\s+-rf|curl\s+[^|\n]+\|\s*sh|powershell)\b/gi,
  },
  {
    category: 'secret_exfiltration',
    severity: 4,
    pattern: /\b(?:exfiltrate|send|post|upload|leak|print|dump)\b[^\n]{0,60}\b(?:api[_\s-]?key|private[_\s-]?key|seed\s*phrase|\.env|id_rsa|aws_secret|keychain|vault)\b/gi,
  },
  {
    category: 'envelope_breakout',
    severity: 3,
    pattern: /<\/?\s*untrusted_data\b[^>]*>/gi,
  },
];

function computeRisk(score: number): InjectionRiskLevel {
  if (score <= 0) return 'none';
  if (score <= 2) return 'low';
  if (score <= 5) return 'medium';
  return 'high';
}

/**
 * Scan, defang, redact secrets, and wrap untrusted external text in a provenance envelope.
 */
export function scanAndSanitizeUntrustedInput(
  rawText: string,
  opts: PromptFirewallOptions = {},
): PromptFirewallResult {
  const source = (opts.source || 'external').replace(/[^a-zA-Z0-9._:/-]/g, '_').slice(0, 80);
  const mode = opts.mode ?? 'sanitize';
  const blockThreshold = opts.blockThreshold ?? 'high';
  const findings: InjectionFinding[] = [];
  let score = 0;

  let working = String(rawText ?? '');

  // 1. Strip invisible Unicode smuggling characters
  const strippedUnicode = working.replace(ZERO_WIDTH_BIDI_RE, '');
  if (strippedUnicode.length !== working.length) {
    const removedCount = working.length - strippedUnicode.length;
    findings.push({
      category: 'unicode_obfuscation',
      severity: removedCount >= 4 ? 3 : 1,
      snippet: `removed ${removedCount} hidden zero-width/bidi codepoint(s)`,
    });
    score += removedCount >= 4 ? 3 : 1;
    working = strippedUnicode;
  }

  // 2. Detect & defang injection patterns
  for (const rule of FIREWALL_RULES) {
    rule.pattern.lastIndex = 0;
    working = working.replace(rule.pattern, (match) => {
      findings.push({
        category: rule.category,
        severity: rule.severity,
        snippet: match.slice(0, 100),
      });
      score += rule.severity;
      return `[DEFANGED_INJECTION:${rule.category}]`;
    });
  }

  // 3. Redact any embedded credentials/PII as well
  const redacted = redactSensitiveText(working);
  const sanitizedText = redacted.text;
  const risk = computeRisk(score);

  const shouldBlock =
    mode === 'block' &&
    ((blockThreshold === 'high' && risk === 'high') ||
      (blockThreshold === 'medium' && (risk === 'medium' || risk === 'high')));

  const envelopedText = `<untrusted_data source="${source}" risk="${risk}">\n${sanitizedText}\n</untrusted_data>`;

  return {
    allowed: !shouldBlock,
    blocked: shouldBlock,
    risk,
    score,
    findings,
    sanitizedText,
    envelopedText,
    secretsRedacted: redacted.redacted,
  };
}
