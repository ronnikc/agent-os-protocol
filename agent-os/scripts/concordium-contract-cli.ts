// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Concordium Smart Contract Toolkit CLI (`agent-os concordium contract init|audit|verify-abi`)
 * — Phase 24 / AO-24A.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import {
  CONCORDIUM_CONTRACT_TEMPLATES,
  auditConcordiumContractSource,
  scaffoldConcordiumContract,
  verifyConcordiumSerialAbi,
  type ConcordiumContractSourceFile,
  type ConcordiumContractTemplateId,
} from '@agent-os-protocol/concordium-commerce';

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function collectRustSources(targetPath: string, rootDir: string, out: ConcordiumContractSourceFile[]): void {
  const st = statSync(targetPath);
  if (st.isFile()) {
    if (targetPath.endsWith('.rs') || targetPath.endsWith('Cargo.toml')) {
      out.push({
        file: relative(rootDir, targetPath).replace(/\\/g, '/') || targetPath,
        content: readFileSync(targetPath, 'utf8'),
      });
    }
    return;
  }
  if (st.isDirectory()) {
    for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
      if (entry.name === 'target' || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      collectRustSources(join(targetPath, entry.name), rootDir, out);
    }
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');

  // Accept either `contract <subcmd>` or direct `<subcmd>`
  const offset = args[0] === 'contract' ? 1 : 0;
  const sub = args[offset];

  if (sub === 'init') {
    const template = (args[offset + 1] || 'cis2-token') as ConcordiumContractTemplateId;
    const crateName = getArgValue(args, '--name') || `my_${template.replace(/-/g, '_')}`;
    const author = getArgValue(args, '--author') || 'Agent OS Protocol Builder';
    const outDirArg = getArgValue(args, '--out');

    const res = scaffoldConcordiumContract({ template, crateName, author });
    if (!res.ok) {
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.error(`Error: ${res.error}`);
      }
      process.exit(1);
    }

    const written: string[] = [];
    if (outDirArg) {
      const outDir = resolve(outDirArg);
      for (const f of res.files) {
        const dest = join(outDir, f.relativePath);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, f.content, 'utf8');
        written.push(dest);
      }
    }

    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            template: res.template,
            crateName: res.crateName,
            agentOsEscrowMode: res.agentOsEscrowMode,
            files: res.files.map((f) => f.relativePath),
            written,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`Scaffolded Concordium contract '${res.crateName}' (template: ${res.template})`);
      for (const f of res.files) console.log(`  - ${f.relativePath}`);
      if (written.length > 0) console.log(`Written to ${resolve(outDirArg!)}`);
    }
    return;
  }

  if (sub === 'audit') {
    const targetArg = args[offset + 1];
    if (!targetArg || targetArg.startsWith('--')) {
      console.error('Usage: agent-os concordium contract audit <file-or-dir> [--json]');
      process.exit(1);
    }
    const targetAbs = resolve(targetArg);
    if (!existsSync(targetAbs)) {
      console.error(`Target path does not exist: ${targetAbs}`);
      process.exit(1);
    }
    const sources: ConcordiumContractSourceFile[] = [];
    collectRustSources(targetAbs, dirname(targetAbs), sources);
    const report = auditConcordiumContractSource(sources);

    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `Concordium Contract Audit (${report.auditedFiles.length} file(s)) — ${report.summary.passed ? 'PASS' : 'FINDINGS DETECTED'}`,
      );
      for (const f of report.findings) {
        console.log(`  [${f.severity.toUpperCase()}] ${f.ruleId} ${f.file}:${f.line} — ${f.title}`);
      }
      console.log(`  auditSha256: ${report.auditSha256}`);
    }
    process.exit(report.summary.passed ? 0 : 2);
  }

  if (sub === 'verify-abi') {
    const report = verifyConcordiumSerialAbi();
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Concordium Serial ABI Verification: ${report.passed}/${report.results.length} passed`);
      for (const r of report.results) {
        console.log(`  ${r.ok ? 'PASS' : 'FAIL'} ${r.id} — ${r.description}`);
      }
      console.log(`  vectorsSha256: ${report.vectorsSha256}`);
    }
    process.exit(report.ok ? 0 : 1);
  }

  console.log(
    `Usage: agent-os concordium contract <init|audit|verify-abi> [options]\n` +
      `  init <${CONCORDIUM_CONTRACT_TEMPLATES.join('|')}> --name <crate> [--out <dir>] [--json]\n` +
      `  audit <file-or-dir> [--json]\n` +
      `  verify-abi [--json]`,
  );
  process.exit(sub === '--help' || sub === '-h' || !sub ? 0 : 1);
}

main();
