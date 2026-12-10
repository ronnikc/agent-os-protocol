// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI for Tamper-Evident Governance Audit Bundles (`agent-os audit export|verify`).
 *
 * Usage:
 *   agent-os audit export [--store <sqlite-or-json>] [--receipts <json>] [--out <file>] [--lobby <id>] [--workspace <name>]
 *   agent-os audit verify <bundle-file> [--json]
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import {
  exportGovernanceAuditBundle,
  exportOrgGovernanceAuditBundle,
  planSecurityCodeAudit,
  runSecurityCodeAudit,
  verifyGovernanceAuditBundle,
  type DecisionReceipt,
  type GovernanceAuditBundle,
  type LobbyEvent,
} from '@agent-os-protocol/protocol-core';
import { createLobbyStore, SqliteLobbyStore } from '@agent-os/lobby-server';
import { runAdversarialAttackCatalogue } from './attack-catalogue.js';

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function collectReceiptsFromJson(filePath: string): DecisionReceipt[] {
  if (!existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const list: unknown[] = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.receipts)
        ? raw.receipts
        : Array.isArray(raw?.records)
          ? raw.records
          : [];
    const out: DecisionReceipt[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const candidate = (obj.decision_receipt ?? obj) as Record<string, unknown>;
      if (candidate?.payload && candidate?.signer && typeof candidate?.payload_digest === 'string') {
        out.push(candidate as unknown as DecisionReceipt);
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function runExport(args: string[]): Promise<void> {
  const storePath = argValue(args, '--store');
  const receiptsPath = argValue(args, '--receipts');
  const outPath = argValue(args, '--out');
  const orgLobbyId = argValue(args, '--org');
  const lobbyId = orgLobbyId || argValue(args, '--lobby') || 'local';
  const workspaceName = argValue(args, '--workspace') || basename(process.cwd()) || 'agent-os-workspace';

  let events: LobbyEvent[] = [];
  const receiptsByDigest = new Map<string, DecisionReceipt>();

  if (storePath && existsSync(storePath)) {
    const store = createLobbyStore(storePath);
    try {
      const storeEvents = await store.listEvents(lobbyId);
      events = storeEvents;
      const reqs = await store.listLobbyRequests(lobbyId);
      for (const reqItem of reqs) {
        if (reqItem.decision_receipt) {
          receiptsByDigest.set(reqItem.decision_receipt.payload_digest, reqItem.decision_receipt);
        }
        for (const coReceipt of reqItem.decision_receipts ?? []) {
          receiptsByDigest.set(coReceipt.payload_digest, coReceipt);
        }
      }
    } finally {
      if (store instanceof SqliteLobbyStore) {
        store.close();
      }
    }
  }

  if (receiptsPath) {
    for (const rcpt of collectReceiptsFromJson(resolve(receiptsPath))) {
      receiptsByDigest.set(rcpt.payload_digest, rcpt);
    }
  }

  const bundle = orgLobbyId
    ? exportOrgGovernanceAuditBundle({
        orgId: orgLobbyId,
        workspaceName,
        lobbyId,
        events,
        decisionReceipts: [...receiptsByDigest.values()],
      })
    : exportGovernanceAuditBundle({
        workspaceName,
        lobbyId,
        events,
        decisionReceipts: [...receiptsByDigest.values()],
      });

  const jsonText = JSON.stringify(bundle, null, 2);
  if (outPath) {
    const absOut = resolve(outPath);
    writeFileSync(absOut, `${jsonText}\n`, 'utf8');
    console.log(
      JSON.stringify(
        {
          ok: true,
          file: absOut,
          bundleSha256: bundle.bundleSha256,
          chainHeadHash: bundle.chainHeadHash,
          chainLength: bundle.chain.length,
          decisionReceipts: bundle.decisionReceipts.length,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(jsonText);
  }
}

function runVerify(args: string[]): void {
  const asJson = args.includes('--json');
  const fileArg = args.find((a) => !a.startsWith('-'));
  if (!fileArg) {
    console.error('Usage: agent-os audit verify <bundle-file> [--json]');
    process.exit(1);
  }
  const absPath = resolve(fileArg);
  if (!existsSync(absPath)) {
    const msg = `Audit bundle file not found: ${absPath}`;
    if (asJson) console.log(JSON.stringify({ valid: false, errors: [msg], warnings: [] }, null, 2));
    else console.error(msg);
    process.exit(1);
  }

  let parsed: GovernanceAuditBundle;
  try {
    parsed = JSON.parse(readFileSync(absPath, 'utf8')) as GovernanceAuditBundle;
  } catch (err) {
    const msg = `Invalid JSON in audit bundle: ${err instanceof Error ? err.message : String(err)}`;
    if (asJson) console.log(JSON.stringify({ valid: false, errors: [msg], warnings: [] }, null, 2));
    else console.error(msg);
    process.exit(1);
  }

  const result = verifyGovernanceAuditBundle(parsed);
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    if (result.valid) {
      console.log(
        `VALID Governance Audit Bundle (${result.stats.chainLength} chained entries, ${result.stats.verifiedReceipts} verified cryptographic receipt(s))`,
      );
    } else {
      console.error(`INVALID Governance Audit Bundle:`);
      for (const e of result.errors) console.error(`  - ${e}`);
    }
    for (const w of result.warnings) console.warn(`  ! ${w}`);
  }
  process.exit(result.valid ? 0 : 1);
}

async function main(): Promise<void> {
  const [subcmd, ...rest] = process.argv.slice(2);
  if (subcmd === 'export') {
    await runExport(rest);
    return;
  }
  if (subcmd === 'verify') {
    runVerify(rest);
    return;
  }
  if (subcmd === 'attacks') {
    const asJson = rest.includes('--json');
    const outPath = argValue(rest, '--out');
    const report = await runAdversarialAttackCatalogue();
    if (outPath) {
      writeFileSync(resolve(outPath), JSON.stringify(report, null, 2), 'utf8');
    }
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `Agent OS Adversarial Attack Scoreboard: ${report.summary.attacksRefused}/${report.summary.totalAttacks} attacks refused (${report.summary.refusalRatePct}%), ${report.summary.falseGreenCount}/${report.summary.impostorFuzzTrials} false greens — sha256=${report.scoreboardSha256.slice(0, 16)}…`,
      );
    }
    process.exit(report.summary.allDefended ? 0 : 1);
  }
  if (subcmd === 'code') {
    const asJson = rest.includes('--json');
    const dryRun = rest.includes('--dry-run');
    const outPath = argValue(rest, '--out');
    const workspaceDir = resolve(argValue(rest, '--dir') ?? process.cwd());
    const diffBase = argValue(rest, '--diff');
    const mode = diffBase ? 'diff' : rest.includes('--incremental') ? 'incremental' : 'full';
    const threatModelPath = argValue(rest, '--threat-model');
    const maxBudgetRaw = argValue(rest, '--max-budget-usd');
    const maxBudgetUsd = maxBudgetRaw ? Number(maxBudgetRaw) : undefined;

    if (dryRun) {
      const plan = planSecurityCodeAudit({ workspaceDir, mode, diffBase, threatModelPath });
      if (asJson) {
        console.log(JSON.stringify(plan, null, 2));
      } else {
        console.log(
          `Agent OS Security Code Audit Plan (${plan.mode}): ${plan.units.length} unit(s), ~${plan.estimatedInputTokens} input tokens (~$${plan.estimatedCostUsd}), sandbox=${plan.sandboxMode}`,
        );
      }
      process.exit(0);
    }

    const report = await runSecurityCodeAudit({
      workspaceDir,
      mode,
      diffBase,
      threatModelPath,
      ...(typeof maxBudgetUsd === 'number' && Number.isFinite(maxBudgetUsd) ? { maxBudgetUsd } : {}),
    });
    if (outPath) {
      writeFileSync(resolve(outPath), JSON.stringify(report, null, 2), 'utf8');
    }
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `Agent OS Multi-Pass Code Audit (${report.mode}): ${report.summary.unitsAudited} units, ${report.summary.confirmedCount} confirmed (${report.summary.chainsIdentified} chain(s)), ${report.summary.disprovedCount} disproved, ${report.summary.unclearCount} unclear — sha256=${report.reportSha256.slice(0, 16)}…`,
      );
    }
    process.exit(0);
  }
  console.log('Usage: agent-os audit <export|verify|attacks|code> [options]');
  process.exit(subcmd === '--help' || subcmd === '-h' || !subcmd ? 0 : 1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
