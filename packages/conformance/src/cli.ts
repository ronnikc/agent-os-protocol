#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  loadSpecSchemas,
  runProtocolConformanceSuite,
  validateArtifactAgainstSchema,
} from './runner.js';

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const specDir = argValue(args, '--spec-dir') || resolve(process.cwd(), 'spec/v1');
  const vectorsPath = argValue(args, '--vectors');
  const artifactPath = argValue(args, '--artifact');
  const schemaName = argValue(args, '--schema');
  const asJson = args.includes('--json');

  if (artifactPath && schemaName) {
    const schemas = loadSpecSchemas(specDir);
    const artifact = JSON.parse(readFileSync(resolve(artifactPath), 'utf8')) as unknown;
    const res = validateArtifactAgainstSchema(schemas, schemaName, artifact);
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.valid) {
      console.log(`PASS: ${artifactPath} conforms to ${schemaName}`);
    } else {
      console.error(`FAIL (${schemaName}): ${res.errors.join('; ')}`);
    }
    process.exit(res.valid ? 0 : 1);
  }

  const report = await runProtocolConformanceSuite({ specDir, vectorsPath });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Agent OS Open Protocol v${report.specVersion} Conformance Report`);
    console.log(`  Schemas validated: ${report.schemasValidated.length}`);
    console.log(`  Vectors passed:    ${report.passed}/${report.totalVectors}`);
    console.log(`  Report SHA-256:    ${report.reportSha256}`);
    for (const r of report.results) {
      const icon = r.passed ? 'PASS' : 'FAIL';
      console.log(`  [${icon}] ${r.id} (${r.kind}, expectValid=${r.expectValid})`);
      if (!r.passed && r.errors.length > 0) {
        console.error(`         ${r.errors.join('; ')}`);
      }
    }
  }
  process.exit(report.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
