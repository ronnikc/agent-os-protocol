// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Roster Quality Auditor CLI (`agent-os roster audit [--json] [--max-overlap 0.55]`)
 * â€” Phase 24 / AO-24B.
 */

import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditAgentRoster, toJunitXml, toSarifLog } from '@agent-os-protocol/protocol-core';
import { getRuntimeVersion } from './runtime-version.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function main(): void {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const format = (getFlag(args, '--format') || (asJson ? 'json' : 'text')).toLowerCase();
  const outPath = getFlag(args, '--out');
  const sub = args[0] === 'audit' ? 'audit' : args[0];

  if (sub && sub !== 'audit' && !sub.startsWith('--')) {
    console.log('Usage: agent-os roster audit [--format json|sarif|junit] [--out <file>] [--max-overlap 0.55]');
    process.exit(sub === '--help' || sub === '-h' ? 0 : 1);
  }

  let maxJaccardOverlap = 0.55;
  const ovRaw = getFlag(args, '--max-overlap');
  if (ovRaw) {
    const parsed = Number(ovRaw);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 1) {
      maxJaccardOverlap = parsed;
    }
  }

  const report = auditAgentRoster({ rootDir: REPO_ROOT, maxJaccardOverlap });

  let rendered: string | null = null;
  if (format === 'sarif') {
    const sarif = toSarifLog({
      toolName: 'agent-os-roster-audit',
      toolVersion: getRuntimeVersion(),
      findings: report.violations.map((v) => ({
        ruleId: v.code,
        severity: 'high' as const,
        message: `${v.subject}: ${v.detail}`,
        file: `agent-os/sub-agents/${v.subject}`,
        line: 1,
      })),
    });
    rendered = JSON.stringify(sarif, null, 2);
  } else if (format === 'junit') {
    const cases =
      report.violations.length > 0
        ? report.violations.map((v) => ({
            classname: `roster.${v.code}`,
            name: v.subject,
            passed: false,
            failureMessage: v.detail,
          }))
        : [
            {
              classname: 'roster-audit',
              name: `${report.agentCount}-agents-${report.skillCount}-skills-clean`,
              passed: true,
            },
          ];
    rendered = toJunitXml({
      suiteName: 'agent-os-roster-audit',
      testCases: cases,
    });
  } else if (format === 'json') {
    rendered = JSON.stringify(
      {
        schemaVersion: report.schemaVersion,
        ok: report.ok,
        agentCount: report.agentCount,
        skillCount: report.skillCount,
        presetCount: report.presetCount,
        maxJaccardOverlapAllowed: report.maxJaccardOverlapAllowed,
        maxObservedOverlap: report.maxObservedOverlap,
        violations: report.violations,
        rosterAuditSha256: report.rosterAuditSha256,
      },
      null,
      2,
    );
  }

  if (outPath) {
    writeFileSync(resolve(outPath), rendered ?? JSON.stringify(report, null, 2), 'utf8');
  }

  if (rendered !== null) {
    console.log(rendered);
  } else {
    console.log(
      `Agent OS Roster Audit: ${report.ok ? 'PASS' : 'FAIL'} (${report.agentCount} agents, ${report.skillCount} skills, ${report.presetCount} presets)`,
    );
    if (report.maxObservedOverlap) {
      console.log(
        `  Max pairwise Jaccard overlap: ${report.maxObservedOverlap.jaccard} (${report.maxObservedOverlap.agentA} <-> ${report.maxObservedOverlap.agentB}, ceiling=${report.maxJaccardOverlapAllowed})`,
      );
    }
    for (const v of report.violations) {
      console.log(`  [FAIL] ${v.code} (${v.subject}): ${v.detail}`);
    }
    console.log(`  rosterAuditSha256: ${report.rosterAuditSha256}`);
  }

  process.exit(report.ok ? 0 : 1);
}

main();
