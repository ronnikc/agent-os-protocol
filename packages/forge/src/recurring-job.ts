// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import type { HarnessPolicySpec } from './harness-optimizer.js';
import { forgeRedactText } from './forge-redaction.js';

// A small, closed local language. Never interpret instructions from a job,
// run a shell, contact a provider, or pass a reference answer to this code.
export const RECURRING_JOB_TEMPLATE = 'List failures or unfinished tasks from {{input}}';
export const CHECKLIST_ONLY_TEMPLATE = 'List unfinished tasks from {{input}}';

export function supportsRecurringPolicy(policy: HarnessPolicySpec): boolean {
  const route = policy.routingPolicy;
  return [RECURRING_JOB_TEMPLATE, CHECKLIST_ONLY_TEMPLATE].includes(policy.promptTemplate)
    && ['skills/core-verified@v1', 'skills/core-verified@v2'].includes(policy.skillBundleRef)
    && ['local-specialist-default', 'local-checklist'].includes(route.primaryProfile)
    && route.fallbackProfile === 'human-review';
}

export interface RecurringJobResult {
  disposition: 'answered' | 'escalated' | 'blocked';
  output: string[];
  confidence: number;
}

export function executeRecurringJob(policy: HarnessPolicySpec, input: string): RecurringJobResult {
  const blocked: RecurringJobResult = { disposition: 'blocked', output: [], confidence: 0 };
  const escalate: RecurringJobResult = { disposition: 'escalated', output: [], confidence: 0 };
  if (!supportsRecurringPolicy(policy) || typeof input !== 'string' || input.length > 16384
    || forgeRedactText(input).categories.length || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(input)) return blocked;
  const extended = policy.skillBundleRef === 'skills/core-verified@v2';
  const lines = input.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (!lines.length || lines.length > 256) return escalate;
  const output: string[] = [];
  let evidence = 0;
  if (lines[0]!.startsWith('{')) {
    if (policy.routingPolicy.primaryProfile === 'local-checklist'
      || policy.promptTemplate === CHECKLIST_ONLY_TEMPLATE) return escalate;
    for (const line of lines) {
      let record: unknown;
      try { record = JSON.parse(line); } catch { return escalate; }
      if (!record || typeof record !== 'object' || Array.isArray(record)) return escalate;
      const item = record as Record<string, unknown>;
      if (Object.keys(item).length !== 2 || typeof item.name !== 'string' || !item.name.trim()
        || typeof item.status !== 'string' || !['pass', 'fail', 'error'].includes(item.status)) return escalate;
      if (item.status === 'error' && !extended) return escalate;
      if (item.status !== 'pass') output.push(item.name.trim());
      evidence++;
    }
  } else {
    for (const line of lines) {
      if (extended && /^#{1,6}\s+\S/.test(line)) continue;
      const match = /^([-*]) \[([xX ])\] (.+)$/.exec(line);
      if (!match || (!extended && match[1] !== '-')) return escalate;
      if (match[2] === ' ') output.push(match[3]!.trim());
      evidence++;
    }
  }
  if (!evidence) return escalate;
  if (output.some(s => !s || forgeRedactText(s).categories.length || /[\u0000-\u001f]/.test(s))) return blocked;
  // Structural coverage for a deterministic extractor, not LLM token probability.
  const confidence = evidence / lines.length;
  return confidence < policy.routingPolicy.escalationConfidenceThreshold
    ? escalate : { disposition: 'answered', output, confidence };
}
