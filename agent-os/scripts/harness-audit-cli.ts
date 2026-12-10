// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Harness & Scaffolding Bloat Auditor CLI (`agent-os harness audit [--dir <path>] [--json]`,
 * Phase 22 — Sprint 22.0.0 / AO-22A).
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditHarnessWorkspace } from '@agent-os-protocol/protocol-core';

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

export function runHarnessAuditCli(argv: string[]): number {
  const [subcmd, ...rest] = argv;
  if (subcmd !== 'audit') {
    console.error('Usage: agent-os harness audit [--dir <path>] [--json]');
    return 1;
  }
  const targetDir = resolve(getFlagValue(rest, '--dir') ?? process.cwd());
  const asJson = rest.includes('--json');
  const report = auditHarnessWorkspace({ rootDir: targetDir });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }

  console.log(`Agent OS Harness Audit — ${report.rootDir}`);
  console.log(
    `  Files scanned: ${report.summary.filesScanned} | Keep (governance/domain): ${report.summary.keepCount} | Retune (model-conditional): ${report.summary.retuneCount} | Ablate candidates: ${report.summary.ablateCandidateCount}`,
  );
  console.log(
    `  Estimated avoidable token overhead: ~${report.summary.estimatedTokenOverheadPct}% | Report SHA-256: ${report.reportSha256.slice(0, 16)}…`,
  );
  for (const f of report.findings.filter((item) => item.removable).slice(0, 15)) {
    console.log(`  [${f.bucket}] ${f.sourcePath}:${f.lineNumber} (${f.ruleId}) — ${f.recommendation}`);
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(runHarnessAuditCli(process.argv.slice(2)));
}
