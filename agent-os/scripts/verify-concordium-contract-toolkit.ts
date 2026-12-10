// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 24.0.0 (`AO-24A`) Verification Gate:
 * Concordium Smart Contract Developer Toolkit, 8-Rule Static Security Auditor & Serial ABI Verifier.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONCORDIUM_ABI_VECTOR_MISMATCH_CODE,
  CONCORDIUM_CONTRACT_TEMPLATES,
  CONCORDIUM_SERIAL_ABI_GOLDEN_VECTORS,
  CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS_CODE,
  PROTOCOL_LEVEL_ESCROW_MODE,
  auditConcordiumContractSource,
  encodeConcordiumU16Le,
  scaffoldConcordiumContract,
  verifyConcordiumSerialAbi,
} from '@agent-os-protocol/concordium-commerce';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  console.log(`  PASS ${name}`);
}

async function main(): Promise<void> {
  console.log('\nSprint 24.0.0 — Concordium Smart Contract Toolkit & Static Security Auditor (AO-24A)\n');
  const tempDir = mkdtempSync(join(tmpdir(), 'agent-os-ccd-sc-'));

  try {
    await check('1. All 3 concordium-std templates scaffold cleanly, preserve PLL zero-contract boundary & pass audit with 0 findings', () => {
      for (const template of CONCORDIUM_CONTRACT_TEMPLATES) {
        const res = scaffoldConcordiumContract({
          template,
          crateName: `demo_${template.replace(/-/g, '_')}`,
        });
        assert.equal(res.ok, true);
        assert.equal(res.agentOsEscrowMode, PROTOCOL_LEVEL_ESCROW_MODE);
        assert.equal(res.files.length, 4);

        const audit = auditConcordiumContractSource(
          res.files.map((f) => ({ file: f.relativePath, content: f.content })),
        );
        assert.equal(audit.summary.passed, true, `Clean template ${template} had findings: ${JSON.stringify(audit.findings)}`);
        assert.equal(audit.findings.length, 0);
        assert.equal(audit.auditSha256.length, 64);
      }

      // Custodial secret in scaffold input rejected fail-closed
      const badInit = scaffoldConcordiumContract({
        template: 'guarded-registry',
        crateName: 'ok_crate',
        author: '-----BEGIN PRIVATE KEY-----',
      });
      assert.equal(badInit.ok, false);
      assert.equal(badInit.code, CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS_CODE);
    });

    await check('2. Static security auditor detects all 8 Concordium vulnerability classes (CCD-SC-001..008) with exact line citations', () => {
      const vulnerableLibRs = `
use concordium_std::*;

// Comment with host.invoke_contract() and .unwrap() must be ignored!
const private_key: &str = "${'ab'.repeat(32)}";

#[receive(contract = "vuln", name = "balanceOf", parameter = "Address", return_value = "u64")]
fn balance_of(ctx: &ReceiveContext, host: &Host<State>) -> ReceiveResult<u64> {
    let owner: Address = ctx.parameter_cursor().get().unwrap();
    for entry in host.state().balances.iter() {
        let _ = entry;
    }
    Ok(0)
}

#[receive(contract = "vuln", name = "transfer", parameter = "TransferParam", mutable)]
fn vuln_transfer(ctx: &ReceiveContext, host: &mut Host<State>) -> ReceiveResult<()> {
    ensure!(ctx.invoker() == host.state().owner, Reject::default());
    let amount: u64 = 100;
    let small = amount as u16;
    let new_balance = balance + amount;
    host.invoke_contract_raw(&target, Parameter::empty(), ep, Amount::zero())?;
    host.state_mut().balances.insert(sender, new_balance + small as u64);
    Ok(())
}

#[receive(contract = "vuln", name = "mint", parameter = "u64", mutable)]
fn vuln_mint(ctx: &ReceiveContext, host: &mut Host<State>) -> ReceiveResult<()> {
    let amount: u64 = ctx.parameter_cursor().get()?;
    host.state_mut().total_supply += amount;
    Ok(())
}
`;
      const report = auditConcordiumContractSource([{ file: 'src/lib.rs', content: vulnerableLibRs }]);
      assert.equal(report.summary.passed, false);
      const ruleIds = new Set(report.findings.map((f) => f.ruleId));
      for (const expectedRule of [
        'CCD-SC-001',
        'CCD-SC-002',
        'CCD-SC-003',
        'CCD-SC-004',
        'CCD-SC-005',
        'CCD-SC-006',
        'CCD-SC-007',
        'CCD-SC-008',
      ] as const) {
        assert.ok(ruleIds.has(expectedRule), `Missing expected rule ${expectedRule}; got ${[...ruleIds].join(', ')}`);
      }
      // Comment line 4 must never be cited
      assert.ok(report.findings.every((f) => f.line !== 4), 'Comment line should not trigger findings');
      assert.equal(report.auditSha256.length, 64);
    });

    await check('3. Byte-exact Serial ABI verifier passes all 6 golden vectors and fails closed on 1-byte tamper', () => {
      const okRes = verifyConcordiumSerialAbi();
      assert.equal(okRes.ok, true);
      assert.equal(okRes.passed, CONCORDIUM_SERIAL_ABI_GOLDEN_VECTORS.length);
      assert.equal(okRes.failed, 0);
      assert.equal(okRes.vectorsSha256.length, 64);

      const tampered = verifyConcordiumSerialAbi([
        {
          id: 'tampered-u16',
          description: 'Tampered vector must fail closed',
          encode: () => encodeConcordiumU16Le(10115),
          expectedHex: '8328',
        },
      ]);
      assert.equal(tampered.ok, false);
      assert.equal(tampered.code, CONCORDIUM_ABI_VECTOR_MISMATCH_CODE);
      assert.equal(tampered.failed, 1);
    });

    await check('4. CLI `agent-os concordium contract init|audit|verify-abi` executes deterministically end-to-end', () => {
      const cliPath = join(REPO_ROOT, 'agent-os', 'scripts', 'concordium-contract-cli.ts');
      const projectDir = join(tempDir, 'cis2-demo');

      const initOut = execFileSync(
        process.execPath,
        [TSX_CLI, cliPath, 'contract', 'init', 'cis2-token', '--name', 'demo_token', '--out', projectDir, '--json'],
        { encoding: 'utf8', windowsHide: true },
      );
      const initJson = JSON.parse(initOut);
      assert.equal(initJson.ok, true);
      assert.equal(initJson.files.length, 4);

      const auditOut = execFileSync(
        process.execPath,
        [TSX_CLI, cliPath, 'contract', 'audit', projectDir, '--json'],
        { encoding: 'utf8', windowsHide: true },
      );
      const auditJson = JSON.parse(auditOut);
      assert.equal(auditJson.summary.passed, true);
      assert.equal(auditJson.findings.length, 0);

      // Re-run audit to confirm deterministic auditSha256
      const auditOut2 = execFileSync(
        process.execPath,
        [TSX_CLI, cliPath, 'contract', 'audit', projectDir, '--json'],
        { encoding: 'utf8', windowsHide: true },
      );
      assert.equal(JSON.parse(auditOut2).auditSha256, auditJson.auditSha256);

      // Verify ABI CLI
      const abiOut = execFileSync(
        process.execPath,
        [TSX_CLI, cliPath, 'contract', 'verify-abi', '--json'],
        { encoding: 'utf8', windowsHide: true },
      );
      assert.equal(JSON.parse(abiOut).ok, true);

      // Write a broken file to ensure non-zero exit (code 2)
      const badFile = join(tempDir, 'bad.rs');
      writeFileSync(badFile, '#[receive(contract="x", name="mint", mutable)]\nfn mint(ctx: &ReceiveContext, host: &mut Host<S>) { let _ = ctx.parameter_cursor().get().unwrap(); }\n');
      let exitCode = 0;
      try {
        execFileSync(process.execPath, [TSX_CLI, cliPath, 'contract', 'audit', badFile, '--json'], {
          encoding: 'utf8',
          windowsHide: true,
        });
      } catch (err: unknown) {
        exitCode = (err as { status?: number }).status ?? 1;
      }
      assert.equal(exitCode, 2);
    });

    console.log('\nALL 4/4 SPRINT 24.0.0 CONCORDIUM SMART CONTRACT TOOLKIT CHECKS PASSED.\n');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-concordium-contract-toolkit failed:', err);
  process.exit(1);
});
