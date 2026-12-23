// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verification Gate — Offline CycloneDX 1.6 CBOM Scanner (`agent-os cbom`),
 * Read-Only CBOM MCP Server (`CbomMcpServer`), and 122x122x23 PQC Roster Expansion.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CbomMcpServer, renderCbomSarif, scanWorkspaceForCbom } from '@agent-os-protocol/pq-crypto';
import { auditAgentRoster, routeTaskAcrossRoster } from '@agent-os-protocol/protocol-core';

const NEW_PQC_AGENTS = [
  'crypto-asset-discovery-auditor',
  'pqc-pki-and-tls-migration-architect',
];

const NEW_PQC_SKILLS = [
  'cbom-discovery-and-quantum-risk-inventory',
  'pqc-tls-pki-and-crypto-agility-migration',
];

async function main(): Promise<void> {
  console.log('\n=== CycloneDX 1.6 CBOM Scanner, MCP Server & 122x122x23 PQC Roster Gate ===');
  const root = process.cwd();
  const tempDir = mkdtempSync(join(tmpdir(), 'agent-os-cbom-'));

  try {
    // 1. Offline CycloneDX 1.6 CBOM scanner on synthetic fixture workspace
    const fixtureDir = join(tempDir, 'sample-repo');
    mkdirSync(join(fixtureDir, 'src'), { recursive: true });
    mkdirSync(join(fixtureDir, 'infra'), { recursive: true });
    mkdirSync(join(fixtureDir, 'certs'), { recursive: true });
    mkdirSync(join(fixtureDir, 'node_modules', 'ignored-pkg'), { recursive: true });

    const fakeSecretLine = 'FAKE_PRIVATE_KEY_BODY_MUST_NEVER_LEAK_987654321';
    writeFileSync(
      join(fixtureDir, 'src', 'auth.ts'),
      [
        "import { createHash, generateKeyPairSync } from 'node:crypto';",
        "export const legacyHash = createHash('sha1').update('test').digest('hex');",
        "export const rsaKp = generateKeyPairSync('rsa', { modulusLength: 2048 });",
        "export const ecCurve = 'prime256v1';",
        "export const pqHybrid = 'ML-DSA-65 + ML-KEM-768 + SLH-DSA-SHA2-128s + AES-256-GCM';",
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(fixtureDir, 'infra', 'nginx.conf'),
      'ssl_protocols TLSv1.1 TLSv1.3;\nssl_ecdh_curve X25519MLKEM768;\n',
      'utf8',
    );
    writeFileSync(
      join(fixtureDir, 'certs', 'dev.pem'),
      `-----BEGIN PRIVATE KEY-----\n${fakeSecretLine}\n-----END PRIVATE KEY-----\n`,
      'utf8',
    );
    writeFileSync(join(fixtureDir, 'src', 'image.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    writeFileSync(join(fixtureDir, 'node_modules', 'ignored-pkg', 'index.js'), "createHash('md5')", 'utf8');

    const scan1 = scanWorkspaceForCbom({ rootDir: fixtureDir });
    const scan2 = scanWorkspaceForCbom({ rootDir: fixtureDir });

    assert.equal(scan1.cbom.bomFormat, 'CycloneDX');
    assert.equal(scan1.cbom.specVersion, '1.6');
    assert.equal(scan1.cbomSha256, scan2.cbomSha256, 'CBOM digest must be deterministic');
    assert.equal(scan1.summary.filesScanned, 3, `Expected 3 scanned files, got ${scan1.summary.filesScanned}`);
    assert.ok(scan1.summary.countsByRisk.critical >= 3, 'Expected RSA, SHA-1, and TLS 1.1 critical findings');
    assert.ok(scan1.summary.countsByRisk.high >= 1, 'Expected prime256v1 high finding');
    assert.ok(scan1.summary.hasHybridOrPqc, 'Expected ML-KEM-768 / ML-DSA-65 / SLH-DSA recognition');
    assert.ok(
      scan1.skippedFiles.some((s) => s.reason === 'ignored-dir' && s.path === 'node_modules'),
      'Skipped node_modules must be recorded in coverage accounting',
    );
    assert.ok(
      scan1.skippedFiles.some((s) => s.reason === 'binary-or-unsupported-ext' && s.path.endsWith('image.bin')),
      'Skipped binary file must be recorded in coverage accounting',
    );

    // Zero private-key leakage invariant
    const serialized = JSON.stringify(scan1);
    assert.ok(!serialized.includes(fakeSecretLine), 'CBOM output must NEVER contain PEM body or private key material');

    // SARIF 2.1.0 export
    const sarif = renderCbomSarif(scan1) as { version: string; runs: Array<{ results: unknown[] }> };
    assert.equal(sarif.version, '2.1.0');
    assert.ok(sarif.runs[0]!.results.length >= 4, 'SARIF must include all vulnerable findings');
    console.log(
      `  [PASS] CycloneDX 1.6 CBOM scanner verified (readiness=${scan1.summary.quantumReadinessScore}/100, sha=${scan1.cbomSha256.slice(0, 12)}, 0 secret leaks)`,
    );

    // 2. Precision & Noise Reduction Verification (allowlist, inline ignore, comments, public PEMs, lockfiles)
    const precisionDir = join(tempDir, 'precision-repo');
    mkdirSync(join(precisionDir, 'src'), { recursive: true });
    mkdirSync(join(precisionDir, 'vectors'), { recursive: true });

    writeFileSync(
      join(precisionDir, '.agent-os-cbom-allow.json'),
      JSON.stringify(
        {
          allow: [
            {
              ruleId: 'CBOM-BROKEN-HASH-MD5-SHA1',
              path: 'src/git-blob.ts',
              line: 4,
              reason: 'Git blob object SHA-1 required by GitHub Contents API',
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );
    writeFileSync(
      join(precisionDir, 'src', 'git-blob.ts'),
      [
        "import { createHash } from 'node:crypto';",
        "// Comment mentioning secp256k1 key decoding must NOT trigger a finding",
        "/* Multi-line comment mentioning prime256v1 and RSA-OAEP must NOT trigger */",
        "export const gitBlobSha = (b: Buffer) => createHash('sha1').update(`blob ${b.length}\\0`).update(b).digest('hex');",
        "// cbom-ignore: CBOM-BROKEN-HASH-MD5-SHA1 reason='Non-security short bucket id'",
        "export const bucketId = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 8);",
        "// Trailing comment mentioning secp256k1 should be stripped too",
        "export const apiUrl = 'https://example.com/v1'; // secp256k1 note",
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(precisionDir, 'src', 'unjustified-ignore.ts'),
      [
        "// cbom-ignore: CBOM-BROKEN-HASH-MD5-SHA1",
        "export const bad = createHash('md5').update('x').digest('hex');",
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(precisionDir, 'vectors', 'conformance-pub.pem'),
      '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAexamplepublickeybytes\n-----END PUBLIC KEY-----\n' +
        '-----BEGIN RSA PUBLIC KEY-----\nMIIBCgKCAQEAexample\n-----END RSA PUBLIC KEY-----\n' +
        '-----BEGIN EC PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQc=\n-----END EC PUBLIC KEY-----\n',
      'utf8',
    );
    writeFileSync(
      join(precisionDir, 'package-lock.json'),
      JSON.stringify({ packages: { 'node_modules/secp256k1': { version: '5.0.0' } } }),
      'utf8',
    );
    writeFileSync(join(precisionDir, 'Cargo.lock'), 'name = "ed25519_dalek"\n', 'utf8');

    const precScan = scanWorkspaceForCbom({ rootDir: precisionDir });
    assert.equal(precScan.findings.length, 1, `Expected ONLY the unjustified md5 finding, got: ${JSON.stringify(precScan.findings)}`);
    assert.equal(precScan.findings[0]?.file, 'src/unjustified-ignore.ts');
    assert.equal(precScan.findings[0]?.ruleId, 'CBOM-BROKEN-HASH-MD5-SHA1');
    assert.equal(precScan.suppressedFindings.length, 2, `Expected 2 suppressed findings, got ${precScan.suppressedFindings.length}`);
    assert.ok(
      precScan.suppressedFindings.some((s) => s.suppressionSource === 'allowlist' && s.file === 'src/git-blob.ts'),
      'Allowlist suppression must be recorded transparently',
    );
    assert.ok(
      precScan.suppressedFindings.some((s) => s.suppressionSource === 'inline-comment' && s.suppressionReason.includes('bucket')),
      'Inline reason-backed suppression must be recorded transparently',
    );
    assert.ok(
      precScan.skippedFiles.some((s) => s.path === 'package-lock.json' && s.reason === 'lockfile'),
      'package-lock.json must be skipped with reason=lockfile',
    );
    assert.ok(
      precScan.skippedFiles.some((s) => s.path === 'Cargo.lock' && s.reason === 'lockfile'),
      'Cargo.lock must be skipped with reason=lockfile',
    );
    // Opt-in includePublicKeyPems should surface public PEMs when requested
    const pubOptIn = scanWorkspaceForCbom({ rootDir: precisionDir, includePublicKeyPems: true });
    assert.ok(
      pubOptIn.findings.some((f) => f.ruleId === 'CBOM-X509-PUBLIC-PEM' && f.file === 'vectors/conformance-pub.pem'),
      'includePublicKeyPems=true should inventory public key PEMs when explicitly requested',
    );
    console.log(
      '  [PASS] Precision fixes verified (allowlist, reason-required inline ignore, comment stripping, public-PEM skip & lockfile skip)',
    );

    // 3. Read-only CBOM MCP server + fail-closed path-traversal guard
    const mcp = new CbomMcpServer(fixtureDir);
    const listRes = mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = (listRes.result as { tools: Array<{ name: string }> }).tools;
    assert.ok(tools.some((t) => t.name === 'cbom_scan_workspace'));
    assert.ok(tools.some((t) => t.name === 'cbom_summarize_quantum_risk'));

    const callRes = mcp.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'cbom_scan_workspace', arguments: { subpath: 'src', include_sarif: true } },
    });
    assert.equal(callRes.error, undefined);
    const mcpText = (callRes.result as { content: Array<{ text: string }> }).content[0]!.text;
    const mcpParsed = JSON.parse(mcpText) as { cbom: { specVersion: string }; sarif: { version: string } };
    assert.equal(mcpParsed.cbom.specVersion, '1.6');
    assert.equal(mcpParsed.sarif.version, '2.1.0');

    const escapeRes = mcp.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'cbom_scan_workspace', arguments: { subpath: '..' } },
    });
    assert.ok(escapeRes.error?.message.includes('CBOM_PATH_TRAVERSAL_BLOCKED'), 'MCP server must block path traversal');
    console.log('  [PASS] CbomMcpServer JSON-RPC tools & fail-closed path-traversal guard verified');

    // 3. Live CLI execution (`agent-os cbom --json`)
    const tsxCli = join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const cliJson = execFileSync(
      process.execPath,
      [tsxCli, join(root, 'agent-os', 'scripts', 'cbom-cli.ts'), fixtureDir, '--json'],
      { encoding: 'utf8', windowsHide: true },
    );
    const parsedCli = JSON.parse(cliJson) as { cbomSha256: string; cbom: { specVersion: string } };
    assert.equal(parsedCli.cbomSha256, scan1.cbomSha256);
    assert.equal(parsedCli.cbom.specVersion, '1.6');
    console.log('  [PASS] Live `agent-os cbom --json` CLI verified');

    // 4. 122x122x23 Roster Audit, Zero-Drift Catalog Sync & SmartDispatch-122 Precision
    const audit = auditAgentRoster({ rootDir: root, maxJaccardOverlap: 0.55 });
    assert.equal(audit.ok, true, `Roster violations: ${JSON.stringify(audit.violations)}`);
    assert.ok(audit.agentCount >= 122, `Expected >= 122 agents, got ${audit.agentCount}`);
    assert.ok(audit.skillCount >= 122, `Expected >= 122 skills, got ${audit.skillCount}`);
    assert.ok(audit.presetCount >= 23, `Expected >= 23 presets, got ${audit.presetCount}`);

    const agentSlugs = new Set(audit.agents.map((a) => a.slug));
    const skillSlugs = new Set(audit.skills.map((s) => s.slug));
    for (const slug of NEW_PQC_AGENTS) assert.ok(agentSlugs.has(slug), `Missing agent: ${slug}`);
    for (const slug of NEW_PQC_SKILLS) assert.ok(skillSlugs.has(slug), `Missing skill: ${slug}`);

    const presets = JSON.parse(readFileSync(join(root, 'agent-os/sub-agents/presets.json'), 'utf8')) as Record<string, unknown>;
    assert.ok(presets['pqc-transition-and-cbom-squad'], 'Missing pqc-transition-and-cbom-squad preset');

    const syncCheck = execFileSync(process.execPath, [join(root, 'scripts/sync-roster-catalog.mjs'), '--check'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.ok(syncCheck.includes('0 drift'), `Catalog drift detected: ${syncCheck}`);

    // Direct SmartDispatch routing for both new PQC specialists + full 122-agent precision
    const r1 = routeTaskAcrossRoster(
      'Run offline CADI CycloneDX 1.6 CBOM discovery to score HNDL quantum risk and export crypto SARIF',
      audit.agents,
      3,
    );
    assert.equal(r1[0]?.slug, 'crypto-asset-discovery-auditor', `Expected crypto-asset-discovery-auditor, got ${r1[0]?.slug}`);

    const r2 = routeTaskAcrossRoster(
      'Migrate TLS 1.3 X25519MLKEM768, SSH PQC KEX, mTLS, and hybrid Catalyst X.509 certificates with HSM key rotation',
      audit.agents,
      3,
    );
    assert.equal(
      r2[0]?.slug,
      'pqc-pki-and-tls-migration-architect',
      `Expected pqc-pki-and-tls-migration-architect, got ${r2[0]?.slug}`,
    );

    let top1 = 0;
    let top3 = 0;
    for (const a of audit.agents) {
      const prompt = `Execute ${a.title} task: ${a.scope}. Keywords: ${a.keywords.slice(0, 4).join(', ')}.`;
      const ranked = routeTaskAcrossRoster(prompt, audit.agents, 3);
      if (ranked[0]?.slug === a.slug) top1 += 1;
      if (ranked.some((r) => r.slug === a.slug)) top3 += 1;
    }
    const top1Pct = (top1 / audit.agents.length) * 100;
    const top3Pct = (top3 / audit.agents.length) * 100;
    assert.ok(top1Pct >= 95, `SmartDispatch-122 top-1 ${top1Pct.toFixed(1)}% < 95%`);
    assert.ok(top3Pct >= 98, `SmartDispatch-122 top-3 ${top3Pct.toFixed(1)}% < 98%`);
    console.log(
      `  [PASS] 122x122x23 Roster audited (0 violations, maxOverlap=${audit.maxObservedOverlap?.jaccard}, 0 drift, top1=${top1Pct.toFixed(1)}%, top3=${top3Pct.toFixed(1)}%)`,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[verify-cbom-and-pqc-pack] FAILED:', err);
  process.exit(1);
});
