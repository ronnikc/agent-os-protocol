// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verification Gate: MSV-Gated SOC Triage, Offline Detection-as-Code Engine,
 * `SocMcpServer`, `agent-os soc` CLI, and `124 × 124 × 24` Blue-Team Roster Pack.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DEFAULT_SOC_READONLY_MSV,
  MSV_ATTENUATION_VIOLATION_CODE,
  MSV_TOOL_DISABLED_CODE,
  SOC_CONTAINMENT_RECEIPT_REQUIRED_CODE,
  assertMsvAttenuation,
  auditAgentRoster,
  buildDetectionExceptionDiff,
  buildSocTriageCase,
  detectCoverageAndRunbookGaps,
  evaluateSocToolAuthorization,
  extractAndDefangIocs,
  parseMcpSkillVector,
  routeTaskAcrossRoster,
  validateDetectionRule,
} from '@agent-os-protocol/protocol-core';
import { SocMcpServer } from '@agent-os/adapters';

const NEW_SOC_AGENTS = ['soc-triage-and-cti-analyst', 'detection-engineering-architect'] as const;
const NEW_SOC_SKILLS = ['soc-alert-triage-ioc-and-case-response', 'detection-as-code-and-siem-rule-engineering'] as const;

async function main(): Promise<void> {
  const root = resolve(process.cwd());
  console.log('\n=== MSV Capability Vector, SOC Triage & DaC Engine, MCP Server & 124x124x24 Roster Gate ===');

  // 1. MCP Skill Vector (MSV) parsing, canonicalization, strict attenuation & receipt gate
  const parent = parseMcpSkillVector(DEFAULT_SOC_READONLY_MSV);
  assert.equal(parent.groups.SIEM, true);
  assert.equal(parent.groups.EDR, false);
  assert.equal(parent.canonical, DEFAULT_SOC_READONLY_MSV);

  const narrowedChild = parseMcpSkillVector('MSV:1/SIEM:Y/EDR:N/CTI:Y/CASE:N/DAC:Y/NET:N/KB:Y/ENG:N/RB:Y/CBOM:N');
  assert.equal(assertMsvAttenuation(parent, narrowedChild).ok, true, 'Narrowed child MSV must be allowed');

  const widenedChild = parseMcpSkillVector('MSV:1/SIEM:Y/EDR:Y/CTI:Y/CASE:Y/DAC:Y/NET:N/KB:Y/ENG:N/RB:Y/CBOM:Y');
  const widenRes = assertMsvAttenuation(parent, widenedChild);
  assert.equal(widenRes.ok, false, 'Widened child MSV (EDR:N -> Y) must fail closed');
  if (!widenRes.ok) assert.equal(widenRes.code, MSV_ATTENUATION_VIOLATION_CODE);

  // Containment tool fails closed even when EDR:Y unless DecisionReceipt digest is supplied
  const edrEnabled = parseMcpSkillVector('MSV:1/SIEM:Y/EDR:Y/CTI:Y/CASE:Y/DAC:Y/NET:N/KB:Y/ENG:N/RB:Y/CBOM:Y');
  const noReceipt = evaluateSocToolAuthorization({ vector: edrEnabled, toolName: 'isolate_endpoint' });
  assert.equal(noReceipt.allowed, false);
  if (!noReceipt.allowed) assert.equal(noReceipt.code, SOC_CONTAINMENT_RECEIPT_REQUIRED_CODE);

  const withReceipt = evaluateSocToolAuthorization({
    vector: edrEnabled,
    toolName: 'isolate_endpoint',
    verifiedReceiptDigest: 'sha256:aabbccddeeff00112233445566778899',
  });
  assert.equal(withReceipt.allowed, true);
  console.log('  [PASS] MSV parsing, canonical SHA-256, delegation attenuation & fail-closed containment receipt gate');

  // 2. Deterministic IOC extraction, defanging, secret scrubbing & SOC1/SOC2 triage
  const sampleLog =
    'Suspicious login from 203.0.113.45 to internal 10.0.4.12 fetching https://evil-c2.example.com/dropper.bin ' +
    'sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 CVE-2026-1337 ' +
    'alice@corp.example sk-proj-SECRETKEYSHOULDBEREDACTED123456';
  const iocs = extractAndDefangIocs(sampleLog);
  assert.equal(iocs.ipv4.find((i) => i.value === '203.0.113.45')?.scope, 'public');
  assert.equal(iocs.ipv4.find((i) => i.value === '10.0.4.12')?.scope, 'private_rfc1918');
  assert.equal(iocs.urls[0]?.defanged, 'hxxps://evil-c2[.]example[.]com/dropper[.]bin');
  assert.deepEqual(iocs.cves, ['CVE-2026-1337']);
  assert.equal(iocs.sha256.length, 1);
  assert.ok(!JSON.stringify(iocs).includes('SECRETKEYSHOULDBEREDACTED'), 'Secrets must be scrubbed');

  const triage = buildSocTriageCase({
    alertId: 'alrt-4401',
    title: 'Impossible Travel Suspicious Login',
    severity: 'high',
    user: 'alice@corp.example',
    host: 'workstation-eu-09',
    sourceIp: '203.0.113.45',
    mitreTechniques: ['T1078'],
    suspiciousLogin: true,
    rawLog: sampleLog,
  });
  assert.equal(triage.assignedTier, 'soc2');
  assert.equal(triage.recommendedDisposition, 'request_user_verification');
  assert.ok(triage.isThisYouCard?.question.includes('203[.]0[.]113[.]45'));
  assert.ok(triage.pendingContainmentActions.every((a) => a.requiresDecisionReceipt && a.blockCode === SOC_CONTAINMENT_RECEIPT_REQUIRED_CODE));
  console.log('  [PASS] Deterministic IOC extractor/defanger, secret scrubbing & SOC triage with "Is this you?" card');

  // 3. Offline Detection-as-Code validation (Elastic JSON & Sigma YAML), Exception Diff & Coverage/Runbook Gaps
  const validElastic = JSON.stringify({
    rule_id: 'dac-elastic-001',
    name: 'Suspicious Encoded PowerShell Execution',
    description: 'Detects base64-encoded PowerShell execution (MITRE T1059.001).',
    severity: 'high',
    query: 'process.name: "powershell.exe" and process.args: "*-enc*"',
  });
  const elasticRes = validateDetectionRule(validElastic, 'elastic-json');
  assert.equal(elasticRes.valid, true);
  assert.deepEqual(elasticRes.mitreTechniques, ['T1059.001']);

  const badWildcard = validateDetectionRule(
    JSON.stringify({ rule_id: 'bad-1', name: 'Bad', description: 'Wildcard', severity: 'low', query: '*:*' }),
    'elastic-json',
  );
  assert.equal(badWildcard.valid, false, 'Wildcard-only query must fail validation');

  const validSigma = [
    'title: Suspicious Certutil Download',
    'id: 11111111-2222-3333-4444-555555555555',
    'level: high',
    'tags:',
    '  - attack.t1105',
    'logsource:',
    '  category: process_creation',
    'detection:',
    '  selection:',
    '    Image|endswith: certutil.exe',
    '  condition: selection',
  ].join('\n');
  const sigmaRes = validateDetectionRule(validSigma, 'sigma-yaml');
  assert.equal(sigmaRes.valid, true);
  assert.deepEqual(sigmaRes.mitreTechniques, ['T1105']);

  const diff = buildDetectionExceptionDiff(validElastic, {
    id: 'exc-ci-runner',
    name: 'Exclude signed CI runner',
    description: 'Exclude build service account',
    field: 'user.name',
    operator: 'included',
    value: 'svc-ci-runner',
  });
  assert.notEqual(diff.beforeSha256, diff.afterSha256);
  assert.equal(diff.requiresDecisionReceiptToApply, true);

  const gaps = detectCoverageAndRunbookGaps({
    alertType: 'Kerberoasting Ticket Flood',
    mitreTechniques: ['T1558.003', 'T1059.001'],
    existingRuleMitreTechniques: ['T1059.001'],
    existingSkillSlugs: ['soc-alert-triage-ioc-and-case-response'],
  });
  assert.equal(gaps.visibilityGapDetected, true);
  assert.deepEqual(gaps.uncoveredMitreTechniques, ['T1558.003']);
  assert.equal(gaps.runbookGapDetected, true);
  assert.equal(gaps.suggestedSkillProposal?.requiresTestBeforeAdmit, true);
  console.log('  [PASS] Detection-as-Code validator (Elastic/Sigma), non-mutating exception diff & coverage/runbook gaps');

  // 4. MSV-Gated SocMcpServer JSON-RPC 2.0 + `agent-os soc` CLI
  const readonlyServer = new SocMcpServer({ msv: DEFAULT_SOC_READONLY_MSV });
  const listResp = readonlyServer.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const listedNames = ((listResp.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
  assert.ok(listedNames.includes('soc_extract_iocs'));
  assert.ok(!listedNames.includes('isolate_endpoint'), 'EDR:N hides isolate_endpoint from tools/list');

  const blockedMsvCall = readonlyServer.handleRequest({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'isolate_endpoint', arguments: { host: 'srv-01' } },
  });
  assert.ok(blockedMsvCall.error?.message.includes(MSV_TOOL_DISABLED_CODE));

  const edrServer = new SocMcpServer({ msv: edrEnabled });
  const blockedReceiptCall = edrServer.handleRequest({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'isolate_endpoint', arguments: { host: 'srv-01' } },
  });
  assert.ok(blockedReceiptCall.error?.message.includes(SOC_CONTAINMENT_RECEIPT_REQUIRED_CODE));

  const okIocCall = readonlyServer.handleRequest({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'soc_extract_iocs', arguments: { raw_text: 'Alert IP 198.51.100.7' } },
  });
  assert.ok(!okIocCall.error);
  const cliMsv = execFileSync(
    process.execPath,
    [join(root, 'bin/agent-os.mjs'), 'soc', 'msv', DEFAULT_SOC_READONLY_MSV, '--json'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal((JSON.parse(cliMsv) as { parsed: { canonical: string } }).parsed.canonical, DEFAULT_SOC_READONLY_MSV);
  console.log('  [PASS] MSV-gated SocMcpServer JSON-RPC 2.0 & `agent-os soc` CLI verified');

  // 5. >=135x135x28 Roster Audit, Zero-Drift Catalog Sync & SmartDispatch Precision
  const audit = auditAgentRoster({ rootDir: root, maxJaccardOverlap: 0.55 });
  assert.equal(audit.ok, true, `Roster violations: ${JSON.stringify(audit.violations)}`);
  assert.ok(audit.agentCount >= 135, `Expected >= 135 agents, got ${audit.agentCount}`);
  assert.ok(audit.skillCount >= 135, `Expected >= 135 skills, got ${audit.skillCount}`);
  assert.ok(audit.presetCount >= 28, `Expected >= 28 presets, got ${audit.presetCount}`);

  const agentSlugs = new Set(audit.agents.map((a) => a.slug));
  const skillSlugs = new Set(audit.skills.map((s) => s.slug));
  for (const slug of NEW_SOC_AGENTS) assert.ok(agentSlugs.has(slug), `Missing agent: ${slug}`);
  for (const slug of NEW_SOC_SKILLS) assert.ok(skillSlugs.has(slug), `Missing skill: ${slug}`);
  for (const slug of [
    'walletconnect-multichain-agent-architect',
    'personal-agent-commerce-engineer',
    'solana-onchain-policy-and-multisig-auditor',
    'harness-reliability-and-recovery-engineer',
    'x402-merchant-and-marketplace-architect',
    'thread-workbench-and-commerce-mcp-engineer',
    'spend-control-and-order-engine-architect',
    'hosted-treasury-and-payout-security-engineer',
    'isolated-browser-wallet-signer-engineer',
    'x402-delivery-recovery-and-lifecycle-auditor',
  ]) {
    assert.ok(agentSlugs.has(slug), `Missing specialist agent: ${slug}`);
  }
  for (const slug of [
    'walletconnect-caip397-and-multichain-agent-wallets',
    'personal-agent-launcher-and-5-tool-commerce',
    'solana-fizzl-limits-merkle-and-squads-v4',
    'agent-harness-reliability-streams-and-idempotency',
    'x402-service-merchant-and-marketplace',
    'thread-workbench-and-commerce-mcp-apps',
    'authoritative-spend-control-and-order-engine',
    'isolated-treasury-signer-and-hosted-ledger',
    'isolated-origin-browser-wallet-vault',
    'x402-delivery-recovery-and-crash-reconciliation',
  ]) {
    assert.ok(skillSlugs.has(slug), `Missing bundled skill: ${slug}`);
  }

  const presets = JSON.parse(readFileSync(join(root, 'agent-os/sub-agents/presets.json'), 'utf8')) as Record<string, unknown>;
  assert.ok(presets['autonomous-soc-blue-team'], 'Missing autonomous-soc-blue-team preset');
  assert.ok(presets['personal-commerce-and-multiwallet-launch'], 'Missing personal-commerce-and-multiwallet-launch preset');
  assert.ok(presets['onchain-spend-policy-and-harness-reliability'], 'Missing onchain-spend-policy-and-harness-reliability preset');
  assert.ok(presets['x402-merchant-marketplace-and-mcp-commerce'], 'Missing x402-merchant-marketplace-and-mcp-commerce preset');
  assert.ok(presets['autonomous-v5-commerce-and-treasury-governance'], 'Missing autonomous-v5-commerce-and-treasury-governance preset');

  const syncCheck = execFileSync(process.execPath, [join(root, 'scripts/sync-roster-catalog.mjs'), '--check'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.ok(syncCheck.includes('0 drift'), `Catalog drift detected: ${syncCheck}`);

  const r1 = routeTaskAcrossRoster(
    'Run SOC1/SOC2 alert triage with IOC defanging, CTI enrichment, MSV skill vector enforcement, and is-this-you verification',
    audit.agents,
    3,
  );
  assert.equal(r1[0]?.slug, 'soc-triage-and-cti-analyst', `Expected soc-triage-and-cti-analyst, got ${r1[0]?.slug}`);

  const r2 = routeTaskAcrossRoster(
    'Validate Detection-as-Code Sigma YAML and Elastic KQL SIEM rules, diff exceptions, and detect MITRE ATT&CK visibility gaps',
    audit.agents,
    3,
  );
  assert.equal(
    r2[0]?.slug,
    'detection-engineering-architect',
    `Expected detection-engineering-architect, got ${r2[0]?.slug}`,
  );

  const r3 = routeTaskAcrossRoster(
    'Wire WalletConnect CAIP-397 wallet-agent-os multi-chain EVM and Solana spend-locked sessions with async human approval',
    audit.agents,
    3,
  );
  assert.equal(
    r3[0]?.slug,
    'walletconnect-multichain-agent-architect',
    `Expected walletconnect-multichain-agent-architect, got ${r3[0]?.slug}`,
  );

  const r4 = routeTaskAcrossRoster(
    'Build Personal Agent Launcher 5-tool governed browser checkout with Human Takeover, 2-step gasless CIS-8004 mint, and zero-npm runner',
    audit.agents,
    3,
  );
  assert.equal(
    r4[0]?.slug,
    'personal-agent-commerce-engineer',
    `Expected personal-agent-commerce-engineer, got ${r4[0]?.slug}`,
  );

  const r5 = routeTaskAcrossRoster(
    'Verify Solana fizzl-limits v1 v2 Merkle seller proofs, canonical PDA policy binding, Token-2022 mint gate, and Squads v4 multisig upgrade authority',
    audit.agents,
    3,
  );
  assert.equal(
    r5[0]?.slug,
    'solana-onchain-policy-and-multisig-auditor',
    `Expected solana-onchain-policy-and-multisig-auditor, got ${r5[0]?.slug}`,
  );

  const r6 = routeTaskAcrossRoster(
    'Harden agent harness reliability with tool-call batching, prompt-cache stability, mid-stream recovery, idempotency backoff, and approval version binding',
    audit.agents,
    3,
  );
  assert.equal(
    r6[0]?.slug,
    'harness-reliability-and-recovery-engineer',
    `Expected harness-reliability-and-recovery-engineer, got ${r6[0]?.slug}`,
  );

  const r7 = routeTaskAcrossRoster(
    'Audit zero-preset Spend Control policies, SQLite WAL BEGIN IMMEDIATE order engine holds, out-of-band approval tickets, and 29-byte Concordium alias rejection',
    audit.agents,
    3,
  );
  assert.equal(
    r7[0]?.slug,
    'spend-control-and-order-engine-architect',
    `Expected spend-control-and-order-engine-architect, got ${r7[0]?.slug}`,
  );

  const r8 = routeTaskAcrossRoster(
    'Operate isolated Unix-socket treasury signer with Ed25519 payout authority, payout-journal replay protection, and hosted double-entry ledger conservation',
    audit.agents,
    3,
  );
  assert.equal(
    r8[0]?.slug,
    'hosted-treasury-and-payout-security-engineer',
    `Expected hosted-treasury-and-payout-security-engineer, got ${r8[0]?.slug}`,
  );

  const r9 = routeTaskAcrossRoster(
    'Harden isolated-origin browser wallet WebCrypto AES-GCM vault with authenticated metadata, zero-CDN CSP/COOP, expiring signing grants, and Return of Funds',
    audit.agents,
    3,
  );
  assert.equal(
    r9[0]?.slug,
    'isolated-browser-wallet-signer-engineer',
    `Expected isolated-browser-wallet-signer-engineer, got ${r9[0]?.slug}`,
  );

  const r10 = routeTaskAcrossRoster(
    'Verify x402 delivery-recovery publish-before-commit content-addressed artifacts, PNG CRC/IDAT validation, execution lease restart recovery, and SQLITE_BUSY hold retries',
    audit.agents,
    3,
  );
  assert.equal(
    r10[0]?.slug,
    'x402-delivery-recovery-and-lifecycle-auditor',
    `Expected x402-delivery-recovery-and-lifecycle-auditor, got ${r10[0]?.slug}`,
  );

  let top1 = 0;
  let top3 = 0;
  for (const a of audit.agents) {
    const query = `${a.title}: ${a.keywords.join(', ')}`;
    const ranked = routeTaskAcrossRoster(query, audit.agents, 3);
    if (ranked[0]?.slug === a.slug) top1 += 1;
    if (ranked.some((r) => r.slug === a.slug)) top3 += 1;
  }
  const top1Pct = (top1 / audit.agents.length) * 100;
  const top3Pct = (top3 / audit.agents.length) * 100;
  assert.ok(top1Pct >= 95, `SmartDispatch-134 top-1 ${top1Pct.toFixed(1)}% < 95%`);
  assert.ok(top3Pct >= 98, `SmartDispatch-134 top-3 ${top3Pct.toFixed(1)}% < 98%`);
  console.log(
    `  [PASS] 134x134x28 Roster audited (0 violations, maxOverlap=${audit.maxObservedOverlap?.jaccard}, 0 drift, top1=${top1Pct.toFixed(1)}%, top3=${top3Pct.toFixed(1)}%)`,
  );

  console.log('\nSOC Blue-Team, MSV & Detection-as-Code verification passed.\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
