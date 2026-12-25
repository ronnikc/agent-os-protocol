// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Per-Turn Resource Meter (`@agent-os/adapters`).
 *
 * Gives the model and operators live visibility into context window utilization,
 * prompt-cache hit share, turn budget, FinOps spend vs. cap (or `$0.00 local`),
 * and elapsed wall-clock time on every tool turn.
 */

export const LOCAL_OFFLINE_PROVIDER_IDS = new Set([
  'unsloth-local',
  'ollama-local',
  'lmstudio-local',
]);

export interface ResourceMeterOptions {
  providerId: string;
  model: string;
  contextWindowTokens?: number;
  maxToolTurns?: number;
  spendCapUsd?: number;
  inputCostPer1MTokens?: number;
  outputCostPer1MTokens?: number;
  nowFn?: () => number;
}

export interface TurnUsageInput {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
}

export interface ResourceMeterSnapshot {
  providerId: string;
  model: string;
  isLocal: boolean;
  turn: number;
  maxToolTurns: number;
  contextTokens: number;
  contextWindowTokens: number;
  contextPercent: number;
  cachedInputTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  cachedPercent: number;
  spendUsd: number;
  spendCapUsd?: number;
  elapsedSeconds: number;
}

function defaultContextWindow(providerId: string, model: string): number {
  const m = model.toLowerCase();
  if (m.includes('gemini-4')) {
    return 1_048_576;
  }
  if (providerId === 'gemini-compatible' || m.includes('gemini-2.5') || m.includes('gemini-1.5')) {
    return 1_000_000;
  }
  if (providerId === 'anthropic-compatible' || m.includes('claude-')) {
    return 200_000;
  }
  if (providerId === 'xai-compatible' || m.startsWith('grok-4')) {
    return 256_000;
  }
  if (providerId === 'meta-muse-compatible' || m.startsWith('muse-')) {
    return m.includes('ember') ? 128_000 : 256_000;
  }
  return 128_000;
}

function defaultPricingPer1M(providerId: string, model = ''): { input: number; output: number } {
  if (LOCAL_OFFLINE_PROVIDER_IDS.has(providerId)) {
    return { input: 0, output: 0 };
  }
  const m = model.toLowerCase();
  if (providerId === 'gemini-compatible' || m.includes('gemini-')) {
    if (m.includes('gemini-4') && m.includes('carbon')) return { input: 4.0, output: 20.0 };
    if (m.includes('gemini-4') && m.includes('neon')) return { input: 3.0, output: 15.0 };
    if (m.includes('gemini-4') && m.includes('hydrogen')) return { input: 0.5, output: 3.0 };
    if (m.includes('-pro')) return { input: 1.25, output: 10.0 };
    return { input: 0.3, output: 2.5 };
  }
  if (providerId === 'anthropic-compatible') return { input: 3.0, output: 15.0 };
  if (providerId === 'openai-compatible') return { input: 2.5, output: 10.0 };
  if (providerId === 'xai-compatible') {
    if (m.includes('mini')) return { input: 0.3, output: 0.5 };
    return { input: 3.0, output: 15.0 };
  }
  if (providerId === 'meta-muse-compatible') {
    if (m.includes('ember')) return { input: 0.4, output: 1.6 };
    if (m.includes('wonder')) return { input: 2.5, output: 10.0 };
    return { input: 1.2, output: 4.8 };
  }
  return { input: 1.0, output: 4.0 };
}

function formatK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export class ResourceMeter {
  readonly providerId: string;
  readonly model: string;
  readonly isLocal: boolean;
  readonly contextWindowTokens: number;
  readonly maxToolTurns: number;
  readonly spendCapUsd?: number;
  private readonly inputRate: number;
  private readonly outputRate: number;
  private readonly nowFn: () => number;
  private readonly startedAtMs: number;

  private turn = 0;
  private lastInputTokens = 0;
  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  private totalCachedInputTokens = 0;
  private spendUsd = 0;

  constructor(opts: ResourceMeterOptions) {
    this.providerId = opts.providerId;
    this.model = opts.model;
    this.isLocal = LOCAL_OFFLINE_PROVIDER_IDS.has(opts.providerId);
    this.contextWindowTokens = Math.max(
      1_024,
      opts.contextWindowTokens ?? defaultContextWindow(opts.providerId, opts.model),
    );
    this.maxToolTurns = Math.max(1, opts.maxToolTurns ?? 25);
    this.spendCapUsd =
      typeof opts.spendCapUsd === 'number' && opts.spendCapUsd > 0 ? opts.spendCapUsd : undefined;
    const defaults = defaultPricingPer1M(opts.providerId, opts.model);
    this.inputRate = this.isLocal ? 0 : (opts.inputCostPer1MTokens ?? defaults.input);
    this.outputRate = this.isLocal ? 0 : (opts.outputCostPer1MTokens ?? defaults.output);
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.startedAtMs = this.nowFn();
  }

  estimateCostUsd(usage: TurnUsageInput): number {
    if (this.isLocal) return 0;
    const input = Math.max(0, Number(usage.inputTokens ?? 0) || 0);
    const output = Math.max(0, Number(usage.outputTokens ?? 0) || 0);
    const cached = Math.max(0, Math.min(input || Number.MAX_SAFE_INTEGER, Number(usage.cachedInputTokens ?? 0) || 0));
    const uncachedInput = Math.max(0, input - cached);
    const cachedDiscountRate = this.inputRate * 0.1;
    return (
      (uncachedInput / 1_000_000) * this.inputRate +
      (cached / 1_000_000) * cachedDiscountRate +
      (output / 1_000_000) * this.outputRate
    );
  }

  maxAffordableOutputTokens(remainingUsd: number, estimatedInputTokens: number): number {
    if (this.isLocal || this.outputRate <= 0) return Number.MAX_SAFE_INTEGER;
    if (!Number.isFinite(remainingUsd) || remainingUsd <= 0) return 0;
    const inputCost = this.estimateCostUsd({ inputTokens: estimatedInputTokens, outputTokens: 0 });
    const leftForOutput = remainingUsd - inputCost;
    if (leftForOutput <= 0) return 0;
    return Math.max(0, Math.floor(leftForOutput / (this.outputRate / 1_000_000)));
  }

  recordTurn(usage?: TurnUsageInput): ResourceMeterSnapshot {
    this.turn += 1;
    const input = Math.max(0, Number(usage?.inputTokens ?? 0) || 0);
    const output = Math.max(0, Number(usage?.outputTokens ?? 0) || 0);
    const cached = Math.max(0, Math.min(input || Number.MAX_SAFE_INTEGER, Number(usage?.cachedInputTokens ?? 0) || 0));

    if (input > 0) this.lastInputTokens = input;
    this.totalInputTokens += input;
    this.totalOutputTokens += output;
    this.totalCachedInputTokens += cached;

    if (!this.isLocal) {
      this.spendUsd += this.estimateCostUsd({ inputTokens: input, outputTokens: output, cachedInputTokens: cached });
    }

    return this.snapshot();
  }

  isOverBudget(): { exceeded: boolean; reason?: string } {
    if (!this.isLocal && this.spendCapUsd !== undefined && this.spendUsd >= this.spendCapUsd) {
      return {
        exceeded: true,
        reason: `FinOps spend cap reached ($${this.spendUsd.toFixed(4)} / $${this.spendCapUsd.toFixed(2)}).`,
      };
    }
    return { exceeded: false };
  }

  snapshot(): ResourceMeterSnapshot {
    const contextPercent = Math.min(100, Math.round((this.lastInputTokens / this.contextWindowTokens) * 100));
    const cachedPercent =
      this.totalInputTokens > 0
        ? Math.min(100, Math.round((this.totalCachedInputTokens / this.totalInputTokens) * 100))
        : 0;
    const elapsedSeconds = Math.max(0, (this.nowFn() - this.startedAtMs) / 1000);
    return {
      providerId: this.providerId,
      model: this.model,
      isLocal: this.isLocal,
      turn: this.turn,
      maxToolTurns: this.maxToolTurns,
      contextTokens: this.lastInputTokens,
      contextWindowTokens: this.contextWindowTokens,
      contextPercent,
      cachedInputTokens: this.totalCachedInputTokens,
      totalInputTokens: this.totalInputTokens,
      totalOutputTokens: this.totalOutputTokens,
      cachedPercent,
      spendUsd: this.spendUsd,
      spendCapUsd: this.spendCapUsd,
      elapsedSeconds,
    };
  }

  formatLine(): string {
    const s = this.snapshot();
    const costText = s.isLocal
      ? '$0.00 local'
      : s.spendCapUsd !== undefined
        ? `$${s.spendUsd.toFixed(2)}/$${s.spendCapUsd.toFixed(2)}`
        : `$${s.spendUsd.toFixed(2)}`;
    return `[meter: ctx ${s.contextPercent}% (${formatK(s.contextTokens)}/${formatK(s.contextWindowTokens)}) | cached ${s.cachedPercent}% | turn ${s.turn}/${s.maxToolTurns} | ${costText} | ${s.elapsedSeconds.toFixed(1)}s]`;
  }
}
