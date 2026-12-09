// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Custom Cron & Event-Driven Automation Engine (`@agent-os/lobby-server`).
 *
 * Replaces fixed 3-task daily UTC schedules with user-defined 5-field cron rules and
 * typed event triggers (`loop_paused`, `sandbox_undo`, `pr_opened`, `budget_alert`,
 * `task_failed`) with cooldown protection, budget caps, and execution audit history.
 */

import { randomBytes } from 'node:crypto';
import { redactSensitiveText } from '@agent-os-protocol/protocol-core';

export type AutomationEventType =
  | 'loop_paused'
  | 'sandbox_undo'
  | 'pr_opened'
  | 'budget_alert'
  | 'task_failed';

export type AutomationTrigger =
  | { kind: 'cron'; expression: string }
  | { kind: 'event'; eventType: AutomationEventType };

export interface AutomationRule {
  id: string;
  name: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  targetAgent: string;
  promptTemplate: string;
  cooldownMs: number;
  maxBudgetUsd: number;
  notifyChannels: string[];
  lastTriggeredAt?: number;
  createdAt: string;
}

export interface AutomationExecutionRecord {
  execId: string;
  ruleId: string;
  ruleName: string;
  triggerKind: 'cron' | 'event';
  eventType?: AutomationEventType;
  targetAgent: string;
  renderedPrompt: string;
  status: 'dispatched' | 'skipped_cooldown' | 'skipped_disabled';
  at: string;
}

function matchCronField(field: string, value: number, min: number, max: number): boolean {
  const trimmed = field.trim();
  if (trimmed === '*') return true;
  for (const part of trimmed.split(',')) {
    const stepMatch = part.match(/^(.+)\/(\d+)$/);
    const step = stepMatch ? Number(stepMatch[2]) : 1;
    const base = stepMatch ? stepMatch[1] : part;
    if (!Number.isInteger(step) || step <= 0) return false;

    if (base === '*') {
      if ((value - min) % step === 0) return true;
      continue;
    }
    const rangeMatch = base.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start < min || end > max || start > end) return false;
      if (value >= start && value <= end && (value - start) % step === 0) return true;
      continue;
    }
    const exact = Number(base);
    if (Number.isInteger(exact) && exact >= min && exact <= max && value === exact) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluate a standard 5-field UTC cron expression (`min hour dom month dow`) against `date`.
 */
export function matchesCronExpression(expression: string, date: Date): boolean {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [minF, hourF, domF, monthF, dowF] = parts;
  return (
    matchCronField(minF, date.getUTCMinutes(), 0, 59) &&
    matchCronField(hourF, date.getUTCHours(), 0, 23) &&
    matchCronField(domF, date.getUTCDate(), 1, 31) &&
    matchCronField(monthF, date.getUTCMonth() + 1, 1, 12) &&
    matchCronField(dowF, date.getUTCDay(), 0, 6)
  );
}

function renderTemplate(template: string, payload: Record<string, unknown>): string {
  const interpolated = template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_, key: string) => {
    const val = payload[key];
    return val === undefined || val === null ? '' : String(val);
  });
  return redactSensitiveText(interpolated).text;
}

export class AutomationRuleEngine {
  private readonly rules = new Map<string, AutomationRule>();
  private readonly history: AutomationExecutionRecord[] = [];

  public addRule(input: {
    id?: string;
    name: string;
    enabled?: boolean;
    trigger: AutomationTrigger;
    targetAgent: string;
    promptTemplate: string;
    cooldownMs?: number;
    maxBudgetUsd?: number;
    notifyChannels?: string[];
  }): AutomationRule {
    if (input.trigger.kind === 'cron' && input.trigger.expression.trim().split(/\s+/).length !== 5) {
      throw new Error(`Invalid 5-field cron expression: "${input.trigger.expression}"`);
    }
    const id = (input.id || `auto_${randomBytes(5).toString('hex')}`).trim();
    const rule: AutomationRule = {
      id,
      name: redactSensitiveText(input.name).text.trim(),
      enabled: input.enabled !== false,
      trigger: input.trigger,
      targetAgent: input.targetAgent.trim(),
      promptTemplate: redactSensitiveText(input.promptTemplate).text.trim(),
      cooldownMs: Math.max(0, input.cooldownMs ?? 60_000),
      maxBudgetUsd: Math.max(0, input.maxBudgetUsd ?? 1.0),
      notifyChannels: input.notifyChannels ?? [],
      createdAt: new Date().toISOString(),
    };
    this.rules.set(id, rule);
    return structuredClone(rule);
  }

  public listRules(): AutomationRule[] {
    return [...this.rules.values()].map((r) => structuredClone(r));
  }

  public removeRule(id: string): boolean {
    return this.rules.delete(id);
  }

  public setEnabled(id: string, enabled: boolean): AutomationRule | null {
    const r = this.rules.get(id);
    if (!r) return null;
    r.enabled = enabled;
    return structuredClone(r);
  }

  private fireRule(
    rule: AutomationRule,
    payload: Record<string, unknown>,
    nowMs: number,
  ): AutomationExecutionRecord {
    const at = new Date(nowMs).toISOString();
    if (!rule.enabled) {
      const rec: AutomationExecutionRecord = {
        execId: `exec_${randomBytes(5).toString('hex')}`,
        ruleId: rule.id,
        ruleName: rule.name,
        triggerKind: rule.trigger.kind,
        eventType: rule.trigger.kind === 'event' ? rule.trigger.eventType : undefined,
        targetAgent: rule.targetAgent,
        renderedPrompt: '',
        status: 'skipped_disabled',
        at,
      };
      this.history.unshift(rec);
      return rec;
    }

    if (rule.lastTriggeredAt != null && nowMs - rule.lastTriggeredAt < rule.cooldownMs) {
      const rec: AutomationExecutionRecord = {
        execId: `exec_${randomBytes(5).toString('hex')}`,
        ruleId: rule.id,
        ruleName: rule.name,
        triggerKind: rule.trigger.kind,
        eventType: rule.trigger.kind === 'event' ? rule.trigger.eventType : undefined,
        targetAgent: rule.targetAgent,
        renderedPrompt: '',
        status: 'skipped_cooldown',
        at,
      };
      this.history.unshift(rec);
      return rec;
    }

    rule.lastTriggeredAt = nowMs;
    const rec: AutomationExecutionRecord = {
      execId: `exec_${randomBytes(5).toString('hex')}`,
      ruleId: rule.id,
      ruleName: rule.name,
      triggerKind: rule.trigger.kind,
      eventType: rule.trigger.kind === 'event' ? rule.trigger.eventType : undefined,
      targetAgent: rule.targetAgent,
      renderedPrompt: renderTemplate(rule.promptTemplate, payload),
      status: 'dispatched',
      at,
    };
    this.history.unshift(rec);
    if (this.history.length > 500) this.history.length = 500;
    return rec;
  }

  public evaluateCronTick(now = new Date()): AutomationExecutionRecord[] {
    const fired: AutomationExecutionRecord[] = [];
    for (const rule of this.rules.values()) {
      if (rule.trigger.kind !== 'cron') continue;
      if (!matchesCronExpression(rule.trigger.expression, now)) continue;
      fired.push(this.fireRule(rule, { timeUtc: now.toISOString() }, now.getTime()));
    }
    return fired;
  }

  public handleEvent(
    eventType: AutomationEventType,
    payload: Record<string, unknown> = {},
    nowMs = Date.now(),
  ): AutomationExecutionRecord[] {
    const fired: AutomationExecutionRecord[] = [];
    for (const rule of this.rules.values()) {
      if (rule.trigger.kind !== 'event' || rule.trigger.eventType !== eventType) continue;
      fired.push(this.fireRule(rule, payload, nowMs));
    }
    return fired;
  }

  public listHistory(limit = 50): AutomationExecutionRecord[] {
    return this.history.slice(0, Math.max(1, Math.min(limit, 500))).map((h) => structuredClone(h));
  }
}
