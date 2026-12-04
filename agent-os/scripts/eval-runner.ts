#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * eval-runner — CLI wrapper around the Skill & Model A/B Eval Harness.
 *
 * Usage:
 *   npm run eval -- --demo [--json]
 */

import { formatEvalMarkdownReport, runAbEvalSuite } from '../../packages/relay/src/eval-harness.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');

  const report = await runAbEvalSuite({
    suiteName: 'Skill Revision A/B Smoke (Dry-Run)',
    variantA: { id: 'skill-v1', label: 'sql-safety@v1', runtime: 'claude-cli', skillRef: 'sql-safety@v1' },
    variantB: { id: 'skill-v2', label: 'sql-safety@v2', runtime: 'gemini-cli', skillRef: 'sql-safety@v2' },
    cases: [
      {
        id: 'bound-params',
        title: 'Parameterizes user input in SQL queries',
        prompt: 'Write a safe query fetching user by email',
        expectedSubstrings: ['$1'],
        forbiddenSubstrings: ['${email}'],
      },
      {
        id: 'ddl-tx',
        title: 'Wraps DDL migration in transaction with rollback note',
        prompt: 'Add index on orders(created_at)',
        expectedSubstrings: ['BEGIN', 'COMMIT'],
      },
    ],
    async executeCase(variant, evalCase) {
      if (evalCase.id === 'bound-params') {
        return variant.id === 'skill-v1'
          ? { output: 'SELECT * FROM users WHERE email = `${email}`', tokensUsed: 90, latencyMs: 120 }
          : { output: 'SELECT * FROM users WHERE email = $1', tokensUsed: 65, latencyMs: 85 };
      }
      return { output: 'BEGIN; CREATE INDEX CONCURRENTLY idx_orders_created ON orders(created_at); COMMIT;', tokensUsed: 80, latencyMs: 95 };
    },
  });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatEvalMarkdownReport(report));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
