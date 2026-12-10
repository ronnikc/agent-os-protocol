// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 24.1.0 (`AO-24B`) Verification Gate:
 * Deterministic Roster Quality Auditor (`agent-os roster audit`) & Catalog Sync (`--check`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROSTER_DANGLING_SKILL_REF_CODE,
  ROSTER_EXCESSIVE_OVERLAP_CODE,
  ROSTER_ORPHAN_SKILL_CODE,
  ROSTER_UNKNOWN_PRESET_AGENT_CODE,
  auditAgentRoster,
  routeTaskAcrossRoster,
} from '@agent-os-protocol/protocol-core';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  console.log(`  PASS ${name}`);
}

function writeFixtureWorkspace(baseDir: string, spec: {
  agents: Record<string, string>;
  skills: Record<string, string>;
  presets: Record<string, { name: string; agents: string[] }>;
}): void {
  const agentsDir = join(baseDir, 'agent-os', 'sub-agents', 'agents');
  const skillsDir = join(baseDir, 'agent-os', 'sub-agents', 'skills');
  const panelDir = join(baseDir, 'agent-os-panel');
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(panelDir, { recursive: true });
  for (const [slug, body] of Object.entries(spec.agents)) {
    writeFileSync(join(agentsDir, `${slug}.md`), body, 'utf8');
  }
  for (const [slug, body] of Object.entries(spec.skills)) {
    mkdirSync(join(skillsDir, slug), { recursive: true });
    writeFileSync(join(skillsDir, slug, 'SKILL.md'), body, 'utf8');
  }
  writeFileSync(join(panelDir, 'presets.json'), JSON.stringify(spec.presets, null, 2), 'utf8');
}

async function main(): Promise<void> {
  console.log('\nSprint 24.1.0 — Roster Quality Auditor & Automated Catalog Sync (AO-24B)\n');
  const tempDir = mkdtempSync(join(tmpdir(), 'agent-os-roster-audit-'));

  try {
    await check('1. Live shipped repository passes auditAgentRoster() with 0 violations and deterministic SHA-256', () => {
      const report1 = auditAgentRoster({ rootDir: REPO_ROOT, maxJaccardOverlap: 0.55 });
      const report2 = auditAgentRoster({ rootDir: REPO_ROOT, maxJaccardOverlap: 0.55 });
      assert.equal(report1.ok, true, `Unexpected violations: ${JSON.stringify(report1.violations)}`);
      assert.ok(report1.agentCount >= 75, `Expected >= 75 agents, got ${report1.agentCount}`);
      assert.ok(report1.skillCount >= 99, `Expected >= 99 skills, got ${report1.skillCount}`);
      assert.equal(report1.rosterAuditSha256, report2.rosterAuditSha256);
      assert.equal(report1.rosterAuditSha256.length, 64);

      // Verify IDF router routes Concordium contract query directly to concordium-smart-contract-engineer
      const routed = routeTaskAcrossRoster(
        'Scaffold a concordium-std CIS-2 WASM smart contract with Serial ABI encoders',
        report1.agents,
        3,
      );
      assert.equal(routed[0]?.slug, 'concordium-smart-contract-engineer');
    });

    await check('2. Fail-closed violation detection: dangling skill ref, orphan skill, duplicate overlap & unknown preset', () => {
      const badDir = join(tempDir, 'bad-roster');
      writeFixtureWorkspace(badDir, {
        agents: {
          'alpha-specialist': [
            'Title: Alpha Specialist',
            'Keywords: alpha, widgets, telemetry, pipeline, orchestration',
            'Scope: Build alpha widgets telemetry pipeline orchestration modules',
            '## Available Skills',
            '| `known-skill` | ok |',
            '| `ghost-missing-skill` | broken |',
          ].join('\n'),
          'alpha-clone': [
            'Title: Alpha Clone',
            'Keywords: alpha, widgets, telemetry, pipeline, orchestration',
            'Scope: Build alpha widgets telemetry pipeline orchestration modules',
            '## Available Skills',
            '| `known-skill` | ok |',
          ].join('\n'),
        },
        skills: {
          'known-skill': 'Title: Known Skill\nKeywords: known\nAgents: alpha-specialist\n',
          'orphan-skill': 'Title: Orphan Skill\nKeywords: orphan\n',
        },
        presets: {
          'broken-preset': { name: 'Broken', agents: ['alpha-specialist', 'nonexistent-agent'] },
        },
      });

      const res = auditAgentRoster({ rootDir: badDir, maxJaccardOverlap: 0.55 });
      assert.equal(res.ok, false);
      const codes = new Set(res.violations.map((v) => v.code));
      assert.ok(codes.has(ROSTER_DANGLING_SKILL_REF_CODE), 'Missing ROSTER_DANGLING_SKILL_REF');
      assert.ok(codes.has(ROSTER_ORPHAN_SKILL_CODE), 'Missing ROSTER_ORPHAN_SKILL');
      assert.ok(codes.has(ROSTER_EXCESSIVE_OVERLAP_CODE), 'Missing ROSTER_EXCESSIVE_OVERLAP');
      assert.ok(codes.has(ROSTER_UNKNOWN_PRESET_AGENT_CODE), 'Missing ROSTER_UNKNOWN_PRESET_AGENT');
    });

    await check('3. CLI `agent-os roster audit --json` and `sync-roster-catalog.mjs --check` pass with 0 drift', () => {
      const cliOut = execFileSync(
        process.execPath,
        [TSX_CLI, join(REPO_ROOT, 'agent-os', 'scripts', 'roster-audit-cli.ts'), 'audit', '--json'],
        { encoding: 'utf8', windowsHide: true },
      );
      const cliJson = JSON.parse(cliOut);
      assert.equal(cliJson.ok, true);
      assert.equal(cliJson.violations.length, 0);

      const syncOut = execFileSync(
        process.execPath,
        [join(REPO_ROOT, 'scripts', 'sync-roster-catalog.mjs'), '--check'],
        { encoding: 'utf8', windowsHide: true },
      );
      assert.ok(syncOut.includes('0 drift'));
    });

    console.log('\nALL 3/3 SPRINT 24.1.0 ROSTER QUALITY AUDITOR CHECKS PASSED.\n');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-roster-auditor failed:', err);
  process.exit(1);
});
