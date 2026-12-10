// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Roster Quality Auditor CLI (`agent-os roster audit [--json] [--max-overlap 0.55]`)
 * — Phase 24 / AO-24B.
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditAgentRoster } from '@agent-os-protocol/protocol-core';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');

function main(): void {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const sub = args[0] === 'audit' ? 'audit' : args[0];

  if (sub && sub !== 'audit' && sub !== '--json' && sub !== '--max-overlap') {
    console.log('Usage: agent-os roster audit [--json] [--max-overlap 0.55]');
    process.exit(sub === '--help' || sub === '-h' ? 0 : 1);
  }

  let maxJaccardOverlap = 0.55;
  const ovIdx = args.indexOf('--max-overlap');
  if (ovIdx !== -1 && args[ovIdx + 1]) {
    const parsed = Number(args[ovIdx + 1]);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 1) {
      maxJaccardOverlap = parsed;
    }
  }

  const report = auditAgentRoster({ rootDir: REPO_ROOT, maxJaccardOverlap });

  if (asJson) {
    console.log(
      JSON.stringify(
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
      ),
    );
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
