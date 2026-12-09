// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified FinOps Cost Ledger — LLM Token USD + x402 CCD/PLT + Sponsored Savings
 * (`@agent-os-protocol/protocol-core` — Phase 19 Sprint 19.0.0 / AO-19A).
 *
 * Aggregates multi-asset execution costs across `organizationId`, `lobbyId`, `agentId`,
 * and `taskId`, exporting deterministic tamper-evident JSON and formula-safe CSV reports
 * with zero secrets or raw PII.
 */

import { createHash, randomUUID } from 'node:crypto';
import { canonicalDecisionJson } from './decision-receipts.js';
import { redactSensitiveText } from './guardrails.js';

export const COST_LEDGER_SCHEMA = 'agent-os-cost-ledger/v1' as const;

export type CostLedgerCategory =
  | 'llm_inference'
  | 'x402_settlement'
  | 'facilitator_sponsored'
  | 'reactive_zero_token';

export interface CostLedgerEntry {
  entryId: string;
  organizationId: string;
  lobbyId: string;
  agentId: string;
  taskId?: string;
  category: CostLedgerCategory;
  modelOrAsset: string;
  inputTokens: number;
  outputTokens: number;
  usdCost: number;
  /** Concordium microCCD atomic units stored as base-10 integer string for precision. */
  ccdAtomicCost: string;
  /** Optional Concordium PLT atomic units as base-10 integer string. */
  pltAtomicCost?: string;
  pltTokenId?: string;
  sponsoredSavingsUsd: number;
  decisionReceiptDigest?: string;
  facilitatorPreset?: string;
  recordedAt: string;
}

export interface RecordCostLedgerInput {
  organizationId: string;
  lobbyId: string;
  agentId: string;
  taskId?: string;
  category: CostLedgerCategory;
  modelOrAsset: string;
  inputTokens?: number;
  outputTokens?: number;
  usdCost?: number;
  ccdAtomicCost?: string | number | bigint;
  pltAtomicCost?: string | number | bigint;
  pltTokenId?: string;
  sponsoredSavingsUsd?: number;
  decisionReceiptDigest?: string;
  facilitatorPreset?: string;
  recordedAt?: string;
}

export interface CostLedgerFilter {
  organizationId?: string;
  lobbyId?: string;
  agentId?: string;
  taskId?: string;
  category?: CostLedgerCategory;
}

export interface CostGroupSummary {
  entries: number;
  inputTokens: number;
  outputTokens: number;
  usdCost: number;
  ccdAtomicCost: string;
  sponsoredSavingsUsd: number;
}

export interface CostLedgerSummary {
  totalEntries: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalUsdCost: number;
  totalCcdAtomicCost: string;
  totalPltByTokenId: Record<string, string>;
  totalSponsoredSavingsUsd: number;
  savedLlmCalls: number;
  estimatedReactiveSavingsUsd: number;
  byOrganization: Record<string, CostGroupSummary>;
  byLobby: Record<string, CostGroupSummary>;
  byAgent: Record<string, CostGroupSummary>;
  byTask: Record<string, CostGroupSummary>;
}

export interface CostLedgerJsonReport {
  schema: typeof COST_LEDGER_SCHEMA;
  generatedAt: string;
  filter: CostLedgerFilter;
  summary: CostLedgerSummary;
  entries: CostLedgerEntry[];
  reportSha256: string;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function parseAtomicBigInt(raw?: string | number | bigint): bigint {
  if (raw === undefined || raw === null || raw === '') return 0n;
  try {
    const val = BigInt(typeof raw === 'number' ? Math.max(0, Math.floor(raw)) : String(raw).trim());
    return val < 0n ? 0n : val;
  } catch {
    return 0n;
  }
}

function roundUsd(n: number): number {
  return Number(Math.max(0, Number.isFinite(n) ? n : 0).toFixed(6));
}

function csvSafeCell(value: unknown): string {
  const raw = redactSensitiveText(String(value ?? '')).text;
  // Neutralize spreadsheet CSV formula injection (`=`, `+`, `-`, `@`, tab, CR)
  const neutralized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

export class UnifiedFinOpsCostLedger {
  private readonly entries: CostLedgerEntry[] = [];
  private readonly maxEntries: number;

  constructor(maxEntries = 10_000) {
    this.maxEntries = Math.max(100, maxEntries);
  }

  record(input: RecordCostLedgerInput): CostLedgerEntry {
    const entry: CostLedgerEntry = {
      entryId: `cost_${randomUUID().slice(0, 12)}`,
      organizationId: redactSensitiveText(input.organizationId.trim()).text,
      lobbyId: redactSensitiveText(input.lobbyId.trim()).text,
      agentId: redactSensitiveText(input.agentId.trim()).text,
      ...(input.taskId?.trim() ? { taskId: redactSensitiveText(input.taskId.trim()).text } : {}),
      category: input.category,
      modelOrAsset: redactSensitiveText(input.modelOrAsset.trim()).text,
      inputTokens: Math.max(0, Math.floor(input.inputTokens ?? 0)),
      outputTokens: Math.max(0, Math.floor(input.outputTokens ?? 0)),
      usdCost: roundUsd(input.usdCost ?? 0),
      ccdAtomicCost: parseAtomicBigInt(input.ccdAtomicCost).toString(),
      ...(input.pltAtomicCost !== undefined && input.pltTokenId
        ? {
            pltAtomicCost: parseAtomicBigInt(input.pltAtomicCost).toString(),
            pltTokenId: redactSensitiveText(input.pltTokenId.trim()).text,
          }
        : {}),
      sponsoredSavingsUsd: roundUsd(input.sponsoredSavingsUsd ?? 0),
      ...(input.decisionReceiptDigest ? { decisionReceiptDigest: input.decisionReceiptDigest.trim() } : {}),
      ...(input.facilitatorPreset ? { facilitatorPreset: input.facilitatorPreset.trim() } : {}),
      recordedAt: input.recordedAt ?? new Date().toISOString(),
    };
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    return structuredClone(entry);
  }

  list(filter: CostLedgerFilter = {}): CostLedgerEntry[] {
    return this.entries
      .filter((e) => {
        if (filter.organizationId && e.organizationId !== filter.organizationId) return false;
        if (filter.lobbyId && e.lobbyId !== filter.lobbyId) return false;
        if (filter.agentId && e.agentId !== filter.agentId) return false;
        if (filter.taskId && e.taskId !== filter.taskId) return false;
        if (filter.category && e.category !== filter.category) return false;
        return true;
      })
      .map((e) => structuredClone(e));
  }

  summarize(filter: CostLedgerFilter = {}): CostLedgerSummary {
    const matched = this.list(filter);
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalUsdCost = 0;
    let totalCcd = 0n;
    let totalSponsoredSavingsUsd = 0;
    let savedLlmCalls = 0;
    let estimatedReactiveSavingsUsd = 0;
    const pltTotals = new Map<string, bigint>();

    const accGroup = (
      map: Map<string, { entries: number; inputTokens: number; outputTokens: number; usdCost: number; ccd: bigint; saved: number }>,
      key: string,
      e: CostLedgerEntry,
    ) => {
      const cur = map.get(key) ?? { entries: 0, inputTokens: 0, outputTokens: 0, usdCost: 0, ccd: 0n, saved: 0 };
      cur.entries += 1;
      cur.inputTokens += e.inputTokens;
      cur.outputTokens += e.outputTokens;
      cur.usdCost = roundUsd(cur.usdCost + e.usdCost);
      cur.ccd += parseAtomicBigInt(e.ccdAtomicCost);
      cur.saved = roundUsd(cur.saved + e.sponsoredSavingsUsd);
      map.set(key, cur);
    };

    const orgMap = new Map<string, { entries: number; inputTokens: number; outputTokens: number; usdCost: number; ccd: bigint; saved: number }>();
    const lobbyMap = new Map<string, { entries: number; inputTokens: number; outputTokens: number; usdCost: number; ccd: bigint; saved: number }>();
    const agentMap = new Map<string, { entries: number; inputTokens: number; outputTokens: number; usdCost: number; ccd: bigint; saved: number }>();
    const taskMap = new Map<string, { entries: number; inputTokens: number; outputTokens: number; usdCost: number; ccd: bigint; saved: number }>();

    for (const e of matched) {
      totalInputTokens += e.inputTokens;
      totalOutputTokens += e.outputTokens;
      totalUsdCost = roundUsd(totalUsdCost + e.usdCost);
      totalCcd += parseAtomicBigInt(e.ccdAtomicCost);
      totalSponsoredSavingsUsd = roundUsd(totalSponsoredSavingsUsd + e.sponsoredSavingsUsd);
      if (e.category === 'reactive_zero_token') {
        savedLlmCalls += 1;
        estimatedReactiveSavingsUsd = roundUsd(estimatedReactiveSavingsUsd + e.sponsoredSavingsUsd);
      }
      if (e.pltTokenId && e.pltAtomicCost) {
        pltTotals.set(e.pltTokenId, (pltTotals.get(e.pltTokenId) ?? 0n) + parseAtomicBigInt(e.pltAtomicCost));
      }
      accGroup(orgMap, e.organizationId, e);
      accGroup(lobbyMap, e.lobbyId, e);
      accGroup(agentMap, e.agentId, e);
      if (e.taskId) accGroup(taskMap, e.taskId, e);
    }

    const finalize = (
      map: Map<string, { entries: number; inputTokens: number; outputTokens: number; usdCost: number; ccd: bigint; saved: number }>,
    ): Record<string, CostGroupSummary> => {
      const out: Record<string, CostGroupSummary> = {};
      for (const [k, v] of [...map.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        out[k] = {
          entries: v.entries,
          inputTokens: v.inputTokens,
          outputTokens: v.outputTokens,
          usdCost: v.usdCost,
          ccdAtomicCost: v.ccd.toString(),
          sponsoredSavingsUsd: v.saved,
        };
      }
      return out;
    };

    const totalPltByTokenId: Record<string, string> = {};
    for (const [tokenId, amount] of [...pltTotals.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      totalPltByTokenId[tokenId] = amount.toString();
    }

    return {
      totalEntries: matched.length,
      totalInputTokens,
      totalOutputTokens,
      totalUsdCost,
      totalCcdAtomicCost: totalCcd.toString(),
      totalPltByTokenId,
      totalSponsoredSavingsUsd,
      savedLlmCalls,
      estimatedReactiveSavingsUsd,
      byOrganization: finalize(orgMap),
      byLobby: finalize(lobbyMap),
      byAgent: finalize(agentMap),
      byTask: finalize(taskMap),
    };
  }

  exportJson(filter: CostLedgerFilter = {}, generatedAt = new Date().toISOString()): CostLedgerJsonReport {
    const entries = this.list(filter);
    const summary = this.summarize(filter);
    const body = {
      schema: COST_LEDGER_SCHEMA,
      generatedAt,
      filter,
      summary,
      entries,
    };
    return {
      ...body,
      reportSha256: sha256Hex(`agent-os-cost-ledger-v1:${canonicalDecisionJson(body)}`),
    };
  }

  exportCsv(filter: CostLedgerFilter = {}): string {
    const headers = [
      'entryId',
      'recordedAt',
      'organizationId',
      'lobbyId',
      'agentId',
      'taskId',
      'category',
      'modelOrAsset',
      'inputTokens',
      'outputTokens',
      'usdCost',
      'ccdAtomicCost',
      'pltTokenId',
      'pltAtomicCost',
      'sponsoredSavingsUsd',
      'facilitatorPreset',
      'decisionReceiptDigest',
    ];
    const rows = this.list(filter).map((e) =>
      [
        e.entryId,
        e.recordedAt,
        e.organizationId,
        e.lobbyId,
        e.agentId,
        e.taskId ?? '',
        e.category,
        e.modelOrAsset,
        e.inputTokens,
        e.outputTokens,
        e.usdCost,
        e.ccdAtomicCost,
        e.pltTokenId ?? '',
        e.pltAtomicCost ?? '',
        e.sponsoredSavingsUsd,
        e.facilitatorPreset ?? '',
        e.decisionReceiptDigest ?? '',
      ]
        .map(csvSafeCell)
        .join(','),
    );
    return [headers.join(','), ...rows].join('\n') + '\n';
  }
}
