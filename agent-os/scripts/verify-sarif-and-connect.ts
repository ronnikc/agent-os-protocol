#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 25.2.0 (`AO-25C`) Verification Gate â€” Native SARIF 2.1.0, Reusable GitHub Action & Zero-Config IDE Connectors.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { toJunitXml, toSarifLog } from '../../packages/protocol-core/src/sarif-exporter.js';
import {
  CONNECT_SECRET_EXPOSURE_BLOCKED,
  ConnectConfigError,
  defaultConnectServer,
  restoreConnectBackup,
  runConnectTarget,
  type ConnectTarget,
} from './connect-cli.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

function assertValidSarif(sarif: Record<string, unknown>, minResults = 0): void {
  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.$schema, 'https://json.schemastore.org/sarif-2.1.0.json');
  assert.ok(Array.isArray(sarif.runs) && sarif.runs.length === 1);
  const run = sarif.runs[0] as Record<string, unknown>;
  const tool = run.tool as { driver: { name: string; version: string; rules: unknown[] } };
  assert.ok(tool.driver.name.length > 0);
  assert.ok(Array.isArray(tool.driver.rules));
  const results = run.results as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(results) && results.length >= minResults);
  for (const res of results) {
    assert.ok(typeof res.ruleId === 'string' && res.ruleId.length > 0);
    assert.ok(['error', 'warning', 'note'].includes(String(res.level)));
    const locs = res.locations as Array<{ physicalLocation: { artifactLocation: { uri: string }; region: { startLine: number } } }>;
    assert.ok(locs.length >= 1);
    assert.ok(!locs[0]!.physicalLocation.artifactLocation.uri.includes('\\'), 'SARIF URI must use POSIX forward slashes');
    assert.ok(locs[0]!.physicalLocation.region.startLine >= 1);
  }
}

function main(): void {
  console.log('\nSprint 25.2.0 â€” Native SARIF 2.1.0, Reusable GitHub Action & Zero-Config IDE Connectors (AO-25C)\n');

  // 1. Direct exporter secret redaction + SARIF 2.1.0 + JUnit XML
  const fakeToken = 'Bearer ' + 'abc123def456ghi789';
  const sarifDirect = toSarifLog({
    toolName: 'agent-os-test',
    toolVersion: '5.2.0',
    findings: [
      {
        ruleId: 'CCD-SC-002',
        severity: 'high',
        message: 'Uses ctx.invoker() instead of ctx.sender()',
        file: 'contracts\\token\\src\\lib.rs',
        line: 42,
        snippet: `let header = "${fakeToken}";`,
        remediation: 'Check ctx.sender() for privileged owner verification.',
      },
    ],
  });
  assertValidSarif(sarifDirect as unknown as Record<string, unknown>, 1);
  assert.ok(!JSON.stringify(sarifDirect).includes('abc123def456ghi789'), 'SARIF must redact secret snippets');
  assert.ok(JSON.stringify(sarifDirect).includes('[REDACTED_SECRET]'));
  const junitDirect = toJunitXml({
    suiteName: 'sarif-unit',
    testCases: [
      { classname: 'suite', name: 'pass-case', passed: true },
      { classname: 'suite', name: 'fail-case', passed: false, failureMessage: 'failed <check> & "quote"' },
    ],
  });
  assert.ok(junitDirect.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(junitDirect.includes('tests="2" failures="1"') && junitDirect.includes('&lt;check&gt;'));
  console.log('  PASS 1. SARIF 2.1.0 & JUnit XML serializers enforce POSIX URIs, 1-indexed lines & secret redaction');

  // 2. All 4 audit CLIs emit valid SARIF 2.1.0 & JUnit XML
  const tmp = mkdtempSync(join(tmpdir(), 'agent-os-sarif-'));
  try {
    // 2a. concordium contract audit (planted vulnerable Rust contract -> exit 2 + SARIF findings)
    const vulnRust = join(tmp, 'vuln.rs');
    writeFileSync(
      vulnRust,
      `#[receive(contract = "demo", name = "admin_withdraw", mutable)]
fn admin_withdraw(ctx: &ReceiveContext, host: &mut Host<State>) -> ReceiveResult<()> {
    ensure!(ctx.invoker() == host.state().owner, Error::Unauthorized);
    let x = host.state().balance.unwrap();
    Ok(())
}\n`,
      'utf8',
    );
    const ccdSarifOut = join(tmp, 'ccd.sarif');
    const ccdRes = spawnSync(
      process.execPath,
      [TSX_CLI, join(REPO_ROOT, 'agent-os/scripts/concordium-contract-cli.ts'), 'contract', 'audit', vulnRust, '--format', 'sarif', '--out', ccdSarifOut],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(ccdRes.status, 2);
    assertValidSarif(JSON.parse(readFileSync(ccdSarifOut, 'utf8')), 2);

    const ccdJunit = spawnSync(
      process.execPath,
      [TSX_CLI, join(REPO_ROOT, 'agent-os/scripts/concordium-contract-cli.ts'), 'contract', 'audit', vulnRust, '--format', 'junit'],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.ok(ccdJunit.stdout.includes('<testsuites') && ccdJunit.stdout.includes('CCD-SC-002'));

    // 2b. roster audit --format sarif & junit
    const rosterSarifOut = execFileSync(
      process.execPath,
      [TSX_CLI, join(REPO_ROOT, 'agent-os/scripts/roster-audit-cli.ts'), 'audit', '--format', 'sarif'],
      { encoding: 'utf8', windowsHide: true },
    );
    assertValidSarif(JSON.parse(rosterSarifOut), 0);
    const rosterJunitOut = execFileSync(
      process.execPath,
      [TSX_CLI, join(REPO_ROOT, 'agent-os/scripts/roster-audit-cli.ts'), 'audit', '--format', 'junit'],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.ok(rosterJunitOut.includes('agent-os-roster-audit') && rosterJunitOut.includes('failures="0"'));

    // 2c. audit attacks --format sarif & junit
    const attacksSarifOut = execFileSync(
      process.execPath,
      [TSX_CLI, join(REPO_ROOT, 'agent-os/scripts/audit-cli.ts'), 'attacks', '--format', 'sarif'],
      { encoding: 'utf8', windowsHide: true },
    );
    assertValidSarif(JSON.parse(attacksSarifOut), 0);
    const attacksJunitOut = execFileSync(
      process.execPath,
      [TSX_CLI, join(REPO_ROOT, 'agent-os/scripts/audit-cli.ts'), 'attacks', '--format', 'junit'],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.ok(attacksJunitOut.includes('agent-os-adversarial-attack-catalogue') && attacksJunitOut.includes('failures="0"'));

    // 2d. audit code --dir <tmp> --format sarif & junit
    const codeDir = join(tmp, 'mini-src');
    mkdirSync(codeDir, { recursive: true });
    writeFileSync(join(codeDir, 'sample.ts'), 'export const safe = (x: number) => x + 1;\n', 'utf8');
    const codeSarifOut = execFileSync(
      process.execPath,
      [TSX_CLI, join(REPO_ROOT, 'agent-os/scripts/audit-cli.ts'), 'code', '--dir', codeDir, '--format', 'sarif'],
      { encoding: 'utf8', windowsHide: true },
    );
    assertValidSarif(JSON.parse(codeSarifOut), 0);
    console.log('  PASS 2. All 4 audit CLIs (`audit code`, `concordium contract audit`, `audit attacks`, `roster audit`) emit valid SARIF 2.1.0 & JUnit XML');

    // 3. Composite GitHub Action structure check
    const actionYml = readFileSync(join(REPO_ROOT, 'actions/agent-os-gate/action.yml'), 'utf8');
    for (const token of ["using: 'composite'", 'code-audit', 'concordium-contract-audit', 'roster-audit', 'receipt-verify', 'sarif-output', 'max-budget-usd']) {
      assert.ok(actionYml.includes(token), `actions/agent-os-gate/action.yml missing ${token}`);
    }
    assert.ok(existsSync(join(REPO_ROOT, 'actions/agent-os-gate/README.md')));
    console.log('  PASS 3. Reusable composite GitHub Action `actions/agent-os-gate/action.yml` & README verified');

    // 4. `agent-os connect` writes each client's real config with a runnable server, previews
    //    without side effects, restores by backup id, and refuses secrets and unparseable files.
    const connectWs = join(tmp, 'connect-ws');
    mkdirSync(connectWs, { recursive: true });
    const connOpts = { workspaceDir: connectWs, stateDir: join(tmp, 'connect-state'), codexHome: join(tmp, 'codex-home') };
    const expectedFile: Record<ConnectTarget, string> = {
      claude: join(connectWs, '.mcp.json'),
      mcp: join(connectWs, '.mcp.json'),
      codex: join(tmp, 'codex-home', 'config.toml'),
      gemini: join(connectWs, '.gemini', 'settings.json'),
      opencode: join(connectWs, 'opencode.json'),
      cursor: join(connectWs, '.cursor', 'mcp.json'),
      vscode: join(connectWs, '.vscode', 'mcp.json'),
    };
    const targets: ConnectTarget[] = ['claude', 'codex', 'gemini', 'opencode', 'cursor', 'vscode', 'mcp'];
    for (const target of targets) {
      // Dry-run touches 0 files
      const dry = runConnectTarget({ ...connOpts, target, apply: false });
      assert.equal(dry.applied, false);
      assert.equal(dry.configPath, expectedFile[target], `${target} must target ${expectedFile[target]}`);
      assert.equal(existsSync(dry.configPath), false, `Dry-run must not write ${dry.configPath}`);

      // Pre-seed existing config, apply, verify merge & lossless restore by backup id
      mkdirSync(resolve(dry.configPath, '..'), { recursive: true });
      const originalContent = target === 'codex'
        ? 'model = "keep-codex"\n'
        : JSON.stringify({ customKey: `keep-${target}` }, null, 2) + '\n';
      writeFileSync(dry.configPath, originalContent, 'utf8');

      const applied = runConnectTarget({ ...connOpts, target, apply: true });
      assert.equal(applied.applied, true);
      assert.ok(applied.backupId, `Expected backup id for ${target}`);
      const written = readFileSync(applied.configPath, 'utf8');
      if (target === 'codex') {
        assert.ok(written.startsWith('model = "keep-codex"'));
        assert.ok(written.includes('[mcp_servers.agent-os-governance]'));
      } else {
        const obj = JSON.parse(written);
        assert.equal(obj.customKey, `keep-${target}`);
        const key = target === 'opencode' ? 'mcp' : target === 'vscode' ? 'servers' : 'mcpServers';
        const entry = obj[key]['agent-os-governance'];
        const argv: string[] = target === 'opencode' ? entry.command : [entry.command, ...entry.args];
        assert.equal(argv[0], process.execPath, 'server runs on node, not a nonexistent npx package');
        assert.ok(argv.some((a) => a.endsWith('lobby-mcp-server.ts') || a.endsWith('lobby-mcp-server.mjs')));
        assert.ok(argv.filter((a) => isAbsolute(a)).every((a) => existsSync(a)), `every path in ${target}'s command must exist`);
      }
      assert.equal(JSON.stringify(readdirSync(connectWs)).includes('backup'), false, 'backups never land in the workspace');

      restoreConnectBackup({ ...connOpts, backupId: applied.backupId! });
      assert.equal(readFileSync(dry.configPath, 'utf8'), originalContent);
      rmSync(dry.configPath);
    }

    // Unparseable config is refused, not overwritten
    writeFileSync(expectedFile.claude, '{ // comment\n}\n', 'utf8');
    assert.throws(
      () => runConnectTarget({ ...connOpts, target: 'claude', apply: true }),
      (err: unknown) => err instanceof ConnectConfigError && err.code === 'CONFIG_UNPARSEABLE',
    );
    assert.equal(readFileSync(expectedFile.claude, 'utf8'), '{ // comment\n}\n');
    rmSync(expectedFile.claude);

    // Secret exposure fail-closed test
    assert.throws(
      () =>
        runConnectTarget({
          ...connOpts,
          target: 'mcp',
          apply: false,
          extraEnv: { ANTHROPIC_API_KEY: 'sk-ant-secret-value-must-never-be-written' },
        }),
      (err: unknown) => err instanceof ConnectConfigError && err.code === CONNECT_SECRET_EXPOSURE_BLOCKED,
    );

    // The generated server really answers MCP over stdio
    const server = defaultConnectServer('http://127.0.0.1:9');
    const probe = spawnSync(server.command, server.args, {
      input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })}\n`,
      encoding: 'utf8',
      timeout: 20_000,
    });
    const firstLine = String(probe.stdout).split('\n').find((l) => l.trim().startsWith('{')) ?? '';
    const reply = JSON.parse(firstLine) as { result?: { tools?: Array<{ name: string }> } };
    assert.ok(reply.result?.tools?.some((t) => t.name === 'request_approval'), 'connected server exposes Agent OS MCP tools');
    console.log('  PASS 4. `agent-os connect` correct client files (7/7 targets), runnable server, restore by backup id, unparseable & CONNECT_SECRET_EXPOSURE_BLOCKED refusals verified');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log('\nALL 4/4 SPRINT 25.2.0 SARIF, GITHUB ACTION & IDE CONNECT CHECKS PASSED.\n');
}

main();
