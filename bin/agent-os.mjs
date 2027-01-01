#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Agent OS Protocol CLI entrypoint (`npx agent-os <command>` / `./bin/agent-os.mjs`).
 *
 * Commands:
 *   agent-os init [dir]       Bootstrap `.env`, gitignored training dirs, and worktree ignore entry
 *   agent-os setup [options]  Guided local LLM / API / shell & optional remote lobby setup wizard
 *   agent-os status [--json]  Canonical operator decision summary (pending decisions, stalled runs, spend/quota freshness)
 *   agent-os consult --render Bounded single-hop second-opinion consultation dry-run preview & cost cap
 *   agent-os github-action    Short-lived OIDC GitHub Action PR Steward (identity separate from write grants)
 *   agent-os doctor [--json]  Cross-platform prerequisite check + OS install recipes + local LLM discovery
 *   agent-os serve-local [options]  Start governed loopback OpenAI-compatible Local Inference Compositor (127.0.0.1:11435)
 *   agent-os doctor --x402 <url>    Preflight a paid x402/x401 endpoint before spending
 *   agent-os panel [...args]        Start Agent OS Panel + local lobby
 *   agent-os lobby [...args]        Start standalone Lobby Server
 *   agent-os relay [...args]        Start standalone Relay Server
 *   agent-os eval  [...args]        Run Skill & Model A/B Eval Harness
 *   agent-os facilitator [...args]  Start self-hosted Concordium x402 facilitator (CCD & PLT)
 *   agent-os wallet statement ...   Inspect chain/facilitator agent spend statements
 *   agent-os cmp-mcp                Start AesirX CMP MCP server (stdio JSON-RPC 2.0)
 *   agent-os demo-phase4            Start interactive Phase 4 consent & x402 browser sandbox
 *   agent-os verify-receipt <file>  Verify a signed DecisionReceipt offline against expected terms
 *   agent-os verify-delivery <file> Verify a signed Delivery Record v1.0 offline across organizations (4 verdicts)
 *   agent-os audit <export|verify>  Export or offline-verify a tamper-evident Governance Audit Bundle
 *   agent-os marketplace <sign|verify> Sign or offline-verify a Marketplace package manifest
 *   agent-os compliance <export|verify> Export or offline-verify EU AI Act / ISO 27001 / SOC 2 Evidence Packs
 *   agent-os mcp-proxy [options] -- <cmd> Zero-code governance proxy wrapping any stdio or HTTP MCP server
 *   agent-os airgap <bundle|verify> Package or verify a zero-egress air-gapped enterprise bundle
 *   agent-os acp                    Start native Agent Client Protocol (ACP) JSON-RPC 2.0 stdio server
 *   agent-os run "<task>" [--json]  Execute a governed headless task (or `agent-os run rpc` for JSONL RPC)
 *   agent-os replay <file>          Replay a recorded ExecutionTrace or .agent-os-audit.json timeline
 *   agent-os cbom [dir] [--json]    Offline CycloneDX 1.6 CBOM & quantum-risk scanner (or --mcp stdio server)
 *   agent-os soc <iocs|triage|validate-rule|msv|--mcp>  MSV-gated SOC triage & Detection-as-Code engine
 *   agent-os pay <slug-or-url|status|recover|budget>    Governed autonomous x402 payment & recovery CLI
 *   agent-os forge <hardware|export-repo|ingest|dataset|grant|capture|notebook|tune|quantize|qualify-model|train|runs|run|watch|cancel|merge|evaluate|freeze|promote|rollback>  Local LLM Forge CLI
 */

import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

function checkBinary(cmd) {
  try {
    const out = execFileSync(cmd, ['--version'], { encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim();
    return { installed: true, version: out.split(/\r?\n/)[0] };
  } catch {
    return { installed: false };
  }
}

function runDoctor(asJson) {
  let sqliteAvailable = false;
  try {
    execFileSync(process.execPath, ['-e', "import('node:sqlite').then(() => process.exit(0)).catch(() => process.exit(1))"], { stdio: 'pipe' });
    sqliteAvailable = true;
  } catch {
    sqliteAvailable = false;
  }

  const report = {
    node: process.version,
    platform: process.platform,
    git: checkBinary('git'),
    sqlite: sqliteAvailable,
    runtimes: {
      'antigravity-agy': checkBinary(process.platform === 'win32' ? 'agy.cmd' : 'agy'),
      'claude-cli': checkBinary(process.platform === 'win32' ? 'claude.cmd' : 'claude'),
      'codex-cli': checkBinary(process.platform === 'win32' ? 'codex.cmd' : 'codex'),
      'gemini-cli': checkBinary(process.platform === 'win32' ? 'gemini.cmd' : 'gemini'),
    },
    providersEnvPresent: {
      ANTHROPIC_API_KEY: Boolean(process.env.ANTHROPIC_API_KEY?.trim()),
      OPENAI_API_KEY: Boolean(process.env.OPENAI_API_KEY?.trim()),
      GEMINI_API_KEY: Boolean(process.env.GEMINI_API_KEY?.trim()),
      XAI_API_KEY: Boolean(process.env.XAI_API_KEY?.trim()),
      META_API_KEY: Boolean(process.env.META_API_KEY?.trim()),
      MODEL_API_KEY: Boolean(process.env.MODEL_API_KEY?.trim()),
    },
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log('Agent OS Protocol — Environment Doctor\n');
  console.log(`  Node.js: ${report.node} (${report.platform})`);
  console.log(`  Git:     ${report.git.installed ? `ok (${report.git.version})` : 'missing'}`);
  console.log(`  SQLite:  ${report.sqlite ? 'ok (node:sqlite WAL available)' : 'unavailable (JSON fallback)'}`);
  console.log('\nCLI Runtimes:');
  for (const [k, v] of Object.entries(report.runtimes)) {
    console.log(`  - ${k.padEnd(12)} ${v.installed ? `installed (${v.version})` : 'not found'}`);
  }
  console.log('\nBYOK Provider Env Keys (presence only):');
  for (const [k, present] of Object.entries(report.providersEnvPresent)) {
    console.log(`  - ${k.padEnd(18)} ${present ? 'set' : 'not set'}`);
  }
}

function runInit(targetDir) {
  const dir = resolve(targetDir || process.cwd());
  mkdirSync(join(dir, 'agent-os', 'training', 'skills'), { recursive: true });
  mkdirSync(join(dir, 'agent-os', 'training', 'agents'), { recursive: true });
  const envTarget = join(dir, '.env');
  const envExample = join(REPO_ROOT, '.env.example');
  let envCreated = false;
  if (!existsSync(envTarget) && existsSync(envExample)) {
    copyFileSync(envExample, envTarget);
    envCreated = true;
  }
  const giPath = join(dir, '.gitignore');
  const existingGi = existsSync(giPath) ? readFileSync(giPath, 'utf8') : '';
  const additions = [
    '.env',
    '.agent-os/worktrees/',
    '.agent-os/forge/',
    'agent-os/training/skills/',
    'agent-os/training/agents/',
    '*.sqlite',
    '*.sqlite-wal',
    '*.sqlite-shm',
  ].filter(line => !existingGi.split(/\r?\n/).some(l => l.trim() === line));
  if (additions.length > 0) {
    const prefix = existingGi && !existingGi.endsWith('\n') ? '\n' : '';
    writeFileSync(giPath, `${existingGi}${prefix}# Agent OS Protocol local state\n${additions.join('\n')}\n`, 'utf8');
  }
  console.log(JSON.stringify({ ok: true, directory: dir, envCreated, gitignoreAdded: additions }, null, 2));
}

function delegateTsx(scriptRelPath, extraArgs) {
  const child = spawn(process.execPath, [TSX_CLI, join(REPO_ROOT, scriptRelPath), ...extraArgs], {
    stdio: 'inherit',
    cwd: process.cwd(),
  });
  child.on('exit', code => process.exit(code ?? 0));
}

const [cmd, ...rest] = process.argv.slice(2);
switch (cmd) {
  case 'init':
    if (rest.includes('--framework')) {
      delegateTsx('agent-os/scripts/framework-init-cli.ts', rest);
    } else {
      runInit(rest[0]);
    }
    break;
  case 'setup':
    delegateTsx('agent-os/scripts/setup-cli.ts', ['setup', ...rest]);
    break;
  case 'status':
    delegateTsx('agent-os/scripts/status-cli.ts', rest);
    break;
  case 'consult':
    delegateTsx('agent-os/scripts/consult-cli.ts', rest);
    break;
  case 'github-action':
    delegateTsx('agent-os/scripts/oidc-action-cli.ts', rest);
    break;
  case 'doctor':
    if (rest.includes('--x402')) {
      delegateTsx('agent-os/scripts/x402-doctor-cli.ts', rest);
    } else if (rest.includes('--wag')) {
      delegateTsx('agent-os/scripts/wag-doctor-cli.ts', rest);
    } else if (rest.includes('--pqc')) {
      delegateTsx('agent-os/scripts/pqc-doctor-cli.ts', rest);
    } else if (rest.includes('--fix')) {
      delegateTsx('agent-os/scripts/doctor-fix.ts', rest);
    } else {
      delegateTsx('agent-os/scripts/setup-cli.ts', ['doctor', ...rest]);
    }
    break;
  case 'panel':
    delegateTsx('agent-os/scripts/agent-os-panel-server.ts', rest);
    break;
  case 'lobby':
    delegateTsx('packages/lobby-server/src/server.ts', rest);
    break;
  case 'relay':
    delegateTsx('packages/relay/src/relay-server.ts', rest);
    break;
  case 'eval':
    if (rest[0] === 'replay') {
      delegateTsx('agent-os/scripts/eval-replay-cli.ts', rest.slice(1));
    } else if (rest[0] === 'ablate') {
      delegateTsx('agent-os/scripts/eval-replay-cli.ts', ['ablate', ...rest.slice(1)]);
    } else if (rest[0] === 'security-recall') {
      delegateTsx('agent-os/scripts/eval-replay-cli.ts', ['security-recall', ...rest.slice(1)]);
    } else if (rest[0] === 'trial') {
      delegateTsx('agent-os/scripts/eval-replay-cli.ts', ['trial', ...rest.slice(1)]);
    } else {
      delegateTsx('agent-os/scripts/eval-runner.ts', rest);
    }
    break;
  case 'facilitator':
    delegateTsx('agent-os/scripts/x402-facilitator-cli.ts', rest);
    break;
  case 'wallet':
    if (rest[0] === 'mcp' || rest[0] === 'providers') {
      delegateTsx('agent-os/scripts/wallet-mcp-cli.ts', rest);
    } else {
      delegateTsx('agent-os/scripts/wallet-statement-cli.ts', rest);
    }
    break;
  case 'cmp-mcp':
    delegateTsx('packages/aesirx-cmp-mcp/src/mcp-server.ts', rest);
    break;
  case 'demo-phase4':
    delegateTsx('examples/phase4-cmp-showcase/server.ts', rest);
    break;
  case 'verify-receipt':
    delegateTsx('agent-os/scripts/verify-receipt-cli.ts', rest);
    break;
  case 'verify-delivery':
    delegateTsx('agent-os/scripts/verify-delivery-cli.ts', rest);
    break;
  case 'audit':
    delegateTsx('agent-os/scripts/audit-cli.ts', rest);
    break;
  case 'marketplace':
    delegateTsx('agent-os/scripts/marketplace-cli.ts', rest);
    break;
  case 'compliance':
    delegateTsx('agent-os/scripts/compliance-cli.ts', rest);
    break;
  case 'mcp-proxy':
    delegateTsx('agent-os/scripts/mcp-proxy-cli.ts', rest);
    break;
  case 'sandbox':
    delegateTsx('agent-os/scripts/sandbox-cli.ts', rest);
    break;
  case 'wrap':
    delegateTsx('agent-os/scripts/wrap-cli.ts', rest);
    break;
  case 'scan':
    delegateTsx('agent-os/scripts/scan-cli.ts', rest);
    break;
  case 'airgap':
    delegateTsx('agent-os/scripts/airgap-cli.ts', rest);
    break;
  case 'acp':
    delegateTsx('agent-os/scripts/run-cli.ts', ['acp', ...rest]);
    break;
  case 'run':
    delegateTsx('agent-os/scripts/run-cli.ts', ['run', ...rest]);
    break;
  case 'replay':
    delegateTsx('agent-os/scripts/run-cli.ts', ['replay', ...rest]);
    break;
  case 'install':
    delegateTsx('agent-os/scripts/capability-packs-cli.ts', ['install', ...rest]);
    break;
  case 'list':
    delegateTsx('agent-os/scripts/capability-packs-cli.ts', ['list', ...rest]);
    break;
  case 'remove':
    delegateTsx('agent-os/scripts/capability-packs-cli.ts', ['remove', ...rest]);
    break;
  case 'models':
    delegateTsx('agent-os/scripts/capability-packs-cli.ts', ['models', ...rest]);
    break;
  case 'serve-local':
    delegateTsx('agent-os/scripts/serve-local-cli.ts', rest);
    break;
  case 'harness':
    delegateTsx('agent-os/scripts/harness-audit-cli.ts', rest);
    break;
  case 'concordium':
    delegateTsx('agent-os/scripts/concordium-contract-cli.ts', rest);
    break;
  case 'roster':
    delegateTsx('agent-os/scripts/roster-audit-cli.ts', rest);
    break;
  case 'policy':
    if (rest[0] === 'compile') {
      delegateTsx('agent-os/scripts/v4-cli.ts', ['policy-compile', ...rest.slice(1)]);
    } else {
      delegateTsx('agent-os/scripts/policy-simulate-cli.ts', rest);
    }
    break;
  case 'passport':
    delegateTsx('agent-os/scripts/v4-cli.ts', ['passport', ...rest]);
    break;
  case 'redteam':
    delegateTsx('agent-os/scripts/v4-cli.ts', ['redteam', ...rest]);
    break;
  case 'quickstart':
    delegateTsx('agent-os/scripts/v4-cli.ts', ['quickstart', ...rest]);
    break;
  case 'compose':
    delegateTsx('agent-os/scripts/team-compose-cli.ts', rest);
    break;
  case 'connect':
    delegateTsx('agent-os/scripts/connect-cli.ts', rest);
    break;
  case 'memory':
    delegateTsx('agent-os/scripts/memory-compact-cli.ts', rest);
    break;
  case 'watch':
    delegateTsx('agent-os/scripts/watch-cli.ts', rest);
    break;
  case 'cbom':
    delegateTsx('agent-os/scripts/cbom-cli.ts', rest);
    break;
  case 'soc':
    delegateTsx('agent-os/scripts/soc-cli.ts', rest);
    break;
  case 'commerce':
    delegateTsx('agent-os/scripts/commerce-mcp-cli.ts', rest);
    break;
  case 'pay':
    delegateTsx('agent-os/scripts/pay-cli.ts', rest);
    break;
  case 'forge':
    delegateTsx('agent-os/scripts/forge-cli.ts', rest);
    break;
  case 'migrate':
    delegateTsx('agent-os/scripts/migrate-cli.ts', rest);
    break;
  default:
    console.log('Usage: agent-os <init|setup|status|consult|doctor|serve-local|panel|lobby|relay|sandbox|wrap|scan|migrate|eval|facilitator|wallet|commerce|pay|forge|cmp-mcp|mcp-proxy|airgap|acp|run|replay|install|list|remove|models|harness|concordium|roster|policy|compose|connect|memory|cbom|soc|demo-phase4|verify-receipt|verify-delivery|audit|marketplace|compliance> [options]');
    process.exit(cmd === '--help' || cmd === '-h' || !cmd ? 0 : 1);
}
